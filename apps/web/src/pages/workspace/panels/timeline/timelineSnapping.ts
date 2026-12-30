/**
 * 时间轴吸附核心：目标收集、单点吸附（带迟滞）与整组吸附。
 *
 * 只在 tick 世界做纯计算：像素只作吸附半径的单位，半径一次换算成 tick 阈值后，
 * 所有距离都用整数 tick 与阈值比较，避免拖动中浮点像素距离抖动导致吸附/释放反复跳。
 * 最终落位由调用方负责防重叠、换轨与 >=0 夹取。
 */

import { roundTicksToFrame, type Timeline } from "@easyvideogen/node-shared/timeline";

export type SnapTargetKind = "clip-start" | "clip-end" | "playhead" | "zero" | "range";

export interface SnapTarget {
  ticks: number;
  kind: SnapTargetKind;
}

export interface SnapRangeRef {
  startTicks: number;
  endTicks: number;
}

export interface CollectSnapTargetsOptions {
  /** 正在拖动/裁剪的片段，不能吸到自己的边界。 */
  excludeClipIds?: readonly string[];
  /** 播放头位置；不传则不收集。 */
  playheadTicks?: number;
  /** 是否收集 0 点。 */
  includeZero?: boolean;
  /** 导出范围等区间边界。 */
  includeRange?: SnapRangeRef;
}

/** 上一次吸附结果：起点用于迟滞判定，目标 tick 只用于回查参考线。 */
export interface SnapPrevious {
  ticks: number;
  targetTicks: number;
}

export interface ResolveSnapInput {
  desiredTicks: number;
  /** 吸附半径（像素）。 */
  pixelTolerance: number;
  pxPerSecond: number;
  timebase: number;
  /** 一帧对应多少 tick；吸附结果按它取整。 */
  frameTicks: number;
  targets: readonly SnapTarget[];
  previous?: SnapPrevious;
  /** 迟滞释放半径相对吸附半径的倍数；默认 1.5。 */
  hysteresisRatio?: number;
}

export interface ResolveSnapResult {
  /** 返回的起点：吸附时按帧取整，未吸附时原样返回 desiredTicks。 */
  ticks: number;
  /** 参考线位置（命中的目标 tick）。 */
  guideTicks?: number;
  target?: SnapTarget;
  /** 本次是否释放了上一次吸附；改吸到新目标也算释放。 */
  released: boolean;
}

export interface GroupSnapMember {
  /** 成员起点相对组起点的偏移（tick）。 */
  startOffsetTicks: number;
  durationTicks: number;
}

export interface ResolveGroupSnapInput {
  desiredStartTicks: number;
  members: readonly GroupSnapMember[];
  pixelTolerance: number;
  pxPerSecond: number;
  timebase: number;
  frameTicks: number;
  targets: readonly SnapTarget[];
  previous?: SnapPrevious;
  hysteresisRatio?: number;
}

export interface ResolveGroupSnapResult {
  /** 整组要平移的 tick 数；0 表示未吸附。 */
  deltaTicks: number;
  guideTicks?: number;
  target?: SnapTarget;
}

const defaultHysteresisRatio = 1.5;

/** 同一 tick 只保留一个目标：零/播放头/区间这类全局参考优先于片段边界。 */
const kindPriority: Record<SnapTargetKind, number> = {
  zero: 0,
  playhead: 1,
  range: 2,
  "clip-start": 3,
  "clip-end": 4,
};

/**
 * 收集吸附目标：未隐藏轨道的片段起止、播放头、0 点与可选区间边界。
 * 排除指定片段（通常是正在拖动的片段），同一 tick 去重后按 tick 升序返回。
 */
export function collectSnapTargets(timeline: Timeline, options: CollectSnapTargetsOptions = {}): SnapTarget[] {
  const excludedClipIds = new Set(options.excludeClipIds ?? []);
  const byTicks = new Map<number, SnapTarget>();
  const add = (target: SnapTarget) => {
    if (!Number.isFinite(target.ticks)) return;
    const existing = byTicks.get(target.ticks);
    if (!existing || kindPriority[target.kind] < kindPriority[existing.kind]) byTicks.set(target.ticks, target);
  };

  for (const track of timeline.tracks) {
    if (track.hidden) continue;
    for (const clip of track.clips) {
      if (excludedClipIds.has(clip.id)) continue;
      add({ ticks: clip.start.ticks, kind: "clip-start" });
      add({ ticks: clip.start.ticks + clip.duration.ticks, kind: "clip-end" });
    }
  }
  if (options.playheadTicks !== undefined) add({ ticks: options.playheadTicks, kind: "playhead" });
  if (options.includeZero) add({ ticks: 0, kind: "zero" });
  if (options.includeRange) {
    add({ ticks: options.includeRange.startTicks, kind: "range" });
    add({ ticks: options.includeRange.endTicks, kind: "range" });
  }

  return [...byTicks.values()].sort((a, b) => a.ticks - b.ticks);
}

