import { Router } from "express";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { getCanvasExecutorLease, listCanvasExecutorLeases, readUnattendedPreference, type CanvasExecutorLease } from "@/agent/runtime/control";
import { readProductionState } from "@/agent/runtime/productionState";
import { buildProductionRecoveryView, projectProductionRecoveryState } from "@/agent/runtime/recovery";
import { readAgentCanvasBinding } from "@/agent/runtime/sessions";
import { enterProductionExecution, type ProductionEntryResult } from "@/agent/runtime/startupResume";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
  windowId: z.uuid().optional(),
});

export type ResumeExecutorResolution = {
  /** 本次继续制作的真实目标画布（会话绑定/制作记录/唯一租约）。 */
  targetCanvasPath?: string;
  /** 目标画布上确有当前执行代次的就绪租约。 */
  executorAvailable: boolean;
  lease?: CanvasExecutorLease;
};

/**
 * 确定会话继续制作的目标画布：优先制作记录目标，其次会话固定画布绑定；
 * 都没记录时返回 undefined，由租约解析仅在“恰好一条就绪租约”时兜底。
 */
export async function resolveSessionCanvasTarget(cwd: string, sessionFile: string): Promise<string | undefined> {
  try {
    const state = await readProductionState(cwd, sessionFile);
    const records = (state?.productions ?? []).filter(record => record.status !== "archived");
    const active = state?.activeProductionId ? records.find(record => record.productionId === state.activeProductionId) : undefined;
    const record = active ?? [...records].sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
    const raw = record?.canvasPath ?? record?.canvasId ?? record?.checkpoint?.target?.canvasPath ?? record?.checkpoint?.target?.canvasId;
    if (raw) return normalizeCanvasPath(raw);
  } catch {
    // ACT: 制作记录损坏/不可读时交给恢复入口按阻断处理；目标定位退回会话绑定，不在这里伪造可继续。
  }
  try {
    const sessionPath = join(cwd, ".agent/sessions", sessionFile);
    if (!existsSync(sessionPath)) return undefined;
    const history = SessionManager.open(sessionPath, dirname(sessionPath), cwd);
    const binding = readAgentCanvasBinding(history);
    if (binding?.canvasId) return normalizeCanvasPath(binding.canvasId);
  } catch {
    // ACT: 旧会话格式或读取失败不阻断定位；按无目标处理。
  }
  return undefined;
}

/**
 * 按工作区、会话与目标画布查询控制和执行代次租约；目标未挂载时明确返回不可用，
 * 不把事件流在线或别的画布租约当成当前目标执行端。
 */
export async function resolveResumeExecutorLease(input: { cwd: string; sessionFile: string; canvasPath?: string; windowId?: string }): Promise<ResumeExecutorResolution> {
  const targetCanvasPath = input.canvasPath ? normalizeCanvasPath(input.canvasPath) : await resolveSessionCanvasTarget(input.cwd, input.sessionFile);
  if (targetCanvasPath) {
    const lease = getCanvasExecutorLease({ cwd: input.cwd, sessionFile: input.sessionFile, canvasPath: targetCanvasPath, windowId: input.windowId ?? "" });
    return lease ? { targetCanvasPath, executorAvailable: true, lease } : { targetCanvasPath, executorAvailable: false };
  }
  const leases = listCanvasExecutorLeases({ cwd: input.cwd, sessionFile: input.sessionFile, windowId: input.windowId ?? "" });
  if (leases.length === 1) return { targetCanvasPath: leases[0]!.canvasPath, executorAvailable: true, lease: leases[0]! };
  return { executorAvailable: false };
}

/** 目标执行端未挂载时的统一待连接投影：不进入恢复/续跑，也不产生任何新订单。 */
async function waitingForExecutorEntry(cwd: string, sessionFile: string, targetCanvasPath?: string): Promise<ProductionEntryResult> {
  const projection = await projectProductionRecoveryState(cwd, sessionFile).catch(() => undefined);
  const steps = projection?.steps ?? [];
  const view = buildProductionRecoveryView({
    steps,
    runStarted: false,
    ...(projection ? { externalOrders: projection.externalOrders } : {}),
  });
  const reason = targetCanvasPath
    ? `目标画布执行端未挂载（${targetCanvasPath}），继续制作前等待窗口连接`
    : "目标画布执行端未挂载，继续制作前等待窗口连接";
  return {
    status: "waitingExecutor",
    steps,
    view,
    started: false,
    running: false,
    autoContinue: false,
    executionHeld: false,
    recoveryOnly: false,
    recovery: {
      status: "waitingExecutor",
      trigger: "attach",
      recoveryOnly: false,
      executionHeld: false,
      autoContinue: false,
      steps,
      reason,
    },
    ...(projection?.productionId ? { productionId: projection.productionId } : {}),
    reason,
  };
}

