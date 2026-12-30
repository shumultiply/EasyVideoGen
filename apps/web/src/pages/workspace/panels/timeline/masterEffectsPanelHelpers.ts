/**
 * 主效果总线面板的纯辅助函数：行顺序、可添加效果筛选与上限判定。
 * 面板只发 addMasterEffect / updateMasterEffect / removeMasterEffect 命令，时间轴改动由父级应用。
 */

import {
  findTimelineEffect,
  maxMasterEffects,
  normalizeTimelineEffectParams,
  timelineEffectDefinitions,
  type Timeline,
  type TimelineClipEffect,
  type TimelineEffectDefinition,
  type TimelineEffectParams,
} from "@easyvideogen/node-shared/timeline";

/** 主效果面板只发这三条命令。 */
export type MasterEffectCommandName = "addMasterEffect" | "updateMasterEffect" | "removeMasterEffect";

export interface MasterEffectRow {
  /** 从 1 开始的生效顺序，等于 masterEffects 的数组顺序。 */
  position: number;
  instance: TimelineClipEffect;
  /** 效果目录里的定义；未知效果缺少它，但仍保留实例以便删除。 */
  def?: TimelineEffectDefinition;
  params: TimelineEffectParams;
  /** enabled !== false 才参与最终合成。 */
  active: boolean;
}

/** 主效果行：顺序就是数组顺序，停用的实例保留并标记，不偷偷重排。 */
export function masterEffectRows(timeline: Pick<Timeline, "masterEffects">): MasterEffectRow[] {
  return (timeline.masterEffects ?? []).map((instance, index) => {
    const def = findTimelineEffect(instance.effectId);
    return {
      position: index + 1,
      instance,
      ...(def ? { def } : {}),
      params: def ? normalizeTimelineEffectParams(def, instance.params) : instance.params ?? {},
      active: instance.enabled !== false,
    };
  });
}

export interface MasterEffectCandidate {
  def: TimelineEffectDefinition;
  /** 已经在主总线上；仍可再次添加，只是卡片上提示一下。 */
  applied: boolean;
}

/** 可加到主总线的效果：只取画面 scope，按效果目录顺序；音频效果不出现在这里。 */
export function masterEffectCandidates(timeline: Pick<Timeline, "masterEffects">): MasterEffectCandidate[] {
  const applied = new Set((timeline.masterEffects ?? []).map(instance => instance.effectId));
  return timelineEffectDefinitions
    .filter(def => def.scope === "video")
    .map(def => ({ def, applied: applied.has(def.id) }));
}

export interface MasterEffectAddState {
  disabled: boolean;
  reason: string;
}

/** 添加状态：只读与上限给出中文原因，与命令层的拒绝口径一致。 */
export function masterEffectAddState(timeline: Pick<Timeline, "masterEffects">, canEdit: boolean): MasterEffectAddState {
  if (!canEdit) return { disabled: true, reason: "时间轴当前只读；先处理只读或保存冲突，再修改主效果。" };
  const count = timeline.masterEffects?.length ?? 0;
  if (count >= maxMasterEffects) {
    return { disabled: true, reason: `主效果总线已有 ${maxMasterEffects} 个效果，先删除一个再添加。` };
  }
  return { disabled: false, reason: "" };
}

/** 计数文案：已用数量与上限。 */
export function masterEffectCountText(timeline: Pick<Timeline, "masterEffects">): string {
  return `${timeline.masterEffects?.length ?? 0} / ${maxMasterEffects}`;
}
