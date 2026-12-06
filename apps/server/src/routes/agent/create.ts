import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  // ACT: 新建主 Agent 会话时固定当前画布，后续发送不再跟随用户切换的激活画布。
  canvasId: z.string().min(1).max(4096).optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, canvasId } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  res.json(success(await u.agent.createAgentConversation(cwd, undefined, canvasId ? { id: canvasId } : undefined)));
});
