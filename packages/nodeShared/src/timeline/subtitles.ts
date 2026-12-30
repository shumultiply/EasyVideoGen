// ACT: 字幕拆合、质量检查与长正文换行的纯函数；不读写磁盘，也不依赖 UI。
import {
  addMediaTime,
  clipText,
  compareMediaTime,
  createMediaTime,
  mediaTimeToSeconds,
  resolveClipSubtitleStyle,
} from "./types.ts";
import type { MediaTime, Timeline, TimelineClip } from "./types.ts";
import { cloneTimeline, finalizeTimelineDraft, locateClip, splitClipAt } from "./ops.ts";

export interface SplitTextClipResult {
  timeline: Timeline;
  leftId: string;
  rightId: string;
}

/**
 * 拆分文字片段：复用 splitClipAt 的帧吸附与「左右各至少一帧」规则，正文按切点比例切开。
 * ACT: 样式分时间轴级与片段级（clip.textStyle），拆分把两份样式原样留在左右片段上；非文字片段直接拒绝。
 */
export function splitTextClip(timeline: Timeline, clipId: string, atTicks: number): SplitTextClipResult {
  const found = locateClip(timeline, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  if (found.clip.assetRef.kind !== "text") throw new Error("只能拆分文字片段");
  return splitClipAt(timeline, clipId, atTicks);
}

export interface MergeTextClipsResult {
  timeline: Timeline;
  /** 合并后保留左段片段的 id；右段被移除。 */
  clipId: string;
  /** 面向用户的非阻断提示，例如右段被丢弃的片段级设置。 */
  warnings: string[];
}

/**
 * 合并同一文字轨上首尾严格相邻的两段字幕。
 * 合并后取左段起点、两段总跨度；正文按「左段\n右段」连接，空白正文跳过。
 * ACT: 只接受 left.end === right.start（严格相邻），中间有间隙或时间重叠都明确报错；
 * 右段的片段级 textStyle / transform / animations / transition 会被丢弃，因此通过 warnings 告知。
 */
export function mergeTextClips(timeline: Timeline, leftClipId: string, rightClipId: string): MergeTextClipsResult {
  if (leftClipId === rightClipId) throw new Error("请选择两段不同的字幕再合并");
  const draft = cloneTimeline(timeline);
  const leftFound = locateClip(draft, leftClipId);
  if (!leftFound) throw new Error("左侧字幕不存在，可能已被删除");
  const rightFound = locateClip(draft, rightClipId);
  if (!rightFound) throw new Error("右侧字幕不存在，可能已被删除");
  for (const found of [leftFound, rightFound]) {
    if (found.clip.assetRef.kind !== "text") throw new Error("只能合并文字片段");
  }
  if (leftFound.track.id !== rightFound.track.id) throw new Error("只能合并同一条文字轨上的字幕");
  const track = leftFound.track;
  if (track.kind !== "text") throw new Error("只能在文字轨上合并字幕");
  if (track.locked) throw new Error(`轨道「${track.name || track.id}」已锁定`);

  const left = leftFound.clip;
  const right = rightFound.clip;
  if (compareMediaTime(right.start, left.start) < 0) throw new Error("左段必须位于右段之前");
  const leftEnd = addMediaTime(left.start, left.duration);
  const adjacency = compareMediaTime(right.start, leftEnd);
  if (adjacency < 0) throw new Error("两段字幕时间重叠，无法合并");
  if (adjacency > 0) throw new Error("两段字幕首尾没有对齐，请先消除中间空隙再合并");

  const rightEnd = addMediaTime(right.start, right.duration);
  const mergedDuration = rightEnd.ticks - left.start.ticks;
  if (left.assetRef.sourceDuration && mergedDuration > left.assetRef.sourceDuration.ticks) {
    throw new Error("合并后时长超出字幕素材记录的源时长，请先检查该字幕片段");
  }
  const leftText = clipText(left).trim();
  const rightText = clipText(right).trim();
  const mergedText = [leftText, rightText].filter(Boolean).join("\n");
  if (mergedText.length > 2000) throw new Error("合并后字幕正文超过 2000 字，请先删减再合并");

  const warnings = collectDroppedClipSettingWarnings(left, right);
  left.duration = createMediaTime(mergedDuration, draft.timebase);
  left.trimOut = createMediaTime(left.trimIn.ticks + mergedDuration, draft.timebase);
  if (mergedText) left.text = mergedText;
  else delete left.text;
  track.clips = track.clips.filter(clip => clip.id !== right.id);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), clipId: left.id, warnings };
}

