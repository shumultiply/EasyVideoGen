import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { getMediaTaskRecord, getMediaTaskSettlementVersion, recordMediaTaskNodeError } from "@/utils/media/tasks";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  message: z.string().trim().min(1).max(8000),
  source: z.string().min(1).max(64),
  nodeId: z.string().min(1).max(256).optional(),
  taskId: z.string().min(1).max(128).optional(),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
});

// ACT: 去重由 reportWorkspaceError 按会话分支内 details.taskId 持久判定（与离线消费者同一规则），
// 不再只靠进程内 Set；同步错误没有 taskId 时保持原有行为。
export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, message, source, nodeId, taskId, sessionFile } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 节点侧失败回传可能只带 taskId（nodeAi/showNodeError 没有会话上下文）。凡有 taskId 都读取任务归属：
  // 缺字段时补齐；显式 sessionFile 与任务归属冲突时拒绝，不能把错误投递到别的会话。
  let resolvedSessionFile = sessionFile;
  let settlementVersion: number | undefined;
  if (taskId) {
    const task = getMediaTaskRecord(taskId, cwd);
    if (task) {
      const taskSessionFile = task.sessionFile ?? undefined;
      if (taskSessionFile && resolvedSessionFile && resolvedSessionFile !== taskSessionFile) {
        throw Object.assign(new Error("节点错误回传的会话与任务归属不一致，已拒绝"), { status: 400, code: "AGENT_NODE_ERROR_SESSION_MISMATCH" });
      }
      // ACT: 手动节点任务 origin=node 且没有发起会话。会话路径不可用不代表错误可以丢：
      // 先把原因持久化到任务行（任务中心与节点刷新都从这里读），再只投递到确实存在的发起会话。
      if (!taskSessionFile) recordMediaTaskNodeError(cwd, taskId, message);
      resolvedSessionFile = taskSessionFile ?? resolvedSessionFile;
      settlementVersion = getMediaTaskSettlementVersion(taskId);
    } else if (!resolvedSessionFile) {
      // ACT: 只有既没有会话、也没有任务行（同步提交前失败且无归属）才拒绝，其他情况都保留错误证据。
      throw Object.assign(new Error("异步节点任务在任务账本中不存在，且回传没有可用的发起会话"), { status: 400 });
    }
  }
  if (resolvedSessionFile) {
    await u.agent.reportWorkspaceError(cwd, message, { source, nodeId, taskId, sessionFile: resolvedSessionFile, ...(settlementVersion ? { settlementVersion } : {}) });
  }
  res.json(success());
});
