import type { Timeline } from "@easyvideogen/node-shared/timeline";
import { frameTicks, insertClip, roundTicksToFrame } from "./timelineOps";

/**
 * 字幕导入导出。
 *
 * 时间轴里的字幕就是文字轨上的文字片段：正文存放在 `clip.name`（与导出时烧录的正文同源），
 * 位置由片段起点/时长决定。这里只做 SRT/VTT 文本与时间轴片段之间的纯换算，不读写磁盘。
 */

export interface SubtitleCue {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export type SubtitleFormat = "srt" | "vtt";

/** 与时间轴片段上限一致，导入时留出余量，避免一次粘贴把契约撑爆。 */
const maxCues = 1500;

function pad(value: number, length: number) {
  return String(value).padStart(length, "0");
}

function parseTimestamp(value: string): number | undefined {
  const trimmed = value.trim();
  const full = /^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(trimmed);
  if (full) return Number(full[1]) * 3600 + Number(full[2]) * 60 + Number(full[3]) + Number(`0.${full[4]!.padEnd(3, "0")}`);
  const short = /^(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(trimmed);
  if (short) return Number(short[1]) * 60 + Number(short[2]) + Number(`0.${short[3]!.padEnd(3, "0")}`);
  return undefined;
}

/** 同时接受 SRT 与 WebVTT：有 `WEBVTT` 头按 VTT 处理，时间戳逗号/句点都认。 */
export function parseSubtitleText(text: string): SubtitleCue[] {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues: SubtitleCue[] = [];
  for (const block of normalized.split(/\n{2,}/)) {
    const lines = block.split("\n").filter(line => line.trim() !== "");
    if (!lines.length) continue;
    if (/^WEBVTT/i.test(lines[0]!)) {
      lines.shift();
      if (!lines.length) continue;
    }
    if (/^(NOTE|STYLE|REGION)\b/.test(lines[0]!)) continue;
    const timingIndex = lines.findIndex(line => line.includes("-->"));
    if (timingIndex < 0) continue;
    const [from, to] = lines[timingIndex]!.split("-->").map(part => (part ?? "").trim().split(/\s+/)[0] ?? "");
    const startSeconds = parseTimestamp(from);
    const endSeconds = parseTimestamp(to);
    if (startSeconds === undefined || endSeconds === undefined || endSeconds <= startSeconds) continue;
    // ACT: 简单去掉内联样式标签（<i>/<b>/<c> 等）；字幕正文不保留富文本，避免烧录时再解析一遍。
    const body = lines.slice(timingIndex + 1).join("\n").replace(/<[^>]+>/g, "").trim();
    if (!body) continue;
    cues.push({ startSeconds, endSeconds, text: body });
    if (cues.length >= maxCues) break;
  }
  return cues;
}

function formatTimestamp(seconds: number, separator: "," | ".") {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const total = (totalMs - ms) / 1000;
  return `${pad(Math.floor(total / 3600), 2)}:${pad(Math.floor(total / 60) % 60, 2)}:${pad(total % 60, 2)}${separator}${pad(ms, 3)}`;
}

function timelineCues(timeline: Timeline): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const track of timeline.tracks) {
    if (track.kind !== "text" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const text = clip.name?.trim();
      if (!text) continue;
      cues.push({
        startSeconds: clip.start.ticks / timeline.timebase,
        endSeconds: (clip.start.ticks + clip.duration.ticks) / timeline.timebase,
        text,
      });
    }
  }
  cues.sort((left, right) => left.startSeconds - right.startSeconds || left.endSeconds - right.endSeconds);
  return cues;
}

export function countSubtitleCues(timeline: Timeline) {
  return timelineCues(timeline).length;
}

export function serializeSrt(timeline: Timeline): string {
  const cues = timelineCues(timeline);
  return cues.map((cue, index) => [
    String(index + 1),
    `${formatTimestamp(cue.startSeconds, ",")} --> ${formatTimestamp(cue.endSeconds, ",")}`,
    cue.text,
  ].join("\n")).join("\n\n") + (cues.length ? "\n" : "");
}

export function serializeVtt(timeline: Timeline): string {
  const cues = timelineCues(timeline);
  const body = cues.map(cue => [
    `${formatTimestamp(cue.startSeconds, ".")} --> ${formatTimestamp(cue.endSeconds, ".")}`,
    cue.text,
  ].join("\n")).join("\n\n");
  return `WEBVTT\n\n${body}${cues.length ? "\n" : ""}`;
}

/**
 * 把字幕写入文字轨：逐条调用 insertClip，落点被占用时自动新建文字轨（重叠字幕也不会互相覆盖）。
 * 返回新时间轴与写入条数；任一条契约校验失败会整体抛出，调用方保持原时间轴。
 */
export function importSubtitleCues(timeline: Timeline, cues: readonly SubtitleCue[]): { timeline: Timeline; created: number } {
  if (!cues.length) throw new Error("未解析到字幕条目");
  if (cues.length > maxCues) throw new Error(`一次最多导入 ${maxCues} 条字幕（实际 ${cues.length} 条）`);
  const frame = frameTicks(timeline);
  let next = timeline;
  for (const cue of cues) {
    const startTicks = roundTicksToFrame(Math.max(0, Math.round(cue.startSeconds * timeline.timebase)), frame);
    const endTicks = roundTicksToFrame(Math.max(0, Math.round(cue.endSeconds * timeline.timebase)), frame);
    next = insertClip(next, {
      trackKind: "text",
      assetRef: { assetId: `text-${crypto.randomUUID().slice(0, 8)}`, kind: "text" },
      name: cue.text,
      startTicks,
      durationTicks: Math.max(frame, endTicks - startTicks),
    }).timeline;
  }
  return { timeline: next, created: cues.length };
}