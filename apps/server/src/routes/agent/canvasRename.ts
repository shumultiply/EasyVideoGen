import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { readBridgeOperation } from "@/agent/runtime/bridgeOps";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  previous: z.string().min(1).max(4096),
  target: z.string().min(1).max(4096),
  /** ACT: Agent 改名自己绑定的画布时带调用方会话；只有这一个可跳过它自身持有的会话锁。 */
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
  opId: z.string().min(1).max(80).optional(),
  executorGeneration: z.number().int().positive().optional(),
  rollback: z.boolean().optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, previous, target, sessionFile, opId, executorGeneration, rollback } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  if (sessionFile) {
    const record = opId ? await readBridgeOperation(cwd, opId) : undefined;
    const from = normalizeCanvasPath(rollback ? target : previous);
    const to = normalizeCanvasPath(rollback ? previous : target);
    if (!record || record.kind !== "canvas" || record.name !== "renameCanvas" || record.status !== "dispatched"
      || record.executorGeneration !== executorGeneration || record.sessionFile !== sessionFile
      || record.sourceCanvasPath !== from || record.canvasPath !== to) {
      throw Object.assign(new Error("画布改名授权已失效，请重新核对"), { status: 409, code: "AGENT_BRIDGE_IDENTITY_MISMATCH" });
    }
  }
  res.json(success(await u.agent.renameAgentCanvasBindings(cwd, previous, target, sessionFile ? { sessionFile } : {})));
});