/**
 * 继续制作入口：先按目标画布重新查租约；未挂载时返回待连接且不调用恢复入口（供应商调用 0 次），
 * 已挂载时把真实执行端状态传入 enterProductionExecution 一次。
 */
export async function enterResumeProduction(
  cwd: string,
  sessionFile: string,
  options: { canvasPath?: string; windowId?: string; enter?: typeof enterProductionExecution; resolveLease?: typeof resolveResumeExecutorLease } = {},
): Promise<ProductionEntryResult> {
  // ACT: 先区分“没有制作/已完成/已停止/无可恢复步骤”和“真的有待执行端执行的步骤”，
  // 空会话或终态制作不能被报成等待浏览器执行端；只有确实需要执行端的步骤才检查租约。
  const state = await readProductionState(cwd, sessionFile).catch(() => undefined);
  const records = (state?.productions ?? []).filter(record => record.status !== "archived");
  const active = state?.activeProductionId
    ? records.find(record => record.productionId === state.activeProductionId)
    : undefined;
  const record = active ?? [...records].sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
  const steps = record ? Object.values(record.checkpoint?.steps ?? {}) : [];
  const pending = steps.filter(step => step.status === "pending" || step.status === "running");
  // ACT: 完成/停止/自动模式关闭优先于“等执行端”；否则用户会先看到等待执行端，永远看不到真实停止或偏好状态。
  const preference = await readUnattendedPreference(cwd, sessionFile).catch(() => undefined);
  const preferenceOff = !preference || preference.kind !== "ok" || preference.record?.unattended !== true;
  const delivered = Boolean(record && (
    record.status === "archived"
    || record.final?.pass === true || record.final?.capped === true
    || ["passed", "deliveredWithGaps", "cannotDeliverPlayable"].includes(String(record.final?.deliveryStatus ?? ""))
  ));
  const stopped = record?.checkpoint?.stop?.autoresume === false;
  const stateTakesPrecedence = delivered || stopped || preferenceOff;
  const needsExecutor = !stateTakesPrecedence && (steps.some(step => step.status === "waitingExecutor")
    || pending.some(step => step.browserBound === true || step.kind === "bridge" || step.stepId.startsWith("bridge:")));
  const enter = options.enter ?? enterProductionExecution;
  // ACT: 只有确实存在待执行端接回的步骤时才解析执行端租约；无制作记录或无需执行端时直接进入恢复入口，
  // 不额外查询/等待浏览器执行端租约（无记录时也不会误报等待执行端）。
  if (!record || !needsExecutor) return enter(cwd, sessionFile, { trigger: "resume", executorAvailable: false, ...(record ? { productionId: record.productionId } : {}) });
  const resolved = await (options.resolveLease ?? resolveResumeExecutorLease)({
    cwd,
    sessionFile,
    windowId: options.windowId,
    ...(options.canvasPath ? { canvasPath: options.canvasPath } : {}),
  });
  if (!resolved.executorAvailable) return waitingForExecutorEntry(cwd, sessionFile, resolved.targetCanvasPath);
  return enter(cwd, sessionFile, { trigger: "resume", executorAvailable: true, productionId: record.productionId });
}

// ACT: 窗口重开/刷新时即使没有活动事件流也能接回浏览器执行端步骤：走 attach 恢复入口，
// 不抢执行权；ACT: 接回执行端后若制作仍可续跑且没有活动 run，则创建/接回唯一续跑 run，
// 不再只返回状态让前端自行处理。不修改用户停止/偏好，也不传 userContinue。
// ACT: 与其他入口共用 enterProductionExecution；响应保留旧字段并新增 block/view，
// 前端据 status/steps/block/view 展示阻断与修复/重试/对账动作，不以 started/running 判恢复成功。
export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, sessionFile, windowId } = req.body as z.infer<typeof inputSchema>;
  const { directory: cwd } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  const entry = await enterResumeProduction(cwd, sessionFile, { windowId });
  res.status(200).json(success({
    status: entry.status,
    steps: entry.steps,
    started: entry.started,
    running: entry.running,
    view: entry.view,
    ...(entry.block ? { block: entry.block } : {}),
    ...(entry.runId ? { runId: entry.runId } : {}),
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.productionId ? { productionId: entry.productionId } : {}),
    ...(entry.recovery.resumedExecutorSteps?.length ? { resumedExecutorSteps: entry.recovery.resumedExecutorSteps } : {}),
  }));
});
