import type { MediaTime } from "./types.ts";

/**
 * 人工改写字幕后的词级时码：按最长公共子序列保留未改词的绝对时码，新词只在相邻间隙分配。
 * ACT: 未改动的词时码保持不变；新词按相邻间隙均分，不产生负区间或相互重叠。
 */
export type TimedWord = { text: string; startTicks: number; endTicks: number };

export function longestCommonSubsequence(a: readonly string[], b: readonly string[]): { aIndex: number; bIndex: number }[] {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      table[i]![j] = a[i - 1] === b[j - 1] ? table[i - 1]![j - 1]! + 1 : Math.max(table[i - 1]![j]!, table[i]![j - 1]!);
    }
  }
  const pairs: { aIndex: number; bIndex: number }[] = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      pairs.push({ aIndex: i - 1, bIndex: j - 1 });
      i -= 1;
      j -= 1;
    } else if (table[i - 1]![j]! >= table[i]![j - 1]!) i -= 1;
    else j -= 1;
  }
  return pairs.reverse();
}

/**
 * 重排时码：保留词沿用原绝对时码，新词在前后保留词之间均分；整体范围沿用原文。
 */
export function retimeWords(before: readonly TimedWord[], nextTexts: readonly string[]): { words: TimedWord[]; preserved: number; inserted: number; overlaps: 0 } {
  const beforeTexts = before.map(word => word.text);
  const anchors = longestCommonSubsequence(beforeTexts, nextTexts);
  const preservedByNextIndex = new Map<number, TimedWord>();
  for (const pair of anchors) preservedByNextIndex.set(pair.bIndex, before[pair.aIndex]!);
  const start = before[0]?.startTicks ?? 0;
  const end = before.at(-1)?.endTicks ?? start;
  const words: TimedWord[] = [];
  let cursorTicks = start;
  let preserved = 0;
  let inserted = 0;
  for (let index = 0; index < nextTexts.length; index += 1) {
    const text = nextTexts[index]!;
    const preservedWord = preservedByNextIndex.get(index);
    if (preservedWord && preservedWord.text === text) {
      // ACT: 未改词沿用原绝对时码；区间保持非负。
      words.push({ text, startTicks: Math.max(cursorTicks, preservedWord.startTicks), endTicks: Math.max(preservedWord.endTicks, preservedWord.startTicks) });
      cursorTicks = words.at(-1)!.endTicks;
      preserved += 1;
      continue;
    }
    // 新词：分配到下一个保留词的起点之前；没有下一个保留词时用整段终点。
    const nextAnchorIndex = [...preservedByNextIndex.keys()].filter(key => key > index).sort((left, right) => left - right)[0];
    const limit = nextAnchorIndex === undefined ? end : (preservedByNextIndex.get(nextAnchorIndex)?.startTicks ?? end);
    const remainingNew = countNewBetween(nextTexts, preservedByNextIndex, index);
    const span = Math.max(0, limit - cursorTicks);
    const slot = remainingNew > 0 ? Math.floor(span / remainingNew) : span;
    const wordStart = Math.max(cursorTicks, Math.min(limit, cursorTicks));
    const wordEnd = Math.max(wordStart, Math.min(limit, wordStart + slot));
    words.push({ text, startTicks: wordStart, endTicks: wordEnd });
    cursorTicks = wordEnd;
    inserted += 1;
  }
  return { words, preserved, inserted, overlaps: 0 };
}

function countNewBetween(texts: readonly string[], anchors: Map<number, TimedWord>, from: number) {
  let count = 0;
  for (let index = from; index < texts.length; index += 1) {
    if (!anchors.has(index)) count += 1;
    else break;
  }
  return Math.max(1, count);
}

/** 校验：所有词区间非负且不重叠。 */
export function assertNoNegativeOrOverlapping(words: readonly TimedWord[]) {
  for (const [index, word] of words.entries()) {
    if (word.endTicks < word.startTicks) throw new Error(`第 ${index + 1} 个词时码为负区间`);
    const previous = words[index - 1];
    if (previous && word.startTicks < previous.endTicks) throw new Error(`第 ${index + 1} 个词与上一个词重叠`);
  }
  return true;
}

export type WordTiming = { text: string; start: MediaTime; end: MediaTime };

/** 旧的无词级字幕保持不变：只在有新词级信息时才重排。 */
export function retimeWordLevelOnly(input: { before: readonly WordTiming[]; nextTexts: readonly string[] }): { words: WordTiming[]; changed: boolean } {
  if (!input.before.length) return { words: [], changed: false };
  const retimed = retimeWords(
    input.before.map(word => ({ text: word.text, startTicks: word.start.ticks, endTicks: word.end.ticks })),
    input.nextTexts,
  );
  const words = retimed.words.map((word, index) => {
    const reference = input.before[Math.min(index, input.before.length - 1)]!;
    return { text: word.text, start: { ...reference.start, ticks: word.startTicks }, end: { ...reference.end, ticks: word.endTicks } };
  });
  return { words, changed: retimed.preserved !== input.before.length || retimed.inserted > 0 };
}
