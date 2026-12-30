<template>
  <section v-show="visible" class="agent">
    <el-alert
      v-if="unavailableTools.length"
      class="unavailableTools"
      type="warning"
      :closable="false"
      showIcon
      title="部分 Agent 工具加载失败"
      :description="`以下工具本轮不可用：${unavailableTools.join('、')}。对应插件未加载成功，Agent 不会调用它们，也不会用缺失能力声称完成制作。`" />
    <agentMenu
      :key="conversationKey"
      :name="name"
      :displayName="displayName"
      :history="history"
      :sessionFile="sessionFile"
      :parentFile="selectedConversation?.parentFile"
      :subAgents="selectedConversation?.subAgents"
      :loading="loading || historyLoading"
      @open-sub-agent="selectConversation"
      @back="backToParent"
      @new-chat="newConversation"
      @history="loadHistory(!initialized, true)"
      @select="selectConversation"
      @rename="renameConversation"
      @remove="removeConversation"
      @close="visible = false" />
    <conversation
      v-for="item in conversations"
      v-show="item.key === conversationKey"
      :key="item.key"
      :ref="instance => setConversationRef(item, instance)"
      :active="visible && item.key === conversationKey"
      :initialSession="item.session"
      :sessionFile="item.file"
      :canvasId="item.canvasId"
      :homeSubmissionId="item.homeSubmissionId"
      :disabled="loading || !initialized"
      @session="setSessionFile(item, $event)"
      @binding="canvasId => updateConversationCanvas(item, canvasId)"
      @event="event => receiveAgentEvent(event, item)"
      @sent="(prompt, canvasId) => updateConversationName(item, prompt, canvasId)" />
  </section>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance } from "vue";
import axios from "axios";
import { translate } from "@easyvideogen/i18n/vue";
import { ElMessage } from "element-plus";
import { useWorkspaceStore } from "@/stores/workspace";
import { activeAgentDirectory, activeAgentSession, registerMaterialRecommendationHandler, registerNodeEditHandler, selectSessionForCanvas, sessionCanvasKey, stopAgent } from "@/lib/agentControl";
import type { AgentConversation, AgentHistory } from "./types";
import type { AgentEvent, AgentSubAgent } from "@easyvideogen/server/agent/types";
import agentMenu from "./menu.vue";
import conversation from "./conversation.vue";

const visible = defineModel<boolean>({ default: false });
// ACT: 非核心工具加载失败也必须让用户看见具体工具名，而不只是 console.warn。
const unavailableTools = ref<string[]>([]);
let unavailableLoading = false;
async function loadUnavailableTools() {
  if (unavailableLoading) return;
  unavailableLoading = true;
  try {
    const { data } = await axios.get<{ data?: { unavailableTools?: unknown } }>("/api/agent/tools", { headers: { "x-easyvideogen-workspace": "1" } });
    const tools = data?.data?.unavailableTools;
    unavailableTools.value = Array.isArray(tools) ? tools.filter((item): item is string => typeof item === "string" && !!item) : [];
  } catch (error) {
    console.warn("[Agent] 读取不可用工具列表失败", error);
  } finally {
    unavailableLoading = false;
  }
}
// ACT: 工具在首次运行装配时才可能失败；打开 Agent 面板时重新读取一次，不在每次渲染时轮询。
watch(visible, value => { if (value) void loadUnavailableTools(); });
type AgentSessionSnapshot = AgentConversation;
type OpenConversation = { key: number; homeSubmissionId?: string; name: string; displayName?: string; canvasId?: string; canvasName?: string; file?: string; parentFile?: string; runId?: string; retiredRunIds: Set<string>; subAgents: AgentSubAgent[]; session: AgentSessionSnapshot | null };
// ACT: 会话实例保留到工作区关闭，让切换后的回复继续接收流式内容。
const conversations = ref<OpenConversation[]>([]);
const conversationKey = ref(0);
const selectedConversation = computed(() => conversations.value.find(item => item.key === conversationKey.value));
// ACT: 新对话是现有自动命名逻辑使用的保留值；仅翻译显示，不改变存储或比较值。
const name = computed(() => {
  const value = selectedConversation.value?.name;
  return value && value !== "新对话" ? value : translate("新对话");
});
// ACT: 画布名作为元数据计算展示，不写回会话标题；重命名只改主题。
const displayName = computed(() => {
  const item = selectedConversation.value;
  if (!item) return translate("新对话");
  return item.displayName || (item.canvasName && item.name !== "新对话" ? `${item.name}｜${item.canvasName}` : name.value);
});
const sessionFile = computed(() => selectedConversation.value?.file);
const workspaceStore = useWorkspaceStore();
// ACT: 新建会话读取当前画布并固定；没有画布时仍可创建普通聊天会话，由首次发送补记。
const currentCanvasPath = inject<(() => string | undefined) | undefined>("currentCanvasPath", undefined);
const ensureCanvas = inject<((canvasId: string, signal?: AbortSignal, activate?: boolean) => Promise<unknown>) | undefined>("ensureCanvas", undefined);
let projectDirectory = workspaceStore.project?.directory;
// ACT: 素材面板只读取当前活动会话的无人值守状态；切换会话时由这里同步活动文件和所属工作区。
watch([() => conversationKey.value, sessionFile], () => {
  activeAgentSession.value = sessionFile.value;
  activeAgentDirectory.value = projectDirectory;
}, { immediate: true, flush: "sync" });
const history = ref<AgentHistory[]>([]);
const loading = ref(false);
const historyLoading = ref(false);
const initialized = ref(false);
// ACT: 画布 2 秒内未就绪时先打开空白对话，但保留恢复标记；画布就绪事件到来或用户点击重试时重新恢复本画布会话，不能永久空白。
const pendingCanvasRestore = ref<{ directory: string; ready: boolean } | null>(null);
const canvasRestoring = ref(false);
// ACT: 当前 Agent 面板已跟随的画布；正常 A→B 切换时据此判断是否需要换到 B 的会话，
// 同一画布的重复广播（例如选中历史会话）不能把用户刚选的会话抢回画布最新会话。
let followedCanvasId: string | undefined;
let requestId = 0;
let nextConversationKey = 0;
let taskEvents: EventSource | undefined;
const conversationRefs = new Map<number, InstanceType<typeof conversation>>();
const pendingEvents = new Map<number, AgentEvent[]>();

