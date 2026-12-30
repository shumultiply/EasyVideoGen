import { Router } from "express";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { getCanvasExecutorLease, listCanvasExecutorLeases, type CanvasExecutorLease } from "@/agent/runtime/control";
import { raiseOwnerEpoch, revokeBridgeExecutor } from "@/agent/runtime/bridgeOps";
import { settleRevokedCanvasCalls } from "@/agent/bridge/canvas";
import { settleRevokedTimelineCalls } from "@/agent/bridge/timeline";
import { readProductionState } from "@/agent/runtime/productionState";
import { buildProductionRecoveryView, projectProductionRecoveryState } from "@/agent/runtime/recovery";
import { readAgentCanvasBinding } from "@/agent/runtime/sessions";
import { confirmProductionExecutorOnline, enterProductionExecution, productionEntryErrorData, type ProductionEntryResult } from "@/agent/runtime/startupResume";
import { createAgentStreamSink, deliverAgentStreamResume, writeProductionEntry } from "@/agent/runtime/streamAccess";
import { validateFields } from "@/lib/middleware";
import { error } from "@/lib/responseFormat";
import u from "@/utils";
import { bridgeProtocolVersion } from "@easyvideogen/node-shared/agentBridgeProtocol";

// ACT: 客户端协议门：旧客户端遇到新桥接事件无法正确执行/回执，必须明确要求刷新或升级，不能静默降级执行。
const currentClientProtocol = bridgeProtocolVersion;

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
  clientProtocol: z.number().int().optional(),
  after: z.number().int().nonnegative().optional(),
  expectedRunId: z.uuid().optional(),
  windowId: z.uuid().optional(),
});

export type TakeoverPreparation = {
  /** 本次接管的真实目标画布（制作记录目标/会话绑定/唯一租约）。 */
  targetCanvasPath?: string;
  /** 目标画布上确有当前执行代次的就绪租约；false 时不得启动/恢复制作。 */
  executorAvailable: boolean;
  lease?: CanvasExecutorLease;
  /** 目标人工接管代次；无目标时保持 undefined。 */
  ownerEpoch?: number;
  /** 本次撤销的旧执行端已下发操作数（旧票已转待核对）。 */
  revokedDispatchCount: number;
};

/** 确定会话接管目标画布：制作记录目标优先，其次会话固定画布绑定。 */
export async function resolveTakeoverCanvasTarget(cwd: string, sessionFile: string): Promise<string | undefined> {
  try {
    const state = await readProductionState(cwd, sessionFile);
    const records = (state?.productions ?? []).filter(record => record.status !== "archived");
    const active = state?.activeProductionId ? records.find(record => record.productionId === state.activeProductionId) : undefined;
    const record = active ?? [...records].sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
    const raw = record?.canvasPath ?? record?.canvasId ?? record?.checkpoint?.target?.canvasPath ?? record?.checkpoint?.target?.canvasId;
    if (raw) return normalizeCanvasPath(raw);
  } catch {
    // ACT: 制作记录损坏由恢复入口阻断；目标定位退回会话绑定，不伪造可继续。
  }
  try {
    const sessionPath = join(cwd, ".agent/sessions", sessionFile);
    if (!existsSync(sessionPath)) return undefined;
    const history = SessionManager.open(sessionPath, dirname(sessionPath), cwd);
    const binding = readAgentCanvasBinding(history);
    if (binding?.canvasId) return normalizeCanvasPath(binding.canvasId);
  } catch {
    // ACT: 旧会话格式或读取失败不阻断接管本身。
  }
  return undefined;
}

/**
 * 接管前只读准备：确定目标画布并查询控制租约，不改动旧执行端、租约或写端。
 * ACT: 准备失败时原窗口必须还能正常执行；撤销旧代次与提升接管代次放到 commitTakeoverExecution。
 */
export async function prepareTakeoverExecution(cwd: string, sessionFile: string, options: { canvasPath?: string; windowId?: string } = {}): Promise<TakeoverPreparation> {
  let targetCanvasPath = options.canvasPath ? normalizeCanvasPath(options.canvasPath) : await resolveTakeoverCanvasTarget(cwd, sessionFile);
  let resolved: { executorAvailable: boolean; lease?: CanvasExecutorLease };
  if (targetCanvasPath) {
    const lease = getCanvasExecutorLease({ cwd, sessionFile, canvasPath: targetCanvasPath, windowId: options.windowId ?? "" });
    resolved = lease ? { executorAvailable: true, lease } : { executorAvailable: false };
  } else {
    const leases = listCanvasExecutorLeases({ cwd, sessionFile, windowId: options.windowId ?? "" });
    // ACT: 无制作记录/会话绑定时，唯一就绪租约即本次接管目标；目标必须落定并同样递增接管代次，
    // 否则会进入恢复却让旧 ownerEpoch 凭据继续有效。
    const lease = leases.length === 1 ? leases[0] : undefined;
    const leaseCanvasPath = lease ? normalizeCanvasPath(lease.canvasPath) : undefined;
    if (lease && leaseCanvasPath) {
      targetCanvasPath = leaseCanvasPath;
      resolved = { executorAvailable: true, lease };
    } else {
      resolved = { executorAvailable: false };
    }
  }
  return {
    ...(targetCanvasPath ? { targetCanvasPath } : {}),
    ...resolved,
    revokedDispatchCount: 0,
  };
}

