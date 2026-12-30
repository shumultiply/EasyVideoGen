import { clipText, type Timeline } from "@easyvideogen/node-shared/timeline";
import { frameTicks, insertClips, roundTicksToFrame } from "./timelineOps";

/**
 * 字幕导入导出。
 *
 * 时间轴里的字幕就是文字轨上的文字片段：正文存放在 `clip.text`（缺省回退 `clip.name`，
 * 与导出时烧录的正文同源），位置由片段起点/时长决定。这里只做 SRT/VTT 文本与时间轴片段之间的纯换算，不读写磁盘。
 */

export interface SubtitleCue {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

export type SubtitleFormat = "srt" | "vtt";

/** 与时间轴片段上限一致，导入时留出余量，避免一次粘贴把契约撑爆。 */
export const maxSubtitleCues = 1500;

export type SubtitleSkipReason = "missing-timing" | "bad-timestamp" | "invalid-range" | "empty-text";

export interface SubtitleSkip {
  /** 1 起、按文件里有效字幕块的顺序编号（跳过 WEBVTT 头与 NOTE/STYLE/REGION 元数据块）。 */
  index: number;
  reason: SubtitleSkipReason;
}

export interface SubtitleParseResult {
  cues: SubtitleCue[];
  skipped: SubtitleSkip[];
  /** 字幕条数超过单次导入上限，由调用方先向用户确认再截取。 */
  truncated: boolean;
}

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

export function subtitleSkipReasonText(reason: SubtitleSkipReason) {
  switch (reason) {
    case "missing-timing": return "缺少时间轴";
    case "bad-timestamp": return "时间戳格式错误";
    case "invalid-range": return "结束时间不晚于开始时间";
    default: return "正文为空";
  }
}

/** 面向用户的跳过汇总，例如「时间戳格式错误 2 条、正文为空 1 条」。 */
export function describeSkippedSubtitleCues(skipped: readonly SubtitleSkip[]) {
  const counts = new Map<SubtitleSkipReason, number>();
  for (const item of skipped) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => `${subtitleSkipReasonText(reason)} ${count} 条`).join("、");
}

/**
 * 同时接受 SRT 与 WebVTT：有 `WEBVTT` 头按 VTT 处理，时间戳逗号/句点都认。
 *
 * ACT: 坏块（缺时间轴/时间戳坏/起止倒置/空正文）不再静默丢弃，按顺序收进 `skipped` 供 UI 明确提示；
 * 超过上限也不静默 break，而是返回 `truncated` 让调用方先确认，导入上限仍由 `importSubtitleCues` 兜底。
 */
export function parseSubtitleText(text: string): SubtitleParseResult {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const cues: SubtitleCue[] = [];
  const skipped: SubtitleSkip[] = [];
  let truncated = false;
  let index = 0;
  for (const block of normalized.split(/\n{2,}/)) {
    if (!block.trim()) continue;
    const lines = block.split("\n").filter(line => line.trim() !== "");
    if (!lines.length) continue;
    if (/^WEBVTT/i.test(lines[0]!)) {
      lines.shift();
      if (!lines.length) continue;
    }
    // ACT: NOTE/STYLE/REGION 是 WebVTT 元数据而不是坏字幕，跳过时不计入 skipped，保持编号与用户看到的字幕一致。
    if (/^(NOTE|STYLE|REGION)\b/.test(lines[0]!)) continue;
    index += 1;
    const timingIndex = lines.findIndex(line => line.includes("-->"));
    if (timingIndex < 0) {
      skipped.push({ index, reason: "missing-timing" });
      continue;
    }
    const [from, to] = lines[timingIndex]!.split("-->").map(part => (part ?? "").trim().split(/\s+/)[0] ?? "");
    const startSeconds = parseTimestamp(from);
    const endSeconds = parseTimestamp(to);
    if (startSeconds === undefined || endSeconds === undefined) {
      skipped.push({ index, reason: "bad-timestamp" });
      continue;
    }
    if (endSeconds <= startSeconds) {
      skipped.push({ index, reason: "invalid-range" });
      continue;
    }
    // ACT: 简单去掉内联样式标签（<i>/<b>/<c> 等）；字幕正文不保留富文本，避免烧录时再解析一遍。
    const body = lines.slice(timingIndex + 1).join("\n").replace(/<[^>]+>/g, "").trim();
    if (!body) {
      skipped.push({ index, reason: "empty-text" });
      continue;
    }
    cues.push({ startSeconds, endSeconds, text: body });
    if (cues.length > maxSubtitleCues) truncated = true;
  }
  return { cues, skipped, truncated };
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
      const text = clipText(clip).trim();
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
 * 把字幕写入文字轨：先在内存形成整批片段，一次性落点/建轨并整体校验，调用方只提交一次。
 * 落点被占用时自动新建文字轨（重叠字幕也不会互相覆盖）；任一条不合法会整体抛出，原时间轴保持不变。
 */
export function importSubtitleCues(timeline: Timeline, cues: readonly SubtitleCue[]): { timeline: Timeline; created: number } {
  if (!cues.length) throw new Error("未解析到字幕条目");
  if (cues.length > maxSubtitleCues) throw new Error(`一次最多导入 ${maxSubtitleCues} 条字幕（实际 ${cues.length} 条）`);
  const frame = frameTicks(timeline);
  const { timeline: inserted, results } = insertClips(timeline, cues.map((cue) => {
    const startTicks = roundTicksToFrame(Math.max(0, Math.round(cue.startSeconds * timeline.timebase)), frame);
    const endTicks = roundTicksToFrame(Math.max(0, Math.round(cue.endSeconds * timeline.timebase)), frame);
    return {
      trackKind: "text" as const,
      assetRef: { assetId: `text-${crypto.randomUUID().slice(0, 8)}`, kind: "text" as const },
      name: cue.text,
      text: cue.text,
      allowNewTrack: true,
      startTicks,
      durationTicks: Math.max(frame, endTicks - startTicks),
    };
  }));
  return { timeline: inserted, created: results.length };
}