/**
 * 单个起点吸附。
 *
 * 先看迟滞：上一次吸附若仍在 `pixelTolerance * hysteresisRatio` 像素内，继续吸附在上次返回的起点，
 * 不再重新挑目标；超出后释放，再按正常半径挑最近的合法目标。
 * 空 targets 或半径外原样返回 desiredTicks。
 */
export function resolveSnap(input: ResolveSnapInput): ResolveSnapResult {
  const toleranceTicks = snapToleranceTicks(input.pixelTolerance, input.pxPerSecond, input.timebase);
  const previous = input.previous;
  if (previous) {
    const previousTarget = findTarget(input.targets, previous.targetTicks);
    if (previousTarget && Math.abs(input.desiredTicks - previous.ticks) <= hysteresisTicks(toleranceTicks, input.hysteresisRatio)) {
      return {
        ticks: previous.ticks,
        guideTicks: previousTarget.ticks,
        target: previousTarget,
        released: false,
      };
    }
  }

  const target = nearestTarget(input.desiredTicks, input.targets, toleranceTicks);
  if (!target) return { ticks: input.desiredTicks, released: previous !== undefined };
  return {
    ticks: roundTicksToFrame(target.ticks, safeFrameTicks(input.frameTicks)),
    guideTicks: target.ticks,
    target,
    released: previous !== undefined,
  };
}

/**
 * 整组吸附：对每个成员的起点/终点分别求候选位移，取像素距离最小且不超半径的那个，
 * 整组按同一 delta 平移，组内相对位置不变。像素距离比较等价于整数 tick 距离比较。
 */
export function resolveGroupSnap(input: ResolveGroupSnapInput): ResolveGroupSnapResult {
  const toleranceTicks = snapToleranceTicks(input.pixelTolerance, input.pxPerSecond, input.timebase);
  const previous = input.previous;
  if (previous) {
    const previousTarget = findTarget(input.targets, previous.targetTicks);
    if (previousTarget && Math.abs(input.desiredStartTicks - previous.ticks) <= hysteresisTicks(toleranceTicks, input.hysteresisRatio)) {
      return {
        deltaTicks: previous.ticks - input.desiredStartTicks,
        guideTicks: previousTarget.ticks,
        target: previousTarget,
      };
    }
  }

  let best: { deltaTicks: number; target: SnapTarget; distanceTicks: number } | undefined;
  for (const member of input.members) {
    const startTicks = input.desiredStartTicks + member.startOffsetTicks;
    const endTicks = startTicks + member.durationTicks;
    for (const target of input.targets) {
      if (!Number.isFinite(target.ticks)) continue;
      for (const anchor of [startTicks, endTicks]) {
        const deltaTicks = target.ticks - anchor;
        const distanceTicks = Math.abs(deltaTicks);
        if (distanceTicks > toleranceTicks) continue;
        // 等距时取位移更小的 delta；距离与位移都相同时保留先遇到的目标，保证结果确定。
        if (
          !best
          || distanceTicks < best.distanceTicks
          || (distanceTicks === best.distanceTicks && Math.abs(deltaTicks) < Math.abs(best.deltaTicks))
        ) {
          best = { deltaTicks, target, distanceTicks };
        }
      }
    }
  }
  if (!best) return { deltaTicks: 0 };

  const snappedStartTicks = roundTicksToFrame(input.desiredStartTicks + best.deltaTicks, safeFrameTicks(input.frameTicks));
  return {
    deltaTicks: snappedStartTicks - input.desiredStartTicks,
    guideTicks: best.target.ticks,
    target: best.target,
  };
}

/** 像素半径换算成 tick 阈值；结果只当数值阈值用，比较侧永远是整数 tick。 */
function snapToleranceTicks(pixelTolerance: number, pxPerSecond: number, timebase: number): number {
  const safePxPerSecond = Number.isFinite(pxPerSecond) && pxPerSecond > 0 ? pxPerSecond : 1;
  const safeTolerance = Number.isFinite(pixelTolerance) ? Math.max(0, pixelTolerance) : 0;
  return (safeTolerance * timebase) / safePxPerSecond;
}

function hysteresisTicks(toleranceTicks: number, ratio: number | undefined): number {
  const safeRatio = ratio !== undefined && Number.isFinite(ratio) && ratio >= 1 ? ratio : defaultHysteresisRatio;
  return toleranceTicks * safeRatio;
}

function safeFrameTicks(frameTicks: number): number {
  return Number.isFinite(frameTicks) && frameTicks > 0 ? Math.round(frameTicks) : 1;
}

function findTarget(targets: readonly SnapTarget[], ticks: number): SnapTarget | undefined {
  return targets.find(target => target.ticks === ticks);
}

function nearestTarget(desiredTicks: number, targets: readonly SnapTarget[], toleranceTicks: number): SnapTarget | undefined {
  let best: SnapTarget | undefined;
  let bestDistanceTicks = Number.POSITIVE_INFINITY;
  for (const target of targets) {
    if (!Number.isFinite(target.ticks)) continue;
    const distanceTicks = Math.abs(desiredTicks - target.ticks);
    if (distanceTicks > toleranceTicks) continue;
    if (distanceTicks < bestDistanceTicks) {
      best = target;
      bestDistanceTicks = distanceTicks;
    }
  }
  return best;
}