/**
 * 提交接管时的破坏性步骤：一次撤销该会话的画布与时间轴旧代次（旧票转待核对并结束等待者），
 * 再对目标递增人工接管代次，并回收旧 run 的绑定运行时与操作者令牌。
 * ACT: 调用方必须已完成只读准备并确认租约仍归本次接管；此步失败时若尚未切换接入租约，原窗口仍可继续。
 */
export async function commitTakeoverExecution(cwd: string, sessionFile: string, prepared: TakeoverPreparation): Promise<TakeoverPreparation> {
  // ACT: 一次撤销两种操作，避免画布已撤销而时间轴撤销失败留下部分状态。
  const revoked = await revokeBridgeExecutor(cwd, { sessionFile });
  settleRevokedCanvasCalls(revoked, sessionFile);
  settleRevokedTimelineCalls(revoked, sessionFile);
  if (revoked.some(record => record.name === "nodeTools" && record.status === "reconcileRequired")) {
    u.agent.markAgentRunReconcileRequired(u.agent.getAgentRunControlByDirectorySession(cwd, sessionFile), "接管时有节点操作无法确认执行结果，请先核对在途订单再继续");
  }
  // ACT: 目标人工接管代次增 1，旧导出凭据/旧作业票按 ownerEpoch 失效。
  const ownerEpoch = prepared.targetCanvasPath ? await raiseOwnerEpoch(cwd, { canvasPath: prepared.targetCanvasPath }) : undefined;
  return {
    ...prepared,
    ...(ownerEpoch !== undefined ? { ownerEpoch } : {}),
    revokedDispatchCount: revoked.length,
  };
}

