/**
 * 撤销日志：按顺序记录改名等属性步，支持逆向与重做。
 * ACT: 跨会话回滚被拒；人工后写值不被旧日志覆盖；重做只恢复被撤销的那一步。
 */
export type JournalEntry = {
  seq: number;
  sessionId: string;
  principal: "manual" | "agent";
  clipId: string;
  property: "name" | "title" | "volume";
  before: string | number;
  after: string | number;
};

export type JournalState = { entries: JournalEntry[]; cursor: number; values: Record<string, Record<string, string | number>> };

export function createJournalState(initial: Record<string, Record<string, string | number>> = {}): JournalState {
  return { entries: [], cursor: 0, values: structuredClone(initial) };
}

/** 提交一次改名：写入值并追加日志；人工后写值覆盖旧值但日志保留顺序。 */
export function applyRename(state: JournalState, input: Omit<JournalEntry, "seq" | "before">): { state: JournalState; entry: JournalEntry } {
  const before = state.values[input.clipId]?.[input.property] ?? 0;
  const entry: JournalEntry = { ...input, seq: state.entries.length + 1, before };
  const values = structuredClone(state.values);
  values[input.clipId] = { ...(values[input.clipId] ?? {}), [input.property]: input.after };
  // 新的提交会丢弃重做分支，保证逆向/重做线性可预期。
  const entries = [...state.entries.slice(0, state.cursor), entry];
  return { state: { entries, cursor: entries.length, values }, entry };
}

export type JournalResult = { ok: true; state: JournalState; value: string | number; entry: JournalEntry } | { ok: false; code: "crossSession" | "nothingToUndo" | "nothingToRedo" | "humanWriteAfterwards"; message: string };

/** 逆向：只允许同一会话回滚最后一步；人工后写值存在时拒绝覆盖。 */
export function undoRename(state: JournalState, input: { sessionId: string; requireLatestAgentStep?: boolean }): JournalResult {
  if (state.cursor <= 0) return { ok: false, code: "nothingToUndo", message: "没有可撤销的改名" };
  const entry = state.entries[state.cursor - 1]!;
  if (entry.sessionId !== input.sessionId) return { ok: false, code: "crossSession", message: "跨会话回滚被拒绝；请在同一编辑会话内撤销" };
  const current = state.values[entry.clipId]?.[entry.property];
  if (input.requireLatestAgentStep !== false && current !== entry.after) {
    // ACT: 人工之后又改过该属性时，旧日志不得把它覆盖回更早的值。
    return { ok: false, code: "humanWriteAfterwards", message: "该属性在日志之后已被人工修改，旧日志不覆盖新值" };
  }
  const values = structuredClone(state.values);
  values[entry.clipId] = { ...(values[entry.clipId] ?? {}), [entry.property]: entry.before };
  return { ok: true, state: { ...state, cursor: state.cursor - 1, values }, value: entry.before, entry };
}

/** 重做：恢复被撤销的那一步。 */
export function redoRename(state: JournalState, input: { sessionId: string }): JournalResult {
  if (state.cursor >= state.entries.length) return { ok: false, code: "nothingToRedo", message: "没有可重做的改名" };
  const entry = state.entries[state.cursor]!;
  if (entry.sessionId !== input.sessionId) return { ok: false, code: "crossSession", message: "跨会话重做被拒绝" };
  const values = structuredClone(state.values);
  values[entry.clipId] = { ...(values[entry.clipId] ?? {}), [entry.property]: entry.after };
  return { ok: true, state: { ...state, cursor: state.cursor + 1, values }, value: entry.after, entry };
}

/** 读回当前值（用于依次读回 A、B）。 */
export function readValue(state: JournalState, clipId: string, property: JournalEntry["property"]) {
  return state.values[clipId]?.[property];
}
