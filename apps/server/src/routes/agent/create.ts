import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  // ACT: 新建主 Agent 会话时固定当前画布，后续发送不再跟随用户切换的激活画布。
  canvasId: z.string().min(1).max(4096).optional(),
  /** ACT: 首页预建独立画布的任务；把画布归属锁定标记持久化到会话。 */
  taskCanvas: z.boolean().optional(),
  /** ACT: 首页提交的幂等标识；同一标识返回同一对画布与会话，重试不会重复创建。 */
  submissionId: z.string().min(1).max(128).optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, canvasId, taskCanvas, submissionId } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  const conversation = submissionId
    ? await u.agent.createAgentConversationForSubmission(cwd, submissionId, canvasId ? { canvasId } : {})
    : await u.agent.createAgentConversation(cwd, undefined, canvasId ? { id: canvasId } : undefined, taskCanvas === true);
  res.json(success(conversation));
});
