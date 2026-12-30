import { normalizeCanvasPath } from "./canvasTimelines.ts";
import { computeTimelineDuration } from "./serialize.ts";
import { clipSourceWindowTicks, clipSpeed, clipText, seamTransitionExchangeWarning, type Timeline, type TimelineClip, type TimelineTrack } from "./types.ts";

/**
 * 时间轴 → OpenTimelineIO JSON（有限子集）。
 *
 * 只导出行业交换真正需要的字段：轨道、片段、媒体引用、源内裁剪、空隙与文字标记；
 * 不导出 EVG 私有的转场/变换/关键帧，避免让下游误以为可以无损往返。
 *
 * - 片段按 Clip.2 输出：`media_references` + `active_media_reference_key`（旧版单引用字段已不在 schema 中）。
 * - 变速片段（speed ≠ 1）按 OpenTimelineIO 规范写 `effects: [LinearTimeWarp.1]`（time_scalar = 速度）：
 *   `source_range` 是源窗口（trimIn..trimOut），时间轴时长由 time_scalar 换算；1× 片段不写 effects，
 *   输出与旧版逐字一致。OTIO 核心库不会按 effect 重算时长，因此额外告警，读取端需识别时间效果。
 *   速度值非法（非正、非有限）时按 1× 导出并告警，不伪造变速。
 * - 文字片段没有原生 OTIO 轨，写成 `tracks`（Stack.1）上的 marker；Timeline.1 本身没有 markers 字段。
 * - 媒体引用按输出 OTIO 文件所在目录计算 posix 相对路径（保留 ../）；未提供输出路径时按 assets/timeline 计算并警告。
 * - 只导出属于指定画布的片段；隐藏轨保留并写 enabled:false，禁用片段不导出。
 */

type RationalTime = { OTIO_SCHEMA: "RationalTime.1"; rate: number; value: number };
type TimeRange = { OTIO_SCHEMA: "TimeRange.1"; start_time: RationalTime; duration: RationalTime };

/** Clip.2 的默认媒体引用键；active_media_reference_key 指向它。 */
const defaultMediaReferenceKey = "DEFAULT_MEDIA";
/** 未指定输出文件时假定的 OTIO 目录（工作区相对路径）。 */
const defaultOtioDirectory = "assets/timeline";
/** 恒定速度的时间效果 schema 名；effect_name 与之一致，便于读取端按名字识别。 */
const linearTimeWarpSchema = "LinearTimeWarp.1";
const linearTimeWarpName = "LinearTimeWarp";

export interface OtioExportOptions {
  /** 当前导出画布（工作区相对路径）；给出时只导出属于这张画布的片段。 */
  canvasPath?: string;
  /** OTIO 输出文件的工作区相对路径；媒体相对路径以它所在目录为基准。 */
  otioFilePath?: string;
}

export interface OtioExportResult {
  otio: Record<string, unknown>;
  warnings: string[];
  clipCount: number;
  markerCount: number;
}

/** 帧率换算器：rate 写入 RationalTime.rate，帧号用有理数分子/分母精确换算。 */
interface TimeMapper {
  rate: number;
  frameNumerator: number;
  frameDenominator: number;
}

interface ExportContext {
  timeline: Timeline;
  time: TimeMapper;
  mediaDirectory: string;
  totalTicks: number;
  warnings: string[];
  disabledClipCount: number;
  speedClipCount: number;
  invalidSpeedClips: number;
  reverseClipCount: number;
  freezeClipCount: number;
}

function timeMapper(timeline: Timeline): TimeMapper {
  const { numerator, denominator } = timeline.fps;
  const valid = Number.isSafeInteger(numerator) && numerator > 0
    && Number.isSafeInteger(denominator) && denominator > 0;
  const frameNumerator = valid ? numerator : 30;
  const frameDenominator = valid ? denominator : 1;
  return {
    rate: frameNumerator / frameDenominator,
    frameNumerator,
    frameDenominator: timeline.timebase * frameDenominator,
  };
}

