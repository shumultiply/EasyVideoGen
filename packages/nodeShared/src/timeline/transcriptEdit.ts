import { applyTimelineEditBatch, type TimelineEditCommand } from "./editCommands.ts";
import { timelineEditBatchLimit } from "./editNames.ts";
import { frameTicks, locateClip } from "./ops.ts";
import {
  clipSpeed,
  mediaTimeToSeconds,
  timelineTicksToSourceTicks,
  type Timeline,
  type TimelineClip,
} from "./types.ts";

/**
 * 文稿驱动剪辑：词级时间、脚本与转写的 LCS 重对齐、粗剪建议。
 *
 * 本模块全部是纯函数：只读传入的时间轴与转写，不读写磁盘、不产生事务。
 * 粗剪结果只用共享纯编辑命令表达，由调用方交给 previewTimelineEdits / suggestTimelineEdits
 * 预览复核后再提交，落位、裁剪、切分规则不在本模块复制一份。
 */

/** 带时码转写段；与服务端 TranscriptSegment 结构兼容（忽略 confidence 等附加字段）。 */
export interface TranscriptSegmentLike {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

/** 词级时间：来源是转写段按词切分后的均分时间。 */
export interface TranscriptWord {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

/** 对齐时单侧 token 上限：超过后 O(n*m) 的动态规划会拖垮服务端内存与耗时。 */
export const transcriptAlignMaxTokens = 20_000;

/** 对齐动态规划单元格上限（脚本 token 数 × 转写词数）。 */
export const transcriptAlignMaxCells = 4_000_000;

/** 默认粗剪合并间隙（秒）：短于它的词间空隙一并保留，避免切点过密。 */
export const defaultRoughCutMergeGapSeconds = 0.3;

export interface AlignScriptOptions {
  /** 覆盖单侧 token 上限，默认 transcriptAlignMaxTokens。 */
  maxTokens?: number;
  /** 覆盖动态规划单元格上限，默认 transcriptAlignMaxCells。 */
  maxCells?: number;
}

export interface ScriptTranscriptMatch {
  /** 脚本切分后的词下标。 */
  scriptIndex: number;
  /** 脚本词原文（未归一化）。 */
  scriptToken: string;
  /** 转写词数组下标。 */
  transcriptIndex: number;
  /** 匹配到的转写词起止时间（与传入转写词同一时间基准）。 */
  startSeconds: number;
  endSeconds: number;
}

export interface ScriptTranscriptAlignment {
  matched: ScriptTranscriptMatch[];
  /** 没有在转写中找到匹配的脚本词（原文）。 */
  unmatchedScriptTokens: string[];
  /** 没有被脚本匹配上的转写词。 */
  unmatchedTranscriptWords: TranscriptWord[];
  /** 覆盖率：匹配上的脚本词数 / 脚本词总数；脚本为空时为 0。 */
  coverage: number;
}

export interface RoughCutSegment {
  /** 时间轴绝对时间（秒）。 */
  startSeconds: number;
  endSeconds: number;
}

export interface RoughCutPlan {
  /** 建议保留的区间（时间轴绝对时间，已按片段边界裁剪与帧网格对齐）。 */
  keep: RoughCutSegment[];
  /** 建议删除的区间（保留区间的补集）。 */
  drop: RoughCutSegment[];
  /** 表达该结果的共享纯编辑命令；按顺序整批应用即可得到 keep 区间。 */
  commands: TimelineEditCommand[];
  warnings: string[];
}

export interface RoughCutOptions {
  /** 逐字稿；给出时先做 LCS 对齐，只保留匹配到脚本的词。 */
  script?: string;
  /** 合并相邻保留区间的最大空隙（秒），默认 defaultRoughCutMergeGapSeconds。 */
  mergeGapSeconds?: number;
  /** 保留区间两端向外留白（秒），默认 0。 */
  paddingSeconds?: number;
  /**
   * 传入词的时间基准：source 是源媒体时间（ASR 常用），timeline 是时间轴时间（画布字幕）。
   * 默认 source；timeline 基准不再按 trimIn/speed 换算。
   */
  wordTimeBasis?: "source" | "timeline";
  /** 透传给 alignScriptToTranscript 的上限覆盖。 */
  alignOptions?: AlignScriptOptions;
}

const spacePattern = /\s/u;
const cjkPattern = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const wordCharPattern = /[\p{L}\p{N}\p{M}]/u;
const punctuationPattern = /[\p{P}\p{S}]/u;
const wordInnerPunctuation = new Set(["'", "’", "-", "."]);

function isCjk(char: string): boolean {
  return cjkPattern.test(char);
}

function isWordChar(char: string): boolean {
  return !isCjk(char) && wordCharPattern.test(char);
}

/**
 * 把一段文本切成词：拉丁/数字按空白切，CJK 逐字切，标点附着到前一个词。
 * 词内标点（don't、e-mail、3.5）不拆开；开头没有可附着的标点并入后一个词。
 */
function tokenizeText(text: string): string[] {
  const tokens: string[] = [];
  const chars = Array.from(text);
  let buffer = "";
  const flush = () => {
    if (!buffer) return;
    tokens.push(buffer);
    buffer = "";
  };
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index]!;
    if (spacePattern.test(char)) {
      flush();
      continue;
    }
    if (isCjk(char)) {
      flush();
      tokens.push(char);
      continue;
    }
    if (isWordChar(char)) {
      buffer += char;
      continue;
    }
    if (wordInnerPunctuation.has(char) && buffer && isWordChar(chars[index + 1] ?? "")) {
      buffer += char;
      continue;
    }
    if (punctuationPattern.test(char)) {
      flush();
      const previous = tokens[tokens.length - 1];
      if (previous !== undefined) tokens[tokens.length - 1] = previous + char;
      else buffer += char;
      continue;
    }
    buffer += char;
  }
  flush();
  return tokens;
}