/** 右段独有的片段级设置会随合并丢失；只提示确实影响渲染的字段。 */
function collectDroppedClipSettingWarnings(left: TimelineClip, right: TimelineClip): string[] {
  const warnings: string[] = [];
  const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  if (right.transform && differs(right.transform, left.transform)) {
    warnings.push("右段的画面变换未保留，合并后按左段设置渲染");
  }
  if (right.animations?.length && differs(right.animations, left.animations)) {
    warnings.push("右段的关键帧动画未保留，合并后按左段设置渲染");
  }
  if (right.transition && differs(right.transition, left.transition)) {
    warnings.push("右段的转场未保留，合并后按左段设置渲染");
  }
  if (right.textStyle && differs(right.textStyle, left.textStyle)) {
    warnings.push("右段的逐条字幕样式未保留，合并后按左段样式渲染");
  }
  return warnings;
}

export type SubtitleIssueCode =
  | "emptyText"
  | "zeroDuration"
  | "outOfBounds"
  | "overlap"
  | "tooShort"
  | "lineTooLong"
  | "tooManyLines"
  | "readingSpeedTooHigh";

export type SubtitleIssueSeverity = "warning" | "error";

/** 单条字幕质量问题；code 是稳定标识，message 直接面向用户展示。 */
export interface SubtitleCheckIssue {
  clipId: string;
  code: SubtitleIssueCode;
  message: string;
  severity: SubtitleIssueSeverity;
}

export interface SubtitleCheckOptions {
  /** 片段最短时长（毫秒），低于该值提示过短。缺省 200。 */
  minDurationMs?: number;
  /** 单行最多字符数（按 Unicode 字符计），超过提示过长。缺省 24。 */
  maxCharsPerLine?: number;
  /** 最多显示行数，含双语副行。缺省 2。 */
  maxLines?: number;
  /** 阅读速度上限（字/秒），按非空白字符数计算。缺省 9。 */
  maxCharsPerSecond?: number;
}

export const defaultSubtitleCheckOptions: Required<SubtitleCheckOptions> = {
  minDurationMs: 200,
  maxCharsPerLine: 24,
  maxLines: 2,
  maxCharsPerSecond: 9,
};

function resolveCheckOptions(options: SubtitleCheckOptions): Required<SubtitleCheckOptions> {
  const resolved = { ...defaultSubtitleCheckOptions, ...options };
  for (const [key, value] of Object.entries(resolved)) {
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(`字幕检查阈值 ${key} 必须是大于 0 的数值`);
  }
  return resolved;
}

function pushIssue(
  issues: SubtitleCheckIssue[],
  clipId: string,
  code: SubtitleIssueCode,
  severity: SubtitleIssueSeverity,
  message: string,
): void {
  issues.push({ clipId, code, message, severity });
}

/**
 * 只读字幕质量检查：只检查未隐藏文字轨上 enabled !== false 的片段，不改动时间轴。
 * 检查项：空正文、零时长、越界、同轨重叠、时长过短、单行过长、行数过多、阅读速度过高。
 */
