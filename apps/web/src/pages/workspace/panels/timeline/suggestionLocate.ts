import type { TimelineDiff, TimelineDiffChange } from "@easyvideogen/node-shared/timeline";

/**
 * 建议逐项定位：把一条建议里的目标片段/时间位置映射成可高亮的定位项。
 * ACT: 定位只改视口与临时高亮，不推进草稿版本、不改播放头；Esc 恢复原选区。
 */
export type SuggestionLocateKind = "add" | "remove" | "conflict";

export type SuggestionLocateItem = {
  index: number;
  kind: SuggestionLocateKind;
  targetId: string;
  trackId?: string;
  ticks: number;
  /** 列表内的符号：新增用加号、删除用灰色斜线、冲突用琥珀三角。 */
  glyph: "plus" | "slash" | "triangle";
  tone: "neutral" | "muted" | "warning";
  label: string;
};

const glyphs: Record<SuggestionLocateKind, SuggestionLocateItem["glyph"]> = { add: "plus", remove: "slash", conflict: "triangle" };
const tones: Record<SuggestionLocateKind, SuggestionLocateItem["tone"]> = { add: "neutral", remove: "muted", conflict: "warning" };

function kindOf(change: TimelineDiffChange): SuggestionLocateKind {
  if (change.kind === "added") return "add";
  if (change.kind === "removed") return "remove";
  return "conflict";
}

function ticksOf(change: TimelineDiffChange) {
  const start = change.after && typeof change.after === "object" ? (change.after as { startTicks?: unknown }).startTicks : undefined;
  const before = change.before && typeof change.before === "object" ? (change.before as { startTicks?: unknown }).startTicks : undefined;
  const value = typeof start === "number" ? start : typeof before === "number" ? before : 0;
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function locateSuggestionChanges(diff: TimelineDiff | undefined): SuggestionLocateItem[] {
  if (!diff) return [];
  return diff.changes.map((change, index) => {
    const kind = kindOf(change);
    return {
      index,
      kind,
      targetId: change.id,
      ...(change.parentId ? { trackId: change.parentId } : {}),
      ticks: ticksOf(change),
      glyph: glyphs[kind],
      tone: tones[kind],
      label: change.field ? `${change.target}.${change.field}` : change.target,
    };
  });
}

export type SuggestionSelectionSnapshot = { clipIds: string[]; playheadTicks: number };

/**
 * 定位会话：进入时记住原选区，定位只更新高亮；Esc 恢复原选区且不改草稿版本。
 */
export class SuggestionLocateSession {
  private readonly original: SuggestionSelectionSnapshot;
  private current: SuggestionSelectionSnapshot;
  private highlighted: { targetId: string; ticks: number } | undefined;
  private readonly draftRevision: number;

  constructor(input: { selection: SuggestionSelectionSnapshot; draftRevision: number }) {
    this.original = { clipIds: [...input.selection.clipIds], playheadTicks: input.selection.playheadTicks };
    this.current = { clipIds: [...input.selection.clipIds], playheadTicks: input.selection.playheadTicks };
    this.draftRevision = input.draftRevision;
  }

  locate(item: SuggestionLocateItem) {
    this.highlighted = { targetId: item.targetId, ticks: item.ticks };
    // ACT: 定位只切高亮与视口，选择与播放头保持不变。
    return { highlighted: { ...this.highlighted }, selection: { clipIds: [...this.current.clipIds], playheadTicks: this.current.playheadTicks }, viewportTicks: item.ticks };
  }

  /** Esc：清高亮并恢复进入定位前的原选区。 */
  escape() {
    this.highlighted = undefined;
    this.current = { clipIds: [...this.original.clipIds], playheadTicks: this.original.playheadTicks };
    return { selection: { clipIds: [...this.current.clipIds], playheadTicks: this.current.playheadTicks }, highlighted: undefined, draftRevision: this.draftRevision };
  }

  get selection() {
    return { clipIds: [...this.current.clipIds], playheadTicks: this.current.playheadTicks };
  }

  get highlight() {
    return this.highlighted ? { ...this.highlighted } : undefined;
  }
}