/** 对齐用的词形归一化：全角转半角、转小写、去掉标点/符号/空白；空串表示这个 token 不参与对齐。 */
function normalizeAlignToken(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]/gu, "");
}

/**
 * 把转写段按词切分并在段内均分时间。
 * 每段内 token 等分该段时长（CJK 逐字、拉丁按词），最后一段正好落在段尾避免累计误差。
 */
export function segmentsToWords(segments: readonly TranscriptSegmentLike[]): TranscriptWord[] {
  const words: TranscriptWord[] = [];
  for (const segment of segments) {
    if (!segment || typeof segment.text !== "string") continue;
    if (!Number.isFinite(segment.startSeconds) || !Number.isFinite(segment.endSeconds)) continue;
    if (segment.startSeconds < 0) continue;
    const duration = segment.endSeconds - segment.startSeconds;
    if (!(duration > 0)) continue;
    // 纯标点 token 归一化后为空，不是词，直接丢掉；附着在词上的标点仍保留在词形里。
    const tokens = tokenizeText(segment.text).filter(token => normalizeAlignToken(token) !== "");
    if (!tokens.length) continue;
    for (let index = 0; index < tokens.length; index++) {
      const startSeconds = segment.startSeconds + (duration * index) / tokens.length;
      const endSeconds = index === tokens.length - 1
        ? segment.endSeconds
        : segment.startSeconds + (duration * (index + 1)) / tokens.length;
      words.push({ startSeconds, endSeconds, text: tokens[index]! });
    }
  }
  return words;
}

/**
 * 规范化时间戳后再做词级切分：先按起点排序，重叠/倒序片段把起点夹到上一段结尾，
 * 保证返回的词级时间单调不重叠，下游按词映射片段窗口时不会出现负时长。
 */
export function buildWordTimings(segments: readonly TranscriptSegmentLike[]): TranscriptWord[] {
  const ordered = segments
    .filter(segment => typeof segment?.text === "string" && Number.isFinite(segment.startSeconds) && Number.isFinite(segment.endSeconds))
    .slice()
    .sort((left, right) => left.startSeconds - right.startSeconds || left.endSeconds - right.endSeconds);
  const usable: TranscriptSegmentLike[] = [];
  let previousEnd = 0;
  for (const segment of ordered) {
    if (segment.startSeconds < 0 || !(segment.endSeconds > segment.startSeconds)) continue;
    const startSeconds = Math.max(segment.startSeconds, previousEnd);
    if (!(segment.endSeconds > startSeconds)) continue;
    usable.push({ startSeconds, endSeconds: segment.endSeconds, text: segment.text });
    previousEnd = segment.endSeconds;
  }
  return segmentsToWords(usable);
}

/**
 * 脚本与转写做 LCS 重对齐。
 *
 * - 归一化：全角转半角、大小写、标点与符号都不参与比较；CJK 逐字、拉丁按词。
 * - 顺序语义：只在两个序列里保序地匹配（最大公共子序列），转写里多出的插入词、
 *   脚本里多出的删除词、同位置被替换的词都不匹配；乱序的相同词最多匹配到保序的那部分。
 * - 一个转写词最多被匹配一次；重复词按出现顺序逐个配对。
 * - 复杂度 O(n*m)，方向表 n*m 字节；n、m 分别不超过 20000，乘积不超过 4000000，超限抛中文错误。
 * - 空脚本或空转写返回明确空结果，不抛错。
 */
