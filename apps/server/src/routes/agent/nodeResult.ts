import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { getMediaTaskSettlementVersion } from "@/utils/media/tasks";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  message: z.string().trim().min(1).max(8000),
  source: z.string().min(1).max(64),
  nodeId: z.string().min(1).max(256).optional(),
  taskId: z.string().min(1).max(128).optional(),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
});

// ACT: 去重由 reportWorkspaceResult 按会话分支内 details.taskId 持久判定（与离线消费者同一规则），
// 不再只靠进程内 Set，服务重启/“消费者先回灌”后也不会给同一 taskId 追加第二条通知。
export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, message, source, nodeId, taskId, sessionFile } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT：节点回传与在线消费者共用“任务 + 结算版本”通知去重；版本以服务端回执为准。
  const settlementVersion = taskId ? getMediaTaskSettlementVersion(taskId) : undefined;
  await u.agent.reportWorkspaceResult(cwd, message, { source, nodeId, taskId, sessionFile, ...(settlementVersion ? { settlementVersion } : {}) });
  res.json(success());
});
