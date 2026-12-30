import { z } from "zod";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { lstat, mkdir, readFile, readdir, realpath } from "@easyvideogen/file";
import { calculateContextTokens, estimateTokens, getLastAssistantUsage, parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, FileEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { AgentEvent, AgentMention, AgentMessageDelivery, AgentPeerMessage, AgentQueue, AgentQueuedMessage, AgentSubAgent, AgentTaskNotice, AgentToolCall } from "@/agent/runtime/types";
import { mediaSummary } from "@/agent/runtime/mediaStatus";
import { agentMentionsSchema } from "@/agent/runtime/mentions";
import conf from "@/utils/conf";
import { providerSchema, getModelLimits } from "@/utils/ai";
import { lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { getReadableFileMimeType } from "@/lib/documentFormats";
import { thinkingLevels } from "@/lib/modelReasoning";
import { translateMessage } from "@/lib/i18n";
import { isCanvasWriteOperation, isTimelineWriteOperation } from "@easyvideogen/node-shared/agentBridgeProtocol";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { isCanvasCallPossiblyApplied, isPendingCanvasCall, dispatchCanvasCall, reconcileCanvasCallsWithReceipts } from "@/agent/bridge/canvas";
import { isPendingTimelineCall, isTimelineCallPossiblyApplied, dispatchTimelineCall, reconcileTimelineCallsWithReceipts } from "@/agent/bridge/timeline";
import { isPendingQuestion } from "@/agent/bridge/question";
import type { VideoSettings } from "@easyvideogen/node-shared/videoSettings";
import { describeNodeError } from "@easyvideogen/node-shared/nodeErrorAdvice";
import { forgetAgentRunInput, getAgentRunControlBySession, agentRunControlView } from "@/agent/runtime/control";
import { readProductionProgress, readProductionState, renameProductionCanvasTargets, markProductionExecutorUnavailable, recordMediaTaskSettlement, recordProductionGap, recordStartedMediaTask, updateProductionState, workspaceMediaAssetPath } from "@/agent/runtime/productionState";
import { claimMediaTaskCompletions, confirmMediaTaskClaims, getMediaTask, listMediaTaskCompletionWorkspaces, listUnnotifiedMediaTaskCompletions, markMediaTaskCompletionNotified, onMediaTaskSettled, onMediaTaskStarted, releaseMediaTaskClaims, takeMediaTaskPendingForTool, type MediaTaskCompletion, type MediaTaskSettledEvent } from "@/utils/media/tasks";
import { isDiagnostic, recordDiagnostic, restoreReplyCheckpoints } from "./journal";
import { attachmentVisibilityForMessage, collectImageOffloadState, collectImageSentState, mediaContentPartIndices } from "@/agent/runtime/imageAttachments";
import type { DiagnosticEvent } from "./journal";
import type { ExecutionGate } from "./execution";

export const agentAttachmentsSchema = z
  .array(
    z.strictObject({
      name: z.string().min(1).max(255),
      path: z.string().min(1).max(4096),
      mimeType: z.string().min(1).max(128),
      // ACT: 发送时的真实注入状态，供刷新后区分“用户已上传”和“当前模型上下文可见/已截断”。
      imageSent: z.boolean().optional(),
      imagePlanned: z.boolean().optional(),
      imageInput: z.enum(["supported", "unknown"]).optional(),
      contentTruncated: z.boolean().optional(),
      contentInjectedChars: z.number().int().nonnegative().optional(),
    }).refine(attachment => /^(?:(image|video)\/[a-zA-Z0-9.+-]+|text\/plain)$/.test(attachment.mimeType)
      || !!getReadableFileMimeType(attachment.path, attachment.mimeType), "不支持此附件格式")
      .transform(attachment => ({ ...attachment, mimeType: getReadableFileMimeType(attachment.path, attachment.mimeType) ?? attachment.mimeType }))
  )
  .max(20);

export const agentUserMessageSchema = z.object({
  messageId: z.string(), content: z.string(), attachments: agentAttachmentsSchema, mentions: agentMentionsSchema.optional(),
  queueId: z.uuid().optional(),
  delivery: z.object({ mode: z.enum(["steer", "followUp"]), taskMessageId: z.string().min(1) }).optional(),
});

export function getAgentUserMessage(history: SessionManager, messageId: string) {
  const entry = history.getBranch().findLast(entry => entry.type === "custom"
    && ["easyvideogenAttachments", "easyvideogenUserMessage"].includes(entry.customType)
    && (entry.data as { messageId?: string } | null)?.messageId === messageId);
  const parsed = agentUserMessageSchema.safeParse(entry?.type === "custom" ? entry.data : undefined);
  return parsed.success ? parsed.data : undefined;
}

export function getAgentTaskId(entry?: SessionEntry) {
  if (!entry) return undefined;
  if ((entry.type === "message" && entry.message.role === "user") || (entry.type === "custom" && entry.customType === "easyvideogenDeletedUser")) return entry.id;
  if (entry.type === "custom_message" && entry.customType === "agentMessage") {
    const details = entry.details as AgentPeerMessage | undefined;
    if (details?.startsTurn) return details.id;
  }
  return undefined;
}

export type ActiveAgentSession = {
  runId: string;
  signal: AbortSignal;
  queueRevision: number;
  history: SessionManager; session?: AgentSession; send: (event: AgentEvent) => void;
  entryOffset: number; tools: Map<string, AgentToolCall>;
  waitingForAgent?: string;
  execution?: ExecutionGate;
  forgetQueuedMessage?: (message: UserMessage) => void;
  abort(): Promise<void>;
};
/** ACT: 最近一次自动压缩的只读摘要与统计；只投影给界面，不进入模型上下文，也不改动原始历史。 */
export type AgentContextCompaction = {
  summary: string;
  tokensBefore: number;
  createdAt: string;
  firstKeptEntryId?: string;
  compactedMessages: number;
  compactedAttachments: number;
  count: number;
};
type SessionMessage = {
  id: string; entryId: string; role: "user" | "assistant" | "system"; content: string; replyTo?: string; error?: string;
  streaming?: boolean;
  queueId?: string;
  attachments?: (z.infer<typeof agentAttachmentsSchema>[number] & { visible?: boolean; offloaded?: boolean })[]; attachmentsVisible?: boolean; report?: { file: string; name: string };
  /** ACT: 该条已不在当前模型上下文（被最近一次压缩移出）；原始历史仍保留用于查看与核对。 */
  compacted?: boolean;
  /** ACT: 附件随所属消息被压缩出上下文，区别于请求预算导致的“已移出本轮”。 */
  attachmentsCompacted?: boolean;
  agentMessage?: Omit<AgentPeerMessage, "id" | "content">;
  /** ACT: 任务完成通知投影；只用于 UI 展示与定位，不并入模型上下文。 */
  taskNotice?: AgentTaskNotice;
  mentions?: AgentMention[];
  delivery?: AgentMessageDelivery;
  /** ACT: 诊断来源标识随投影保留；前端据此只折叠已解决的派生恢复告警，原始持久事件不删除。 */
  blockId?: string;
  parts: ({ id: string; type: "text" | "thinking"; content: string; collapsed?: boolean } | { id: string; type: "tool"; tool: AgentToolCall })[];
};
// ACT: 复用正在运行的 SDK 会话，文件锁仍由 run 持有；多进程部署时需共享会话所有权。
const activeSessions = new Map<string, ActiveAgentSession>();
const queuedMessageIds = new WeakMap<object, string>();
const sessionKey = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
type ActiveAgentRun = {
  runId: string; directory: Promise<string | undefined>;
  abort(): void; finished: Promise<void>;
};
// ACT: 请求进入时即登记，停止操作也覆盖工作区授权和 SDK 初始化期间；进程退出后不恢复任务。
const activeRuns = new Map<string, ActiveAgentRun>();
// ACT: 子 run 与所属根 run 的归属；根停止时要按这条归属中止全部后代后续工作。
const runRoots = new Map<string, string>();

export function registerAgentRun(run: ActiveAgentRun) {
  if (activeRuns.has(run.runId)) throw Object.assign(new Error("Agent 请求标识已存在"), { status: 409 });
  activeRuns.set(run.runId, run);
  return () => {
    activeRuns.delete(run.runId);
    runRoots.delete(run.runId);
  };
}

/** 登记子 run 与根 run 的归属（子 run 共享父 control，根 runId 即 control.runId）。 */
export function linkAgentRunRoot(runId: string, rootRunId: string) {
  if (!runId || !rootRunId || runId === rootRunId) return;
  runRoots.set(runId, rootRunId);
}

export async function stopAgentRuns(cwd: string, runIds: string[]) {
  const directory = sessionKey(cwd);
  const targets = new Set(runIds);
  // ACT: 用户停止根制作时级联中止全部后代 run；父已停止后，已排队/在途的子任务不得继续提交。
  for (const [runId, rootRunId] of runRoots) {
    if (targets.has(rootRunId)) targets.add(runId);
  }
  await Promise.all([...targets].map(async runId => {
    const run = activeRuns.get(runId);
    if (!run) return;
    const path = await run.directory;
    if (!path || sessionKey(path) !== directory || activeRuns.get(runId) !== run) return;
    run.abort();
    await run.finished;
  }));
}

/**
 * 只发出中止信号，不等待工具退出。停止接口用它把「已请求停止」与「执行已退出」拆成两个独立结果，
 * 避免工具长耗时把停止请求拖到超时（工具退出会另行广播 done/stop 事件）。
 */
export async function abortAgentRuns(cwd: string, runIds: string[]) {
  const directory = sessionKey(cwd);
  const targets = new Set(runIds);
  for (const [runId, rootRunId] of runRoots) {
    if (targets.has(rootRunId)) targets.add(runId);
  }
  await Promise.all([...targets].map(async runId => {
    const run = activeRuns.get(runId);
    if (!run) return;
    const path = await run.directory;
    if (!path || sessionKey(path) !== directory || activeRuns.get(runId) !== run) return;
    run.abort();
  }));
}

export function getActiveAgentSession(path: string) {
  return activeSessions.get(sessionKey(path));
}

export function getQueuedMessageId(message: object) {
  let id = queuedMessageIds.get(message);
  if (!id) { id = crypto.randomUUID(); queuedMessageIds.set(message, id); }
  return id;
}

export function getAgentQueue(active?: ActiveAgentSession): AgentQueue {
  const queue = active?.session?.agent.getQueuedMessages();
  const readMessages = (messages: NonNullable<typeof queue>["steering"] = []): AgentQueuedMessage[] => messages.flatMap(message => {
    if (message.role !== "user") return [];
    const content = typeof message.content === "string" ? message.content : getToolResultText(message.content);
    return [{ id: getQueuedMessageId(message), content }];
  });
  return {
    runId: active?.runId ?? "", revision: active ? ++active.queueRevision : 0,
    steering: readMessages(queue?.steering), followUp: readMessages(queue?.followUp),
  };
}

function getPendingAgentMessage(path: string, runId: string, messageId: string) {
  const active = getActiveAgentSession(path);
  if (!active?.session || active.runId !== runId || active.signal.aborted) {
    throw Object.assign(new Error("当前回复已结束或正在停止，请刷新对话后重试"), { status: 409 });
  }
  const queue = active.session.agent.getQueuedMessages();
  const message = [...queue.steering, ...queue.followUp].find(message => message.role === "user" && getQueuedMessageId(message) === messageId);
  if (!message || message.role !== "user") {
    throw Object.assign(new Error("这条消息已开始处理或已被取回，请刷新队列后重试"), { status: 409 });
  }
  return { active, session: active.session, message };
}

export function takeAgentQueuedMessage(path: string, runId: string, messageId: string) {
  const { active, session, message } = getPendingAgentMessage(path, runId, messageId);
  // ACT: 按真实队列对象同步取回，已被 SDK 取走但尚未显示的消息也不能再次编辑。
  const mode = session.removeQueuedMessage(message);
  if (!mode) {
    throw Object.assign(new Error("这条消息已开始处理或已被取回，请刷新队列后重试"), { status: 409 });
  }
  active.forgetQueuedMessage?.(message);
  // ACT: 只有真实取回成功后才作废这条消息的待处理身份；失败路径在 removeQueuedMessage 之前已抛出。
  forgetAgentRunInput(getAgentRunControlBySession(path), messageId);
  const content = typeof message.content === "string" ? message.content : getToolResultText(message.content);
  return { message: { id: messageId, content, mode }, queue: getAgentQueue(active) };
}

export function steerAgentQueuedMessage(path: string, runId: string, messageId: string) {
  const { active, session, message } = getPendingAgentMessage(path, runId, messageId);
  if (!session.steerQueuedMessage(message)) {
    throw Object.assign(new Error("这条消息已开始处理或已被取回，请刷新队列后重试"), { status: 409 });
  }
  const content = typeof message.content === "string" ? message.content : getToolResultText(message.content);
  return { message: { id: messageId, content, mode: "steer" as const }, queue: getAgentQueue(active) };
}

export function hasPendingAgentQuestion(active: ActiveAgentSession, visited = new Set<ActiveAgentSession>()): boolean {
  if (visited.has(active)) return false;
  visited.add(active);
  const tools = [...active.tools.values()];
  if (tools.some(tool => tool.status === "running" && tool.question)) return true;
  const path = active.history.getSessionFile()!;
  const peer = active.waitingForAgent && getActiveAgentSession(resolve(dirname(path), active.waitingForAgent));
  if (peer && hasPendingAgentQuestion(peer, visited)) return true;
  if (!tools.some(tool => tool.name === "subAgent" && tool.status === "running")) return false;
  return active.history.getEntries().some(entry => {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenSubAgent") return false;
    const file = (entry.data as AgentSubAgent | undefined)?.file;
    if (!file || !/^[\w-]+\.jsonl$/.test(file)) return false;
    const child = getActiveAgentSession(resolve(dirname(path), file));
    return !!child && getParentSessionFile(child.history) === basename(path) && hasPendingAgentQuestion(child, visited);
  });
}

export function trackAgentEvent(cwd: string, file: string | undefined, event: AgentEvent) {
  if (!file || event.type !== "question") return;
  const active = getActiveAgentSession(resolve(cwd, ".agent/sessions", file));
  const tool = active?.tools.get(event.toolCallId);
  if (tool) tool.question = {
    callId: event.callId, title: event.title, question: event.question, options: event.options,
    fields: event.fields, level: event.level, requestId: event.requestId, impact: event.impact,
    freeText: event.freeText, defaultValue: event.defaultValue, timeoutMs: event.timeoutMs, deadline: event.deadline,
  };
}

export function registerAgentSession(path: string, active: ActiveAgentSession) {
  const key = sessionKey(path);
  activeSessions.set(key, active);
  return () => { if (activeSessions.get(key) === active) activeSessions.delete(key); };
}

type AgentEventStream = {
  runId?: string;
  events: AgentEvent[];
  writer?: (event: AgentEvent) => void;
  /**
   * ACT: 写端身份。true=真实浏览器执行端；false=后台续跑 run 的缓冲写端（零浏览器）；
   * undefined=热更新前已有的旧写端，按浏览器执行端处理。只有浏览器执行端在线才算执行端可用。
   */
  executor?: boolean;
  dispatchReady?: boolean;
  isWriterCurrent?: () => boolean;
  dispatchChain?: Promise<void>;
  /** 单调递增的写入序号；快照用它标记已落下的增量，续接只回放序号更大的事件。 */
  sequence: number;
  eventSequences: WeakMap<AgentEvent, number>;
};
// ACT: 断线不杀任务：本轮事件留一份内存缓冲，页面刷新或切换后重新接入即可续上。
// 文本和工具事件按块合并；每次重试使用独立块，失败尝试也保留供回放核对。
// 多进程部署时这份缓冲需要跨进程共享，当前按单进程设计。
const agentStreams = new Map<string, AgentEventStream>();

// ACT: 执行端可用性只看真实浏览器写端；启动续跑 run 在零浏览器时也占着缓冲写端，
// 不能因此把执行端误判在线（否则 attach 被 409 挡住、浏览器步骤也不落 waitingExecutor）。
export function isAgentStreamBusy(cwd: string, file: string) {
  const stream = agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)));
  return Boolean(stream?.writer && stream.executor !== false);
}

