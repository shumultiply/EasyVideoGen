import { scopeTimelineToCanvas } from "./otio.ts";
import { clipSpeed, seamTransitionExchangeWarning, type FrameRate, type Timeline, type TimelineAssetKind, type TimelineClip } from "./types.ts";

/**
 * 时间轴 → FCPXML 1.10（有限子集）。
 *
 * 只写 Final Cut Pro 与 DaVinci Resolve 都能稳定读取的主故事线结构：
 * `resources`（format + asset）、`library/event/project/sequence/spine`、`gap` 与 `asset-clip`。
 * 选 1.10 的原因是它是各版本 Resolve 都能导入的版本上限；asset 使用 1.10 DTD 要求的
 * `media-rep` 子元素（旧版 `asset@src` 形式已不在 1.10 DTD 中）。
 *
 * - 时间一律按输出帧率的帧数换算成秒的有理数（如 `1001/30000s`），NTSC 用精确分数而不是 29.97。
 * - 主故事线取第一条可导出的视频轨；其余视频轨挂正 lane，音频轨挂负 lane，
 *   附属片段的 offset 按宿主元素的局部时间（宿主源入点 + 相对偏移）换算。
 * - 变速片段（speed ≠ 1）在 asset-clip 内写 `<timeMap>`：`duration` 是时间轴时长，
 *   `start`/`timept@time` 是元素本地时间轴（与 start 同坐标），`timept@value` 是源时间，
 *   首尾两点线性映射「源窗口 → 时间轴时长」。这是 1.10 DTD 的 timing-params 子元素，
 *   也是 FCP 表达恒定速度的官方方式；speed = 1 的片段不写 timeMap，输出与旧版逐字一致。
 *   速度值非法（非正、非有限）时按 1× 导出并告警，不伪造变速。
 * - 媒体引用按输出 FCPXML 所在目录计算 posix 相对路径并做 URL 转义。
 * - 隐藏轨不导出；禁用片段以 `enabled="0"` 保留；文字/字幕、effect 轨、转场、变换、关键帧、
 *   音量/淡入淡出均不导出，逐项写进 warnings，不静默丢弃。
 */

/** 本导出器固定写入的 FCPXML 版本。 */
export const FCPXML_VERSION = "1.10";

/** 未指定输出文件时假定的 FCPXML 目录（工作区相对路径）。 */
const defaultFcpxmlDirectory = "assets/timeline";
const defaultFrameRate: FrameRate = { numerator: 30, denominator: 1 };
/** NTSC 分数帧率；传 23.976/29.97/59.94 等小数时吸附到这些精确值。 */
const ntscFrameRates: FrameRate[] = [
  { numerator: 24_000, denominator: 1_001 },
  { numerator: 30_000, denominator: 1_001 },
  { numerator: 48_000, denominator: 1_001 },
  { numerator: 60_000, denominator: 1_001 },
  { numerator: 120_000, denominator: 1_001 },
];
/** 半百分之一帧/秒，足以吸收 23.976/29.97 的各种小数写法，又不会碰到相邻整数帧率。 */
const frameRateSnapTolerance = 0.01;
const formatResourceId = "r1";
const gapName = "Gap";

export interface FcpxmlExportOptions {
  /** 当前导出画布（工作区相对路径）；给出时只导出属于这张画布的片段。 */
  canvasPath?: string;
  /** FCPXML 输出文件的工作区相对路径；媒体相对路径以它所在目录为基准。 */
  fcpxmlPath?: string;
  /** 输出帧率覆盖；支持整数与 23.976/29.97/59.94 等 NTSC 帧率。 */
  fps?: number;
}

export interface FcpxmlExportResult {
  xml: string;
  warnings: string[];
  clipCount: number;
}

interface FrameGrid {
  fps: FrameRate;
  timebase: number;
}

/** 变速片段的 timeMap 端点（均为输出帧数）：time 是元素本地时间轴，value 是源时间。 */
interface TimeMapFrames {
  timeStartFrames: number;
  timeEndFrames: number;
  sourceStartFrames: number;
  sourceEndFrames: number;
}

