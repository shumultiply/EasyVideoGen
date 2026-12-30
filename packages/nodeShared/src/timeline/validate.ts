// ACT: 手写轻量校验，不引入 zod 等新依赖。
import { clipSupportsEffectScope, findTimelineEffect, maxClipEffects } from "./effects.ts";
import type { TimelineEffectParam } from "./effects.ts";
import {
  addMediaTime,
  audioLimiterBounds,
  bezierEasingBounds,
  bezierEasingFields,
  clipSpeed,
  compareMediaTime,
  createMediaTime,
  easingKinds,
  isMarkerColor,
  loudnessTargetLufsBounds,
  masterAudioVolumeDbBounds,
  maxClipSpeed,
  maxMarkerLabelLength,
  maxMasterEffects,
  maxNestedTimelineDepth,
  minClipSpeed,
  resolveSeamTransitionWindow,
  sourceWindowToTimelineTicks,
  timelineTicksToSourceTicks,
  TIMELINE_SCHEMA_VERSION,
} from "./types.ts";
import type {
  AnimationCurve,
  AnimationProperty,
  FrameRate,
  Keyframe,
  MediaTime,
  SeamTransitionAlignment,
  Timeline,
  TimelineAudioBus,
  TimelineAudioFade,
  TimelineAudioLimiter,
  TimelineAssetKind,
  TimelineAssetRef,
  TimelineClip,
  TimelineClipEffect,
  TimelineDucking,
  TimelineEffectParamValue,
  TimelineEffectParams,
  TimelineEasing,
  TimelineMarker,
  TimelineMasterAudio,
  TimelineMulticamAngle,
  TimelinePoint,
  TimelineSeamTransition,
  TimelineSeamTransitionKind,
  TimelineSubtitleStyle,
  TimelineTimeMapPoint,
  TimelineTrack,
  TimelineTrackKind,
  TimelineTransform,
  TimelineTransition,
  TimelineTransitionKind,
  SubtitleAlignment,
} from "./types.ts";

export type TimelineIssueCode =
  | "invalid_json"
  | "not_object"
  | "missing_field"
  | "invalid_type"
  | "invalid_version"
  | "invalid_timebase"
  | "invalid_time"
  | "invalid_range"
  | "invalid_enum"
  | "duplicate_id"
  | "invalid_reference"
  | "invalid_duration"
  | "out_of_bounds"
  | "unsorted"
  | "overlap"
  | "invalid_seam"
  | "invalid_animation"
  | "invalid_time_map"
  | "invalid_multicam"
  | "invalid_nested";

/** 单条校验问题。path 使用 `tracks[0].clips[1].trimIn` 形式，便于 UI/日志定位。 */
export interface TimelineIssue {
  path: string;
  code: TimelineIssueCode;
  message: string;
  /** warning 不阻止时间轴通过校验（例如多机位角度时长略有偏差），error/缺省会阻止。 */
  severity?: "error" | "warning";
}

export interface TimelineValidationResult {
  ok: boolean;
  issues: TimelineIssue[];
  /** 由所有 clip 末端派生的总时长；timebase 无效时缺省。 */
  duration?: MediaTime;
  /** 仅在 ok 为 true 时返回，可直接作为 Timeline 使用。 */
  timeline?: Timeline;
}

export class TimelineValidationError extends Error {
  readonly issues: readonly TimelineIssue[];

  constructor(issues: readonly TimelineIssue[]) {
    const preview = issues.slice(0, 3).map(issue => `${issue.path}: ${issue.message}`).join("；");
    const suffix = issues.length > 3 ? `；另有 ${issues.length - 3} 项` : "";
    super(`时间轴数据无效：${preview}${suffix}`);
    this.name = "TimelineValidationError";
    this.issues = issues;
  }
}

const TRACK_KINDS: readonly TimelineTrackKind[] = ["video", "audio", "text", "effect"];
const ASSET_KINDS: readonly TimelineAssetKind[] = ["video", "audio", "image", "text", "timeline"];
const ANIMATION_PROPERTIES: readonly AnimationProperty[] = ["position.x", "position.y", "scale.x", "scale.y", "rotation", "opacity", "volume"];
const TRANSITION_KINDS: readonly TimelineTransitionKind[] = ["fade", "crossfade", "slide", "wipe", "dipToBlack"];
const DIRECTIONS = ["left", "right", "up", "down"] as const;
const SEAM_TRANSITION_KINDS: readonly TimelineSeamTransitionKind[] = ["crossDissolve", "wipe", "slide"];
const SEAM_ALIGNMENTS: readonly SeamTransitionAlignment[] = ["center", "start", "end"];
const seamKindLabels: Record<TimelineSeamTransitionKind, string> = {
  crossDissolve: "叠化",
  wipe: "擦除",
  slide: "滑移",
};
const subtitleAlignments: readonly SubtitleAlignment[] = ["left", "center", "right"];

/** 轨道类型与资产原生类型的兼容表；嵌套序列只能作为视频轨画面参与合成。 */
const COMPATIBLE_ASSETS: Record<TimelineTrackKind, readonly TimelineAssetKind[]> = {
  video: ["video", "image", "timeline"],
  audio: ["audio", "video"],
  text: ["text"],
  effect: ["video", "image", "text"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function push(issues: TimelineIssue[], path: string, code: TimelineIssueCode, message: string): void {
  issues.push({ path, code, message });
}

/** 记录不阻断校验的问题；调用方可按 severity 单独展示。 */
function pushWarning(issues: TimelineIssue[], path: string, code: TimelineIssueCode, message: string): void {
  issues.push({ path, code, message, severity: "warning" });
}

function readRequiredString(
  value: Record<string, unknown>,
  field: string,
  path: string,
  issues: TimelineIssue[],
): string | undefined {
  const item = value[field];
  if (typeof item !== "string" || item.trim() === "") {
    push(issues, `${path}.${field}`, "missing_field", `${field} 必须是非空字符串`);
    return undefined;
  }
  return item;
}

function readId(value: Record<string, unknown>, path: string, issues: TimelineIssue[]): string | undefined {
  return readRequiredString(value, "id", path, issues);
}

function readOptionalString(value: Record<string, unknown>, field: string, path: string, issues: TimelineIssue[]): string | undefined {
  const item = value[field];
  if (item === undefined) return undefined;
  if (typeof item !== "string") {
    push(issues, `${path}.${field}`, "invalid_type", `${field} 必须是字符串`);
    return undefined;
  }
  return item;
}

function readOptionalBoolean(value: Record<string, unknown>, field: string, path: string, issues: TimelineIssue[]): boolean | undefined {
  const item = value[field];
  if (item === undefined) return undefined;
  if (typeof item !== "boolean") {
    push(issues, `${path}.${field}`, "invalid_type", `${field} 必须是布尔值`);
    return undefined;
  }
  return item;
}

function readFiniteNumber(value: unknown, path: string, issues: TimelineIssue[], options: { min?: number; max?: number } = {}): number | undefined {
  if (!isFiniteNumber(value)) {
    push(issues, path, "invalid_type", "必须是有限数值");
    return undefined;
  }
  if (options.min !== undefined && value < options.min) {
    push(issues, path, "invalid_range", `不得小于 ${options.min}`);
    return undefined;
  }
  if (options.max !== undefined && value > options.max) {
    push(issues, path, "invalid_range", `不得大于 ${options.max}`);
    return undefined;
  }
  return value;
}

function readOptionalNumber(
  value: Record<string, unknown>,
  field: string,
  path: string,
  issues: TimelineIssue[],
  options: { min?: number; max?: number } = {},
): number | undefined {
  const item = value[field];
  if (item === undefined) return undefined;
  return readFiniteNumber(item, `${path}.${field}`, issues, options);
}

function readTicks(value: unknown, path: string, issues: TimelineIssue[], options: { min?: number } = {}): number | undefined {
  if (!Number.isSafeInteger(value)) {
    push(issues, path, "invalid_type", "必须是整数 tick");
    return undefined;
  }
  const ticks = value as number;
  if (options.min !== undefined && ticks < options.min) {
    push(issues, path, "invalid_range", `不得小于 ${options.min}`);
    return undefined;
  }
  return ticks;
}

function readMediaTime(
  value: unknown,
  path: string,
  issues: TimelineIssue[],
  options: { timebase?: number; nonNegative?: boolean } = {},
): MediaTime | undefined {
  if (!isRecord(value)) {
    push(issues, path, "invalid_time", "MediaTime 必须是对象");
    return undefined;
  }
  const { ticks, timebase } = value;
  if (!Number.isSafeInteger(ticks)) {
    push(issues, `${path}.ticks`, "invalid_time", "ticks 必须是安全整数");
    return undefined;
  }
  if (!Number.isSafeInteger(timebase) || (timebase as number) <= 0) {
    push(issues, `${path}.timebase`, "invalid_time", "timebase 必须是正整数");
    return undefined;
  }
  if (options.timebase !== undefined && timebase !== options.timebase) {
    push(issues, `${path}.timebase`, "invalid_time", `timebase 必须与 timeline.timebase（${options.timebase}）一致`);
    return undefined;
  }
  if (options.nonNegative && (ticks as number) < 0) {
    push(issues, path, "invalid_range", "tick 不得为负");
    return undefined;
  }
  return createMediaTime(ticks as number, timebase as number);
}

function readOptionalMediaTime(
  value: Record<string, unknown>,
  field: string,
  path: string,
  issues: TimelineIssue[],
  options: { timebase?: number; nonNegative?: boolean } = {},
): MediaTime | undefined {
  const item = value[field];
  if (item === undefined) return undefined;
  return readMediaTime(item, `${path}.${field}`, issues, options);
}

function readOptionalEnum<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
  issues: TimelineIssue[],
): T | undefined {
  if (value === undefined) return undefined;
  if (!isOneOf(value, allowed)) {
    push(issues, path, "invalid_enum", `必须是 ${allowed.join("/")} 之一`);
    return undefined;
  }
  return value;
}

/**
 * 缓动字段：内置枚举字符串，或自定义贝塞尔对象。
 * ACT: 贝塞尔对象按契约字段严格校验（type、x/y 范围、数值有限、拒绝未知字段），
 * 便于 Agent 在写入前拿到可操作的中文原因，而不是靠求值器静默回落。
 */
function readEasing(value: unknown, path: string, issues: TimelineIssue[]): TimelineEasing | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    if ((easingKinds as readonly string[]).includes(value)) return value as TimelineEasing;
    push(issues, path, "invalid_enum", `必须是 ${easingKinds.join("/")} 之一，或 { type: "bezier", x1, y1, x2, y2 } 自定义曲线`);
    return undefined;
  }
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", `缓动必须是 ${easingKinds.join("/")} 之一，或 { type: "bezier", x1, y1, x2, y2 } 对象`);
    return undefined;
  }
  if (value.type !== "bezier") {
    push(issues, `${path}.type`, "invalid_enum", "自定义缓动的 type 必须是 \"bezier\"");
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!(bezierEasingFields as readonly string[]).includes(key)) {
      push(issues, `${path}.${key}`, "invalid_type", `自定义缓动没有字段 ${key}；允许：${bezierEasingFields.join("/")}`);
    }
  }
  const x1 = readFiniteNumber(value.x1, `${path}.x1`, issues, { min: bezierEasingBounds.xMin, max: bezierEasingBounds.xMax });
  const y1 = readFiniteNumber(value.y1, `${path}.y1`, issues, { min: bezierEasingBounds.yMin, max: bezierEasingBounds.yMax });
  const x2 = readFiniteNumber(value.x2, `${path}.x2`, issues, { min: bezierEasingBounds.xMin, max: bezierEasingBounds.xMax });
  const y2 = readFiniteNumber(value.y2, `${path}.y2`, issues, { min: bezierEasingBounds.yMin, max: bezierEasingBounds.yMax });
  if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) return undefined;
  return { type: "bezier", x1, y1, x2, y2 };
}

