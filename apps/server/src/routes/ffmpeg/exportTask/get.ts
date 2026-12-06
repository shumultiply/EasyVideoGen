import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import u from "@/utils";
import { validationOptions } from "@/lib/i18n";

const querySchema = z.object({
  directory: z.string().min(1).max(4096),
  exportTaskId: z.uuid(),
}).strict();

export default Router().get("/", validateFields(querySchema.shape, "query"), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, exportTaskId } = querySchema.parse(req.query, validationOptions());
  const workspace = await u.workspace.resolveWorkspace(req, directory);
  const task = u.exportTasks.getExportTask(exportTaskId, workspace);
  if (!task) {
    res.status(404).json(error("导出任务不存在或不属于当前工作区"));
    return;
  }
  res.set("Cache-Control", "no-store").json(success(task));
});
