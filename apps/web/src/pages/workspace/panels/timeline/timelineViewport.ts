/**
 * 时间轴视口换算：像素与 tick 的唯一入口。
 *
 * 布局用固定 px/s，横向滚动只改 scrollLeft；缩放时通过 anchor 换算保持指针/播放头下的内容不跳。
 */

export const timelineBasePxPerSecond = 24;
export const timelineMinPxPerSecond = 4;
export const timelineMaxPxPerSecond = 240;

export function clampTimelinePxPerSecond(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return timelineBasePxPerSecond;
  return Math.min(timelineMaxPxPerSecond, Math.max(timelineMinPxPerSecond, value));
}

/** 让整条时间轴刚好放进视口；时长极短时至少给 1 秒，避免无限放大。 */
export function fitTimelinePxPerSecond(viewportWidth: number, durationSeconds: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return timelineBasePxPerSecond;
  return clampTimelinePxPerSecond(viewportWidth / Math.max(durationSeconds, 1));
}

export interface TimelineVisibleRange {
  startTicks: number;
  endTicks: number;
}

/**
 * 可视区 + 缓冲区对应的 tick 区间，用于只渲染视口附近的片段。
 * bufferRatio 为 0.5 表示左右各多渲染半个视口。
 */
export function timelineVisibleRange(
  scrollLeft: number,
  viewportWidth: number,
  pxPerSecond: number,
  timebase: number,
  bufferRatio = 0.5,
): TimelineVisibleRange {
  const safePxPerSecond = clampTimelinePxPerSecond(pxPerSecond);
  const safeViewport = Math.max(1, viewportWidth);
  const buffer = safeViewport * Math.max(0, bufferRatio);
  const startPx = Math.max(0, scrollLeft - buffer);
  const endPx = Math.max(0, scrollLeft + safeViewport + buffer);
  return {
    startTicks: Math.floor((startPx / safePxPerSecond) * timebase),
    endTicks: Math.ceil((endPx / safePxPerSecond) * timebase),
  };
}

export function timelinePxToTicks(px: number, pxPerSecond: number, timebase: number): number {
  return Math.round((px / clampTimelinePxPerSecond(pxPerSecond)) * timebase);
}

export function timelineTicksToPx(ticks: number, pxPerSecond: number, timebase: number): number {
  return (ticks / timebase) * clampTimelinePxPerSecond(pxPerSecond);
}

/**
 * 以某个指针位置为锚点缩放时，缩放后应设置的 scrollLeft：
 * 让 anchorTick 在屏幕上的 x 坐标保持不动。
 */
export function timelineScrollLeftForZoomAnchor(input: {
  anchorTick: number;
  anchorClientX: number;
  viewportLeft: number;
  pxPerSecond: number;
  timebase: number;
}): number {
  const anchorOffsetPx = input.anchorClientX - input.viewportLeft;
  return Math.max(0, timelineTicksToPx(input.anchorTick, input.pxPerSecond, input.timebase) - anchorOffsetPx);
}