// ACT: 帧号按有理帧率换算后保留 6 位小数，误差远小于半帧；rate 保留 30000/1001 的完整精度。
function timeAt(context: ExportContext, ticks: number): RationalTime {
  const value = (ticks * context.time.frameNumerator) / context.time.frameDenominator;
  return { OTIO_SCHEMA: "RationalTime.1", rate: context.time.rate, value: Math.round(value * 1e6) / 1e6 };
}

function rangeAt(context: ExportContext, startTicks: number, durationTicks: number): TimeRange {
  return {
    OTIO_SCHEMA: "TimeRange.1",
    start_time: timeAt(context, startTicks),
    duration: timeAt(context, durationTicks),
  };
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

/** 以 from 目录为基准的 posix 相对路径；保留 ../ 段。 */
function posixRelative(from: string, to: string) {
  const fromSegments = posixSegments(from);
  const toSegments = posixSegments(to);
  let shared = 0;
  while (shared < fromSegments.length && shared < toSegments.length && fromSegments[shared] === toSegments[shared]) shared++;
  return [...fromSegments.slice(shared).map(() => ".."), ...toSegments.slice(shared)].join("/");
}

function isLocalAbsolutePath(path: string) {
  return path.startsWith("/") || /^[a-zA-Z]:\//.test(path);
}

function isUrlPath(path: string) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) && !isLocalAbsolutePath(path);
}

function isWorkspaceRelative(path: string) {
  return !isLocalAbsolutePath(path) && !isUrlPath(path) && !posixSegments(path).includes("..");
}

function otioMediaDirectory(otioFilePath: string | undefined, warnings: string[]) {
  if (!otioFilePath) {
    warnings.push(`未指定 OTIO 输出路径，媒体引用按 ${defaultOtioDirectory} 目录计算相对路径`);
    return defaultOtioDirectory;
  }
  if (!isWorkspaceRelative(toPosixPath(otioFilePath))) {
    warnings.push(`OTIO 输出路径不是工作区相对路径，媒体引用按 ${defaultOtioDirectory} 目录计算相对路径`);
    return defaultOtioDirectory;
  }
  return posixDirname(otioFilePath);
}

function mediaTargetUrl(path: string, context: ExportContext, clip: TimelineClip) {
  const normalized = toPosixPath(path);
  // ACT: URL 原样保留（本身就不是相对路径）；本地绝对路径与越界相对路径无法可靠换算，一并保留并警告。
  if (isUrlPath(normalized)) return path;
  if (!isWorkspaceRelative(normalized)) {
    context.warnings.push(`片段「${clip.name ?? clip.id}」的源文件不是工作区相对路径，媒体引用已按原样写入`);
    return path;
  }
  return posixRelative(context.mediaDirectory, normalized) || posixSegments(normalized).at(-1) || path;
}

function mediaReferenceNode(clip: TimelineClip, context: ExportContext): Record<string, unknown> {
  const name = clip.name ?? clip.assetRef.assetId;
  const path = clip.assetRef.path;
  if (!path) {
    context.warnings.push(`片段「${name}」没有源文件路径，导出为缺失媒体引用`);
    return { OTIO_SCHEMA: "MissingReference.1", name, metadata: { easyvideogen: { clipId: clip.id } } };
  }
  return {
    OTIO_SCHEMA: "ExternalReference.1",
    name,
    target_url: mediaTargetUrl(path, context, clip),
    metadata: { easyvideogen: { assetId: clip.assetRef.assetId } },
  };
}

function otioKind(track: TimelineTrack): "Video" | "Audio" {
  return track.kind === "audio" ? "Audio" : "Video";
}

function gapNode(context: ExportContext, durationTicks: number): Record<string, unknown> {
  return { OTIO_SCHEMA: "Gap.1", source_range: rangeAt(context, 0, durationTicks) };
}

/** 恒定速度：OpenTimelineIO 的 LinearTimeWarp，time_scalar > 1 加速、< 1 慢放。 */
function linearTimeWarpNode(speed: number): Record<string, unknown> {
  return {
    OTIO_SCHEMA: linearTimeWarpSchema,
    name: linearTimeWarpName,
    effect_name: linearTimeWarpName,
    time_scalar: speed,
  };
}