export function alignScriptToTranscript(
  script: string,
  words: readonly TranscriptWord[],
  options: AlignScriptOptions = {},
): ScriptTranscriptAlignment {
  const scriptTokens = tokenizeText(script).filter(token => normalizeAlignToken(token) !== "");
  const emptyScript: ScriptTranscriptAlignment = {
    matched: [],
    unmatchedScriptTokens: [],
    unmatchedTranscriptWords: [...words],
    coverage: 0,
  };
  if (!scriptTokens.length) return emptyScript;
  const emptyTranscript: ScriptTranscriptAlignment = {
    matched: [],
    unmatchedScriptTokens: [...scriptTokens],
    unmatchedTranscriptWords: [],
    coverage: 0,
  };
  if (!words.length) return emptyTranscript;
  const maxTokens = options.maxTokens ?? transcriptAlignMaxTokens;
  const maxCells = options.maxCells ?? transcriptAlignMaxCells;
  if (scriptTokens.length > maxTokens) {
    throw new Error(`脚本切分后有 ${scriptTokens.length} 个词，超过对齐上限 ${maxTokens} 个；请缩短脚本或分段对齐后重试`);
  }
  if (words.length > maxTokens) {
    throw new Error(`转写有 ${words.length} 个词，超过对齐上限 ${maxTokens} 个；请缩短转写或分段对齐后重试`);
  }
  const cellCount = (scriptTokens.length + 1) * (words.length + 1);
  if (cellCount > maxCells) {
    throw new Error(`脚本 ${scriptTokens.length} 个词与转写 ${words.length} 个词需要 ${cellCount} 个对齐单元格，超过上限 ${maxCells}；请缩短脚本或转写后重试`);
  }
  const scriptKeys = scriptTokens.map(normalizeAlignToken);
  const wordKeys = words.map(word => normalizeAlignToken(word.text));
  const width = words.length + 1;
  const directions = new Uint8Array((scriptTokens.length + 1) * width);
  let previous = new Int32Array(width);
  let current = new Int32Array(width);
  for (let i = 1; i <= scriptTokens.length; i++) {
    current.fill(0);
    const scriptKey = scriptKeys[i - 1]!;
    for (let j = 1; j <= words.length; j++) {
      if (scriptKey !== "" && scriptKey === wordKeys[j - 1]) {
        current[j] = previous[j - 1]! + 1;
        directions[i * width + j] = 1;
      } else if (previous[j]! >= current[j - 1]!) {
        // ACT: 长度相同时优先丢脚本词，保留转写侧更靠前的匹配，结果稳定可预期。
        current[j] = previous[j]!;
        directions[i * width + j] = 2;
      } else {
        current[j] = current[j - 1]!;
        directions[i * width + j] = 3;
      }
    }
    const swapped = previous;
    previous = current;
    current = swapped;
  }
  const matched: ScriptTranscriptMatch[] = [];
  const matchedScriptIndexes = new Set<number>();
  const matchedTranscriptIndexes = new Set<number>();
  let i = scriptTokens.length;
  let j = words.length;
  while (i > 0 && j > 0) {
    const direction = directions[i * width + j]!;
    if (direction === 1) {
      const word = words[j - 1]!;
      matched.push({
        scriptIndex: i - 1,
        scriptToken: scriptTokens[i - 1]!,
        transcriptIndex: j - 1,
        startSeconds: word.startSeconds,
        endSeconds: word.endSeconds,
      });
      matchedScriptIndexes.add(i - 1);
      matchedTranscriptIndexes.add(j - 1);
      i--;
      j--;
      continue;
    }
    if (direction === 2) {
      i--;
      continue;
    }
    if (direction === 3) {
      j--;
      continue;
    }
    break;
  }
  matched.reverse();
  return {
    matched,
    unmatchedScriptTokens: scriptTokens.filter((_, index) => !matchedScriptIndexes.has(index)),
    unmatchedTranscriptWords: words.filter((_, index) => !matchedTranscriptIndexes.has(index)),
    coverage: matched.length / scriptTokens.length,
  };
}