function readFrameRate(value: unknown, path: string, issues: TimelineIssue[]): FrameRate | undefined {
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "fps 必须是 { numerator, denominator } 对象");
    return undefined;
  }
  const { numerator, denominator } = value;
  if (!Number.isSafeInteger(numerator) || (numerator as number) <= 0) {
    push(issues, `${path}.numerator`, "invalid_range", "帧率分子必须是正整数");
    return undefined;
  }
  if (!Number.isSafeInteger(denominator) || (denominator as number) <= 0) {
    push(issues, `${path}.denominator`, "invalid_range", "帧率分母必须是正整数");
    return undefined;
  }
  return { numerator: numerator as number, denominator: denominator as number };
}

function readPoint(
  value: unknown,
  path: string,
  issues: TimelineIssue[],
  options: { min?: number; max?: number } = {},
): TimelinePoint | undefined {
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "必须是 { x, y } 对象");
    return undefined;
  }
  const x = readFiniteNumber(value.x, `${path}.x`, issues, options);
  const y = readFiniteNumber(value.y, `${path}.y`, issues, options);
  if (x === undefined || y === undefined) return undefined;
  return { x, y };
}

function readTransform(value: unknown, path: string, issues: TimelineIssue[]): TimelineTransform | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "transform 必须是对象");
    return undefined;
  }
  const transform: TimelineTransform = {};
  if (value.position !== undefined) {
    const position = readPoint(value.position, `${path}.position`, issues);
    if (position) transform.position = position;
  }
  if (value.scale !== undefined) {
    const scale = readPoint(value.scale, `${path}.scale`, issues);
    if (scale) transform.scale = scale;
  }
  if (value.anchor !== undefined) {
    const anchor = readPoint(value.anchor, `${path}.anchor`, issues, { min: 0, max: 1 });
    if (anchor) transform.anchor = anchor;
  }
  if (value.rotation !== undefined) {
    const rotation = readFiniteNumber(value.rotation, `${path}.rotation`, issues);
    if (rotation !== undefined) transform.rotation = rotation;
  }
  if (value.opacity !== undefined) {
    const opacity = readFiniteNumber(value.opacity, `${path}.opacity`, issues, { min: 0, max: 1 });
    if (opacity !== undefined) transform.opacity = opacity;
  }
  return transform;
}

function readSubtitleStyle(
  value: unknown,
  path: string,
  issues: TimelineIssue[],
  label = "subtitleStyle",
): TimelineSubtitleStyle | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", `${label} 必须是对象`);
    return undefined;
  }
  const fontSizePx = readOptionalNumber(value, "fontSizePx", path, issues, { min: 8, max: 200 });
  const lineHeight = readOptionalNumber(value, "lineHeight", path, issues, { min: 0.5, max: 3 });
  const alignment = readOptionalEnum(value.alignment, `${path}.alignment`, subtitleAlignments, issues);
  // ACT: 下边距按像素存；0–30% 画幅安全区的上限依赖实际画幅，导出时按 height*0.3 再夹一次。
  const marginVPx = readOptionalNumber(value, "marginVPx", path, issues, { min: 0, max: 4096 });
  const outlinePx = readOptionalNumber(value, "outlinePx", path, issues, { min: 0, max: 8 });
  const bold = readOptionalBoolean(value, "bold", path, issues);
  const secondaryLine = readOptionalString(value, "secondaryLine", path, issues);
  if (secondaryLine !== undefined && secondaryLine.length > 2000) {
    push(issues, `${path}.secondaryLine`, "invalid_range", "secondaryLine 不得超过 2000 个字符");
  }
  return {
    ...(fontSizePx !== undefined ? { fontSizePx } : {}),
    ...(lineHeight !== undefined ? { lineHeight } : {}),
    ...(alignment !== undefined ? { alignment } : {}),
    ...(marginVPx !== undefined ? { marginVPx } : {}),
    ...(outlinePx !== undefined ? { outlinePx } : {}),
    ...(bold !== undefined ? { bold } : {}),
    ...(secondaryLine !== undefined ? { secondaryLine } : {}),
  };
}

function readMarkers(value: unknown, path: string, timebase: number, issues: TimelineIssue[]): TimelineMarker[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "markers 必须是数组");
    return undefined;
  }
  const markers: TimelineMarker[] = [];
  const ids = new Set<string>();
  value.forEach((entry, index) => {
    const markerPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      push(issues, markerPath, "invalid_type", "标记必须是对象");
      return;
    }
    const id = readRequiredString(entry, "id", markerPath, issues);
    if (id) {
      if (ids.has(id)) push(issues, `${markerPath}.id`, "duplicate_id", `标记 id ${id} 重复`);
      else ids.add(id);
    }
    const ticks = readMediaTime(entry.ticks, `${markerPath}.ticks`, issues, { timebase, nonNegative: true });
    const label = readOptionalString(entry, "label", markerPath, issues);
    if (label !== undefined && label.length > maxMarkerLabelLength) {
      push(issues, `${markerPath}.label`, "invalid_range", `标记说明不得超过 ${maxMarkerLabelLength} 个字符`);
    }
    let color: string | undefined;
    if (entry.color !== undefined) {
      if (!isMarkerColor(entry.color)) push(issues, `${markerPath}.color`, "invalid_enum", "color 必须是 #rrggbb 十六进制颜色（例如 #f59e0b）");
      else color = entry.color.toLowerCase();
    }
    if (id && ticks) {
      markers.push({
        id,
        ticks,
        ...(label !== undefined ? { label } : {}),
        ...(color !== undefined ? { color } : {}),
      });
    }
  });
  return markers.length ? markers : undefined;
}

const trackKindLabels: Record<TimelineTrackKind, string> = {
  video: "视频",
  audio: "音频",
  text: "文字",
  effect: "效果",
};

interface LocatedClip {
  track: TimelineTrack;
  clip: TimelineClip;
}

/**
 * 接缝转场校验：结构与字段、片段引用、同轨相邻、时长、方向、handle 余量与窗口重叠。
 * ACT: 窗口重叠按「共用片段的两条接缝」判断——窗口最远只延伸进相邻片段自身范围，
 * 因此不同接缝的窗口只可能在同一个中间片段上相交。
 */