/** ACT: 禁用片段不导出并留出空隙，下游不会再渲染它；隐藏轨仍保留片段并写 enabled:false。 */
function buildTrack(track: TimelineTrack, context: ExportContext): { children: unknown[]; count: number } {
  const children: unknown[] = [];
  let cursor = 0;
  let count = 0;
  for (const clip of [...track.clips].sort((left, right) => left.start.ticks - right.start.ticks)) {
    if (clip.enabled === false) {
      context.disabledClipCount++;
      continue;
    }
    if (clip.start.ticks > cursor) children.push(gapNode(context, clip.start.ticks - cursor));
    // ACT: 负值/NaN 速度无法写进 time_scalar，按 1× 导出并告警，避免伪造变速。
    const rawSpeed = clipSpeed(clip);
    const speed = Number.isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : 1;
    if (speed !== rawSpeed) context.invalidSpeedClips++;
    const retimed = speed !== 1;
    if (retimed) context.speedClipCount++;
    if (clip.reverse === true) context.reverseClipCount++;
    if (clip.freeze === true) context.freezeClipCount++;
    children.push({
      OTIO_SCHEMA: "Clip.2",
      name: clip.name ?? clip.assetRef.assetId,
      source_range: rangeAt(context, clip.trimIn.ticks, retimed ? clipSourceWindowTicks(clip) : clip.duration.ticks),
      ...(retimed ? { effects: [linearTimeWarpNode(speed)] } : {}),
      media_references: { [defaultMediaReferenceKey]: mediaReferenceNode(clip, context) },
      active_media_reference_key: defaultMediaReferenceKey,
      metadata: {
        easyvideogen: {
          clipId: clip.id,
          trackId: track.id,
          kind: clip.assetRef.kind,
          ...(clip.text !== undefined ? { text: clip.text } : {}),
        },
      },
    });
    cursor = clip.start.ticks + clip.duration.ticks;
    count++;
  }
  if (context.totalTicks > cursor) children.push(gapNode(context, context.totalTicks - cursor));
  return { children, count };
}

/** 文字片段没有原生 OTIO 轨，统一转成带时码的 marker；隐藏轨与禁用片段不写。 */
function textMarkers(context: ExportContext): { markers: unknown[]; skipped: number } {
  const markers: unknown[] = [];
  let skipped = 0;
  for (const track of context.timeline.tracks) {
    if (track.kind !== "text") continue;
    for (const clip of track.clips) {
      if (track.hidden || clip.enabled === false) {
        skipped++;
        continue;
      }
      const text = clipText(clip) || clip.id;
      markers.push({
        OTIO_SCHEMA: "Marker.2",
        name: text.slice(0, 500),
        color: "GREEN",
        marked_range: rangeAt(context, clip.start.ticks, clip.duration.ticks),
        metadata: { easyvideogen: { clipId: clip.id, trackId: track.id } },
      });
    }
  }
  return { markers, skipped };
}

/**
 * 只保留属于指定画布的片段；没有画布来源的片段视为通用素材保留。
 * 不传 canvasPath 时原样返回。HTTP 与 Agent 两条导出入口都走这里，避免同一工程得到不同结果。
 */
export function scopeTimelineToCanvas(timeline: Timeline, canvasPath: string | undefined) {
  if (!canvasPath) return { timeline, skippedClipIds: [] as string[] };
  const target = normalizeCanvasPath(canvasPath);
  const skippedClipIds: string[] = [];
  const tracks = timeline.tracks.map(track => ({
    ...track,
    clips: track.clips.filter(clip => {
      const source = clip.assetRef.canvasPath;
      if (!source || normalizeCanvasPath(source) === target) return true;
      skippedClipIds.push(clip.id);
      return false;
    }),
  }));
  return { timeline: { ...timeline, tracks }, skippedClipIds };
}

