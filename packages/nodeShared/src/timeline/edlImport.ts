// ACT: CMX 3600 EDL（有限子集）→ 时间轴，与 edl.ts 的导出互为往返。
// 只恢复事件的基础字段（记录位置/源窗口/素材引用/通道）；CMX 3600 没有表达的能力逐项告警。
import { z } from "zod";
import {
  DEFAULT_TIMELINE_TIMEBASE,
  FRAME_RATE_23_976,
  FRAME_RATE_29_97,
  FRAME_RATE_30,
  FRAME_RATE_59_94,
  TIMELINE_SCHEMA_VERSION,
  frameRateToNumber,
  framesToMediaTime,
  maxClipSpeed,
  minClipSpeed,
  type FrameRate,
  type Timeline,
  type TimelineAssetKind,
  type TimelineClip,
  type TimelineTrack,
} from "./types.ts";
import { validateTimeline } from "./validate.ts";

/** 路由与 Agent 工具共用的帧率入参：数值或 { numerator, denominator } 有理数，范围 1–240。 */
export const edlFrameRateSchema = z.union([
  z.number().min(1).max(240),
  z.strictObject({
    numerator: z.number().int().positive(),
    denominator: z.number().int().positive(),
  }).refine(value => {
    const rate = value.numerator / value.denominator;
    return rate >= 1 && rate <= 240;
  }, "帧率必须在 1–240 之间"),
]);

export interface EdlImportOptions {
  /** 目标时间基，缺省 DEFAULT_TIMELINE_TIMEBASE。 */
  timebase?: number;
  /** 时间码帧率：有理数或数值（1–240）；CMX 3600 不写帧率，缺省 30fps。 */
  fps?: FrameRate | number;
  /** 按 29.97 丢帧时间码解析（每 10 分钟跳过 2 个帧号）；仅名义 30fps 支持。 */
  dropFrame?: boolean;
}

export interface EdlImportResult {
  timeline: Timeline;
  warnings: string[];
  /** 成功导入的事件数，等于导入的片段数。 */
  eventCount: number;
}

const defaultFrameRate: FrameRate = { ...FRAME_RATE_30 };
const defaultFrameRateWarning = "EDL 不携带帧率，已按 30fps 解析；如原工程是其他帧率请重新导入并指定";
const videoExtensions = new Set(["mp4", "mov", "mkv", "webm", "avi", "m4v", "mxf", "mts", "mpg", "mpeg", "ts"]);
const audioExtensions = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "aif", "aiff"]);
const imageExtensions = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "avif", "heic"]);
/** 与 validate.ts 的轨道/资产兼容表同口径；本模块只导入 video/audio 轨。 */
const compatibleAssets: Record<"video" | "audio", readonly TimelineAssetKind[]> = {
  video: ["video", "image", "timeline"],
  audio: ["audio", "video"],
};
/** CMX 3600 里不指向具体素材的卷号：黑色/辅助素材，不能当片段名用。 */
const placeholderReels = new Set(["AX", "BL", "BLACK"]);

const titlePattern = /^TITLE\s*:/i;
const fcmPattern = /^FCM\s*:/i;
const timecodePattern = /^(\d{1,3}):(\d{1,2}):(\d{1,2})[:;](\d{1,2})$/;
const audioChannelPattern = /^A(\d*)$/i;
const videoChannelPattern = /^V\d*$/i;

interface RawEdlEvent {
  lineNumber: number;
  reel: string;
  /** `video` 或音频通道序号（1 起，A1 为 1）。 */
  channel: "video" | number;
  sourceInFrames: number;
  sourceOutFrames: number;
  recordInFrames: number;
  recordOutFrames: number;
  name?: string;
  filePath?: string;
}

interface ParsedEdlText {
  title?: string;
  dropFrame: boolean;
  /** 是否出现过 FCM 行；没有时说明 EDL 未声明丢帧语义。 */
  hasFrameMarker: boolean;
  events: RawEdlEvent[];
  unsupported: string[];
  ignoredLineCount: number;
}

