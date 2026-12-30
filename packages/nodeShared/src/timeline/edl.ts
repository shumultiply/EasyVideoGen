import { scopeTimelineToCanvas } from "./otio.ts";
import {
  clipSpeed,
  createMediaTime,
  formatTimecode,
  frameRateTimebase,
  seamTransitionExchangeWarning,
  type FrameRate,
  type Timeline,
  type TimelineClip,
  type TimelineTrack,
} from "./types.ts";

/**
 * 时间轴 → CMX 3600 EDL（有限子集）。
 *
 * 只写交换需要的主结构：`TITLE`、`FCM`、事件行（事件号 / 素材名 / 通道 / 剪辑类型 / 源入出点 / 记录入出点）
 * 与注释行。CMX 3600 只表达一条视频轨和若干音频通道，所以多视频轨、文字、效果轨、隐藏轨、禁用片段都
 * 在文档里以 `* UNSUPPORTED:` / `* NOTE:` 注释与 warnings 明确降级，不静默丢弃。
 *
 * - 记录时间码直接等于时间轴位置：起点非 0 或片段间有间隙时靠记录时间码承接，不写黑色占位事件。
 * - 时间码按 `timeline.fps` 换算，非整数帧率使用非丢帧计数（`FCM: NON-DROP FRAME`）。
 * - 源时间用 `trimIn`/`trimOut`；变速、倒放、定格只写注释——CMX 3600 没有时间重映射表达。
 * - 输出 UTF-8、LF 换行、以换行结尾。
 */

const defaultFrameRate: FrameRate = { numerator: 30, denominator: 1 };
const defaultTitle = "timeline";
const maxCommentLength = 500;

export interface EdlExportOptions {
  /** 当前导出画布（工作区相对路径）；给出时只导出属于这张画布的片段。 */
  canvasPath?: string;
  /** 覆盖 TITLE；缺省用 `timeline.name`，再回退 `timeline.id`。 */
  title?: string;
}

export interface EdlExportResult {
  edl: string;
  warnings: string[];
  eventCount: number;
}

/** 时间重映射字段按可选读取，兼容没有这些字段的旧数据。 */
type RemapFlags = { reverse?: boolean; freeze?: boolean };

interface FrameGrid {
  fps: FrameRate;
  timebase: number;
}

interface EdlEvent {
  clip: TimelineClip;
  track: TimelineTrack;
  /** CMX 通道：主视频轨 `V`，音频轨按 `A1`、`A2`… 顺序编号。 */
  channel: string;
  sourceInFrames: number;
  sourceOutFrames: number;
  recordInFrames: number;
  recordOutFrames: number;
  comments: string[];
}

interface EdlCounters {
  otherVideoTracks: number;
  otherVideoClips: number;
  textClips: number;
  effectClips: number;
  hiddenTracks: number;
  hiddenTrackClips: number;
  mutedTracks: number;
  disabledClips: number;
  missingPathClips: number;
  offGridClips: number;
  retimedClips: number;
  unsupportedClips: number;
  audioTracks: number;
  rangeMismatchClips: number;
}

function createCounters(): EdlCounters {
  return {
    otherVideoTracks: 0,
    otherVideoClips: 0,
    textClips: 0,
    effectClips: 0,
    hiddenTracks: 0,
    hiddenTrackClips: 0,
    mutedTracks: 0,
    disabledClips: 0,
    missingPathClips: 0,
    offGridClips: 0,
    retimedClips: 0,
    unsupportedClips: 0,
    audioTracks: 0,
    rangeMismatchClips: 0,
  };
}

function validFrameRate(fps: FrameRate | undefined): fps is FrameRate {
  return !!fps
    && Number.isSafeInteger(fps.numerator) && fps.numerator > 0
    && Number.isSafeInteger(fps.denominator) && fps.denominator > 0;
}

function resolveFrameRate(fps: FrameRate, warnings: string[]): FrameRate {
  if (validFrameRate(fps)) return { ...fps };
  warnings.push("时间轴帧率无效，已按 30fps 导出");
  return { ...defaultFrameRate };
}

