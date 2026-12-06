import { Router } from "express";
import { z } from "zod";
import { createHash } from "node:crypto";
import { imageGenerationSchema, videoGenerationSchema } from "@easyvideogen/tool-media-generation/runtime";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { translateMessage, validationOptions } from "@/lib/i18n";
import { validateReferenceMedia } from "@/utils/media/validateReferenceMedia";
import { stableStringify } from "@/utils/media/modelOverrides";
import type { BudgetEstimate } from "@/utils/media/budget";

const mediaTypes = ["image", "video"] as const;

function budgetError(status: number, code: string, message: string, estimateId: string, estimate: BudgetEstimate) {
  return Object.assign(new Error(message), {
    status, code,
    data: { code, blocked: true, estimateId, reason: code === "MEDIA_BUDGET_BLOCKED" ? "projectLimit" : code === "MEDIA_BUDGET_CONFIRM_PENDING" ? "confirmationPending" : code === "MEDIA_BUDGET_CONFIRM_REQUIRED" ? "confirmationRequired" : code === "MEDIA_BUDGET_CANCELLED" ? "confirmationRejected" : "estimateStale", totalQuantity: estimate.totalQuantity, estimate },
  });
}

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  mediaType: z.enum(mediaTypes),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
  force: z.boolean().optional(),
  estimateId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  requests: z.array(z.record(z.string(), z.json())).min(1).max(50),
}), async (req, res) => {
  const { directory, mediaType, sessionFile, force, estimateId, requests } = req.body as {
    directory: string;
    mediaType: (typeof mediaTypes)[number];
    sessionFile?: string;
    force?: boolean;
    estimateId?: string;
    requests: Record<string, unknown>[];
  };
  const schema = mediaType === "image" ? imageGenerationSchema : videoGenerationSchema;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 整批先逐条校验；任一条失败整批不提交，避免只生成一部分后客户端无法对齐。
  const parsed = requests.map((item, index) => {
    const result = schema.safeParse(item, validationOptions());
    if (!result.success) {
      throw Object.assign(new Error("参数错误"), {
        status: 400,
        data: result.error.issues.map(issue => ({ ...issue, path: [index, ...issue.path], message: translateMessage(issue.message) })),
      });
    }
    return result.data;
  });
  const entries = await Promise.all(parsed.map(async (item, index) => {
    const validation = await validateReferenceMedia(cwd, mediaType, item);
    if (validation.issues.length) throw Object.assign(new Error("参考媒体不符合目标模型要求"), { status: 400, data: { issues: validation.issues } });
    const taskRequest = {
      ...item,
      ...validation.request,
      ...(validation.adjustments.length ? { capabilityAdjustments: validation.adjustments } : {}),
    };
    const resolved = await u.mediaGeneration.resolveMediaRequestWithFallback(taskRequest, mediaType);
    return {
      index,
      resolved,
      adjustments: validation.adjustments,
      line: {
        shotId: typeof resolved.shotId === "string" && resolved.shotId.trim() ? resolved.shotId.trim() : null,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        mediaType,
        quantity: 1,
        parameterHash: createHash("sha256").update(stableStringify(resolved)).digest("hex"),
      },
    };
  }));
  // ACT: 回传 index 让调用方把任务/被拦截行对回原始请求顺序；同一 shot 多行时不能只靠 shotId 区分。
  const submit = (list: typeof entries) => list.map(entry => ({
    index: entry.index,
    ...u.mediaTasks.submitMediaTask(cwd, mediaType, entry.resolved, { origin: "node", sessionFile, force }),
    ...(entry.adjustments.length ? { adjustments: entry.adjustments } : {}),
  }));
  // ACT: 整批只估算与过门一次；同一 shot 的多行在 requestedByShot 汇总后才会触发单镜上限。
  const outcome = await u.mediaBudget.withMediaBudgetLock(cwd, async () => {
    const estimate = await u.mediaBudget.estimateMediaBudget(cwd, entries.map(entry => entry.line));
    const needsConfirmation = estimate.overProjectCount || estimate.overShotIds.length > 0;
    const stale = estimateId && estimateId !== estimate.estimateId
      && !(await u.mediaBudget.isMediaBudgetEstimateCurrent(cwd, estimateId, estimate.lines));
    if (stale) throw budgetError(409, "MEDIA_BUDGET_ESTIMATE_STALE", "本批参数、策略或已发生条数已变化，请重新估算", estimateId!, estimate);
    if (!needsConfirmation) return { tasks: submit(entries), blocked: [] };
    const activeEstimateId = estimateId ?? estimate.estimateId;
    if (estimate.overProjectCount && estimate.policy.onCountExceed === "block") {
      u.mediaBudget.releaseMediaBudgetPrompt(cwd, activeEstimateId);
      throw budgetError(403, "MEDIA_BUDGET_BLOCKED", "项目生成条数超过上限，当前策略禁止放行", activeEstimateId, estimate);
    }
    const decision = u.mediaBudget.getMediaBudgetDecision(cwd, activeEstimateId);
    if (!decision) {
      if (!u.mediaBudget.claimMediaBudgetPrompt(cwd, activeEstimateId)) {
        throw budgetError(409, "MEDIA_BUDGET_CONFIRM_PENDING", "此预算估算已进入确认流程，当前不重复弹出确认", activeEstimateId, estimate);
      }
      throw budgetError(409, "MEDIA_BUDGET_CONFIRM_REQUIRED", "需要确认本次媒体生成条数", activeEstimateId, estimate);
    }
    if (decision.action !== "proceed") {
      u.mediaBudget.clearMediaBudgetDecision(cwd, activeEstimateId);
      u.mediaBudget.releaseMediaBudgetPrompt(cwd, activeEstimateId);
      throw budgetError(409, "MEDIA_BUDGET_CANCELLED", "本次预算确认已取消；如需重试，请调整参数或预算策略后重新估算", activeEstimateId, estimate);
    }
    // ACT: 未勾选的超限镜头不提交，其余已批准行照常放行，对应契约 §8.3「其余镜头可放行」。
    const approved = entries.filter(entry => u.mediaBudget.isMediaBudgetApproved(cwd, activeEstimateId, entry.line, estimate.policy));
    if (!approved.length) throw budgetError(409, "MEDIA_BUDGET_CONFIRM_REQUIRED", "需要确认本次媒体生成条数", activeEstimateId, estimate);
    return {
      tasks: submit(approved),
      blocked: entries.filter(entry => !approved.includes(entry)).map(entry => ({ index: entry.index, shotId: entry.line.shotId })),
    };
  });
  res.json(success(outcome));
});