function readSeamTransitions(
  value: unknown,
  path: string,
  timebase: number,
  tracks: readonly TimelineTrack[],
  issues: TimelineIssue[],
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "seamTransitions 必须是数组");
    return;
  }
  const ids = new Set<string>();
  const boundaries = new Set<string>();
  const checked: { seam: TimelineSeamTransition; path: string }[] = [];
  value.forEach((entry, index) => {
    const seamPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      push(issues, seamPath, "invalid_type", "接缝转场必须是对象");
      return;
    }
    const id = readRequiredString(entry, "id", seamPath, issues);
    if (id) {
      if (ids.has(id)) push(issues, `${seamPath}.id`, "duplicate_id", `接缝转场 id ${id} 重复`);
      else ids.add(id);
    }
    const leftClipId = readRequiredString(entry, "leftClipId", seamPath, issues);
    const rightClipId = readRequiredString(entry, "rightClipId", seamPath, issues);
    const kind = readOptionalEnum(entry.kind, `${seamPath}.kind`, SEAM_TRANSITION_KINDS, issues);
    if (entry.kind === undefined) push(issues, `${seamPath}.kind`, "missing_field", "kind 必须指定接缝转场类型（crossDissolve/wipe/slide）");
    const duration = readOptionalMediaTime(entry, "duration", seamPath, issues, { timebase, nonNegative: true });
    if (duration && duration.ticks <= 0) {
      push(issues, `${seamPath}.duration`, "invalid_range", "接缝转场时长必须大于 0");
    }
    const alignment = readOptionalEnum(entry.alignment, `${seamPath}.alignment`, SEAM_ALIGNMENTS, issues);
    const easing = readEasing(entry.easing, `${seamPath}.easing`, issues);
    const direction = readOptionalEnum(entry.direction, `${seamPath}.direction`, DIRECTIONS, issues);
    if (kind !== undefined && direction === undefined && (kind === "wipe" || kind === "slide")) {
      push(issues, `${seamPath}.direction`, "missing_field", `${seamKindLabels[kind]}接缝转场必须指定 direction（left/right/up/down）`);
    }
    if (id && leftClipId && rightClipId && kind && duration && duration.ticks > 0) {
      checked.push({
        seam: {
          id,
          leftClipId,
          rightClipId,
          kind,
          duration,
          ...(alignment !== undefined ? { alignment } : {}),
          ...(easing !== undefined ? { easing } : {}),
          ...(direction !== undefined ? { direction } : {}),
        },
        path: seamPath,
      });
    }
  });
  if (!checked.length) return;

  const located = new Map<string, LocatedClip>();
  for (const track of tracks) {
    for (const clip of track.clips) located.set(clip.id, { track, clip });
  }
  const windows: { startTicks: number; endTicks: number; clipIds: string[] }[] = [];
  for (const { seam, path: seamPath } of checked) {
    const left = located.get(seam.leftClipId);
    const right = located.get(seam.rightClipId);
    if (!left || !right) {
      push(issues, seamPath, "invalid_reference", `接缝转场引用了不存在的片段「${!left ? seam.leftClipId : seam.rightClipId}」`);
      continue;
    }
    if (left.track.id !== right.track.id) {
      push(issues, seamPath, "invalid_seam", "接缝转场的左右片段必须在同一条轨道上");
      continue;
    }
    if (left.track.kind !== "video") {
      push(issues, seamPath, "invalid_seam", `接缝转场只支持视频轨上的片段，当前是${trackKindLabels[left.track.kind]}轨`);
      continue;
    }
    const unsupportedClip = left.clip.assetRef.kind !== "video" && left.clip.assetRef.kind !== "image"
      ? left.clip
      : right.clip.assetRef.kind !== "video" && right.clip.assetRef.kind !== "image" ? right.clip : undefined;
    if (unsupportedClip) {
      push(issues, seamPath, "invalid_seam", "接缝转场只支持视频或图片片段，文字/音频片段不支持");
      continue;
    }
    const leftEnd = addMediaTime(left.clip.start, left.clip.duration);
    if (compareMediaTime(leftEnd, right.clip.start) !== 0) {
      push(issues, seamPath, "invalid_seam", "接缝转场的左右片段必须严格相邻（左片段结束点必须等于右片段起点）");
      continue;
    }
    if (left.clip.reverse === true || left.clip.freeze === true || right.clip.reverse === true || right.clip.freeze === true) {
      push(issues, seamPath, "invalid_seam", "倒放或定格片段不支持接缝转场");
      continue;
    }
    const boundaryKey = `${seam.leftClipId}|${seam.rightClipId}`;
    if (boundaries.has(boundaryKey)) {
      push(issues, seamPath, "duplicate_id", "同一条接缝上只能有一个接缝转场");
      continue;
    }
    boundaries.add(boundaryKey);
    if (compareMediaTime(seam.duration, left.clip.duration) > 0 || compareMediaTime(seam.duration, right.clip.duration) > 0) {
      push(issues, `${seamPath}.duration`, "invalid_range", "接缝转场时长不得超过两侧片段时长");
      continue;
    }
    const window = resolveSeamTransitionWindow(seam);
    if (left.clip.assetRef.kind === "video" && left.clip.assetRef.sourceDuration) {
      const available = left.clip.assetRef.sourceDuration.ticks - left.clip.trimOut.ticks;
      const required = timelineTicksToSourceTicks(window.leftExtensionTicks, clipSpeed(left.clip));
      if (available < required) {
        push(
          issues,
          `${seamPath}.duration`,
          "out_of_bounds",
          `左侧片段尾部源余量不足：接缝窗口需要 ${required} tick，实际只有 ${Math.max(0, available)} tick`,
        );
      }
    }
    if (right.clip.assetRef.kind === "video" && right.clip.assetRef.sourceDuration) {
      const required = timelineTicksToSourceTicks(window.rightExtensionTicks, clipSpeed(right.clip));
      if (right.clip.trimIn.ticks < required) {
        push(
          issues,
          `${seamPath}.duration`,
          "out_of_bounds",
          `右侧片段头部源余量不足：接缝窗口需要 ${required} tick，实际只有 ${right.clip.trimIn.ticks} tick`,
        );
      }
    }
    const startTicks = leftEnd.ticks + window.startOffsetTicks;
    const endTicks = leftEnd.ticks + window.endOffsetTicks;
    const clipIds = [seam.leftClipId, seam.rightClipId];
    const overlaps = windows.some(other => other.startTicks < endTicks && startTicks < other.endTicks
      && other.clipIds.some(clipId => clipIds.includes(clipId)));
    if (overlaps) {
      push(issues, seamPath, "invalid_seam", "接缝转场的窗口与相邻接缝转场窗口重叠，请缩短时长或调整对齐方式");
      continue;
    }
    windows.push({ startTicks, endTicks, clipIds });
  }
}

function readMetadata(value: Record<string, unknown>, path: string, issues: TimelineIssue[]): Record<string, unknown> | undefined {
  const metadata = value.metadata;
  if (metadata === undefined) return undefined;
  if (!isRecord(metadata)) {
    push(issues, `${path}.metadata`, "invalid_type", "metadata 必须是对象");
    return undefined;
  }
  return { ...metadata };
}

/** 工作区相对路径：不接受绝对路径与 `..` 越界段。 */
function isWorkspaceRelativePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  if (!normalized.trim() || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return false;
  return !normalized.split("/").some(segment => segment === "..");
}

function readAssetRef(value: unknown, path: string, timebase: number, issues: TimelineIssue[]): TimelineAssetRef | undefined {
  if (!isRecord(value)) {
    push(issues, path, "missing_field", "assetRef 必须是对象");
    return undefined;
  }
  const assetId = readRequiredString(value, "assetId", path, issues);
  const kind = readOptionalEnum(value.kind, `${path}.kind`, ASSET_KINDS, issues);
  if (value.kind === undefined) push(issues, `${path}.kind`, "missing_field", "kind 必须是 video/audio/image/text/timeline");
  const canvasPath = readOptionalString(value, "canvasPath", path, issues);
  const timelineName = readOptionalString(value, "timelineName", path, issues);
  if (kind === "timeline") {
    if (canvasPath === undefined || !canvasPath.trim()) {
      push(issues, `${path}.canvasPath`, "missing_field", "嵌套序列资产必须提供 canvasPath（相对工作区的画布路径）");
    } else if (!isWorkspaceRelativePath(canvasPath)) {
      push(issues, `${path}.canvasPath`, "invalid_nested", "canvasPath 必须是工作区相对路径，不能是绝对路径或包含 ..");
    }
  }
  const nodeId = readOptionalString(value, "nodeId", path, issues);
  let shotId: string | undefined;
  if (value.shotId !== undefined) {
    if (typeof value.shotId !== "string") {
      push(issues, `${path}.shotId`, "invalid_type", "shotId 必须是字符串");
    } else if (value.shotId.length < 1 || value.shotId.length > 128) {
      push(issues, `${path}.shotId`, "invalid_range", "shotId 长度必须在 1 到 128 个字符之间");
    } else {
      shotId = value.shotId;
    }
  }
  const assetPath = readOptionalString(value, "path", path, issues);
  const mimeType = readOptionalString(value, "mimeType", path, issues);
  const sourceDuration = readOptionalMediaTime(value, "sourceDuration", path, issues, { timebase, nonNegative: true });
  let requestedDurationSeconds: number | undefined;
  if (value.requestedDurationSeconds !== undefined) {
    if (typeof value.requestedDurationSeconds !== "number" || !Number.isFinite(value.requestedDurationSeconds) || value.requestedDurationSeconds <= 0) {
      push(issues, `${path}.requestedDurationSeconds`, "invalid_type", "requestedDurationSeconds 必须是正数");
    } else if (value.requestedDurationSeconds > 14400) {
      push(issues, `${path}.requestedDurationSeconds`, "invalid_range", "requestedDurationSeconds 不能超过 4 小时");
    } else {
      requestedDurationSeconds = value.requestedDurationSeconds;
    }
  }
  if (!assetId || !kind) return undefined;
  return {
    assetId,
    kind,
    ...(canvasPath !== undefined ? { canvasPath } : {}),
    ...(timelineName !== undefined ? { timelineName } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(shotId !== undefined ? { shotId } : {}),
    ...(assetPath !== undefined ? { path: assetPath } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(sourceDuration !== undefined ? { sourceDuration } : {}),
    ...(requestedDurationSeconds !== undefined ? { requestedDurationSeconds } : {}),
  };
}

function readDucking(
  value: unknown,
  path: string,
  trackKind: TimelineTrackKind | undefined,
  issues: TimelineIssue[],
): TimelineDucking | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "ducking 必须是对象");
    return undefined;
  }
  // ACT: 只有音乐/音效等音频轨需要被对白压低；其它轨写 ducking 是无效数据，直接拒绝。
  if (trackKind !== undefined && trackKind !== "audio") {
    push(issues, path, "invalid_type", "只有音频轨支持自动闪避");
  }
  const triggerTrackId = readRequiredString(value, "triggerTrackId", path, issues);
  const amountDb = readOptionalNumber(value, "amountDb", path, issues, { min: -60 });
  if (amountDb !== undefined && amountDb >= 0) {
    push(issues, `${path}.amountDb`, "invalid_range", "amountDb 必须小于 0");
  }
  const thresholdDb = readOptionalNumber(value, "thresholdDb", path, issues, { min: -60, max: 0 });
  const ratio = readOptionalNumber(value, "ratio", path, issues, { min: 1, max: 20 });
  const attackMs = readOptionalNumber(value, "attackMs", path, issues, { min: 0, max: 2000 });
  const releaseMs = readOptionalNumber(value, "releaseMs", path, issues, { min: 0, max: 5000 });
  if (!triggerTrackId) return undefined;
  return {
    triggerTrackId,
    ...(amountDb !== undefined ? { amountDb } : {}),
    ...(thresholdDb !== undefined ? { thresholdDb } : {}),
    ...(ratio !== undefined ? { ratio } : {}),
    ...(attackMs !== undefined ? { attackMs } : {}),
    ...(releaseMs !== undefined ? { releaseMs } : {}),
  };
}

