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
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
});

// ACT: 去重只在当前 Server 进程内有效，最多保留 500 个任务，超出后清空；键包含会话，重启后最多重复一条通知。
const reportedTaskIds = new Set<string>();

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, message, source, nodeId, taskId, sessionFile } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  if (taskId && !sessionFile) throw Object.assign(new Error("异步节点任务缺少发起会话"), { status: 400 });
  const reportKey = taskId && sessionFile ? `${cwd}\n${sessionFile}\n${taskId}` : undefined;
  if (reportKey && reportedTaskIds.has(reportKey)) return void res.json(success());
  if (reportKey) {
    if (reportedTaskIds.size >= 500) reportedTaskIds.clear();
    reportedTaskIds.add(reportKey);
  }
  try {
    await u.agent.reportWorkspaceError(cwd, message, { source, nodeId, taskId, sessionFile });
  } catch (error) {
    if (reportKey) reportedTaskIds.delete(reportKey);
    throw error;
  }
  res.json(success());
});
