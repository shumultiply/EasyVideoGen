import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { validationOptions } from "@/lib/i18n";

const querySchema = z.object({
  directory: z.string().min(1).max(4096),
}).strict();

export default Router().get("/", validateFields(querySchema.shape, "query"), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory } = querySchema.parse(req.query, validationOptions());
  const workspace = await u.workspace.resolveWorkspace(req, directory);
  const task = u.exportTasks.getActiveExportTask(workspace);
  res.set("Cache-Control", "no-store").json(success(task));
});