interface BuildContext {
  timebase: number;
  fps: FrameRate;
  warnings: string[];
  clipIds: Set<string>;
  retimedCount: number;
  missingMediaCount: number;
}

function isWorkspaceRelative(path: string) {
  return !isLocalAbsolutePath(path) && !isUrlPath(path) && !posixSegments(path).includes("..");
}

function posixSegments(path: string) {
  return toPosixPath(path).split("/").filter(segment => segment.length > 0 && segment !== ".");
}

function toPosixPath(path: string) {
  return path.replaceAll("\\", "/");
}

function isLocalAbsolutePath(path: string) {
  return path.startsWith("/") || /^[a-zA-Z]:\//.test(path);
}

function isUrlPath(path: string) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) && !isLocalAbsolutePath(path);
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

/** 数值帧率：整数按整数比，23.976/29.97/59.94 还原成 NTSC 精确有理数，其余保留千分位。 */
function numberToFrameRate(value: number): FrameRate {
  for (const rate of [FRAME_RATE_23_976, FRAME_RATE_29_97, FRAME_RATE_59_94]) {
    if (Math.abs(value - frameRateToNumber(rate)) < 0.0005) return { ...rate };
  }
  if (Number.isInteger(value)) return { numerator: value, denominator: 1 };
  return { numerator: Math.round(value * 1000), denominator: 1000 };
}

function resolveFrameRate(options: EdlImportOptions): FrameRate {
  const raw = options.fps === undefined
    ? { ...defaultFrameRate }
    : typeof options.fps === "number" ? numberToFrameRate(options.fps) : { ...options.fps };
  if (!Number.isSafeInteger(raw.numerator) || raw.numerator <= 0
    || !Number.isSafeInteger(raw.denominator) || raw.denominator <= 0) {
    throw new RangeError("帧率必须是正有理数");
  }
  const rate = raw.numerator / raw.denominator;
  if (rate < 1 || rate > 240) throw new RangeError("帧率必须在 1–240 之间");
  if (!options.dropFrame) return raw;
  if (Math.round(rate) !== 30) throw new RangeError("丢帧时间码只支持 29.97/30fps 名义帧率");
  // ACT: 丢帧时间码只存在于 29.97；即使用户传入 30 也按 29.97 输出，避免时间轴帧率与实际时间码不一致。
  return { ...FRAME_RATE_29_97 };
}

function resolveTimebase(options: EdlImportOptions): number {
  if (options.timebase === undefined) return DEFAULT_TIMELINE_TIMEBASE;
  if (!Number.isSafeInteger(options.timebase) || options.timebase <= 0) throw new RangeError("timebase 必须是正整数");
  return options.timebase;
}

/**
 * 时间码 → 帧号。非丢帧按名义帧率计帧：23.976 用 24、29.97 用 30，与 edl.ts 的写出规则一致。
 * 丢帧时间码（名义 30fps）每分钟跳过 2 个帧号、整 10 分钟不跳：
 * 实际帧号 = (时×3600 + 分×60 + 秒)×30 + 帧 − 2×(总分钟 − ⌊总分钟/10⌋)。
 */
function parseTimecodeFrames(value: string, nominalRate: number, dropFrame: boolean): number | undefined {
  const match = timecodePattern.exec(value);
  if (!match) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const frames = Number(match[4]);
  if (minutes > 59 || seconds > 59 || frames >= nominalRate) return undefined;
  const nominalFrames = (hours * 3600 + minutes * 60 + seconds) * nominalRate + frames;
  if (!dropFrame) return nominalFrames;
  const totalMinutes = hours * 60 + minutes;
  const droppedFrames = 2 * (totalMinutes - Math.floor(totalMinutes / 10));
  return nominalFrames - droppedFrames;
}

