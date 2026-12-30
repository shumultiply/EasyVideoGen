import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

const lineSchema = z.strictObject({
  shotId: z.string().trim().min(1).max(256).nullable(),
  providerId: z.string().trim().min(1).max(256),
  modelId: z.string().trim().min(1).max(256),
  mediaType: z.enum(["image", "video", "audio"]),
  quantity: z.number().int().min(1).max(10000),
  parameterHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  estimateId: z.string().regex(/^[a-f0-9]{64}$/),
  lines: z.array(lineSchema).min(1).max(500),
  action: z.enum(["proceed", "cancel"]),
  approvedShotIds: z.array(z.string().trim().min(1).max(256).nullable()).max(500),
  // ACT: 批量入口允许只提交部分已勾选行（batch.ts 按 isMediaBudgetApproved 逐行过滤）；
  // partial=true 时不再要求所有超限镜头都批准，但已批准行仍必须是本批估算中的行。
  partial: z.boolean().optional(),
}), async (req, res) => {
  const cwd = await u.workspace.resolveWorkspace(req, req.body.directory);
  const estimate = await u.mediaBudget.estimateMediaBudget(cwd, req.body.lines);
  const current = estimate.estimateId === req.body.estimateId
    || await u.mediaBudget.isMediaBudgetEstimateCurrent(cwd, req.body.estimateId, req.body.lines);
  if (!current) throw Object.assign(new Error("预算策略或本批参数已变化，请重新估算"), { status: 409, code: "MEDIA_BUDGET_ESTIMATE_STALE" });
  if (req.body.action === "proceed" && u.mediaBudget.isMediaBudgetPolicyBlocked(estimate)) {
    throw Object.assign(new Error(estimate.overProjectCount ? "项目生成条数超过上限，当前策略禁止放行" : "镜头生成条数超过上限，当前策略禁止放行"), { status: 403 });
  }
  const lineShotIds = new Set(estimate.lines.map(line => line.shotId));
  const approvedShotIds = [...new Set(req.body.approvedShotIds)] as (string | null)[];
  if (approvedShotIds.some(shotId => !lineShotIds.has(shotId))) throw Object.assign(new Error("确认镜头不属于本次估算"), { status: 400 });
  if (req.body.action === "proceed" && req.body.partial && !approvedShotIds.length) {
    throw Object.assign(new Error("请至少选择一个要生成的镜头"), { status: 400 });
  }
  if (req.body.action === "proceed" && !req.body.partial && estimate.overShotIds.some(shotId => !approvedShotIds.includes(shotId))) {
    throw Object.assign(new Error("请逐镜确认所有超限镜头"), { status: 400 });
  }
  const decidedAt = new Date().toISOString();
  // ACT: 取消不写入可复用的决定；清掉旧决定与认领后，同一批参数可重新估算并再次确认。
  if (req.body.action === "cancel") {
    u.mediaBudget.clearMediaBudgetDecision(cwd, req.body.estimateId);
    u.mediaBudget.releaseMediaBudgetPrompt(cwd, req.body.estimateId);
    res.json(success({ estimateId: req.body.estimateId, action: "cancel", approvedShotIds: [], decidedAt, by: "user" }));
    return;
  }
  const decision = u.mediaBudget.decideMediaBudget(cwd, {
    estimateId: req.body.estimateId,
    action: "proceed",
    approvedShotIds,
    decidedAt,
    by: "user",
  }, estimate.lines, estimate.policy);
  u.mediaBudget.releaseMediaBudgetPrompt(cwd, req.body.estimateId);
  res.json(success(decision));
});
