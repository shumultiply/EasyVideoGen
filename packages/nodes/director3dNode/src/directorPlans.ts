import type { DirectorPlanItem } from "./sceneAnimation";

/**
 * 方案列表与切换：主 Agent 可以分页读全部方案并显式切换，不再只能看选中方案摘要。
 * ACT: 切换必须带已读文档修订，修订不符按冲突拒绝，避免把旧视图的选中值写回新文档。
 */
export type DirectorPlanSummary = { id: string; name: string; duration: number; trackCount: number; cameraFrameCount: number };

export function listDirectorPlans(plans: readonly DirectorPlanItem[], options: { cursor?: number; limit?: number } = {}) {
  const limit = Math.min(20, Math.max(1, options.limit ?? 10));
  const offset = options.cursor ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw Object.assign(new Error("分页游标无效，请重新读取"), { code: "planCursorInvalid", status: 400 });
  const items: DirectorPlanSummary[] = plans.slice(offset, offset + limit).map(plan => ({
    id: plan.id,
    name: plan.name,
    duration: plan.duration,
    trackCount: plan.tracks.length,
    cameraFrameCount: plan.cameraFrames.length,
  }));
  const nextOffset = offset + items.length;
  return { plans: items, total: plans.length, ...(nextOffset < plans.length ? { nextCursor: nextOffset } : {}) };
}

export function selectDirectorPlan(input: {
  plans: readonly DirectorPlanItem[];
  planId: string;
  expectedRevision: number;
  currentRevision: number;
  selectedPlanId?: string;
}) {
  if (input.expectedRevision !== input.currentRevision) {
    throw Object.assign(new Error("文档在读取后已变化，本次切换没有执行；请重新读取方案后再试"), { code: "planRevisionConflict", status: 409 });
  }
  const plan = input.plans.find(item => item.id === input.planId);
  if (!plan) throw Object.assign(new Error("方案不存在，本次切换没有执行"), { code: "planNotFound", status: 404 });
  return { selectedPlanId: plan.id, revision: input.currentRevision + 1, previousPlanId: input.selectedPlanId };
}
