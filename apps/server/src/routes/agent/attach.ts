import { Router } from "express";
import { z } from "zod";
import { confirmProductionExecutorOnline, enterProductionExecution, productionEntryErrorData } from "@/agent/runtime/startupResume";
import { createAgentStreamSink, deliverAgentStreamResume, writeProductionEntry } from "@/agent/runtime/streamAccess";
import { backfillMediaTaskNoticesForSession } from "@/agent/runtime/sessions";
import { getCanvasExecutorLease, listCanvasExecutorLeases, type CanvasExecutorLease } from "@/agent/runtime/control";
import { resolveSessionCanvasTarget } from "@/routes/agent/resume";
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
  // ACT: 快照里已经落下的消息不再回放；after 是快照返回的 streamOffset。
  after: z.number().int().nonnegative().optional(),
  expectedRunId: z.uuid().optional(),
  windowId: z.uuid().optional(),
});

export type AttachExecutorLease = {
  executorAvailable: boolean;
  canvasPath?: string;
  lease?: CanvasExecutorLease;
};

/**
 * attach 按规范目录、会话与目标画布查询真实执行租约：
 * 指定目标画布时只认该画布租约；未指定时只有该会话恰好一条就绪租约才视为在线，否则暂停生产。
 */
export function resolveAttachExecutorLease(input: { cwd: string; sessionFile: string; canvasPath?: string; windowId?: string }): AttachExecutorLease {
  if (input.canvasPath) {
    const lease = getCanvasExecutorLease({ cwd: input.cwd, sessionFile: input.sessionFile, canvasPath: input.canvasPath, windowId: input.windowId ?? "" });
    return lease ? { executorAvailable: true, canvasPath: input.canvasPath, lease } : { executorAvailable: false, canvasPath: input.canvasPath };
  }
  const leases = listCanvasExecutorLeases({ cwd: input.cwd, sessionFile: input.sessionFile, windowId: input.windowId ?? "" });
  if (leases.length === 1) return { executorAvailable: true, canvasPath: leases[0]!.canvasPath, lease: leases[0]! };
  return { executorAvailable: false };
}

/**
 * attach 执行端门：进入生产执行时传入真实租约，缺失时以 executorAvailable=false 保留流并暂停生产；
 * 实际画布就绪后按执行代次只恢复一次；仅订阅事件流不会触发任何导演写或恢复。
 */
export class AttachExecutorGate {
  private readonly cwd: string;
  private readonly sessionFile: string;
  private readonly canvasPath?: string;
  private readonly windowId?: string;
  private lastResumeGeneration: number | undefined;
  private resumeCountValue = 0;

  constructor(input: { cwd: string; sessionFile: string; canvasPath?: string; windowId?: string }) {
    this.cwd = input.cwd;
    this.sessionFile = input.sessionFile;
    this.canvasPath = input.canvasPath;
    this.windowId = input.windowId;
  }

  get executorAvailable() {
    return resolveAttachExecutorLease({ cwd: this.cwd, sessionFile: this.sessionFile, windowId: this.windowId, ...(this.canvasPath ? { canvasPath: this.canvasPath } : {}) }).executorAvailable;
  }

  get resumeCount() {
    return this.resumeCountValue;
  }

  /** 以真实租约进入生产执行；缺失租约时明确传 false，由恢复入口暂停生产。 */
  enter<R>(enter: (options: { executorAvailable: boolean; lease?: CanvasExecutorLease }) => Promise<R>): Promise<R> {
    const resolved = resolveAttachExecutorLease({ cwd: this.cwd, sessionFile: this.sessionFile, windowId: this.windowId, ...(this.canvasPath ? { canvasPath: this.canvasPath } : {}) });
    return enter(resolved.lease ? { executorAvailable: resolved.executorAvailable, lease: resolved.lease } : { executorAvailable: resolved.executorAvailable });
  }

