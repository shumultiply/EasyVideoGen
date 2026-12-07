import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { validationOptions } from "@/lib/i18n";
import { preflightTimelineExport, startTimelineExportRun } from "@/routes/ffmpeg/execute";
import { readTimelineExportContract } from "@/utils/media/timelineExport";

const bodySchema = z.object({
  directory: z.string().min(1).max(4096),
  taskId: z.uuid(),
}).strict();

export default Router().post("/", validateFields(bodySchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, taskId } = bodySchema.parse(req.body, validationOptions());
  const workspace = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 重试读取当前时间轴快照重新导出；先挡掉已在运行的导出，实际进度与错误由任务表回读。
  if (u.exportTasks.getActiveExportTask(workspace)) {
    throw Object.assign(new Error("该工作区已有导出任务正在运行"), { status: 409, code: "EXPORT_BUSY" });
  }
  // ACT: 重试必须使用用户点击的那条任务；缺 taskId 时不猜同工作区最近失败任务，避免重试到另一张画布。
  const failed = u.exportTasks.getExportTask(taskId, workspace);
  if (!failed || failed.status !== "failed") {
    throw Object.assign(new Error("找不到可重试的失败导出任务，请刷新任务列表后重试"), { status: 404, code: "EXPORT_TASK_NOT_FOUND" });
  }
  // ACT: 只认失败任务保存的完整导出合同；旧任务缺少合同、画布归属或交付合同，都拒绝重试。
  const contract = readTimelineExportContract(failed.result?.contract);
  if (!contract?.canvasPath) {
    throw Object.assign(new Error("上次导出缺少画布归属或完整合同，无法安全重试；请回到时间轴面板重新导出"), { status: 400, code: "EXPORT_CONTRACT_MISSING" });
  }
  if (contract.agentExport === true && !contract.delivery) {
    throw Object.assign(new Error("上次 Agent 导出没有保存交付合同，无法重试；请重新核验 shot、声音和字幕后导出"), { status: 400, code: "EXPORT_DELIVERY_CONTRACT_MISSING" });
  }
  // ACT: 旧任务没有记录批准过哪些缺失片段；不能沿用 allowMissing 全量放行，
  // 强制回到缺失确认，避免重试顺带跳过后来新增的缺失片段。
  const safeContract = contract.allowMissing && !contract.approvedMissingAssets?.length
    ? { ...contract, allowMissing: false }
    : contract;
  // ACT: 重试与 Agent 导出共用 preflight；必须先完成最终计划与唯一一次交付核验，再登记任务并返回 started。
  const run = await preflightTimelineExport(workspace, safeContract);
  void startTimelineExportRun(run).catch(error => console.warn("[导出任务] 重试失败：", error));
  res.json(success({ started: true }));
});