function framesAt(grid: FrameGrid, ticks: number) {
  return Math.round((ticks * grid.fps.numerator) / (grid.timebase * grid.fps.denominator));
}

function isFrameAligned(grid: FrameGrid, ticks: number) {
  const exact = (ticks * grid.fps.numerator) / (grid.timebase * grid.fps.denominator);
  return Math.abs(exact - Math.round(exact)) < 1e-6;
}

/** 帧号 → 非丢帧时间码 HH:MM:SS:FF；复用时间码工具，按帧率有理数精确换算。 */
function timecodeAt(frames: number, fps: FrameRate) {
  const timebase = frameRateTimebase(fps);
  const ticksPerFrame = (timebase * fps.denominator) / fps.numerator;
  return formatTimecode(createMediaTime(Math.round(frames * ticksPerFrame), timebase), fps);
}

/** 注释与 TITLE 只允许单行：压平换行并丢掉控制符。 */
function singleLine(value: string) {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
}

function limited(value: string, max = maxCommentLength) {
  const normalized = singleLine(value);
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function clipLabel(clip: TimelineClip) {
  const name = clip.name?.trim();
  return name && name.length > 0 ? name : clip.assetRef.assetId;
}

function sortedClips(clips: TimelineClip[]) {
  return [...clips].sort((left, right) => left.start.ticks - right.start.ticks
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** 可参与 EDL 的片段：未禁用且不是文字片段；具体轨道是否导出由调用方判断。 */
function exportableClip(clip: TimelineClip) {
  return clip.enabled !== false && clip.assetRef.kind !== "text";
}

function remapFlagsOf(clip: TimelineClip): RemapFlags {
  return clip as TimelineClip & RemapFlags;
}

/** ACT: CMX 3600 没有时间重映射表达，变速/倒放/定格只写注释，不伪造事件语义。 */
function timeRemapComments(clip: TimelineClip, speed: number): string[] {
  const label = clipLabel(clip);
  const remap = remapFlagsOf(clip);
  const comments: string[] = [];
  if (!Number.isFinite(speed) || speed === 0) {
    comments.push(`* UNSUPPORTED: 片段「${label}」为定格，CMX 3600 无定格表达，已按源窗口与时间轴时长导出`);
  } else if (speed < 0) {
    comments.push(`* UNSUPPORTED: 片段「${label}」倒放 ${speed}x，CMX 3600 无倒放表达，已按源窗口与时间轴时长导出`);
  } else if (speed !== 1) {
    comments.push(`* UNSUPPORTED: 片段「${label}」变速 ${speed}x，CMX 3600 无变速表达，已按源窗口与时间轴时长导出`);
  }
  if (remap.reverse === true) comments.push(`* UNSUPPORTED: 片段「${label}」倒放未导出`);
  if (remap.freeze === true) comments.push(`* UNSUPPORTED: 片段「${label}」定格未导出`);
  return comments;
}

/** 特效类能力在 CMX 3600 里没有表达，逐项写注释。 */
function featureComments(clip: TimelineClip): string[] {
  const label = clipLabel(clip);
  const comments: string[] = [];
  if (clip.transition) comments.push(`* UNSUPPORTED: 片段「${label}」的转场 ${clip.transition.kind} 未导出`);
  if (clip.effects?.some(effect => effect.enabled !== false)) comments.push(`* UNSUPPORTED: 片段「${label}」的效果未导出`);
  if (clip.animations?.length) comments.push(`* UNSUPPORTED: 片段「${label}」的关键帧动画未导出`);
  if (clip.transform) comments.push(`* UNSUPPORTED: 片段「${label}」的变换未导出`);
  if ((clip.volume !== undefined && clip.volume !== 1) || clip.audioFade) {
    comments.push(`* UNSUPPORTED: 片段「${label}」的音量或淡入淡出未导出`);
  }
  return comments;
}

function buildEvent(clip: TimelineClip, track: TimelineTrack, channel: string, grid: FrameGrid, counters: EdlCounters): EdlEvent | undefined {
  if (clip.enabled === false) {
    counters.disabledClips++;
    return undefined;
  }
  if (clip.assetRef.kind === "text") {
    counters.textClips++;
    return undefined;
  }
  if (!clip.assetRef.path) counters.missingPathClips++;
  if (!isFrameAligned(grid, clip.start.ticks) || !isFrameAligned(grid, clip.duration.ticks)
    || !isFrameAligned(grid, clip.trimIn.ticks) || !isFrameAligned(grid, clip.trimOut.ticks)) {
    counters.offGridClips++;
  }
  const rawSpeed = clipSpeed(clip);
  const remap = remapFlagsOf(clip);
  const retimed = rawSpeed !== 1 || remap.reverse === true || remap.freeze === true;
  if (retimed) counters.retimedClips++;
  const sourceWindowTicks = clip.trimOut.ticks - clip.trimIn.ticks;
  if (!retimed && sourceWindowTicks !== clip.duration.ticks) counters.rangeMismatchClips++;
  const features = featureComments(clip);
  const comments = [...features, ...timeRemapComments(clip, rawSpeed)];
  if (features.length > 0) counters.unsupportedClips++;
  const recordInFrames = Math.max(0, framesAt(grid, clip.start.ticks));
  const durationFrames = Math.max(1, framesAt(grid, clip.duration.ticks));
  const sourceInFrames = Math.max(0, framesAt(grid, clip.trimIn.ticks));
  return {
    clip,
    track,
    channel,
    sourceInFrames,
    sourceOutFrames: Math.max(sourceInFrames + 1, framesAt(grid, clip.trimOut.ticks)),
    recordInFrames,
    recordOutFrames: recordInFrames + durationFrames,
    comments,
  };
}

function channelRank(channel: string) {
  return channel === "V" ? 0 : Number(channel.slice(1));
}

function compareEvents(left: EdlEvent, right: EdlEvent) {
  return left.recordInFrames - right.recordInFrames
    || channelRank(left.channel) - channelRank(right.channel)
    || (left.clip.id < right.clip.id ? -1 : left.clip.id > right.clip.id ? 1 : 0);
}

/** 逐通道检查记录时间码是否连续；起点非 0 或中间有空洞都算间隙。 */
function hasRecordGap(events: EdlEvent[]) {
  const byChannel = new Map<string, EdlEvent[]>();
  for (const event of events) {
    const list = byChannel.get(event.channel) ?? [];
    list.push(event);
    byChannel.set(event.channel, list);
  }
  for (const list of byChannel.values()) {
    let cursor = 0;
    for (const event of [...list].sort((left, right) => left.recordInFrames - right.recordInFrames)) {
      if (event.recordInFrames > cursor) return true;
      cursor = Math.max(cursor, event.recordOutFrames);
    }
  }
  return false;
}

function collectEvents(timeline: Timeline, grid: FrameGrid, warnings: string[], counters: EdlCounters) {
  const events: EdlEvent[] = [];
  const activeTracks = timeline.tracks.filter(track => {
    if (!track.hidden) return true;
    counters.hiddenTracks++;
    counters.hiddenTrackClips += track.clips.length;
    return false;
  });
  for (const track of activeTracks) {
    if (track.kind === "text") {
      counters.textClips += track.clips.length;
      continue;
    }
    if (track.kind === "effect") {
      counters.effectClips += track.clips.length;
      continue;
    }
    if (track.kind === "audio" && track.muted) counters.mutedTracks++;
  }
  const primaryVideo = activeTracks.find(track => track.kind === "video" && track.clips.some(exportableClip));
  for (const track of activeTracks) {
    if (track.kind !== "video") continue;
    if (track !== primaryVideo) {
      if (track.clips.length > 0) {
        counters.otherVideoTracks++;
        counters.otherVideoClips += track.clips.length;
      }
      continue;
    }
    for (const clip of sortedClips(track.clips)) {
      const event = buildEvent(clip, track, "V", grid, counters);
      if (event) events.push(event);
    }
  }
  let audioChannel = 1;
  for (const track of activeTracks) {
    if (track.kind !== "audio" || !track.clips.some(exportableClip)) continue;
    const channel = `A${audioChannel++}`;
    counters.audioTracks++;
    for (const clip of sortedClips(track.clips)) {
      const event = buildEvent(clip, track, channel, grid, counters);
      if (event) events.push(event);
    }
  }
  if (!primaryVideo && timeline.tracks.some(track => track.kind === "video")) {
    warnings.push("没有可导出的视频轨，EDL 只写了音频通道");
  }
  if (counters.mutedTracks > 0) warnings.push(`${counters.mutedTracks} 条音频轨的静音状态未导出`);
  return events.sort(compareEvents);
}

function globalComments(events: EdlEvent[], counters: EdlCounters, grid: FrameGrid) {
  const comments: string[] = [];
  if (hasRecordGap(events)) {
    comments.push("* NOTE: 记录时间码直接反映时间轴位置，片段间隙未写黑色占位事件");
  }
  if (counters.otherVideoTracks > 0) {
    comments.push(`* UNSUPPORTED: CMX 3600 只表达一条视频轨，其余 ${counters.otherVideoTracks} 条视频轨的 ${counters.otherVideoClips} 个片段未导出`);
  }
  if (counters.textClips > 0) comments.push(`* UNSUPPORTED: ${counters.textClips} 条文字/字幕片段未导出，EDL 不支持字幕`);
  if (counters.effectClips > 0) comments.push(`* UNSUPPORTED: ${counters.effectClips} 条效果轨片段未导出`);
  if (counters.hiddenTracks > 0) comments.push(`* UNSUPPORTED: ${counters.hiddenTracks} 条隐藏轨道（共 ${counters.hiddenTrackClips} 个片段）未导出`);
  if (counters.disabledClips > 0) comments.push(`* UNSUPPORTED: ${counters.disabledClips} 个已禁用片段未导出`);
  if (counters.missingPathClips > 0) comments.push(`* UNSUPPORTED: ${counters.missingPathClips} 个片段缺少源文件路径，导入后需重新链接素材`);
  if (counters.offGridClips > 0) comments.push(`* NOTE: ${counters.offGridClips} 个片段时间不在帧边界上，已按最近帧取整`);
  if (grid.fps.denominator !== 1) comments.push("* NOTE: 时间码按非丢帧计数（FCM: NON-DROP FRAME）");
  if (events.length === 0) comments.push("* NOTE: 时间轴没有可导出的片段");
  return comments;
}

function appendWarnings(warnings: string[], timeline: Timeline, events: EdlEvent[], counters: EdlCounters, grid: FrameGrid) {
  if (events.length === 0) warnings.push("时间轴没有可导出的片段，已输出空 EDL");
  if (events.length > 999) warnings.push(`事件数 ${events.length} 超过 CMX 3600 的 999 条上限，部分 NLE 可能无法完整导入`);
  if (counters.otherVideoTracks > 0) {
    warnings.push(`${counters.otherVideoTracks} 条视频轨未导出（CMX 3600 只表达一条视频轨），共 ${counters.otherVideoClips} 个片段`);
  }
  if (counters.textClips > 0) warnings.push(`${counters.textClips} 条文字/字幕片段未导出（EDL 不支持字幕）`);
  if (counters.effectClips > 0) warnings.push(`${counters.effectClips} 条效果轨片段未导出`);
  if (counters.hiddenTracks > 0) warnings.push(`${counters.hiddenTracks} 条隐藏轨道未导出（共 ${counters.hiddenTrackClips} 个片段）`);
  if (counters.disabledClips > 0) warnings.push(`${counters.disabledClips} 个已禁用片段未导出`);
  if (counters.missingPathClips > 0) warnings.push(`${counters.missingPathClips} 个片段缺少源文件路径，导入后需重新链接素材`);
  if (counters.retimedClips > 0) warnings.push(`${counters.retimedClips} 个片段带变速/倒放/定格，CMX 3600 不表达时间重映射，已在注释中标明`);
  if (counters.unsupportedClips > 0) warnings.push(`${counters.unsupportedClips} 个片段含转场/效果/关键帧/变换/音量变化，已在注释中标明未导出`);
  if (counters.rangeMismatchClips > 0) warnings.push(`${counters.rangeMismatchClips} 个片段的源窗口与时间轴时长不一致，已按各自时间码导出`);
  if (counters.offGridClips > 0) warnings.push(`${counters.offGridClips} 个片段时间不在帧边界上，已按最近帧取整`);
  if (counters.audioTracks > 0) warnings.push(`${counters.audioTracks} 条音频轨按 A1/A2… 顺序写入 CMX 通道`);
  if (grid.fps.denominator !== 1) warnings.push(`时间轴帧率 ${grid.fps.numerator}/${grid.fps.denominator} 使用非丢帧时间码（FCM: NON-DROP FRAME）`);
  if (timeline.tracks.length === 0) warnings.push("时间轴没有轨道");
}

function renderEdl(title: string, comments: string[], events: EdlEvent[], fps: FrameRate) {
  const lines: string[] = [`TITLE:   ${title}`, "FCM: NON-DROP FRAME", ""];
  for (const comment of comments) lines.push(limited(comment));
  if (comments.length > 0) lines.push("");
  for (const [index, event] of events.entries()) {
    const number = String(index + 1).padStart(3, "0");
    lines.push(`${number}  AX  ${event.channel}  C  ${timecodeAt(event.sourceInFrames, fps)} ${timecodeAt(event.sourceOutFrames, fps)} ${timecodeAt(event.recordInFrames, fps)} ${timecodeAt(event.recordOutFrames, fps)}`);
    lines.push(`* FROM CLIP NAME: ${limited(clipLabel(event.clip))}`);
    // ACT: CMX 的 FROM FILE 注释是多家 NLE 重新链接素材时读取的标准字段。
    if (event.clip.assetRef.path) lines.push(`* FROM FILE: ${limited(event.clip.assetRef.path)}`);
    for (const comment of event.comments) lines.push(limited(comment));
    if (index < events.length - 1) lines.push("");
  }
  const text = lines.join("\n");
  return text.endsWith("\n") ? text : `${text}\n`;
}

export function exportTimelineToEdl(timeline: Timeline, options: EdlExportOptions = {}): EdlExportResult {
  const warnings: string[] = [];
  const scoped = scopeTimelineToCanvas(timeline, options.canvasPath);
  // ACT: 速度曲线与多机位是时间轴本地语义，交换格式没有对应表达；显式告警而不是静默按 1×/多轨处理。
  const timeMapClipCount = scoped.timeline.tracks.reduce((count, track) => count + track.clips.filter(clip => clip.timeMap !== undefined).length, 0);
  const multicamGroupCount = scoped.timeline.multicamGroups?.length ?? 0;
  if (timeMapClipCount > 0) warnings.push(`${timeMapClipCount} 个速度曲线片段在交换格式中没有对应表达，已按 1× 写入`);
  if (multicamGroupCount > 0) warnings.push(`${multicamGroupCount} 个多机位组在交换格式中没有对应表达，已按普通多轨写入`);
  if (scoped.skippedClipIds.length > 0) warnings.push(`${scoped.skippedClipIds.length} 个片段属于其他画布，未导出`);
  const seamWarning = seamTransitionExchangeWarning(scoped.timeline);
  if (seamWarning) warnings.push(seamWarning);
  const fps = resolveFrameRate(scoped.timeline.fps, warnings);
  const grid: FrameGrid = { fps, timebase: scoped.timeline.timebase };
  const counters = createCounters();
  const events = collectEvents(scoped.timeline, grid, warnings, counters);
  const comments = globalComments(events, counters, grid);
  appendWarnings(warnings, scoped.timeline, events, counters, grid);
  const rawTitle = options.title ?? scoped.timeline.name ?? scoped.timeline.id ?? defaultTitle;
  const title = limited(rawTitle, 80) || defaultTitle;
  return { edl: renderEdl(title, comments, events, fps), warnings, eventCount: events.length };
}

export function serializeEdl(timeline: Timeline, options: EdlExportOptions = {}): string {
  return exportTimelineToEdl(timeline, options).edl;
}
