import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import u from "@/utils";
import { readBridgeOperation } from "@/agent/runtime/bridgeOps";

const inputSchema = z.object({
  directory: z.string().min(1),
  callId: z.uuid(),
  opId: z.string().min(1).max(80),
  canvasPath: z.string().min(1).max(4096).optional(),
  executorGeneration: z.number().int().nonnegative(),
  windowId: z.uuid().optional(),
  executedCanvasPath: z.string().min(1).max(4096).optional(),
  resultCanvasPath: z.string().min(1).max(4096).optional(),
  resultRevision: z.string().min(1).max(128).optional(),
  // ACT: 进入真实副作用前的拒绝/取消为 false；已执行（含业务失败）为 true。
  executed: z.boolean(),
  result: z.json().optional(),
  // ACT: 回执必须能复算登记参数摘要并带上发起主体/运行身份；与账本不一致按身份冲突 409。
  args: z.json().optional(),
  argsHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  sessionFile: z.string().min(1).max(4096).optional(),
  rootSessionFile: z.string().min(1).max(4096).optional(),
  runId: z.string().min(1).max(500).optional(),
  error: z.string().min(1).max(8000).optional(),
  cancelled: z.boolean().optional(),
  unavailable: z.boolean().optional(),
  // ACT: 执行端的结算分类；notExecuted=写前拒绝/未下发，reconcileRequired=已发出但无法确认是否落盘。
  disposition: z.enum(["executed", "notExecuted", "reconcileRequired"]).optional(),
});

// ACT: 回执必先校验工作区/目标、操作身份、下发代次与见证摘要并持久结算，之后才返回成功；
// 陈旧代次/冲突 409 保留晚到证据，未知 opId 404，结构无效 400，范围外 403，落盘失败交给统一错误处理（500）。
export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const body = req.body as z.infer<typeof inputSchema>;
  const { directory, callId, opId, canvasPath, executedCanvasPath, resultCanvasPath, result, ...witness } = body;
  if (opId !== callId) throw Object.assign(new Error("画布回执的操作身份与传输标识不一致"), { status: 400, code: "AGENT_BRIDGE_OP_IDENTITY_INVALID" });
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 执行端回报的落点路径必须仍在工作区内；字符串归一化本身不授予访问权。
  for (const path of [canvasPath, executedCanvasPath, resultCanvasPath]) {
    if (path) await u.workspaceFile.resolveWorkspacePath(cwd, path);
  }
  const { outcome } = await u.canvas.settleCanvasCall(cwd, callId, {
    ...witness,
    ...(canvasPath ? { canvasPath } : {}),
    ...(executedCanvasPath ? { executedCanvasPath } : {}),
    ...(resultCanvasPath ? { resultCanvasPath } : {}),
    ...(body.args !== undefined ? { args: body.args } : {}),
    ...(Object.hasOwn(body, "result") ? { result } : {}),
  });
  if (outcome === "unknownOperation") return res.status(404).json(error("画布调用不存在或已结束", { code: outcome }, 404));
  // ACT: 可接受的结算（含写前拒绝与待核对）返回 200；只有身份/代次/目标/证据冲突是 409。
  if (outcome === "reconcileConflict" || outcome === "staleGeneration" || outcome === "identityMismatch" || outcome === "targetMismatch" || outcome === "invalidWitness") {
    return res.status(409).json(error("画布回执与登记的操作身份/目标/执行代次不一致，已保留晚到证据待核对", { code: outcome }, 409));
  }
  let canvasId: string | undefined;
  if (outcome === "confirmed" || outcome === "duplicate") {
    try {
      const record = await readBridgeOperation(cwd, callId);
      const sessionFile = record?.sessionFile ?? body.sessionFile;
      if (sessionFile && record?.status === "completed" && record.executed !== false && !record.error) {
        if (record.name === "addCanvas" || record.name === "switchCanvas") canvasId = (await u.agent.readSessionCanvasBinding(cwd, sessionFile))?.canvasId;
      }
    } catch (error) { console.warn("[agent] 更新会话画布绑定失败", error); }
  }
  res.json(success({ outcome, ...(canvasId ? { canvasId } : {}) }));
});
