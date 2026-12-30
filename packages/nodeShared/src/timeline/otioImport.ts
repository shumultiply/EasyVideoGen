// ACT: OpenTimelineIO JSON（有限子集）→ 时间轴，与 otio.ts 的导出互为往返。
// 只恢复基础片段字段（时间/源窗口/媒体引用/变速/轨道状态），交换格式没有表达的能力逐项告警。
import {
  DEFAULT_TIMELINE_TIMEBASE,
  FRAME_RATE_30,
  TIMELINE_SCHEMA_VERSION,
  createFrameRate,
  createMediaTime,
  maxClipSpeed,
  minClipSpeed,
  sourceWindowToTimelineTicks,
  type FrameRate,
  type MediaTime,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAssetRef,
  type TimelineClip,
  type TimelineTrack,
} from "./types.ts";
import { validateTimeline } from "./validate.ts";

export interface OtioImportOptions {
  /** 目标时间基，缺省读根 metadata.easyvideogen.timebase，再缺省为 DEFAULT_TIMELINE_TIMEBASE。 */
  timebase?: number;
  /** 目标帧率，缺省读根 metadata.easyvideogen.fps，再按 global_start_time 的 rate 推断。 */
  fps?: FrameRate;
  /**
   * 该 OTIO 文件自身的工作区相对路径；媒体相对引用以它所在目录为基准，与导出保持一致。
   * 缺省时按导出默认目录 assets/timeline 解析带 `..` 的引用，无 `..` 的引用按工作区相对路径直接使用。
   */
  otioFilePath?: string;
}

export interface OtioImportResult {
  timeline: Timeline;
  warnings: string[];
  clipCount: number;
  trackCount: number;
}

/** 未指定 OTIO 文件路径时假定的目录；与 otio.ts 的导出默认目录一致。 */
const defaultOtioDirectory = "assets/timeline";

const assetKinds: readonly TimelineAssetKind[] = ["video", "audio", "image", "text", "timeline"];
const videoExtensions = new Set(["mp4", "mov", "mkv", "webm", "avi", "m4v", "mxf", "mts", "mpg", "mpeg", "ts"]);
const audioExtensions = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aif", "aiff"]);
const imageExtensions = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "avif", "heic"]);
/** 常见非整帧率；global_start_time 的 rate 是浮点，按这些有理数还原以避免 29.97 写成 30。 */
const ntscFrameRates: readonly FrameRate[] = [
  { numerator: 24_000, denominator: 1001 },
  { numerator: 30_000, denominator: 1001 },
  { numerator: 60_000, denominator: 1001 },
];
/** 与 validate.ts 的轨道/资产兼容表同口径；本模块只导入 video/audio 轨。 */
const compatibleAssets: Record<"video" | "audio", readonly TimelineAssetKind[]> = {
  video: ["video", "image", "timeline"],
  audio: ["audio", "video"],
};

interface ParseContext {
  timebase: number;
  warnings: string[];
  clipIds: Set<string>;
  trackIds: Set<string>;
  otioFilePath?: string;
  clipCount: number;
  trackCount: number;
  retimedCount: number;
  missingMediaCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function toPosixPath(path: string) {
  return path.replaceAll("\\", "/");
}

function posixSegments(path: string) {
  return toPosixPath(path).split("/").filter(segment => segment.length > 0 && segment !== ".");
}

function posixDirname(path: string) {
  const normalized = toPosixPath(path).replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "" : normalized.slice(0, index);
}

function isLocalAbsolutePath(path: string) {
  return path.startsWith("/") || /^[a-zA-Z]:\//.test(path);
}

function isUrlPath(path: string) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) && !isLocalAbsolutePath(path);
}

function isWorkspaceRelative(path: string) {
  return !isLocalAbsolutePath(path) && !isUrlPath(path) && posixSegments(path).every(segment => segment !== "..");
}

