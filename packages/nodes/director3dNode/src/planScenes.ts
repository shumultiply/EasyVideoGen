/**
 * 历史方案的不可变场景引用：方案回放按引用取当时的场景，不再对当前场景过滤旧轨道。
 * ACT: 旧方案没有 sceneRef 时绑定“首次迁移前已保存版本”的引用；运行时输入 schema 不增加字段。
 */
export type SceneRef = { path: string; sha: string };
export type PlanWithSceneRef = { sceneRef?: SceneRef };

/** 给缺少引用的旧方案补上迁移前的场景引用；已有引用的方案保持原样。 */
export function bindSceneRefs<T extends PlanWithSceneRef>(plans: readonly T[], sceneRef: SceneRef): { plans: T[]; migrated: number } {
  let migrated = 0;
  const next = plans.map(plan => {
    if (plan.sceneRef) return plan;
    migrated += 1;
    return { ...plan, sceneRef: { ...sceneRef } };
  });
  return { plans: next, migrated };
}

/** 回放取场景：方案带引用时读引用版本，读不到才回退当前场景（并保持引用不被改写）。 */
export function resolvePlanScene<T, P extends PlanWithSceneRef>(plan: P, current: T, readScene: (ref: SceneRef) => T | undefined): T {
  if (!plan.sceneRef) return current;
  return readScene(plan.sceneRef) ?? current;
}