function showConversation(session: AgentSessionSnapshot | null, activate = true) {
  // ACT: 未落盘的新会话（file 为空）不能用 undefined 匹配到另一条空白会话；只有已有会话文件才复用实例。
  const existing = session?.file ? conversations.value.find(item => item.file === session.file) : undefined;
  if (existing) {
    if (activate) conversationKey.value = existing.key;
    return existing;
  }
  const key = ++nextConversationKey;
  const item = { key, name: session?.name || "新对话", displayName: session?.displayName, canvasId: session?.canvasId, canvasName: session?.canvasName, file: session?.file, parentFile: session?.parentFile, runId: session?.runId, retiredRunIds: new Set<string>(), subAgents: session?.subAgents ?? [], session };
  conversations.value.push(item);
  if (activate) conversationKey.value = key;
  return conversations.value[conversations.value.length - 1]!;
}

function setConversationRef(item: OpenConversation, instance: Element | ComponentPublicInstance | null) {
  if (!instance) { conversationRefs.delete(item.key); return; }
  const view = instance as InstanceType<typeof conversation>;
  conversationRefs.set(item.key, view);
  for (const event of pendingEvents.get(item.key) ?? []) view.receiveEvent(event);
  pendingEvents.delete(item.key);
}

function deliverEvent(item: OpenConversation, event: AgentEvent) {
  const view = conversationRefs.get(item.key);
  if (view) view.receiveEvent(event);
  else {
    const events = pendingEvents.get(item.key) ?? [];
    events.push(event);
    pendingEvents.set(item.key, events);
  }
}

// ACT: 子 Agent 可以继续委派，提问可能包在多层 subAgentEvent 里；恢复时要看最内层事件。
function containsQuestion(event: AgentEvent): boolean {
  let inner = event;
  while (inner.type === "subAgentEvent") inner = inner.event;
  return inner.type === "question";
}

function askUserToolId(event: AgentEvent): string | undefined {
  let inner = event;
  while (inner.type === "subAgentEvent") inner = inner.event;
  return inner.type === "tool" && inner.tool.name === "askUser" ? inner.tool.id : undefined;
}