/** 已确认可导出的片段，lane 0 为主故事线，正数为画面上层，负数为音频层。 */
interface Placement {
  clip: TimelineClip;
  lane: number;
  pathKey: string;
  startFrames: number;
  durationFrames: number;
  sourceStartFrames: number;
  /** 写入 XML 的 offset：主故事线是时间轴位置，附属片段是宿主局部时间。 */
  offsetFrames: number;
  /** 恒定变速片段的线性 timeMap；1× 或速度无法表达时不写。 */
  timeMap?: TimeMapFrames;
  enabled: boolean;
}

interface TrackPlan {
  lane: number;
  placements: Placement[];
}

interface SpineItem {
  kind: "gap" | "clip";
  startFrames: number;
  durationFrames: number;
  sourceStartFrames: number;
  placement?: Placement;
  children: Placement[];
}

interface AssetResource {
  id: string;
  pathKey: string;
  name: string;
  kind: TimelineAssetKind;
  src: string;
  durationFrames?: number;
}

interface ExportCounters {
  relativePathClips: number;
  absolutePathClips: number;
  nonWorkspacePathClips: number;
  missingPathClips: number;
  offGridClips: number;
  shortClips: number;
  shiftedSpineClips: number;
  textClips: number;
  effectClips: number;
  hiddenTracks: number;
  hiddenTrackClips: number;
  mutedTracks: number;
  trackVolumeTracks: number;
  trackOpacityTracks: number;
  disabledClips: number;
  transitionClips: number;
  transformClips: number;
  keyframeClips: number;
  audioLevelClips: number;
  reverseClips: number;
  freezeClips: number;
  rangeMismatchClips: number;
  invalidSpeedClips: number;
}

function createCounters(): ExportCounters {
  return {
    relativePathClips: 0,
    absolutePathClips: 0,
    nonWorkspacePathClips: 0,
    missingPathClips: 0,
    offGridClips: 0,
    shortClips: 0,
    shiftedSpineClips: 0,
    textClips: 0,
    effectClips: 0,
    hiddenTracks: 0,
    hiddenTrackClips: 0,
    mutedTracks: 0,
    trackVolumeTracks: 0,
    trackOpacityTracks: 0,
    disabledClips: 0,
    transitionClips: 0,
    transformClips: 0,
    keyframeClips: 0,
    audioLevelClips: 0,
    reverseClips: 0,
    freezeClips: 0,
    rangeMismatchClips: 0,
    invalidSpeedClips: 0,
  };
}

function validFrameRate(fps: FrameRate | undefined): fps is FrameRate {
  return !!fps
    && Number.isSafeInteger(fps.numerator) && fps.numerator > 0
    && Number.isSafeInteger(fps.denominator) && fps.denominator > 0;
}

function frameRateValue(fps: FrameRate) {
  return fps.numerator / fps.denominator;
}

