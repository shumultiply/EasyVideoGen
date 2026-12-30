/**
 * 播放传输重置条件：只有播放源或播放区间变化才重置，选区变化不打断试听。
 * ACT: 播放中切换片段选择保持播放头递增，不回零。
 */
export type TransportResetReason = "source" | "range" | "selection" | "timeline";

export function shouldResetTransport(previous: { sourceId?: string; inTicks?: number; outTicks?: number; selection: readonly string[] }, next: { sourceId?: string; inTicks?: number; outTicks?: number; selection: readonly string[] }): { reset: boolean; reason?: TransportResetReason } {
  if ((previous.sourceId ?? "") !== (next.sourceId ?? "")) return { reset: true, reason: "source" };
  if (previous.inTicks !== next.inTicks || previous.outTicks !== next.outTicks) return { reset: true, reason: "range" };
  // ACT: 仅选区变化不重置；播放继续。
  return { reset: false };
}

/** 播放头推进：选区变化时保持单调递增，不被重置为零。 */
export function advancePlayhead(input: { playheadTicks: number; deltaTicks: number; resetRequested: boolean }) {
  if (input.resetRequested) return 0;
  return Math.max(0, input.playheadTicks + input.deltaTicks);
}
