import { z } from "zod";
import { basename, dirname, extname, resolve } from "node:path";
import { readFile, readdir } from "@easyvideogen/file";
import { calculateContextTokens, estimateTokens, getLastAssistantUsage, parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, FileEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { AgentEvent, AgentMention, AgentMessageDelivery, AgentPeerMessage, AgentQueue, AgentQueuedMessage, AgentSubAgent, AgentToolCall } from "@/agent/runtime/types";
import { mediaSummary } from "@/agent/runtime/mediaStatus";
import { agentMentionsSchema } from "@/agent/runtime/mentions";
import conf from "@/utils/conf";
import { providerSchema, getModelLimits } from "@/utils/ai";
import { lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { getReadableFileMimeType } from "@/lib/documentFormats";
import { thinkingLevels } from "@/lib/modelReasoning";
import { translateMessage } from "@/lib/i18n";
import { isPendingCanvasCall } from "@/agent/bridge/canvas";
import { isPendingTimelineCall } from "@/agent/bridge/timeline";
import { isPendingQuestion } from "@/agent/bridge/question";
import { forgetAgentRunInput, getAgentRunControlBySession } from "@/agent/runtime/control";

export const agentAttachmentsSchema = z
  .array(
    z.strictObject({
      name: z.string().min(1).max(255),
      path: z.string().min(1).max(4096),
      mimeType: z.string().min(1).max(128),
      // ACT: 发送时的真实注入状态，供刷新后区分“用户已上传”和“当前模型上下文可见/已截断”。
      imageSent: z.boolean().optional(),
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
  forgetQueuedMessage?: (message: UserMessage) => void;
  abort(): Promise<void>;
};
type SessionMessage = {
  id: string; entryId: string; role: "user" | "assistant"; content: string; replyTo?: string; error?: string;
  streaming?: boolean;
  queueId?: string;
  attachments?: z.infer<typeof agentAttachmentsSchema>; attachmentsVisible?: boolean; report?: { file: string; name: string };
  agentMessage?: Omit<AgentPeerMessage, "id" | "content">;
  mentions?: AgentMention[];
  delivery?: AgentMessageDelivery;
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

export function registerAgentRun(run: ActiveAgentRun) {
  if (activeRuns.has(run.runId)) throw Object.assign(new Error("Agent 请求标识已存在"), { status: 409 });
  activeRuns.set(run.runId, run);
  return () => { activeRuns.delete(run.runId); };
}

export async function stopAgentRuns(cwd: string, runIds: string[]) {
  const directory = sessionKey(cwd);
  await Promise.all([...new Set(runIds)].map(async runId => {
    const run = activeRuns.get(runId);
    if (!run) return;
    const path = await run.directory;
    if (!path || sessionKey(path) !== directory || activeRuns.get(runId) !== run) return;
    run.abort();
    await run.finished;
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
  events: AgentEvent[];
  writer?: (event: AgentEvent) => void;
  /** 单调递增的写入序号；快照用它标记已落下的增量，续接只回放序号更大的事件。 */
  sequence: number;
  eventSequences: WeakMap<AgentEvent, number>;
};
// ACT: 断线不杀任务：本轮事件留一份内存缓冲，页面刷新或切换后重新接入即可续上。
// 文本和工具事件按块合并，容量与该轮真实产出同阶；重试先清掉被重写的块，回放不会拼出两次尝试的内容。
// 多进程部署时这份缓冲需要跨进程共享，当前按单进程设计。
const agentStreams = new Map<string, AgentEventStream>();

export function isAgentStreamBusy(cwd: string, file: string) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  return Boolean(agentStreams.get(key)?.writer);
}

function appendStreamEvent(events: AgentEvent[], event: AgentEvent): AgentEvent {
  if (event.type === "retry") {
    for (let index = events.length - 1; index >= 0; index--) {
      const item = events[index]!;
      if ("blockId" in item && typeof item.blockId === "string" && item.blockId.startsWith(event.blockPrefix)) events.splice(index, 1);
    }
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

export function openAgentStream(cwd: string, file: string, writer: (event: AgentEvent) => void) {
  const key = sessionKey(resolve(cwd, ".agent/sessions", file));
  const stream = agentStreams.get(key) ?? { events: [], sequence: 0, eventSequences: new WeakMap<AgentEvent, number>() };
  // ACT: 兼容热更新前已存在的内存流，缺少序号字段时按旧事件补齐。
  stream.sequence ??= 0;
  stream.eventSequences ??= new WeakMap<AgentEvent, number>();
  // ACT: 同一会话同时只允许一个 writer；写入时原子判定并拒绝覆盖，
  // 避免"先检查后写入"之间另一窗口接入被静默夺走写端。
  if (stream.writer) return { busy: true as const };
  stream.writer = writer;
  agentStreams.set(key, stream);
  return {
    busy: false as const,
    push(event: AgentEvent) {
      const stored = appendStreamEvent(stream.events, event);
      stream.sequence += 1;
      stream.eventSequences.set(stored, stream.sequence);
      // ACT: 写入失败只说明这条连接断了，任务本身不能因此中断。
      try { stream.writer?.(event); } catch { stream.writer = undefined; }
    },
    detach(target: (event: AgentEvent) => void) {
      if (stream.writer === target) stream.writer = undefined;
    },
    close() {
      if (stream.writer === writer) stream.writer = undefined;
    },
  };
}

export function releaseAgentStream(cwd: string, file: string) {
  const path = resolve(cwd, ".agent/sessions", file);
  // ACT: 排队请求可先于主回合结束返回，活动会话仍持有事件缓冲。
  if (!getActiveAgentSession(path)) agentStreams.delete(sessionKey(path));
}

export function getAgentStreamOffset(cwd: string, file: string) {
  return agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)))?.sequence ?? 0;
}

// ACT: 断线恢复不能只靠 streamOffset；快照序号之前的 pending 桥接调用已经“落下”，
// 但仍必须由前端执行并回传。这里按真实 pending 状态单独取出，与增量回放相互独立。
// ACT: 子 Agent 的桥接事件包在 subAgentEvent 里，必须递归收集；否则它们既不在 pending 名单，
// 又因序号不大于 offset 而不回放，只能等满超时。
// ACT: 等待回答的提问也属于「已落下但仍需恢复」的调用；快照里已有卡片时重放只更新同一 callId。
export function getPendingAgentBridgeEvents(cwd: string, file: string) {
  const stream = agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)));
  if (!stream) return [];
  // ACT: 递归保留每层 subAgentEvent 的 file/runId；只返回内层调用会让前端把子会话提问当成主会话事件处理。
  const collect = (event: AgentEvent): AgentEvent | undefined => {
    if (event.type === "subAgentEvent") {
      const inner = collect(event.event);
      return inner ? { ...event, event: inner } : undefined;
    }
    if (event.type === "canvasCall") return isPendingCanvasCall(event.callId) ? event : undefined;
    if (event.type === "timelineCall") return isPendingTimelineCall(event.callId) ? event : undefined;
    if (event.type === "question") return isPendingQuestion(event.callId) ? event : undefined;
    return undefined;
  };
  const pending: AgentEvent[] = [];
  for (const event of stream.events) {
    const item = collect(event);
    if (item) pending.push(item);
  }
  return pending;
}

export function attachAgentStream(cwd: string, file: string, writer: (event: AgentEvent) => void, after = 0) {
  const stream = agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)));
  if (!stream) return undefined;
  if (stream.writer) return { busy: true as const };
  stream.writer = writer;
  // ACT: 接入先拿快照再接流；after 是快照落下时的写入序号。文本块会原地更新，
  // 只回放序号更大的事件（包含快照后继续增长的同一文本块），避免重建整轮助手消息，也不漏增量。
  return {
    replay: stream.events.filter(event => (stream.eventSequences.get(event) ?? (after === 0 ? 1 : 0)) > after),
    detach() { if (stream.writer === writer) stream.writer = undefined; },
  };
}