/**
 * 限幅器：只校验给出的字段，并拒绝未知字段；空对象等价于没有限幅器。
 * 校验只做范围判定，不做夹取——越界写入由命令层夹取，手写数据越界直接拒绝。
 */
function readAudioLimiter(value: unknown, path: string, issues: TimelineIssue[]): TimelineAudioLimiter | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "limiter 必须是 { ceilingDbfs, releaseMs } 对象");
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== "ceilingDbfs" && key !== "releaseMs") {
      push(issues, `${path}.${key}`, "invalid_type", `limiter 没有字段 ${key}；允许：ceilingDbfs/releaseMs`);
    }
  }
  const ceilingDbfs = readOptionalNumber(value, "ceilingDbfs", path, issues, audioLimiterBounds.ceilingDbfs);
  const releaseMs = readOptionalNumber(value, "releaseMs", path, issues, audioLimiterBounds.releaseMs);
  if (ceilingDbfs === undefined && releaseMs === undefined) return undefined;
  return {
    ...(ceilingDbfs !== undefined ? { ceilingDbfs } : {}),
    ...(releaseMs !== undefined ? { releaseMs } : {}),
  };
}

/** 主音频总线：主音量（dB）、总线限幅与交付响度目标；未知字段拒绝。 */
function readMasterAudio(value: unknown, path: string, issues: TimelineIssue[]): TimelineMasterAudio | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "masterAudio 必须是 { volume, limiter, loudnessTargetLufs } 对象");
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== "volume" && key !== "limiter" && key !== "loudnessTargetLufs") {
      push(issues, `${path}.${key}`, "invalid_type", `masterAudio 没有字段 ${key}；允许：volume/limiter/loudnessTargetLufs`);
    }
  }
  const volume = readOptionalNumber(value, "volume", path, issues, masterAudioVolumeDbBounds);
  const limiter = readAudioLimiter(value.limiter, `${path}.limiter`, issues);
  const loudnessTargetLufs = readOptionalNumber(value, "loudnessTargetLufs", path, issues, loudnessTargetLufsBounds);
  if (volume === undefined && limiter === undefined && loudnessTargetLufs === undefined) return undefined;
  return {
    ...(volume !== undefined ? { volume } : {}),
    ...(limiter !== undefined ? { limiter } : {}),
    ...(loudnessTargetLufs !== undefined ? { loudnessTargetLufs } : {}),
  };
}

/**
 * 音频总线：id/名称/音量/限幅/静音；未知字段拒绝。
 * 空数组没有意义（有字段就至少一条 bus），由调用方按缺失处理。
 */
function readAudioBus(
  value: unknown,
  path: string,
  seenIds: Set<string>,
  issues: TimelineIssue[],
): TimelineAudioBus | undefined {
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "audioBuses 的每一项必须是 { id, name, volumeDb, limiter, muted } 对象");
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== "id" && key !== "name" && key !== "volumeDb" && key !== "limiter" && key !== "muted") {
      push(issues, `${path}.${key}`, "invalid_type", `audioBuses 没有字段 ${key}；允许：id/name/volumeDb/limiter/muted`);
    }
  }
  const id = readId(value, path, issues);
  if (id) {
    if (seenIds.has(id)) push(issues, `${path}.id`, "duplicate_id", `音频总线 id ${id} 重复`);
    else seenIds.add(id);
  }
  const name = readOptionalString(value, "name", path, issues);
  const volumeDb = readOptionalNumber(value, "volumeDb", path, issues, masterAudioVolumeDbBounds);
  const limiter = readAudioLimiter(value.limiter, `${path}.limiter`, issues);
  const muted = readOptionalBoolean(value, "muted", path, issues);
  if (!id) return undefined;
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(volumeDb !== undefined ? { volumeDb } : {}),
    ...(limiter !== undefined ? { limiter } : {}),
    ...(muted !== undefined ? { muted } : {}),
  };
}

/** 音频总线列表：省略表示没有 bus；给出时必须是非空数组，且 id 唯一。 */
function readAudioBuses(value: unknown, path: string, issues: TimelineIssue[]): TimelineAudioBus[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "audioBuses 必须是数组");
    return undefined;
  }
  if (!value.length) {
    push(issues, path, "invalid_type", "audioBuses 至少需要 1 条总线；没有总线时请不要写该字段");
    return undefined;
  }
  const seenIds = new Set<string>();
  const buses: TimelineAudioBus[] = [];
  value.forEach((entry, index) => {
    const bus = readAudioBus(entry, `${path}[${index}]`, seenIds, issues);
    if (bus) buses.push(bus);
  });
  return buses;
}

/**
 * 音频总线分配的跨轨引用校验：busId 必须指向存在的 bus；非音频轨的 busId 已由 readTrack 报错，这里只查引用。
 * 总线在文档里的顺序不影响判定，因此等总线与轨道都读完后统一检查。
 */
function validateBusReferences(tracks: readonly TimelineTrack[], buses: readonly TimelineAudioBus[], issues: TimelineIssue[]): void {
  const busIds = new Set(buses.map(bus => bus.id));
  tracks.forEach((track, index) => {
    if (track.busId === undefined || track.kind !== "audio") return;
    if (!busIds.has(track.busId)) push(issues, `$.tracks[${index}].busId`, "invalid_reference", `音频总线 ${track.busId} 不存在`);
  });
}

/**
 * 自动闪避的跨轨引用校验：触发轨必须存在、不能是自己，且必须是音频轨或带原声的视频轨。
 * 轨道在文档里的顺序不影响判定，因此等全部轨道读完后统一检查。
 */
function validateDuckingReferences(tracks: readonly TimelineTrack[], issues: TimelineIssue[]): void {
  const byId = new Map(tracks.map(track => [track.id, track]));
  tracks.forEach((track, index) => {
    if (!track.ducking) return;
    const path = `$.tracks[${index}].ducking.triggerTrackId`;
    const trigger = byId.get(track.ducking.triggerTrackId);
    if (!trigger) {
      push(issues, path, "invalid_reference", `自动闪避的触发轨 ${track.ducking.triggerTrackId} 不存在`);
      return;
    }
    if (trigger.id === track.id) {
      push(issues, path, "invalid_reference", "自动闪避不能由本轨触发");
      return;
    }
    // ACT: 视频轨只有含视频片段时才有原声；纯图片/文字片段的视频轨不能当对白触发源。
    const nativeAudioVideo = trigger.kind === "video"
      && trigger.clips.some(clip => clip.assetRef.kind === "video");
    if (trigger.kind !== "audio" && !nativeAudioVideo) {
      push(issues, path, "invalid_reference", "自动闪避的触发轨必须是音频轨或带原声的视频轨");
    }
  });
}

/**
 * 字幕跟随的跨片段引用校验：源片段必须存在、不能自引用、不能是文字片段，且只支持单层跟随。
 * 片段在文档里的顺序不影响判定，因此等全部轨道读完后统一检查。
 */
function validateFollowReferences(tracks: readonly TimelineTrack[], issues: TimelineIssue[]): void {
  const located = new Map<string, LocatedClip>();
  for (const track of tracks) {
    for (const clip of track.clips) located.set(clip.id, { track, clip });
  }
  tracks.forEach((track, trackIndex) => {
    track.clips.forEach((clip, clipIndex) => {
      if (clip.followsClipId === undefined) return;
      const path = `$.tracks[${trackIndex}].clips[${clipIndex}].followsClipId`;
      const target = located.get(clip.followsClipId);
      if (!target) {
        push(issues, path, "invalid_reference", `跟随的片段 ${clip.followsClipId} 不存在`);
        return;
      }
      if (target.clip.id === clip.id) {
        push(issues, path, "invalid_reference", "片段不能跟随自己");
        return;
      }
      if (target.clip.assetRef.kind === "text") {
        push(issues, path, "invalid_reference", "只能跟随视频、音频或图片片段，不能跟随文字片段");
        return;
      }
      if (target.clip.followsClipId !== undefined) {
        push(issues, path, "invalid_reference", "跟随只支持单层：被跟随的片段不能自己再跟随其他片段");
      }
    });
  });
}

/**
 * 多机位组校验：id 唯一、至少 2 个角度、角度片段存在且是视频轨上的视频/图片片段、同一片段不跨组重复。
 * 返回组 id → 覆盖区间与角度数，供切换点校验；角度时长偏差超过 1 帧只记 warning，不阻止校验通过。
 */
