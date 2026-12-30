/**
 * 速度曲线编辑器的纯辅助函数：默认曲线、预设、控制点校验与增删。
 * 组件只渲染控件并 emit 命令；时间轴改动统一由父级按命令名应用。
 */

import {
  roundTicksToFrame,
  type TimelineClip,
  type TimelineTimeMapPoint,
} from "@easyvideogen/node-shared/timeline";

export interface TimeMapPointDraft {
  atTicks: number;
  sourceTicks: number;
}

/** 编辑曲线只读取这些字段；测试可直接构造。 */
export interface TimeMapClipFacts {
  trimInTicks: number;
  trimOutTicks: number;
  durationTicks: number;
  speed: number;
  hasTimeMap: boolean;
}

export type TimeMapPreset = "slowInFastOut" | "fastInSlowOut";

export const timeMapPresets: readonly { id: TimeMapPreset; label: string; hint: string }[] = [
  { id: "slowInFastOut", label: "慢入快出", hint: "前半段慢、后半段快" },
  { id: "fastInSlowOut", label: "快入慢出", hint: "前半段快、后半段慢" },
];

/** 预设在前半段消耗的源窗口比例；越小前半段越慢。 */
const presetSourceRatios: Record<TimeMapPreset, number> = {
  slowInFastOut: 0.25,
  fastInSlowOut: 0.75,
};

export function timeMapFacts(clip: TimelineClip): TimeMapClipFacts {
  return {
    trimInTicks: clip.trimIn.ticks,
    trimOutTicks: clip.trimOut.ticks,
    durationTicks: clip.duration.ticks,
    speed: clip.speed ?? 1,
    hasTimeMap: clip.timeMap !== undefined,
  };
}

/** 控制点两侧都只接受整数 tick；时间轴一侧对齐帧网格，源一侧四舍五入。 */
function roundAtTicks(ticks: number, frameTicks: number): number {
  return roundTicksToFrame(Math.round(ticks), frameTicks);
}

/** 中点是否可作为控制点：必须严格落在片段内部。 */
function midpointAtTicks(facts: TimeMapClipFacts, frameTicks: number): number | undefined {
  const atTicks = roundAtTicks(facts.durationTicks / 2, frameTicks);
  return atTicks > 0 && atTicks < facts.durationTicks ? atTicks : undefined;
}

function buildThreePointCurve(facts: TimeMapClipFacts, midAtTicks: number, midSourceTicks: number): TimeMapPointDraft[] | undefined {
  if (midSourceTicks <= facts.trimInTicks || midSourceTicks >= facts.trimOutTicks) return undefined;
  return [
    { atTicks: 0, sourceTicks: facts.trimInTicks },
    { atTicks: midAtTicks, sourceTicks: midSourceTicks },
    { atTicks: facts.durationTicks, sourceTicks: facts.trimOutTicks },
  ];
}

/**
 * 启用速度曲线时的默认 3 点：首点 0→入点、中点线性映射、末点时长→出点。
 * 保持片段当前总时长与整体播放速率不变，只把恒定速度换成可编辑曲线。
 */
export function defaultTimeMapPoints(facts: TimeMapClipFacts, frameTicks: number): TimeMapPointDraft[] | undefined {
  const midAtTicks = midpointAtTicks(facts, frameTicks);
  if (midAtTicks === undefined) return undefined;
  const sourceWindow = facts.trimOutTicks - facts.trimInTicks;
  if (sourceWindow < 2) return undefined;
  return buildThreePointCurve(facts, midAtTicks, Math.round(facts.trimInTicks + sourceWindow / 2));
}

/** 预设曲线：在中点把源窗口按比例切分，形成前慢后快或前快后慢。 */
export function presetTimeMapPoints(
  preset: TimeMapPreset,
  facts: TimeMapClipFacts,
  frameTicks: number,
): TimeMapPointDraft[] | undefined {
  const midAtTicks = midpointAtTicks(facts, frameTicks);
  if (midAtTicks === undefined) return undefined;
  const sourceWindow = facts.trimOutTicks - facts.trimInTicks;
  return buildThreePointCurve(facts, midAtTicks, Math.round(facts.trimInTicks + sourceWindow * presetSourceRatios[preset]));
}