function frameRateLabel(fps: FrameRate) {
  const value = frameRateValue(fps);
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/** 输出帧率：优先 options.fps，其次 timeline.fps，无法精确表示时回落到时间轴帧率并警告。 */
function resolveFrameRate(timelineFps: FrameRate, override: number | undefined, warnings: string[]): FrameRate {
  const timelineRate = validFrameRate(timelineFps) ? { ...timelineFps } : undefined;
  const fallback = timelineRate ?? { ...defaultFrameRate };
  if (!timelineRate) warnings.push("时间轴帧率无效，已按 30fps 导出");
  if (override === undefined) return fallback;
  if (!Number.isFinite(override) || override <= 0) {
    warnings.push(`输出帧率 ${override} 无效，已改用时间轴帧率 ${frameRateLabel(fallback)}`);
    return fallback;
  }
  const matched: FrameRate | undefined = ntscFrameRates.find(rate => Math.abs(frameRateValue(rate) - override) < frameRateSnapTolerance)
    ?? (Math.abs(override - Math.round(override)) < frameRateSnapTolerance
      ? { numerator: Math.round(override), denominator: 1 }
      : undefined);
  if (!matched) {
    warnings.push(`输出帧率 ${override} 不是整数或受支持的 NTSC 帧率，已改用时间轴帧率 ${frameRateLabel(fallback)}`);
    return fallback;
  }
  if (timelineRate && (matched.numerator !== timelineRate.numerator || matched.denominator !== timelineRate.denominator)) {
    warnings.push(`输出帧率 ${frameRateLabel(matched)} 与时间轴帧率 ${frameRateLabel(timelineRate)} 不同，时间已按输出帧率换算`);
  }
  return matched;
}

function framesAt(grid: FrameGrid, ticks: number) {
  return Math.round((ticks * grid.fps.numerator) / (grid.timebase * grid.fps.denominator));
}

/** tick 是否正好落在输出帧边界上；取整只应发生在亚帧时间上。 */
function isFrameAligned(grid: FrameGrid, ticks: number) {
  const exact = (ticks * grid.fps.numerator) / (grid.timebase * grid.fps.denominator);
  return Math.abs(exact - Math.round(exact)) < 1e-6;
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) [a, b] = [b, a % b];
  return a === 0n ? 1n : a;
}

/** 帧号 → FCPXML 时间属性：精确有理数秒，能约分就约分（1 帧 30fps → `1/30s`）。 */
function framesToTime(frames: number, fps: FrameRate) {
  if (frames === 0) return "0s";
  const numerator = BigInt(frames) * BigInt(fps.denominator);
  const denominator = BigInt(fps.numerator);
  const divisor = greatestCommonDivisor(numerator, denominator);
  const reducedNumerator = numerator / divisor;
  const reducedDenominator = denominator / divisor;
  return reducedDenominator === 1n ? `${reducedNumerator}s` : `${reducedNumerator}/${reducedDenominator}s`;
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

type MediaPathKind = "relative" | "absolute" | "url" | "nonWorkspace";

function mediaPathKind(path: string): MediaPathKind {
  if (isUrlPath(path)) return "url";
  if (isLocalAbsolutePath(path)) return "absolute";
  if (!isWorkspaceRelative(path)) return "nonWorkspace";
  return "relative";
}

interface MediaDirectory {
  directory: string;
  warning?: string;
}

function resolveMediaDirectory(fcpxmlPath: string | undefined): MediaDirectory {
  if (!fcpxmlPath) {
    return {
      directory: defaultFcpxmlDirectory,
      warning: `未指定 FCPXML 输出路径，媒体引用按 ${defaultFcpxmlDirectory} 目录计算相对路径`,
    };
  }
  if (!isWorkspaceRelative(toPosixPath(fcpxmlPath))) {
    return {
      directory: defaultFcpxmlDirectory,
      warning: `FCPXML 输出路径不是工作区相对路径，媒体引用按 ${defaultFcpxmlDirectory} 目录计算相对路径`,
    };
  }
  return { directory: posixDirname(fcpxmlPath) };
}

/** XML 1.0 合法字符过滤：丢掉控制符、孤立代理项与 U+FFFE/U+FFFF，避免产出不可解析的文档。 */
function sanitizeXmlText(value: string) {
  let result = "";
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code === 0xfffe || code === 0xffff) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[index]! + value[index + 1]!;
        index++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    result += value[index]!;
  }
  return result;
}

/** 所有用户内容（名称、路径、文本）统一走这里再拼进 XML。 */
function escapeFcpxmlText(value: string) {
  return sanitizeXmlText(value).replace(/[&<>"']/g, character => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&apos;";
    }
  });
}

function attribute(name: string, value: string | number | undefined) {
  if (value === undefined) return "";
  return ` ${name}="${escapeFcpxmlText(String(value))}"`;
}