function parseChannel(token: string): "video" | number | undefined {
  if (videoChannelPattern.test(token)) return "video";
  const audio = audioChannelPattern.exec(token);
  if (!audio) return undefined;
  const index = audio[1] ? Number(audio[1]) : 1;
  return Number.isSafeInteger(index) && index >= 1 ? index : undefined;
}

/** 逐行解析 EDL：头部、事件行与紧随其后的 `*` 注释；未知文本行只汇总一条告警。 */
function parseEdlText(text: string, nominalRate: number, dropFrame: boolean): ParsedEdlText {
  const parsed: ParsedEdlText = { dropFrame: false, hasFrameMarker: false, events: [], unsupported: [], ignoredLineCount: 0 };
  let current: RawEdlEvent | undefined;
  const lines = text.split(/\r\n|\r|\n/);
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line) continue;
    const lineNumber = index + 1;
    const titleMatch = titlePattern.exec(line);
    if (titleMatch) {
      const title = line.slice(titleMatch[0].length).trim();
      if (title) parsed.title = title;
      current = undefined;
      continue;
    }
    const fcmMatch = fcmPattern.exec(line);
    if (fcmMatch) {
      const value = line.slice(fcmMatch[0].length).trim();
      parsed.dropFrame = /DROP/i.test(value) && !/NON[-\s]?DROP/i.test(value);
      parsed.hasFrameMarker = true;
      current = undefined;
      continue;
    }
    if (line.startsWith("*")) {
      const comment = line.replace(/^\*+\s*/, "").trim();
      const upper = comment.toUpperCase();
      if (upper.startsWith("FROM CLIP NAME:")) {
        const name = comment.slice("FROM CLIP NAME:".length).trim();
        if (current && name) current.name = name;
        continue;
      }
      if (upper.startsWith("FROM FILE:")) {
        const filePath = comment.slice("FROM FILE:".length).trim();
        if (current && filePath) current.filePath = filePath;
        continue;
      }
      // ACT: 部分 NLE 写 FROM SOURCE FILE；只在缺少 FROM FILE 时兜底，避免覆盖标准字段。
      if (upper.startsWith("FROM SOURCE FILE:")) {
        const filePath = comment.slice("FROM SOURCE FILE:".length).trim();
        if (current && filePath && current.filePath === undefined) current.filePath = filePath;
        continue;
      }
      if (/^UNSUPPORTED\b/i.test(comment)) {
        const message = comment.replace(/^UNSUPPORTED\s*:?\s*/i, "").trim();
        if (message) parsed.unsupported.push(message);
      }
      continue;
    }
    if (!/^\d/.test(line)) {
      parsed.ignoredLineCount++;
      current = undefined;
      continue;
    }
    const tokens = line.split(/\s+/);
    if (tokens.length < 8) {
      parsed.unsupported.push(`第 ${lineNumber} 行事件格式无法识别，已跳过`);
      current = undefined;
      continue;
    }
    const sourceInFrames = parseTimecodeFrames(tokens[tokens.length - 4]!, nominalRate, dropFrame);
    const sourceOutFrames = parseTimecodeFrames(tokens[tokens.length - 3]!, nominalRate, dropFrame);
    const recordInFrames = parseTimecodeFrames(tokens[tokens.length - 2]!, nominalRate, dropFrame);
    const recordOutFrames = parseTimecodeFrames(tokens[tokens.length - 1]!, nominalRate, dropFrame);
    if (sourceInFrames === undefined || sourceOutFrames === undefined
      || recordInFrames === undefined || recordOutFrames === undefined) {
      parsed.unsupported.push(`第 ${lineNumber} 行事件的时间码无法识别，已跳过`);
      current = undefined;
      continue;
    }
    const channel = parseChannel(tokens[2]!);
    if (channel === undefined) {
      parsed.unsupported.push(`第 ${lineNumber} 行事件的通道「${tokens[2]}」暂不支持，已跳过`);
      current = undefined;
      continue;
    }
    const cut = tokens[3]!.toUpperCase();
    if (cut !== "C") {
      parsed.unsupported.push(`第 ${lineNumber} 行事件的剪辑类型 ${tokens[3]} 暂不支持（当前只导入硬切 C），已跳过`);
      current = undefined;
      continue;
    }
    current = {
      lineNumber,
      reel: tokens[1]!,
      channel,
      sourceInFrames,
      sourceOutFrames,
      recordInFrames,
      recordOutFrames,
    };
    parsed.events.push(current);
  }
  return parsed;
}