/** 事件流是否已有写端（含后台 run 的缓冲写端）；快照判断能否重新申请写操作执行权用。 */
export function hasAgentStreamWriter(cwd: string, file: string) {
  const stream = agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)));
  return Boolean(stream?.writer);
}

/**
 * ACT: 按会话 key 跨 stream 生命周期保存接入租约：同一时刻只允许一个 token 持有者。
 * stream 可能尚未创建或被删除重建，租约不随它消失；拿写端必须带当前 token。
 */
const agentStreamLeases = new Map<string, { token: string; online: boolean }>();
// ACT: 手动接管的两阶段预约：准备期间不换掉旧租约/写端，准备失败直接丢弃预约，原窗口继续执行；
// 只有确认可以接手后才提交为正式租约。预约期间普通接入与其它接管都被拒绝。
const agentStreamTakeovers = new Map<string, { token: string; previousToken?: string }>();

/**
 * ACT: attach 与 takeover 在做任何撤销/恢复之前先原子取得接入资格。
 * 只占租约、不设 writer，因此对账期间不会下发或接收实时事件。
 */
export function beginAgentStreamLease(cwd: string, file: string) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  if (agentStreamTakeovers.has(key)) return { ok: false as const };
  const existing = agentStreamLeases.get(key);
  if (existing) return { ok: false as const };
  const stream = agentStreams.get(key);
  if (stream?.writer && !isBackgroundStreamWriter(stream)) return { ok: false as const };
  const token = crypto.randomUUID();
  agentStreamLeases.set(key, { token, online: false });
  return { ok: true as const, token };
}

/** ACT: 当前接入租约是否仍属于这个 token；旧连接据此在接管后立即失去派发资格。 */
export function isAgentStreamLeaseCurrent(cwd: string, file: string, token: string) {
  return agentStreamLeases.get(sessionKey(resolve(cwd, ".agent/sessions", file)))?.token === token;
}

/**
 * 手动接管可以抢已上线的旧窗口租约，也可以接管尚未走过 attach 的主消息流写端（没有租约）。
 * 另一个窗口正在对账的接入（online=false）仍不能被抢走。
 */
export function beginAgentStreamTakeover(cwd: string, file: string) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  if (agentStreamTakeovers.has(key)) return { ok: false as const };
  const current = agentStreamLeases.get(key);
  if (current && !current.online) return { ok: false as const };
  const token = crypto.randomUUID();
  agentStreamTakeovers.set(key, { token, ...(current ? { previousToken: current.token } : {}) });
  return { ok: true as const, token };
}

export function isAgentStreamTakeoverCurrent(cwd: string, file: string, token: string) {
  return agentStreamTakeovers.get(sessionKey(resolve(cwd, ".agent/sessions", file)))?.token === token;
}

/** 提交接管：旧租约仍是预约时的那个 token 才更换；成功后旧窗口的 isCurrent 立即变为 false。 */
export function commitAgentStreamTakeover(cwd: string, file: string, token: string) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  const reservation = agentStreamTakeovers.get(key);
  if (!reservation || reservation.token !== token) return false;
  const current = agentStreamLeases.get(key);
  if (reservation.previousToken !== undefined) {
    if (current && current.token !== reservation.previousToken) return false;
  } else if (current) {
    // 预约期间被别的租约占上（正常被 beginAgentStreamLease 的预约检查挡住）就不能提交。
    return false;
  }
  agentStreamLeases.set(key, { token, online: false });
  agentStreamTakeovers.delete(key);
  return true;
}

/** 只有 token 等于当前租约才释放；旧请求迟到的 finally 不能清掉后来者的资格。 */
export function endAgentStreamLease(cwd: string, file: string, token: string) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  if (agentStreamLeases.get(key)?.token === token) agentStreamLeases.delete(key);
  else if (agentStreamTakeovers.get(key)?.token === token) {
    agentStreamTakeovers.delete(key);
    const stream = agentStreams.get(key);
    if (stream?.dispatchReady && stream.writer) schedulePendingBridgeWrites(cwd, file, stream);
  }
}

/** takeover 拿到租约后立即摘掉旧 writer，让旧窗口从此刻起收不到新事件（随后再发给它 evicted）。 */
export function evictAgentStreamWriter(cwd: string, file: string) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  const stream = agentStreams.get(key);
  if (!stream?.writer) return undefined;
  const previous = stream.writer;
  stream.writer = undefined;
  stream.executor = undefined;
  stream.dispatchReady = false;
  return previous;
}

/** 仅有后台 run 的缓冲写端、没有浏览器执行端在线。 */
function isBackgroundStreamWriter(stream: AgentEventStream) {
  return Boolean(stream.writer) && stream.executor === false;
}

function appendStreamEvent(events: AgentEvent[], event: AgentEvent): AgentEvent {
  if (event.type === "retry") {
    // ACT: 失败尝试保留在回放中，供核对与继续。
    events.push(event);
    return event;
  }
  if (event.type !== "text" && event.type !== "thinking" && event.type !== "tool") { events.push(event); return event; }
  const index = events.findIndex(item => "blockId" in item && item.blockId === event.blockId);
  if (event.type === "tool") {
    // 与前端一致：后到的工具事件只更新同一个工具，参数来自首次调用，状态与结果来自最新一次。
    const previous = index < 0 ? undefined : events[index];
    if (previous?.type !== "tool") {
      events.push(event);
      return event;
    }
    const merged = { ...previous, tool: { ...previous.tool, ...event.tool } };
    events[index] = merged;
    return merged;
  }
  const previous = index < 0 ? undefined : events[index];
  const prior = previous?.type === "text" || previous?.type === "thinking" ? previous.content ?? "" : "";
  const content = event.content ?? `${prior}${event.delta ?? ""}`;
  const next = { ...event, delta: undefined, content };
  if (index < 0) events.push(next);
  else events[index] = next;
  return next;
}

export function openAgentStream(cwd: string, file: string, writer: (event: AgentEvent) => void, options: { background?: boolean; runId?: string; isWriterCurrent?: () => boolean } = {}) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  const active = getActiveAgentSession(key);
  if (options.runId && active && active.runId !== options.runId) return { busy: true as const };
  const existing = agentStreams.get(key);
  const stream: AgentEventStream = existing && (!options.runId || !existing.runId || existing.runId === options.runId)
    ? existing : { events: [], sequence: 0, eventSequences: new WeakMap<AgentEvent, number>() };
  // ACT: 兼容热更新前已存在的内存流，缺少序号字段时按旧事件补齐。
  stream.sequence ??= 0;
  stream.eventSequences ??= new WeakMap<AgentEvent, number>();
  // ACT: 同一会话同时只允许一个 writer；写入时原子判定并拒绝覆盖，
  // 避免"先检查后写入"之间另一窗口接入被静默夺走写端。
  if (existing?.writer || agentStreamTakeovers.has(key) || (options.background !== true && agentStreamLeases.has(key))) return { busy: true as const };
  stream.runId = options.runId;
  stream.isWriterCurrent = options.isWriterCurrent;
  stream.writer = writer;
  // ACT: 路由主消息流默认是浏览器连接；启动续跑传 background=true，只缓冲事件、不算执行端。
  stream.executor = options.background !== true;
  stream.dispatchReady = options.background !== true;
  agentStreams.set(key, stream);
  return {
    busy: false as const,
    push(event: AgentEvent) {
      const active = getActiveAgentSession(key);
      if (active) event = recordDiagnostic(active.history, event);
      pushAgentStreamEvent(cwd, file, stream, event);
    },
    detach(target: (event: AgentEvent) => void) {
      if (stream.writer !== target) return false;
      stream.writer = undefined;
      stream.executor = undefined;
      stream.dispatchReady = false;
      return true;
    },
    close() {
      if (stream.writer !== writer) return false;
      stream.writer = undefined;
      stream.executor = undefined;
      stream.dispatchReady = false;
      return true;
    },
  };
}

// ACT: 控制状态变化复用同一个事件缓冲与写端：主窗口直接收到事件，跟随窗口通过控制快照/轮询对齐，
// 不再只靠会话快照或下一轮 GET 才看到无人值守变化。
export type AgentControlEvent = {
  type: "agentControl";
  /** 工作区身份；同源多窗口/多项目按它隔离控制状态与别名。 */
  directory: string;
  sessionFile: string;
  state: "active" | "preparing" | "idle";
  runId?: string;
  unattended: boolean;
  controlRevision: number;
  commandSeq?: number;
  /** 权威视频设置与版本：主窗口/跟随窗口据此同步运行设置，陈旧全量快照不得回写。 */
  videoSettings?: VideoSettings | null;
  videoSettingsRevision?: number;
};

export function isBridgeWriteEvent(event: AgentEvent): boolean {
  if (event.type === "subAgentEvent") return isBridgeWriteEvent(event.event);
  return event.type === "canvasCall" ? isCanvasWriteOperation(event.name)
    : event.type === "timelineCall" && isTimelineWriteOperation(event.name);
}

/** 生命周期内的授权串行，长时间工具执行与普通事件发送仍并行。 */
export async function dispatchAgentBridgeEvent(cwd: string, file: string, event: AgentEvent, emit: (event: AgentEvent) => void, isCurrent: () => boolean) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  const stream = agentStreams.get(key);
  if (!stream) return;
  const current = () => agentStreams.get(key) === stream && !agentStreamTakeovers.has(key) && isCurrent();
  const dispatch = async (item: AgentEvent, send: (event: AgentEvent) => void): Promise<void> => {
    if (!current()) return;
    if (item.type === "subAgentEvent") return dispatch(item.event, inner => send({ ...item, event: inner }));
    if (item.type === "canvasCall") return dispatchCanvasCall(cwd, item, current, send);
    if (item.type === "timelineCall") return dispatchTimelineCall(cwd, item, current, send);
  };
  const next = (stream.dispatchChain ?? Promise.resolve()).then(() => dispatch(event, emit));
  stream.dispatchChain = next.catch(error => { console.warn("[agent] 工具派发失败", error); });
  await stream.dispatchChain;
}

function schedulePendingBridgeWrites(cwd: string, file: string, stream: AgentEventStream) {
  const writer = stream.writer;
  if (!writer || !stream.dispatchReady) return;
  for (const event of stream.events) {
    if (isBridgeWriteEvent(event)) void dispatchAgentBridgeEvent(cwd, file, event, writer, () => stream.writer === writer && stream.dispatchReady === true && stream.isWriterCurrent?.() !== false);
  }
}

export function enableAgentStreamDispatch(cwd: string, file: string, token: string) {
  const stream = agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)));
  if (!stream?.writer || !isAgentStreamLeaseCurrent(cwd, file, token)) return;
  stream.dispatchReady = true;
  schedulePendingBridgeWrites(cwd, file, stream);
}

export async function waitAgentStreamDispatch(cwd: string, file: string) {
  await agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)))?.dispatchChain;
}

function pushAgentStreamEvent(cwd: string, file: string, stream: AgentEventStream, event: AgentEvent) {
  const stored = appendStreamEvent(stream.events, event);
  stream.sequence += 1;
  stream.eventSequences.set(stored, stream.sequence);
  if (isBridgeWriteEvent(event)) {
    const writer = stream.writer;
    if (writer && stream.dispatchReady) void dispatchAgentBridgeEvent(cwd, file, event, writer, () => stream.writer === writer && stream.dispatchReady === true && stream.isWriterCurrent?.() !== false);
    return;
  }
  // ACT: 写入失败只说明这条连接断了，任务本身不能因此中断。
  try { stream.writer?.(event); } catch {
    stream.writer = undefined;
    stream.executor = undefined;
    stream.dispatchReady = false;
  }
}

/**
 * 广播控制状态：set 成功、run 结束、准备态→活动态都调用这里。
 * ACT: 事件带 sessionFile/runId/unattended/controlRevision/commandSeq，主窗口据此立即对齐，
 * 跟随窗口由同一视图走 applySessionControlView/applyControl 的“不覆盖本地更新命令”规则。
 * 没有活动事件流（尚未打开流/窗口全离线）时静默丢弃，下一次快照或轮询仍能收敛。
 */
export function broadcastAgentControl(cwd: string, file: string, event: Omit<AgentControlEvent, "type" | "directory" | "sessionFile">) {
  const stream = agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)));
  if (!stream) return;
  pushAgentStreamEvent(cwd, file, stream, { type: "agentControl", directory: cwd, sessionFile: file, ...event } as unknown as AgentEvent);
}

export function releaseAgentStream(cwd: string, file: string, runId?: string) {
  const path = resolve(cwd, ".agent/sessions", file);
  const stream = agentStreams.get(sessionKey(path));
  if (runId && stream?.runId !== runId) return;
  // ACT: 排队请求可先于主回合结束返回，活动会话仍持有事件缓冲。
  if (!getActiveAgentSession(path)) agentStreams.delete(sessionKey(path));
}

export function matchesAgentStreamRun(cwd: string, file: string, runId?: string) {
  if (!runId) return true;
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  return (getActiveAgentSession(key)?.runId ?? agentStreams.get(key)?.runId) === runId;
}

export function markAgentStreamExecutorOffline(cwd: string, file: string, runId: string | undefined, reason: string) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  const isCurrent = () => {
    const currentRun = getActiveAgentSession(key)?.runId ?? agentStreams.get(key)?.runId ?? getAgentRunControlBySession(key)?.runId;
    return !isAgentStreamBusy(cwd, file) && (!currentRun || currentRun === runId);
  };
  if (!isCurrent()) return;
  void (async () => {
    const state = await readProductionState(cwd, file);
    if (state?.productions.length && isCurrent()) await markProductionExecutorUnavailable(cwd, file, { reason, isCurrent });
  })().catch(error => console.warn("[agent] 标记浏览器执行端离线失败", error));
}

export function getAgentStreamOffset(cwd: string, file: string) {
  return agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)))?.sequence ?? 0;
}