function readMulticamGroups(
  value: unknown,
  path: string,
  frame: number,
  tracks: readonly TimelineTrack[],
  issues: TimelineIssue[],
): Map<string, { angleCount: number; startTicks: number; endTicks: number }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "multicamGroups 必须是数组");
    return undefined;
  }
  const located = new Map<string, LocatedClip>();
  for (const track of tracks) {
    for (const clip of track.clips) located.set(clip.id, { track, clip });
  }
  const groups = new Map<string, { angleCount: number; startTicks: number; endTicks: number }>();
  const seenGroupIds = new Set<string>();
  const seenAngleClipIds = new Set<string>();
  value.forEach((entry, index) => {
    const groupPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      push(issues, groupPath, "invalid_type", "多机位组必须是对象");
      return;
    }
    const id = readRequiredString(entry, "id", groupPath, issues);
    if (id) {
      if (seenGroupIds.has(id)) {
        push(issues, `${groupPath}.id`, "duplicate_id", `多机位组 id ${id} 重复`);
        return;
      }
      seenGroupIds.add(id);
    }
    readOptionalString(entry, "name", groupPath, issues);
    if (!Array.isArray(entry.angles)) {
      push(issues, `${groupPath}.angles`, "missing_field", "angles 必须是数组");
      return;
    }
    if (entry.angles.length < 2) {
      push(issues, `${groupPath}.angles`, "invalid_multicam", "多机位组至少需要 2 个角度");
    }
    const angles: TimelineMulticamAngle[] = [];
    const durations: number[] = [];
    let startTicks: number | undefined;
    let endTicks: number | undefined;
    entry.angles.forEach((angleValue, angleIndex) => {
      const anglePath = `${groupPath}.angles[${angleIndex}]`;
      if (!isRecord(angleValue)) {
        push(issues, anglePath, "invalid_type", "多机位角度必须是对象");
        return;
      }
      const clipId = readRequiredString(angleValue, "clipId", anglePath, issues);
      const label = readOptionalString(angleValue, "label", anglePath, issues);
      if (!clipId) return;
      if (seenAngleClipIds.has(clipId)) {
        push(issues, `${anglePath}.clipId`, "duplicate_id", `片段 ${clipId} 已经属于另一个多机位组`);
        return;
      }
      const locatedClip = located.get(clipId);
      if (!locatedClip) {
        push(issues, `${anglePath}.clipId`, "invalid_reference", `多机位角度引用的片段 ${clipId} 不存在`);
        return;
      }
      if (locatedClip.track.kind !== "video") {
        push(issues, `${anglePath}.clipId`, "invalid_multicam", "多机位角度必须引用视频轨上的片段");
        return;
      }
      if (locatedClip.clip.assetRef.kind !== "video" && locatedClip.clip.assetRef.kind !== "image"
        && locatedClip.clip.assetRef.kind !== "timeline") {
        push(issues, `${anglePath}.clipId`, "invalid_multicam", "多机位角度必须是视频、图片或嵌套序列片段");
        return;
      }
      seenAngleClipIds.add(clipId);
      angles.push({ clipId, ...(label !== undefined ? { label } : {}) });
      durations.push(locatedClip.clip.duration.ticks);
      const clipStart = locatedClip.clip.start.ticks;
      const clipEnd = clipStart + locatedClip.clip.duration.ticks;
      startTicks = startTicks === undefined ? clipStart : Math.min(startTicks, clipStart);
      endTicks = endTicks === undefined ? clipEnd : Math.max(endTicks, clipEnd);
    });
    if (durations.length >= 2 && durations.some(duration => Math.abs(duration - durations[0]!) > frame)) {
      pushWarning(issues, `${groupPath}.angles`, "invalid_multicam", "多机位角度片段时长相差超过 1 帧，切换画面可能与声音不同步");
    }
    if (id && angles.length === entry.angles.length && startTicks !== undefined && endTicks !== undefined) {
      groups.set(id, { angleCount: angles.length, startTicks, endTicks });
    }
  });
  return groups.size ? groups : undefined;
}

/**
 * 多机位切换点校验：组存在、每组最多一条、切换点严格升序、首个切换点等于组起点、落在覆盖区间内、角度序号合法。
 */
function readMulticamSwitches(
  value: unknown,
  path: string,
  groups: Map<string, { angleCount: number; startTicks: number; endTicks: number }> | undefined,
  issues: TimelineIssue[],
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "multicamSwitches 必须是数组");
    return;
  }
  const seenGroupIds = new Set<string>();
  value.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      push(issues, entryPath, "invalid_type", "多机位切换列表必须是对象");
      return;
    }
    const groupId = readRequiredString(entry, "groupId", entryPath, issues);
    if (!groupId) return;
    if (seenGroupIds.has(groupId)) {
      push(issues, `${entryPath}.groupId`, "duplicate_id", `多机位组 ${groupId} 只能有一条切换列表`);
      return;
    }
    seenGroupIds.add(groupId);
    const group = groups?.get(groupId);
    if (!group) {
      push(issues, entryPath, "invalid_reference", `多机位切换点引用了不存在的组 ${groupId}`);
      return;
    }
    if (!Array.isArray(entry.switches)) {
      push(issues, `${entryPath}.switches`, "missing_field", "switches 必须是数组");
      return;
    }
    if (!entry.switches.length) {
      push(issues, `${entryPath}.switches`, "invalid_multicam", "切换点不能是空数组；不需要切换时删除该组切换列表");
      return;
    }
    let previousAtTicks: number | undefined;
    entry.switches.forEach((switchValue, switchIndex) => {
      const switchPath = `${entryPath}.switches[${switchIndex}]`;
      if (!isRecord(switchValue)) {
        push(issues, switchPath, "invalid_type", "切换点必须是对象");
        return;
      }
      const atTicks = readTicks(switchValue.atTicks, `${switchPath}.atTicks`, issues, { min: 0 });
      const angleIndex = switchValue.angleIndex === undefined
        ? 0
        : readTicks(switchValue.angleIndex, `${switchPath}.angleIndex`, issues, { min: 0 });
      if (angleIndex !== undefined && angleIndex >= group.angleCount) {
        push(issues, `${switchPath}.angleIndex`, "invalid_range", `角度序号必须在 0 到 ${group.angleCount - 1} 之间`);
      }
      if (atTicks === undefined) return;
      if (previousAtTicks !== undefined && atTicks <= previousAtTicks) {
        push(issues, `${switchPath}.atTicks`, "unsorted", "切换点必须按时间严格升序");
      } else if (switchIndex === 0 && atTicks !== group.startTicks) {
        push(issues, `${switchPath}.atTicks`, "invalid_multicam", `首个切换点必须等于多机位组起点（${group.startTicks} tick）`);
      }
      if (atTicks > group.endTicks) {
        push(issues, `${switchPath}.atTicks`, "out_of_bounds", "切换点超出多机位组覆盖范围");
      }
      previousAtTicks = atTicks;
    });
  });
}

function readAudioFade(
  value: unknown,
  path: string,
  timebase: number,
  clipDuration: MediaTime | undefined,
  issues: TimelineIssue[],
): TimelineAudioFade | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "audioFade 必须是对象");
    return undefined;
  }
  const fadeIn = readOptionalMediaTime(value, "fadeIn", path, issues, { timebase, nonNegative: true });
  const fadeOut = readOptionalMediaTime(value, "fadeOut", path, issues, { timebase, nonNegative: true });
  if (fadeIn && clipDuration && compareMediaTime(fadeIn, clipDuration) > 0) {
    push(issues, `${path}.fadeIn`, "out_of_bounds", "淡入时长不得超过 clip.duration");
  }
  if (fadeOut && clipDuration && compareMediaTime(fadeOut, clipDuration) > 0) {
    push(issues, `${path}.fadeOut`, "out_of_bounds", "淡出时长不得超过 clip.duration");
  }
  if (fadeIn && fadeOut && clipDuration && compareMediaTime(addMediaTime(fadeIn, fadeOut), clipDuration) > 0) {
    push(issues, path, "invalid_range", "淡入与淡出时长之和不得超过 clip.duration");
  }
  if (fadeIn === undefined && fadeOut === undefined) return undefined;
  return {
    ...(fadeIn ? { fadeIn } : {}),
    ...(fadeOut ? { fadeOut } : {}),
  };
}

function readTransition(
  value: unknown,
  path: string,
  timebase: number,
  clipDuration: MediaTime | undefined,
  issues: TimelineIssue[],
): TimelineTransition | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "transition 必须是对象");
    return undefined;
  }
  const kind = readOptionalEnum(value.kind, `${path}.kind`, TRANSITION_KINDS, issues);
  if (value.kind === undefined) push(issues, `${path}.kind`, "missing_field", "kind 必须指定转场类型");
  let duration = readOptionalMediaTime(value, "duration", path, issues, { timebase, nonNegative: true });
  if (duration && duration.ticks <= 0) {
    push(issues, `${path}.duration`, "invalid_range", "转场时长必须大于 0");
    duration = undefined;
  }
  if (duration && clipDuration && compareMediaTime(duration, clipDuration) > 0) {
    push(issues, `${path}.duration`, "out_of_bounds", "转场时长不得超过 clip.duration");
  }
  const easing = readEasing(value.easing, `${path}.easing`, issues);
  const direction = readOptionalEnum(value.direction, `${path}.direction`, DIRECTIONS, issues);
  if (!kind || !duration) return undefined;
  return {
    kind,
    duration,
    ...(easing !== undefined ? { easing } : {}),
    ...(direction !== undefined ? { direction } : {}),
  };
}

function readAnimations(
  value: unknown,
  path: string,
  timebase: number,
  clipDuration: MediaTime | undefined,
  issues: TimelineIssue[],
): AnimationCurve[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "animations 必须是数组");
    return undefined;
  }
  const curves: AnimationCurve[] = [];
  const properties = new Set<AnimationProperty>();
  value.forEach((entry, curveIndex) => {
    const curvePath = `${path}[${curveIndex}]`;
    if (!isRecord(entry)) {
      push(issues, curvePath, "invalid_type", "动画曲线必须是对象");
      return;
    }
    const property = isOneOf(entry.property, ANIMATION_PROPERTIES) ? entry.property : undefined;
    if (!property) {
      push(issues, `${curvePath}.property`, "invalid_enum", `property 必须是 ${ANIMATION_PROPERTIES.join("/")} 之一`);
    } else if (properties.has(property)) {
      push(issues, `${curvePath}.property`, "invalid_animation", `property ${property} 重复`);
    } else {
      properties.add(property);
    }
    const keyframesValue = entry.keyframes;
    if (!Array.isArray(keyframesValue)) {
      push(issues, `${curvePath}.keyframes`, "missing_field", "keyframes 必须是数组");
      return;
    }
    if (keyframesValue.length === 0) {
      push(issues, `${curvePath}.keyframes`, "invalid_animation", "至少需要一个关键帧");
      return;
    }
    const keyframes: Keyframe[] = [];
    let previous: MediaTime | undefined;
    keyframesValue.forEach((frame, frameIndex) => {
      const framePath = `${curvePath}.keyframes[${frameIndex}]`;
      if (!isRecord(frame)) {
        push(issues, framePath, "invalid_type", "关键帧必须是对象");
        return;
      }
      const time = readMediaTime(frame.time, `${framePath}.time`, issues, { timebase, nonNegative: true });
      if (time) {
        if (clipDuration && compareMediaTime(time, clipDuration) > 0) {
          push(issues, `${framePath}.time`, "out_of_bounds", "关键帧时间不得超过 clip.duration");
        }
        if (previous && compareMediaTime(time, previous) <= 0) {
          push(issues, `${framePath}.time`, "invalid_animation", "关键帧时间必须严格递增");
        }
        previous = time;
      }
      const frameValue = readFiniteNumber(frame.value, `${framePath}.value`, issues);
      if (frameValue !== undefined && property === "opacity" && (frameValue < 0 || frameValue > 1)) {
        push(issues, `${framePath}.value`, "invalid_range", "opacity 关键帧必须在 0..1");
      }
      if (frameValue !== undefined && property === "volume" && frameValue < 0) {
        push(issues, `${framePath}.value`, "invalid_range", "volume 关键帧不得为负");
      }
      const easing = readEasing(frame.easing, `${framePath}.easing`, issues);
      if (time && frameValue !== undefined) {
        keyframes.push({ time, value: frameValue, ...(easing !== undefined ? { easing } : {}) });
      }
    });
    if (property && keyframes.length === keyframesValue.length) curves.push({ property, keyframes });
  });
  return curves;
}

