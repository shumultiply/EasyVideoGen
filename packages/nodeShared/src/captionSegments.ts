/**
 * 字幕跟随片段 + 词级时间：统一词级时码与说话人，转原生可编辑文字片段。
 * ACT: 起止单调且无负值；编辑某一段只改该段文字，其余段文字与时码完全不变。
 */
export type CaptionWord = { text: string; startSeconds: number; endSeconds: number };

export type CaptionSegmentInput = {
  text: string;
  startSeconds: number;
  endSeconds: number;
  speaker?: string;
  words?: readonly CaptionWord[];
};

export type CaptionSegment = {
  index: number;
  text: string;
  startSeconds: number;
  endSeconds: number;
  speaker: string;
  words: CaptionWord[];
};

export type CaptionIssue = { index: number; code: "negativeRange" | "nonMonotonic" | "emptyText"; message: string };

export type CaptionAlignResult = { ok: true; segments: CaptionSegment[]; monotonic: true } | { ok: false; code: "invalidSegments"; issues: CaptionIssue[] };

function normalizeWords(segment: CaptionSegmentInput, index: number, issues: CaptionIssue[]): CaptionWord[] {
  const words = segment.words?.length
    ? segment.words.map(word => ({ text: word.text, startSeconds: word.startSeconds, endSeconds: word.endSeconds }))
    // ACT: 没有词级时按字符均分到段区间，保证下游仍可逐词定位。
    : distributeWords(segment.text, segment.startSeconds, segment.endSeconds);
  for (const [wordIndex, word] of words.entries()) {
    if (word.startSeconds < 0 || word.endSeconds < word.startSeconds) {
      issues.push({ index, code: "negativeRange", message: `第 ${index + 1} 段第 ${wordIndex + 1} 个词时码为负或倒置` });
    }
  }
  return words;
}

function distributeWords(text: string, startSeconds: number, endSeconds: number): CaptionWord[] {
  const characters = [...text].filter(character => character.trim());
  if (!characters.length) return [];
  const span = Math.max(0, endSeconds - startSeconds);
  const slot = span / characters.length;
  return characters.map((character, position) => ({
    text: character,
    startSeconds: Number((startSeconds + slot * position).toFixed(6)),
    endSeconds: Number((startSeconds + slot * (position + 1)).toFixed(6)),
  }));
}

/** 对齐：起止单调、非负、说话人统一；任一非法项整批拒绝。 */
export function alignCaptionSegments(segments: readonly CaptionSegmentInput[]): CaptionAlignResult {
  const issues: CaptionIssue[] = [];
  const aligned: CaptionSegment[] = [];
  let previousEnd = 0;
  segments.forEach((segment, index) => {
    const text = segment.text.trim();
    if (!text) issues.push({ index, code: "emptyText", message: `第 ${index + 1} 段没有文字` });
    if (segment.startSeconds < 0 || segment.endSeconds < segment.startSeconds) {
      issues.push({ index, code: "negativeRange", message: `第 ${index + 1} 段时码为负或结束早于开始` });
    }
    if (segment.startSeconds + 1e-9 < previousEnd) {
      issues.push({ index, code: "nonMonotonic", message: `第 ${index + 1} 段起点早于上一段终点` });
    }
    previousEnd = segment.endSeconds;
    aligned.push({
      index,
      text,
      startSeconds: segment.startSeconds,
      endSeconds: segment.endSeconds,
      speaker: segment.speaker?.trim() || "说话人 1",
      words: normalizeWords({ ...segment, text }, index, issues),
    });
  });
  if (issues.length) return { ok: false, code: "invalidSegments", issues };
  return { ok: true, segments: aligned, monotonic: true };
}

/** 转原生可编辑文字片段：只产出候选，由调用方落库。 */
export function toCaptionTextClips(segments: readonly CaptionSegment[]) {
  return segments.map(segment => ({
    clipId: `caption-${segment.index}`,
    kind: "text" as const,
    text: segment.text,
    startSeconds: segment.startSeconds,
    endSeconds: segment.endSeconds,
    speaker: segment.speaker,
    wordTimings: segment.words.map(word => ({ ...word })),
  }));
}

/** 编辑某一段：只改该段文字与词级时码，其余段保持完全一致。 */
export function editCaptionSegment(segments: readonly CaptionSegment[], index: number, text: string): { segments: CaptionSegment[]; changed: number[] } {
  if (!segments[index]) throw Object.assign(new Error("字幕段不存在"), { code: "CAPTION_SEGMENT_MISSING" });
  const next = segments.map(segment => ({ ...segment, words: segment.words.map(word => ({ ...word })) }));
  const target = next[index]!;
  target.text = text;
  target.words = distributeWords(text, target.startSeconds, target.endSeconds);
  return { segments: next, changed: [index] };
}

/** 按时间定位：返回区间覆盖该时刻的段。 */
export function captionAtSeconds(segments: readonly CaptionSegment[], seconds: number) {
  return segments.find(segment => seconds >= segment.startSeconds && seconds < segment.endSeconds);
}