// ACT: 断线恢复不能只靠 streamOffset；快照序号之前的 pending 桥接调用已经“落下”，
// 但仍必须由前端执行并回传。这里按真实 pending 状态单独取出，与增量回放相互独立。
// ACT: 子 Agent 的桥接事件包在 subAgentEvent 里，必须递归收集；否则它们既不在 pending 名单，
// 又因序号不大于 offset 而不回放，只能等满超时。
// ACT: 等待回答的提问也属于「已落下但仍需恢复」的调用；快照里已有卡片时重放只更新同一 callId。
// ACT: prepare=true 表示当前没有活动写端（刷新/接管），要把仍未下发的写操作重新申请执行权并改写代次；
// 有活动写端时只做只读过滤，不能抢走正在执行的调用。
export async function getPendingAgentBridgeEvents(cwd: string, file: string) {
  const stream = agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)));
  if (!stream) return [];
  // ACT: 递归保留每层 subAgentEvent 的 file/runId；只返回内层调用会让前端把子会话提问当成主会话事件处理。
  const collect = async (event: AgentEvent): Promise<AgentEvent | undefined> => {
    if (event.type === "subAgentEvent") {
      const inner = await collect(event.event);
      return inner ? { ...event, event: inner } : undefined;
    }
    if (event.type === "canvasCall") {
      if (!isPendingCanvasCall(event.callId)) return undefined;
      // ACT: 很可能已落盘但回执丢失的写调用不再交给新窗口重放；调用保持 pending，由接管时核对收尾。
      if (await isCanvasCallPossiblyApplied(cwd, event.callId)) return undefined;
      return event;
    }
    if (event.type === "timelineCall") {
      if (!isPendingTimelineCall(event.callId)) return undefined;
      if (await isTimelineCallPossiblyApplied(cwd, event.callId)) return undefined;
      return event;
    }
    if (event.type === "question") return isPendingQuestion(event.callId) ? event : undefined;
    return undefined;
  };
  const pending: AgentEvent[] = [];
  for (const event of stream.events) {
    const item = await collect(event);
    if (item) pending.push(item);
  }
  return pending;
}

export function attachAgentStream(cwd: string, file: string, writer: (event: AgentEvent) => void, after = 0, leaseToken?: string, isWriterCurrent?: () => boolean) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  const stream = agentStreams.get(key);
  if (!stream) return undefined;
  if (leaseToken && agentStreamLeases.get(key)?.token !== leaseToken) return { busy: true as const };
  // ACT: 只有真实浏览器写端存在才算忙；后台续跑 run 的缓冲写端由窗口直接接管，
  // 不换 run、不打断后台任务，后续事件从此处写端实时下发。
  if (stream.writer && !isBackgroundStreamWriter(stream)) return { busy: true as const };
  stream.writer = writer;
  stream.isWriterCurrent = isWriterCurrent;
  stream.executor = true;
  stream.dispatchReady = false;
  if (leaseToken) { const lease = agentStreamLeases.get(key); if (lease?.token === leaseToken) lease.online = true; }
  // ACT: 接入先拿快照再接流；after 是快照落下时的写入序号。文本块会原地更新，
  // 只回放序号更大的事件（包含快照后继续增长的同一文本块），避免重建整轮助手消息，也不漏增量。
  return {
    runId: stream.runId,
    replay: stream.events.filter(event => (stream.eventSequences.get(event) ?? (after === 0 ? 1 : 0)) > after),
    detach() {
      if (stream.writer !== writer) return false;
      stream.writer = undefined;
      stream.executor = undefined;
      stream.dispatchReady = false;
      return true;
    },
  };
}

export function takeoverAgentStream(cwd: string, file: string, writer: (event: AgentEvent) => void, after = 0, leaseToken?: string, isWriterCurrent?: () => boolean) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  const stream = agentStreams.get(key);
  if (!stream) return undefined;
  if (leaseToken && agentStreamLeases.get(key)?.token !== leaseToken) return { busy: true as const };
  const previous = stream.writer;
  stream.writer = writer;
  stream.isWriterCurrent = isWriterCurrent;
  stream.executor = true;
  stream.dispatchReady = false;
  if (leaseToken) { const lease = agentStreamLeases.get(key); if (lease?.token === leaseToken) lease.online = true; }
  // ACT: 先换写端再通知旧连接，旧连接断开时的 detach 不会把新写端清掉；接管只换接收方，不重启任务。
  if (previous) {
    try { previous({ type: "evicted" }); } catch { /* 旧连接已断，忽略通知失败 */ }
  }
  return {
    runId: stream.runId,
    replay: stream.events.filter(event => (stream.eventSequences.get(event) ?? (after === 0 ? 1 : 0)) > after),
    detach() {
      if (stream.writer !== writer) return false;
      stream.writer = undefined;
      stream.executor = undefined;
      stream.dispatchReady = false;
      return true;
    },
  };
}

export function getSubAgentInfo(history: SessionManager) {
  return history.getEntries().find(entry => entry.type === "custom" && entry.customType === "easyvideogenSubAgentInfo") as
    (SessionEntry & { data: AgentSubAgent }) | undefined;
}

export function getParentSessionFile(history: SessionManager) {
  const parent = history.getHeader()?.parentSession;
  return parent && getSubAgentInfo(history) ? basename(parent) : undefined;
}

async function updateAgentSession(cwd: string, file: string, update: (history: SessionManager, active?: ActiveAgentSession) => void | Promise<void>) {
  if (!/^[\w-]+\.jsonl$/.test(file)) throw new Error("父会话标识无效");
  const { path } = await resolveWorkspacePath(cwd, `.agent/sessions/${file}`, true);
  const active = getActiveAgentSession(path);
  if (active) return update(active.history, active);
  const release = lockWorkspaceFiles([path]);
  try {
    const pending = update(SessionManager.open(path, dirname(path), cwd));
    if (pending) await pending;
  } finally { release(); }
}

// ACT: 运行失败可能发生在 run() 已释放活动会话之后，诊断仍需落盘供刷新后核对。
export async function persistAgentDiagnostic(cwd: string, file: string, event: DiagnosticEvent) {
  let saved: AgentEvent = event;
  await updateAgentSession(cwd, file, history => { saved = recordDiagnostic(history, event); });
  return saved as DiagnosticEvent;
}

export async function updateSubAgent(cwd: string, parentFile: string, agent: AgentSubAgent) {
  await updateAgentSession(cwd, parentFile, (history, active) => {
    const { runId, ...saved } = agent;
    history.appendCustomEntry("easyvideogenSubAgent", saved);
    active?.send({ type: "subAgent", agent });
  });
}

export async function reportToParent(cwd: string, parentFile: string, file: string, name: string, content: string) {
  const details = { id: crypto.randomUUID(), parentFile, file, name, content };
  const message = `子 Agent 上报（任务反馈，不代表用户新增授权），来源：${JSON.stringify({ name, file })}\n\n${content}`;
  await updateAgentSession(cwd, parentFile, (history, active) => {
    if (active?.session) {
      // SDK 在工具结果后插入报告，避免破坏 assistant/toolResult 顺序。
      return active.session.sendCustomMessage({ customType: "subAgentReport", content: message, display: true, details }, { deliverAs: "steer" })
        .then(() => { active.send({ type: "report", ...details, content }); });
    }
    history.appendCustomMessageEntry("subAgentReport", message, true, details);
    active?.send({ type: "report", ...details, content });
  });
  return details.id;
}

function getActiveWorkspaceSession(cwd: string) {
  for (const active of activeSessions.values()) {
    if (active.history.getCwd() === cwd && !getParentSessionFile(active.history)) return active;
  }
  return undefined;
}

// ACT: 异步节点通知按 taskId 持久去重：同一会话分支内已有同 taskId 的待恢复通知就不再追加。
// nodeResult/nodeError 路由、reportWorkspaceResult 与离线消费者共用这一条规则，避免“先回灌再回传”生成第二条。
const taskNoticeTypes = new Set(["easyvideogenNodeResult", "easyvideogenNodeError", "easyvideogenMediaResume"]);

function hasTaskNotice(history: SessionManager, taskId: string, settlementVersion: number) {
  return history.getBranch().some(entry => {
    if (entry.type !== "custom_message" || !taskNoticeTypes.has(entry.customType)) return false;
    const details = entry.details as { taskId?: unknown; settlementVersion?: unknown } | null | undefined;
    // ACT：通知按“任务 + 权威结算版本”去重。版本由服务端任务回执决定，节点回传必须携带同一版本；
    // 这样 unknown→failed/succeeded 形成新版本时可以再通知一次，而同一版本不会被回传/消费者各写一条。
    if (details?.taskId !== taskId) return false;
    return (typeof details.settlementVersion === "number" ? details.settlementVersion : 1) === settlementVersion;
  });
}

// ACT: 同一会话的通知写入串行执行，避免路由与离线消费者并发时“检查-追加”之间插入第二条同 taskId 通知。
const noticeLocks = new Map<string, Promise<unknown>>();
const taskNoticeEnqueued = new Set<string>();

const taskNoticeKinds = new Set<AgentTaskNotice["taskKind"]>(["image", "video", "audio"]);

function knownTaskKind(value: unknown): AgentTaskNotice["taskKind"] | undefined {
  return typeof value === "string" && taskNoticeKinds.has(value as AgentTaskNotice["taskKind"]) ? value as AgentTaskNotice["taskKind"] : undefined;
}

/** 通知时间统一成 ISO；数字按毫秒时间戳，非法值忽略而不是伪造时间。 */
function taskNoticeTime(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value.trim() && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return undefined;
}

/**
 * ACT: 从任务通知的 custom_message 内容/details 生成 UI 投影；会话历史投影与在线事件适配共用。
 * 历史通知缺 resultPaths/taskKind 时按任务账本只读补齐（不写状态）；身份优先用写入时固定的 noticeId，
 * 因此快照与续流、重复读取都投影出同一条通知。同步错误没有任务身份时退回会话条目 id。
 */
export function taskNoticeFromParts(customType: unknown, content: unknown, details: unknown, timestamp?: unknown, fallbackId?: string): { notice: AgentTaskNotice; content: string } | undefined {
  if (typeof customType !== "string" || !taskNoticeTypes.has(customType)) return undefined;
  const record = details && typeof details === "object" && !Array.isArray(details) ? details as Record<string, unknown> : {};
  const taskId = typeof record.taskId === "string" && record.taskId.trim() ? record.taskId.trim() : undefined;
  const storedKind = knownTaskKind(record.taskKind);
  const storedPaths = Array.isArray(record.resultPaths) ? record.resultPaths.filter((path): path is string => typeof path === "string" && !!path.trim()) : [];
  const storedSettledAt = taskNoticeTime(record.settledAt);
  // ACT: 新写入的通知已固定 taskKind/resultPaths/settledAt，重复读取不再查任务库；
  // 只有历史通知缺字段时才按 taskId 只读补一次（跟随窗口每 3 秒拉快照也保持零额外查询）。
  const task = taskId && (!storedKind || !Array.isArray(record.resultPaths) || !storedSettledAt)
    ? (() => { try { return getMediaTask(taskId); } catch { return null; } })()
    : null;
  const taskPaths = task?.result?.flatMap(item => typeof item?.path === "string" && item.path ? [item.path] : []) ?? [];
  const settledAt = storedSettledAt ?? taskNoticeTime(task?.completedAt) ?? taskNoticeTime(timestamp);
  return {
    content: typeof content === "string" ? content : Array.isArray(content) ? getToolResultText(content as { type: string; text?: string }[]) : "",
    notice: {
      id: typeof record.noticeId === "string" && record.noticeId ? record.noticeId : fallbackId ?? crypto.randomUUID(),
      ...(taskId ? { taskId } : {}),
      taskKind: storedKind ?? knownTaskKind(task?.mediaType) ?? "node",
      status: customType === "easyvideogenNodeError" ? "failed" : "succeeded",
      resultPaths: Array.isArray(record.resultPaths) ? storedPaths : taskPaths,
      ...(settledAt ? { settledAt } : {}),
    },
  };
}

/**
 * ACT: 在线事件适配层的唯一映射入口 —— 把 SDK 的 message_end(custom) 转成 notice 事件。
 * 与快照投影共用 taskNoticeFromParts，因此 requestId/taskNotice.id 与 taskNotice:<id> 消息同一身份。
 */
export function taskNoticeEventOfCustomMessage(message: unknown): Extract<AgentEvent, { type: "notice" }> | undefined {
  const custom = message as { role?: unknown; customType?: unknown; content?: unknown; details?: unknown; timestamp?: unknown } | null | undefined;
  if (custom?.role !== "custom") return undefined;
  const projected = taskNoticeFromParts(custom.customType, custom.content, custom.details, custom.timestamp);
  return projected ? { type: "notice", requestId: projected.notice.id, message: projected.content, taskNotice: projected.notice } : undefined;
}

async function appendTaskNotice(cwd: string, sessionFile: string, customType: string, content: string, details: { taskId?: string; settlementVersion?: number; [key: string]: unknown }) {
  // ACT: 身份与产物快照在写入时固定，历史投影和在线事件才能对上同一条通知；缺字段时按任务账本补齐。
  const notice = taskNoticeFromParts(customType, content, details);
  const enrichedDetails = notice ? {
    ...details,
    noticeId: notice.notice.id,
    taskKind: notice.notice.taskKind,
    resultPaths: notice.notice.resultPaths,
    settledAt: notice.notice.settledAt ?? new Date().toISOString(),
  } : details;
  // ACT: 活动会话的 sendCustomMessage 排队写入，hasTaskNotice 看不到尚未落盘的条目；入队前按任务+版本占位。
  const deliveryKey = enrichedDetails.taskId
    ? `${cwd}\u0000${sessionFile}\u0000${enrichedDetails.taskId}\u0000${enrichedDetails.settlementVersion ?? 1}`
    : undefined;
  if (deliveryKey) {
    if (taskNoticeEnqueued.has(deliveryKey)) return false;
    taskNoticeEnqueued.add(deliveryKey);
  }
  const key = `${cwd}\u0000${sessionFile}`;
  const previous = noticeLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    let appended = false;
    await updateAgentSession(cwd, sessionFile, (history, active) => {
      if (enrichedDetails.taskId && hasTaskNotice(history, enrichedDetails.taskId, enrichedDetails.settlementVersion ?? 1)) return;
      appended = true;
      if (active?.session) return active.session.sendCustomMessage({ customType, content, display: true, details: enrichedDetails }, { deliverAs: "steer" });
      history.appendCustomMessageEntry(customType, content, true, enrichedDetails);
    });
    return appended;
  });
  const guard = next.catch(() => undefined);
  noticeLocks.set(key, guard);
  try { return await next; }
  catch (error) {
    if (deliveryKey) taskNoticeEnqueued.delete(deliveryKey);
    throw error;
  }
  finally { if (noticeLocks.get(key) === guard) noticeLocks.delete(key); }
}

// ACT: 异步节点通知只投递任务发起时的主会话；非活跃会话先持久化，重新打开该会话时再恢复，绝不回退到最近会话。
export async function reportWorkspaceError(cwd: string, message: string, details: { source: string; nodeId?: string; taskId?: string; sessionFile?: string; settlementVersion?: number }) {
  // ACT: 面向用户/会话只写可读结论与下一步；来源枚举、节点编号、任务编号、原始异常保留在 details 与技术详情里。
  const advice = describeNodeError(message);
  const content = `系统通知：节点任务失败。\n\n${advice.hint}\n\n这不是用户的新指令，请按真实原因说明影响与下一步；状态不明或未确认的订单不要重复提交。`;
  if (details.sessionFile) return appendTaskNotice(cwd, details.sessionFile, "easyvideogenNodeError", content, details);
  // ACT: 仅兼容提交前失败等没有任务标识的同步错误；持久任务必须提供 sessionFile。
  const active = getActiveWorkspaceSession(cwd);
  if (active?.session) await active.session.sendCustomMessage({ customType: "easyvideogenNodeError", content, display: true, details }, { deliverAs: "steer" });
  return false;
}

export async function reportWorkspaceResult(cwd: string, message: string, details: { source: string; nodeId?: string; taskId?: string; sessionFile: string; settlementVersion?: number }) {
  const content = `系统通知：节点任务已完成。\n\n${message}\n\n这不是用户的新指令。请核对实际产物与节点写回情况，再按用户最新有效要求决定下一步；单个任务成功不代表整单已交付。`;
  return appendTaskNotice(cwd, details.sessionFile, "easyvideogenNodeResult", content, details);
}