/** `* FROM FILE:` → 工作区相对路径；URL、本地绝对路径与越界路径都拒绝，避免把外部路径写进工程。 */
function resolveEventPath(rawPath: string | undefined, label: string, warnings: string[]): { path?: string; skipped: boolean } {
  if (rawPath === undefined) return { skipped: false };
  // ACT: 只对合法的 %XX 转义解码，避免文件名里的字面 % 被误判成编码错误而丢事件。
  const rawText = rawPath.trim();
  let decoded: string;
  try {
    decoded = toPosixPath(/%[0-9A-Fa-f]{2}/.test(rawText) ? decodeURIComponent(rawText) : rawText);
  } catch {
    // ACT: 解码失败按原文处理，文件名里的字面 % 不能导致整条事件丢失。
    decoded = toPosixPath(rawText);
    warnings.push(`事件「${label}」的 FROM FILE 含无法解析的百分号编码，已按原文路径处理`);
  }
  const normalized = decoded.startsWith("file://") ? decoded.slice("file://".length) : decoded;
  if (!normalized) return { skipped: false };
  if (isUrlPath(normalized)) {
    warnings.push(`事件「${label}」的 FROM FILE 是 URL（${normalized}），无法对应工作区文件，已跳过该事件`);
    return { skipped: true };
  }
  if (isLocalAbsolutePath(normalized)) {
    warnings.push(`事件「${label}」的 FROM FILE 是本地绝对路径（${normalized}），无法对应工作区文件，已跳过该事件`);
    return { skipped: true };
  }
  if (!isWorkspaceRelative(normalized)) {
    warnings.push(`事件「${label}」的 FROM FILE 超出工作区（${normalized}），已跳过该事件`);
    return { skipped: true };
  }
  return { path: posixSegments(normalized).join("/"), skipped: false };
}

function eventName(event: RawEdlEvent) {
  const name = event.name?.trim();
  if (name) return name;
  return placeholderReels.has(event.reel.toUpperCase()) ? undefined : event.reel;
}

function eventLabel(event: RawEdlEvent) {
  return eventName(event) ?? `事件 ${event.lineNumber}`;
}

function uniqueClipId(event: RawEdlEvent, used: Set<string>) {
  let id = `clip-${event.lineNumber}`;
  let suffix = 2;
  while (used.has(id)) id = `clip-${event.lineNumber}-${suffix++}`;
  used.add(id);
  return id;
}

