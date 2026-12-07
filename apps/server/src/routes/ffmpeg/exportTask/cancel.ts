import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import u from "@/utils";
import { validationOptions } from "@/lib/i18n";

const bodySchema = z.object({
  directory: z.string().min(1).max(4096),
  exportTaskId: z.uuid(),
}).strict();

export default Router().post("/", validateFields(bodySchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, exportTaskId } = bodySchema.parse(req.body, validationOptions());
  const workspace = await u.workspace.resolveWorkspace(req, directory);
  const task = await u.exportTasks.cancelExportTask(exportTaskId, workspace);
  if (!task) {
    res.status(404).json(error("导出任务不存在或不属于当前工作区"));
    return;
  }
  res.json(success(task));
});