function readEffectParamValue(
  param: TimelineEffectParam,
  value: unknown,
  path: string,
  issues: TimelineIssue[],
): TimelineEffectParamValue | undefined {
  if (param.kind === "number") {
    return readFiniteNumber(value, path, issues, { min: param.min, max: param.max });
  }
  if (param.kind === "select") {
    const allowed = param.options?.map(option => option.value) ?? [];
    if (typeof value !== "string" || !allowed.includes(value)) {
      push(issues, path, "invalid_enum", `必须是 ${allowed.join("/")} 之一`);
      return undefined;
    }
    return value;
  }
  // ACT: file 参数是工作区相对路径，规则与 effects.ts 的 normalizeTimelineEffectParams 同一口径。
  if (param.kind === "file") {
    if (typeof value !== "string") {
      push(issues, path, "invalid_type", "必须是工作区相对路径字符串");
      return undefined;
    }
    const trimmed = value.trim();
    if (!trimmed) return "";
    const maxLength = param.maxLength ?? 4096;
    if (trimmed.length > maxLength) {
      push(issues, path, "invalid_range", `路径长度不能超过 ${maxLength} 个字符`);
      return undefined;
    }
    if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.split(/[\\/]/).some(part => part === "..")) {
      push(issues, path, "invalid_enum", "必须使用工作区相对路径，不能是绝对路径或包含 ..");
      return undefined;
    }
    return trimmed;
  }
  if (typeof value !== "boolean") {
    push(issues, path, "invalid_type", "必须是布尔值");
    return undefined;
  }
  return value;
}

function readEffects(
  value: unknown,
  path: string,
  trackKind: TimelineTrackKind | undefined,
  assetKind: TimelineAssetKind | undefined,
  issues: TimelineIssue[],
  options: { maxCount?: number; ownerLabel?: string } = {},
): TimelineClipEffect[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "effects 必须是数组");
    return undefined;
  }
  const maxCount = options.maxCount ?? maxClipEffects;
  if (value.length > maxCount) {
    push(issues, path, "invalid_range", `${options.ownerLabel ?? "每个片段"}最多 ${maxCount} 个效果（实际 ${value.length} 个）`);
  }
  const effects: TimelineClipEffect[] = [];
  const instanceIds = new Set<string>();
  value.forEach((entry, index) => {
    const effectPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      push(issues, effectPath, "invalid_type", "效果实例必须是对象");
      return;
    }
    const id = readRequiredString(entry, "id", effectPath, issues);
    if (id) {
      if (instanceIds.has(id)) push(issues, `${effectPath}.id`, "duplicate_id", `效果实例 id ${id} 重复`);
      else instanceIds.add(id);
    }
    const effectId = readRequiredString(entry, "effectId", effectPath, issues);
    const def = effectId ? findTimelineEffect(effectId) : undefined;
    if (effectId && !def) {
      push(issues, `${effectPath}.effectId`, "invalid_reference", `未知效果「${effectId}」`);
    }
    // ACT: 效果按注册表的 scope 匹配片段：画面效果只挂视频轨视频/图片，音频效果只挂带音轨的片段；
    // 嵌套序列片段整体不允许效果，由 readClip 单独报「请进入嵌套序列内部添加效果」。
    if (def && trackKind !== undefined && assetKind !== undefined && assetKind !== "timeline" && !clipSupportsEffectScope(trackKind, assetKind, def.scope)) {
      push(
        issues,
        effectPath,
        "invalid_reference",
        def.scope === "audio"
          ? `效果「${def.name}」需要片段带音轨：请改加到音频轨的音频片段或带原声的视频片段上`
          : `效果「${def.name}」只作用于画面：请改加到视频轨的视频或图片片段上`,
      );
    }
    const enabled = readOptionalBoolean(entry, "enabled", effectPath, issues);
    let params: TimelineEffectParams | undefined;
    if (entry.params !== undefined) {
      if (!isRecord(entry.params)) {
        push(issues, `${effectPath}.params`, "invalid_type", "params 必须是对象");
      } else if (!def) {
        // 未知效果已报错，参数结构不再重复校验。
        params = { ...entry.params } as TimelineEffectParams;
      } else {
        params = {};
        for (const [key, paramValue] of Object.entries(entry.params)) {
          const param = def.params.find(item => item.key === key);
          if (!param) {
            push(issues, `${effectPath}.params.${key}`, "invalid_reference", `效果「${def.name}」没有参数 ${key}`);
            continue;
          }
          const normalized = readEffectParamValue(param, paramValue, `${effectPath}.params.${key}`, issues);
          if (normalized !== undefined) params[key] = normalized;
        }
      }
    }
    if (id && effectId) {
      effects.push({
        id,
        effectId,
        ...(enabled !== undefined ? { enabled } : {}),
        ...(params !== undefined ? { params } : {}),
      });
    }
  });
  return effects.length ? effects : undefined;
}

/**
 * 主效果总线：复用片段效果的字段校验，再收紧为「最多 4 个、只允许画面效果」。
 * ACT: 主效果作用于最终合成画面，没有轨道语义，因此音频效果在这里直接拒绝并指向片段。
 */
function readMasterEffects(value: unknown, path: string, issues: TimelineIssue[]): TimelineClipEffect[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "masterEffects 必须是数组");
    return undefined;
  }
  const effects = readEffects(value, path, undefined, undefined, issues, {
    maxCount: maxMasterEffects,
    ownerLabel: "主效果总线",
  });
  effects?.forEach((instance, index) => {
    const def = findTimelineEffect(instance.effectId);
    if (def && def.scope !== "video") {
      push(
        issues,
        `${path}[${index}]`,
        "invalid_reference",
        `主效果总线只接受画面效果，「${def.name}」是音频效果：请改加到对应片段的声音上`,
      );
    }
  });
  return effects;
}

/**
 * 速度曲线校验：控制点个数、首末点与源窗口/时长的对应关系、双轴严格递增，以及与 speed/倒放/定格/片段类型的互斥。
 * ACT: 有速度曲线时 clip.duration 由末点决定，不再套用 round(源窗口 / speed) 公式。
 */
function readTimeMap(
  value: unknown,
  path: string,
  clip: {
    duration?: MediaTime;
    trimIn?: MediaTime;
    trimOut?: MediaTime;
    assetKind?: TimelineAssetKind;
    reverse?: boolean;
    freeze?: boolean;
    speed?: number;
  },
  issues: TimelineIssue[],
): TimelineTimeMapPoint[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    push(issues, path, "invalid_type", "timeMap 必须是控制点数组");
    return undefined;
  }
  if (clip.assetKind !== undefined && clip.assetKind !== "video" && clip.assetKind !== "audio" && clip.assetKind !== "timeline") {
    push(issues, path, "invalid_time_map", "速度曲线只支持视频或音频片段，以及嵌套序列片段；图片/文字片段不支持");
  }
  if (clip.reverse === true) push(issues, path, "invalid_time_map", "倒放片段不支持速度曲线");
  if (clip.freeze === true) push(issues, path, "invalid_time_map", "定格片段不支持速度曲线");
  if (clip.speed !== undefined) push(issues, path, "invalid_time_map", "速度曲线与恒定速度不能同时设置，请清除 speed");
  if (value.length < 2) {
    push(issues, path, "invalid_time_map", "速度曲线至少需要 2 个控制点");
    return undefined;
  }
  const points: TimelineTimeMapPoint[] = [];
  let previousAtTicks: number | undefined;
  let previousSourceTicks: number | undefined;
  value.forEach((entry, index) => {
    const pointPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      push(issues, pointPath, "invalid_type", "控制点必须是 { atTicks, sourceTicks } 对象");
      return;
    }
    const atTicks = readTicks(entry.atTicks, `${pointPath}.atTicks`, issues, { min: 0 });
    const sourceTicks = readTicks(entry.sourceTicks, `${pointPath}.sourceTicks`, issues, { min: 0 });
    if (atTicks === undefined || sourceTicks === undefined) return;
    if (previousAtTicks !== undefined && atTicks <= previousAtTicks) {
      push(issues, `${pointPath}.atTicks`, "invalid_time_map", "控制点 atTicks 必须严格递增");
    }
    if (previousSourceTicks !== undefined && sourceTicks <= previousSourceTicks) {
      push(issues, `${pointPath}.sourceTicks`, "invalid_time_map", "控制点 sourceTicks 必须严格递增");
    }
    previousAtTicks = atTicks;
    previousSourceTicks = sourceTicks;
    points.push({ atTicks, sourceTicks });
  });
  if (points.length !== value.length) return undefined;
  // ACT: 每个控制点区间的源/时间轴倍率必须落在允许的 0.1–10 区间，否则导出 atempo/setpts 会失控。
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1]!;
    const current = points[index]!;
    const atDelta = current.atTicks - previous.atTicks;
    const sourceDelta = current.sourceTicks - previous.sourceTicks;
    if (atDelta <= 0 || sourceDelta <= 0) continue;
    const ratio = sourceDelta / atDelta;
    if (ratio < 0.1 - 1e-9 || ratio > 10 + 1e-9) {
      push(
        issues,
        `${path}[${index}]`,
        "invalid_time_map",
        `速度曲线第 ${index} 段倍率 ${ratio.toFixed(3)}× 超出 0.1–10 范围；请调整控制点间距`,
      );
    }
  }
  const first = points[0]!;
  const last = points[points.length - 1]!;
  if (first.atTicks !== 0) {
    push(issues, `${path}[0].atTicks`, "invalid_time_map", "速度曲线首点必须是 0（相对片段起点）");
  }
  if (clip.duration && last.atTicks !== clip.duration.ticks) {
    push(issues, `${path}[${points.length - 1}].atTicks`, "invalid_time_map", `速度曲线末点必须等于片段时长（${clip.duration.ticks} tick）`);
  }
  if (clip.trimIn && first.sourceTicks !== clip.trimIn.ticks) {
    push(issues, `${path}[0].sourceTicks`, "invalid_time_map", `速度曲线首点 sourceTicks 必须等于源入点（${clip.trimIn.ticks} tick）`);
  }
  if (clip.trimOut && last.sourceTicks !== clip.trimOut.ticks) {
    push(issues, `${path}[${points.length - 1}].sourceTicks`, "invalid_time_map", `速度曲线末点 sourceTicks 必须等于源出点（${clip.trimOut.ticks} tick）`);
  }
  const trimInTicks = clip.trimIn?.ticks;
  const trimOutTicks = clip.trimOut?.ticks;
  if (trimInTicks !== undefined && trimOutTicks !== undefined) {
    points.forEach((point, index) => {
      if (point.sourceTicks < trimInTicks || point.sourceTicks > trimOutTicks) {
        push(issues, `${path}[${index}].sourceTicks`, "out_of_bounds", "控制点 sourceTicks 必须落在源窗口 [trimIn, trimOut] 内");
      }
    });
  }
  return points;
}

