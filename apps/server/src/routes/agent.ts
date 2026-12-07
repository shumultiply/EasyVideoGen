import { Router } from "express";
import { z } from "zod";
import type { AgentEvent } from "@/agent/runtime/types";
import { validateFields } from "@/lib/middleware";
import u from "@/utils";
import { translateError, translateMessage } from "@/lib/i18n";
import { thinkingLevels } from "@/lib/modelReasoning";
import { getAgentModelConfiguration, restoreThinkingLevel } from "@/agent/runtime/model";
import { assertAgentPromptBudget } from "@/agent/runtime";

const inputSchema = z.object({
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
  // ACT: 无人值守运行目标由界面显式固定，不再从 prompt 正则猜测是否最终成片。
  goal: z.enum(["chat", "finalVideo"]).optional(),
  canvas: z.strictObject({
    // 允许空 id：尚未打开画布时前端仍会带上画布上下文，Agent 可据此调用 addCanvas/getCanvas。
    id: z.string().max(256),
  }).optional(),
  timeline: z.strictObject({ id: z.string().min(1).max(4096), canvasPath: z.string().min(1).max(4096).optional() }).optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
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
  let stream: Extract<ReturnType<typeof u.agent.openAgentStream>, { push: unknown }> | undefined;
  let streamCwd: string | undefined;
  const finished = Promise.withResolvers<void>();
  const write = (event: AgentEvent) => {
    if (res.destroyed || res.writableEnded) return;
    res.write(`${JSON.stringify(event)}\n`);
    // ACT: 被其他窗口接管后主连接只负责把通知送到旧窗口，任务本身继续在后台运行。
    if (event.type === "evicted") res.end();
  };
  // ACT: 断开连接只摘掉当前写入方，任务继续在后台运行；重新接入由 /api/agent/attach 回放并接管事件。
  const close = () => { clearInterval(heartbeat); stream?.detach(write); };
  const stop = () => { controller.abort(new DOMException("已停止生成", "AbortError")); close(); };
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
    controller.signal.throwIfAborted();
    const modelConfiguration = getAgentModelConfiguration(options.providerId, options.modelId, options.thinkingLevel);
    // ACT: 响应头发送前先拦截 prompt 预算，保证 400 可返回；附件正文仍由运行期检查。
    assertAgentPromptBudget(options.prompt, modelConfiguration.model.contextWindow);
    // ACT: 写响应头前原子占用事件流写端；排队请求（streamingBehavior）不占用，避免抢走主回合的 writer。
    if (options.sessionFile && !options.streamingBehavior) {
      const opened = u.agent.openAgentStream(cwd, options.sessionFile, write);
      if (opened.busy) throw Object.assign(new Error("另一窗口正在接收本会话事件，可排队（followUp）或等待其结束"), { status: 409, code: "AGENT_STREAM_BUSY" });
      stream = opened;
    }
    res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    send = (event: AgentEvent) => {
      if (event.type === "error") event = { ...event, message: translateMessage(event.message) };
      if (event.type === "session") options.sessionFile = event.file;
      u.agent.trackAgentEvent(cwd, options.sessionFile, event);
      if (!stream && options.sessionFile && !options.streamingBehavior) {
        const opened = u.agent.openAgentStream(cwd, options.sessionFile, write);
        if (!opened.busy) stream = opened;
      }
      if (stream) stream.push(event); else write(event);
    };
    bridge = canvas ? u.canvas.createCanvasContext(cwd, { ...canvas, tools: [] }, send, reason => controller.abort(reason)) : undefined;
    timelineBridge = timeline ? u.timeline.createTimelineContext(cwd, timeline, send) : undefined;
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
    const event = { type: "error" as const, message: error instanceof Error ? translateError(error) : translateMessage("Agent 运行失败") };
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
    stream?.close();
    if (streamCwd && options.sessionFile && !options.streamingBehavior) u.agent.releaseAgentStream(streamCwd, options.sessionFile);
    unregister();
    finished.resolve();
    if (res.headersSent && !res.writableEnded) res.end();
  }
});