export function takeoverAgentStream(cwd: string, file: string, writer: (event: AgentEvent) => void, after = 0) {
  const stream = agentStreams.get(sessionKey(resolve(cwd, ".agent/sessions", file)));
  if (!stream) return undefined;
  const previous = stream.writer;
  stream.writer = writer;
  // ACT: 先换写端再通知旧连接，旧连接断开时的 detach 不会把新写端清掉；接管只换接收方，不重启任务。
  if (previous) {
    try { previous({ type: "evicted" }); } catch { /* 旧连接已断，忽略通知失败 */ }
  }
  return {
    replay: stream.events.filter(event => (stream.eventSequences.get(event) ?? (after === 0 ? 1 : 0)) > after),
    detach() { if (stream.writer === writer) stream.writer = undefined; },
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
  const { path } = await resolveWorkspacePath(cwd, `.agent/sessions/${file}`);
  const active = getActiveAgentSession(path);
  if (active) return update(active.history, active);
  const release = lockWorkspaceFiles([path]);
  try {
    const pending = update(SessionManager.open(path, dirname(path), cwd));
    if (pending) await pending;
  } finally { release(); }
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

// ACT: 异步节点通知只投递任务发起时的主会话；非活跃会话先持久化，重新打开该会话时再恢复，绝不回退到最近会话。
export async function reportWorkspaceError(cwd: string, message: string, details: { source: string; nodeId?: string; taskId?: string; sessionFile?: string }) {
  const content = `系统通知：节点任务失败（来源：${details.source}${details.nodeId ? `，节点：${details.nodeId}` : ""}${details.taskId ? `，任务：${details.taskId}` : ""}）\n\n${message}\n\n这不是用户的新指令，请向用户说明失败原因，并按需重试或调整参数。`;
  if (details.sessionFile) {
    await updateAgentSession(cwd, details.sessionFile, (history, active) => {
      if (active?.session) return active.session.sendCustomMessage({ customType: "easyvideogenNodeError", content, display: true, details }, { deliverAs: "steer" });
      history.appendCustomMessageEntry("easyvideogenNodeError", content, true, details);
    });
    return;
  }
  // ACT: 仅兼容提交前失败等没有任务标识的同步错误；持久任务必须提供 sessionFile。
  const active = getActiveWorkspaceSession(cwd);
  if (active?.session) await active.session.sendCustomMessage({ customType: "easyvideogenNodeError", content, display: true, details }, { deliverAs: "steer" });
}

export async function reportWorkspaceResult(cwd: string, message: string, details: { source: string; nodeId?: string; taskId?: string; sessionFile: string }) {
  const content = `系统通知：节点任务已完成（来源：${details.source}${details.nodeId ? `，节点：${details.nodeId}` : ""}${details.taskId ? `，任务：${details.taskId}` : ""}）\n\n${message}\n\n这不是用户的新指令。请检查实际产物，确认满足原目标后再继续后续制作；不要仅凭任务成功就宣称质量合格。`;
  await updateAgentSession(cwd, details.sessionFile, (history, active) => {
    if (active?.session) return active.session.sendCustomMessage({ customType: "easyvideogenNodeResult", content, display: true, details }, { deliverAs: "steer" });
    history.appendCustomMessageEntry("easyvideogenNodeResult", content, true, details);
  });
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
export async function renameAgentCanvasBindings(cwd: string, previous: string, target: string) {
  const from = previous.replaceAll("\\", "/").replace(/^\.?\//, "");
  const to = target.replaceAll("\\", "/").replace(/^\.?\//, "");
  if (!from || !to || from === to) return { updatedSessions: 0 };
  const directory = await resolveWorkspacePath(cwd, ".agent/sessions").then(result => result.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!directory) return { updatedSessions: 0 };
  const files = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"));
  const changed: { path: string; content: string }[] = [];
  const rewrite = (entry: SessionEntry) => {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenCanvasBinding") return false;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const record = data as { canvasId?: unknown; canvasName?: unknown; lastCanvasId?: unknown };
    let changed = false;
    for (const key of ["canvasId", "lastCanvasId"] as const) {
      const value = record[key];
      if (typeof value !== "string" || (!value.startsWith(`${from}/`) && value !== from)) continue;
      const next = `${to}${value.slice(from.length)}`;
      record[key] = next;
      if (key === "canvasId") record.canvasName = canvasNameOfPath(next);
      changed = true;
    }
    return changed;
  };
  for (const file of files) {
    const path = resolve(directory, file.name);
    const lines = (await readFile(path, "utf8")).split("\n");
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
    if (modified) changed.push({ path, content: next.join("\n") });
  }
  if (!changed.length) return { updatedSessions: 0 };
  const release = lockWorkspaceFiles(changed.map(item => item.path));
  try {
    for (const item of changed) await writeWorkspaceFile(item.path, item.content);
  } finally { release(); }
  // ACT: 运行中的会话使用内存历史；同步修改，避免下一次发送仍按旧路径校验。
  for (const item of changed) {
    const active = getActiveAgentSession(item.path);
    for (const entry of active?.history.getEntries() ?? []) rewrite(entry);
  }
  return { updatedSessions: changed.length };
}

export async function createAgentConversation(cwd: string, child?: Omit<AgentSubAgent, "file" | "status">, canvas?: { id: string }) {
  const { path: directory } = await resolveWorkspacePath(cwd, ".agent/sessions", true);
  const history = SessionManager.create(cwd, directory, child ? { parentSession: child.parentFile } : undefined);
  const path = history.getSessionFile()!;
  history.appendCustomEntry("easyvideogenReasoning", { thinkingLevel: child?.thinkingLevel ?? null });
  if (canvas?.id && !child) {
    // ACT: 新建主 Agent 会话即固定当前画布，后续发送不再跟随用户切换的激活画布。
    const canvasId = canvas.id.replaceAll("\\", "/").replace(/^\.?\//, "");
    const { path: canvasPath } = await resolveWorkspacePath(cwd, canvasId);
    if (!await isCanvasFile(canvasPath)) throw Object.assign(new Error("当前画布文件不存在或不是有效画布，无法创建绑定会话"), { status: 400 });
    history.appendCustomEntry("easyvideogenCanvasBinding", { canvasId, canvasName: canvasNameOfPath(canvasId) });
  }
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
  const entry = history.getBranch().findLast(entry => entry.type === "custom" && entry.customType === "easyvideogenCanvasBinding");
  if (entry?.type !== "custom" || !entry.data || typeof entry.data !== "object") return undefined;
  const data = entry.data as { canvasId?: unknown; canvasName?: unknown; lastCanvasId?: unknown };
  const canvasId = typeof data.canvasId === "string" && data.canvasId.trim()
    ? data.canvasId.trim()
    : typeof data.lastCanvasId === "string" && data.lastCanvasId.trim() ? data.lastCanvasId.trim() : undefined;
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

function candidateCanvasFiles(directory: string, fallbackName: string) {
  const normalized = fallbackName.replace(/\.json$/i, "").toLowerCase();
  return readdir(directory, { withFileTypes: true }).then(entries => entries.flatMap(entry => {
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".json") return [];
    if (entry.name.replace(/\.json$/i, "").toLowerCase() !== normalized) return [];
    return [resolve(directory, entry.name)];
  })).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
}

/**
 * 校验绑定画布仍真实存在；路径变化但名称唯一时按名称恢复。
 * 找不到或有重名时返回 undefined，由调用方明确失败，不回退到当前活动画布。
 */
export async function resolveAgentCanvasBinding(cwd: string, binding: AgentCanvasBinding | undefined) {
  if (!binding) return undefined;
  const direct = resolve(cwd, binding.canvasId);
  if (direct === cwd || direct.startsWith(`${resolve(cwd)}${process.platform === "win32" ? "\\" : "/"}`)) {
    if (await isCanvasFile(direct)) return { ...binding, canvasId: binding.canvasId.replaceAll("\\", "/") };
  }
  const candidates: string[] = [];
  for (const root of [cwd, ...(await readdir(cwd, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "assets" && entry.name !== "node_modules")
    .map(entry => resolve(cwd, entry.name))]) {
    for (const path of await candidateCanvasFiles(root, binding.canvasName)) {
      if (await isCanvasFile(path)) candidates.push(path);
    }
  }
  if (candidates.length !== 1) return undefined;
  const canvasId = candidates[0]!.slice(resolve(cwd).length + 1).replaceAll("\\", "/");
  return { canvasId, canvasName: canvasNameOfPath(canvasId) };
}

export async function getAgentSession(cwd: string, path: string) {
  const active = getActiveAgentSession(path);
  // ACT: 快照序号必须在构建消息之前取。构建期间新到的事件序号更大，才能被增量回放补上；
  // 若构建完再取，这段时间的事件既不在快照里，又被 `<= after` 过滤掉，造成静默丢事件。
  const snapshotStreamOffset = active ? getAgentStreamOffset(cwd, basename(path)) : 0;
  const entries = active
    ? [active.history.getHeader()!, ...active.history.getEntries()]
    : parseSessionEntries(await readFile(path, "utf8"));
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
  const retriedMessages = new Set(branch.flatMap(entry => {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenRetriedMessage") return [];
    const data = entry.data as { messageId?: unknown } | null;
    return typeof data?.messageId === "string" ? [data.messageId] : [];
  }));
  const reasoning = branch.findLast(entry => entry.type === "custom" && entry.customType === "easyvideogenReasoning");
  const reasoningSelection = z.object({ thinkingLevel: z.enum(thinkingLevels).nullable() }).safeParse(reasoning?.type === "custom" ? reasoning.data : undefined);
  const attachmentMessages = new Map(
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
  const offloadedImages = new Set(branch.flatMap(entry => {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenImageOffload") return [];
    const images = (entry.data as { images?: unknown } | null)?.images;
    return Array.isArray(images) ? images.filter((id): id is string => typeof id === "string") : [];
  }));
  let replyTo: string | undefined;
  let delivery: AgentMessageDelivery | undefined;
  const entriesMessages = branch.flatMap<SessionMessage>((entry) => {
    if (entry.type === "custom" && entry.customType === "easyvideogenDeletedUser") {
      replyTo = entry.id;
      const parsed = agentUserMessageSchema.shape.delivery.safeParse((entry.data as { delivery?: unknown } | null)?.delivery);
      delivery = parsed.success ? parsed.data : undefined;
    }
    if (entry.type === "custom_message" && entry.customType === "subAgentReport") {
      const details = entry.details as { id?: string; file: string; name: string; content?: string };
      const content = details.content ?? (typeof entry.content === "string" ? entry.content : getToolResultText(entry.content));
      return [{
        id: details.id ?? entry.id, entryId: entry.id, replyTo: undefined, role: "assistant" as const,
        content, parts: [{ id: details.id ?? entry.id, type: "text", content }], error: undefined,
        attachments: undefined, report: { file: details.file, name: details.name },
      }];
    }
    if (entry.type === "custom_message" && entry.customType === "agentMessage") {
      const details = entry.details as AgentPeerMessage;
      const { id, content, ...agentMessage } = details;
      if (details.startsTurn) { replyTo = id; delivery = undefined; }
      return [{
        id, entryId: entry.id, role: "assistant", content, agentMessage,
        parts: [{ id, type: "text", content }],
      }];
    }
    if (entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant")) return [];
    const message = entry.message;
    if (message.role === "assistant" && message.stopReason === "error" && retriedMessages.has(entry.id)) return [];
    const attachmentRecord = message.role === "user" ? attachmentMessages.get(entry.id) : undefined;
    const attachmentMessage = attachmentRecord?.data;
    if (message.role === "user") {
      replyTo = entry.id;
      delivery = attachmentMessage?.delivery;
    }
    const attachments = attachmentMessage?.attachments;
    // ACT: 缩略图仍代表用户已上传；attachmentsVisible=false 表示图片已因请求预算移出当前模型上下文。
    // 图片/视频成功进入引用数组才占用 mediaIndex，文档不占位。
    // 新记录统一用消息 ID；历史记录可能用 customEntryId 或旧三段格式，三种都读取。
    let mediaIndex = 0;
    let attachmentsVisible = attachments?.length ? true : undefined;
    for (const attachment of attachments ?? []) {
      if (!/^(image|video)\//.test(attachment.mimeType)) continue;
      if (attachment.mimeType.startsWith("image/") && (
        offloadedImages.has(`user:${entry.id}:${mediaIndex}`)
        || offloadedImages.has(`user:${entry.id}:0:${mediaIndex}`)
        || (attachmentRecord ? offloadedImages.has(`user:${attachmentRecord.entryId}:0:${mediaIndex}`) : false)
      )) attachmentsVisible = false;
      mediaIndex += 1;
    }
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
      ? parts.some(part => part.type === "tool" || part.content.trim()) ? translateMessage("已停止生成") : undefined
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
        attachments,
        attachmentsVisible,
        mentions: attachmentMessage?.mentions,
        queueId: attachmentMessage?.queueId,
        delivery,
        report: undefined,
      },
    ];
  });
  const groupedMessages: typeof entriesMessages = [];
  for (const message of entriesMessages) {
    const previous = groupedMessages.at(-1);
    if (message.role === "assistant" && message.replyTo && previous?.role === "assistant" && previous.replyTo === message.replyTo) {
      previous.parts.push(...message.parts);
      previous.error = message.error;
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
  // ACT: 最后一轮之后的节点通知是持久待恢复事件；恢复请求追加用户消息后自动清除该状态，无需额外数据库或消费标记。
  const lastTurnIndex = branch.findLastIndex(entry => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"));
  const pendingNodeNotification = branch.slice(lastTurnIndex + 1).some(entry =>
    entry.type === "custom_message" && (entry.customType === "easyvideogenNodeResult" || entry.customType === "easyvideogenNodeError"));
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
    providerId: model?.provider,
    modelId: model?.modelId,
    thinkingLevel: reasoningSelection.success ? reasoningSelection.data.thinkingLevel ?? undefined : context.thinkingLevel,
    parentFile: getParentSessionFile(history),
    pendingNodeNotification,
    subAgents: [...subAgents.values()],
    running: Boolean(active),
    runId: active?.runId,
    streamOffset: snapshotStreamOffset,
    pendingCalls: active ? getPendingAgentBridgeEvents(cwd, basename(path)) : [],
    queue: getAgentQueue(active),
  };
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
