// ACT: 手写轻量校验，不引入 zod 等新依赖。
import { addMediaTime, compareMediaTime, createMediaTime, TIMELINE_SCHEMA_VERSION } from "./types.ts";
import type {
  AnimationCurve,
  AnimationProperty,
  Easing,
  FrameRate,
  Keyframe,
  MediaTime,
  Timeline,
  TimelineAssetKind,
  TimelineAssetRef,
  TimelineClip,
  TimelinePoint,
  TimelineSubtitleStyle,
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
  | "invalid_animation";

/** 单条校验问题。path 使用 `tracks[0].clips[1].trimIn` 形式，便于 UI/日志定位。 */
export interface TimelineIssue {
  path: string;
  code: TimelineIssueCode;
  message: string;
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
const ASSET_KINDS: readonly TimelineAssetKind[] = ["video", "audio", "image", "text"];
const ANIMATION_PROPERTIES: readonly AnimationProperty[] = ["position.x", "position.y", "scale.x", "scale.y", "rotation", "opacity", "volume"];
const EASINGS: readonly Easing[] = ["linear", "easeIn", "easeOut", "easeInOut", "step"];
const TRANSITION_KINDS: readonly TimelineTransitionKind[] = ["fade", "crossfade", "slide", "wipe", "dipToBlack"];
const DIRECTIONS = ["left", "right", "up", "down"] as const;
const subtitleAlignments: readonly SubtitleAlignment[] = ["left", "center", "right"];

/** 轨道类型与资产原生类型的兼容表。 */
const COMPATIBLE_ASSETS: Record<TimelineTrackKind, readonly TimelineAssetKind[]> = {
  video: ["video", "image"],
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

function readSubtitleStyle(value: unknown, path: string, issues: TimelineIssue[]): TimelineSubtitleStyle | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    push(issues, path, "invalid_type", "subtitleStyle 必须是对象");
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

function readMetadata(value: Record<string, unknown>, path: string, issues: TimelineIssue[]): Record<string, unknown> | undefined {
  const metadata = value.metadata;
  if (metadata === undefined) return undefined;
  if (!isRecord(metadata)) {
    push(issues, `${path}.metadata`, "invalid_type", "metadata 必须是对象");
    return undefined;
  }
  return { ...metadata };
}

function readAssetRef(value: unknown, path: string, timebase: number, issues: TimelineIssue[]): TimelineAssetRef | undefined {
  if (!isRecord(value)) {
    push(issues, path, "missing_field", "assetRef 必须是对象");
    return undefined;
  }
  const assetId = readRequiredString(value, "assetId", path, issues);
  const kind = readOptionalEnum(value.kind, `${path}.kind`, ASSET_KINDS, issues);
  if (value.kind === undefined) push(issues, `${path}.kind`, "missing_field", "kind 必须是 video/audio/image/text");
  const canvasPath = readOptionalString(value, "canvasPath", path, issues);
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
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(shotId !== undefined ? { shotId } : {}),
    ...(assetPath !== undefined ? { path: assetPath } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(sourceDuration !== undefined ? { sourceDuration } : {}),
    ...(requestedDurationSeconds !== undefined ? { requestedDurationSeconds } : {}),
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
  const easing = readOptionalEnum(value.easing, `${path}.easing`, EASINGS, issues);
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
      const easing = readOptionalEnum(frame.easing, `${framePath}.easing`, EASINGS, issues);
      if (time && frameValue !== undefined) {
        keyframes.push({ time, value: frameValue, ...(easing !== undefined ? { easing } : {}) });
      }
    });
    if (property && keyframes.length === keyframesValue.length) curves.push({ property, keyframes });
  });
  return curves;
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
  const assetRef = readAssetRef(value.assetRef, `${path}.assetRef`, timebase, issues);
  if (assetRef && trackKind && !COMPATIBLE_ASSETS[trackKind].includes(assetRef.kind)) {
    push(
      issues,
      `${path}.assetRef.kind`,
      "invalid_reference",
      `${trackKind} 轨道不接受 ${assetRef.kind} 资产（允许：${COMPATIBLE_ASSETS[trackKind].join("/")}）`,
    );
  }
  const start = readMediaTime(value.start, `${path}.start`, issues, { timebase, nonNegative: true });
  let duration = readMediaTime(value.duration, `${path}.duration`, issues, { timebase, nonNegative: true });
  if (duration && duration.ticks <= 0) {
    push(issues, `${path}.duration`, "invalid_range", "clip.duration 必须大于 0");
    duration = undefined;
  }
  const trimIn = readMediaTime(value.trimIn, `${path}.trimIn`, issues, { timebase, nonNegative: true });
  const trimOut = readMediaTime(value.trimOut, `${path}.trimOut`, issues, { timebase, nonNegative: true });
  if (trimIn && trimOut) {
    if (trimOut.ticks <= trimIn.ticks) {
      push(issues, `${path}.trimOut`, "invalid_range", "trimOut 必须大于 trimIn");
    } else if (duration && duration.ticks !== trimOut.ticks - trimIn.ticks) {
      push(
        issues,
        `${path}.duration`,
        "invalid_duration",
        "duration 必须等于 trimOut - trimIn（当前版本不支持变速）",
      );
    }
  }
  if (trimOut && assetRef?.sourceDuration && trimOut.ticks > assetRef.sourceDuration.ticks) {
    push(issues, `${path}.trimOut`, "out_of_bounds", "trimOut 超出 assetRef.sourceDuration");
  }
  const transform = readTransform(value.transform, `${path}.transform`, issues);
  const volume = readOptionalNumber(value, "volume", path, issues, { min: 0 });
  const transition = readTransition(value.transition, `${path}.transition`, timebase, duration, issues);
  const animations = readAnimations(value.animations, `${path}.animations`, timebase, duration, issues);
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
    ...(name !== undefined ? { name } : {}),
    ...(transform !== undefined ? { transform } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(transition !== undefined ? { transition } : {}),
    ...(animations !== undefined ? { animations } : {}),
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
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

/**
 * 校验任意输入是否为合法的 Timeline。
 * 不抛异常，收集全部问题返回；调用方可一次性展示或记录日志。
 */
export function validateTimeline(input: unknown): TimelineValidationResult {
  const issues: TimelineIssue[] = [];
  if (!isRecord(input)) {
    push(issues, "$", "not_object", "时间轴必须是对象");
    return { ok: false, issues };
  }
  if (input.version !== TIMELINE_SCHEMA_VERSION) {
    push(issues, "$.version", "invalid_version", `version 必须为 ${TIMELINE_SCHEMA_VERSION}`);
  }
  const id = readId(input, "$", issues);
  const name = readOptionalString(input, "name", "$", issues);
  readSubtitleStyle(input.subtitleStyle, "$.subtitleStyle", issues);
  const metadata = readMetadata(input, "$", issues);
  const timebaseValue = input.timebase;
  if (!Number.isSafeInteger(timebaseValue) || (timebaseValue as number) <= 0) {
    push(issues, "$.timebase", "invalid_timebase", "timebase 必须是正整数");
    return { ok: false, issues };
  }
  const timebase = timebaseValue as number;
  const fps = readFrameRate(input.fps, "$.fps", issues);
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
  const declaredDuration = readOptionalMediaTime(input, "duration", "$", issues, { timebase, nonNegative: true });
  if (declaredDuration && compareMediaTime(declaredDuration, computedDuration) !== 0 && compareMediaTime(declaredDuration, legacyDuration) !== 0) {
    push(
      issues,
      "$.duration",
      "invalid_duration",
      `duration 是派生字段，应为 ${computedDuration.ticks} tick（实际 ${declaredDuration.ticks}）`,
    );
  }
  const ok = issues.length === 0;
  return {
    ok,
    issues,
    duration: computedDuration,
    ...(ok ? { timeline: input as unknown as Timeline } : {}),
  };
}

/** 校验通过则返回原对象，否则抛出 TimelineValidationError（携带全部 issues）。 */
export function assertValidTimeline(input: unknown): Timeline {
  const result = validateTimeline(input);
  if (!result.ok) throw new TimelineValidationError(result.issues);
  return result.timeline!;
}
