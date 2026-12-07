import { Router } from "express";
import { z } from "zod";
import { createHash } from "node:crypto";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { stableStringify } from "@/utils/media/modelOverrides";
import u from "@/utils";

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  id: z.uuid(),
}), async (req, res) => {
  const cwd = await u.workspace.resolveWorkspace(req, String(req.body.directory));
  const record = u.mediaTasks.getMediaTaskRecord(String(req.body.id), cwd);
  if (!record) throw Object.assign(new Error("任务不存在或不属于当前工作区"), { status: 404 });
  if (record.status !== "failed" && record.status !== "canceled") {
    throw Object.assign(new Error("只有失败或已取消的任务可以重试"), { status: 409 });
  }
  if (!record.request) throw Object.assign(new Error("任务请求快照缺失，无法重试"), { status: 409 });
  const request = record.request;
  const line = {
    shotId: typeof request.shotId === "string" && request.shotId.trim() ? request.shotId.trim() : null,
    providerId: request.providerId ?? "",
    modelId: request.modelId ?? "",
    mediaType: record.mediaType,
    quantity: 1,
    parameterHash: createHash("sha256").update(stableStringify(request)).digest("hex"),
  };
  // ACT: 重试同样过条数门；估算与建行同锁，避免任务中心与其他入口并发放行同一份余量。
  const gate = await u.mediaBudget.withMediaBudgetLock(cwd, async () => {
    const estimate = await u.mediaBudget.estimateMediaBudget(cwd, [line]);
    if (estimate.overProjectCount || estimate.overShotIds.length) return { estimate };
    return {
      estimate,
      submission: u.mediaTasks.submitMediaTask(cwd, record.mediaType, request, {
        origin: record.origin,
        ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
      }),
    };
  });
  if (!gate.submission) {
    if (gate.estimate.overProjectCount && gate.estimate.policy.onCountExceed === "block") {
      throw Object.assign(new Error("项目生成条数超过上限，当前策略禁止放行"), {
        status: 403, code: "MEDIA_BUDGET_BLOCKED",
        data: { code: "MEDIA_BUDGET_BLOCKED", blocked: true, estimateId: gate.estimate.estimateId, reason: "projectLimit", totalQuantity: 1, estimate: gate.estimate },
      });
    }
    throw Object.assign(new Error("重试需要预算确认，请在生成入口确认后再提交"), {
      status: 409, code: "MEDIA_BUDGET_CONFIRM_REQUIRED",
      data: { code: "MEDIA_BUDGET_CONFIRM_REQUIRED", blocked: true, estimateId: gate.estimate.estimateId, reason: "confirmationRequired", totalQuantity: 1, estimate: gate.estimate },
    });
  }
  res.json(success(gate.submission));
});