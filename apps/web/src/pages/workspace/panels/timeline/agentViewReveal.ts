import { clipEnd, type TimelineTrack } from "@easyvideogen/node-shared/timeline";

/**
 * Agent 要求定位时要点亮的时间区间。
 *
 * ACT: 优先用显式 focusRange；没有时退回高亮片段的外包区间，再没有就返回 undefined，
 * 面板据此不做任何滚动/缩放——避免「点了个高亮但视口乱跳」。
 */
export function resolveAgentRevealRange(
  view: { focusRange?: { startTicks: number; endTicks: number }; highlightClipIds: readonly string[] },
  tracks: readonly TimelineTrack[],
): { startTicks: number; endTicks: number } | undefined {
  if (view.focusRange && view.focusRange.endTicks > view.focusRange.startTicks) {
    return { startTicks: Math.max(0, view.focusRange.startTicks), endTicks: view.focusRange.endTicks };
  }
  const ids = new Set(view.highlightClipIds);
  if (!ids.size) return undefined;
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const track of tracks) {
    for (const clip of track.clips) {
      if (!ids.has(clip.id)) continue;
      start = Math.min(start, clip.start.ticks);
      end = Math.max(end, clipEnd(clip).ticks);
    }
  }
  if (!Number.isFinite(start) || end <= start) return undefined;
  return { startTicks: start, endTicks: end };
}

/** 让区间在视口里留出边距时的目标 px/s；与 zoomToFit 用同一个夹取范围。 */
export function revealPxPerSecond(
  range: { startTicks: number; endTicks: number },
  viewportWidth: number,
  timebase: number,
  clamp: (value: number) => number,
): number {
  const width = Math.max(1, viewportWidth);
  const spanSeconds = Math.max(0.1, (range.endTicks - range.startTicks) / timebase);
  return clamp((width * 0.8) / spanSeconds);
}

/** 区间居中时的时间轴 scrollLeft；越界由调用方按容器宽度再夹一次。 */
export function revealScrollLeft(
  range: { startTicks: number; endTicks: number },
  viewportWidth: number,
  ticksToPx: (ticks: number) => number,
): number {
  const width = Math.max(1, viewportWidth);
  const startPx = ticksToPx(range.startTicks);
  const spanPx = ticksToPx(range.endTicks - range.startTicks);
  return Math.max(0, startPx - Math.max(0, (width - spanPx) / 2));
}