function readClip(
  value: unknown,
  path: string,
  timebase: number,
  trackKind: TimelineTrackKind | undefined,
  clipIds: Set<string>,
  issues: TimelineIssue[],
): TimelineClip | undefined {
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "clip 必须是对象");
    return undefined;
  }
  const id = readId(value, path, issues);
  if (id) {
    if (clipIds.has(id)) push(issues, `${path}.id`, "duplicate_id", `clip id ${id} 重复`);
    else clipIds.add(id);
  }
  const name = readOptionalString(value, "name", path, issues);
  const text = readOptionalString(value, "text", path, issues);
  if (text !== undefined && text.trim().length > 2000) {
    push(issues, `${path}.text`, "invalid_range", "text 去空白后不得超过 2000 个字符");
  }
  const assetRef = readAssetRef(value.assetRef, `${path}.assetRef`, timebase, issues);
  if (assetRef && trackKind && !COMPATIBLE_ASSETS[trackKind].includes(assetRef.kind)) {
    push(
      issues,
      `${path}.assetRef.kind`,
      "invalid_reference",
      assetRef.kind === "timeline"
        ? `嵌套序列只能放在视频轨上，${trackKind} 轨不支持`
        : `${trackKind} 轨道不接受 ${assetRef.kind} 资产（允许：${COMPATIBLE_ASSETS[trackKind].join("/")}）`,
    );
  }
  const textStyle = readSubtitleStyle(value.textStyle, `${path}.textStyle`, issues, "textStyle");
  if (value.textStyle !== undefined && assetRef && assetRef.kind !== "text") {
    push(issues, `${path}.textStyle`, "invalid_reference", "textStyle 只允许出现在文字片段（assetRef.kind=text）上");
  }
  const followsClipId = readOptionalString(value, "followsClipId", path, issues);
  if (followsClipId !== undefined) {
    if (!followsClipId.trim()) {
      push(issues, `${path}.followsClipId`, "missing_field", "followsClipId 必须是非空字符串");
    } else if (assetRef && assetRef.kind !== "text") {
      push(issues, `${path}.followsClipId`, "invalid_reference", "只有文字片段可以跟随源片段");
    }
  }
  const rawFollowOffset = readOptionalNumber(value, "followOffsetTicks", path, issues, { min: 0 });
  const followOffsetTicks = rawFollowOffset !== undefined && Number.isSafeInteger(rawFollowOffset) ? rawFollowOffset : undefined;
  if (rawFollowOffset !== undefined && followOffsetTicks === undefined) {
    push(issues, `${path}.followOffsetTicks`, "invalid_type", "followOffsetTicks 必须是整数 tick");
  }
  if (followOffsetTicks !== undefined && followsClipId === undefined) {
    push(issues, `${path}.followOffsetTicks`, "invalid_reference", "followOffsetTicks 需要同时设置 followsClipId");
  }
  const start = readMediaTime(value.start, `${path}.start`, issues, { timebase, nonNegative: true });
  let duration = readMediaTime(value.duration, `${path}.duration`, issues, { timebase, nonNegative: true });
  if (duration && duration.ticks <= 0) {
    push(issues, `${path}.duration`, "invalid_range", "clip.duration 必须大于 0");
    duration = undefined;
  }
  const trimIn = readMediaTime(value.trimIn, `${path}.trimIn`, issues, { timebase, nonNegative: true });
  const trimOut = readMediaTime(value.trimOut, `${path}.trimOut`, issues, { timebase, nonNegative: true });
  const speed = readOptionalNumber(value, "speed", path, issues, { min: minClipSpeed, max: maxClipSpeed });
  // speed 非法时已报错，不再用回退的 1 倍速额外报一条 duration 不符，避免把用户指向错误字段。
  const speedInvalid = value.speed !== undefined && speed === undefined;
  if (speed !== undefined && assetRef?.kind === "text") {
    push(issues, `${path}.speed`, "invalid_range", "文字/字幕片段不支持变速");
  }
  const reverse = readOptionalBoolean(value, "reverse", path, issues);
  const freeze = readOptionalBoolean(value, "freeze", path, issues);
  if (reverse === true && assetRef?.kind === "text") {
    push(issues, `${path}.reverse`, "invalid_range", "文字/字幕片段不支持倒放");
  }
  if (freeze === true && assetRef?.kind === "text") {
    push(issues, `${path}.freeze`, "invalid_range", "文字/字幕片段不支持定格");
  }
  if (reverse === true && freeze === true) {
    push(issues, `${path}.freeze`, "invalid_range", "倒放与定格不能同时设置");
  }
  // ACT: 定格只保留一帧，变速会改变定格段的时间轴时长，语义含糊；只允许原速，需要变速请先关定格。
  if (freeze === true && !speedInvalid && (speed ?? 1) !== 1) {
    push(issues, `${path}.speed`, "invalid_range", "定格片段只能使用 1 倍速");
  }
  const timeMap = readTimeMap(value.timeMap, `${path}.timeMap`, {
    ...(duration ? { duration } : {}),
    ...(trimIn ? { trimIn } : {}),
    ...(trimOut ? { trimOut } : {}),
    ...(assetRef ? { assetKind: assetRef.kind } : {}),
    ...(reverse === true ? { reverse: true } : {}),
    ...(freeze === true ? { freeze: true } : {}),
    ...(speed !== undefined && speed !== 1 ? { speed } : {}),
  }, issues);
  if (trimIn && trimOut) {
    if (trimOut.ticks <= trimIn.ticks) {
      push(issues, `${path}.trimOut`, "invalid_range", "trimOut 必须大于 trimIn");
    } else if (duration && !speedInvalid && value.timeMap === undefined) {
      const effectiveSpeed = speed ?? 1;
      const expected = sourceWindowToTimelineTicks(trimOut.ticks - trimIn.ticks, effectiveSpeed);
      if (duration.ticks !== expected) {
        push(
          issues,
          `${path}.duration`,
          "invalid_duration",
          `duration 必须等于 round((trimOut - trimIn) / speed)（speed=${effectiveSpeed} 时应为 ${expected} tick，实际 ${duration.ticks} tick）`,
        );
      }
    }
  }
  if (trimOut && assetRef?.sourceDuration && trimOut.ticks > assetRef.sourceDuration.ticks) {
    push(issues, `${path}.trimOut`, "out_of_bounds", "trimOut 超出 assetRef.sourceDuration");
  }
  const transform = readTransform(value.transform, `${path}.transform`, issues);
  const volume = readOptionalNumber(value, "volume", path, issues, { min: 0 });
  const audioFade = readAudioFade(value.audioFade, `${path}.audioFade`, timebase, duration, issues);
  const transition = readTransition(value.transition, `${path}.transition`, timebase, duration, issues);
  const animations = readAnimations(value.animations, `${path}.animations`, timebase, duration, issues);
  const effects = readEffects(value.effects, `${path}.effects`, trackKind, assetRef?.kind, issues);
  if (assetRef?.kind === "timeline") {
    // ACT: 嵌套片段整体作为一段画面，效果与正文都由嵌套内部处理；定格没有可展开的画面语义。
    if (value.effects !== undefined && Array.isArray(value.effects) && value.effects.length > 0) {
      push(issues, `${path}.effects`, "invalid_nested", "嵌套序列片段不能直接添加效果，请进入嵌套序列内部添加效果");
    }
    if (text !== undefined) {
      push(issues, `${path}.text`, "invalid_nested", "嵌套序列片段不支持文字正文，请进入嵌套序列内部添加文字");
    }
    if (freeze === true) {
      push(issues, `${path}.freeze`, "invalid_nested", "嵌套序列片段不支持定格，请进入嵌套序列内部处理");
    }
  }
  const enabled = readOptionalBoolean(value, "enabled", path, issues);
  const metadata = readMetadata(value, path, issues);
  if (!id || !assetRef || !start || !duration || !trimIn || !trimOut) return undefined;
  return {
    id,
    assetRef,
    start,
    duration,
    trimIn,
    trimOut,
    ...(speed !== undefined && speed !== 1 ? { speed } : {}),
    ...(reverse === true ? { reverse: true } : {}),
    ...(freeze === true ? { freeze: true } : {}),
    ...(timeMap !== undefined ? { timeMap } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(textStyle !== undefined ? { textStyle } : {}),
    ...(followsClipId !== undefined && followsClipId.trim() ? { followsClipId } : {}),
    ...(followOffsetTicks !== undefined ? { followOffsetTicks } : {}),
    ...(transform !== undefined ? { transform } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(audioFade !== undefined ? { audioFade } : {}),
    ...(transition !== undefined ? { transition } : {}),
    ...(animations !== undefined ? { animations } : {}),
    ...(effects !== undefined ? { effects } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function readTrack(
  value: unknown,
  path: string,
  timebase: number,
  trackIds: Set<string>,
  clipIds: Set<string>,
  issues: TimelineIssue[],
): TimelineTrack | undefined {
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "track 必须是对象");
    return undefined;
  }
  const id = readId(value, path, issues);
  if (id) {
    if (trackIds.has(id)) push(issues, `${path}.id`, "duplicate_id", `track id ${id} 重复`);
    else trackIds.add(id);
  }
  const kind = readOptionalEnum(value.kind, `${path}.kind`, TRACK_KINDS, issues);
  if (value.kind === undefined) push(issues, `${path}.kind`, "missing_field", "kind 必须是 video/audio/text/effect");
  const name = readOptionalString(value, "name", path, issues);
  const muted = readOptionalBoolean(value, "muted", path, issues);
  const locked = readOptionalBoolean(value, "locked", path, issues);
  const hidden = readOptionalBoolean(value, "hidden", path, issues);
  const volume = readOptionalNumber(value, "volume", path, issues, { min: 0 });
  const opacity = readOptionalNumber(value, "opacity", path, issues, { min: 0, max: 1 });
  const solo = readOptionalBoolean(value, "solo", path, issues);
  const ducking = readDucking(value.ducking, `${path}.ducking`, kind, issues);
  const pan = readOptionalNumber(value, "pan", path, issues, { min: -1, max: 1 });
  if (value.pan !== undefined && kind !== undefined && kind !== "audio") {
    push(issues, `${path}.pan`, "invalid_type", "只有音频轨支持声像");
  }
  const limiter = readAudioLimiter(value.limiter, `${path}.limiter`, issues);
  if (value.limiter !== undefined && kind !== undefined && kind !== "audio") {
    push(issues, `${path}.limiter`, "invalid_type", "只有音频轨支持轨道限幅器");
  }
  const busId = readOptionalString(value, "busId", path, issues);
  if (value.busId !== undefined && kind !== undefined && kind !== "audio") {
    push(issues, `${path}.busId`, "invalid_type", "只有音频轨可以分配音频总线");
  }
  const metadata = readMetadata(value, path, issues);
  const clips: TimelineClip[] = [];
  const clipsValue = value.clips;
  if (!Array.isArray(clipsValue)) {
    push(issues, `${path}.clips`, "missing_field", "clips 必须是数组（空轨用 []）");
  } else {
    let previousStart: MediaTime | undefined;
    let previousEnd: MediaTime | undefined;
    clipsValue.forEach((entry, clipIndex) => {
      const clip = readClip(entry, `${path}.clips[${clipIndex}]`, timebase, kind, clipIds, issues);
      if (!clip) return;
      if (previousStart && compareMediaTime(clip.start, previousStart) < 0) {
        push(issues, `${path}.clips[${clipIndex}].start`, "unsorted", "同一轨道内 clips 必须按 start 升序");
      } else if (previousEnd && compareMediaTime(clip.start, previousEnd) < 0) {
        push(issues, `${path}.clips[${clipIndex}].start`, "overlap", "同一轨道内 clips 不得重叠");
      }
      previousStart = clip.start;
      previousEnd = addMediaTime(clip.start, clip.duration);
      clips.push(clip);
    });
  }
  if (!id || !kind) return undefined;
  return {
    id,
    kind,
    clips,
    ...(name !== undefined ? { name } : {}),
    ...(muted !== undefined ? { muted } : {}),
    ...(locked !== undefined ? { locked } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(opacity !== undefined ? { opacity } : {}),
    ...(solo !== undefined ? { solo } : {}),
    ...(ducking !== undefined ? { ducking } : {}),
    ...(pan !== undefined ? { pan } : {}),
    ...(limiter !== undefined ? { limiter } : {}),
    ...(busId !== undefined ? { busId } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

/** 校验可选项。 */
export interface TimelineValidationOptions {
  /** 当前时间轴在嵌套链中的层数，根时间轴为 1；超过 maxNestedTimelineDepth 拒绝。 */
  nestedDepth?: number;
}

/**
 * 校验任意输入是否为合法的 Timeline。
 * 不抛异常，收集全部问题返回；调用方可一次性展示或记录日志。
 */
export function validateTimeline(input: unknown, options: TimelineValidationOptions = {}): TimelineValidationResult {
  const issues: TimelineIssue[] = [];
  if (!isRecord(input)) {
    push(issues, "$", "not_object", "时间轴必须是对象");
    return { ok: false, issues };
  }
  const nestedDepth = options.nestedDepth ?? 1;
  if (!Number.isSafeInteger(nestedDepth) || nestedDepth < 1) {
    push(issues, "$", "invalid_nested", "nestedDepth 必须是不小于 1 的整数");
  } else if (nestedDepth > maxNestedTimelineDepth) {
    push(issues, "$", "invalid_nested", `嵌套层数不能超过 ${maxNestedTimelineDepth} 层，请减少嵌套或展开后再编辑`);
  }
  if (input.version !== TIMELINE_SCHEMA_VERSION) {
    push(issues, "$.version", "invalid_version", `version 必须为 ${TIMELINE_SCHEMA_VERSION}`);
  }
  // ACT: 校验调用本身必须保留（写入 issues）；结果未被后续使用，直接丢弃返回值。
  readId(input, "$", issues);
  readOptionalString(input, "name", "$", issues);
  readSubtitleStyle(input.subtitleStyle, "$.subtitleStyle", issues);
  readMasterAudio(input.masterAudio, "$.masterAudio", issues);
  const audioBuses = readAudioBuses(input.audioBuses, "$.audioBuses", issues);
  readMasterEffects(input.masterEffects, "$.masterEffects", issues);
  readMetadata(input, "$", issues);
  const timebaseValue = input.timebase;
  if (!Number.isSafeInteger(timebaseValue) || (timebaseValue as number) <= 0) {
    push(issues, "$.timebase", "invalid_timebase", "timebase 必须是正整数");
    return { ok: false, issues };
  }
  const timebase = timebaseValue as number;
  const fps = readFrameRate(input.fps, "$.fps", issues);
  readMarkers(input.markers, "$.markers", timebase, issues);
  const tracks: TimelineTrack[] = [];
  let computedDuration = createMediaTime(0, timebase);
  // 兼容旧快照：早期 duration 计入隐藏/禁用片段，归一化后会写回渲染时长。
  let legacyDuration = createMediaTime(0, timebase);
  const tracksValue = input.tracks;
  if (!Array.isArray(tracksValue)) {
    push(issues, "$.tracks", "missing_field", "tracks 必须是数组（可为空）");
  } else {
    const trackIds = new Set<string>();
    const clipIds = new Set<string>();
    tracksValue.forEach((entry, trackIndex) => {
      const track = readTrack(entry, `$.tracks[${trackIndex}]`, timebase, trackIds, clipIds, issues);
      if (!track) return;
      tracks.push(track);
      for (const clip of track.clips) {
        const end = addMediaTime(clip.start, clip.duration);
        if (compareMediaTime(end, legacyDuration) > 0) legacyDuration = end;
        if (track.hidden || clip.enabled === false) continue;
        if (compareMediaTime(end, computedDuration) > 0) computedDuration = end;
      }
    });
  }
  readSeamTransitions(input.seamTransitions, "$.seamTransitions", timebase, tracks, issues);
  const frame = fps ? Math.max(1, Math.round((timebase * fps.denominator) / fps.numerator)) : 1;
  const multicamGroups = readMulticamGroups(input.multicamGroups, "$.multicamGroups", frame, tracks, issues);
  readMulticamSwitches(input.multicamSwitches, "$.multicamSwitches", multicamGroups, issues);
  validateBusReferences(tracks, audioBuses ?? [], issues);
  validateDuckingReferences(tracks, issues);
  validateFollowReferences(tracks, issues);
  const declaredDuration = readOptionalMediaTime(input, "duration", "$", issues, { timebase, nonNegative: true });
  if (declaredDuration && compareMediaTime(declaredDuration, computedDuration) !== 0 && compareMediaTime(declaredDuration, legacyDuration) !== 0) {
    push(
      issues,
      "$.duration",
      "invalid_duration",
      `duration 是派生字段，应为 ${computedDuration.ticks} tick（实际 ${declaredDuration.ticks}）`,
    );
  }
  // ACT: warning 只提示不阻断；只有 error 级问题会让 ok 为 false。
  const ok = !issues.some(issue => issue.severity !== "warning");
  return {
    ok,
    issues,
    duration: computedDuration,
    ...(ok ? { timeline: input as unknown as Timeline } : {}),
  };
}

/** 校验通过则返回原对象，否则抛出 TimelineValidationError（携带全部 issues）。 */
export function assertValidTimeline(input: unknown, options: TimelineValidationOptions = {}): Timeline {
  const result = validateTimeline(input, options);
  if (!result.ok) throw new TimelineValidationError(result.issues);
  return result.timeline!;
}