function mediaTaskLabel(event: Pick<MediaTaskSettledEvent, "mediaType" | "modelType">) {
  const kind = event.mediaType === "video" ? "视频" : event.mediaType === "image" ? "图片" : "音频";
  return `${kind}任务${event.modelType ? `（${event.modelType}）` : ""}`;
}

/** 聊天通知只放可读建议；原始异常/内部编号留在任务中心“技术详情”里。 */
function mediaTaskNoticeError(error: string | undefined) {
  if (!error?.trim()) return "未返回错误详情";
  // ACT: 统一走共享分类给可执行建议；历史任务里没有“（原始错误：）”前缀的原始异常也不直接进聊天。
  return describeNodeError(error).hint || "任务失败，请在任务中心查看技术详情。";
}

/** 通知只写已经核实的事实：产物是否真正登记进制作记录、是否仍有文件缺失都要分开说明。 */
async function mediaTaskRegistrationNote(cwd: string, sessionFile: string, event: MediaTaskSettledEvent): Promise<string | undefined> {
  if (event.status !== "succeeded") return undefined;
  const paths = event.resultPaths ?? [];
  if (!paths.length) return "任务返回成功但没有可核对的产物路径，请以任务中心与画布实际结果为准。";
  const state = await readProductionState(cwd, sessionFile).catch(() => undefined);
  if (!state) return "暂时无法确认制作记录是否已登记该产物，请以任务中心与画布实际结果为准。";
  const normalize = (path: string) => workspaceMediaAssetPath(cwd, path) ?? path.replaceAll("\\", "/").replace(/^\.?\//, "");
  const keys = paths.map(normalize);
  const owners = state.productions.filter(record => record.pendingTasks[event.taskId]
    || Object.values(record.assets).some(asset => asset.taskId === event.taskId)
    || (record.postDeliveryAssets ?? []).some(item => item.taskId === event.taskId)
    || record.gaps.some(gap => gap.taskId === event.taskId));
  if (!owners.length) return "未找到对应的制作记录，尚未确认该产物登记；请核对任务中心与画布实际结果，不要重复提交。";
  const source = owners;
  const assetKeys = new Set(source.flatMap(record => [
    ...Object.values(record.assets).map(asset => normalize(asset.path)),
    ...(record.postDeliveryAssets ?? []).map(item => normalize(item.path)),
  ]));
  const registered = keys.filter(key => assetKeys.has(key)).length;
  const missing = keys.filter(key => !assetKeys.has(key) && source.some(record => record.gaps.some(gap =>
    gap.taskId === event.taskId && gap.reason === "assetFileMissing" && normalize(gap.detail ?? "").endsWith(key)))).length;
  if (registered === keys.length) return "供应商已生成并返回文件，制作记录已登记该产物；是否已落到画布节点、写入版本以实际节点为准。";
  if (missing) return `制作记录已登记 ${registered}/${keys.length} 个产物，另有 ${missing} 个文件缺失尚未登记；请核对任务中心，不要重复提交。`;
  if (registered) return `制作记录已登记 ${registered}/${keys.length} 个产物，其余尚未确认登记；请核对任务中心与画布。`;
  return "制作记录尚未确认登记该产物（可能仍在登记或登记未完成），请核对任务中心与画布实际结果，不要重复提交。";
}

function mediaTaskNotice(event: Pick<MediaTaskSettledEvent, "taskId" | "mediaType" | "modelType" | "status" | "error" | "resultPaths">, registrationNote?: string) {
  const label = mediaTaskLabel(event);
  if (event.status === "succeeded") {
    const paths = event.resultPaths.join("、") || "（供应商未返回文件路径）";
    return `系统通知：${label}已完成（供应商任务成功，不代表已落点或已交付）。\n\n产物：${paths}${registrationNote ? `\n\n${registrationNote}` : ""}\n\n这不是用户的新指令。请按用户最新有效要求核对原产物与真实节点/成片，再决定下一步；文件缺失或未落点时只补登记/补落点，不要重复生成，也不要把单个任务成功当作整单已交付。`;
  }
  const status = event.status === "unknown" ? "状态不明（供应商可能已受理并计费）" : event.status === "canceled" ? "已取消" : "失败";
  return `系统通知：${label}${status}。\n\n${mediaTaskNoticeError(event.error)}\n\n这不是用户的新指令。请按真实原因核对原任务与供应商记录再决定下一步；状态不明或未确认的任务不要重复提交。`;
}

function mediaTaskNotificationKind(event: Pick<MediaTaskSettledEvent, "status">) {
  return event.status === "succeeded" ? "easyvideogenNodeResult" : "easyvideogenNodeError";
}

/** 同一 taskId 的同一结算版本只写一条会话通知；节点运行时已回传过的通知不重复写。 */
async function appendMediaTaskNotice(cwd: string, sessionFile: string, event: MediaTaskSettledEvent, settlementVersion = 1) {
  const registrationNote = await mediaTaskRegistrationNote(cwd, sessionFile, event).catch(() => undefined);
  return appendTaskNotice(cwd, sessionFile, mediaTaskNotificationKind(event), mediaTaskNotice(event, registrationNote), {
    source: "mediaTask", taskId: event.taskId, sessionFile, settlementVersion,
    // ACT: 任务终态事件已带真实产物，直接固定进通知，不依赖读取任务账本的时序。
    taskKind: event.mediaType, resultPaths: event.resultPaths,
  });
}

type MediaTaskNoticeDelivery = "appended" | "alreadyNotified" | "sessionMissing" | "sessionUnreadable" | "sessionReplaced" | "failed";

/** 会话文件头的创建时间（毫秒）；不是标准会话头（历史/损坏）时返回 undefined，不据此做身份推断。 */
function sessionStartedAtMs(text: string) {
  const header = text.split("\n", 1)[0]?.trim();
  if (!header) return undefined;
  try {
    const parsed = JSON.parse(header) as { type?: unknown; timestamp?: unknown };
    if (parsed.type !== "session" || typeof parsed.timestamp !== "string") return undefined;
    const ms = Date.parse(parsed.timestamp);
    return Number.isFinite(ms) ? ms : undefined;
  } catch { return undefined; }
}

/**
 * ACT: 修复——通知投递与制作接回独立确认。只有实际追加成功或已存在同版本通知才算“已通知”；
 * 会话文件不存在（尚未创建/已删除）或暂时不可读（权限/IO）都不能折算成已通知，保留未通知版本等下次补扫。
 * ACT: 修复——会话删除后同名重建时，新会话不能收到旧会话任务的通知——会话头创建时间晚于任务结算时间即视为重建会话；
 * 不投递也不标记已通知（原会话文件若被恢复仍可补发）。会话格式不变，不伪造新的持久身份。
 */
async function deliverMediaTaskNotice(cwd: string, sessionFile: string, event: MediaTaskSettledEvent, settlementVersion: number, settledAt?: number): Promise<MediaTaskNoticeDelivery> {
  let text: string;
  try {
    text = await readFile(resolve(cwd, ".agent/sessions", sessionFile), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "sessionMissing";
    console.warn("[agent] 媒体任务完成通知暂不可写（会话文件不可读），留待补发：", error);
    return "sessionUnreadable";
  }
  if (settledAt !== undefined) {
    const startedAt = sessionStartedAtMs(text);
    if (startedAt !== undefined && startedAt > settledAt) {
      console.warn(`[agent] 会话 ${sessionFile} 创建时间晚于任务 ${event.taskId} 的结算时间，按同名重建会话处理，不投递旧通知。`);
      return "sessionReplaced";
    }
  }
  try {
    // appendTaskNotice 内按 taskId+结算版本去重：false 表示同版本通知已存在，同样是投递成功。
    return (await appendMediaTaskNotice(cwd, sessionFile, event, settlementVersion)) ? "appended" : "alreadyNotified";
  } catch (error) {
    console.warn("[agent] 媒体任务完成通知写入失败，留待补发：", error);
    return "failed";
  }
}

/** 由持久回执还原事件形状，供四类消费者共用同一份制作/通知写入逻辑。 */
function mediaTaskEventOf(cwd: string, completion: MediaTaskCompletion, sessionFile?: string): MediaTaskSettledEvent {
  const task = (() => { try { return getMediaTask(completion.taskId); } catch { return null; } })();
  return {
    taskId: completion.taskId,
    id: completion.taskId,
    workspace: cwd,
    mediaType: completion.mediaType,
    status: completion.status,
    origin: task?.origin ?? "tool",
    ...(sessionFile ? { sessionFile } : {}),
    recovered: task?.recovered ?? false,
    result: completion.result,
    resultPaths: completion.resultPaths,
    ...(completion.error ? { error: completion.error } : {}),
    ...(task?.modelType ? { modelType: task.modelType } : {}),
  };
}

/**
 * ACT: 修复——已认领但未通知的结算版本补发（单源）。attach/打开窗口与启动恢复共用同一次扫描：
 * 只有实际追加成功或已存在同版本通知才推进 notifiedVersion；会话文件不存在/暂时不可读保留待下次。
 */
async function backfillMediaTaskNotices(workspace: string, options: { sessionFile?: string; limit?: number } = {}): Promise<number> {
  let notified = 0;
  for (const completion of listUnnotifiedMediaTaskCompletions(workspace, options)) {
    const targetSession = completion.sessionFile && /^[\w-]+\.jsonl$/.test(completion.sessionFile) ? completion.sessionFile : undefined;
    if (!targetSession) {
      markMediaTaskCompletionNotified(workspace, completion.taskId, completion.settlementVersion);
      continue;
    }
    const event = mediaTaskEventOf(workspace, completion, targetSession);
    const delivery = await deliverMediaTaskNotice(workspace, targetSession, event, completion.settlementVersion, completion.settledAt);
    // 只统计真实追加；alreadyNotified 说明节点回传/先前消费已写过同版本通知，不算重复投递。
    if (delivery === "appended") notified += 1;
    if (delivery === "appended" || delivery === "alreadyNotified") markMediaTaskCompletionNotified(workspace, completion.taskId, completion.settlementVersion);
  }
  return notified;
}

/** attach 后为活动会话补发已认领但未通知的终态回执；同一 taskId+结算版本幂等。 */
export async function backfillMediaTaskNoticesForSession(cwd: string, sessionFile: string) {
  try { await backfillMediaTaskNotices(cwd, { sessionFile }); }
  catch (error) { console.warn("[agent] 补发媒体任务通知失败：", error); }
}

/**
 * 服务端消费离线媒体任务回执：按 workspace + sessionFile 精确认领（不猜归属），
 * 把产物接回制作记录并把待恢复通知写入会话；同一任务只回灌一次。
 */
export async function consumeSessionMediaCompletions(cwd: string, sessionFile: string) {
  if (!/^[\w-]+\.jsonl$/.test(sessionFile)) return [];
  const path = resolve(cwd, ".agent/sessions", sessionFile);
  // ACT: 会话正在运行时由该 run 的工具调用/终态订阅消费；这里只处理挂起会话的离线回执。
  if (getActiveAgentSession(path)) return [];
  try { await readFile(path, "utf8"); } catch { return []; }
  // ACT: 两阶段认领——临时取得 token+租约，写制作/通知成功后才确认消费；失败释放给下次 attach。
  const claim = claimMediaTaskCompletions(cwd, { sessionFile, consumer: "server:attach", limit: 50 });
  const completions = claim.completions;
  for (const completion of completions) {
    const event = mediaTaskEventOf(cwd, completion, sessionFile);
    try {
      // ACT: 结算版本随回执传给制作记录；同一 taskId 的新结算版本是新产物的补登记依据。
      await recordMediaTaskSettlement(cwd, sessionFile, { ...event, settlementVersion: completion.settlementVersion });
      // 制作接回先确认消费；通知投递再独立确认，失败不阻止回执消费，未通知版本留给本次/下次补发。
      confirmMediaTaskClaims(cwd, claim.token, [completion.taskId]);
      const delivery = await deliverMediaTaskNotice(cwd, sessionFile, event, completion.settlementVersion, completion.settledAt);
      if (delivery === "appended" || delivery === "alreadyNotified") markMediaTaskCompletionNotified(cwd, completion.taskId, completion.settlementVersion);
    } catch (error) {
      releaseMediaTaskClaims(cwd, claim.token, [completion.taskId]);
      console.warn("[agent] 回执接回制作记录失败：", error);
    }
  }
  // ACT: 修复——即使没有可认领回执，也补发该会话“已认领但未通知”的版本；
  // 覆盖在线 shouldNotify=false 时只确认认领、节点回传失败/未回传的情况。
  await backfillMediaTaskNotices(cwd, { sessionFile });
  return completions;
}

/** 媒体任务终态的服务端消费者：与窗口是否在线无关；节点/API 任务直接落制作记录。 */
async function consumeMediaTaskSettlement(event: MediaTaskSettledEvent) {
  const task = (() => { try { return getMediaTask(event.taskId); } catch { return null; } })();
  const sessionFile = event.sessionFile;
  const claim = claimMediaTaskCompletions(event.workspace, {
    ...(sessionFile ? { sessionFile } : {}),
    consumer: "server:settle",
    taskIds: [event.taskId],
  });
  if (!claim.completions.length) return;
  const completion = claim.completions[0]!;
  try {
    if (!sessionFile) {
      // ACT: 手动无会话任务只保留任务行证据；不写工作区级 `_workspace` 制作记录、不记录缺会话 gap，
      // 也不留给启动恢复反复扫描。任务行与任务中心仍完整可见，Agent 有会话任务的制作归属不受影响。
      confirmMediaTaskClaims(event.workspace, claim.token, [event.taskId]);
      markMediaTaskCompletionNotified(event.workspace, event.taskId, completion.settlementVersion);
      return;
    }
    if (!/^[\w-]+\.jsonl$/.test(sessionFile)) {
      confirmMediaTaskClaims(event.workspace, claim.token, [event.taskId]);
      return;
    }
    // ACT: 修复——先等 started 登记（含幂等补建）落盘，再写终态，避免 operation 永久缺失。
    await waitForStartedMediaTask(event.taskId);
    await ensureStartedMediaTaskOperation(event, sessionFile, task);
    await recordMediaTaskSettlement(event.workspace, sessionFile, { ...event, settlementVersion: completion.settlementVersion }, task);
    const active = getActiveAgentSession(resolve(event.workspace, ".agent/sessions", sessionFile));
    // ACT: 前台 wait 超时返回 pending 的 tool 任务仍需要活动会话的终态通知；节点/API 任务继续由节点回传。
    const toolPendingWait = event.origin === "tool" && takeMediaTaskPendingForTool(event.taskId);
    // 人工对账会让同一 taskId 出现新的 settlementVersion；即便 run 仍活动，也要通知这次真实状态变化。
    const shouldNotify = toolPendingWait || !active || completion.settlementVersion > 1;
    // 制作记录写成功后才确认消费；通知投递单独确认，失败只影响 notifiedVersion，不影响回执消费。
    confirmMediaTaskClaims(event.workspace, claim.token, [event.taskId]);
    if (!shouldNotify) {
      // ACT: 修复——在线 tool 任务的完成已由同轮工具结果消费，保留“已通知”标记，避免窗口重开后补发陈旧通知；
      // node/api 任务靠节点 nodeResult 回传，回传失败/未回传时不能标已通知，交给 attach 或启动补发恰好一次。
      if (event.origin === "tool") markMediaTaskCompletionNotified(event.workspace, event.taskId, completion.settlementVersion);
      return;
    }
    // ACT: 修复——只有实际追加成功或已找到同版本通知才标记已通知；会话暂时不可读/不存在时保留未通知版本。
    const delivery = await deliverMediaTaskNotice(event.workspace, sessionFile, event, completion.settlementVersion, completion.settledAt);
    if (delivery === "appended" || delivery === "alreadyNotified") markMediaTaskCompletionNotified(event.workspace, event.taskId, completion.settlementVersion);
  } catch (error) {
    releaseMediaTaskClaims(event.workspace, claim.token, [event.taskId]);
    console.warn("[agent] 媒体任务接回制作记录失败：", error);
  }
}

const mediaTaskTerminalStates = new Set(["succeeded", "failed", "canceled", "unknown"]);

/**
 * ACT: 制作记录引用的任务在任务账本里不存在时，同次更新把 pending 与关联 operation 标为待核对，
 * 记 mediaTaskMissing 并保留原 taskId/opId；不删除、不重投，交给用户/恢复端核对。
 */
export async function reconcileMissingMediaTasks(cwd: string, sessionFile: string): Promise<string[]> {
  const state = await readProductionState(cwd, sessionFile).catch(() => undefined);
  if (!state) return [];
  const missing: { productionId: string; taskId: string; opId?: string; slot?: string }[] = [];
  for (const record of state.productions) {
    for (const pending of Object.values(record.pendingTasks)) {
      if (mediaTaskTerminalStates.has(pending.status)) continue;
      let task = null;
      try { task = getMediaTask(pending.taskId); } catch { task = null; }
      if (task) continue;
      const operation = Object.values(record.operations).find(op => op.taskId === pending.taskId);
      missing.push({
        productionId: record.productionId,
        taskId: pending.taskId,
        ...(pending.opId ?? operation?.opId ? { opId: pending.opId ?? operation?.opId } : {}),
        ...(pending.slot ?? operation?.slot ? { slot: pending.slot ?? operation?.slot } : {}),
      });
    }
    // ACT: 修复——pendingTasks 条目可能已被清理，只有 operation.taskId 的缺口同样要标待核对，
    // 否则该 operation 永久停在 submitted，恢复端也看不到任务已丢失。
    for (const operation of Object.values(record.operations)) {
      const taskId = operation.taskId;
      if (!taskId || mediaTaskTerminalStates.has(operation.status)) continue;
      if (missing.some(entry => entry.taskId === taskId)) continue;
      const pending = record.pendingTasks[taskId];
      if (pending && mediaTaskTerminalStates.has(pending.status)) continue;
      let task = null;
      try { task = getMediaTask(taskId); } catch { task = null; }
      if (task) continue;
      missing.push({
        productionId: record.productionId,
        taskId,
        ...(operation.opId ? { opId: operation.opId } : {}),
        ...(operation.slot ? { slot: operation.slot } : {}),
      });
    }
  }
  if (!missing.length) return [];
  const at = new Date().toISOString();
  await updateProductionState(cwd, sessionFile, current => {
    for (const entry of missing) {
      const record = current.productions.find(item => item.productionId === entry.productionId);
      if (!record) continue;
      const pending = record.pendingTasks[entry.taskId];
      if (pending) {
        pending.status = "reconcileRequired";
        pending.updatedAt = at;
      }
      const operation = entry.opId ? record.operations[entry.opId] : Object.values(record.operations).find(op => op.taskId === entry.taskId);
      if (operation) {
        operation.status = "unknown";
        operation.updatedAt = at;
        operation.error = "mediaTaskMissing";
      }
    }
  }).catch(error => console.warn("[agent] 标记 mediaTaskMissing 待核对失败：", error));
  for (const entry of missing) {
    await recordProductionGap(cwd, sessionFile, {
      reason: "mediaTaskMissing",
      taskId: entry.taskId,
      ...(entry.slot ? { slot: entry.slot } : {}),
      detail: "任务账本中没有该 taskId；已保留原 ID 并标记待核对",
    }).catch(() => {});
  }
  return missing.map(entry => entry.taskId);
}

/**
 * ACT: 修复——恢复端的工作区枚举不能只看 completion 表——库被重建后表为空就永远不扫描，
 * 缺任务核对形同虚设。改为从工作区根目录与已登记项目发现工作区，再逐个扫描 .agent/production。
 */
async function mediaTaskRecoveryWorkspaces(): Promise<string[]> {
  const workspaces = new Set(listMediaTaskCompletionWorkspaces());
  const { candidateDirectories } = await import("@/workbench/registry");
  for (const directory of candidateDirectories()) workspaces.add(directory);
  const workspaceRoot = resolve(dirname(conf.path), "workspaces");
  const entries = await readdir(workspaceRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isDirectory()) workspaces.add(resolve(workspaceRoot, entry.name));
  }
  return [...workspaces];
}

/**
 * ACT: 启动恢复端跨会话补扫尚未接回的终态回执，按游标分批，不受 24 小时/500 条窗口限制。
 * 先写制作记录再确认消费；通知按任务+结算版本去重，写失败的下个启动继续补发。
 */
export async function recoverMediaTaskCompletions(options: { limit?: number } = {}): Promise<{ workspaces: number; consumed: number; notified: number; failed: number }> {
  const limit = Math.min(200, Math.max(1, options.limit ?? 100));
  const workspaces = await mediaTaskRecoveryWorkspaces();
  let consumed = 0;
  let notified = 0;
  let failed = 0;
  for (const workspace of workspaces) {
    let cursor: { settledAt: number; taskId: string } | null = null;
    for (let page = 0; page < 1000; page++) {
      const claim = claimMediaTaskCompletions(workspace, { allSessions: true, consumer: "server:recover", limit, ...(cursor ? { cursor } : {}) });
      if (!claim.completions.length) break;
      for (const completion of claim.completions) {
        const targetSession = completion.sessionFile && /^[\w-]+\.jsonl$/.test(completion.sessionFile) ? completion.sessionFile : undefined;
        const event = mediaTaskEventOf(workspace, completion, targetSession);
        try {
          // ACT: 手动无会话任务不登记制作记录、不参与恢复扫描；确认回执后直接结束，避免重复补扫。
          if (!targetSession) {
            confirmMediaTaskClaims(workspace, claim.token, [completion.taskId]);
            consumed += 1;
            markMediaTaskCompletionNotified(workspace, completion.taskId, completion.settlementVersion);
            continue;
          }
          await recordMediaTaskSettlement(workspace, targetSession, { ...event, settlementVersion: completion.settlementVersion });
          // 制作接回确认消费与通知投递分开确认：制作写成功即确认回执，通知失败只影响 notifiedVersion。
          confirmMediaTaskClaims(workspace, claim.token, [completion.taskId]);
          consumed += 1;
          // ACT: 修复——会话文件不存在/暂时不可读时保留未通知版本，等可读后由下一轮补发恰好一次。
          const delivery = await deliverMediaTaskNotice(workspace, targetSession, event, completion.settlementVersion, completion.settledAt);
          if (delivery === "appended") notified += 1;
          if (delivery === "appended" || delivery === "alreadyNotified") markMediaTaskCompletionNotified(workspace, completion.taskId, completion.settlementVersion);
        } catch (error) {
          failed += 1;
          releaseMediaTaskClaims(workspace, claim.token, [completion.taskId]);
          console.warn("[agent] 启动补扫接回媒体任务失败：", error);
        }
      }
      cursor = claim.cursor;
      if (claim.completions.length < limit) break;
    }
    // ACT: 修复——制作已写、通知未写（或当时会话文件不存在/暂时不可读、在线时交给节点回传）
    // 的版本单独补发；与 attach 共用同一扫描，会话级通知仍按 taskId+结算版本去重。
    notified += await backfillMediaTaskNotices(workspace, { limit });
    // ACT: 同一轮恢复里核对制作记录引用的任务是否仍存在；缺任务只标待核对，保留原 ID，不发新订单。
    try {
      const entries = await readdir(join(workspace, ".agent/production"), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        await reconcileMissingMediaTasks(workspace, entry.name.slice(0, -".json".length)).catch(() => {});
      }
    } catch { /* 目录不可读时由恢复端单独阻断 */ }
  }
  return { workspaces: workspaces.length, consumed, notified, failed };
}

// ACT: 终态回执与节点/API 生成在任务账本落库后立刻接回制作记录；不依赖在线窗口猜归属。
onMediaTaskSettled(event => { void consumeMediaTaskSettlement(event).catch(error => console.warn("[agent] 媒体终态消费失败：", error)); });
// ACT: 节点/API 生成在发往供应商前先登记操作身份；工具生成由工具路径自己登记，避免重复写。
const startedRegistrations = new Map<string, Promise<void>>();
onMediaTaskStarted(event => {
  if (event.origin === "tool" || !event.sessionFile) return;
  // ACT: 修复——登记改为可等待的进程内任务，结算消费前先等它落盘，避免异步登记晚到被幂等守卫跳过。
  const registration: Promise<void> = (async () => {
    const task = getMediaTask(event.id);
    if (!task) return;
    await recordStartedMediaTask(event.workspace, event.sessionFile!, task);
  })().catch(error => console.warn("[agent] 媒体任务提交前登记失败：", error));
  startedRegistrations.set(event.id, registration);
  void registration.finally(() => { if (startedRegistrations.get(event.id) === registration) startedRegistrations.delete(event.id); });
});

/** 结算消费前等待同一任务的 started 登记；登记失败已在上游告警，不阻断终态回执。 */
function waitForStartedMediaTask(taskId: string) {
  return startedRegistrations.get(taskId) ?? Promise.resolve();
}

/**
 * ACT: 修复——started 登记可能失败/丢失；结算前按任务快照补建缺失 operation（幂等），
 * 否则终态只能写 pendingTasks，operation 永久缺失且无法核对。工具路径自建 operation，不在此重复。
 */
async function ensureStartedMediaTaskOperation(event: MediaTaskSettledEvent, sessionFile: string, task: ReturnType<typeof getMediaTask>) {
  if (event.origin === "tool" || !task) return;
  const state = await readProductionState(event.workspace, sessionFile).catch(() => undefined);
  const hasOperation = state?.productions.some(record => Object.values(record.operations).some(operation => operation.taskId === event.taskId));
  if (hasOperation) return;
  await recordStartedMediaTask(event.workspace, sessionFile, task);
}

export async function deleteAgentMessage(cwd: string, path: string, options: { entryIds?: string[]; replyTo?: string }) {
  if (Boolean(options.entryIds) === Boolean(options.replyTo)) {
    throw Object.assign(new Error("请选择要删除的消息"), { status: 400 });
  }
  const release = lockWorkspaceFiles([path]);
  try {
    // ACT: 删除会重写 JSONL，必须拒绝损坏行，不能沿用 SDK 会跳过损坏行的读取器。
    let entries: FileEntry[];
    try {
      entries = (await readFile(path, "utf8"))
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw Object.assign(new Error("会话文件损坏，无法删除消息"), { status: 400 });
    }
    if (entries[0]?.type !== "session") throw Object.assign(new Error("会话文件无效"), { status: 400 });
    const entrySchema = z.object({ type: z.string(), id: z.string().min(1), parentId: z.string().nullable(), timestamp: z.string() });
    const knownIds = new Set<string>();
    for (const entry of entries.slice(1)) {
      const parsed = entrySchema.safeParse(entry);
      if (!parsed.success || knownIds.has(parsed.data.id) || (parsed.data.parentId !== null && !knownIds.has(parsed.data.parentId))) {
        throw Object.assign(new Error("会话记录结构无效，无法删除消息"), { status: 400 });
      }
      knownIds.add(parsed.data.id);
    }
    const history = SessionManager.inMemory(cwd, undefined, entries);
    const branch = history.getBranch();
    const isUserEntry = (entry: SessionEntry) =>
      (entry.type === "message" && entry.message.role === "user") || (entry.type === "custom" && entry.customType === "easyvideogenDeletedUser");
    let targets = branch.filter((entry) => options.entryIds?.includes(entry.id));
    if (options.replyTo) {
      const index = branch.findIndex(entry => getAgentTaskId(entry) === options.replyTo);
      if (index < 0) throw Object.assign(new Error("消息不在当前对话中，请重新打开对话"), { status: 400 });
      const nextTask = branch.findIndex((entry, position) => position > index && Boolean(getAgentTaskId(entry)));
      targets = branch
        .slice(index + 1, nextTask < 0 ? undefined : nextTask)
        .filter((entry) => entry.type === "message" && entry.message.role === "assistant");
    }
    if (
      options.entryIds &&
      (new Set(options.entryIds).size !== targets.length ||
        targets.some((entry) => entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant")))
    ) {
      throw Object.assign(new Error("消息不在当前对话中，请重新打开对话"), { status: 400 });
    }
    if (!targets.length) return await getAgentSession(cwd, path);

    const removedIds = new Set(targets.map((entry) => entry.id));
    const toolCallIds = new Set(
      targets.flatMap((entry) =>
        entry.type === "message" && entry.message.role === "assistant"
          ? entry.message.content.filter((part) => part.type === "toolCall").map((part) => part.id)
          : []
      )
    );
    const affectedIds = new Set(removedIds);
    const timedTurns = new Map<string, boolean>();
    for (const entry of history.getEntries()) {
      if ((entry.parentId && affectedIds.has(entry.parentId)) || (entry.type === "branch_summary" && affectedIds.has(entry.fromId))) {
        affectedIds.add(entry.id);
      }
      const timingChanged = !getAgentTaskId(entry) && (removedIds.has(entry.id) || Boolean(entry.parentId && timedTurns.get(entry.parentId)));
      timedTurns.set(entry.id, timingChanged);
      if (
        (entry.type === "message" && entry.message.role === "toolResult" && toolCallIds.has(entry.message.toolCallId)) ||
        (entry.type === "custom" &&
          ["easyvideogenAttachments", "easyvideogenUserMessage"].includes(entry.customType) &&
          removedIds.has((entry.data as { messageId?: string } | undefined)?.messageId ?? "")) ||
        (entry.type === "custom" && entry.customType === "easyvideogenTiming" && timingChanged) ||
        ((entry.type === "compaction" || entry.type === "branch_summary") && affectedIds.has(entry.id)) ||
        (entry.type === "label" && removedIds.has(entry.targetId))
      ) {
        removedIds.add(entry.id);
      }
    }
    // ACT: 清除正文并保留树节点，避免分支、叶指针和实时回复的 user 锚点失效；摘要也不能带回已删内容。
    entries = [
      entries[0],
      ...history.getEntries().map((entry) => {
        if (!removedIds.has(entry.id)) return entry;
        const delivery = isUserEntry(entry) ? getAgentUserMessage(history, entry.id)?.delivery : undefined;
        return {
          type: "custom" as const,
          id: entry.id,
          parentId: entry.parentId,
          timestamp: new Date().toISOString(),
          customType: isUserEntry(entry) ? "easyvideogenDeletedUser" : "easyvideogenDeletedEntry",
          ...(delivery ? { data: { delivery } } : {}),
        };
      }),
    ];
    await writeWorkspaceFile(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return await getAgentSession(cwd, path);
  } finally {
    release();
  }
}

/**
 * 画布改名/移动后同步所有会话的固定画布绑定。
 * ACT: 会话只保存真实画布路径；这里在文件改名事务完成后重写绑定记录，不新增第二套绑定存储。
 */
export async function renameAgentCanvasBindings(cwd: string, previous: string, target: string, options: { sessionFile?: string } = {}) {
  const from = normalizeCanvasPath(previous);
  const to = normalizeCanvasPath(target);
  if (!from || !to || from === to) return { updatedSessions: 0 };
  const directory = await resolveWorkspacePath(cwd, ".agent/sessions").then(result => result.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!directory) return { updatedSessions: 0 };
  const files = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"));
  const changed: { path: string; content: string; original: string }[] = [];
  const renamePath = (value: string) => {
    const normalized = normalizeCanvasPath(value);
    if (!normalized || (normalized !== from && !normalized.startsWith(`${from}/`))) return undefined;
    return `${to}${normalized.slice(from.length)}`;
  };
  const rewrite = (entry: SessionEntry) => {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenCanvasBinding") return false;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const record = data as { canvasId?: unknown; canvasName?: unknown; lastCanvasId?: unknown };
    let changed = false;
    for (const key of ["canvasId", "lastCanvasId"] as const) {
      const raw = record[key];
      if (typeof raw !== "string") continue;
      // ACT: 旧记录里的 "./"、反斜杠先规范化再匹配，否则改名后绑定会静默留在旧路径。
      const next = renamePath(raw);
      if (!next) continue;
      record[key] = next;
      if (key === "canvasId") record.canvasName = canvasNameOfPath(next);
      changed = true;
    }
    return changed;
  };
  // ACT: Agent 正在改自己绑定的画布时，它整轮持着自己的会话文件锁；这个会话的绑定同步走内存历史，
  // 其它运行中会话仍按原规则拒绝（不能为了自己改名放掉别人的锁）。
  const selfPath = options.sessionFile && /^[\w-]+\.jsonl$/.test(options.sessionFile) ? resolve(directory, options.sessionFile) : undefined;
  const selfActive = selfPath ? getActiveAgentSession(selfPath) : undefined;
  for (const file of files) {
    const path = resolve(directory, file.name);
    if (selfActive && path === selfPath) continue;
    const original = await readFile(path, "utf8");
    const lines = original.split("\n");
    let modified = false;
    const next = lines.map(line => {
      if (!line.trim()) return line;
      let entry: SessionEntry;
      try { entry = JSON.parse(line) as SessionEntry; }
      catch { return line; }
      if (!rewrite(entry)) return line;
      modified = true;
      return JSON.stringify(entry);
    });
    if (modified) changed.push({ path, content: next.join("\n"), original });
  }
  let release: () => void;
  try { release = lockWorkspaceFiles(changed.map(item => item.path)); }
  catch (error) {
    throw Object.assign(new Error("有会话正在运行并占用会话文件，暂时无法同步画布绑定"), { status: 409, code: "AGENT_CANVAS_BINDING_BUSY", cause: error });
  }
  const written: typeof changed = [];
  const renamedProductions: string[] = [];
  let selfBindingUpdated = false;
  try {
    for (const item of changed) {
      // 读取到加锁之间可能有其它写入，避免覆盖新历史。
      if (await readFile(item.path, "utf8") !== item.original) throw Object.assign(new Error("会话已发生变化，请重试画布改名"), { status: 409 });
    }
    const affectedSessions = changed.map(item => basename(item.path));
    if (selfActive && selfPath && renamePath(readAgentCanvasBinding(selfActive.history)?.canvasId ?? "")) affectedSessions.push(basename(selfPath));
    for (const sessionFile of affectedSessions) {
      if (await renameProductionCanvasTargets(cwd, sessionFile, from, to)) renamedProductions.push(sessionFile);
    }
    for (const item of changed) {
      await writeWorkspaceFile(item.path, item.content);
      written.push(item);
    }
    if (selfActive) {
      if (getActiveAgentSession(selfPath!) !== selfActive) throw Object.assign(new Error("当前会话已变化，请重试画布改名"), { status: 409 });
      const binding = readAgentCanvasBinding(selfActive.history);
      const next = binding ? renamePath(binding.canvasId) : undefined;
      if (next && next !== binding?.canvasId) {
        selfActive.history.appendCustomEntry("easyvideogenCanvasBinding", { canvasId: next, canvasName: canvasNameOfPath(next) });
        const control = getAgentRunControlBySession(selfPath!);
        if (control && renamePath(control.canvasId)) control.canvasId = renamePath(control.canvasId)!;
        selfBindingUpdated = true;
      }
    }
  } catch (error) {
    for (const sessionFile of renamedProductions.reverse()) {
      await renameProductionCanvasTargets(cwd, sessionFile, to, from).catch(rollback => console.warn("[agent] 制作目标回滚失败", rollback));
    }
    for (const item of written.reverse()) {
      await writeWorkspaceFile(item.path, item.original).catch(rollback => console.warn("[agent] 会话绑定回滚失败", rollback));
    }
    throw error;
  } finally { release(); }
  return { updatedSessions: changed.length + (selfBindingUpdated ? 1 : 0) };
}

export async function createAgentConversation(cwd: string, child?: Omit<AgentSubAgent, "file" | "status">, canvas?: { id: string }, taskCanvas?: boolean, prepared?: { sessionFile: string; submissionId: string }) {
  const { path: directory } = await resolveWorkspacePath(cwd, ".agent/sessions", true);
  const history = prepared
    ? SessionManager.open(resolve(directory, prepared.sessionFile), directory, cwd)
    : SessionManager.create(cwd, directory, child ? { parentSession: child.parentFile } : undefined);
  const path = history.getSessionFile()!;
  history.appendCustomEntry("easyvideogenReasoning", { thinkingLevel: child?.thinkingLevel ?? null });
  if (canvas?.id && !child) {
    // ACT: 新建主 Agent 会话即固定当前画布，后续发送不再跟随用户切换的激活画布。
    const canvasId = canvas.id.replaceAll("\\", "/").replace(/^\.?\//, "");
    const { path: canvasPath } = await resolveWorkspacePath(cwd, canvasId);
    if (!await isCanvasFile(canvasPath)) throw Object.assign(new Error("当前画布文件不存在或不是有效画布，无法创建绑定会话"), { status: 400 });
    history.appendCustomEntry("easyvideogenCanvasBinding", { canvasId, canvasName: canvasNameOfPath(canvasId) });
  }
  if (taskCanvas && !child && canvas?.id) history.appendCustomEntry("easyvideogenTaskCanvas", { canvasId: canvas.id });
  if (prepared) history.appendCustomEntry("easyvideogenHomeSubmission", { submissionId: prepared.submissionId });
  if (child) {
    history.appendSessionInfo(child.name);
    history.appendCustomEntry("easyvideogenSubAgentInfo", { ...child, file: basename(path), status: "running" });
    if (child.providerId && child.modelId) history.appendModelChange(child.providerId, child.modelId);
    if (child.thinkingLevel) history.appendThinkingLevelChange(child.thinkingLevel);
  }
  // ACT: SDK 默认等首条回复才落盘；先保存会话头，让空对话也能被历史列表读取。
  await writeWorkspaceFile(path, [history.getHeader(), ...history.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n", true);
  return getAgentSession(cwd, path);
}

/** 首页提交的资源创建幂等记录：同一 submissionId 只对应一张画布和一个会话。 */
type AgentSubmissionResource = {
  version: 1 | 2;
  submissionId: string;
  canvasId: string;
  sessionFile?: string;
  canvasCreated?: boolean;
  sessionCreated?: boolean;
  createdAt: string;
};

const submissionCreateLocks = new Map<string, Promise<unknown>>();
function withSubmissionCreateLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = submissionCreateLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const guard = next.catch(() => undefined);
  submissionCreateLocks.set(key, guard);
  return next.finally(() => { if (submissionCreateLocks.get(key) === guard) submissionCreateLocks.delete(key); });
}

async function pathExists(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function reserveSubmissionCanvas(cwd: string) {
  for (let index = 1; index <= 10000; index += 1) {
    const canvasId = `画布${index}.json`;
    const { path } = await resolveWorkspacePath(cwd, canvasId, true);
    if (!await pathExists(path)) return canvasId;
  }
  throw new Error("无法创建新的画布文件");
}

export async function createAgentConversationForSubmission(cwd: string, submissionId: string, options: { canvasId?: string } = {}) {
  if (!/^[\w-]{1,128}$/.test(submissionId)) throw Object.assign(new Error("提交标识无效"), { status: 400, code: "AGENT_SUBMISSION_ID_INVALID" });
  const conflict = () => Object.assign(new Error("提交资源状态无法确认，请检查原画布与会话"), { status: 409, code: "AGENT_SUBMISSION_CONFLICT" });
  // 同工作区串行分配名称，创建意图在资源写入前持久化。
  return withSubmissionCreateLock(cwd, async () => {
    const { path: recordPath } = await resolveWorkspacePath(cwd, `.agent/submissions/${submissionId}.json`, true);
    const { path: directory } = await resolveWorkspacePath(cwd, ".agent/sessions", true);
    await mkdir(dirname(recordPath), { recursive: true });
    let record: AgentSubmissionResource | undefined;
    try { record = JSON.parse(await readFile(recordPath, "utf8")) as AgentSubmissionResource; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (record && (record.submissionId !== submissionId || !record.canvasId || (record.sessionFile && !/^[\w-]+\.jsonl$/.test(record.sessionFile)))) throw conflict();
    if (record && options.canvasId && normalizeCanvasPath(options.canvasId) !== record.canvasId) throw conflict();
    if (record?.sessionFile && (record.version === 1 || record.sessionCreated)) {
      return getAgentSession(cwd, resolve(directory, record.sessionFile));
    }
    if (!record) {
      const canvasId = options.canvasId ? normalizeCanvasPath(options.canvasId) : await reserveSubmissionCanvas(cwd);
      if (!canvasId) throw conflict();
      record = { version: 2, submissionId, canvasId, sessionFile: basename(SessionManager.create(cwd, directory).getSessionFile()!), ...(options.canvasId ? { canvasCreated: true } : {}), createdAt: new Date().toISOString() };
      await writeWorkspaceFile(recordPath, JSON.stringify(record), true);
    } else if (!record.sessionFile) {
      // 旧版未完成记录无法排除会话已经创建，出现候选时保留现场。
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      })) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        if (readAgentCanvasBinding(SessionManager.open(resolve(directory, entry.name), directory, cwd))?.canvasId === record.canvasId) throw conflict();
      }
      record = { ...record, version: 2, canvasCreated: true, sessionFile: basename(SessionManager.create(cwd, directory).getSessionFile()!) };
      await writeWorkspaceFile(recordPath, JSON.stringify(record));
    }
    const { path: canvasPath } = await resolveWorkspacePath(cwd, record.canvasId, true);
    if (!record.canvasCreated) {
      try {
        await writeWorkspaceFile(canvasPath, JSON.stringify({ easyvideogenCanvas: true, schemaVersion: 1, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, homeSubmissionId: submissionId }), true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const existing = JSON.parse(await readFile(canvasPath, "utf8"));
        if (existing?.homeSubmissionId !== submissionId) throw conflict();
      }
      record.canvasCreated = true;
      await writeWorkspaceFile(recordPath, JSON.stringify(record));
    }
    const sessionFile = record.sessionFile!;
    const path = resolve(directory, sessionFile);
    let conversation;
    if (await pathExists(path)) {
      const history = SessionManager.open(path, directory, cwd);
      if (!history.getEntries().some(entry => entry.type === "custom" && entry.customType === "easyvideogenHomeSubmission" && (entry.data as { submissionId?: string })?.submissionId === submissionId)) throw conflict();
      conversation = await getAgentSession(cwd, path);
    } else {
      conversation = await createAgentConversation(cwd, undefined, { id: record.canvasId }, true, { sessionFile, submissionId });
    }
    record.sessionCreated = true;
    await writeWorkspaceFile(recordPath, JSON.stringify(record));
    return conversation;
  });
}

export async function renameAgentSession(cwd: string, path: string, name: string) {
  const release = lockWorkspaceFiles([path]);
  try {
    const entries = parseSessionEntries(await readFile(path, "utf8"));
    if (entries[0]?.type !== "session") throw Object.assign(new Error("会话文件无效"), { status: 400 });
    const history = SessionManager.open(path, dirname(path), cwd);
    history.appendSessionInfo(name);
    return { name: history.getSessionName()! };
  } finally {
    release();
  }
}

export async function listAgentSessions(cwd: string, directory: string) {
  const files = new Set((await readdir(directory, { withFileTypes: true })).filter((item) => item.isFile()).map((item) => item.name));
  // ACT: 克隆项目会保留原项目的 .agent 会话，header.cwd 仍指向源项目；按当前目录里的实际文件列出历史，
  // 同时保留子会话过滤、文件存在过滤与修改时间排序。当前活动会话的 cwd 边界仍由调用方传入的 cwd 决定。
  const sessions = await SessionManager.listAll(directory);
  return Promise.all(sessions
    .filter((item) => files.has(basename(item.path)) && !item.parentSessionPath)
    .sort((left, right) => right.modified.getTime() - left.modified.getTime())
    .map(async (item) => {
      const session = await getAgentSession(cwd, item.path);
      return {
        file: basename(item.path),
        name: item.name || session.name,
        displayName: session.displayName,
        canvasId: session.canvasId,
        canvasName: session.canvasName,
        modified: item.modified,
        messageCount: item.messageCount,
      };
    }));
}

export type AgentCanvasBinding = { canvasId: string; canvasName: string };

export function canvasNameOfPath(canvasId: string) {
  return basename(canvasId).replace(/\.json$/i, "") || canvasId;
}

/** 读取会话的固定画布绑定；兼容旧记录 lastCanvasId，无绑定时返回 undefined。 */
export function readAgentCanvasBinding(history: SessionManager): AgentCanvasBinding | undefined {
  const entry = history.getEntries().findLast(entry => entry.type === "custom" && entry.customType === "easyvideogenCanvasBinding");
  if (entry?.type !== "custom" || !entry.data || typeof entry.data !== "object") return undefined;
  const data = entry.data as { canvasId?: unknown; canvasName?: unknown; lastCanvasId?: unknown };
  const rawCanvasId = typeof data.canvasId === "string" && data.canvasId.trim()
    ? data.canvasId.trim()
    : typeof data.lastCanvasId === "string" && data.lastCanvasId.trim() ? data.lastCanvasId.trim() : undefined;
  // ACT: 旧会话可能存着 "./sub/A.json" 或反斜杠；绑定只保存规范化后的工作区相对路径，大小写保持原样。
  const canvasId = rawCanvasId ? normalizeCanvasPath(rawCanvasId) : undefined;
  if (!canvasId) return undefined;
  const canvasName = typeof data.canvasName === "string" && data.canvasName.trim() ? data.canvasName.trim() : canvasNameOfPath(canvasId);
  return { canvasId, canvasName };
}

async function isCanvasFile(path: string) {
  try {
    const content = JSON.parse(await readFile(path, "utf8")) as { easyvideogenCanvas?: unknown };
    return content?.easyvideogenCanvas === true;
  } catch { return false; }
}

/**
 * 列出把指定画布作为固定绑定的会话；precheck 用它判断是否有会话正在运行（运行中改名会破坏绑定）。
 */
/**
 * 首轮 addCanvas 成功后立即写回本会话的固定画布绑定，重开即可直接定位该画布。
 * ACT: 只在尚无绑定且落点有效时写入；失败/空落点不写，已有绑定不被后续临时新建覆盖。
 */
export async function bindAgentConversationCanvas(cwd: string, sessionFile: string, canvasId: string) {
  if (!/^[\w-]+\.jsonl$/.test(sessionFile)) return false;
  const normalized = normalizeCanvasPath(canvasId);
  if (!normalized) return false;
  const { path } = await resolveWorkspacePath(cwd, `.agent/sessions/${sessionFile}`);
  const append = (history: SessionManager) => {
    const current = readAgentCanvasBinding(history);
    if (current && current.canvasId !== normalized) return false;
    if (!current) history.appendCustomEntry("easyvideogenCanvasBinding", { canvasId: normalized, canvasName: canvasNameOfPath(normalized) });
    const control = getAgentRunControlBySession(path);
    if (control && !control.canvasId) control.canvasId = normalized;
    return !current;
  };
  const active = getActiveAgentSession(path);
  if (active) return append(active.history);
  const release = lockWorkspaceFiles([path]);
  try {
    return append(SessionManager.open(path, dirname(path), cwd));
  } finally { release(); }
}

export async function readSessionCanvasBinding(cwd: string, sessionFile: string) {
  if (!/^[\w-]+\.jsonl$/.test(sessionFile)) return undefined;
  const { path } = await resolveWorkspacePath(cwd, `.agent/sessions/${sessionFile}`);
  return readAgentCanvasBinding(getActiveAgentSession(path)?.history ?? SessionManager.open(path, dirname(path), cwd));
}

export async function listCanvasBindingSessions(cwd: string, canvasPath: string): Promise<{ sessionFile: string; running: boolean }[]> {
  const target = normalizeCanvasPath(canvasPath);
  if (!target) return [];
  let directory: string | undefined;
  try {
    directory = (await resolveWorkspacePath(cwd, ".agent/sessions")).path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"));
  const result: { sessionFile: string; running: boolean }[] = [];
  for (const file of files) {
    const path = resolve(directory, file.name);
    let matched = false;
    try {
      const binding = readAgentCanvasBinding(getActiveAgentSession(path)?.history ?? SessionManager.open(path, dirname(path), cwd));
      matched = binding?.canvasId === target;
    } catch { continue; }
    if (matched) result.push({ sessionFile: file.name, running: !!getActiveAgentSession(path) || !!getAgentRunControlBySession(path) });
  }
  return result;
}

/**
 * 校验绑定画布仍真实存在。
 * ACT: 修复——只认会话里持久记录的显式绑定路径；文件被移走/删除时返回 undefined，由调用方明确失败。
 * 删除“按 basename 同名唯一即自动改绑”——单靠同名文件不能授权写入别的画布；真正的改名由
 * renameAgentCanvasBindings 在文件改名事务后重写持久绑定（显式改名映射）完成。
 */
export async function resolveAgentCanvasBinding(cwd: string, binding: AgentCanvasBinding | undefined) {
  if (!binding) return undefined;
  const canvasId = normalizeCanvasPath(binding.canvasId);
  if (!canvasId) return undefined;
  let root: string;
  try { root = await realpath(cwd); } catch { return undefined; }
  const withinRoot = (target: string) => {
    const local = relative(root, target);
    return Boolean(local) && local !== ".." && !local.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(local);
  };
  const direct = resolve(root, canvasId);
  if (!withinRoot(direct)) return undefined;
  let real: string;
  try { real = await realpath(direct); } catch { return undefined; }
  // ACT: 画布软链也必须解析到工作区边界内；指向工作区外/其他项目的画布不能被读取或注入。
  if (!withinRoot(real)) return undefined;
  if (await isCanvasFile(real)) return { ...binding, canvasId };
  return undefined;
}

// ACT: 快照/接管前先用持久回执收尾已完成的桥接调用：窗口已写盘但回传丢失时，
// 主 run 直接拿到已存结果，不会在新窗口重放时再执行一次；仍在等待的调用保持 pending。
async function reconcileAgentBridgeReceipts(cwd: string, file: string) {
  await Promise.all([
    reconcileTimelineCallsWithReceipts(cwd, file).catch(error => console.warn("[agent] 核对时间轴操作回执失败：", error)),
    reconcileCanvasCallsWithReceipts(cwd, file).catch(error => console.warn("[agent] 核对画布操作回执失败：", error)),
  ]);
}

type AgentAttachmentRecord = { data: z.infer<typeof agentUserMessageSchema>; entryId: string };

// ACT: 当前模型输入只由最新 compaction 与 firstKept 之后的条目构成；其余历史保留展示但不能当作模型仍可见。
function readContextCompaction(history: SessionManager, branch: SessionEntry[], attachmentMessages: Map<string, AgentAttachmentRecord>) {
  const compactionEntries = branch.filter((entry): entry is Extract<SessionEntry, { type: "compaction" }> => entry.type === "compaction");
  if (!compactionEntries.length) return { contextIds: undefined, contextCompaction: undefined };
  const contextIds = new Set(history.buildContextEntries().map((entry) => entry.id));
  const compactedMessageEntries = branch.filter((entry): entry is Extract<SessionEntry, { type: "message" }> => entry.type === "message" && !contextIds.has(entry.id));
  let compactedAttachments = 0;
  for (const entry of compactedMessageEntries) {
    for (const attachment of attachmentMessages.get(entry.id)?.data.attachments ?? []) {
      if (/^(image|video)\//.test(attachment.mimeType)) compactedAttachments += 1;
    }
  }
  const latest = compactionEntries.at(-1)!;
  const firstKeptEntryId = typeof latest.firstKeptEntryId === "string" && latest.firstKeptEntryId ? latest.firstKeptEntryId : undefined;
  const contextCompaction: AgentContextCompaction = {
    summary: typeof latest.summary === "string" ? latest.summary : "",
    tokensBefore: typeof latest.tokensBefore === "number" && Number.isFinite(latest.tokensBefore) ? latest.tokensBefore : 0,
    createdAt: latest.timestamp,
    ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
    compactedMessages: compactedMessageEntries.length,
    compactedAttachments,
    count: compactionEntries.length,
  };
  return { contextIds, contextCompaction };
}

/** ACT: 查询首页提交的持久受理回执（submissionId → userMessage/runId）。 */
export async function findAcceptedSubmission(cwd: string, sessionFile: string, submissionId: string) {
  if (!/^[\w-]+\.jsonl$/.test(sessionFile) || !submissionId) return undefined;
  try {
    const text = await readFile(resolve(cwd, ".agent/sessions", sessionFile), "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry: SessionEntry;
      try { entry = JSON.parse(line) as SessionEntry; } catch { continue; }
      if (entry.type !== "custom" || entry.customType !== "easyvideogenSubmission") continue;
      const data = entry.data as { submissionId?: unknown; messageId?: unknown; runId?: unknown } | undefined;
      if (data?.submissionId !== submissionId) continue;
      return {
        messageId: typeof data.messageId === "string" ? data.messageId : undefined,
        runId: typeof data.runId === "string" ? data.runId : undefined,
      };
    }
  } catch { /* 文件不存在/读取失败按查无回执处理 */ }
  return undefined;
}

/** 服务端三态：已受理 / 未受理 / 读取失败无法判断（不得当未受理而重发）。 */
export type AgentSubmissionAcceptance = "accepted" | "notAccepted" | "unknown";

export async function readSubmissionAcceptance(cwd: string, sessionFile: string, submissionId: string, options: { checkActive?: boolean } = {}): Promise<AgentSubmissionAcceptance> {
  if (!/^[\w-]+\.jsonl$/.test(sessionFile) || !submissionId) return "unknown";
  const path = resolve(cwd, ".agent/sessions", sessionFile);
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "notAccepted" : "unknown"; }
  let intent: { promptHash?: string } | undefined;
  let userAfterIntent = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: SessionEntry;
    try { entry = JSON.parse(line) as SessionEntry; } catch { return "unknown"; }
    if (!entry || typeof entry !== "object") return "unknown";
    if (entry.type === "message" && entry.message.role === "user" && intent) {
      userAfterIntent = true;
      const content = entry.message.content;
      const prompt = typeof content === "string" ? content : content.every(part => part.type === "text") ? content.map(part => part.text).join("") : undefined;
      // ACT: 受理回执未落盘时，只用持久的同次输入见证确认；旧记录或模板展开导致无法比对时保留未知。
      if (prompt !== undefined && intent.promptHash === createHash("sha256").update(prompt).digest("hex")) return "accepted";
      intent = undefined;
    }
    if (entry.type !== "custom") continue;
    const data = entry.data as { submissionId?: unknown; promptHash?: unknown } | undefined;
    if (entry.customType === "easyvideogenSubmission" && data?.submissionId === submissionId) return "accepted";
    if (entry.customType === "easyvideogenSubmissionIntent") {
      intent = data?.submissionId === submissionId ? { promptHash: typeof data.promptHash === "string" ? data.promptHash : undefined } : undefined;
    }
  }
  if (userAfterIntent || (options.checkActive !== false && getActiveAgentSession(path))) return "unknown";
  return "notAccepted";
}

export async function getAgentSession(cwd: string, path: string) {
  const active = getActiveAgentSession(path);
  // ACT: 快照是 attach/takeover 的第一步；先按持久回执收尾待回传的写调用，回放列表才不会包含已完成操作。
  if (active) await reconcileAgentBridgeReceipts(cwd, basename(path));
  // ACT: 打开/刷新会话（服务端 attach 路径）时消费离线期间结算的任务回执，不依赖在线窗口猜归属。
  if (!active) await consumeSessionMediaCompletions(cwd, basename(path)).catch(error => console.warn("[agent] 接回离线媒体任务回执失败：", error));
  // ACT: 快照序号必须在构建消息之前取。构建期间新到的事件序号更大，才能被增量回放补上；
  // 若构建完再取，这段时间的事件既不在快照里，又被 `<= after` 过滤掉，造成静默丢事件。
  const snapshotStreamOffset = active ? getAgentStreamOffset(cwd, basename(path)) : 0;
  const storedEntries = active
    ? [active.history.getHeader()!, ...active.history.getEntries()]
    : parseSessionEntries(await readFile(path, "utf8"));
  const entries = restoreReplyCheckpoints(storedEntries as SessionEntry[], active?.runId) as typeof storedEntries;
  if (entries[0]?.type !== "session") throw Object.assign(new Error("会话文件无效"), { status: 400 });
  const partial = active?.session?.agent.state.streamingMessage;
  if (partial?.role === "assistant") entries.push({
    type: "message", id: "streaming", parentId: active!.history.getLeafId(), timestamp: new Date().toISOString(), message: partial,
  });
  const messageIndices = new Map(active ? entries.slice(active.entryOffset + 1)
    .filter(entry => entry.type === "message" && entry.message.role === "assistant")
    .map((entry, index) => [(entry as SessionEntry).id, index + 1]) : []);
  const history = SessionManager.inMemory(cwd, undefined, entries);
  const branch = history.getBranch();
  const interruptedRuns = new Map<string, string>();
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenRunState") continue;
    const data = entry.data as { runId?: string; status?: string } | undefined;
    if (data?.runId && data.status === "running") interruptedRuns.set(data.runId, entry.id);
    else if (data?.runId) interruptedRuns.delete(data.runId);
  }
  if (active) interruptedRuns.delete(active.runId);
  const interruptedEntries = new Set(interruptedRuns.values());
  const reasoning = branch.findLast(entry => entry.type === "custom" && entry.customType === "easyvideogenReasoning");
  const reasoningSelection = z.object({ thinkingLevel: z.enum(thinkingLevels).nullable() }).safeParse(reasoning?.type === "custom" ? reasoning.data : undefined);
  const attachmentMessages = new Map<string, AgentAttachmentRecord>(
    branch.flatMap((entry) => {
      if (entry.type !== "custom" || !["easyvideogenAttachments", "easyvideogenUserMessage"].includes(entry.customType)) return [];
      const parsed = agentUserMessageSchema.safeParse(entry.data);
      // ACT: 同时保留 custom entry id，恢复历史按 customEntryId 生成的图片 offload 记录。
      return parsed.success ? [[parsed.data.messageId, { data: parsed.data, entryId: entry.id }] as const] : [];
    })
  );
  const toolResults = new Map(
    branch.flatMap((entry) =>
      entry.type === "message" && entry.message.role === "toolResult" ? [[entry.message.toolCallId, entry.message] as const] : []
    )
  );
  // ACT: 有效卸载状态 = 历史 offload − 后续 restore；预算恢复后的图片必须重新显示为可见/进入请求。
  const offloadedImages = collectImageOffloadState(branch).offloaded;
  // ACT: 已发送状态只认请求成功后的确认记录；旧记录缺省 imageSent 时按历史兼容视为已发送。
  const sentImages = collectImageSentState(branch);
  const { contextIds, contextCompaction } = readContextCompaction(history, branch, attachmentMessages);
  const isCompactedEntry = (entryId: string) => contextIds !== undefined && !contextIds.has(entryId);
  // ACT: 压缩后被重新回灌的图片会在最新 compaction 之后留下 restore 记录；按附件实际可见性展示，
  // 不能只因 message.compacted 就断言“本次模型输入不再包含这些附件”。
  const latestCompactionIndex = branch.findLastIndex(entry => entry.type === "compaction");
  const reenteredImages = new Set<string>();
  if (latestCompactionIndex >= 0) {
    for (const entry of branch.slice(latestCompactionIndex + 1)) {
      if (entry.type !== "custom" || entry.customType !== "easyvideogenImageRestore") continue;
      const data = entry.data as { images?: unknown } | undefined;
      if (Array.isArray(data?.images)) for (const id of data.images) if (typeof id === "string") reenteredImages.add(id);
    }
  }
  let replyTo: string | undefined;
  let delivery: AgentMessageDelivery | undefined;
  const entriesMessages = branch.flatMap<SessionMessage>((entry) => {
    if (entry.type === "custom" && interruptedEntries.has(entry.id)) {
      const content = "上次任务因服务退出而中断，已保留执行记录。请检查现有生成任务后继续；不会自动重新提交。";
      return [{ id: entry.id, entryId: entry.id, role: "system", content, parts: [{ id: entry.id, type: "text", content }] }];
    }
    if (entry.type === "custom" && entry.customType === "easyvideogenEvent") {
      const event = entry.data as AgentEvent;
      if (isDiagnostic(event)) return mainChatDiagnostic(event) ? [diagnosticMessage(event, entry.id)] : [];
    }
    if (entry.type === "custom" && entry.customType === "easyvideogenDeletedUser") {
      replyTo = entry.id;
      const parsed = agentUserMessageSchema.shape.delivery.safeParse((entry.data as { delivery?: unknown } | null)?.delivery);
      delivery = parsed.success ? parsed.data : undefined;
    }
    if (entry.type === "custom_message" && taskNoticeTypes.has(entry.customType)) {
      // ACT: 任务通知仍保留在会话与模型上下文里，主聊天不再投影（只有需要用户操作的内容才进入界面）。
      return [];
    }
    if (entry.type === "custom_message" && entry.customType === "subAgentReport") {
      const details = entry.details as { id?: string; file: string; name: string; content?: string };
      const content = details.content ?? (typeof entry.content === "string" ? entry.content : getToolResultText(entry.content));
      return [{
        id: details.id ?? entry.id, entryId: entry.id, replyTo: undefined, role: "assistant" as const,
        content, parts: [{ id: details.id ?? entry.id, type: "text", content }], error: undefined,
        attachments: undefined, report: { file: details.file, name: details.name },
        ...(isCompactedEntry(entry.id) ? { compacted: true } : {}),
      }];
    }
    if (entry.type === "custom_message" && entry.customType === "agentMessage") {
      const details = entry.details as AgentPeerMessage;
      const { id, content, ...agentMessage } = details;
      if (details.startsTurn) { replyTo = id; delivery = undefined; }
      return [{
        id, entryId: entry.id, role: "assistant", content, agentMessage,
        parts: [{ id, type: "text", content }],
        ...(isCompactedEntry(entry.id) ? { compacted: true } : {}),
      }];
    }
    if (entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant")) return [];
    const message = entry.message;
    const attachmentRecord = message.role === "user" ? attachmentMessages.get(entry.id) : undefined;
    const attachmentMessage = attachmentRecord?.data;
    if (message.role === "user") {
      replyTo = entry.id;
      delivery = attachmentMessage?.delivery;
    }
    const attachments = attachmentMessage?.attachments;
    const compacted = isCompactedEntry(entry.id);
    // ACT: 可见性按具体附件计算（图片/视频/文档各自 visible/offloaded），不再因一张图卸载把整条消息标成不可见；
    // 消息级 attachmentsVisible 保留给旧客户端兼容。图片/视频共用 mediaIndex，文档不占位。
    const attachmentVisibility = attachmentVisibilityForMessage({
      attachments,
      offloaded: offloadedImages,
      sent: sentImages,
      messageId: entry.id,
      attachmentEntryId: attachmentRecord?.entryId,
      legacyEntryIds: [entry.id, attachmentRecord?.entryId],
      legacyContentIndices: mediaContentPartIndices(message.content),
      compacted,
      ...(reenteredImages.size ? { reentered: reenteredImages } : {}),
    });
    const visibleAttachments = attachments?.map((attachment, index) => ({ ...attachment, ...attachmentVisibility[index]! }));
    const attachmentsCompacted = compacted && !!attachments?.length && attachmentVisibility.some(item => !item.visible);
    let attachmentsVisible = attachments?.length ? attachmentVisibility.every(item => item.visible) : undefined;
    const parts =
      message.role === "assistant"
        ? message.content
            .map((part, index) => {
              const id = `${messageIndices.get(entry.id) ?? entry.id}:${index}`;
              if (part.type === "text") return { id, type: "text" as const, content: part.text };
              if (part.type === "thinking") return { id, type: "thinking" as const, content: part.thinking, collapsed: true };
              if (part.type === "toolCall") {
                const result = toolResults.get(part.id);
                const status = !result || result.details?.easyvideogenInterrupted === true ? "interrupted" as const : result.isError ? "error" as const : "success" as const;
                const resultText = result ? getToolResultText(result.content) : undefined;
                const media = result && resultText !== undefined ? mediaSummary(part.name, status, resultText, result.details) : undefined;
                return {
                  id,
                  type: "tool" as const,
                  tool: active?.tools.get(part.id) ?? {
                    id: part.id,
                    name: part.name,
                    args: part.arguments,
                    status,
                    ...(resultText !== undefined ? { result: resultText } : {}),
                    ...(media ? { media } : {}),
                  },
                };
              }
            })
            .filter((part) => part !== undefined)
        : [];
    const content =
      message.role === "assistant"
        ? ""
        : attachmentMessage?.content ??
          (typeof message.content === "string"
            ? message.content
            : message.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join(""));
    const cancelled = message.role === "assistant" && message.stopReason === "aborted"
      && ["The operation was aborted.", "已停止生成"].includes(message.errorMessage ?? "");
    const error = cancelled
      ? translateMessage("已停止生成")
      : message.role === "assistant" && message.errorMessage ? translateMessage(message.errorMessage) : undefined;
    return [
      {
        id: entry.id,
        entryId: entry.id,
        replyTo: message.role === "assistant" ? replyTo : undefined,
        role: message.role,
        content,
        parts,
        error,
        attachments: visibleAttachments,
        attachmentsVisible,
        ...(compacted ? { compacted: true } : {}),
        ...(attachmentsCompacted ? { attachmentsCompacted: true } : {}),
        mentions: attachmentMessage?.mentions,
        queueId: attachmentMessage?.queueId,
        delivery,
        report: undefined,
      },
    ];
  });
  const groupedMessages: typeof entriesMessages = [];
  for (const message of entriesMessages) {
    if (message.role === "system" && groupedMessages.some(previous => previous.id === message.id)) continue;
    const previous = groupedMessages.at(-1);
    if (message.role === "assistant" && message.replyTo && previous?.role === "assistant" && previous.replyTo === message.replyTo) {
      previous.parts.push(...message.parts);
      previous.error = [...new Set([previous.error, message.error].filter(Boolean))].join("\n") || undefined;
      // ACT: 同一轮跨压缩边界合并时，任一较早片段已压缩就标记整条“已压缩”，不把被移出的过程当作仍在模型上下文。
      if (message.compacted) previous.compacted = true;
    } else groupedMessages.push(message);
  }
  // ACT: 同轮的工具调用与多步回复合并后，只拼接一次正文。
  for (const message of groupedMessages) {
    if (message.role === "assistant" && !message.report && !message.agentMessage) message.content = message.parts.flatMap(part => part.type === "text" ? [part.content] : []).join("\n\n");
  }
  const activeReply = active && replyTo ? groupedMessages.findLast(message =>
    message.role === "assistant" && !message.report && !message.agentMessage && message.replyTo === replyTo && messageIndices.has(message.entryId)
  ) : undefined;
  if (activeReply) activeReply.streaming = true;
  const messages = groupedMessages.filter((message) => (message.role === "assistant" ? message.content.trim() : message.content)
    || message.parts.some(part => part.type === "tool" || part.content.trim()) || message.error || message.attachments?.length || message.mentions?.length);
  // ACT: 在途诊断可能早于持久条目落盘；快照必须带上它们的可见内容，不能只确认流序号却丢掉提示。
  const buffered = agentStreams.get(sessionKey(path))?.events ?? [];
  for (const event of buffered) {
    if (!isDiagnostic(event) || !mainChatDiagnostic(event)) continue;
    const id = event.eventId ?? (event.type === "warning" ? `warning:${event.blockId ?? event.message}` : `${event.type}:${"message" in event ? event.message : event.runId}`);
    const diagnostic = diagnosticMessage(event, id);
    if (!messages.some(message => message.id === diagnostic.id)) messages.push(diagnostic);
  }
  const firstUserMessage = messages.find((item) => item.role === "user");
  const context = history.buildSessionContext();
  const lastReply = history.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  const model =
    lastReply?.type === "message" && lastReply.message.role === "assistant"
      ? { provider: lastReply.message.provider, modelId: lastReply.message.model }
      : context.model;
  const providers = conf.get("settings", {}).customProviders;
  const provider = providerSchema.safeParse(Array.isArray(providers) ? providers.find((item) => item?.id === model?.provider) : undefined);
  const configuredModel = provider.success ? provider.data.models.find((item) => item.id === model?.modelId) : undefined;
  const canvasBinding = await resolveAgentCanvasBinding(cwd, readAgentCanvasBinding(history));
  const subAgents = new Map<string, AgentSubAgent>();
  for (const entry of history.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenSubAgent") continue;
    const agent = entry.data as AgentSubAgent;
    const child = getActiveAgentSession(resolve(dirname(path), agent.file));
    const interrupted = agent.status === "running" && !active && !child;
    subAgents.set(agent.file, { ...(interrupted ? { ...agent, status: "cancelled" as const, result: translateMessage("上次运行已中断") } : agent), runId: child?.runId });
  }
  const name = history.getSessionName() || (firstUserMessage?.content.trim() || firstUserMessage?.attachments?.[0]?.name)?.slice(0, 60) || translateMessage("新对话");
  // ACT: 画布名作为元数据计算展示，不写回会话标题；手动重命名主题不会重复拼接后缀。
  const displayName = canvasBinding && !getParentSessionFile(history) && name !== translateMessage("新对话")
    ? `${name}｜${canvasBinding.canvasName}` : name;
  return {
    file: basename(path),
    name,
    displayName,
    canvasId: canvasBinding?.canvasId,
    canvasName: canvasBinding?.canvasName,
    messages,
    stats: getAgentStats(history),
    contextUsage: getAgentContext(history, active?.session?.model?.contextWindow ?? (configuredModel && model ? getModelLimits(model.provider, configuredModel).contextWindow : 0)),
    // ACT: 压缩摘要与计数随快照下发；刷新/重开时界面仍能说明哪些早期内容已不在模型上下文，摘要只读展示。
    ...(contextCompaction ? { contextCompaction } : {}),
    providerId: model?.provider,
    modelId: model?.modelId,
    thinkingLevel: reasoningSelection.success ? reasoningSelection.data.thinkingLevel ?? undefined : context.thinkingLevel,
    parentFile: getParentSessionFile(history),
    subAgents: [...subAgents.values()],
    running: Boolean(active),
    execution: active?.execution?.state,
    runId: active?.runId,
    // ACT: 控制态随会话快照下发，只读跟随窗口不必等到下次刷新才知道无人值守开关变化。
    control: active ? agentRunControlView(getAgentRunControlBySession(path)) ?? null : null,
    // ACT: 制作进度随快照下发，刷新/换窗口后仍能看到同一份服务端记录；前端只做只读摘要展示。
    production: await readProductionProgress(cwd, basename(path), {
      compact: true,
      ...(getAgentRunControlBySession(path)?.branchId
        ? { branchId: getAgentRunControlBySession(path)!.branchId }
        : getAgentRunControlBySession(path)?.canvasId
          ? { canvasPath: getAgentRunControlBySession(path)!.canvasId }
          : {}),
    }).catch(() => undefined) ?? null,
    streamOffset: snapshotStreamOffset,
    // ACT: 快照只读：不在这里申请执行代次或标 dispatched；重新授予执行权只在窗口成功接入后进行。
    pendingCalls: [],
    queue: getAgentQueue(active),
  };
}

function mainChatDiagnostic(event: DiagnosticEvent) {
  // ACT: 主聊天只展示需要用户操作的 warning；其余诊断仅留在会话记录里，不进入界面。
  return event.type === "warning" && event.needsAction === true;
}

function diagnosticMessage(event: DiagnosticEvent, fallbackId: string): SessionMessage {
  const taskNotice = event.type === "notice" ? event.taskNotice : undefined;
  const blockId = event.type === "warning" ? event.blockId : undefined;
  const id = event.type === "notice" && taskNotice ? `taskNotice:${event.requestId}` : event.eventId ?? fallbackId;
  const content = event.type === "mediaReceipt"
    ? mediaReceiptText(event)
    : event.message;
  return {
    id, entryId: fallbackId, role: "system", content, parts: [{ id, type: "text", content }],
    ...(taskNotice ? { taskNotice } : {}),
    ...(blockId ? { blockId } : {}),
  };
}

function mediaReceiptShotLabel(shotId: string | null | undefined) {
  const id = shotId?.trim();
  if (!id) return "未归属素材";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return "某个镜头";
  return id;
}

function mediaReceiptText(event: Extract<DiagnosticEvent, { type: "mediaReceipt" }>) {
  const grouped = new Map<string, number>();
  for (const item of event.byShotId) {
    const label = mediaReceiptShotLabel(item.shotId);
    grouped.set(label, (grouped.get(label) ?? 0) + item.quantity);
  }
  const details = [...grouped].map(([label, quantity]) => `${label} ${quantity} 次`).join("；");
  const tasks = Array.isArray(event.tasks) ? event.tasks : [];
  if (!tasks.length) return `本轮生成 ${event.totalQuantity} 次${details ? `：${details}` : ""}`;
  const shotIds = new Set<string>();
  const groups = new Map<string, string[]>();
  let attempts = 0;
  let retries = 0;
  for (const task of tasks) {
    const shotId = typeof task.shotId === "string" ? task.shotId.trim() : "";
    if (shotId) shotIds.add(shotId);
    const key = shotId || "未归属素材";
    const quantity = typeof task.quantity === "number" && Number.isFinite(task.quantity) && task.quantity > 0 ? task.quantity : 1;
    attempts += quantity;
    if (task.retryOfTaskId) retries += 1;
    groups.set(key, [...(groups.get(key) ?? []), task.status]);
  }
  // ACT: 同一镜头以最终结果为准：先失败后重试成功只计成功。
  const succeeded = [...groups.values()].filter(statuses => statuses.includes("succeeded")).length;
  const failed = [...groups.values()].filter(statuses => !statuses.includes("succeeded") && statuses.at(-1) === "failed").length;
  const unknown = [...groups.values()].filter(statuses => !statuses.includes("succeeded") && statuses.at(-1) !== "failed").length;
  const summary = `镜头 ${shotIds.size} 个 · 生成 ${attempts} 次 · 成功 ${succeeded} · 失败 ${failed}`
    + `${retries ? ` · 重试 ${retries}` : ""}${unknown ? ` · 未知 ${unknown}（不计成功）` : ""}`;
  return `${summary}${details ? `；明细：${details}` : ""}`;
}

export function getToolResultText(content: { type: string; text?: string }[]) {
  return content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
}

export function getAgentStats(history: SessionManager, timing?: { outputTokens: number; decodeMs: number }) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let outputTokens = timing?.outputTokens ?? 0;
  let decodeMs = timing?.decodeMs ?? 0;
  for (const entry of history.getBranch()) {
    const usage =
      entry.type === "compaction" || entry.type === "branch_summary"
        ? entry.usage
        : entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")
        ? entry.message.usage
        : undefined;
    if (usage) {
      tokens.input += usage.input;
      tokens.output += usage.output;
      tokens.cacheRead += usage.cacheRead;
      tokens.cacheWrite += usage.cacheWrite;
    }
    // ACT: 旧会话中的历史恢复决策条目仍保留用量统计，避免历史统计丢账；新运行不再写入该条目。
    if (entry.type === "custom" && entry.customType === "easyvideogenRecovery") {
      const usage = (entry.data as { usage?: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown } } | undefined)?.usage;
      if (usage && typeof usage.input === "number" && typeof usage.output === "number") {
        tokens.input += usage.input;
        tokens.output += usage.output;
        tokens.cacheRead += typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
        tokens.cacheWrite += typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
      }
    }
    if (entry.type === "custom" && entry.customType === "easyvideogenTiming") {
      const timing = entry.data as { outputTokens?: number; decodeMs?: number } | undefined;
      if (
        typeof timing?.outputTokens === "number" &&
        Number.isFinite(timing.outputTokens) &&
        timing.outputTokens > 0 &&
        typeof timing.decodeMs === "number" &&
        Number.isFinite(timing.decodeMs) &&
        timing.decodeMs > 0
      ) {
        outputTokens += timing.outputTokens;
        decodeMs += timing.decodeMs;
      }
    }
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return { tokens, tokensPerSecond: decodeMs > 0 ? (outputTokens * 1000) / decodeMs : undefined };
}

export function getAgentContext(history: SessionManager, contextWindow = 0) {
  if (contextWindow <= 0) return undefined;
  const branch = history.getBranch();
  const compactionIndex = branch.findLastIndex((entry) => entry.type === "compaction");
  const recent = branch.slice(compactionIndex + 1);
  const usage = getLastAssistantUsage(recent);
  const messages = history.buildSessionContext().messages;
  const usageIndex = messages.findLastIndex((message) => message.role === "assistant" && message.usage === usage);
  const deletedAfterReply = branch.some(
    (entry) =>
      entry.type === "custom" &&
      (entry.customType === "easyvideogenDeletedUser" || entry.customType === "easyvideogenDeletedEntry") &&
      Date.parse(entry.timestamp) >= (messages[usageIndex]?.timestamp ?? 0)
  );
  // ACT: 压缩后先按摘要与保留消息估算，首条新回复后再使用模型 usage。
  const tokens =
    usage && usageIndex >= 0 && !deletedAfterReply
      ? calculateContextTokens(usage) + messages.slice(usageIndex + 1).reduce((total, message) => total + estimateTokens(message), 0)
      : messages.reduce((total, message) => total + estimateTokens(message), 0);
  return { tokens, contextWindow, percent: (tokens / contextWindow) * 100 };
}