export function checkSubtitles(timeline: Timeline, options: SubtitleCheckOptions = {}): SubtitleCheckIssue[] {
  const settings = resolveCheckOptions(options);
  const issues: SubtitleCheckIssue[] = [];
  const timelineEndTicks = timeline.duration?.ticks;

  for (const track of timeline.tracks) {
    if (track.kind !== "text" || track.hidden) continue;
    const clips = [...track.clips].sort((left, right) => compareMediaTime(left.start, right.start));
    let previousEnd: MediaTime | undefined;
    for (const clip of clips) {
      if (clip.enabled === false) continue;
      const end = addMediaTime(clip.start, clip.duration);
      if (previousEnd && compareMediaTime(clip.start, previousEnd) < 0) {
        pushIssue(issues, clip.id, "overlap", "error", "与同轨上一条字幕时间重叠，请调整起止时间");
      }
      if (!previousEnd || compareMediaTime(end, previousEnd) > 0) previousEnd = end;

      if (clip.start.ticks < 0) {
        pushIssue(issues, clip.id, "outOfBounds", "error", "字幕起点为负，已超出时间轴范围");
      }
      if (timelineEndTicks !== undefined && end.ticks > timelineEndTicks) {
        pushIssue(issues, clip.id, "outOfBounds", "error", "字幕结束时间超出时间轴总时长，请缩短时长或后移总时长");
      }

      const durationSeconds = mediaTimeToSeconds(clip.duration);
      if (clip.duration.ticks <= 0) {
        pushIssue(issues, clip.id, "zeroDuration", "error", "字幕时长为零，无法播放");
      } else if (durationSeconds * 1000 < settings.minDurationMs) {
        pushIssue(issues, clip.id, "tooShort", "warning", `字幕只显示 ${Math.round(durationSeconds * 1000)} 毫秒，低于 ${settings.minDurationMs} 毫秒，观众可能来不及看清`);
      }

      const text = clipText(clip).trim();
      if (!text) {
        pushIssue(issues, clip.id, "emptyText", "error", "字幕正文为空，请补上文字或删除该片段");
        continue;
      }
      // ACT: 副行按本条生效样式取：片段级 textStyle 优先，未写时回落时间轴默认。
      const secondaryLine = resolveClipSubtitleStyle(timeline.subtitleStyle, clip.textStyle).secondaryLine?.trim() ?? "";
      const secondaryStats = secondaryLine ? subtitleLineStats(secondaryLine) : undefined;
      const bodyStats = subtitleLineStats(text);
      const lineCount = bodyStats.lineCount + (secondaryStats?.lineCount ?? 0);
      const maxCharsPerLine = Math.max(bodyStats.maxLineChars, secondaryStats?.maxLineChars ?? 0);
      if (maxCharsPerLine > settings.maxCharsPerLine) {
        pushIssue(issues, clip.id, "lineTooLong", "warning", `有一行 ${maxCharsPerLine} 字，超过单行 ${settings.maxCharsPerLine} 字上限`);
      }
      if (lineCount > settings.maxLines) {
        pushIssue(issues, clip.id, "tooManyLines", "warning", `共 ${lineCount} 行，超过 ${settings.maxLines} 行上限（含双语副行）`);
      }
      if (clip.duration.ticks > 0) {
        const charCount = bodyStats.charCount + (secondaryStats?.charCount ?? 0);
        const charsPerSecond = charCount / durationSeconds;
        if (charsPerSecond > settings.maxCharsPerSecond) {
          const rounded = Math.round(charsPerSecond * 10) / 10;
          pushIssue(issues, clip.id, "readingSpeedTooHigh", "warning", `每秒约 ${rounded} 字，超过 ${settings.maxCharsPerSecond} 字/秒上限`);
        }
      }
    }
  }
  return issues;
}

export interface SubtitleLineStats {
  /** 显式换行切出的各行；空正文返回空数组，末尾空行不计入行数。 */
  lines: string[];
  lineCount: number;
  maxLineChars: number;
  /** 非空白字符数，用于阅读速度估算。 */
  charCount: number;
}

/** 统计正文的行数、最长行与有效字数；不可见字符（空白）不计入字数。 */
export function subtitleLineStats(text: string): SubtitleLineStats {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return { lines: [], lineCount: 0, maxLineChars: 0, charCount: 0 };
  const lines = normalized.split("\n").map(line => line.trim());
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return {
    lines,
    lineCount: lines.length,
    maxLineChars: lines.reduce((max, line) => Math.max(max, characterCount(line)), 0),
    charCount: characterCount(normalized.replace(/\s+/g, "")),
  };
}

function characterCount(text: string): number {
  return Array.from(text).length;
}

// 英文/数字按词切分（保留词内撇号与连字符），其余字符逐个成词，保证中文可在任意两字之间断行。
const subtitleTokenPattern = /[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*|\s+|./gu;

/**
 * 按每行最多 maxCharsPerLine 个字符换行：不拆英文单词，保留正文里的显式换行。
 * 单个英文单词超过上限时独占一行且不截断，交给质量检查提示。
 */
export function wrapSubtitleLines(text: string, maxCharsPerLine: number): string {
  if (!Number.isInteger(maxCharsPerLine) || maxCharsPerLine <= 0) throw new RangeError("每行字符数必须是正整数");
  const normalized = text.replace(/\r\n?/g, "\n");
  return normalized.split("\n").map(line => wrapSingleLine(line, maxCharsPerLine)).join("\n");
}

function wrapSingleLine(line: string, maxCharsPerLine: number): string {
  const tokens = line.match(subtitleTokenPattern) ?? [];
  const lines: string[] = [];
  let current = "";
  let currentLength = 0;
  let pendingSpace = false;
  for (const token of tokens) {
    if (/^\s+$/.test(token)) {
      pendingSpace = currentLength > 0;
      continue;
    }
    const tokenLength = characterCount(token);
    const separator = pendingSpace && currentLength > 0 ? " " : "";
    if (currentLength > 0 && currentLength + separator.length + tokenLength > maxCharsPerLine) {
      lines.push(current);
      current = token;
      currentLength = tokenLength;
    } else {
      current += separator + token;
      currentLength += separator.length + tokenLength;
    }
    pendingSpace = false;
  }
  lines.push(current);
  return lines.join("\n");
}