function receiveAgentEvent(event: AgentEvent, source?: OpenConversation) {
  if (event.type === "subAgent") {
    const child = conversations.value.find(item => item.file === event.agent.file);
    if (event.agent.runId && child?.retiredRunIds.has(event.agent.runId)) return;
    const currentRunId = child && (conversationRefs.get(child.key)?.getRunId() ?? child.runId);
    if (currentRunId && event.agent.runId && currentRunId !== event.agent.runId) return;
    const parent = conversations.value.find(item => item.file === event.agent.parentFile);
    if (!parent) return;
    const current = parent.subAgents.find(agent => agent.file === event.agent.file);
    if (current) Object.assign(current, event.agent);
    else parent.subAgents.push(event.agent);
    if (event.agent.status === "running" && !current && !child) {
      showConversation({ ...event.agent, parentFile: parent.file, messages: [], running: true }, false);
    }
    return;
  }
  if (event.type === "subAgentEvent") {
    const child = conversations.value.find(item => item.file === event.file);
    const view = source ? conversationRefs.get(source.key) : undefined;
    const toolId = askUserToolId(event.event);
    const bridgedTool = !!toolId && !!view?.hasBridgedQuestion(toolId);
    // ACT: 同一张提问卡可能先挂在父会话；子会话随后打开并在原卡片回答时，父会话也要收到工具终态，
    // 否则切回父会话会看到一张已失效却仍显示“等待回答”的旧卡。
    if (bridgedTool) view!.answerBridgeEvent(event.event);
    // ACT: 子 Agent 未选中（未打开）时不能丢掉 pending canvas/timeline/question；
    // 提问由发起该事件的父会话展示和回答，避免为恢复临时创建一个没有历史消息的子会话。
    // 画布/时间轴仍按原路径交给子会话后台代答，不在这里抢执行权。
    if (!child) {
      if (bridgedTool) return;
      if (view?.answerBridgeEvent(event.event)) return;
      receiveAgentEvent(event.event, source);
      return;
    }
    if (child.key !== conversationKey.value) {
      if (containsQuestion(event.event) || bridgedTool) {
        if (view?.answerBridgeEvent(event.event)) return;
      }
    }
    const currentRunId = conversationRefs.get(child.key)?.getRunId();
    if (currentRunId) setConversationRun(child, currentRunId);
    if (child.retiredRunIds.has(event.runId)) return;
    if (event.event.type === "session") {
      if (event.event.file !== event.file || event.event.runId !== event.runId) return;
      setConversationRun(child, event.runId);
    } else if (child.runId && child.runId !== event.runId) return;
    if (event.event.type === "error") {
      const agent = conversations.value.find(item => item.file === child.parentFile)?.subAgents.find(agent => agent.file === event.file);
      if (agent?.status === "running") Object.assign(agent, { status: "cancelled", result: event.event.message });
    }
    if (event.event.type === "done" || event.event.type === "error") {
      child.retiredRunIds.add(event.runId);
      child.runId = undefined;
    }
    deliverEvent(child, event.event);
    return;
  }
  if (event.type === "report") {
    const parent = conversations.value.find(item => item.file === event.parentFile);
    if (parent) deliverEvent(parent, event);
  }
  if (event.type === "agentMessage") {
    const recipient = conversations.value.find(item => item.file === event.toFile);
    if (recipient) deliverEvent(recipient, event);
  }
}

function backToParent() {
  const file = selectedConversation.value?.parentFile;
  if (file) void selectConversation(file);
}

function updateConversationName(item: OpenConversation, prompt: string, canvasId?: string) {
  // ACT: 旧会话首次发送才会补记画布绑定；子会话不绑定画布，不能把前台画布名写进子会话标题。
  if (!item.parentFile && canvasId) {
    item.canvasId = canvasId;
    item.canvasName = canvasDisplayName(canvasId);
  }
  if (item.name === "新对话") item.name = prompt.slice(0, 80);
  item.displayName = !item.parentFile && item.canvasName ? `${item.name}｜${item.canvasName}` : item.name;
  const entry = history.value.find(entry => entry.file === item.file);
  if (entry) {
    entry.name = item.name;
    entry.displayName = item.displayName;
    entry.canvasId = item.canvasId;
    entry.canvasName = item.canvasName;
  }
}

// ACT: 服务端纠正画布绑定（会话事件/绑定冲突错误）时同步父级条目与历史列表，避免标题和下次发送仍用旧画布。
function updateConversationCanvas(item: OpenConversation, canvasId: string) {
  if (item.parentFile || !canvasId) return;
  item.canvasId = canvasId;
  item.canvasName = canvasDisplayName(canvasId);
  if (item.name !== "新对话" && item.canvasName) item.displayName = `${item.name}｜${item.canvasName}`;
  const entry = history.value.find(entry => entry.file === item.file);
  if (entry) {
    entry.canvasId = item.canvasId;
    entry.canvasName = item.canvasName;
    entry.displayName = item.displayName;
  }
}

function setSessionFile(item: OpenConversation, file: string) {
  item.file = file;
  const runId = conversationRefs.get(item.key)?.getRunId();
  if (runId) setConversationRun(item, runId);
  if (item.parentFile) return;
  if (!history.value.some(entry => entry.file === file)) {
    history.value.unshift({ file, name: item.name, displayName: item.displayName, canvasId: item.canvasId, canvasName: item.canvasName, modified: new Date().toISOString(), messageCount: 0 });
  }
}

function setConversationRun(item: OpenConversation, runId: string) {
  // 已结束的 runId 保留到会话关闭，拒绝另一条转发流的迟到事件。
  if (item.retiredRunIds.has(runId)) return;
  if (item.runId && item.runId !== runId) item.retiredRunIds.add(item.runId);
  item.runId = runId;
}