/** 以工作区根为基准拼接 posix 相对路径；越出根目录时返回 undefined。 */
function posixJoin(base: string, relative: string) {
  const segments = posixSegments(base);
  for (const segment of posixSegments(relative)) {
    if (segment === "..") {
      if (!segments.length) return undefined;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

/** 根节点 metadata 里 EVG 自己写的字段；不是对象时按没有处理。 */
function easyvideogenMetadata(node: Record<string, unknown>): Record<string, unknown> {
  const metadata = node.metadata;
  if (!isRecord(metadata)) return {};
  return isRecord(metadata.easyvideogen) ? metadata.easyvideogen : {};
}

function schemaName(node: Record<string, unknown>) {
  return typeof node.OTIO_SCHEMA === "string" ? node.OTIO_SCHEMA : "未知节点";
}

/** RationalTime（value/rate）→ tick；非法或溢出返回 undefined。 */
function rationalTicks(value: unknown, timebase: number): number | undefined {
  if (!isRecord(value)) return undefined;
  const rate = value.rate;
  const frames = value.value;
  if (!isFiniteNumber(rate) || rate <= 0 || !isFiniteNumber(frames)) return undefined;
  const ticks = Math.round((frames / rate) * timebase);
  return Number.isSafeInteger(ticks) ? ticks : undefined;
}

function inferAssetKindFromPath(path: string | undefined): TimelineAssetKind | undefined {
  if (!path) return undefined;
  const segments = posixSegments(path);
  const fileName = segments[segments.length - 1] ?? "";
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) return undefined;
  const extension = fileName.slice(dot + 1).toLowerCase();
  if (videoExtensions.has(extension)) return "video";
  if (audioExtensions.has(extension)) return "audio";
  if (imageExtensions.has(extension)) return "image";
  return undefined;
}

/** assetId 约定是 assets/<assetId>/ 的首段；无法判定时回落到文件名（去扩展名）。 */
function inferAssetIdFromPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const segments = posixSegments(path);
  if (segments[0] === "assets" && segments.length >= 3 && segments[1]) return segments[1];
  const fileName = segments[segments.length - 1];
  if (!fileName) return undefined;
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * media_reference.target_url → assetRef.path。
 * URL / 本地绝对路径无法可靠换算，直接拒绝；相对路径按 OTIO 文件目录（缺省按导出默认目录）换算。
 */
function resolveMediaPath(targetUrl: string, context: ParseContext, label: string): string | undefined {
  // ACT: OTIO 的 target_url 可能是 percent-encoded URL；只对合法转义解码，避免把正常文件名里的 % 弄坏。
  const percentEncoding = /%[0-9A-Fa-f]{2}/.test(targetUrl);
  let decoded = targetUrl.trim();
  if (percentEncoding) {
    try { decoded = decodeURIComponent(decoded); } catch { context.warnings.push(`片段「${label}」的媒体引用百分号编码无效（${targetUrl}），按原文处理`); }
  }
  const normalized = toPosixPath(decoded);
  if (!normalized) return undefined;
  if (isUrlPath(normalized)) {
    context.warnings.push(`片段「${label}」的媒体引用是 URL（${normalized}），无法对应工作区文件，已跳过该片段`);
    return undefined;
  }
  if (isLocalAbsolutePath(normalized)) {
    context.warnings.push(`片段「${label}」的媒体引用是本地绝对路径（${normalized}），无法对应工作区文件，已跳过该片段`);
    return undefined;
  }
  if (context.otioFilePath) {
    const joined = posixJoin(posixDirname(context.otioFilePath), normalized);
    if (joined && isWorkspaceRelative(joined)) return joined;
    context.warnings.push(`片段「${label}」的媒体引用超出工作区（${normalized}），已跳过该片段`);
    return undefined;
  }
  // ACT: 没有 OTIO 文件路径时只能按导出默认目录推断一层 ../ 的引用；无 ../ 的引用按工作区相对路径直用。
  const relativeSegments = posixSegments(normalized);
  if (!relativeSegments.includes("..")) {
    return isWorkspaceRelative(normalized) ? relativeSegments.join("/") : undefined;
  }
  const parentCount = relativeSegments.findIndex(segment => segment !== "..");
  if (parentCount > 1) {
    context.warnings.push(`片段「${label}」的媒体引用是 ${parentCount} 层相对路径（${normalized}），未提供 OTIO 文件路径时无法可靠换算，已跳过该片段`);
    return undefined;
  }
  const joined = posixJoin(defaultOtioDirectory, normalized);
  if (joined && isWorkspaceRelative(joined)) {
    context.warnings.push(`未提供 OTIO 文件路径，媒体引用按 ${defaultOtioDirectory} 目录解析相对路径`);
    return joined;
  }
  context.warnings.push(`片段「${label}」的媒体引用超出工作区（${normalized}），已跳过该片段`);
  return undefined;
}

/** 取 Clip 的媒体引用节点：Clip.2 支持多引用与 active 键，Clip.1 只有单引用。 */
function clipMediaReference(node: Record<string, unknown>): Record<string, unknown> | undefined {
  const references = node.media_references;
  if (isRecord(references)) {
    const activeKey = typeof node.active_media_reference_key === "string" ? node.active_media_reference_key : undefined;
    if (activeKey && isRecord(references[activeKey])) return references[activeKey] as Record<string, unknown>;
    const first = Object.values(references).find(isRecord);
    if (first) return first;
  }
  return isRecord(node.media_reference) ? node.media_reference : undefined;
}

function uniqueId(candidate: string | undefined, fallback: string, used: Set<string>) {
  let id = candidate && !used.has(candidate) ? candidate : fallback;
  let suffix = 2;
  while (used.has(id)) id = `${fallback}-${suffix++}`;
  used.add(id);
  return id;
}

function normalizeAssetKind(
  candidate: TimelineAssetKind | undefined,
  assetPath: string | undefined,
  trackKind: "video" | "audio",
  context: ParseContext,
  label: string,
): TimelineAssetKind {
  const fromPath = inferAssetKindFromPath(assetPath);
  const fallback: TimelineAssetKind = trackKind === "audio" ? "audio" : "video";
  const options = [candidate, fromPath, fallback].filter((kind): kind is TimelineAssetKind => kind !== undefined);
  for (const kind of options) {
    if (compatibleAssets[trackKind].includes(kind)) return kind;
  }
  context.warnings.push(`片段「${label}」的素材类型与轨道不匹配，已按 ${fallback} 导入`);
  return fallback;
}

/** 单个片段节点的解析结果；跳过的片段仍返回它占据的时间轴时长，后续片段不会前移。 */
interface ParsedClipNode {
  clip?: TimelineClip;
  timelineTicks: number;
}

function parseClip(
  node: Record<string, unknown>,
  childLabel: string,
  trackKind: "video" | "audio",
  startTicks: number,
  context: ParseContext,
): ParsedClipNode {
  const name = nonEmptyString(node.name);
  const label = name ?? childLabel;
  const easyvideogen = easyvideogenMetadata(node);
  const sourceRange = node.source_range;
  const range = isRecord(sourceRange) ? sourceRange : undefined;
  const trimInTicks = range ? rationalTicks(range.start_time, context.timebase) : undefined;
  const windowTicks = range ? rationalTicks(range.duration, context.timebase) : undefined;
  if (trimInTicks === undefined || windowTicks === undefined || windowTicks <= 0) {
    context.warnings.push(`片段「${label}」缺少可用的 source_range，已跳过`);
    return { timelineTicks: 0 };
  }

  // ACT: 只认识恒定速度的 LinearTimeWarp：source_range 是源窗口，时间轴时长按 time_scalar 换算；
  // 其他效果没有交换语义，逐项告警后忽略。
  let speed: number | undefined;
  const effects = Array.isArray(node.effects) ? node.effects : [];
  for (const effect of effects) {
    if (!isRecord(effect)) continue;
    const schema = schemaName(effect);
    if (schema !== "LinearTimeWarp.1") {
      context.warnings.push(`片段「${label}」的效果 ${schema} 暂不支持导入，已忽略`);
      continue;
    }
    const scalar = effect.time_scalar;
    if (!isFiniteNumber(scalar) || scalar < minClipSpeed || scalar > maxClipSpeed) {
      context.warnings.push(`片段「${label}」的变速倍数 ${String(scalar)} 超出 ${minClipSpeed}–${maxClipSpeed}，已按 1× 导入`);
      continue;
    }
    if (speed !== undefined) {
      context.warnings.push(`片段「${label}」包含多个时间效果，只使用第一个`);
      continue;
    }
    speed = scalar;
    context.retimedCount++;
  }
  const timelineTicks = speed !== undefined
    ? sourceWindowToTimelineTicks(windowTicks, speed)
    : Math.max(1, windowTicks);

  const reference = clipMediaReference(node);
  let assetPath: string | undefined;
  if (reference) {
    const schema = schemaName(reference);
    if (schema === "ExternalReference.1") {
      const targetUrl = typeof reference.target_url === "string" ? reference.target_url : "";
      assetPath = resolveMediaPath(targetUrl, context, label);
      if (!assetPath) {
        if (!targetUrl.trim()) context.warnings.push(`片段「${label}」的媒体引用缺少 target_url，已跳过`);
        return { timelineTicks };
      }
    } else if (schema === "MissingReference.1") {
      context.missingMediaCount++;
    } else {
      context.warnings.push(`片段「${label}」的媒体引用 ${schema} 暂不支持导入，已保留为无素材片段`);
    }
  } else {
    context.warnings.push(`片段「${label}」没有媒体引用，已保留为无素材片段`);
  }

  const rawKind = typeof easyvideogen.kind === "string" && (assetKinds as readonly string[]).includes(easyvideogen.kind)
    ? easyvideogen.kind as TimelineAssetKind
    : undefined;
  const canvasPath = nonEmptyString(easyvideogen.canvasPath);
  if (canvasPath !== undefined && !isWorkspaceRelative(canvasPath)) {
    context.warnings.push(`片段「${label}」的画布路径不是工作区相对路径，已忽略该字段`);
  }
  const assetCanvasPath = canvasPath !== undefined && isWorkspaceRelative(canvasPath) ? canvasPath : undefined;
  if (rawKind === "timeline") {
    if (!assetCanvasPath) {
      context.warnings.push(`片段「${label}」是嵌套序列但没有画布路径，无法导入，已跳过该片段`);
      return { timelineTicks };
    }
  }
  const kind = normalizeAssetKind(rawKind, assetPath, trackKind, context, label);
  const assetId = nonEmptyString(easyvideogen.assetId)
    ?? inferAssetIdFromPath(assetPath)
    ?? `asset-${context.clipCount + 1}`;
  const nodeId = nonEmptyString(easyvideogen.nodeId);
  const shotIdRaw = easyvideogen.shotId;
  const shotId = typeof shotIdRaw === "string" && shotIdRaw.length >= 1 && shotIdRaw.length <= 128 ? shotIdRaw : undefined;
  const assetRef: TimelineAssetRef = {
    assetId,
    kind,
    ...(assetCanvasPath !== undefined ? { canvasPath: assetCanvasPath } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(shotId !== undefined ? { shotId } : {}),
    ...(assetPath !== undefined ? { path: assetPath } : {}),
  };
  const clipId = uniqueId(nonEmptyString(easyvideogen.clipId), `clip-${context.clipCount + 1}`, context.clipIds);
  const text = typeof easyvideogen.text === "string" ? easyvideogen.text : undefined;
  const trimIn: MediaTime = createMediaTime(trimInTicks, context.timebase);
  const trimOut: MediaTime = createMediaTime(trimInTicks + windowTicks, context.timebase);
  context.clipCount++;
  return {
    timelineTicks,
    clip: {
      id: clipId,
      assetRef,
      start: createMediaTime(startTicks, context.timebase),
      duration: createMediaTime(timelineTicks, context.timebase),
      trimIn,
      trimOut,
      ...(speed !== undefined && speed !== 1 ? { speed } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(text !== undefined ? { text } : {}),
    },
  };
}

function gapTicks(node: Record<string, unknown>, timebase: number): number | undefined {
  const range = node.source_range;
  if (!isRecord(range)) return undefined;
  return rationalTicks(range.duration, timebase);
}

function parseTrack(node: unknown, index: number, context: ParseContext): TimelineTrack | undefined {
  if (!isRecord(node)) {
    context.warnings.push(`第 ${index + 1} 个轨道不是对象，已跳过`);
    return undefined;
  }
  const name = nonEmptyString(node.name);
  const label = name ?? `轨道 ${index + 1}`;
  const otioKind = node.kind;
  // ACT: OTIO 规范里 kind 缺省即 Video；只有显式写了其他不支持的类型才跳过整轨。
  const trackKind: "video" | "audio" | undefined = otioKind === undefined || otioKind === "Video" ? "video" : otioKind === "Audio" ? "audio" : undefined;
  if (!trackKind) {
    context.warnings.push(`轨道「${label}」类型 ${typeof otioKind === "string" ? otioKind : "未知"} 暂不支持导入，已跳过`);
    return undefined;
  }
  const easyvideogen = easyvideogenMetadata(node);
  const trackId = uniqueId(nonEmptyString(easyvideogen.trackId), `track-${index + 1}`, context.trackIds);
  const children = Array.isArray(node.children) ? node.children : [];
  if (!Array.isArray(node.children)) context.warnings.push(`轨道「${label}」缺少 children，已按空轨导入`);
  const clips: TimelineClip[] = [];
  let cursor = 0;
  children.forEach((child, childIndex) => {
    if (!isRecord(child)) {
      context.warnings.push(`轨道「${label}」第 ${childIndex + 1} 个节点不是对象，已跳过`);
      return;
    }
    const schema = schemaName(child);
    if (schema === "Gap.1") {
      const ticks = gapTicks(child, context.timebase);
      if (ticks === undefined) context.warnings.push(`轨道「${label}」的空隙缺少可用时长，已按 0 处理`);
      else cursor += ticks;
      return;
    }
    if (schema === "Clip.2" || schema === "Clip.1") {
      const parsed = parseClip(child, `片段 ${childIndex + 1}`, trackKind, cursor, context);
      if (parsed.clip) clips.push(parsed.clip);
      cursor += parsed.timelineTicks;
      return;
    }
    if (schema === "Transition.1") {
      context.warnings.push(`轨道「${label}」的转场暂不支持导入，已跳过`);
      return;
    }
    if (schema === "Marker.2") {
      context.warnings.push(`轨道「${label}」的 marker 暂不支持导入，已跳过`);
      return;
    }
    context.warnings.push(`轨道「${label}」中暂不支持的节点 ${schema}，已跳过`);
  });
  return {
    id: trackId,
    kind: trackKind,
    ...(name !== undefined ? { name } : {}),
    clips,
    ...(node.enabled === false ? { hidden: true } : {}),
    ...(easyvideogen.muted === true ? { muted: true } : {}),
  };
}

/** global_start_time 的浮点 rate → 有理帧率；整帧率与常见 NTSC 帧率能精确还原。 */
function frameRateFromRate(rate: unknown): FrameRate | undefined {
  if (!isFiniteNumber(rate) || rate <= 0) return undefined;
  if (Number.isSafeInteger(rate) && rate > 0) return createFrameRate(rate, 1);
  for (const fps of ntscFrameRates) {
    if (Math.abs(fps.numerator / fps.denominator - rate) < 1e-6) return { ...fps };
  }
  return undefined;
}

function resolveTimebase(input: Record<string, unknown>, options: OtioImportOptions): number {
  if (options.timebase !== undefined) {
    if (!Number.isSafeInteger(options.timebase) || options.timebase <= 0) throw new RangeError("timebase 必须是正整数");
    return options.timebase;
  }
  const fromMetadata = easyvideogenMetadata(input).timebase;
  if (Number.isSafeInteger(fromMetadata) && (fromMetadata as number) > 0) return fromMetadata as number;
  return DEFAULT_TIMELINE_TIMEBASE;
}

function resolveFps(input: Record<string, unknown>, options: OtioImportOptions, warnings: string[]): FrameRate {
  if (options.fps !== undefined) return createFrameRate(options.fps.numerator, options.fps.denominator);
  // ACT: 导出写入的是有理帧率；读不到时按 global_start_time.rate 反推开源帧率，浮点非标准值时告警回落 30fps。
  const fps = easyvideogenMetadata(input).fps;
  if (isRecord(fps)) {
    const numerator = fps.numerator;
    const denominator = fps.denominator;
    if (Number.isSafeInteger(numerator) && (numerator as number) > 0 && Number.isSafeInteger(denominator) && (denominator as number) > 0) {
      return createFrameRate(numerator as number, denominator as number);
    }
  }
  const startTime = input.global_start_time;
  const inferred = isRecord(startTime) ? frameRateFromRate(startTime.rate) : undefined;
  if (inferred) return inferred;
  warnings.push("OTIO 没有可识别的帧率信息，已按 30fps 导入；需要精确帧率时请在参数里显式指定");
  return { ...FRAME_RATE_30 };
}

/**
 * OpenTimelineIO JSON → 时间轴。
 *
 * - 根必须是 `Timeline.1`，轨道容器是 `Stack.1`，轨道只接受 kind 为 Video/Audio 的 `Track.1`；
 * - 片段时间由「轨道内顺序 + Gap 推进」推导，`source_range` 决定 trimIn/trimOut；
 * - `media_reference.target_url` 必须是工作区相对路径（或相对 OTIO 文件目录可换算），否则告警跳过该片段；
 * - 输出统一过 `validateTimeline`；校验失败抛带 issue 摘要的中文错误，不返回半成品。
 */
export function parseOtioTimeline(input: unknown, options: OtioImportOptions = {}): OtioImportResult {
  if (!isRecord(input)) throw new Error("OTIO 内容必须是 Timeline.1 JSON 对象");
  const rootSchema = input.OTIO_SCHEMA;
  if (rootSchema !== "Timeline.1") {
    throw new Error(`不支持的 OTIO 文档类型：${typeof rootSchema === "string" ? rootSchema : "缺少 OTIO_SCHEMA"}；当前只支持 Timeline.1`);
  }
  const warnings: string[] = [];
  const timebase = resolveTimebase(input, options);
  const fps = resolveFps(input, options, warnings);
  const context: ParseContext = {
    timebase,
    warnings,
    clipIds: new Set<string>(),
    trackIds: new Set<string>(),
    ...(options.otioFilePath ? { otioFilePath: options.otioFilePath } : {}),
    clipCount: 0,
    trackCount: 0,
    retimedCount: 0,
    missingMediaCount: 0,
  };
  const startTime = input.global_start_time;
  if (isRecord(startTime) && isFiniteNumber(startTime.value) && startTime.value !== 0) {
    warnings.push("OTIO 的 global_start_time 不是 0，该全局起点未导入");
  }
  if (Array.isArray(input.markers) && input.markers.length) {
    warnings.push(`${input.markers.length} 个时间轴 marker 暂不支持导入，已跳过`);
  }
  const stack = input.tracks;
  if (!isRecord(stack)) throw new Error("OTIO 内容缺少 tracks（Stack.1）");
  const stackSchema = stack.OTIO_SCHEMA;
  if (stackSchema !== undefined && stackSchema !== "Stack.1") {
    throw new Error(`不支持的 OTIO 轨道容器类型：${String(stackSchema)}；当前只支持 Stack.1`);
  }
  const marks = stack.markers;
  if (Array.isArray(marks) && marks.length) {
    warnings.push(`${marks.length} 个时间轴 marker（文字片段）暂不支持重建文字片段，已跳过`);
  }
  const children = stack.children;
  if (!Array.isArray(children)) throw new Error("OTIO 轨道容器缺少 children 数组");
  const tracks: TimelineTrack[] = [];
  children.forEach((child, index) => {
    if (isRecord(child) && child.OTIO_SCHEMA === "Stack.1") {
      warnings.push("嵌套 Stack 暂不支持导入，已跳过");
      return;
    }
    const track = parseTrack(child, index, context);
    if (track) tracks.push(track);
  });
  const timeline: Timeline = {
    version: TIMELINE_SCHEMA_VERSION,
    id: nonEmptyString(easyvideogenMetadata(input).timelineId) ?? "timeline",
    ...(nonEmptyString(input.name) !== undefined ? { name: nonEmptyString(input.name) } : {}),
    timebase,
    fps,
    tracks,
  };
  const validated = validateTimeline(timeline);
  if (!validated.ok || !validated.timeline) {
    // ACT: 不把 $.tracks[...] 这类内部 JSON Path 直接抛给用户，只保留可读原因。
    const summary = validated.issues.slice(0, 3).map(issue => issue.message).join("；");
    const suffix = validated.issues.length > 3 ? `；另有 ${validated.issues.length - 3} 项` : "";
    throw Object.assign(new Error(`导入的 OTIO 时间轴不合法：${summary}${suffix}`), { issues: validated.issues });
  }
  // ACT: 跳过与缺失类问题各自汇总一条，避免逐帧刷屏；具体片段已在解析时逐项告警。
  if (context.missingMediaCount) warnings.push(`${context.missingMediaCount} 个片段的媒体引用是 MissingReference，已保留为无素材片段`);
  if (context.retimedCount) warnings.push(`${context.retimedCount} 个片段的 LinearTimeWarp 时间效果已按 time_scalar 还原为变速`);
  context.trackCount = tracks.length;
  return {
    timeline: validated.timeline,
    warnings,
    clipCount: context.clipCount,
    trackCount: context.trackCount,
  };
}