/** 源媒体秒 → 时间轴秒：按片段源窗口裁剪，再按 speed 映射；倒放片段翻转源方向。 */
function sourceSecondsToTimelineSeconds(clip: TimelineClip, sourceSeconds: number): number {
  const speed = clipSpeed(clip);
  const startSeconds = mediaTimeToSeconds(clip.start);
  const trimInSeconds = mediaTimeToSeconds(clip.trimIn);
  const trimOutSeconds = mediaTimeToSeconds(clip.trimOut);
  const clamped = Math.min(Math.max(sourceSeconds, trimInSeconds), trimOutSeconds);
  return clip.reverse
    ? startSeconds + (trimOutSeconds - clamped) / speed
    : startSeconds + (clamped - trimInSeconds) / speed;
}

/** 一个词在时间轴上的区间；与片段窗口没有交集时返回 undefined。 */
function wordTimelineRange(
  clip: TimelineClip,
  word: TranscriptWord,
  basis: "source" | "timeline",
): RoughCutSegment | undefined {
  if (!Number.isFinite(word.startSeconds) || !Number.isFinite(word.endSeconds)) return undefined;
  const startSeconds = mediaTimeToSeconds(clip.start);
  const endSeconds = startSeconds + mediaTimeToSeconds(clip.duration);
  if (basis === "timeline") {
    const from = Math.max(word.startSeconds, startSeconds);
    const to = Math.min(word.endSeconds, endSeconds);
    return to > from ? { startSeconds: from, endSeconds: to } : undefined;
  }
  const trimInSeconds = mediaTimeToSeconds(clip.trimIn);
  const trimOutSeconds = mediaTimeToSeconds(clip.trimOut);
  const from = Math.max(word.startSeconds, trimInSeconds);
  const to = Math.min(word.endSeconds, trimOutSeconds);
  if (!(to > from)) return undefined;
  const mappedFrom = sourceSecondsToTimelineSeconds(clip, from);
  const mappedTo = sourceSecondsToTimelineSeconds(clip, to);
  return mappedFrom <= mappedTo
    ? { startSeconds: mappedFrom, endSeconds: mappedTo }
    : { startSeconds: mappedTo, endSeconds: mappedFrom };
}

interface TickRange {
  startTicks: number;
  endTicks: number;
}

/**
 * 切分后保留段的最小宽度：比一帧略宽。
 * 源窗口与时间轴时长按 speed 各自取整，一帧宽正好时两侧会差一两个 tick 而让 splitClipAt
 * 判定“左右两侧至少保留一帧”失败，因此多留一点余量。
 */
function minimumKeepTicks(frame: number, speed: number): number {
  return frame + Math.ceil(1.5 / speed) + 1;
}

/**
 * 把按秒得到的保留区间落到 tick 并对齐帧边界：splitClipAt 会把切点吸附到帧，
 * 这里先把切点对齐到帧网格，避免提交时切点偏移导致左侧剩余不足一帧而整批失败。
 */
function stabilizeKeepRanges(
  ranges: readonly RoughCutSegment[],
  clip: TimelineClip,
  frame: number,
  speed: number,
  timebase: number,
  warnings: string[],
): TickRange[] {
  const clipStartTicks = clip.start.ticks;
  const clipEndTicks = clipStartTicks + clip.duration.ticks;
  const minKeep = minimumKeepTicks(frame, speed);
  const toTicks = (seconds: number) => Math.min(clipEndTicks, Math.max(clipStartTicks, Math.round(seconds * timebase)));
  const snapped: TickRange[] = [];
  for (const range of ranges) {
    let startTicks = toTicks(range.startSeconds);
    let endTicks = toTicks(range.endSeconds);
    if (endTicks - startTicks < minKeep) {
      endTicks = Math.min(clipEndTicks, startTicks + minKeep);
      startTicks = Math.max(clipStartTicks, endTicks - minKeep);
    }
    if (endTicks - startTicks < minKeep) {
      warnings.push("有一小段保留区间不足一帧且已贴近片段末尾，已从建议中舍去");
      continue;
    }
    if (startTicks > clipStartTicks) {
      const cut = Math.round(startTicks / frame) * frame;
      // 切点距片段起点不足一帧时无法切分，把这一小段并回保留范围（不删）。
      startTicks = cut - clipStartTicks >= frame ? cut : clipStartTicks;
      if (startTicks > clipStartTicks) {
        if (endTicks - startTicks < minKeep) endTicks = Math.min(clipEndTicks, startTicks + minKeep);
        if (endTicks - startTicks < minKeep) {
          warnings.push("有一小段保留区间不足一帧且已贴近片段末尾，已从建议中舍去");
          continue;
        }
      }
    }
    snapped.push({ startTicks, endTicks });
  }
  // 帧对齐后可能和相邻保留区间贴到一起，合并重叠段，保证命令序列里切点严格递增。
  const stable: TickRange[] = [];
  for (const range of snapped) {
    const last = stable[stable.length - 1];
    if (last && range.startTicks <= last.endTicks) last.endTicks = Math.max(last.endTicks, range.endTicks);
    else stable.push(range);
  }
  return stable;
}