/** 单条事件 → 片段；源窗口与记录时长不一致时按两者比值还原变速，超范围直接告警跳过。 */
function buildEventClip(event: RawEdlEvent, trackKind: "video" | "audio", context: BuildContext): TimelineClip | undefined {
  const label = eventLabel(event);
  const resolved = resolveEventPath(event.filePath, label, context.warnings);
  if (resolved.skipped) return undefined;
  const path = resolved.path;
  if (path === undefined) context.missingMediaCount++;
  const trimIn = framesToMediaTime(event.sourceInFrames, context.fps, context.timebase);
  const trimOut = framesToMediaTime(event.sourceOutFrames, context.fps, context.timebase);
  const start = framesToMediaTime(event.recordInFrames, context.fps, context.timebase);
  const duration = framesToMediaTime(event.recordOutFrames - event.recordInFrames, context.fps, context.timebase);
  if (duration.ticks <= 0) {
    context.warnings.push(`事件「${label}」的记录时间码没有正时长，已跳过`);
    return undefined;
  }
  if (trimOut.ticks <= trimIn.ticks) {
    context.warnings.push(`事件「${label}」的源入出点没有正时长，已跳过`);
    return undefined;
  }
  const sourceWindowTicks = trimOut.ticks - trimIn.ticks;
  // ACT: CMX 3600 用源时长/记录时长之差隐含变速；按比值还原成恒定 speed 才能通过时间轴时长不变量。
  let speed: number | undefined;
  if (sourceWindowTicks !== duration.ticks) {
    const ratio = sourceWindowTicks / duration.ticks;
    if (!Number.isFinite(ratio) || ratio < minClipSpeed || ratio > maxClipSpeed) {
      context.warnings.push(`事件「${label}」的源时长与记录时长相差 ${ratio.toFixed(2)} 倍，超出 ${minClipSpeed}–${maxClipSpeed} 变速范围，已跳过该事件`);
      return undefined;
    }
    speed = ratio;
    context.retimedCount++;
  }
  const fromPath = inferAssetKindFromPath(path);
  const fallback: TimelineAssetKind = trackKind === "audio" ? "audio" : "video";
  const compatible = fromPath !== undefined && compatibleAssets[trackKind].includes(fromPath);
  if (fromPath !== undefined && !compatible) {
    context.warnings.push(`事件「${label}」的素材类型 ${fromPath} 与 ${trackKind} 轨道不匹配，已按 ${fallback} 导入`);
  }
  const kind: TimelineAssetKind = compatible && fromPath !== undefined ? fromPath : fallback;
  const name = eventName(event);
  const assetId = inferAssetIdFromPath(path) ?? name ?? `asset-${event.lineNumber}`;
  const clip: TimelineClip = {
    id: uniqueClipId(event, context.clipIds),
    ...(name !== undefined ? { name } : {}),
    assetRef: {
      assetId,
      kind,
      ...(path !== undefined ? { path } : {}),
    },
    start,
    duration,
    trimIn,
    trimOut,
    ...(speed !== undefined ? { speed } : {}),
  };
  return clip;
}

function buildTrackClips(events: RawEdlEvent[], trackKind: "video" | "audio", label: string, context: BuildContext): TimelineClip[] {
  const clips: TimelineClip[] = [];
  let previousEnd = 0;
  const sorted = [...events].sort((left, right) => left.recordInFrames - right.recordInFrames || left.lineNumber - right.lineNumber);
  for (const event of sorted) {
    const clip = buildEventClip(event, trackKind, context);
    if (!clip) continue;
    if (clip.start.ticks < previousEnd) {
      context.warnings.push(`事件「${eventLabel(event)}」与${label}上已有片段在记录时间上重叠，已跳过`);
      continue;
    }
    clips.push(clip);
    previousEnd = clip.start.ticks + clip.duration.ticks;
  }
  return clips;
}

/** 按通道复原轨道：所有 V 事件进一条视频轨，音频按 A1/A2… 序号各自成轨。 */
function buildTracks(events: RawEdlEvent[], context: BuildContext): TimelineTrack[] {
  const videoEvents: RawEdlEvent[] = [];
  const audioEvents = new Map<number, RawEdlEvent[]>();
  for (const event of events) {
    if (event.channel === "video") {
      videoEvents.push(event);
      continue;
    }
    const list = audioEvents.get(event.channel) ?? [];
    list.push(event);
    audioEvents.set(event.channel, list);
  }
  const tracks: TimelineTrack[] = [];
  if (videoEvents.length > 0) {
    const clips = buildTrackClips(videoEvents, "video", "视频轨", context);
    if (clips.length > 0) tracks.push({ id: "v1", kind: "video", name: "V", clips });
  }
  const channels = [...audioEvents.keys()].sort((left, right) => left - right);
  for (const [index, channel] of channels.entries()) {
    const clips = buildTrackClips(audioEvents.get(channel)!, "audio", `音频通道 A${channel}`, context);
    if (clips.length > 0) tracks.push({ id: `a${index + 1}`, kind: "audio", name: `A${channel}`, clips });
  }
  return tracks;
}