/** 目标执行端未挂载时的待连接投影：接管可成立，但不进入恢复/续跑，也不产生新投递。 */
async function waitingForExecutorEntry(cwd: string, sessionFile: string, targetCanvasPath?: string): Promise<ProductionEntryResult> {
  const projection = await projectProductionRecoveryState(cwd, sessionFile).catch(() => undefined);
  const steps = projection?.steps ?? [];
  const view = buildProductionRecoveryView({
    steps,
    runStarted: false,
    ...(projection ? { externalOrders: projection.externalOrders } : {}),
  });
  const reason = targetCanvasPath
    ? `目标画布执行端未挂载（${targetCanvasPath}），接管后等待窗口连接再恢复制作`
    : "目标画布执行端未挂载，接管后等待窗口连接再恢复制作";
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
 * 接管后的制作入口：只有目标执行端就绪时才进入恢复/续跑一次；无执行器时只返回待连接，
 * 不在接管流程里派发节点调用或创建续跑 run。
 */
export async function enterTakeoverProduction(
  cwd: string,
  sessionFile: string,
  prepared: Pick<TakeoverPreparation, "executorAvailable" | "targetCanvasPath">,
  options: { enter?: typeof enterProductionExecution } = {},
): Promise<ProductionEntryResult> {
  if (!prepared.executorAvailable) return waitingForExecutorEntry(cwd, sessionFile, prepared.targetCanvasPath);
  const enter = options.enter ?? enterProductionExecution;
  return enter(cwd, sessionFile, {
    trigger: "takeover",
    executorAvailable: true,
    revokePreviousExecutor: false,
    ...(prepared.targetCanvasPath ? { canvasId: prepared.targetCanvasPath } : {}),
  });
}

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, sessionFile, after, clientProtocol, expectedRunId, windowId } = req.body as z.infer<typeof inputSchema>;
  if (clientProtocol !== currentClientProtocol) {
    res.status(426).json(error("客户端协议版本不兼容，请刷新页面或升级客户端后重试", { code: "CLIENT_PROTOCOL_UNSUPPORTED", currentProtocol: currentClientProtocol }, 426));
    return;
  }
  const { directory: cwd } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  const matchesRun = () => u.agent.matchesAgentStreamRun(cwd, sessionFile, expectedRunId);
  const rejectChangedRun = () => {
    res.status(409).json(error("该对话已进入另一轮，请重新读取会话", { code: "AGENT_STREAM_CHANGED" }, 409));
  };
  if (!matchesRun()) return rejectChangedRun();
  // ACT: 手动接管先预约资格，不替换旧租约/写端：只读准备期间原窗口仍可执行，失败直接丢弃预约。
  const lease = u.agent.beginAgentStreamTakeover(cwd, sessionFile);
  if (!lease.ok) {
    res.status(409).json(error("该对话正在被其他窗口接入，请稍后重试", { code: "AGENT_STREAM_BUSY" }, 409));
    return;
  }
  // ACT: sink 的派发资格绑定本次接入租约 token；接管提交前只持有预约，提交后即旧 sink 失效。
  const sink = createAgentStreamSink(res, () => u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token)
    || u.agent.isAgentStreamTakeoverCurrent(cwd, sessionFile, lease.token));
  // ACT: 准备期间断线也立即释放本次预约，不能把会话卡在无人可接管的暂停态。
  let closed = res.destroyed || res.writableEnded;
  res.once("close", () => { closed = true; });
  let leaseHeld = true;
  try {
    if (closed) return;
    // ACT: 只读准备，不触碰旧窗口；无执行器时接管成立但不启动续跑 run、不恢复/派发制作步骤。
    const prepared = await prepareTakeoverExecution(cwd, sessionFile, { windowId });
    if (closed || !u.agent.isAgentStreamTakeoverCurrent(cwd, sessionFile, lease.token)) return;
    // ACT: 撤销旧代次等破坏性步骤发生在租约切换之前：这一步失败就取消预约，原窗口继续正常执行。
    // 画布与时间轴用同一次 revokeBridgeExecutor 撤销，不会留下部分撤销。
    await u.agent.waitAgentStreamDispatch(cwd, sessionFile);
    if (closed || !u.agent.isAgentStreamTakeoverCurrent(cwd, sessionFile, lease.token)) return;
    if (!matchesRun()) return rejectChangedRun();
    const committed = await commitTakeoverExecution(cwd, sessionFile, prepared);
    if (closed || !u.agent.isAgentStreamTakeoverCurrent(cwd, sessionFile, lease.token)) return;
    // ACT: 至此才提交接管：切换租约 token（旧 sink 立即失去派发资格），摘旧 writer 并通知它转为只读跟随。
    if (!u.agent.commitAgentStreamTakeover(cwd, sessionFile, lease.token)) {
      res.status(409).json(error("该对话的执行端已变化，请重新接入", { code: "AGENT_STREAM_BUSY" }, 409));
      return;
    }
    const previous = u.agent.evictAgentStreamWriter(cwd, sessionFile);
    if (previous) {
      try { previous({ type: "evicted" }); } catch { /* 旧连接已断，忽略通知失败 */ }
    }
    const ready = await prepareTakeoverExecution(cwd, sessionFile, { canvasPath: committed.targetCanvasPath, windowId });
    if (closed || !u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token)) return;
    let entry = await enterTakeoverProduction(cwd, sessionFile, ready);
    if (closed || !u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token)) return;
    if (!matchesRun()) return rejectChangedRun();
    const attached = u.agent.takeoverAgentStream(cwd, sessionFile, sink.write, after ?? 0, lease.token, () => !closed && u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token));
    if (!attached) {
      res.status(409).json(error("当前对话没有正在运行的任务", productionEntryErrorData(entry)));
      return;
    }
    if ("busy" in attached) {
      res.status(409).json(error("该对话已在其他窗口接收事件，请关闭重复窗口后重试", { code: "AGENT_STREAM_BUSY" }, 409));
      return;
    }
    sink.attach({
      detach() {
        const detached = attached.detach();
        u.agent.endAgentStreamLease(cwd, sessionFile, lease.token);
        if (detached) u.agent.markAgentStreamExecutorOffline(cwd, sessionFile, attached.runId, "浏览器执行端断开，依赖浏览器的步骤等待窗口接回");
      },
    });
    leaseHeld = false;
    // ACT: 只有实际目标执行端就绪才把等待步骤接回并刷新投影；无执行器接管不确认执行端在线。
    if (ready.executorAvailable && (!ready.targetCanvasPath || getCanvasExecutorLease({ cwd, sessionFile, canvasPath: ready.targetCanvasPath, windowId: windowId ?? "" }))) {
      entry = await confirmProductionExecutorOnline(cwd, sessionFile, entry, () => !closed && u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token));
    }
    if (closed || !u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token)) return;
    // ACT: 与 attach 共用的有序交付：恢复状态 → 待恢复调用 → 回放 → 缓冲 → 实时。
    writeProductionEntry(entry, sink.emit);
    await deliverAgentStreamResume({
      cwd, sessionFile, replay: attached.replay, emit: sink.emit,
      isCurrent: () => !closed && u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token),
    });
    sink.release();
    u.agent.enableAgentStreamDispatch(cwd, sessionFile, lease.token);
    sink.heartbeat();
  } finally {
    if (leaseHeld) u.agent.endAgentStreamLease(cwd, sessionFile, lease.token);
  }
});