const urlSafeCharacters = /^[A-Za-z0-9\-._~!$'()*+,;=:@/]$/;

/** 路径转 URL：保留 posix 分隔符与路径安全字符，空格、非 ASCII、& # ? % 等一律百分号编码。 */
function encodeUrlPath(path: string) {
  let result = "";
  for (const character of sanitizeXmlText(path)) {
    result += urlSafeCharacters.test(character) ? character : encodeURIComponent(character);
  }
  return result;
}

function localFileUrl(path: string) {
  const normalized = toPosixPath(path);
  const encoded = encodeUrlPath(normalized);
  return /^[a-zA-Z]:\//.test(normalized) ? `file:///${encoded}` : `file://${encoded}`;
}

function leafName(path: string) {
  const segments = posixSegments(path);
  return segments.at(-1) ?? "";
}

function mediaSrc(path: string, kind: MediaPathKind, mediaDirectory: string) {
  if (kind === "url" || kind === "absolute") return kind === "url" ? path : localFileUrl(path);
  if (kind === "nonWorkspace") return encodeUrlPath(toPosixPath(path));
  const relative = posixRelative(mediaDirectory, path) || leafName(path);
  return encodeUrlPath(relative);
}

function clipLabel(clip: TimelineClip, path: string) {
  const name = clip.name ?? "";
  if (name.trim().length > 0) return name;
  return leafName(path) || clip.assetRef.assetId;
}

function compareIds(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedClips(clips: TimelineClip[]) {
  return [...clips].sort((left, right) => left.start.ticks - right.start.ticks || compareIds(left.id, right.id));
}

/** 单条轨道上的片段 → Placement；不支持或不可导出的片段在这里计数并跳过。 */
function placementOf(clip: TimelineClip, grid: FrameGrid, counters: ExportCounters): Placement | undefined {
  if (clip.assetRef.kind === "text") {
    counters.textClips++;
    return undefined;
  }
  const path = clip.assetRef.path;
  if (!path) {
    counters.missingPathClips++;
    return undefined;
  }
  const pathKey = toPosixPath(path);
  const pathKind = mediaPathKind(pathKey);
  if (pathKind === "relative") counters.relativePathClips++;
  if (pathKind === "absolute") counters.absolutePathClips++;
  if (pathKind === "nonWorkspace") counters.nonWorkspacePathClips++;
  // ACT: 负值/NaN 速度无法写进 timeMap，按 1× 导出并告警，避免伪造变速。
  const rawSpeed = clipSpeed(clip);
  const speed = Number.isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : 1;
  if (speed !== rawSpeed) counters.invalidSpeedClips++;
  const retimed = speed !== 1;
  if (!isFrameAligned(grid, clip.start.ticks) || !isFrameAligned(grid, clip.duration.ticks) || !isFrameAligned(grid, clip.trimIn.ticks)
    || (retimed && !isFrameAligned(grid, clip.trimOut.ticks))) {
    counters.offGridClips++;
  }
  const roundedDuration = framesAt(grid, clip.duration.ticks);
  if (roundedDuration <= 0) counters.shortClips++;
  if (clip.enabled === false) counters.disabledClips++;
  if (clip.transition) counters.transitionClips++;
  if (clip.transform) counters.transformClips++;
  if (clip.animations?.length) counters.keyframeClips++;
  if ((clip.volume !== undefined && clip.volume !== 1) || clip.audioFade) counters.audioLevelClips++;
  if (clip.reverse === true) counters.reverseClips++;
  if (clip.freeze === true) counters.freezeClips++;
  // 变速片段的 duration 本来就等于 round(源窗口 / speed)；只有 1× 的源窗口偏差才需要告警。
  const sourceWindowTicks = clip.trimOut.ticks - clip.trimIn.ticks;
  if (retimed) {
    const expectedDurationTicks = Math.max(1, Math.round(sourceWindowTicks / speed));
    if (clip.duration.ticks !== expectedDurationTicks) counters.rangeMismatchClips++;
  } else if (sourceWindowTicks !== clip.duration.ticks) {
    counters.rangeMismatchClips++;
  }
  const startFrames = Math.max(0, framesAt(grid, clip.start.ticks));
  const durationFrames = Math.max(1, roundedDuration);
  const sourceStartFrames = Math.max(0, framesAt(grid, clip.trimIn.ticks));
  const timeMap: TimeMapFrames | undefined = retimed
    ? {
      timeStartFrames: sourceStartFrames,
      timeEndFrames: sourceStartFrames + durationFrames,
      sourceStartFrames,
      sourceEndFrames: Math.max(sourceStartFrames + 1, framesAt(grid, clip.trimOut.ticks)),
    }
    : undefined;
  return {
    clip,
    lane: 0,
    pathKey,
    startFrames,
    durationFrames,
    sourceStartFrames,
    offsetFrames: startFrames,
    timeMap,
    enabled: clip.enabled !== false,
  };
}

/** 按时间轴轨道顺序收集可导出片段，并给非主轨分配 lane（视频正、音频负）。 */
function collectTrackPlans(timeline: Timeline, grid: FrameGrid, counters: ExportCounters): TrackPlan[] {
  const candidates: { kind: "video" | "audio"; placements: Placement[] }[] = [];
  for (const track of timeline.tracks) {
    if (track.hidden) {
      counters.hiddenTracks++;
      counters.hiddenTrackClips += track.clips.length;
      continue;
    }
    if (track.kind === "text") {
      counters.textClips += track.clips.length;
      continue;
    }
    if (track.kind === "effect") {
      counters.effectClips += track.clips.length;
      continue;
    }
    if (track.clips.length > 0) {
      if (track.muted) counters.mutedTracks++;
      if (track.volume !== undefined && track.volume !== 1) counters.trackVolumeTracks++;
      if (track.opacity !== undefined && track.opacity !== 1) counters.trackOpacityTracks++;
    }
    const placements: Placement[] = [];
    for (const clip of sortedClips(track.clips)) {
      const placement = placementOf(clip, grid, counters);
      if (placement) placements.push(placement);
    }
    if (placements.length > 0) candidates.push({ kind: track.kind, placements });
  }
  const primaryIndex = candidates.findIndex(candidate => candidate.kind === "video");
  let videoLane = 1;
  let audioLane = -1;
  return candidates.map((candidate, index) => {
    const lane = index === primaryIndex ? 0 : candidate.kind === "video" ? videoLane++ : audioLane--;
    for (const placement of candidate.placements) placement.lane = lane;
    return { lane, placements: candidate.placements };
  });
}

function gapItem(startFrames: number, durationFrames: number): SpineItem {
  return { kind: "gap", startFrames, durationFrames, sourceStartFrames: 0, children: [] };
}

/** 主故事线：连续覆盖 [0, 末尾]，没有视频片段时先放 gap 占位。 */
function buildSpine(placements: Placement[], counters: ExportCounters) {
  const items: SpineItem[] = [];
  let cursor = 0;
  for (const placement of placements) {
    const start = Math.max(placement.startFrames, cursor);
    if (start > placement.startFrames) counters.shiftedSpineClips++;
    if (start > cursor) items.push(gapItem(cursor, start - cursor));
    items.push({
      kind: "clip",
      startFrames: start,
      durationFrames: placement.durationFrames,
      sourceStartFrames: placement.sourceStartFrames,
      placement,
      children: [],
    });
    placement.offsetFrames = start;
    cursor = start + placement.durationFrames;
  }
  return { items, endFrames: cursor };
}

/** 附属片段挂到 start <= 自己的最后一个主故事线元素上，offset 换算成宿主局部时间。 */
function attachConnected(plans: TrackPlan[], spine: SpineItem[]) {
  for (const plan of plans) {
    if (plan.lane === 0) continue;
    for (const placement of plan.placements) {
      let hostIndex = spine.length - 1;
      while (hostIndex > 0 && spine[hostIndex]!.startFrames > placement.startFrames) hostIndex--;
      const host = spine[hostIndex];
      if (!host) continue;
      placement.offsetFrames = host.sourceStartFrames + placement.startFrames - host.startFrames;
      host.children.push(placement);
    }
  }
}

function collectAssets(plans: TrackPlan[], grid: FrameGrid, media: MediaDirectory) {
  const assets: AssetResource[] = [];
  const assetByPath = new Map<string, AssetResource>();
  for (const plan of plans) {
    for (const placement of plan.placements) {
      if (assetByPath.has(placement.pathKey)) continue;
      const clip = placement.clip;
      const sourceDuration = clip.assetRef.sourceDuration;
      const asset: AssetResource = {
        id: `r${assets.length + 2}`,
        pathKey: placement.pathKey,
        name: leafName(placement.pathKey) || clip.assetRef.assetId,
        kind: clip.assetRef.kind,
        src: mediaSrc(placement.pathKey, mediaPathKind(placement.pathKey), media.directory),
        ...(sourceDuration ? { durationFrames: Math.max(1, framesAt(grid, sourceDuration.ticks)) } : {}),
      };
      assets.push(asset);
      assetByPath.set(placement.pathKey, asset);
    }
  }
  return { assets, assetByPath };
}

function comparePlacements(left: Placement, right: Placement) {
  if (left.lane !== right.lane) return left.lane - right.lane;
  if (left.offsetFrames !== right.offsetFrames) return left.offsetFrames - right.offsetFrames;
  return compareIds(left.clip.id, right.clip.id);
}

export function exportTimelineToFcpxml(timeline: Timeline, options: FcpxmlExportOptions = {}): FcpxmlExportResult {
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
  const fps = resolveFrameRate(scoped.timeline.fps, options.fps, warnings);
  const grid: FrameGrid = { fps, timebase: scoped.timeline.timebase };
  const media = resolveMediaDirectory(options.fcpxmlPath);
  const counters = createCounters();
  const plans = collectTrackPlans(scoped.timeline, grid, counters);
  const primary = plans.find(plan => plan.lane === 0);
  const allPlacements = plans.flatMap(plan => plan.placements);
  if (allPlacements.length === 0) warnings.push("时间轴没有可导出的片段，已输出空工程");
  const built = buildSpine(primary?.placements ?? [], counters);
  const spine = built.items;
  let totalFrames = built.endFrames;
  for (const placement of allPlacements) totalFrames = Math.max(totalFrames, placement.startFrames + placement.durationFrames);
  if (totalFrames > built.endFrames) spine.push(gapItem(built.endFrames, totalFrames - built.endFrames));
  attachConnected(plans, spine);
  const { assets, assetByPath } = collectAssets(plans, grid, media);

  // 媒体相对路径告警只在真的用到相对路径时出现。
  if (media.warning && counters.relativePathClips > 0) warnings.push(media.warning);
  if (counters.absolutePathClips > 0) warnings.push(`${counters.absolutePathClips} 个片段的源文件是绝对路径，媒体引用按 file:// URL 写入`);
  if (counters.nonWorkspacePathClips > 0) warnings.push(`${counters.nonWorkspacePathClips} 个片段的源文件不是工作区相对路径，媒体引用已按原样写入`);
  if (counters.missingPathClips > 0) warnings.push(`${counters.missingPathClips} 个片段缺少源文件路径，未导出`);
  if (counters.textClips > 0) warnings.push(`${counters.textClips} 条文字/字幕片段未导出（FCPXML title 需要 effect 资源）`);
  if (counters.effectClips > 0) warnings.push(`${counters.effectClips} 条 effect 轨片段未导出（FCPXML 需要 effect 资源）`);
  if (counters.hiddenTracks > 0) warnings.push(`${counters.hiddenTracks} 条隐藏轨道未导出（共 ${counters.hiddenTrackClips} 个片段）`);
  if (counters.mutedTracks > 0) warnings.push(`${counters.mutedTracks} 条轨道的静音状态未导出`);
  if (counters.trackVolumeTracks > 0) warnings.push(`${counters.trackVolumeTracks} 条轨道的音量未导出`);
  if (counters.trackOpacityTracks > 0) warnings.push(`${counters.trackOpacityTracks} 条轨道的不透明度未导出`);
  if (counters.disabledClips > 0) warnings.push(`${counters.disabledClips} 个已禁用片段以 enabled="0" 导出`);
  if (counters.transitionClips > 0) warnings.push(`${counters.transitionClips} 个片段的转场未导出`);
  if (counters.transformClips > 0) warnings.push(`${counters.transformClips} 个片段的变换（位置/缩放/旋转/不透明度）未导出`);
  if (counters.keyframeClips > 0) warnings.push(`${counters.keyframeClips} 个片段的关键帧动画未导出`);
  if (counters.audioLevelClips > 0) warnings.push(`${counters.audioLevelClips} 个片段的音量或淡入淡出未导出`);
  if (counters.reverseClips > 0) warnings.push(`${counters.reverseClips} 个片段的倒放未导出，已按正序写入`);
  if (counters.freezeClips > 0) warnings.push(`${counters.freezeClips} 个片段的定格未导出，已按原始片段写入`);
  if (counters.rangeMismatchClips > 0) warnings.push(`${counters.rangeMismatchClips} 个片段的源入出点与时间轴时长不一致，按时间轴时长导出`);
  if (counters.invalidSpeedClips > 0) warnings.push(`${counters.invalidSpeedClips} 个片段的速度值无法在 FCPXML 中表达，已按 1× 导出`);
  if (counters.offGridClips > 0) warnings.push(`${counters.offGridClips} 个片段的时间不在帧边界上，已按最近帧取整`);
  if (counters.shortClips > 0) warnings.push(`${counters.shortClips} 个片段的时长不足一帧，已按一帧导出`);
  if (counters.shiftedSpineClips > 0) warnings.push(`${counters.shiftedSpineClips} 个片段取整后与前一片段重叠，已顺延`);
  if (!primary && totalFrames > 0) warnings.push("没有可导出的视频片段，主故事线由 gap 占位");
  warnings.push("时间轴未携带画布分辨率，format 未声明 width/height，Final Cut Pro 会按素材推算画布");

  const name = timeline.name ?? timeline.id;
  const xml = renderDocument({ name, fps, assets, assetByPath, spine, totalFrames });
  return { xml, warnings, clipCount: allPlacements.length };
}

interface RenderInput {
  name: string;
  fps: FrameRate;
  assets: AssetResource[];
  assetByPath: Map<string, AssetResource>;
  spine: SpineItem[];
  totalFrames: number;
}

function renderDocument(input: RenderInput) {
  const { fps, assets, spine, totalFrames } = input;
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE fcpxml>",
    `<fcpxml${attribute("version", FCPXML_VERSION)}>`,
    "  <resources>",
    `    <format${attribute("id", formatResourceId)}${attribute("frameDuration", framesToTime(1, fps))}/>`,
  ];
  for (const asset of assets) {
    const attributes = [
      attribute("id", asset.id),
      attribute("name", asset.name),
      attribute("start", "0s"),
      attribute("duration", asset.durationFrames !== undefined ? framesToTime(asset.durationFrames, fps) : undefined),
    ];
    if (asset.kind === "audio") {
      attributes.push(attribute("hasAudio", 1), attribute("audioSources", 1));
    } else {
      attributes.push(attribute("hasVideo", 1), attribute("format", formatResourceId), attribute("videoSources", 1));
    }
    lines.push(`    <asset${attributes.join("")}>`);
    lines.push(`      <media-rep${attribute("kind", "original-media")}${attribute("src", asset.src)}/>`);
    lines.push("    </asset>");
  }
  lines.push("  </resources>");
  lines.push("  <library>");
  lines.push(`    <event${attribute("name", input.name)}>`);
  lines.push(`      <project${attribute("name", input.name)}>`);
  lines.push(`        <sequence${attribute("format", formatResourceId)}${attribute("duration", framesToTime(totalFrames, fps))}${attribute("tcStart", "0s")}${attribute("tcFormat", "NDF")}${attribute("audioLayout", "stereo")}${attribute("audioRate", "48k")}>`);
  if (spine.length === 0) {
    lines.push("          <spine/>");
  } else {
    lines.push("          <spine>");
    for (const item of spine) renderSpineItem(item, lines, fps, input.assetByPath);
    lines.push("          </spine>");
  }
  lines.push("        </sequence>");
  lines.push("      </project>");
  lines.push("    </event>");
  lines.push("  </library>");
  lines.push("</fcpxml>");
  return `${lines.join("\n")}\n`;
}

function renderSpineItem(item: SpineItem, lines: string[], fps: FrameRate, assetByPath: Map<string, AssetResource>) {
  const indent = "            ";
  if (item.kind === "gap") {
    const attributes = [
      attribute("name", gapName),
      attribute("offset", framesToTime(item.startFrames, fps)),
      attribute("start", "0s"),
      attribute("duration", framesToTime(item.durationFrames, fps)),
    ];
    if (item.children.length === 0) {
      lines.push(`${indent}<gap${attributes.join("")}/>`);
      return;
    }
    lines.push(`${indent}<gap${attributes.join("")}>`);
    for (const child of [...item.children].sort(comparePlacements)) renderConnectedClip(child, lines, fps, assetByPath);
    lines.push(`${indent}</gap>`);
    return;
  }
  const placement = item.placement!;
  const asset = assetByPath.get(placement.pathKey)!;
  const attributes = [
    attribute("ref", asset.id),
    attribute("name", clipLabel(placement.clip, placement.pathKey)),
    attribute("offset", framesToTime(item.startFrames, fps)),
    attribute("start", framesToTime(item.sourceStartFrames, fps)),
    attribute("duration", framesToTime(item.durationFrames, fps)),
  ];
  if (asset.kind !== "audio") attributes.push(attribute("format", formatResourceId));
  if (!placement.enabled) attributes.push(attribute("enabled", 0));
  if (item.children.length === 0 && !placement.timeMap) {
    lines.push(`${indent}<asset-clip${attributes.join("")}/>`);
    return;
  }
  lines.push(`${indent}<asset-clip${attributes.join("")}>`);
  renderTimeMap(placement, lines, fps, `${indent}  `);
  for (const child of [...item.children].sort(comparePlacements)) renderConnectedClip(child, lines, fps, assetByPath);
  lines.push(`${indent}</asset-clip>`);
}

function renderConnectedClip(placement: Placement, lines: string[], fps: FrameRate, assetByPath: Map<string, AssetResource>) {
  const asset = assetByPath.get(placement.pathKey)!;
  const indent = "              ";
  const attributes = [
    attribute("ref", asset.id),
    attribute("lane", placement.lane),
    attribute("name", clipLabel(placement.clip, placement.pathKey)),
    attribute("offset", framesToTime(placement.offsetFrames, fps)),
    attribute("start", framesToTime(placement.sourceStartFrames, fps)),
    attribute("duration", framesToTime(placement.durationFrames, fps)),
  ];
  if (asset.kind !== "audio") attributes.push(attribute("format", formatResourceId));
  if (!placement.enabled) attributes.push(attribute("enabled", 0));
  if (!placement.timeMap) {
    lines.push(`${indent}<asset-clip${attributes.join("")}/>`);
    return;
  }
  lines.push(`${indent}<asset-clip${attributes.join("")}>`);
  renderTimeMap(placement, lines, fps, `${indent}  `);
  lines.push(`${indent}</asset-clip>`);
}

/** 恒定变速：首尾两点线性映射「元素本地时间轴 → 源时间」，DTD 的 timeMap/timept 只允许这些属性。 */
function renderTimeMap(placement: Placement, lines: string[], fps: FrameRate, indent: string) {
  const map = placement.timeMap;
  if (!map) return;
  lines.push(`${indent}<timeMap>`);
  for (const point of [
    { time: map.timeStartFrames, value: map.sourceStartFrames },
    { time: map.timeEndFrames, value: map.sourceEndFrames },
  ]) {
    lines.push(`${indent}  <timept${attribute("time", framesToTime(point.time, fps))}${attribute("value", framesToTime(point.value, fps))}${attribute("interp", "linear")}/>`);
  }
  lines.push(`${indent}</timeMap>`);
}