/**
 * CMX 3600 EDL → 时间轴。
 *
 * - 逐行解析 `TITLE`、`FCM`、事件行（事件号 / 卷号 / 通道 / 剪辑类型 / 源入出点 / 记录入出点）与 `*` 注释；
 * - 记录时间码直接决定 `start`/`duration`，片段间隙原样保留；源时间码决定 `trimIn`/`trimOut`；
 * - 帧率缺省 30fps；`fps` 可为数值或有理数、`dropFrame` 按 29.97 丢帧时间码换算；
 * - V 通道进视频轨，A1/A2… 音频通道各自成轨；`* FROM CLIP NAME` 与卷号给片段名，`* FROM FILE`
 *   必须是工作区相对路径，URL/本地绝对路径告警跳过该事件；
 * - `* UNSUPPORTED` 注释与非法事件行逐条转中文告警；输出统一过 `validateTimeline`，
 *   校验失败抛带 issue 摘要的中文错误，不返回半成品。
 */
export function parseEdlTimeline(text: string, options: EdlImportOptions = {}): EdlImportResult {
  if (typeof text !== "string") throw new Error("EDL 内容必须是文本");
  const warnings: string[] = [];
  const timebase = resolveTimebase(options);
  const fps = resolveFrameRate(options);
  const dropFrame = options.dropFrame === true;
  const nominalRate = Math.max(1, Math.round(frameRateToNumber(fps)));
  const parsed = parseEdlText(text, nominalRate, dropFrame);
  if (options.fps === undefined && !dropFrame) warnings.push(defaultFrameRateWarning);
  if (dropFrame) {
    warnings.push(parsed.dropFrame
      ? "已按 29.97 丢帧时间码解析（每 10 分钟跳过 2 个帧号）"
      : parsed.hasFrameMarker ? "EDL 标记为非丢帧时间码，已按你选择的 29.97 丢帧时间码解析（每 10 分钟跳过 2 个帧号）" : "EDL 没有 FCM 标记，已按你选择的 29.97 丢帧时间码解析（每 10 分钟跳过 2 个帧号）");
  } else if (parsed.dropFrame) {
    warnings.push("EDL 使用丢帧时间码（DROP FRAME），当前按非丢帧时间码解析，时间点可能有偏差");
  }
  warnings.push(...parsed.unsupported);
  if (parsed.ignoredLineCount > 0) warnings.push(`${parsed.ignoredLineCount} 行内容不是标准 CMX 3600 语法，已忽略`);
  const context: BuildContext = {
    timebase,
    fps,
    warnings,
    clipIds: new Set<string>(),
    retimedCount: 0,
    missingMediaCount: 0,
  };
  const tracks = buildTracks(parsed.events, context);
  const timeline: Timeline = {
    version: TIMELINE_SCHEMA_VERSION,
    id: "timeline",
    ...(parsed.title !== undefined ? { name: parsed.title } : {}),
    timebase,
    fps,
    tracks,
  };
  const validated = validateTimeline(timeline);
  if (!validated.ok || !validated.timeline) {
    const summary = validated.issues.slice(0, 3).map(issue => issue.message).join("；");
    const suffix = validated.issues.length > 3 ? `；另有 ${validated.issues.length - 3} 项` : "";
    throw Object.assign(new Error(`导入的 EDL 时间轴不合法：${summary}${suffix}`), { issues: validated.issues });
  }
  const eventCount = tracks.reduce((count, track) => count + track.clips.length, 0);
  if (context.missingMediaCount > 0) warnings.push(`${context.missingMediaCount} 个事件缺少素材路径，已保留为无素材片段，导入后需重新链接素材`);
  if (context.retimedCount > 0) warnings.push(`${context.retimedCount} 个事件的源时长与记录时长不一致，已按两者比值还原变速`);
  if (eventCount === 0) warnings.push("EDL 没有可导入的事件，已返回空时间轴");
  return { timeline: validated.timeline, warnings, eventCount };
}