async function newConversation() {
  if (loading.value || historyLoading.value) return;
  const directory = workspaceStore.project?.directory;
  if (!directory) return ElMessage.warning("请先打开项目");
  const currentRequest = ++requestId;
  loading.value = true;
  try {
    const canvasId = currentCanvasPath?.();
    const { data } = await axios.post<{ code: number; data: AgentConversation; message?: string }>("/api/agent/create", {
      directory,
      ...(canvasId ? { canvasId } : {}),
    }, { headers: { "x-easyvideogen-workspace": "1" } });
    if (data.code !== 200) throw new Error(data.message || "新建对话失败");
    if (currentRequest !== requestId) return;
    const session = data.data;
    history.value.unshift({ file: session.file, name: session.name, displayName: session.displayName, canvasId: session.canvasId, canvasName: session.canvasName, modified: new Date().toISOString(), messageCount: 0 });
    pendingCanvasRestore.value = null;
    followedCanvasId = canvasId || session.canvasId;
    showConversation(session);
    initialized.value = true;
  } catch (error) {
    if (currentRequest === requestId) ElMessage.warning(axios.isAxiosError(error)
      ? error.response?.data?.message || "新建对话失败"
      : error instanceof Error ? error.message : "新建对话失败");
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
}

async function readConversation(directory: string, file: string) {
  const { data } = await axios.get<{ code: number; data: AgentSessionSnapshot; message?: string }>("/api/agent/get", {
    params: { directory, sessionFile: file }, headers: { "x-easyvideogen-workspace": "1" },
  });
  if (data.code !== 200) throw new Error(data.message || "读取对话失败");
  return data.data;
}

/** 画布面板与 Agent 面板并行挂载；等当前活动画布确定后再载入本画布会话，避免把旧画布或工作区最新会话当成本画布会话。 */
async function waitForCurrentCanvas(timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = currentCanvasPath?.() ?? "";
    if (value || Date.now() >= deadline) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

/** 空白占位会话是否已被用户输入/发送/运行占用；已占用时自动恢复不抢焦点，保留用户当前会话。 */
function conversationHasUserWork(item = selectedConversation.value) {
  if (!item) return false;
  if (item.file || item.runId || item.session) return true;
  const view = conversationRefs.get(item.key);
  return view?.isUntouched ? !view.isUntouched() : false;
}

/** 以当前已就绪画布重新恢复本画布会话；自动恢复只接管尚未被用户使用的空白对话。 */
async function restorePendingCanvasConversation() {
  const pending = pendingCanvasRestore.value;
  const directory = workspaceStore.project?.directory;
  if (!pending || !directory || pending.directory !== directory || canvasRestoring.value) return;
  if (loading.value || historyLoading.value) return;
  if (!(currentCanvasPath?.() ?? "")) return;
  if (conversationHasUserWork()) {
    pending.ready = true;
    return;
  }
  canvasRestoring.value = true;
  try {
    // 复用同一恢复流程：重新读取当前画布匹配的会话并清除等待标记。
    await loadHistory(true);
  } finally {
    canvasRestoring.value = false;
  }
}

/** 正常切换画布时把 Agent 会话切到目标画布绑定（或空白）的会话，不再依赖刷新恢复标记。 */
async function followCanvasConversation(canvasId: string) {
  if (!workspaceStore.project?.directory || !canvasId) return;
  const open = conversations.value.find(item => !item.parentFile && sessionCanvasKey(item.canvasId, projectDirectory) === sessionCanvasKey(canvasId, projectDirectory));
  if (open) {
    // 上一画布的历史读取可能还在途：切到已打开会话前先作废它，避免其晚到结果把会话拉回去。
    requestId += 1;
    loading.value = false;
    historyLoading.value = false;
    followedCanvasId = canvasId;
    pendingCanvasRestore.value = null;
    conversationKey.value = open.key;
    return;
  }
  await loadHistory(true, false, canvasId);
}

function handleCanvasReady(event: Event) {
  const detail = (event as CustomEvent<{ directory?: unknown; canvasId?: unknown }>).detail;
  const canvasId = typeof detail?.canvasId === "string" ? detail.canvasId : "";
  if (!canvasId || (typeof detail?.directory === "string" && detail.directory !== projectDirectory)) return;
  // ACT: 首页待提交事务正在自己创建并确认本次画布，期间不按画布就绪事件更换会话。
  const submission = workspaceStore.pendingAgentMessage;
  const selected = selectedConversation.value;
  if (workspaceStore.pendingHomeBlocking && submission && submission.directory === projectDirectory && selected
    && (submission.sessionFile ? submission.sessionFile === selected.file : selected.homeSubmissionId === (submission.submissionId ?? ""))) return;
  const pending = pendingCanvasRestore.value;
  if (pending && pending.directory === projectDirectory) {
    pending.ready = true;
    if (loading.value || historyLoading.value || canvasRestoring.value) return;
    void restorePendingCanvasConversation();
    return;
  }
  // ACT: 正常 A→B 切画布时已有会话没有 pendingCanvasRestore，也必须跟到 B；同一画布的重复就绪广播直接忽略。
  if (sessionCanvasKey(followedCanvasId, projectDirectory) === sessionCanvasKey(canvasId, projectDirectory)) return;
  void followCanvasConversation(canvasId);
}

async function loadHistory(openLatest = false, notifyError = false, requestedCanvasId?: string) {
  const directory = workspaceStore.project?.directory;
  if (!directory) return;
  // 跟随画布切换必须立即作废上一画布在途的历史/会话读取，不能被 loading 早退挡住。
  if (!requestedCanvasId && (loading.value || historyLoading.value)) return;
  const previousFollowedCanvas = followedCanvasId;
  if (requestedCanvasId) followedCanvasId = requestedCanvasId;
  else if (openLatest) followedCanvasId = currentCanvasPath?.() || undefined;
  const currentRequest = ++requestId;
  historyLoading.value = true;
  loading.value = openLatest;
  try {
    const { data } = await axios.get<{ code: number; data: AgentHistory[]; message?: string }>("/api/agent/list", {
      params: { directory }, headers: { "x-easyvideogen-workspace": "1" },
    });
    if (data.code !== 200) throw new Error(data.message || "读取历史对话失败");
    if (currentRequest !== requestId) return;
    history.value = data.data;
    // 首条回复结束前会话可能尚未落盘，仍允许从历史菜单切回。
    for (const item of conversations.value) if (item.file) setSessionFile(item, item.file);
    if (openLatest) {
      let session: AgentSessionSnapshot | null = null;
      const pending = !requestedCanvasId && workspaceStore.pendingAgentMessage?.directory === directory ? workspaceStore.pendingAgentMessage : null;
      if (pending?.sessionFile) {
        session = await readConversation(directory, pending.sessionFile);
        if (currentRequest !== requestId) return;
      } else if (!pending) {
        const sessions = data.data;
        const hasCanvasSessions = sessions.some(item => Boolean(sessionCanvasKey(item.canvasId, directory)));
        // 未注入当前画布读取器（独立挂载场景）时保留旧“最近会话”行为；有读取器就以当前画布为准。
        let target: AgentHistory | undefined;
        if (!currentCanvasPath) target = sessions[0];
        else {
          const waitedCanvas = requestedCanvasId ?? (hasCanvasSessions ? await waitForCurrentCanvas() : currentCanvasPath());
          if (currentRequest !== requestId) return;
          // ACT: 超时后画布可能刚好就绪；再取一次实时值，避免把已就绪的画布误判成等待恢复。
          const activeCanvas = waitedCanvas || currentCanvasPath();
          if (!requestedCanvasId && hasCanvasSessions && !activeCanvas) {
            pendingCanvasRestore.value = { directory, ready: false };
            showConversation(null);
            initialized.value = true;
            return;
          }
          // ACT: 当前画布明确但没有匹配会话时，不用其它画布的会话代替；为本画布打开一个尚未落盘的新会话。
          target = selectSessionForCanvas(sessions, activeCanvas, directory);
          followedCanvasId = activeCanvas || undefined;
        }
        if (target) session = await readConversation(directory, target.file);
        if (currentRequest !== requestId) return;
      }
      pendingCanvasRestore.value = null;
      const opened = showConversation(session);
      if (pending && workspaceStore.pendingAgentMessage === pending && !pending.sessionFile && !opened.file) opened.homeSubmissionId = pending.submissionId ?? "";
      initialized.value = true;
    }
  } catch (error) {
    if (currentRequest === requestId) {
      if (requestedCanvasId) followedCanvasId = previousFollowedCanvas;
      if (notifyError) ElMessage.warning(axios.isAxiosError(error)
        ? error.response?.data?.message || "读取历史对话失败"
        : error instanceof Error ? error.message : "读取历史对话失败");
      else console.warn("读取历史对话失败", error);
    }
  } finally {
    if (currentRequest === requestId) {
      historyLoading.value = false;
      loading.value = false;
    }
  }
}

/**
 * 手动打开历史会话/通知定位时，若会话绑定画布与当前前台画布不同，先在前台激活该画布并等待就绪，
 * 再显示会话，避免“前台显示画布 A、实际发送到会话绑定画布 B”。无 canvasId 或独立挂载无画布宿主时保持兼容。
 */
async function activateConversationCanvas(canvasId: string | undefined) {
  const target = canvasId?.trim();
  if (!target) return true;
  const current = currentCanvasPath?.() ?? "";
  if (sessionCanvasKey(current, projectDirectory) === sessionCanvasKey(target, projectDirectory)) {
    followedCanvasId = target;
    return true;
  }
  if (!ensureCanvas) return true;
  const previous = followedCanvasId;
  // ACT: 先占住跟随标记，避免 activate 触发的 canvasReady 把手动选择的会话又按画布默认会话覆盖。
  followedCanvasId = target;
  try {
    await ensureCanvas(target, AbortSignal.timeout(30000), true);
    followedCanvasId = target;
    return true;
  } catch (error) {
    if (sessionCanvasKey(followedCanvasId, projectDirectory) === sessionCanvasKey(target, projectDirectory)) followedCanvasId = previous;
    throw error;
  }
}

async function selectConversation(file: string) {
  const directory = workspaceStore.project?.directory;
  if (!directory || loading.value || historyLoading.value || file === sessionFile.value) return;
  const existing = conversations.value.find(item => item.file === file);
  const currentRequest = ++requestId;
  loading.value = true;
  try {
    if (existing) {
      await activateConversationCanvas(existing.canvasId);
      if (currentRequest !== requestId) return;
      pendingCanvasRestore.value = null;
      conversationKey.value = existing.key;
      initialized.value = true;
      return;
    }
    const session = await readConversation(directory, file);
    if (currentRequest !== requestId) return;
    await activateConversationCanvas(session.canvasId);
    if (currentRequest !== requestId) return;
    pendingCanvasRestore.value = null;
    showConversation(session);
    initialized.value = true;
  } catch (error) {
    if (currentRequest === requestId) ElMessage.warning(axios.isAxiosError(error)
      ? error.response?.data?.message || "读取对话失败"
      : error instanceof Error ? error.message : "读取对话失败");
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
}

async function renameConversation(file: string, value: string) {
  const directory = workspaceStore.project?.directory;
  const item = history.value.find(item => item.file === file);
  const nextName = value.trim();
  if (!directory || loading.value || historyLoading.value || (!item && file !== sessionFile.value)) return;
  if (!nextName || nextName.length > 80) return ElMessage.warning("请输入 1–80 个字符的对话名称");
  if (nextName === (file === sessionFile.value ? name.value : item?.name)) return;
  const currentRequest = ++requestId;
  loading.value = true;
  try {
    const { data } = await axios.patch<{ code: number; data: { name: string }; message?: string }>("/api/agent/rename", {
      directory, sessionFile: file, name: nextName,
    }, { headers: { "x-easyvideogen-workspace": "1" } });
    if (data.code !== 200) throw new Error(data.message || "重命名对话失败");
    if (currentRequest !== requestId) return;
    if (item) {
      item.name = data.data.name;
      item.displayName = item.canvasName ? `${item.name}｜${item.canvasName}` : item.name;
    }
    const opened = conversations.value.find(item => item.file === file);
    if (opened) {
      opened.name = data.data.name;
      opened.displayName = opened.canvasName ? `${opened.name}｜${opened.canvasName}` : opened.name;
    }
  } catch (error) {
    if (currentRequest === requestId) ElMessage.warning(axios.isAxiosError(error)
      ? error.response?.data?.message || "重命名对话失败"
      : error instanceof Error ? error.message : "重命名对话失败");
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
}

async function removeConversation(file: string) {
  const directory = workspaceStore.project?.directory;
  if (!directory || loading.value || historyLoading.value || history.value.length <= 1 || !history.value.some(item => item.file === file)) return;
  if (!/^[\w-]+\.jsonl$/.test(file)) return ElMessage.warning("对话文件名无效");
  const currentRequest = ++requestId;
  loading.value = true;
  try {
    // ACT: 会话文件属于工作区内部记录，只能走服务端所有者入口删除（公开文件 API 会拒绝 .agent）。
    await axios.delete("/api/agent/session", { data: { directory, sessionFile: file }, headers: { "x-easyvideogen-workspace": "1" } });
    if (currentRequest !== requestId) return;
    history.value = history.value.filter(item => item.file !== file);
    if (file === sessionFile.value) {
      showConversation(null);
      initialized.value = true;
    }
    conversations.value = conversations.value.filter(item => item.file !== file);
  } catch (error) {
    if (currentRequest === requestId) ElMessage.warning(axios.isAxiosError(error)
      ? error.response?.data?.message || "移除历史对话失败"
      : error instanceof Error ? error.message : "移除历史对话失败");
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
}

function stopProject(directory = projectDirectory) {
  if (!directory) return;
  const stops = [...conversationRefs.values()].map(view => view.beginProjectStop());
  void stopAgent(directory, stops.flatMap(stop => stop.runIds), undefined, { scope: "production" }).then(() => {
    for (const stop of stops) stop.finish(true);
  }).catch(error => {
    for (const stop of stops) stop.finish(false);
    console.warn("停止生成失败", error);
  });
}

watch(() => workspaceStore.project?.directory, directory => {
  projectDirectory = directory;
  taskEvents?.close();
  taskEvents = undefined;
  if (directory) {
    const ownerBindings = new Map<string, Promise<void>>();
    taskEvents = new EventSource(`/api/ai/media/taskEvents?workspace=${encodeURIComponent(directory)}`);
    taskEvents.onmessage = async event => {
      let data: { id?: string; mediaType?: string; status?: string; error?: string; modelType?: string; origin?: "tool" | "node" | "api"; sessionFile?: string; recovered?: boolean };
      try { data = JSON.parse(event.data); }
      catch { return; }
      if (projectDirectory !== directory) return;
      if (data.status === "pending") {
        const owner = sessionFile.value;
        if (data.id && owner && !data.sessionFile) {
          const binding = fetch("/api/ai/media/owner", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
            body: JSON.stringify({ id: data.id, sessionFile: owner }),
          }).then(response => { if (!response.ok) throw new Error("任务会话绑定失败"); }).catch(() => {});
          ownerBindings.set(data.id, binding);
        }
        return;
      }
      let owner = data.sessionFile;
      if (data.id) {
        await ownerBindings.get(data.id);
        ownerBindings.delete(data.id);
        if (!owner) {
          const task = await fetch(`/api/ai/media/task?id=${encodeURIComponent(data.id)}`, { cache: "no-store" })
            .then(response => response.ok ? response.json() : null).catch(() => null);
          owner = typeof task?.data?.sessionFile === "string" ? task.data.sessionFile : undefined;
        }
      }
      const label = data.mediaType === "video" ? "视频" : data.mediaType === "image" ? "图片" : data.mediaType === "audio" ? "音频" : undefined;
      if (!label || projectDirectory !== directory) return;
      // ACT: tool 任务完成时如果原 run 还在，由 waitForMediaTask 消费，不重复投递；
      // run 已结束/窗口不在线时，持久任务结果必须回灌会话，否则结果会永久丢在任务库里。
      const ownerConversation = owner ? conversations.value.find(item => item.file === owner) : undefined;
      const ownerRunning = Boolean(ownerConversation && conversationRefs.get(ownerConversation.key)?.getRunId());
      const notifySettled = Boolean(data.id && owner && (data.origin !== "tool" || !ownerRunning || data.recovered));
      if (data.status === "succeeded" && notifySettled) {
        void fetch("/api/agent/nodeResult", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
          body: JSON.stringify({ directory, message: `${label}生成完成（${data.modelType ?? "未知模型"}）`, source: "mediaTask", taskId: data.id, sessionFile: owner }),
          keepalive: true,
        }).catch(() => {});
      }
      if (data.status === "failed" && notifySettled) {
        void fetch("/api/agent/nodeError", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
          body: JSON.stringify({ directory, message: `${label}生成失败：${data.error ?? "未知错误"}`, source: "mediaTask", taskId: data.id, sessionFile: owner }),
          keepalive: true,
        }).catch(() => {});
      }
    };
  }
  requestId++;
  history.value = [];
  conversations.value = [];
  conversationRefs.clear();
  pendingEvents.clear();
  pendingCanvasRestore.value = null;
  followedCanvasId = undefined;
  canvasRestoring.value = false;
  initialized.value = false;
  loading.value = false;
  historyLoading.value = false;
  showConversation(null);
  if (visible.value && directory) void loadHistory(true);
}, { immediate: true, flush: "sync" });
watch(visible, active => {
  if (!active) return;
  if (pendingCanvasRestore.value) void restorePendingCanvasConversation();
  else if (!initialized.value) void loadHistory(true);
});
// ACT: 页面切换/卸载只断开视图，任务留在服务端；停止始终是用户的显式动作。
async function ensureAgentReady() {
  visible.value = true;
  await nextTick();
  for (let attempt = 0; attempt < 50 && (loading.value || historyLoading.value); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (loading.value || historyLoading.value) throw new Error("Agent 正在加载对话，请稍后重试");
  if (!initialized.value) await loadHistory(true);
}

async function openCanvasConversation(canvasId: string) {
  let item = conversations.value.find(entry => entry.canvasId === canvasId && !entry.parentFile);
  if (!item) {
    const known = history.value.find(entry => entry.canvasId === canvasId);
    if (known) {
      await selectConversation(known.file);
      item = conversations.value.find(entry => entry.file === known.file);
    }
  }
  if (!item) {
    const directory = workspaceStore.project?.directory;
    if (!directory) throw new Error("请先打开项目");
    const { data } = await axios.post<{ code: number; data: AgentConversation; message?: string }>("/api/agent/create", {
      directory, canvasId,
    }, { headers: { "x-easyvideogen-workspace": "1" } });
    if (data.code !== 200) throw new Error(data.message || "新建对话失败");
    item = showConversation(data.data);
    initialized.value = true;
  }
  pendingCanvasRestore.value = null;
  conversationKey.value = item.key;
  await nextTick();
  const view = conversationRefs.get(item.key);
  if (!view) throw new Error("Agent 对话尚未就绪，请稍后重试");
  return view;
}

let unregisterMaterialRecommendation: (() => void) | undefined;
let unregisterNodeEdit: (() => void) | undefined;
function canvasDisplayName(path: string) {
  return path.replaceAll("\\", "/").split("/").pop()?.replace(/\.json$/i, "") || path;
}
function syncRenamedCanvas(event: Event) {
  const detail = (event as CustomEvent<{ previous?: unknown; target?: unknown }>).detail;
  if (typeof detail?.previous !== "string" || typeof detail?.target !== "string") return;
  for (const item of conversations.value) {
    if (item.canvasId !== detail.previous) continue;
    item.canvasId = detail.target;
    item.canvasName = canvasDisplayName(detail.target);
    if (item.name !== "新对话") item.displayName = `${item.name}｜${item.canvasName}`;
  }
  for (const item of history.value) {
    if (item.canvasId !== detail.previous) continue;
    item.canvasId = detail.target;
    item.canvasName = canvasDisplayName(detail.target);
    if (item.name !== "新对话") item.displayName = `${item.name}｜${item.canvasName}`;
  }
}
// ACT: 通知点击定位：工作区解析出目标工程与会话后派发本机事件，由对话面板按会话文件真正切换；同名会话不按显示名猜。
function handleOpenAgentSession(event: Event) {
  const detail = (event as CustomEvent<{ sessionFile?: unknown }>).detail;
  const file = typeof detail?.sessionFile === "string" ? detail.sessionFile.trim() : "";
  if (!file) return;
  void selectConversation(file);
}

onMounted(() => {
  void loadUnavailableTools();
  window.addEventListener("easyvideogen:canvasRenamed", syncRenamedCanvas);
  window.addEventListener("easyvideogen:open-agent-session", handleOpenAgentSession);
  window.addEventListener("easyvideogen:canvasReady", handleCanvasReady);
  // ACT: 素材面板的“生成推荐”只把请求交给当前主 Agent；推荐与绑定都在 Agent 工具链中完成，不依赖弹窗。
  unregisterNodeEdit = registerNodeEditHandler(async ({ canvasId, nodeId }) => {
    await ensureAgentReady();
    const view = await openCanvasConversation(canvasId);
    await view.openNodeEdit(canvasId, nodeId);
  });
  unregisterMaterialRecommendation = registerMaterialRecommendationHandler(async canvasId => {
    await ensureAgentReady();
    if (canvasId) {
      const view = await openCanvasConversation(canvasId);
      await view.sendMaterialRecommendation();
      return;
    }
    let item = selectedConversation.value;
    if (item?.parentFile) {
      const parentFile = item.parentFile;
      const parent = conversations.value.find(entry => entry.file === parentFile);
      if (parent) {
        conversationKey.value = parent.key;
        item = parent;
      } else {
        await selectConversation(parentFile);
        item = selectedConversation.value;
      }
    }
    if (!item) {
      await newConversation();
      item = selectedConversation.value;
    }
    if (!item) throw new Error("无法创建 Agent 对话，请稍后重试");
    await nextTick();
    const view = conversationRefs.get(item.key);
    if (!view) throw new Error("Agent 对话尚未就绪，请稍后重试");
    await view.sendMaterialRecommendation();
  });
});
/** ACT: 工作区退出前询问；任一已打开会话仍在跑（含只读跟随）都要先让用户确认。 */
function isRunning() {
  for (const view of conversationRefs.values()) if (view.isRunning()) return true;
  return conversations.value.some(item => item.session?.running === true);
}

defineExpose({ isRunning });

onBeforeUnmount(() => {
  unregisterMaterialRecommendation?.();
  unregisterMaterialRecommendation = undefined;
  unregisterNodeEdit?.();
  unregisterNodeEdit = undefined;
  window.removeEventListener("easyvideogen:canvasRenamed", syncRenamedCanvas);
  window.removeEventListener("easyvideogen:open-agent-session", handleOpenAgentSession);
  window.removeEventListener("easyvideogen:canvasReady", handleCanvasReady);
  requestId++;
  if (taskEvents && taskEvents.readyState !== EventSource.CLOSED) taskEvents.close();
});

</script>

<style scoped lang="scss">
.agent {
  .unavailableTools {
    flex: none;
    margin: 0 12px 6px;
  }

  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
  padding-bottom: 8px;
  overflow: hidden;
  font-size: 13px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
</style>
