import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  message: z.string().trim().min(1).max(8000),
  source: z.string().min(1).max(64),
  nodeId: z.string().min(1).max(256).optional(),
  taskId: z.string().min(1).max(128).optional(),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
});

const reportedTaskIds = new Set<string>();

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, message, source, nodeId, taskId, sessionFile } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  const reportKey = taskId ? `${cwd}\n${sessionFile}\n${taskId}` : undefined;
  if (reportKey && reportedTaskIds.has(reportKey)) return void res.json(success());
  if (reportKey) {
    if (reportedTaskIds.size >= 500) reportedTaskIds.clear();
    reportedTaskIds.add(reportKey);
  }
  try {
    await u.agent.reportWorkspaceResult(cwd, message, { source, nodeId, taskId, sessionFile });
  } catch (error) {
    if (reportKey) reportedTaskIds.delete(reportKey);
    throw error;
  }
  res.json(success());
});
