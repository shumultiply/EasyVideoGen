import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
  runId: z.uuid(),
  action: z.enum(["pause", "resume"]),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, sessionFile, runId, action } = req.body as z.infer<typeof inputSchema>;
  const { path } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  const active = u.agent.getActiveAgentSession(path);
  // ACT: 暂停/继续只作用于当前活动 run；过期或已停止的 run 不能操作新任务。
  if (!active?.execution || active.runId !== runId || active.signal.aborted) {
    throw Object.assign(new Error("任务已结束或发生变化，请重新打开会话"), { status: 409 });
  }
  active.execution[action]();
  res.set("Cache-Control", "no-store").status(200).json(success(active.execution.state));
});