/**
 * 生成粗剪建议：保留匹配到脚本的词区间，其余内容用共享纯编辑命令删掉。
 *
 * - 源时间通过 clip.start / trimIn / speed 映射到时间轴；倒放片段翻转映射。
 * - 先按词得到时间轴区间，再按 mergeGapSeconds 合并相邻/短间隙区间，paddingSeconds 决定两端留白。
 * - 命令按保留区间从右到左生成：先 updateClipTrim 把当前片段裁到区间终点，再 splitClipAt
 *   从区间起点切出保留段；全部切完最后 removeClip 删除起点左侧未匹配内容。
 *   切分只引用原片段 id，右侧新片段不需要后续引用，因此不会出现下标漂移。
 * - 命令在内存里预演一遍（超过单批上限时分片预演），确保返回的命令能整批应用；全程不写盘。
 * - 文字片段、缺少 assetRef.path 的片段、锁定轨片段直接抛出中文错误，不给不可用的草案。
 */
export function buildRoughCutPlan(
  timeline: Timeline,
  clipId: string,
  words: readonly TranscriptWord[],
  options: RoughCutOptions = {},
): RoughCutPlan {
  const located = locateClip(timeline, clipId);
  if (!located) throw new Error(`时间轴中找不到片段：${clipId}；请先用 getTimeline 确认片段 id`);
  const { track, clip } = located;
  if (track.kind === "text" || clip.assetRef.kind === "text") {
    throw new Error("文字/字幕片段没有可裁剪的媒体源，不能生成粗剪建议；请改用音视频片段");
  }
  if (!clip.assetRef.path) {
    throw new Error("片段缺少素材路径（assetRef.path），无法确定源媒体时间，不能生成粗剪建议；请先 relinkClipAsset 或补充素材路径");
  }
  if (track.locked) {
    throw new Error(`片段所在轨道「${track.name ?? track.id}」已锁定，无法生成可提交的粗剪命令；请让用户在时间轴面板解锁后重试`);
  }
  const script = options.script;
  if (script !== undefined && !script.trim()) {
    throw new Error("脚本为空，无法确定要保留的内容；请提供逐字稿，或省略 script 以保留全部词");
  }
  const mergeGapSeconds = options.mergeGapSeconds ?? defaultRoughCutMergeGapSeconds;
  if (!Number.isFinite(mergeGapSeconds) || mergeGapSeconds < 0) throw new Error("合并间隙必须是大于等于 0 的秒数");
  const paddingSeconds = options.paddingSeconds ?? 0;
  if (!Number.isFinite(paddingSeconds) || paddingSeconds < 0) throw new Error("保留区间留白必须是大于等于 0 的秒数");
  const basis = options.wordTimeBasis ?? "source";
  const speed = clipSpeed(clip);
  const warnings: string[] = [];
  if (speed !== 1) warnings.push(`片段为 ${speed} 倍速播放，词时间已按 speed 映射到时间轴；变速片段的切点会有取整误差`);
  if (clip.reverse) warnings.push("片段为倒放，保留区间已按倒放方向翻转映射");
  if (clip.freeze) warnings.push("片段为定格画面，声音仍按源窗口播放；请核对切开后的画面内容");
  let keptWords: readonly TranscriptWord[] = words;
  if (script !== undefined) {
    const alignment = alignScriptToTranscript(script, words, options.alignOptions);
    const matchedIndexes = new Set(alignment.matched.map(item => item.transcriptIndex));
    keptWords = words.filter((_, index) => matchedIndexes.has(index));
    if (!alignment.matched.length) warnings.push("脚本与转写没有任何匹配词，整段片段都会被删除；请先核对脚本或转写");
    else if (alignment.unmatchedScriptTokens.length) {
      warnings.push(`脚本有 ${alignment.unmatchedScriptTokens.length} 个词没有在转写中匹配，对应内容不会保留`);
    }
  }
  const clipStartSeconds = mediaTimeToSeconds(clip.start);
  const clipEndSeconds = clipStartSeconds + mediaTimeToSeconds(clip.duration);
  const ranges: RoughCutSegment[] = [];
  for (const word of keptWords) {
    const range = wordTimelineRange(clip, word, basis);
    if (!range) continue;
    ranges.push({
      startSeconds: Math.max(clipStartSeconds, range.startSeconds - paddingSeconds),
      endSeconds: Math.min(clipEndSeconds, range.endSeconds + paddingSeconds),
    });
  }
  ranges.sort((left, right) => left.startSeconds - right.startSeconds || left.endSeconds - right.endSeconds);
  const merged: RoughCutSegment[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.startSeconds - last.endSeconds <= mergeGapSeconds) {
      last.endSeconds = Math.max(last.endSeconds, range.endSeconds);
      continue;
    }
    merged.push({ ...range });
  }
  const timebase = timeline.timebase;
  const frame = frameTicks(timeline);
  const clipStartTicks = clip.start.ticks;
  const clipEndTicks = clipStartTicks + clip.duration.ticks;
  const stable = stabilizeKeepRanges(merged, clip, frame, speed, timebase, warnings);
  const commands: TimelineEditCommand[] = [];
  // ACT: 裁掉时间轴尾部：正放减 trimOut，倒放减的是源窗口头部之后的尾部另一端，因此倒放改裁 trimIn。
  const trimArgs = (endTicks: number) => {
    const removedTimelineTicks = clipEndTicks - endTicks;
    const removedSourceTicks = timelineTicksToSourceTicks(removedTimelineTicks, speed);
    return clip.reverse
      ? {
        clipId: clip.id,
        startTicks: clipStartTicks,
        trimInTicks: clip.trimIn.ticks + removedSourceTicks,
        trimOutTicks: clip.trimOut.ticks,
      }
      : {
        clipId: clip.id,
        startTicks: clipStartTicks,
        trimInTicks: clip.trimIn.ticks,
        trimOutTicks: clip.trimOut.ticks - removedSourceTicks,
      };
  };
  if (!stable.length) {
    commands.push({ name: "removeClip", args: { clipId: clip.id } });
  } else {
    for (let index = stable.length - 1; index >= 0; index--) {
      const range = stable[index]!;
      if (range.endTicks < clipEndTicks) commands.push({ name: "updateClipTrim", args: trimArgs(range.endTicks) });
      if (range.startTicks > clipStartTicks) commands.push({ name: "splitClipAt", args: { clipId: clip.id, atTicks: range.startTicks } });
    }
    const first = stable[0]!;
    if (first.startTicks > clipStartTicks) commands.push({ name: "removeClip", args: { clipId: clip.id } });
  }
  const keep: RoughCutSegment[] = stable.map(range => ({
    startSeconds: range.startTicks / timebase,
    endSeconds: range.endTicks / timebase,
  }));
  const drop: RoughCutSegment[] = [];
  let cursor = clipStartTicks;
  for (const range of stable) {
    if (range.startTicks > cursor) drop.push({ startSeconds: cursor / timebase, endSeconds: range.startTicks / timebase });
    cursor = Math.max(cursor, range.endTicks);
  }
  if (cursor < clipEndTicks) drop.push({ startSeconds: cursor / timebase, endSeconds: clipEndTicks / timebase });
  if (commands.length > timelineEditBatchLimit) {
    warnings.push(`共生成 ${commands.length} 条命令，超过单批上限 ${timelineEditBatchLimit} 条；请增大合并间隙减少切点，或分批预览后提交`);
  }
  if (!commands.length) warnings.push("整段片段都在保留范围内，没有需要执行的命令");
  // ACT: 命令必须真的能整批应用；在内存里分片预演一遍，失败时不给不可用的草案（全程不写盘）。
  verifyRoughCutCommands(timeline, commands, timebase);
  return { keep, drop, commands, warnings };
}

/** 分片预演粗剪命令：超过单批上限时按上限切片依次应用，任何一步失败都以中文错误抛出。 */
function verifyRoughCutCommands(timeline: Timeline, commands: readonly TimelineEditCommand[], timebase: number): void {
  let draft = timeline;
  for (let index = 0; index < commands.length; index += timelineEditBatchLimit) {
    try {
      draft = applyTimelineEditBatch(draft, commands.slice(index, index + timelineEditBatchLimit), timebase).timeline;
    } catch (error) {
      throw new Error(`生成的粗剪命令无法应用到当前时间轴：${error instanceof Error ? error.message : String(error)}；请检查片段边界后重试`);
    }
  }
}