  /** 实际画布就绪后只恢复一次：同一执行代次重复调用不重复恢复；未就绪时不恢复。 */
  async resumeWhenReady<R>(resume: (lease: CanvasExecutorLease) => Promise<R>): Promise<{ resumed: boolean; result?: R }> {
    const resolved = resolveAttachExecutorLease({ cwd: this.cwd, sessionFile: this.sessionFile, windowId: this.windowId, ...(this.canvasPath ? { canvasPath: this.canvasPath } : {}) });
    if (!resolved.executorAvailable || !resolved.lease) return { resumed: false };
    if (this.lastResumeGeneration === resolved.lease.executorGeneration) return { resumed: false };
    this.lastResumeGeneration = resolved.lease.executorGeneration;
    this.resumeCountValue += 1;
    return { resumed: true, result: await resume(resolved.lease) };
  }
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
  // ACT: 先原子取得接入资格，再做任何对账/撤销。此前先判忙、再异步对账、最后才占写端的窗口里，
  // 另一连接可能已经接入并下发，随后的撤销会把它仍在执行的操作误标待核对。资格期间不设 writer/executor，
  // 不会下发或接收实时事件；其它接入者与浏览器写端申请都会被拒绝。
  const lease = u.agent.beginAgentStreamLease(cwd, sessionFile);
  if (!lease.ok) {
    res.status(409).json(error("该对话已在其他窗口接收事件，请关闭重复窗口后重试", { code: "AGENT_STREAM_BUSY" }, 409));
    return;
  }
  // ACT: sink 的派发资格绑定本次接入租约 token；被接管后旧 sink 的 emit/release 立刻失效。
  const sink = createAgentStreamSink(res, () => u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token));
  // ACT: 接入对账期间断线也要立即释放本次资格；否则这个会话之后的所有接入都会被 409 挡住。
  let closed = res.destroyed || res.writableEnded;
  res.once("close", () => { closed = true; });
  const hadWriter = u.agent.hasAgentStreamWriter(cwd, sessionFile);
  let leaseHeld = true;
  try {
    // ACT: 同一请求只调用一次统一入口：执行端上线对账 → 恢复 → 确保唯一续跑 run → 统一投影。
    // 执行端是否在线必须来自按规范目录、会话与目标画布查询的真实租约；缺失时保留事件流并暂停生产。
    // 目标画布优先取制作记录，其次会话固定画布绑定；多画布时不能只靠“唯一租约”兜底。
    const targetCanvasPath = await resolveSessionCanvasTarget(cwd, sessionFile);
    const executorGate = new AttachExecutorGate({ cwd, sessionFile, windowId, ...(targetCanvasPath ? { canvasPath: targetCanvasPath } : {}) });
    if (closed) return;
    if (!matchesRun()) return rejectChangedRun();
    let entry = await executorGate.enter(({ executorAvailable }) => enterProductionExecution(cwd, sessionFile, {
      trigger: "attach",
      executorAvailable,
      ...(targetCanvasPath ? { canvasId: targetCanvasPath } : {}),
      // ACT: 取得资格前本来没有写端（也没有后台续跑缓冲写端）才撤销旧操作；资格期间没人能占写端。
      revokePreviousExecutor: !hadWriter,
    }));
    // ACT: 对账期间已经断线（租约被 close 释放）或已被其它接入取代时不再继续撤销/授代次。
    if (closed || !u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token)) return;
    // ACT: 对账完成后才真正上线；本次接入租约 token 跟随整条连接，断开时随 detach 一起释放。
    if (!matchesRun()) return rejectChangedRun();
    const attached = u.agent.attachAgentStream(cwd, sessionFile, sink.write, after ?? 0, lease.token, () => !closed && u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token));
    if (!attached) {
      // ACT: 409 也带结构化投影；前端按 status/block/view 展示阻断或可执行的修复/对账动作。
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
    // ACT: 窗口已真正接在事件流上；只有真实租约在线才恢复等待执行端步骤，同一执行代次只恢复一次。
    // 写端已经在缓冲，confirm 期间的新事件（含 done）不会抢在回放前写出或提前结束连接。
    if (executorGate.executorAvailable) {
      const resumed = await executorGate.resumeWhenReady(async () => confirmProductionExecutorOnline(cwd, sessionFile, entry, () => !closed && u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token)));
      if (resumed.result) entry = resumed.result;
    }
    if (closed || !u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token)) return;
    writeProductionEntry(entry, sink.emit);
    await deliverAgentStreamResume({
      cwd, sessionFile, replay: attached.replay, emit: sink.emit,
      isCurrent: () => !closed && u.agent.isAgentStreamLeaseCurrent(cwd, sessionFile, lease.token),
    });
    sink.release();
    u.agent.enableAgentStreamDispatch(cwd, sessionFile, lease.token);
    // ACT: 活动 run 重新 attach 时补发已认领但节点未回传的终态回执；按 taskId+结算版本幂等。
    if (!closed) await backfillMediaTaskNoticesForSession(cwd, sessionFile);
    sink.heartbeat();
  } finally {
    if (leaseHeld) u.agent.endAgentStreamLease(cwd, sessionFile, lease.token);
  }
});
