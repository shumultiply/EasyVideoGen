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
      @history="loadHistory(!initialized)"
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
      :disabled="loading || !initialized"
      @session="setSessionFile(item, $event)"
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
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { activeAgentSession, registerMaterialRecommendationHandler, registerNodeEditHandler, stopAgent } from "@/lib/agentControl";
import type { AgentConversation, AgentHistory } from "./types";
import type { AgentEvent, AgentSubAgent } from "@easyvideogen/server/agent/types";
import { readAgentEvents } from "./replyStream";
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
type AgentSessionSnapshot = AgentConversation & { pendingNodeNotification?: boolean };
type OpenConversation = { key: number; name: string; displayName?: string; canvasId?: string; canvasName?: string; file?: string; parentFile?: string; runId?: string; retiredRunIds: Set<string>; subAgents: AgentSubAgent[]; session: AgentSessionSnapshot | null; pendingNodeNotification?: boolean; resumeController?: AbortController };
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
// ACT: 素材面板只读取当前活动会话的无人值守状态；切换会话时由这里同步活动文件。
watch([() => conversationKey.value, sessionFile], () => { activeAgentSession.value = sessionFile.value; }, { immediate: true, flush: "sync" });
const workspaceStore = useWorkspaceStore();
// ACT: 新建会话读取当前画布并固定；没有画布时仍可创建普通聊天会话，由首次发送补记。
const currentCanvasPath = inject<(() => string | undefined) | undefined>("currentCanvasPath", undefined);
let projectDirectory = workspaceStore.project?.directory;
const history = ref<AgentHistory[]>([]);
const loading = ref(false);
const historyLoading = ref(false);
const initialized = ref(false);
let requestId = 0;
let nextConversationKey = 0;
let taskEvents: EventSource | undefined;
const conversationRefs = new Map<number, InstanceType<typeof conversation>>();
const pendingEvents = new Map<number, AgentEvent[]>();

function showConversation(session: AgentSessionSnapshot | null, activate = true) {
  const existing = session && conversations.value.find(item => item.file === session.file);
  if (existing) {
    if (activate) conversationKey.value = existing.key;
    return existing;
  }
  const key = ++nextConversationKey;
  const item = { key, name: session?.name || "新对话", displayName: session?.displayName, canvasId: session?.canvasId, canvasName: session?.canvasName, file: session?.file, parentFile: session?.parentFile, runId: session?.runId, retiredRunIds: new Set<string>(), subAgents: session?.subAgents ?? [], session, pendingNodeNotification: session?.pendingNodeNotification };
  conversations.value.push(item);
  if (activate) conversationKey.value = key;
  const opened = conversations.value[conversations.value.length - 1]!;
  if (opened.pendingNodeNotification) void resumeNodeNotification(opened);
  return opened;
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

async function resumeNodeNotification(item: OpenConversation) {
  const session = item.session;
  const directory = projectDirectory;
  const file = item.file;
  if (!session || session.running || session.parentFile || !directory || !file || !session.providerId || !session.modelId || item.resumeController) return;
  item.pendingNodeNotification = false;
  const controller = new AbortController();
  const runId = crypto.randomUUID();
  item.resumeController = controller;
  const deliver = (event: AgentEvent) => {
    if (projectDirectory === directory && conversations.value.includes(item)) deliverEvent(item, event);
  };
  try {
    const response = await fetch("/api/agent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({
        prompt: "系统恢复事件：请处理当前会话中最后一轮之后持久化的节点任务通知，并沿用原目标继续。这不是用户新增指令。",
        directory, sessionFile: file, runId, providerId: session.providerId, modelId: session.modelId, thinkingLevel: session.thinkingLevel,
      }),
      signal: controller.signal,
    });
    for await (const event of readAgentEvents(response, controller.signal)) deliver(event);
    deliver({ type: "done" });
  } catch (error) {
    if (!controller.signal.aborted) deliver({ type: "error", message: error instanceof Error ? error.message : "节点任务恢复失败" });
  } finally {
    if (item.resumeController === controller) item.resumeController = undefined;
    item.retiredRunIds.add(runId);
    if (item.runId === runId) item.runId = undefined;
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
    showConversation(session);
    initialized.value = true;
  } catch (error) {
    if (currentRequest === requestId) ElMessage.error(axios.isAxiosError(error)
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

async function loadHistory(openLatest = false) {
  const directory = workspaceStore.project?.directory;
  if (!directory || loading.value || historyLoading.value) return;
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
      const session = !workspaceStore.pendingAgentMessage && data.data[0] ? await readConversation(directory, data.data[0].file) : null;
      if (currentRequest !== requestId) return;
      showConversation(session);
      initialized.value = true;
    }
  } catch (error) {
    if (currentRequest === requestId) ElMessage.error(error instanceof Error ? error.message : "读取历史对话失败");
  } finally {
    if (currentRequest === requestId) {
      historyLoading.value = false;
      loading.value = false;
    }
  }
}

