import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { inspectTimelineDelivery } from "@/routes/ffmpeg/execute";
import { deliveryContractSchema, filterDeliveryIssues } from "@/utils/media/deliveryCheck";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  canvasPath: z.string().min(1).max(4096),
  expectedTimelineRevision: z.string().min(1).max(4096).optional(),
  /** 可选交付合同；用于对当前画布快照做一次只读交付核验。 */
  delivery: deliveryContractSchema.optional(),
  /** 可选 finding 过滤：只返回该 code 的问题，供面板逐条复检。 */
  code: z.string().trim().min(1).max(128).optional(),
});

/**
 * 交付 finding 定向复检：读画布快照构建导出计划并只做交付核验，不渲染、不写盘。
 * 不传 delivery 时没有可核验的合同，返回空 issues（面板总是带当前合同调用）。
 */
export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const input = inputSchema.parse(req.body);
  const cwd = await u.workspace.resolveWorkspace(req, input.directory);
  const result = await inspectTimelineDelivery(cwd, {
    canvasPath: input.canvasPath,
    ...(input.expectedTimelineRevision ? { expectedTimelineRevision: input.expectedTimelineRevision } : {}),
    ...(input.delivery ? { delivery: input.delivery } : {}),
  });
  res.json(success({
    issues: filterDeliveryIssues(result.validation?.issues ?? [], input.code),
    checkedAt: new Date().toISOString(),
  }));
});
