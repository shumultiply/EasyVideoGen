import { Router } from "express";
import { resolve } from "node:path";
import { z } from "zod";
import type { AgentEvent } from "@/agent/runtime/types";
import { validateFields } from "@/lib/middleware";
import { error } from "@/lib/responseFormat";
import u from "@/utils";
import { translateError, translateMessage } from "@/lib/i18n";
import { thinkingLevels } from "@/lib/modelReasoning";
import { getAgentModelConfiguration, restoreThinkingLevel } from "@/agent/runtime/model";
import { assertAgentPromptBudget } from "@/agent/runtime";
import { bridgeProtocolVersion } from "@easyvideogen/node-shared/agentBridgeProtocol";
import { videoSettingsSchema } from "@easyvideogen/node-shared/videoSettings";

const currentClientProtocol = bridgeProtocolVersion;

/** ACT: 用户手动停止只中止当前运行并结束待答提问队列；停止后旧提问不能再被无人值守自动回答。 */
export function stopAgentRun(controller: AbortController, questions?: { dispose(): void }) {
  controller.abort(new DOMException("已停止生成", "AbortError"));
  questions?.dispose();
}

const inputSchema = z.object({
  // ACT: 客户端协议版本；旧页面不发送该字段时按不兼容处理，要求刷新/升级后再发起写入。
  clientProtocol: z.number().int().optional(),
  prompt: z.string().trim(), directory: z.string().min(1),
  runId: z.uuid().optional(),
  expectedRunId: z.uuid().optional(),
  attachments: u.agent.agentAttachmentsSchema.optional(),
  mentions: u.agent.agentMentionsSchema.optional(),
  providerId: z.string().min(1), modelId: z.string().min(1),
  thinkingLevel: z.enum(thinkingLevels).optional(),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
  resendFrom: z.string().min(1).max(128).optional(),
  streamingBehavior: z.enum(["steer", "followUp"]).optional(),
  unattended: z.boolean().optional(),
  // ACT: 显式请求意图；系统恢复/自动续接不得冒充用户继续。普通新消息也不再自动解除用户停止。
  clientIntent: z.enum(["user", "systemRecovery", "resume"]).optional(),
  // ACT: 无人值守运行目标由界面显式固定，不再从 prompt 正则猜测是否最终成片。
  goal: z.enum(["chat", "finalVideo"]).optional(),
  /** ACT: 本次是首页预建独立画布的任务；画布归属由程序锁定，模型工具不能另建/切换。 */
  taskCanvas: z.boolean().optional(),
  /** ACT: 首页提交的幂等标识；同一 submissionId 已受理时不再重复启动。 */
  submissionId: z.string().min(1).max(128).optional(),
  videoSettings: videoSettingsSchema.optional(),
  // ACT: 客户端已见的权威视频设置版本；继续/更新之后携带旧版本的补充消息不能覆盖制作记录锁定的设置。
  videoSettingsRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  canvas: z.strictObject({
    // 允许空 id：尚未打开画布时前端仍会带上画布上下文，Agent 可据此调用 addCanvas/getCanvas。
    id: z.string().max(256),
  }).optional(),
  timeline: z.strictObject({ id: z.string().min(1).max(4096), canvasPath: z.string().min(1).max(4096).optional() }).optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  // ACT: 协议协商（与 attach/takeover 同一契约）：服务端事件已写 bridgeProtocolVersion，旧客户端不能理解新的
  // 目标/代次/回执语义，必须在启动前返回 426 明确要求刷新或升级，不能继续执行写操作。
  if (req.body.clientProtocol !== currentClientProtocol) {
    res.status(426).json(error("客户端协议版本不兼容，请刷新页面或升级客户端后重试", { code: "CLIENT_PROTOCOL_UNSUPPORTED", currentProtocol: currentClientProtocol }, 426));
    return;
  }
  const { directory, canvas, timeline, runId = crypto.randomUUID(), ...options } = req.body as z.infer<typeof inputSchema>;
  // ACT: 客户端的档位来自会话持久化状态（恢复通知路径不经过前端档位列表自愈），目录变化后
  // 可能已失效；按陈旧状态处理回落模型默认档，与 A2A、队友协作的恢复逻辑一致。
  options.thinkingLevel = restoreThinkingLevel(options.providerId, options.modelId, options.thinkingLevel);
  if (options.streamingBehavior && !options.expectedRunId) {
    throw Object.assign(new Error("排队或引导需要指定当前任务标识，请刷新对话后重试"), { status: 400 });
  }
  const controller = new AbortController();
  let bridge: ReturnType<typeof u.canvas.createCanvasContext> | undefined;
  let timelineBridge: ReturnType<typeof u.timeline.createTimelineContext> | undefined;
  let questions: ReturnType<typeof u.question.createQuestionContext> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let send: ((event: AgentEvent) => void) | undefined;
  let unregister = () => {};
  let clearPreparingIntent = () => {};
  let stream: Extract<ReturnType<typeof u.agent.openAgentStream>, { push: unknown }> | undefined;
  let streamCwd: string | undefined;
  const finished = Promise.withResolvers<void>();
  const write = (event: AgentEvent) => {
    if (res.destroyed || res.writableEnded) return;
    res.write(`${JSON.stringify(event)}\n`);
    // ACT: 被其他窗口接管后主连接只负责把通知送到旧窗口，任务本身继续在后台运行。
    if (event.type === "evicted") res.end();
  };
  // ACT: 写端断开或释放即浏览器执行端离线：把依赖浏览器的步骤挂起为 waitingExecutor，窗口接回由 attach/启动恢复接回。
  // 失败只告警，不改变“断线不杀任务、后台继续运行”的现有连接语义。
  const markExecutorOffline = (reason: string) => {
    const workspace = streamCwd;
    const file = options.sessionFile;
    if (!workspace || !file || options.streamingBehavior || !res.headersSent) return;
    // 另一个窗口已经接管写端时不算执行端离线，避免把可执行步骤误挂起。
    if (u.agent.isAgentStreamBusy(workspace, file)) return;
    // ACT: 迟到的旧连接清理必须对应当前控制对象；新 run 已接管会话时不能把它的制作状态改成离线。
    const control = u.agent.getAgentRunControlByDirectorySession(workspace, file);
    if (control && control.runId !== runId) return;
    u.agent.markAgentStreamExecutorOffline(workspace, file, runId, reason);
  };
  // ACT: 断开连接只摘掉当前写入方，任务继续在后台运行；重新接入由 /api/agent/attach 回放并接管事件。
  const close = () => {
    clearInterval(heartbeat);
    // ACT: 只有仍是当前写端的连接才对应“浏览器执行端离线”；被接管后迟到的 close 不能改新连接的制作状态。
    const detached = stream ? stream.detach(write) : true;
    if (detached) markExecutorOffline("写端断开：浏览器执行端离线，依赖浏览器的步骤等待窗口接回");
  };
  // ACT: 用户停止只中止运行，不立刻摘掉写端；否则前端把断流当成掉线自动续流，表现为“停止按钮停不掉”。
  const stop = () => { stopAgentRun(controller, questions); };
  res.once("close", close);
  req.once("aborted", close);
  req.socket.once("close", close);
  try {
    if (req.aborted || res.destroyed || req.socket.destroyed) close();
    controller.signal.throwIfAborted();
    const workspace = u.workspace.resolveWorkspace(req, directory);
    const run = { runId, directory: workspace.then(cwd => cwd, () => undefined), abort: stop, finished: finished.promise };
    unregister = u.agent.registerAgentRun(run);
    const cwd = await workspace;
    streamCwd = cwd;
    // ACT: 持久受理回执是幂等凭据：同一 submissionId 已接收过就拒绝重复启动，客户端据此接流而不重发。
    if (options.submissionId && options.sessionFile && !options.streamingBehavior) {
      const state = await u.agent.readSubmissionAcceptance(cwd, options.sessionFile, options.submissionId);
      if (state !== "notAccepted") {
        res.status(409).json(error(state === "accepted" ? "这条消息已经被接收，请勿重复发送" : "暂时无法确认消息是否已经受理，请重新检查", { code: state === "accepted" ? "AGENT_SUBMISSION_ALREADY_ACCEPTED" : "AGENT_SUBMISSION_UNKNOWN" }, 409));
        return;
      }
    }
    controller.signal.throwIfAborted();
    // ACT: 尽早登记准备态意图，把“发送后、control 创建前”的切换窗口压到最小；
    // 启动窗口内的 control/set 只能写意图，运行结束后无论成败都在 finally 清理。
    // ACT: 首条消息没有 sessionFile 时也要登记（按 runId 暂存），session 事件到达后迁移到真实会话路径。
    if (!options.streamingBehavior) {
      try {
        const sessionPath = options.sessionFile
          ? (await u.workspaceFile.resolveWorkspacePath(cwd, `.agent/sessions/${options.sessionFile}`)).path
          : undefined;
        clearPreparingIntent = u.agent.registerAgentRunPreparingIntent({
          ...(sessionPath ? { sessionPath } : {}),
          ...(options.sessionFile ? { sessionId: options.sessionFile } : {}),
          runId,
          unattended: options.unattended === true,
        });
      } catch (error) {
        // ACT: 准备态意图只是启动窗口优化；路径解析失败不改变原流程，让 run 报真实错误，这里只留日志。
        console.warn(`[agent] 登记无人值守准备态意图失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const modelConfiguration = getAgentModelConfiguration(options.providerId, options.modelId, options.thinkingLevel);
    // ACT: 响应头发送前先拦截 prompt 预算，保证 400 可返回；附件正文仍由运行期检查。
    assertAgentPromptBudget(options.prompt, modelConfiguration.model.contextWindow);
    // ACT: 写响应头前原子占用事件流写端；排队请求（streamingBehavior）不占用，避免抢走主回合的 writer。
    if (options.sessionFile && !options.streamingBehavior) {
      const opened = u.agent.openAgentStream(cwd, options.sessionFile, write, { background: res.destroyed || res.writableEnded, runId, isWriterCurrent: () => !res.destroyed && !res.writableEnded });
      if (opened.busy) throw Object.assign(new Error("另一窗口正在接收本会话事件，可排队（followUp）或等待其结束"), { status: 409, code: "AGENT_STREAM_BUSY" });
      stream = opened;
    }
    res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    send = (event: AgentEvent) => {
      if (event.type === "error") event = { ...event, message: translateMessage(event.message) };
      if (event.type === "session") {
        options.sessionFile = event.file;
        // ACT: 首条消息的临时准备态意图迁移到真实会话路径；随后 control/set 才能按 sessionFile 找到它。
        void u.agent.migrateAgentRunPreparingIntent(runId, resolve(cwd, ".agent/sessions", event.file));
      }
      u.agent.trackAgentEvent(cwd, options.sessionFile, event);
      if (!stream && options.sessionFile && !options.streamingBehavior) {
        const opened = u.agent.openAgentStream(cwd, options.sessionFile, write, { background: res.destroyed || res.writableEnded, runId, isWriterCurrent: () => !res.destroyed && !res.writableEnded });
        if (!opened.busy) stream = opened;
      }
      if (stream) stream.push(event); else write(event);
    };
    // ACT: 首轮尚无有效画布时前端省略 canvas 目标；仍建立空目标桥，Agent 才能用 addCanvas 真正新建并回写绑定。
    bridge = u.canvas.createCanvasContext(cwd, { ...(canvas ?? { id: "" }), tools: [] }, send, reason => controller.abort(reason), {
      // ACT: 判的是“当前是否有活的事件写端”，不是发起 run 时的 res；窗口接管/刷新后新窗口仍算在线。
      isExecutorOnline: () => {
        const file = options.sessionFile;
        return (file ? u.agent.isAgentStreamBusy(cwd, file) : false) || (!res.destroyed && !res.writableEnded);
      },
      // ACT: 实时读取，不缓存启动布尔值；用户中途开关无人值守立即影响离线等待策略。
      isUnattended: () => {
        const control = options.sessionFile ? u.agent.getAgentRunControlByDirectorySession(cwd, options.sessionFile) : undefined;
        return Boolean(control && control.runId === runId && control.unattended);
      },
      // ACT: 节点生成经画布桥下发时带上发起 run 的会话归属，节点入口才能与 Agent 直连共用同一授权次序。
      sessionFile: () => options.sessionFile,
      runId,
    });
    timelineBridge = timeline ? u.timeline.createTimelineContext(cwd, timeline, send, {
      isExecutorOnline: () => {
        const file = options.sessionFile;
        return (file ? u.agent.isAgentStreamBusy(cwd, file) : false) || (!res.destroyed && !res.writableEnded);
      },
      isUnattended: () => {
        const control = options.sessionFile ? u.agent.getAgentRunControlByDirectorySession(cwd, options.sessionFile) : undefined;
        return Boolean(control && control.runId === runId && control.unattended);
      },
      // ACT: 时间轴写回执要带 run/会话归属，接管时按同一 opId 查询和核对。
      sessionFile: () => options.sessionFile,
      runId,
    }) : undefined;
    // ACT: 控制对象由 run 在拿到真实会话路径后创建并绑定；此处不固化启动时的布尔快照。
    questions = u.question.createQuestionContext(cwd, send, () => options.sessionFile);
    heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write("\n");
    }, 20000);
    await u.agent.run({ ...options, runId, cwd, canvas: bridge?.context, timeline: timelineBridge?.context, question: questions.context, signal: controller.signal, onCancel: stop }, send);
    // ACT: 排队请求只确认 accepted；其 HTTP 收尾不是复用会话流的回合终态。
    if (!options.streamingBehavior) send({ type: "done" });
  } catch (error) {
    if (!res.headersSent) throw error;
    // ACT: 用户停止走 abort 路径，属预期流程不记日志；连接断开不再中止任务，因此这里只记录真实失败。
    // 完整堆栈在高频重试下刷屏无益，错误详情已经由 error 事件发给前端。
    if (!controller.signal.aborted) {
      console.error(`[agent] 运行失败: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
    }
    // ACT: 业务错误码/数据交给前端做可恢复处理（画布绑定冲突要同步权威目标），日志与消息文本不变。
    const failure = error as { code?: unknown; data?: unknown } | null;
    let event: Extract<AgentEvent, { type: "error" }> = {
      type: "error" as const,
      message: error instanceof Error ? translateError(error) : translateMessage("Agent 运行失败"),
      ...(typeof failure?.code === "string" ? { code: failure.code } : {}),
      ...(failure?.data && typeof failure.data === "object" && !Array.isArray(failure.data) ? { data: failure.data as Record<string, unknown> } : {}),
    };
    if (!options.streamingBehavior && streamCwd && options.sessionFile) {
      try { event = await u.agent.persistAgentDiagnostic(streamCwd, options.sessionFile, event) as typeof event; }
      catch (recordError) { console.error("[agent] 保存运行失败记录失败", recordError); }
    }
    if (options.streamingBehavior) write(event);
    else send?.(event);
  } finally {
    clearInterval(heartbeat);
    res.off("close", close);
    req.off("aborted", close);
    req.socket.off("close", close);
    bridge?.dispose();
    timelineBridge?.dispose();
    questions?.dispose();
    const closedCurrentWriter = stream ? stream.close() : true;
    if (streamCwd && options.sessionFile && !options.streamingBehavior) u.agent.releaseAgentStream(streamCwd, options.sessionFile, runId);
    // ACT: 本轮结束释放写端；没有其他窗口在线时把依赖浏览器的步骤标为等待执行端，重启/接回后继续。
    if (closedCurrentWriter) markExecutorOffline("写端释放：本轮结束且没有其他窗口接回，依赖浏览器的步骤等待窗口接回");
    clearPreparingIntent();
    unregister();
    finished.resolve();
    if (res.headersSent && !res.writableEnded) res.end();
  }
});
