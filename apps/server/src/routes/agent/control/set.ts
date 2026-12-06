import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { assertCoreCapabilities } from "@/agent/runtime/capabilities";
import { nodesDirectory } from "@/utils/plugins/nodes";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
  runId: z.uuid().optional(),
  unattended: z.boolean(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, sessionFile, runId, unattended } = req.body as z.infer<typeof inputSchema>;
  const { path } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  const control = u.agent.getAgentRunControlBySession(path);
  if (!control) throw Object.assign(new Error("当前会话没有正在运行的任务，无法切换无人值守"), { status: 409, code: "AGENT_CONTROL_UNAVAILABLE" });
  if (runId && runId !== control.runId) throw Object.assign(new Error("当前运行任务已变化，请刷新对话后重试"), { status: 409, code: "AGENT_CONTROL_STALE" });
  // ACT: 运行中 false→true 必须用本轮真实工具与已安装节点重新过核心能力门；失败时先拒绝，不增加授权代次。
  const enabling = unattended && !control.unattended;
  const requiresCoreCapabilities = enabling && control.goal !== "chat";
  if (requiresCoreCapabilities) {
    if (!control.toolNames) {
      throw Object.assign(new Error("当前任务仍在准备工具，暂时无法确认核心制作能力；请稍后再开启无人值守"), { status: 409, code: "AGENT_CORE_CAPABILITY_UNAVAILABLE" });
    }
    await assertCoreCapabilities(control.toolNames.map(name => ({ name })), nodesDirectory);
  }
  u.agent.setAgentRunUnattended(control, unattended);
  if (requiresCoreCapabilities) control.capabilitiesRevision = control.controlRevision;
  res.set("Cache-Control", "no-store").json(success(u.agent.agentRunControlView(control)));
});