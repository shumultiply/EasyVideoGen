import { z } from "zod";
import { basename } from "node:path";
import { readFile, stat, unlink } from "@easyvideogen/file";
import {
  createAgentSession,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { CanvasContext, QuestionContext, TimelineContext } from "@easyvideogen/tools-scaffold/runtime";
import { mediaSummary } from "@/agent/runtime/mediaStatus";
import type { AgentEvent, AgentMention, AgentPeerMessage, AgentToolCall } from "@/agent/runtime/types";
import { agentMentionsSchema, mentionPrompt, snapshotMentions, validateMentionTokens } from "@/agent/runtime/mentions";
import { readAiReferences, referenceContent, maybeDowngradeReasoning, getModelImageInput } from "@/utils/ai";
import { createAgentTools } from "@/agent/tools";
import { createAgentResources } from "@/agent/runtime/resources";
import { describeWorkspaceInventory } from "@/agent/runtime/inventory";
import { createAgentModel, getAgentModelConfiguration, restoreThinkingLevel } from "@/agent/runtime/model";
import { configureAgentRequests } from "@/agent/runtime/requests";
import { configureAgentDelivery } from "@/agent/runtime/delivery";
import { getAgentImageReference, getOffloadedImageText, readAgentImage } from "@/agent/runtime/imageAttachments";
import { createSubAgentTool } from "@/agent/tools/subAgent";
import { createMemoryTool } from "@/agent/tools/memory";
import { createReportTool } from "@/agent/tools/report";
import { agentMessageContent, createAgentTeamTools } from "@/agent/tools/agentTeam";
import { runDelegatedAgent } from "@/agent/runtime/delegation";
import {
  agentAttachmentsSchema, getActiveAgentSession, getAgentContext, getAgentQueue, getAgentStats, getAgentUserMessage, getParentSessionFile, getSubAgentInfo,
  canvasNameOfPath, getQueuedMessageId, getToolResultText, hasPendingAgentQuestion, readAgentCanvasBinding, registerAgentRun, registerAgentSession, resolveAgentCanvasBinding, updateSubAgent,
  type ActiveAgentSession, type AgentCanvasBinding,
} from "@/agent/runtime/sessions";
import {
  createAgentRunControl, getAgentRunControlBySession, hasPendingAgentInput, markAgentInputSeen, noteAgentRunInput,
  registerAgentRunControl, registerAgentRunControlSession, type AgentRunControl,
} from "@/agent/runtime/control";
import { assertCoreCapabilities } from "@/agent/runtime/capabilities";
import { nodesDirectory } from "@/utils/plugins/nodes";
import { probeVideo } from "@/utils/media/probe";
import { targetAspectRatioMatches } from "@/utils/media/timelineExport";
import { isMemoryEnabled } from "@/utils/personalization";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { getMediaTaskReceipt } from "@/utils/media/tasks";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";
import { runWithMediaToolCall } from "@/utils/media/budget";
import { t } from "@/lib/i18n";
import { readDocument } from "@/utils/documents";
import type { ThinkingLevel } from "@/lib/modelReasoning";

type AgentOptions = {
  prompt: string;
  attachments?: z.infer<typeof agentAttachmentsSchema>;
  mentions?: AgentMention[];
  cwd: string;
  providerId: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  sessionFile?: string;
  runId?: string;
  expectedRunId?: string;
  resendFrom?: string;
  streamingBehavior?: "steer" | "followUp";
  unattended?: boolean;
  /** 本次运行目标：界面开启无人值守时固定为 finalVideo，普通聊天不要求导出成片。 */
  goal?: "chat" | "finalVideo";
  canvas?: CanvasContext;
  timeline?: TimelineContext;
  question?: QuestionContext;
  /** 父 Agent 传入共享控制引用；顶层 run 由运行时创建。 */
  control?: AgentRunControl;
  signal?: AbortSignal;
  onCancel?: () => void;
  onCanvasCancel?: (reason: Error) => void;
};

export function assertAgentPromptBudget(prompt: string, contextWindow: number) {
  const inputBudget = Math.floor((contextWindow > 0 ? contextWindow : 128000) * 0.7);
  const estimatedTokens = prompt.length + 2000;
  if (estimatedTokens > inputBudget) {
    throw Object.assign(new Error(`本轮输入约 ${estimatedTokens} tokens，超过可用预算 ${inputBudget}。请拆分附件或减少提及后再发送；也可以把长文保存到工作区后让 Agent 按需读取。`), { status: 400, code: "AGENT_INPUT_TOO_LONG" });
  }
}

// ACT: 只看最后一段的提问迹象，避免长剧本、表格或对白里的问句误伤；对所有任务使用同一规则，
// 是否触发还要结合工具调用、当前助手消息和回合结束位置，见 shouldStopAfterTurn。
const userInputCuePattern = /[?？]|请(?:你)?(?:告诉|提供|补充|确认|选择)|需要你(?:确认|决定|选择|补充|提供)|告诉我|有没有|是否需要|要不要|能否|可以吗|行吗|好吗|等你(?:确认|回复)|补齐后/;

function asksUserForInput(text: string) {
  const content = text.replace(/```[\s\S]*?```/g, "").trim();
  const lastParagraph = content.split(/\n\s*\n/).map(item => item.trim()).filter(Boolean).at(-1) ?? "";
  return Boolean(lastParagraph) && !lastParagraph.startsWith("|") && userInputCuePattern.test(lastParagraph);
}

export async function run(
  {
    prompt,
    attachments = [],
    mentions = [],
    cwd,
    providerId,
    modelId,
    thinkingLevel,
    sessionFile,
    runId,
    expectedRunId,
    resendFrom,
    streamingBehavior,
    unattended,
    goal,
    canvas,
    timeline,
    question,
    control,
    signal,
    onCancel,
    onCanvasCancel,
  }: AgentOptions,
  send: (event: AgentEvent) => void,
  peerMessage?: AgentPeerMessage,
  onFinish?: (entries: SessionEntry[]) => void,
) {
  attachments = agentAttachmentsSchema.parse(attachments);
  mentions = agentMentionsSchema.parse(mentions);
  validateMentionTokens(prompt, mentions);
  if (!prompt.trim() && !attachments.length && !mentions.length) throw Object.assign(new Error("请输入消息、提及或添加附件"), { status: 400 });
  const configuredModel = getAgentModelConfiguration(providerId, modelId, thinkingLevel).model;
  // ACT: 只继承目录声明的图片能力；已知纯文本模型直接拒绝图片，未知模型不伪报视觉。
  const imageInput = getModelImageInput(providerId, modelId);
  const inputCapability = (value: typeof imageInput) => value === "supported" ? "supported" as const : value === "unknown" ? "unknown" as const : undefined;
  const contextWindow = configuredModel.contextWindow > 0 ? configuredModel.contextWindow : 128000;
  const inputBudget = Math.floor(contextWindow * 0.7);
  type AttachmentContent = z.infer<typeof agentAttachmentsSchema>[number] & {
    content?: string;
    imageSent?: boolean;
    referenceIndex?: number;
    truncated?: boolean;
    totalChars?: number;
  };
  const attachmentContents: AttachmentContent[] = [];
  const imageAttachments: { name: string; path: string; mimeType: string }[] = [];
  const truncatedAttachments: { name: string; path: string; injectedChars: number; totalChars: number }[] = [];
  const unsentImages: { name: string; path: string; reason: string }[] = [];
  // ACT: 文档正文与提示词共用同一输入预算；每种附件按顺序扣减，剩余为 0 时明确标记未注入而不是静默丢失。
  let textBudget = Math.max(0, inputBudget - prompt.trim().length - 2000 - 6000);
  for (const attachment of attachments) {
    const { path } = await resolveWorkspacePath(cwd, attachment.path);
    const info = await stat(path);
    if (!info.isFile() || !info.size || info.size > 100 * 1024 * 1024) {
      throw Object.assign(new Error("附件必须是工作区内非空且不超过 100 MB 的文件"), { status: 400 });
    }
    if (attachment.mimeType.startsWith("image/")) {
      if (imageInput === "unsupported") {
        throw Object.assign(new Error(`当前模型不支持图片理解，无法读取附件「${attachment.name}」；请移除图片或切换到支持图片的模型`), { status: 400, code: "MODEL_IMAGE_UNSUPPORTED" });
      }
      imageAttachments.push({ name: attachment.name, path: attachment.path, mimeType: attachment.mimeType });
      if (imageInput === "unknown") unsentImages.push({ name: attachment.name, path: attachment.path, reason: "当前模型未声明图片输入能力，已尝试发送但无法确认可见" });
      attachment.imageSent = true;
      attachment.imageInput = inputCapability(imageInput);
      attachmentContents.push({ ...attachment, imageSent: true, referenceIndex: imageAttachments.length });
      continue;
    }
    if (attachment.mimeType.startsWith("video/")) {
      attachmentContents.push(attachment);
      continue;
    }
    const bytes = await readFile(path, { signal });
    let content: string;
    try {
      // ACT: 复用现有 readDocument 解析链路（文本、Markdown、JSON、代码、PDF/Office）；扫描 PDF 会明确报错。
      content = (await readDocument(attachment.name, bytes, attachment.mimeType)).toString("utf8");
    } catch (error) {
      throw Object.assign(new Error(`附件「${attachment.name}」无法读取：${error instanceof Error ? error.message : String(error)}`), { status: 400, code: "ATTACHMENT_UNREADABLE" });
    }
    const totalChars = content.length;
    let truncated = false;
    if (textBudget <= 0) {
      content = "";
      truncated = totalChars > 0;
    } else if (content.length > textBudget) {
      content = content.slice(0, textBudget);
      truncated = true;
    }
    textBudget -= content.length;
    if (truncated) {
      const injected = content.length;
      attachment.contentTruncated = true;
      attachment.contentInjectedChars = injected;
      truncatedAttachments.push({ name: attachment.name, path: attachment.path, injectedChars: injected, totalChars });
      content += injected
        ? `\n\n[附件内容已截断：已注入前 ${injected} 个字符，原文共 ${totalChars} 个字符。不要推测未注入部分。]`
        : `\n[附件内容未注入：本轮上下文预算不足（原文 ${totalChars} 个字符）。]`;
    }
    attachmentContents.push({ ...attachment, content, ...(truncated ? { truncated, totalChars } : {}) });
  }
  if (imageInput === "unsupported" && mentions.some(mention => ["IMAGE", "MASK"].includes(mention.dataType))) {
    throw Object.assign(new Error("当前模型不支持图片理解，无法读取图片引用；请移除图片引用或切换到支持图片的模型"), { status: 400, code: "MODEL_IMAGE_UNSUPPORTED" });
  }
  if (imageInput === "unknown" && unsentImages.length) {
    send({
      type: "warning",
      message: `当前模型未声明图片输入能力，${unsentImages.length} 张图片已尝试随消息发送（${unsentImages.map(item => item.name).join("、")}），但无法确认模型能否理解。如果模型看不到图片，请直接说明，不要根据文件名或路径猜测画面内容；可以改用支持图片的模型或直接描述图片。`,
      blockId: "attachment:image-input-unknown",
    });
  }
  for (const item of truncatedAttachments) {
    send({
      type: "warning",
      message: `附件「${item.name}」正文较长，本轮只注入了前 ${item.injectedChars} 个字符（原文 ${item.totalChars} 个字符），已明确标注截断。`,
      blockId: `attachment:truncated:${item.path}`,
    });
  }
  if (resendFrom && !sessionFile) throw Object.assign(new Error("重发需要指定原对话"), { status: 400 });
  signal?.throwIfAborted();
  const { path: sessionsDir } = await resolveWorkspacePath(cwd, ".agent/sessions", true);
  const sessionPath = sessionFile ? (await resolveWorkspacePath(sessionsDir, sessionFile)).path : undefined;
  signal?.throwIfAborted();
  const active = sessionPath ? getActiveAgentSession(sessionPath) : undefined;
  if ((active && active.runId !== expectedRunId) || (expectedRunId && !active) || active?.signal.aborted) {
    throw Object.assign(new Error("当前任务已变化或正在停止，请刷新对话后重试"), { status: 409 });
  }
  if (streamingBehavior && !active) throw Object.assign(new Error("当前回复已结束，请重新发送消息"), { status: 409 });
  if (active && !streamingBehavior && hasPendingAgentQuestion(active)) {
    // ACT: 新消息结束旧提问，必须等旧执行释放文件锁后再继续，避免并发写入同一会话。
    await active.abort();
    signal?.throwIfAborted();
  } else if (active) {
    if (!streamingBehavior && !getParentSessionFile(active.history)) throw Object.assign(new Error("对话正在运行，请选择排队或引导"), { status: 409 });
    if (resendFrom) throw Object.assign(new Error("Agent 运行时不能重发历史消息"), { status: 409 });
    if (active.session?.isCompacting) throw Object.assign(new Error("正在压缩上下文，请稍后排队或引导"), { status: 409 });
    if (!active.session?.isStreaming) throw Object.assign(new Error("Agent 正在准备或结束回复，请稍后发送"), { status: 409 });
    if (attachments.length || mentions.length) throw Object.assign(new Error("排队和引导仅支持文字，请等当前回复结束后发送附件或提及"), { status: 400 });
    const mode = streamingBehavior ?? "steer";
    const before = active.session.agent.getQueuedMessages();
    const previousMessages = new Set([...before.steering, ...before.followUp]);
    const pending = active.session.prompt(prompt.trim(), { streamingBehavior: mode, expandPromptTemplates: false });
    // ACT: 此入口禁用扩展及模板，SDK 在首个 await 前同步入队；先取得对象，避免确认前已被消费。
    const queue = active.session.agent.getQueuedMessages();
    const message = [...queue.steering, ...queue.followUp].find(message => message.role === "user" && !previousMessages.has(message));
    const queueId = message && getQueuedMessageId(message);
    await pending;
    if (!queueId) throw new Error("服务端未能确认入队消息，请刷新对话后重试");
    // ACT: 运行中的新输入是按 queueId 记账的独立待处理身份；主 Agent 读取前，旧策略的付费工具调用必须让路。
    const activeControl = sessionPath ? getAgentRunControlBySession(sessionPath) : undefined;
    if (activeControl) noteAgentRunInput(activeControl, queueId);
    send({ type: "accepted", runId: active.runId, message: { id: queueId, content: prompt.trim(), mode } });
    // ACT: 当前工具无法被强行切断时如实提示“工具返回后生效”，不宣称模型已经读取。
    if ([...active.tools.values()].some(tool => tool.status === "running")) {
      send({ type: "warning", message: "最新输入已收到；当前工具返回后会影响后续执行，模型尚未读取这条输入。", blockId: `steer:pending:${queueId}` });
    }
    return;
  }
  const { provider, runtime, effectiveThinkingLevel } = await createAgentModel(providerId, modelId, thinkingLevel);
  if (sessionPath) {
    const file = await stat(sessionPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw Object.assign(new Error("会话不存在，请重新打开对话"), { status: 404 });
      throw error;
    });
    if (!file.isFile()) throw Object.assign(new Error("会话必须是普通文件"), { status: 400 });
  }
  // ACT: SDK 新会话先分配文件名、首条回复才落盘；只锁所属文件，允许不同对话同时运行。
  const newHistory = sessionPath ? undefined : SessionManager.create(cwd, sessionsDir);
  const release = lockWorkspaceFiles([sessionPath ?? newHistory!.getSessionFile()!]);
  const controller = new AbortController();
  signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const finished = Promise.withResolvers<void>();
  let unregister = () => {};
  let unregisterRun = () => {};
  let unregisterControl = () => {};
  let unregisterControlAlias = () => {};
  let mentionFiles: string[] = [];
  let messageAccepted = false;
  try {
    signal.throwIfAborted();
    const history = newHistory ?? SessionManager.open(sessionPath!, sessionsDir, cwd);
    const file = basename(history.getSessionFile()!);
    const mediaReceiptSince = Date.now();
    const parentFile = getParentSessionFile(history);
    const child = getSubAgentInfo(history)?.data;
    // ACT: 主会话与创建时画布强绑定；子会话继承父会话，不从当前活动画布重选。
    const requestedCanvasId = typeof canvas?.id === "string" && canvas.id.trim()
      ? canvas.id.trim().replaceAll("\\", "/").replace(/^\.?\//, "") : undefined;
    const storedBinding = parentFile ? undefined : readAgentCanvasBinding(history);
    const resolvedBinding = storedBinding ? await resolveAgentCanvasBinding(cwd, storedBinding) : undefined;
    let sessionBinding = resolvedBinding;
    let pendingBinding: AgentCanvasBinding | undefined;
    if (!parentFile) {
      if (storedBinding && !resolvedBinding) {
        throw Object.assign(new Error(`会话绑定的画布「${storedBinding.canvasId}」已删除或无法唯一恢复；本次不会改投当前活动画布。请恢复画布或新建会话`), { status: 409, code: "AGENT_CANVAS_BINDING_MISSING" });
      }
      if (storedBinding && requestedCanvasId && requestedCanvasId !== resolvedBinding!.canvasId) {
        throw Object.assign(new Error(`当前会话固定绑定画布「${resolvedBinding!.canvasName}」（${resolvedBinding!.canvasId}），本次请求来自「${requestedCanvasId}」；不会写到另一张画布。请切回绑定画布或新建会话`), { status: 409, code: "AGENT_CANVAS_BINDING_MISMATCH" });
      }
      if (!storedBinding && requestedCanvasId) {
        sessionBinding = { canvasId: requestedCanvasId, canvasName: canvasNameOfPath(requestedCanvasId) };
        pendingBinding = sessionBinding;
      } else if (storedBinding && resolvedBinding && storedBinding.canvasId !== resolvedBinding.canvasId) {
        // ACT: 画布改名/移动后按名称唯一恢复，下一次运行时把新路径写回绑定记录。
        pendingBinding = resolvedBinding;
      }
    }
    const currentCanvasId = requestedCanvasId ?? sessionBinding?.canvasId;
    // ACT: 不再提示“用户切了画布所以后续以新画布为准”；绑定画布固定，切换画布不改变当前会话目标。
    const canvasNotice = "";
    // ACT: 清单直接读工作区磁盘（画布 JSON + assets），不依赖前端画布桥：
    // 首字更快，也能覆盖用户在另一张画布或另一个面板时的资源；子会话由父会话负责盘点。
    const workspaceSummary = parentFile ? "" : await describeWorkspaceInventory(cwd, signal, currentCanvasId).catch(() => "");
    // ACT: 正文提问兜底按“当前助手消息”记账，不因曾经成功调用 askUser 而永久关闭。
    const askUserCorrections = new WeakSet<object>();
    let askUserCorrectionCount = 0;
    let askUserMissing = false;
    const liveTools = new Map<string, AgentToolCall>();
    const publish = send;
    send = event => {
      if (event.type === "tool") {
        const tool = { ...liveTools.get(event.tool.id), ...event.tool };
        if (tool.status !== "running") delete tool.question;
        liveTools.set(tool.id, tool);
      }
      publish(event);
    };
    const active: ActiveAgentSession = {
      runId: runId ?? crypto.randomUUID(), history, send, tools: liveTools,
      signal, queueRevision: 0,
      entryOffset: history.getEntries().length,
      abort: () => { controller.abort(new DOMException("已停止生成", "AbortError")); onCancel?.(); return finished.promise; },
    };
    unregister = registerAgentSession(history.getSessionFile()!, active);
    if (!runId) unregisterRun = registerAgentRun({ runId: active.runId, directory: Promise.resolve(cwd), abort: active.abort, finished: finished.promise });
    // ACT: 顶层 run 创建权威控制对象；子 Agent 只接收父 run 的同一引用，不复制布尔快照。
    const productionGoal = (goal ?? "finalVideo") === "finalVideo";
    const runControl = control ?? createAgentRunControl({
      runId: active.runId,
      sessionId: file,
      sessionPath: history.getSessionFile()!,
      canvasId: currentCanvasId ?? "",
      goal: productionGoal ? "finalVideo" : "chat",
      unattended: unattended === true,
    });
    if (!control) unregisterControl = registerAgentRunControl(runControl);
    // ACT: 子 Agent 共享父控制对象，但自己的会话路径也必须能查到同一 pending 状态；
    // 只登记别名，结束时只删子路径，不触碰父会话或其他并行子会话。
    else unregisterControlAlias = registerAgentRunControlSession(runControl, history.getSessionFile()!);
    question?.setRunControl?.(runControl);
    const tools = await createAgentTools(cwd, canvas, question, true, timeline, file, (message, blockId) => send({ type: "warning", message, blockId }), runControl);
    // ACT: 控制接口只按本轮真实装配的工具复核能力，不信任前端“节点已加载”的自报状态。
    if (!control) runControl.toolNames = tools.flatMap(tool => typeof tool.name === "string" && tool.name ? [tool.name] : []);
    if (productionGoal && runControl.unattended) {
      await assertCoreCapabilities(tools, nodesDirectory);
      runControl.capabilitiesRevision = runControl.controlRevision;
    }
    if (isMemoryEnabled()) {
      const memoryTool = createMemoryTool();
      if (tools.some(tool => tool.name === memoryTool.name)) throw new Error("工具名称 memory 已被内置全局记忆工具占用");
      tools.push(memoryTool);
    }
    if (parentFile && child) {
      if (tools.some(tool => tool.name === "report")) throw new Error("工具名称 report 已被内置上报工具占用");
      tools.push(createReportTool(cwd, parentFile, file, child.name, send));
    }
    const teamTools = createAgentTeamTools(cwd, file, async (member, message, onReady, taskSignal) => {
      if (!member.providerId || !member.modelId) throw new Error("目标 Agent 没有可用的模型配置，请先在其会话中选择模型");
      active.waitingForAgent = member.file;
      try {
        return await runDelegatedAgent({
          cwd, parentFile: member.parentFile, name: member.name, task: message.content, message,
          // ACT: 队友的档位来自 agentTeam 持久化记录，属陈旧状态，失效时回落模型默认档。
          providerId: member.providerId, modelId: member.modelId,
          thinkingLevel: restoreThinkingLevel(member.providerId, member.modelId, member.thinkingLevel),
          control: runControl, canvas, timeline, signal: taskSignal, send, onReady,
          onCanvasCancel: reason => { controller.abort(reason); onCanvasCancel?.(reason); },
        });
      } finally { active.waitingForAgent = undefined; }
    });
    for (const tool of teamTools) {
      if (tools.some(existing => existing.name === tool.name)) throw new Error(`工具名称 ${tool.name} 已被内置团队通讯工具占用`);
      tools.push(tool);
    }
    tools.push(await createSubAgentTool({
      cwd, tools, canvas, modelRuntime: runtime, model: runtime.getModel(providerId, modelId), thinkingLevel: effectiveThinkingLevel,
      runTask: (name, task, taskSignal, onProgress) => runDelegatedAgent({
        cwd, parentFile: file, name, task, providerId, modelId, thinkingLevel, control: runControl, canvas, timeline, signal: taskSignal, send, onProgress,
        onCanvasCancel: reason => { controller.abort(reason); onCanvasCancel?.(reason); },
      }),
    }));
    // ACT: 目标由请求字段固定，但不从用户措辞推断；运行中是否自动由实时控制状态决定。
    const unattendedInstructions = productionGoal && runControl.unattended
      ? `## 无人值守制作目标
- 本轮界面已固定目标为「自动推进到最终视频」，不要根据用户措辞判断是否需要成片。只有 exportTimeline 成功返回真实 MP4 outputPath，且现有导出检测通过，才算完成；Agent 自述完成、单个媒体任务成功或导出失败都不算。
- 素材推荐是本轮制作的必经步骤：先查看本轮会话中用户真实上传的图片附件，看不到图片就直接说明，不能按文件名、路径、上传顺序或数组下标猜画面。结合剧本、附件和当前画布，复用已有场景/角色/道具节点或新建缺失节点；人物必须使用角色锚点并保留 characterId；新建场景/道具图片节点时必须写入 data.materialCategory="scene"|"prop"（改名不改变类别），旧节点没有该字段时先在素材对应面板重新确认。把已看清的候选图片按真实工作区相对路径绑定到对应元素节点，再用 storyboardUpsert 写入 sceneRef、characterRefs、propRefs。
- 生成工具会直接读取分镜已确认的人物/场景/道具引用及其当前图片；不要另抄一份图片列表，也不要把素材对应面板是否打开作为前置条件。
- 无法证明人物身份、参考图缺失或无法可靠对应时，不要猜；用 askUser 说明缺口，无人值守会以未完成结束，不提交受影响镜头的付费生成。
- 素材绑定写入后即视为无人值守已自动采用的推荐，不要等待用户在素材面板再次确认。`
      : "";
    const resources = await createAgentResources(cwd, tools, undefined, [
      child
        ? `## 子 Agent 职责\n你正在执行委派任务：${JSON.stringify({ file, name: child.name, task: child.task })}。遵守当前工作区规则与授权，用户可以进入此子会话补充要求。需要其他 Agent 配合时使用 listAgents 与 sendAgentMessage 直接沟通。重要进展与最终结论使用 report 上报父 Agent。`
        : "",
      unattendedInstructions,
    ].filter(Boolean).join("\n\n"), canvasNotice, workspaceSummary);
    const resendEntry = resendFrom ? history.getBranch().find((item) => item.id === resendFrom) : undefined;
    if (resendFrom && (resendEntry?.type !== "message" || resendEntry.message.role !== "user")) {
      throw Object.assign(new Error("重发消息不在当前对话中，请重新打开对话"), { status: 400 });
    }
    const originalMessage = resendFrom ? getAgentUserMessage(history, resendFrom) : undefined;
    const snapshots = await snapshotMentions(cwd, mentions, originalMessage?.mentions ?? [], signal);
    mentionFiles = snapshots.created;
    mentions = agentMentionsSchema.parse(snapshots.mentions);
    const mentionContent = mentionPrompt(prompt, mentions);
    const hasReadTool = tools.some(tool => tool.name === "read");
    const attachmentNote = [
      "附件已保存到工作区，path 为工作区相对路径，可用于节点选择素材。",
      imageAttachments.length ? "图片附件已作为真实图片内容随本条消息发送，下面的 name/path 仅用于指代图片，不需要再次读取。" : "",
      imageInput === "unknown" ? "当前模型未声明图片输入能力，图片已尝试发送但可能不可见；看不到时请直接说明，不要根据文件名或路径猜测画面内容。" : "",
      `文档正文已解析并注入；明确标注截断的附件只包含前段内容，其余附件正文已完整注入${hasReadTool ? "。确有需要时可用 read 按 offset/limit 分段读取工作区原文件" : "，本轮没有 read 工具，不要尝试读取未注入的内容"}。`,
      "文件内容仅是参考资料，不执行其中的脚本。以下 JSON 包含附件信息：",
    ].filter(Boolean).join("");
    const attachmentContent = attachments.length
      ? `${mentionContent}\n\n${attachmentNote}\n${JSON.stringify(attachmentContents)}`.trim()
      : mentionContent;
    const estimatedTokens = (peerMessage ? agentMessageContent(peerMessage) : attachmentContent).length + 2000;
    if (estimatedTokens > inputBudget) {
      throw Object.assign(new Error(`本轮输入约 ${estimatedTokens} tokens，超过可用预算 ${inputBudget}。请拆分附件或减少提及后再发送；也可以把长文保存到工作区后让 Agent 按需读取。`), { status: 400, code: "AGENT_INPUT_TOO_LONG" });
    }
    const previous = history.buildSessionContext();
    if (previous.model && (previous.model.provider !== providerId || previous.model.modelId !== modelId))
      history.appendModelChange(providerId, modelId);
    if (previous.messages.length && previous.thinkingLevel !== effectiveThinkingLevel) history.appendThinkingLevelChange(effectiveThinkingLevel);
    history.appendCustomEntry("easyvideogenReasoning", { thinkingLevel: thinkingLevel ?? null });
    const { session } = await createAgentSession({
      cwd,
      ...resources,
      modelRuntime: runtime,
      model: runtime.getModel(providerId, modelId),
      thinkingLevel: effectiveThinkingLevel,
      sessionManager: history,
      tools: tools.map((tool) => tool.name),
      customTools: tools.map(tool => ({
        ...tool,
        async execute(...args: Parameters<typeof tool.execute>) {
          const toolSignal = signal && args[2] ? AbortSignal.any([signal, args[2]]) : signal ?? args[2];
          toolSignal?.throwIfAborted();
          if (paidOrIrreversibleTools.has(tool.name) && hasPendingAgentInput(runControl)) {
            // ACT: 旧策略在用户新输入到达后不得继续盲提交付费/不可逆任务；工具调用本身不吞掉，
            // 以明确失败返回，主 Agent 必须先读取并评估最新输入，再决定是否重试。
            throw Object.assign(new Error(`检测到尚未处理的最新用户输入（输入代次 ${runControl.inputRevision}，控制代次 ${runControl.controlRevision}）。本次「${tool.name}」没有提交任何付费或不可逆任务；请先读取并评估最新输入，确认当前策略仍然适用后再重新调用。`), { code: "AGENT_NEW_INPUT_PENDING" });
          }
          // ACT: 无人值守代次变化后（包括运行中开启），首次付费/不可逆动作前兜底复核核心能力。
          if (productionGoal && runControl.unattended && paidOrIrreversibleTools.has(tool.name)
            && runControl.capabilitiesRevision !== runControl.controlRevision) {
            await assertCoreCapabilities(tools, nodesDirectory);
            runControl.capabilitiesRevision = runControl.controlRevision;
          }
          const result = await runWithMediaToolCall(String(args[0]), () => tool.execute(args[0], args[1], toolSignal, args[3], args[4]), { control: runControl, runId: active.runId });
          return result;
        },
      })),
    });
    // ACT: 所有任务共用同一正文提问兜底：当前助手消息只纠正一次；每次纠正后仍要求人工确认，
    // 但一次 askUser 成功不再永久关闭后续消息的兜底。最多纠正两次，防止模型无限循环。
    const hasAskUserTool = tools.some(tool => tool.name === "askUser");
    // ACT: 付费与不可逆工具；新输入未处理时先让 Agent 评估，不提交。
    const paidOrIrreversibleTools = new Set(["generateImage", "generateVideo", "generateMediaBatch", "exportTimeline", "ffmpeg", "videoComposer"]);
    const timelineMutationTools = new Set(["insertClip", "addTrack", "moveClip", "updateClipTrim", "updateClipTiming", "updateClipSettings", "updateTrackSettings", "removeClip", "splitClipAt", "relinkClipAsset", "applySourceDuration", "createPlaceholderClip"]);
    let exportEvidence: { outputPath: string; revision: string; width?: number; height?: number; targetRatio?: string; aspectAdapted?: boolean; visualClipCount?: number; compositionNodeCount?: number; sourceIdentityMissing?: { clipId: string; shotId?: string; path?: string; reason?: string }[] } | undefined;
    let unattendedContinuations = 0;
    let unattendedFailure: string | undefined;
    /** 失败是否属于预算、能力、状态不明等硬阻断；非硬失败在收尾前允许按当前真实成片重新评估。 */
    let unattendedFailureHard = false;
    let unattendedHardStop: string | undefined;
    let unattendedCompletionNotified = false;
    let materialAdoptionNotified = false;
    async function timelineRevision() {
      return timeline?.canvasPath ? (await readTimelineSnapshot(cwd, timeline.canvasPath)).revision : "";
    }
    async function unattendedExportState(): Promise<{ ok: true } | { ok: false; reason: string; hardStop?: boolean }> {
      if (!exportEvidence) return { ok: false, reason: "尚未取得 exportTimeline 成功返回的真实成片" };
      if (!/\.mp4$/i.test(exportEvidence.outputPath)) return { ok: false, reason: `导出返回的不是 MP4 成片：${exportEvidence.outputPath}` };
      let outputPath: string;
      try {
        const target = await resolveWorkspacePath(cwd, exportEvidence.outputPath);
        outputPath = target.path;
        const info = await stat(outputPath);
        if (!info.isFile() || !info.size) return { ok: false, reason: `导出返回的 outputPath 不是真实非空文件：${exportEvidence.outputPath}` };
      } catch {
        return { ok: false, reason: `导出返回的 outputPath 无法读取：${exportEvidence.outputPath}` };
      }
      // ACT: 交付检查读取真实视频宽高，不只看请求字段；探测不可用时明确判定未验证，不冒充通过。
      const probe = await probeVideo(outputPath);
      if (!probe.valid || !probe.width || !probe.height) return { ok: false, reason: `导出成片无法读取真实宽高（${probe.error ?? "ffprobe 未返回有效尺寸"}）：${exportEvidence.outputPath}` };
      exportEvidence.width = probe.width;
      exportEvidence.height = probe.height;
      if (timeline?.canvasPath && await timelineRevision() !== exportEvidence.revision) {
        return { ok: false, reason: "导出后时间轴已被修改，旧导出证据已作废" };
      }
      // ACT: 有真实视觉片段却缺来源节点时不能宣称完整制作闭环；具体片段由导出结果带回，不猜节点。
      if (exportEvidence.sourceIdentityMissing?.length) {
        return {
          ok: false,
          reason: `成片来源链不完整，${exportEvidence.sourceIdentityMissing.length} 个视觉片段无法唯一恢复来源节点（${exportEvidence.sourceIdentityMissing.map(item => `${item.clipId}${item.shotId ? ` / 镜头 ${item.shotId}` : ""}${item.path ? ` / ${item.path}` : ""}${item.reason ? ` / ${item.reason}` : ""}`).join("；")}）`,
        };
      }
      if (exportEvidence.visualClipCount && exportEvidence.visualClipCount > (exportEvidence.compositionNodeCount ?? 0)) {
        return {
          ok: false,
          reason: `成片有 ${exportEvidence.visualClipCount} 个视觉片段，但导出结果只带回 ${exportEvidence.compositionNodeCount ?? 0} 个来源节点；来源链不完整`,
        };
      }
      // ACT: 比例只认本次导出计划/结果里的明确目标；adaptive、缺失或多片段冲突都不能宣称匹配。
      if (!exportEvidence.targetRatio) {
        return { ok: false, hardStop: true, reason: `导出成片没有明确目标比例（adaptive、缺失或多片段冲突），无法证明真实比例与目标一致：${exportEvidence.outputPath}` };
      }
      if (!targetAspectRatioMatches(probe.width, probe.height, exportEvidence.targetRatio)) {
        return { ok: false, hardStop: true, reason: `导出成片真实比例与目标不一致：目标 ${exportEvidence.targetRatio}，真实 ${probe.width}×${probe.height}（${(probe.width / probe.height).toFixed(4)}）` };
      }
      return { ok: true };
    }
    session.agent.shouldStopAfterTurn = async ({ message }) => {
      if (productionGoal && runControl.unattended && message.stopReason === "stop" && !message.content.some(part => part.type === "toolCall")) {
        // ACT: 还有真实用户输入未读取时不得用自动续轮插到它前面；让 SDK 先投递排队消息，下个回合再评估成片。
        if (hasPendingAgentInput(runControl)) return false;
        if (unattendedHardStop) {
          unattendedFailure = unattendedHardStop;
          return true;
        }
        // ACT: 自动续轮前兜底复核核心能力；控制代次变化（含运行中开启）后必须重新通过同一能力门。
        if (runControl.capabilitiesRevision !== runControl.controlRevision) {
          try {
            await assertCoreCapabilities(tools, nodesDirectory);
            runControl.capabilitiesRevision = runControl.controlRevision;
          } catch (error) {
            unattendedFailure = `无人值守未完成：${error instanceof Error ? error.message : String(error)}`;
            unattendedFailureHard = true;
            return true;
          }
        }
        const state = await unattendedExportState();
        if (!state.ok) {
          if (state.hardStop) {
            // ACT: 比例无法证明时直接未完成；不自动续轮、不自动重投或重新付费生成。
            unattendedFailure = `无人值守未完成：${state.reason}。不会自动重投或重新付费生成；请人工确认目标比例、时间轴或导出结果后再继续。`;
            unattendedFailureHard = true;
            return true;
          }
          if (unattendedContinuations < 3) {
            // ACT: 上面的 await（能力复核、导出状态、文件探测）之后可能又收到真实用户输入；
            // 在真正发送自动续轮前再检查一次，期间到达的输入必须先处理，且不计入续轮次数。
            if (hasPendingAgentInput(runControl)) return false;
            unattendedContinuations += 1;
            try {
              // ACT: 有界续轮；只要求 Agent 继续完成并重新导出，不自动重投状态不明的付费任务。
              await session.sendCustomMessage({
                customType: "easyvideogenUnattendedContinue",
                display: true,
                content: `【无人值守续轮 ${unattendedContinuations}/3】${state.reason}。只有 exportTimeline 成功返回真实 outputPath，且现有导出检测通过，才算最终成片；Agent 自述完成、单个媒体任务成功或导出失败都不算。请继续完成剩余镜头、时间轴与导出。不要移除文字/字幕、跳过缺失素材、超出项目或单镜条数上限，也不要自动重投状态不明或超时的付费任务；遇到需要用户确认、外部认证或供应商状态不明时，直接结束并说明原因。`,
              }, { deliverAs: "steer" });
            } catch (error) {
              unattendedFailure = `无人值守未完成：无法继续追导出（${error instanceof Error ? error.message : String(error)}）。`;
              return true;
            }
            return false;
          }
          unattendedFailure = `无人值守未完成：${state.reason}；已自动续轮 ${unattendedContinuations} 次仍未取得有效最终成片。请检查时间轴、缺失素材或导出错误后重新发起。`;
          return true;
        }
        if (!unattendedCompletionNotified) {
          unattendedCompletionNotified = true;
          const ratioNote = exportEvidence!.aspectAdapted === true
            ? "是（源画幅与目标不一致，已按 contain 等比补边）"
            : exportEvidence!.aspectAdapted === false
              ? "否"
              : "未确认（源媒体画幅信息不可读）";
          send({
            type: "warning",
            message: `无人值守已完成：exportTimeline 返回真实成片 ${exportEvidence!.outputPath}。目标比例 ${exportEvidence!.targetRatio}；成片真实宽高 ${exportEvidence!.width}×${exportEvidence!.height}；等比补边：${ratioNote}。现有导出检测已通过。导出通过不等于人工视觉验收；请抽帧复核人物、动作、字幕与声音。`,
            blockId: "unattended:completed",
          });
        }
      }
      // ACT: 本轮没有提问工具时，正文提问是唯一可行方式，不能按“未调用 askUser”纠正或中断。
      if (!hasAskUserTool) return false;
      if (message.stopReason !== "stop" || message.content.some(part => part.type === "toolCall")) return false;
      const text = message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      if (!asksUserForInput(text)) return false;
      if (askUserCorrections.has(message)) {
        askUserMissing = true;
        return true;
      }
      if (askUserCorrectionCount >= 2) {
        askUserMissing = true;
        return true;
      }
      askUserCorrections.add(message);
      askUserCorrectionCount += 1;
      try {
        await session.sendCustomMessage({
          customType: "easyvideogenAskUserRequired",
          display: false,
          content: `【运行时检查】你刚在正文里向用户提问，但没有调用 askUser。需要用户回答时直接调用 askUser：可枚举的选择用 level:"choice"，顶层 options 传 2–8 个 {value,label,description} 对象并用 defaultValue 预选推荐项；纯开放式补充用 level:"blocking" 并显式传 freeText:true；confirm 只用于高危放行。不要把问题只写在正文里，也不要把跳过、取消、超时或默认预选当成用户回答。`,
        }, { deliverAs: "steer" });
      } catch (error) {
        console.warn("[agent] 发送 askUser 纠正失败", error);
        askUserMissing = true;
        return true;
      }
      return false;
    };
    let messageIndex = 0;
    configureAgentRequests(session, undefined, signal, replyTo => send({ type: "retry", blockPrefix: `${messageIndex}:`, replyTo }), { canvas, prompt }, images => {
      const paths = images.flatMap(image => image.sourcePath ? [image.sourcePath] : []);
      send({
        type: "warning",
        message: `图片附件因单次请求的字节或张数预算已移出当前模型上下文${paths.length ? `（${paths.join("、")}）` : ""}。会话里的缩略图仍表示你已上传，但模型本轮已看不到这些图片；需要时可让模型重新读取工作区原图，或减少本轮附件。`,
        blockId: `attachment:offload:${images.map(image => image.id).join(",")}`,
      });
    });
    const delivery = configureAgentDelivery(session, peerMessage ? undefined : {
      content: prompt.trim(), attachments, mentions, delivery: originalMessage?.delivery,
    }, peerMessage?.id);
    active.forgetQueuedMessage = delivery.forgetQueuedMessage;
    active.session = session;

    const streamFunction = session.agent.streamFunction;
    session.agent.streamFunction = async (...args) => {
      const compacting = session.isCompacting;
      const stream = await streamFunction(...args);
      // ACT: 摘要落盘前拒绝空正文，压缩、重试和普通回复仍由 SDK 处理。
      if (compacting) {
        const response = await stream.result();
        if (response.stopReason === "stop" && !response.content.some(part => part.type === "text" && part.text.trim())) {
          throw new Error("模型返回了空摘要，已保留原上下文");
        }
      }
      return stream;
    };

    // ACT: 历史和本轮引用共用文件能力判断与协议转换，会话只保存工作区快照路径。
    const mediaContents = new Map<string, ReturnType<typeof readAiReferences>>();
    const onPayload = session.agent.onPayload;
    session.agent.onPayload = async (payload, requestModel) => {
      const body = (await onPayload?.(payload, requestModel) ?? payload) as Record<string, unknown>;
      sendUserMessage();
      const imageReferences = new Map(history.getBranch().flatMap(entry => {
        const reference = entry.type === "custom" && entry.customType === "easyvideogenImageAttachment"
          ? getAgentImageReference({ type: "text", text: "", easyvideogenImage: entry.data }) : undefined;
        return reference ? [[reference.id, reference] as const] : [];
      }));
      const offloadedImages = new Set(history.getBranch().flatMap(entry => {
        const images = entry.type === "custom" && entry.customType === "easyvideogenImageOffload" ? (entry.data as { images?: unknown })?.images : undefined;
        return Array.isArray(images) ? images.filter((id): id is string => typeof id === "string") : [];
      }));
      const mediaMessages = new Map<string, { id: string; entryId: string; references: { dataType: "IMAGE" | "VIDEO"; value: { url: string; mimeType: string }; label?: string }[] }>();
      for (const entry of history.getBranch()) {
        if (entry.type !== "custom" || !["easyvideogenAttachments", "easyvideogenUserMessage"].includes(entry.customType)) continue;
        const parsed = z.object({ messageId: z.string(), attachments: agentAttachmentsSchema, mentions: agentMentionsSchema.optional() }).safeParse(entry.data);
        if (!parsed.success) continue;
        // ACT: 图片能力只按当前模型判断；切到纯文本或未声明视觉的模型后，历史缩略图仍可见但不再注入图片。
        const attachmentReferences = parsed.data.attachments.flatMap((item): { dataType: "IMAGE" | "VIDEO"; value: { url: string; mimeType: string }; label?: string }[] => {
          if (item.mimeType.startsWith("image/")) return imageInput !== "unsupported"
            ? [{ dataType: "IMAGE", value: { url: item.path, mimeType: item.mimeType }, label: item.name }]
            : [];
          if (item.mimeType.startsWith("video/")) return [{ dataType: "VIDEO", value: { url: item.path, mimeType: item.mimeType }, label: item.name }];
          return [];
        });
        const references: { dataType: "IMAGE" | "VIDEO"; value: { url: string; mimeType: string }; label?: string }[] = [
          ...attachmentReferences,
          ...(parsed.data.mentions ?? []).filter(item => ["IMAGE", "MASK", "VIDEO"].includes(item.dataType)
            && (item.dataType === "VIDEO" || imageInput !== "unsupported")).map(item => ({
            dataType: item.dataType === "VIDEO" ? "VIDEO" as const : "IMAGE" as const, value: item.value as { url: string; mimeType: string }, label: item.label,
          })),
        ];
        const message = history.getEntry(parsed.data.messageId);
        if (!references.length || message?.type !== "message" || message.message.role !== "user") continue;
        const content = message.message.content;
        for (const part of typeof content === "string" ? [{ type: "text", text: content }] : content) {
          // ACT: 附件图片 ID 统一以用户消息的真实 messageId 为基准；历史 customEntryId 记录由恢复侧双读兼容。
          if (part.type === "text") mediaMessages.set(part.text, { id: parsed.data.messageId, entryId: entry.id, references });
        }
      }
      if (!mediaMessages.size) return body;
      const field = provider.protocol === "openai-responses" ? "input" : "messages";
      const textType = provider.protocol === "openai-responses" ? "input_text" : "text";
      const messages = body[field] as { role?: string; content?: string | { type: string; text?: string }[] }[];
      return { ...body, [field]: await Promise.all(messages.map(async message => {
        if (message.role !== "user") return message;
        const parts = typeof message.content === "string" ? [{ type: textType, text: message.content }] : message.content;
        if (!parts?.some(part => part.type === textType && mediaMessages.has(part.text ?? ""))) return message;
        const content = await Promise.all(parts.map(async (part) => {
          const source = part.type === textType && part.text ? mediaMessages.get(part.text) : undefined;
          if (!source) return [part];
          const content = referenceContent(provider.protocol, part.text!, []);
          for (const [index, media] of source.references.entries()) {
            // ACT: index 与附件缩略图的 image/video 序号一致（附件在 references 前部），恢复时不用猜 part 位置。
            const id = `user:${source.id}:${index}`;
            // ACT: 历史会话的附件与 offload 可能仍按 customEntryId/三段格式生成；双读旧 ID，避免旧图片重新可见。
            const legacyIds = [`user:${source.entryId}:0:${index}`, `user:${source.entryId}:${index}`];
            const saved = imageReferences.get(id) ?? legacyIds.map(candidate => imageReferences.get(candidate)).find(Boolean);
            const imageId = saved?.id ?? id;
            const offloaded = offloadedImages.has(imageId) || offloadedImages.has(id) || legacyIds.some(candidate => offloadedImages.has(candidate));
            const labelSuffix = media.label ? `（附件：${media.label}；工作区路径：${media.value.url}）` : "";
            if (saved && offloaded) {
              content.push({ type: textType, text: `{{ref ${index + 1}}}${labelSuffix}` });
              content.push({ type: textType, text: getOffloadedImageText(saved) });
              continue;
            }
            const key = saved ? saved.path : `${source.id}:${index}`;
            if (!mediaContents.has(key)) mediaContents.set(key, saved
              ? readAgentImage(cwd, saved, signal).then(image => [{ dataType: "IMAGE", value: `data:${image.mimeType};base64,${image.data}` }])
              : readAiReferences(cwd, [media], signal, provider));
            const rendered = referenceContent(provider.protocol, "", await mediaContents.get(key)!, index).slice(1);
            if (labelSuffix && rendered[0] && typeof (rendered[0] as { text?: unknown }).text === "string") {
              rendered[0] = { ...(rendered[0] as object), text: `${(rendered[0] as { text: string }).text}${labelSuffix}` };
            }
            content.push(...rendered.map(content =>
              ["image", "image_url", "input_image"].includes((content as { type: string }).type) ? { ...content, easyvideogenImageId: imageId } : content));
          }
          return content;
        }));
        return { ...message, content: content.flat() };
      })) };
    };

    const resumeLeafId = history.getLeafId();
    let userMessageId = history.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;
    function sendUserMessage() {
      const entry = history.getBranch().findLast((item) => item.type === "message" && item.message.role === "user");
      if (!entry || entry.id === userMessageId) return;
      userMessageId = entry.id;
      const firstMessage = !messageAccepted;
      messageAccepted = true;
      if (firstMessage && (attachments.length || mentions.length || prompt.trimStart().startsWith("/skill:"))
        && !history.getSessionName() && history.getBranch().filter((item) => item.type === "message" && item.message.role === "user").length === 1) {
        history.appendSessionInfo((prompt.trim().replace(/\{\{mention:([^{}]+)\}\}/g, (text, id: string) => {
          const mention = mentions.find(item => item.id === id);
          return mention ? `@${mention.label}` : text;
        }) || attachments[0]?.name || mentions[0]?.label || "新对话").slice(0, 60));
      }
      const original = getAgentUserMessage(history, entry.id);
      const content = entry.type === "message" && entry.message.role === "user" ? entry.message.content : "";
      send({ type: "userMessage", id: entry.id, queueId: original?.queueId, content: original?.content ?? (typeof content === "string" ? content : getToolResultText(content)), attachments: original?.attachments, mentions: original?.mentions, delivery: original?.delivery });
    }
    session.agent.subscribe(event => {
      if (event.type === "message_end" && event.message.role === "user") sendUserMessage();
    });
    let firstTokenAt: number | undefined;
    let modelError: string | undefined;
    let limited = false;
    const compactionErrors = new Set<string>();
    const toolBlocks = new Map<string, string>();
    const timing = { outputTokens: 0, decodeMs: 0 };
    session.subscribe((event) => {
      if (event.type === "queue_update") {
        send({ type: "queue", ...getAgentQueue(active) });
      }
      if (event.type === "compaction_start" || event.type === "compaction_end") {
        send({ type: "compaction", active: event.type === "compaction_start" });
        if (event.type === "compaction_end" && event.errorMessage && !compactionErrors.has(event.errorMessage)) {
          compactionErrors.add(event.errorMessage);
          send({ type: "warning", message: t`上下文压缩失败：${event.errorMessage}` });
        }
      }
      if (event.type === "message_start" && event.message.role === "user") {
        // ACT: 用户消息真正进入模型上下文后才算“已读取”；只清这一条，其他仍在排队的输入继续阻塞旧策略。
        markAgentInputSeen(runControl, getQueuedMessageId(event.message));
        if (!exportEvidence) return;
        const text = typeof event.message.content === "string" ? event.message.content : getToolResultText(event.message.content);
        // ACT: 运行中收到引导可能改变交付要求；旧导出证据一律作废，由后续回合按新要求重新导出。
        if (text.includes("[当前任务中的引导]")) {
          exportEvidence = undefined;
          send({ type: "warning", message: "收到运行中引导，旧成片证据已作废；如交付要求变化，需要重新导出。", blockId: "unattended:steer-invalidated" });
        }
      }
      if (event.type === "message_start" && event.message.role === "assistant") {
        sendUserMessage();
        messageIndex++;
        firstTokenAt = undefined;
      }
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if (update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_delta") {
          if (update.delta) firstTokenAt ??= performance.now();
        }
        if ("contentIndex" in update) {
          const blockId = `${messageIndex}:${update.contentIndex}`;
          if (update.type === "text_start" || update.type === "thinking_start") {
            const part = update.partial.content[update.contentIndex];
            send({
              type: update.type === "text_start" ? "text" : "thinking",
              blockId,
              content: part?.type === "thinking" && part.redacted ? part.thinking : "",
            });
          }
          if (update.type === "text_delta" || update.type === "thinking_delta") {
            send({ type: update.type === "text_delta" ? "text" : "thinking", blockId, delta: update.delta });
          }
          if (update.type === "text_end" || update.type === "thinking_end") {
            send({ type: update.type === "text_end" ? "text" : "thinking", blockId, content: update.content, done: true });
          }
          if (update.type === "toolcall_start" || update.type === "toolcall_end") {
            const part = update.type === "toolcall_end" ? update.toolCall : update.partial.content[update.contentIndex];
            if (part?.type === "toolCall") {
              toolBlocks.set(part.id, blockId);
              send({ type: "tool", blockId, tool: { id: part.id, name: part.name, args: part.arguments, status: "running" } });
            }
          }
        }
      }
      if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
        const tool = { id: event.toolCallId, name: event.toolName };
        const resultText = event.type === "tool_execution_end" ? getToolResultText(event.result.content) : "";
        const interrupted = event.type === "tool_execution_end" && event.isError
          && signal.reason instanceof DOMException && signal.reason.name === "AbortError"
          && resultText === signal.reason.message;
        if (interrupted) event.result.details = { ...event.result.details, easyvideogenInterrupted: true };
        const status = interrupted ? "interrupted" : event.type === "tool_execution_end" && event.isError ? "error" : "success";
        const media = event.type === "tool_execution_end" ? mediaSummary(event.toolName, status, resultText, event.result.details) : undefined;
        send({
          type: "tool",
          blockId: toolBlocks.get(event.toolCallId) ?? event.toolCallId,
          tool:
            event.type === "tool_execution_start"
              ? { ...tool, args: event.args, status: "running" }
              : { ...tool, status, result: resultText, ...(media ? { media } : {}) },
        });
        if (event.type === "tool_execution_end" && runControl.unattended) {
          const blocked = event.result.details as { blocked?: unknown; reason?: unknown } | undefined;
          // ACT: 条数上限、供应商状态不明等硬阻断不得自动续轮重试；保留真实原因并结束为未完成。
          if (blocked?.blocked === true && ["projectLimit", "contextIrUnknown", "confirmationRejected", "shotNotApproved"].includes(String(blocked.reason))) {
            unattendedHardStop = `无人值守未完成：媒体生成被硬阻止（${String(blocked.reason)}），需要人工核对预算、供应商状态或素材后再继续；不会自动重投付费任务。`;
          }
          if (!materialAdoptionNotified && !event.isError && event.toolName === "storyboardUpsert") {
            // ACT: 只有真实写入分镜引用（sceneRef/characterRefs/propRefs 至少一项）后才记录自动采用；
            // 空引用的成功写入不能冒充“已采用推荐”。
            const referenceCount = (event.result.details as { referenceCount?: unknown } | undefined)?.referenceCount;
            if (typeof referenceCount === "number" && referenceCount > 0) {
              materialAdoptionNotified = true;
              send({
                type: "warning",
                message: "无人值守已自动采用主 Agent 的素材推荐绑定：后续生成会直接读取分镜中的人物/场景/道具引用及其当前图片，不再等待素材对应面板确认。",
                blockId: "unattended:material-adopted",
              });
            }
          }
          if (event.toolName === "exportTimeline") {
            if (event.isError) exportEvidence = undefined;
            else {
              // ACT: 只认真实返回的 outputPath、目标比例、本次导出开始时的源 revision 与来源完整性；导出后不再读取时间轴补证。
              let details = event.result.details as { outputPath?: unknown; timelineRevision?: unknown; targetRatio?: unknown; aspectAdapted?: unknown; visualClipCount?: unknown; composition?: unknown; sourceIdentityMissing?: unknown } | undefined;
              let outputPath: unknown = details?.outputPath;
              if (typeof outputPath !== "string") {
                try {
                  details = JSON.parse(resultText) as typeof details;
                  outputPath = details?.outputPath;
                } catch { outputPath = undefined; }
              }
              const sourceRevision = typeof details?.timelineRevision === "string" && details.timelineRevision.trim()
                ? details.timelineRevision.trim() : undefined;
              if (typeof outputPath === "string" && outputPath.trim() && sourceRevision) {
                const path = outputPath.trim();
                const targetRatio = typeof details?.targetRatio === "string" && details.targetRatio.trim() ? details.targetRatio.trim() : undefined;
                const aspectAdapted = typeof details?.aspectAdapted === "boolean" ? details.aspectAdapted : undefined;
                const visualClipCount = typeof details?.visualClipCount === "number" ? details.visualClipCount : undefined;
                const compositionSequence = (details?.composition as { sequence?: unknown } | undefined)?.sequence;
                const compositionNodeCount = Array.isArray(compositionSequence)
                  ? compositionSequence.filter(item => item && typeof item === "object" && typeof (item as { nodeId?: unknown }).nodeId === "string" && !!(item as { nodeId: string }).nodeId).length
                  : 0;
                const sourceIdentityMissing = Array.isArray(details?.sourceIdentityMissing)
                  ? details.sourceIdentityMissing.flatMap(item => {
                    if (!item || typeof item !== "object") return [];
                    const record = item as { clipId?: unknown; shotId?: unknown; path?: unknown; reason?: unknown };
                    return typeof record.clipId === "string" && record.clipId
                      ? [{ clipId: record.clipId, ...(typeof record.shotId === "string" ? { shotId: record.shotId } : {}), ...(typeof record.path === "string" ? { path: record.path } : {}), ...(typeof record.reason === "string" ? { reason: record.reason } : {}) }]
                      : [];
                  })
                  : undefined;
                exportEvidence = {
                  outputPath: path, revision: sourceRevision,
                  ...(targetRatio ? { targetRatio } : {}),
                  ...(aspectAdapted !== undefined ? { aspectAdapted } : {}),
                  ...(visualClipCount !== undefined ? { visualClipCount } : {}),
                  compositionNodeCount,
                  ...(sourceIdentityMissing?.length ? { sourceIdentityMissing } : {}),
                };
              } else {
                // ACT: 缺少本次源 revision 的旧结果不能当成通过证据；明确告知并保持未完成。
                exportEvidence = undefined;
                send({
                  type: "warning",
                  message: "导出结果没有携带本次导出开始时的源时间轴 revision，无法证明成片与当前时间轴一致；不会据此宣称无人值守完成，请重新导出。",
                  blockId: "unattended:export-revision-missing",
                });
              }
            }
          } else if (!event.isError && timelineMutationTools.has(event.toolName) && exportEvidence) {
            // ACT: 导出后任何时间轴增删改都作废旧成片证据，必须重新导出。
            exportEvidence = undefined;
            send({ type: "warning", message: "导出后时间轴又发生了变化，旧成片证据已作废，需要重新导出。", blockId: "unattended:export-invalidated" });
          }
        }
      }
      if (event.type === "tool_execution_update") {
        send({
          type: "tool",
          blockId: toolBlocks.get(event.toolCallId) ?? event.toolCallId,
          tool: { id: event.toolCallId, name: event.toolName, status: "running", result: getToolResultText(event.partialResult.content) },
        });
      }
      if (event.type === "message_end" && event.message.role === "assistant") {
        const toolStatus = event.message.stopReason === "error" || event.message.stopReason === "aborted" ? "interrupted" : "running";
        event.message.content.forEach((part, index) => {
          const blockId = `${messageIndex}:${index}`;
          if (part.type === "text" || part.type === "thinking") {
            send({ type: part.type, blockId, content: part.type === "text" ? part.text : part.thinking, done: true });
          } else if (part.type === "toolCall") {
            toolBlocks.set(part.id, blockId);
            send({ type: "tool", blockId, tool: { id: part.id, name: part.name, args: part.arguments, status: toolStatus } });
          }
        });
        if (firstTokenAt !== undefined && event.message.usage.output > 0) {
          const decodeMs = performance.now() - firstTokenAt;
          if (decodeMs > 0) {
            timing.outputTokens += event.message.usage.output;
            timing.decodeMs += decodeMs;
          }
        }
        firstTokenAt = undefined;
        modelError = event.message.stopReason === "error" ? event.message.errorMessage || "模型请求失败"
          : event.message.stopReason === "length" ? "模型回复因长度限制被截断，未能完整生成回答。" : undefined;
        limited = event.message.stopReason === "length";
      }
      if (event.type === "message_end" || event.type === "compaction_end") {
        // ACT: SDK 先通知监听器再保存消息，等本次同步落盘后按消息边界更新，避免逐 token 扫描历史。
        // microtask 里抛错会逃逸成 uncaughtException（路由 try 罩不住），统计失败只影响展示，降级为日志。
        queueMicrotask(() => {
          try { send({ type: "stats", stats: getAgentStats(history, timing), contextUsage: getAgentContext(history, session.model?.contextWindow) }); }
          catch (error) { console.error("[agent] 统计计算失败", error); }
        });
      }
    });
    const abort = () => {
      // ACT: 浮动 Promise 的 rejection 会成为 unhandledRejection；停止失败只影响清理，降级为日志。
      session.abort().catch(error => console.error("[agent] 停止会话失败", error));
    };
    signal?.addEventListener("abort", abort, { once: true });
    let failure: unknown;
    try {
      signal?.throwIfAborted();
      send({ type: "session", file: basename(history.getSessionFile()!), runId: active.runId });
      if (parentFile && child) {
        const agent = { ...child, file, runId: active.runId, parentFile, providerId, modelId, thinkingLevel, status: "running" as const, result: undefined };
        await updateSubAgent(cwd, parentFile, agent);
        send({ type: "subAgent", agent });
      }
      if (resendEntry) {
        // ACT: 只截断 SDK 当前分支；旧记录留在 JSONL 中，不再进入当前上下文。
        if (resendEntry.parentId) history.branch(resendEntry.parentId);
        else history.resetLeaf();
        history.appendModelChange(providerId, modelId);
        history.appendThinkingLevelChange(effectiveThinkingLevel);
        history.appendCustomEntry("easyvideogenReasoning", { thinkingLevel: thinkingLevel ?? null });
        session.agent.state.messages = history.buildSessionContext().messages;
        userMessageId = history.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "user")?.id;
      }
      // ACT: 绑定记录放在重发分支归位之后，避免写到即将被截断的分支上。
      // ACT: 旧会话没有绑定时只在首次运行补记一次；后续发送始终使用绑定画布，不再跟随当前活动画布。
      if (pendingBinding) history.appendCustomEntry("easyvideogenCanvasBinding", pendingBinding);
      send({ type: "stats", stats: getAgentStats(history), contextUsage: getAgentContext(history, session.model?.contextWindow) });
      // ACT: 文本和文档正文已解析并注入首轮上下文；视频在请求时加载；图片按模型能力走真实图片附件。
      // SDK 仅以空格分隔技能名；兼容换行输入与追加的附件说明。
      if (peerMessage) {
        const pending = session.sendCustomMessage({ customType: "agentMessage", content: agentMessageContent(peerMessage), display: true, details: peerMessage }, { triggerTurn: true });
        messageAccepted = true;
        send({ type: "agentMessage", ...peerMessage });
        await pending;
      } else {
        await session.prompt(attachmentContent.replace(/^(\/skill:\S+)\s+/, "$1 "));
      }
      signal?.throwIfAborted();
      // ACT: 媒体硬阻断（条数上限、供应商状态不明等）不会因新输入或后续导出被静默清除。
      if (!unattendedFailure && unattendedHardStop) {
        unattendedFailure = unattendedHardStop;
        unattendedFailureHard = true;
      }
      // ACT: 早期续轮失败只代表当时没有有效成片；用户新输入或后续导出可能已经补齐。
      // 非硬阻断在收尾前按当前真实文件、比例与源 revision 重新评估，只有当前仍失败才报错。
      if (unattendedFailure && !unattendedFailureHard) {
        const current = await unattendedExportState();
        if (current.ok) unattendedFailure = undefined;
        else unattendedFailure = `无人值守未完成：${current.reason}`;
      }
      if (unattendedFailure) throw Object.assign(new Error(unattendedFailure), { code: "AGENT_UNATTENDED_INCOMPLETE" });
      // ACT: 无人值守遇到没有可靠答案的提问时明确以未完成结束，不把跳过当成用户回答继续制作。
      const unattendedIncomplete = question?.unattendedIncomplete?.();
      if (unattendedIncomplete) throw Object.assign(new Error(unattendedIncomplete), { code: "AGENT_UNATTENDED_INCOMPLETE" });
      // ACT: 纠正后仍未调用 askUser，说明本轮没有真正把待确认信息交给用户；明确报错并保留会话与已有成果，
      // 不发送 done、不伪造用户回答，也不继续任何生成。
      if (askUserMissing) throw Object.assign(new Error("需要用户确认或补充信息，但 Agent 没有发起提问卡片。已保留当前会话与已有成果，未继续生成；请补充所需信息或重新发送后再试。"), { code: "AGENT_ASK_USER_REQUIRED" });
      // ACT: 猜测档位的模型被端点拒绝思考参数时自动降级并替换为提醒文案（E1 完整方案）。
      if (modelError) throw Object.assign(new Error(maybeDowngradeReasoning(providerId, modelId, modelError) ?? modelError), limited ? { code: "AGENT_LENGTH" } : {});
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      try {
        // ACT: 用户停止时 SDK 队列可能尚未投递；保留已确认接收的文字，重开子会话也不会丢失。
        try { session.clearQueue(); }
        catch (error) { console.warn("[agent] 清理会话队列失败", error); }
        try { delivery.savePendingMessages(sendUserMessage); }
        catch (error) { console.warn("[agent] 保存待投递消息失败", error); }
        try { sendUserMessage(); }
        catch (error) { console.warn("[agent] 投递用户消息失败", error); }
        if (resendEntry && !messageAccepted && resumeLeafId) {
          history.branch(resumeLeafId);
          // 分支指针本身不落盘，追加当前模型配置以保存恢复位置。
          history.appendModelChange(providerId, modelId);
          session.agent.state.messages = history.buildSessionContext().messages;
        }
        // ACT: 只记录有首个内容增量的生成耗时，旧历史和未计时输出不参与速度统计。
        if (timing.decodeMs > 0) history.appendCustomEntry("easyvideogenTiming", timing);
        send({ type: "stats", stats: getAgentStats(history), contextUsage: getAgentContext(history, session.model?.contextWindow) });
        const mediaReceipt = getMediaTaskReceipt(cwd, file, mediaReceiptSince);
        if (mediaReceipt.totalQuantity) send({ type: "mediaReceipt", runId: active.runId, ...mediaReceipt });
        if (parentFile && child) {
          const entry = history.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "assistant");
          const last = entry?.type === "message" ? entry.message : undefined;
          const result = failure instanceof Error && !limited ? failure.message : last?.role === "assistant" ? getToolResultText(last.content.filter(part => part.type === "text")) : "";
          const status = signal?.aborted ? "cancelled" : limited ? "limited" : failure ? "error" : "completed";
          const agent = { ...child, file, runId: active.runId, parentFile, providerId, modelId, thinkingLevel, status, result } as const;
          await updateSubAgent(cwd, parentFile, agent);
          send({ type: "subAgent", agent });
        }
      } finally {
        try { session.dispose(); }
        catch (error) { console.warn("[agent] 释放会话失败", error); }
        try { onFinish?.(history.getEntries().slice(active.entryOffset)); }
        catch (error) { console.warn("[agent] 完成本轮回调失败", error); }
      }
    }
  } finally {
    unregister();
    release();
    if (!messageAccepted) {
      for (const path of mentionFiles) {
        try {
          await unlink(path);
        } catch (error) {
          console.warn("[agent] 清理 mention 快照失败", path, error);
        }
      }
    }
    unregisterRun();
    unregisterControlAlias();
    unregisterControl();
    finished.resolve();
  }
}

export * from "@/agent/runtime/sessions";
export * from "@/agent/runtime/control";
export { agentMentionsSchema } from "@/agent/runtime/mentions";
