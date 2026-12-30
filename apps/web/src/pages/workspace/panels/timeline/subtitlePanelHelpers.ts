// ACT: 字幕面板的纯逻辑；只读时间轴并给出展示数据/可用性，所有修改仍由组件通过 emits 请求外部执行。
import {
  clipText,
  compareMediaTime,
  defaultSubtitleCheckOptions,
  frameTicks,
  resolveClipSubtitleStyle,
  subtitleLineStats,
  type SubtitleCheckIssue,
  type SubtitleCheckOptions,
  type Timeline,
  type TimelineClip,
  type TimelineTrack,
} from "@easyvideogen/node-shared/timeline";

/** 字幕正文上限，与合并字幕的校验保持一致。 */
export const subtitleTextMaxChars = 2000;

/** 换行预览的单行字数，与质量检查阈值同源。 */
export const subtitlePreviewCharsPerLine = defaultSubtitleCheckOptions.maxCharsPerLine;

export interface SubtitleClipLocation {
  track: TimelineTrack;
  clip: TimelineClip;
}

/** 按 id 找文字片段；找不到或选中的不是文字片段都返回 undefined。 */
export function locateSubtitleClip(timeline: Timeline, clipId: string | undefined): SubtitleClipLocation | undefined {
  if (!clipId) return undefined;
  for (const track of timeline.tracks) {
    const clip = track.clips.find(item => item.id === clipId);
    if (clip) return clip.assetRef.kind === "text" ? { track, clip } : undefined;
  }
  return undefined;
}

/** QC 列表里标识一条字幕：取正文首行，空正文与超长内容都给出可读简称。 */
export function subtitleClipSummary(clip: TimelineClip, maxLength = 16): string {
  const firstLine = clipText(clip).split("\n").map(line => line.trim()).find(Boolean) ?? "";
  if (!firstLine) return "空字幕";
  const chars = Array.from(firstLine);
  return chars.length > maxLength ? `${chars.slice(0, maxLength).join("")}…` : firstLine;
}

export interface SubtitleMetricsInput {
  text: string;
  durationTicks: number;
  /** 选中片段的逐条字幕样式；缺省用时间轴默认样式统计副行。 */
  textStyle?: TimelineClip["textStyle"];
}

export interface SubtitleEditMetrics {
  lineCount: number;
  maxLineChars: number;
  charCount: number;
  /** 片段时长为零时无法估算。 */
  charsPerSecond?: number;
  lineTooLong: boolean;
  tooManyLines: boolean;
  readingSpeedTooHigh: boolean;
  /** 统计是否包含本条生效的双语副行，与 checkSubtitles 的口径一致。 */
  includesSecondaryLine: boolean;
}

/** 按 checkSubtitles 的同一口径实时统计当前正文，用于面板内的琥珀色提示。 */
export function subtitleEditMetrics(timeline: Timeline, input: SubtitleMetricsInput, options: SubtitleCheckOptions = {}): SubtitleEditMetrics {
  const settings = { ...defaultSubtitleCheckOptions, ...options };
  const bodyStats = subtitleLineStats(input.text.trim());
  const secondaryLine = resolveClipSubtitleStyle(timeline.subtitleStyle, input.textStyle).secondaryLine?.trim() ?? "";
  const secondaryStats = secondaryLine ? subtitleLineStats(secondaryLine) : undefined;
  const lineCount = bodyStats.lineCount + (secondaryStats?.lineCount ?? 0);
  const maxLineChars = Math.max(bodyStats.maxLineChars, secondaryStats?.maxLineChars ?? 0);
  const charCount = bodyStats.charCount + (secondaryStats?.charCount ?? 0);
  const durationSeconds = input.durationTicks / timeline.timebase;
  const charsPerSecond = durationSeconds > 0 ? charCount / durationSeconds : undefined;
  return {
    lineCount,
    maxLineChars,
    charCount,
    ...(charsPerSecond !== undefined ? { charsPerSecond } : {}),
    lineTooLong: maxLineChars > settings.maxCharsPerLine,
    tooManyLines: lineCount > settings.maxLines,
    readingSpeedTooHigh: charsPerSecond !== undefined && charsPerSecond > settings.maxCharsPerSecond,
    includesSecondaryLine: Boolean(secondaryStats),
  };
}

/** 播放头需落在片段内部且距首尾至少一帧，与 splitClipAt 的帧吸附规则一致。 */
export function canSplitSubtitleClip(timeline: Timeline, location: SubtitleClipLocation | undefined, playheadTicks: number): boolean {
  if (!location || location.track.kind !== "text" || location.track.locked) return false;
  const frame = frameTicks(timeline);
  return playheadTicks - location.clip.start.ticks >= frame
    && location.clip.start.ticks + location.clip.duration.ticks - playheadTicks >= frame;
}

export type SubtitleMergeSide = "left" | "right";

export interface SubtitleMergeCandidate {
  side: SubtitleMergeSide;
  leftClipId: string;
  rightClipId: string;
  /** 合并后正文长度（UTF-16，含连接换行），与 mergeTextClips 的上限口径一致。 */
  mergedChars: number;
  withinLimit: boolean;
}

/** 只把首尾严格相接的同轨文字片段当作可合并的相邻段。 */
export function subtitleMergeCandidate(timeline: Timeline, clipId: string | undefined, side: SubtitleMergeSide): SubtitleMergeCandidate | undefined {
  const location = locateSubtitleClip(timeline, clipId);
  if (!location || location.track.kind !== "text" || location.track.locked) return undefined;
  const clips = [...location.track.clips].sort((left, right) => compareMediaTime(left.start, right.start));
  const index = clips.findIndex(clip => clip.id === location.clip.id);
  if (index < 0) return undefined;
  const other = side === "left" ? clips[index - 1] : clips[index + 1];
  if (!other || other.assetRef.kind !== "text") return undefined;
  const left = side === "left" ? other : location.clip;
  const right = side === "left" ? location.clip : other;
  if (left.start.ticks + left.duration.ticks !== right.start.ticks) return undefined;
  const leftText = clipText(left).trim();
  const rightText = clipText(right).trim();
  const mergedChars = leftText.length + rightText.length + (leftText && rightText ? 1 : 0);
  return { side, leftClipId: left.id, rightClipId: right.id, mergedChars, withinLimit: mergedChars <= subtitleTextMaxChars };
}

export interface SubtitleIssueGroup {
  clipId: string;
  issues: SubtitleCheckIssue[];
}

/** 按片段归组质量检查结果，保持 checkSubtitles 给出的顺序。 */
export function groupSubtitleIssues(issues: readonly SubtitleCheckIssue[]): SubtitleIssueGroup[] {
  const groups = new Map<string, SubtitleCheckIssue[]>();
  for (const issue of issues) {
    const existing = groups.get(issue.clipId);
    if (existing) existing.push(issue);
    else groups.set(issue.clipId, [issue]);
  }
  return [...groups].map(([clipId, grouped]) => ({ clipId, issues: grouped }));
}