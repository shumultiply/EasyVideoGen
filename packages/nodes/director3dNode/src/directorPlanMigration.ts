import type { DirectorPlanItem } from "./sceneAnimation";

/**
 * 场景变更后的历史方案迁移：历史方案绑自己的 sceneRef，轨道按原场景回放，不按新场景过滤。
 * ACT: 新场景删掉物体不丢历史动作；只有新方案引用新场景。
 */
export type HistoricalPlan = DirectorPlanItem & { sceneRef?: { path: string; sha: string } };

export function migrateHistoricalPlans(
  plans: readonly HistoricalPlan[],
  options: { nextSceneRef: { path: string; sha: string }; nextSceneObjectIds: readonly string[] },
) {
  return plans.map(plan => ({
    ...plan,
    // 轨道与首帧保持原样；仅补齐缺失的 sceneRef。
    tracks: plan.tracks.map(track => ({
      ...track,
      frames: track.frames.map(frame => ({ ...frame })),
    })),
    ...(plan.sceneRef ? { sceneRef: { ...plan.sceneRef } } : { sceneRef: { ...options.nextSceneRef } }),
  }));
}

/** 新方案只包含新场景里的物体轨道；历史方案不过滤。 */
export function newPlanForScene<T extends { objectId: string }>(tracks: readonly T[], sceneObjectIds: readonly string[]) {
  return tracks.filter(track => sceneObjectIds.includes(track.objectId));
}