/**
 * 控制点校验：与 updateClipTimeMap 的契约同一口径，但首末点固定在当前片段的时间轴时长与源窗口上，
 * 因此此界面只改曲线形状、不改总时长（改总时长会与后续片段重叠，留给命令层与 Agent）。
 */
export function timeMapPointsError(points: readonly TimeMapPointDraft[], facts: TimeMapClipFacts): string | undefined {
  if (points.length < 2) return "速度曲线至少需要 2 个控制点";
  for (let index = 0; index < points.length; index++) {
    const point = points[index]!;
    if (!Number.isSafeInteger(point.atTicks) || point.atTicks < 0) {
      return `第 ${index + 1} 个控制点的时间轴位置必须是不小于 0 的整数 tick`;
    }
    if (!Number.isSafeInteger(point.sourceTicks) || point.sourceTicks < 0) {
      return `第 ${index + 1} 个控制点的源位置必须是不小于 0 的整数 tick`;
    }
  }
  const first = points[0]!;
  const last = points[points.length - 1]!;
  if (first.atTicks !== 0) return "首点时间轴位置必须为 0";
  if (first.sourceTicks !== facts.trimInTicks) return "首点源位置必须等于片段入点";
  if (last.atTicks !== facts.durationTicks) return "末点时间轴位置必须等于片段时长；此界面不修改总时长";
  if (last.sourceTicks !== facts.trimOutTicks) return "末点源位置必须等于片段出点";
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1]!;
    const point = points[index]!;
    if (point.atTicks <= previous.atTicks) return `第 ${index + 1} 个控制点的时间轴位置必须大于前一点`;
    if (point.sourceTicks <= previous.sourceTicks) return `第 ${index + 1} 个控制点的源位置必须大于前一点`;
  }
  return undefined;
}

/**
 * 增加一个中间控制点：在时间间隙最大的线段上按现有映射取中点，曲线形状不变。
 * 找不到能同时保持双轴严格递增的位置时返回 undefined。
 */
export function addTimeMapPoint(points: readonly TimeMapPointDraft[], frameTicks: number): TimeMapPointDraft[] | undefined {
  const segments = points.slice(0, -1).map((from, index) => {
    const to = points[index + 1]!;
    return { index, from, to, atGap: to.atTicks - from.atTicks, sourceGap: to.sourceTicks - from.sourceTicks };
  }).filter(segment => segment.atGap > 1 && segment.sourceGap >= 2)
    .sort((left, right) => right.atGap - left.atGap);
  for (const segment of segments) {
    const { from, to } = segment;
    let atTicks = roundAtTicks((from.atTicks + to.atTicks) / 2, frameTicks);
    if (atTicks <= from.atTicks || atTicks >= to.atTicks) atTicks = Math.floor((from.atTicks + to.atTicks) / 2);
    if (atTicks <= from.atTicks || atTicks >= to.atTicks) continue;
    const sourceTicks = Math.round(from.sourceTicks + (to.sourceTicks - from.sourceTicks) * ((atTicks - from.atTicks) / (to.atTicks - from.atTicks)));
    if (sourceTicks <= from.sourceTicks || sourceTicks >= to.sourceTicks) continue;
    return [...points.slice(0, segment.index + 1), { atTicks, sourceTicks }, ...points.slice(segment.index + 1)];
  }
  return undefined;
}

/** 删除中间控制点；首末点固定，删除它们会被拒绝。 */
export function removeTimeMapPoint(points: readonly TimeMapPointDraft[], index: number): TimeMapPointDraft[] | undefined {
  if (index <= 0 || index >= points.length - 1) return undefined;
  return points.filter((_point, pointIndex) => pointIndex !== index);
}

/** 曲线覆盖的最小/最大段速度，用于界面摘要。 */
export function timeMapSpeedRange(points: readonly TimelineTimeMapPoint[]): { min: number; max: number } | undefined {
  if (points.length < 2) return undefined;
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (let index = 1; index < points.length; index++) {
    const atGap = points[index]!.atTicks - points[index - 1]!.atTicks;
    if (atGap <= 0) continue;
    const speed = (points[index]!.sourceTicks - points[index - 1]!.sourceTicks) / atGap;
    min = Math.min(min, speed);
    max = Math.max(max, speed);
  }
  return Number.isFinite(min) && max > 0 ? { min, max } : undefined;
}