export function exportTimelineToOtio(timeline: Timeline, options: OtioExportOptions = {}): OtioExportResult {
  const warnings: string[] = [];
  const scoped = scopeTimelineToCanvas(timeline, options.canvasPath);
  // ACT: 速度曲线与多机位是时间轴本地语义，交换格式没有对应表达；显式告警而不是静默按 1×/多轨处理。
  const timeMapClipCount = scoped.timeline.tracks.reduce((count, track) => count + track.clips.filter(clip => clip.timeMap !== undefined).length, 0);
  const multicamGroupCount = scoped.timeline.multicamGroups?.length ?? 0;
  if (timeMapClipCount > 0) warnings.push(`${timeMapClipCount} 个速度曲线片段在交换格式中没有对应表达，已按 1× 写入`);
  if (multicamGroupCount > 0) warnings.push(`${multicamGroupCount} 个多机位组在交换格式中没有对应表达，已按普通多轨写入`);
  if (scoped.skippedClipIds.length) warnings.push(`${scoped.skippedClipIds.length} 个片段属于其他画布，未导出`);
  const seamWarning = seamTransitionExchangeWarning(scoped.timeline);
  if (seamWarning) warnings.push(seamWarning);
  const scopedTimeline = scoped.timeline;
  const context: ExportContext = {
    timeline: scopedTimeline,
    time: timeMapper(scopedTimeline),
    mediaDirectory: otioMediaDirectory(options.otioFilePath, warnings),
    totalTicks: computeTimelineDuration(scopedTimeline).ticks,
    warnings,
    disabledClipCount: 0,
    speedClipCount: 0,
    invalidSpeedClips: 0,
    reverseClipCount: 0,
    freezeClipCount: 0,
  };
  const tracks: unknown[] = [];
  let clipCount = 0;
  for (const track of scopedTimeline.tracks) {
    if (track.kind === "text") continue;
    const built = buildTrack(track, context);
    clipCount += built.count;
    tracks.push({
      OTIO_SCHEMA: "Track.1",
      name: track.name ?? track.id,
      kind: otioKind(track),
      ...(track.hidden ? { enabled: false } : {}),
      children: built.children,
      metadata: { easyvideogen: { trackId: track.id, trackKind: track.kind, ...(track.muted ? { muted: true } : {}) } },
    });
  }
  if (context.disabledClipCount) warnings.push(`${context.disabledClipCount} 个已禁用片段未导出`);
  if (context.invalidSpeedClips) warnings.push(`${context.invalidSpeedClips} 个片段的速度值无法表达，已按 1× 导出`);
  if (context.speedClipCount) warnings.push(`${context.speedClipCount} 个变速片段以 LinearTimeWarp 时间效果表达，source_range 是源窗口；不识别时间效果的读取端需按 time_scalar 换算时间轴时长`);
  if (context.reverseClipCount) warnings.push(`${context.reverseClipCount} 个片段的倒放未导出，已按正序写入`);
  if (context.freezeClipCount) warnings.push(`${context.freezeClipCount} 个片段的定格未导出，已按原始片段写入`);
  const { markers, skipped } = textMarkers(context);
  if (skipped) warnings.push(`${skipped} 条文字片段位于隐藏轨道或已禁用，未写入 marker`);
  if (markers.length) warnings.push(`${markers.length} 条文字片段已写成时间轴 marker（OTIO 无原生字幕轨）`);
  const otio = {
    OTIO_SCHEMA: "Timeline.1",
    name: timeline.name ?? timeline.id,
    global_start_time: timeAt(context, 0),
    metadata: {
      easyvideogen: {
        timelineId: timeline.id,
        timebase: timeline.timebase,
        fps: timeline.fps,
        schemaVersion: timeline.version,
      },
    },
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      children: tracks,
      ...(markers.length ? { markers } : {}),
    },
  };
  return { otio, warnings, clipCount, markerCount: markers.length };
}

export function serializeOtio(timeline: Timeline, options: OtioExportOptions = {}): string {
  return JSON.stringify(exportTimelineToOtio(timeline, options).otio, null, 2);
}