async function selectConversation(file: string) {
  const directory = workspaceStore.project?.directory;
  if (!directory || loading.value || historyLoading.value || file === sessionFile.value) return;
  const existing = conversations.value.find(item => item.file === file);
  if (existing) {
    conversationKey.value = existing.key;
    return;
  }
  const currentRequest = ++requestId;
  loading.value = true;
  try {
    const session = await readConversation(directory, file);
    if (currentRequest !== requestId) return;
    showConversation(session);
    initialized.value = true;
  } catch (error) {
    if (currentRequest === requestId) ElMessage.error(error instanceof Error ? error.message : "读取对话失败");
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
    if (currentRequest === requestId) ElMessage.error(axios.isAxiosError(error)
      ? error.response?.data?.message || "重命名对话失败"
      : error instanceof Error ? error.message : "重命名对话失败");
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
}

async function removeConversation(file: string) {
  const directory = workspaceStore.project?.directory;
  if (!directory || loading.value || historyLoading.value || history.value.length <= 1 || !history.value.some(item => item.file === file)) return;
  if (!/^[\w-]+\.jsonl$/.test(file)) return ElMessage.error("对话文件名无效");
  const currentRequest = ++requestId;
  loading.value = true;
  try {
    await useWorkspaceFiles(directory).remove(`.agent/sessions/${file}`);
    if (currentRequest !== requestId) return;
    history.value = history.value.filter(item => item.file !== file);
    if (file === sessionFile.value) {
      showConversation(null);
      initialized.value = true;
    }
    conversations.value = conversations.value.filter(item => item.file !== file);
  } catch (error) {
    if (currentRequest === requestId) ElMessage.error(axios.isAxiosError(error)
      ? error.response?.data?.message || "移除历史对话失败"
      : error instanceof Error ? error.message : "移除历史对话失败");
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
}

function stopProject(directory = projectDirectory) {
  if (!directory) return;
  const stops = [...conversationRefs.values()].map(view => view.beginProjectStop());
  void stopAgent(directory, stops.flatMap(stop => stop.runIds)).then(() => {
    for (const stop of stops) stop.finish(true);
  }).catch(error => {
    for (const stop of stops) stop.finish(false);
    ElMessage.error(error instanceof Error ? error.message : "停止生成失败，请重试");
  });
}

watch(() => workspaceStore.project?.directory, directory => {
  if (projectDirectory && projectDirectory !== directory) stopProject(projectDirectory);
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
      const text = data.status === "succeeded" ? `${label}生成完成（${data.modelType}）`
        : data.status === "failed" ? `${label}生成失败：${data.error ?? "未知错误"}`
          : data.status === "canceled" ? `${label}已取消` : undefined;
      const target = owner && conversations.value.find(item => item.file === owner);
      const view = target && conversationRefs.get(target.key);
      if (text && view) view.receiveNotice(text);
      if (data.status === "succeeded" && data.origin === "tool" && data.recovered && data.id && owner) {
        void fetch("/api/agent/nodeResult", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
          body: JSON.stringify({ directory, message: `${label}生成完成（${data.modelType ?? "未知模型"}）`, source: "mediaTask", taskId: data.id, sessionFile: owner }),
          keepalive: true,
        }).catch(() => {});
      }
      if (data.status === "failed" && (data.origin !== "tool" || data.recovered) && data.id && owner) {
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
  for (const item of conversations.value) item.resumeController?.abort();
  history.value = [];
  conversations.value = [];
  conversationRefs.clear();
  pendingEvents.clear();
  initialized.value = false;
  loading.value = false;
  historyLoading.value = false;
  showConversation(null);
  if (visible.value && directory) void loadHistory(true);
}, { immediate: true, flush: "sync" });
watch(visible, active => {
  if (active && !initialized.value) void loadHistory(true);
});
// ACT: 刷新/关页只断开连接，任务留在服务端；只有真正离开工作区才停止项目。
let pageUnloading = false;
function markPageUnloading() { pageUnloading = true; }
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
onMounted(() => {
  void loadUnavailableTools();
  window.addEventListener("beforeunload", markPageUnloading);
  window.addEventListener("pagehide", markPageUnloading);
  window.addEventListener("easyvideogen:canvasRenamed", syncRenamedCanvas);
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
onBeforeUnmount(() => {
  unregisterMaterialRecommendation?.();
  unregisterMaterialRecommendation = undefined;
  unregisterNodeEdit?.();
  unregisterNodeEdit = undefined;
  window.removeEventListener("beforeunload", markPageUnloading);
  window.removeEventListener("pagehide", markPageUnloading);
  window.removeEventListener("easyvideogen:canvasRenamed", syncRenamedCanvas);
  requestId++;
  for (const item of conversations.value) item.resumeController?.abort();
  if (!pageUnloading) stopProject();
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
