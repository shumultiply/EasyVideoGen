<template>
  <main class="workspacePage evg-shell" :class="{ 'ai-collapsed': !agentVisible || activePanel === 'workbench' }" :inert="workspaceStore.projectLoadingVisible">
    <div class="workspaceStage">
    <nav class="view-switch stageViewSwitch" aria-label="切换面板">
      <button
        v-for="item in panelOptions"
        :key="item.value"
        type="button"
        class="navtab"
        :class="{ on: activePanel === item.value }"
        :title="item.label"
        :aria-current="activePanel === item.value ? 'page' : undefined"
        @click="onPanelClick(item.value)">
        <component :is="item.icon" :size="16" aria-hidden="true" />
        <span>{{ item.label }}</span>
      </button>
    </nav>
    <canvasPanel
      :key="workspaceStore.project?.directory"
      ref="canvasPanelRef"
      class="canvasPanel"
      :class="{ backgroundPanel: activePanel !== 'canvas' }"
      :inert="activePanel !== 'canvas'"
      :aria-hidden="activePanel !== 'canvas'"
      :active="activePanel === 'canvas'"
      :settingsVisible="settingsVisible"
      :flushTimeline="() => timelineStore.flushSave()" />
    <keep-alive :key="workspaceStore.project?.directory" :max="1">
      <workbenchPanel
        v-if="activePanel === 'workbench'"
        :key="workspaceStore.project?.directory"
        :ref="setWorkbenchPanel"
        :directory="workspaceStore.project?.directory ?? ''"
        @close="activePanel = 'canvas'" />
    </keep-alive>
    <keep-alive :key="workspaceStore.project?.directory" :max="1">
      <documentPanel
        v-if="activePanel === 'document'"
        :key="workspaceStore.project?.directory"
        :ref="setDocumentPanel"
        :readNode="readDocumentNode"
        :readNodes="readDocumentNodes"
        :focusNode="focusDocumentNode"
        :mountNode="mountDocumentNode"
        :resolveNodeFile="resolveDocumentNodeFile"
        :observeNode="observeDocumentNode"
        :flushNodes="flushDocumentNodes"
        :fileAction="performFileAction"
        :saveNode="saveDocumentNode" />
    </keep-alive>
    <keep-alive :key="workspaceStore.project?.directory" :max="1">
      <timelinePanel v-if="activePanel === 'timeline'" />
    </keep-alive>
    <workspaceMenu
      class="workspaceMenu"
      :nodeSearchVisible="activePanel === 'canvas'"
      :nodeSearchDisabled="!canvasPanelRef?.canvasReady || settingsVisible"
      @openSettings="settingsVisible = true"
      @exitProject="exitVisible = true"
      @openTaskCenter="taskCenterVisible = true"
      @openNodeSearch="canvasPanelRef?.openNodeSearch()" />
    <button
      v-if="!agentVisible && activePanel !== 'workbench'"
      type="button"
      class="agentReopen"
      aria-label="打开对话"
      title="打开对话"
      @click="agentVisible = true">
      <img :src="logoUrl" alt="" draggable="false" />
    </button>
    </div>
    <!-- ACT: 工作台有独立助手弹窗，这里只隐藏画布主 Agent，不卸载——卸载会触发 stopProject 停掉正在跑的轮次。 -->
    <floatingAgent v-model="agentVisible" :suspended="activePanel === 'workbench'" :inert="workspaceStore.projectLoadingVisible" />
    <settings v-model="settingsVisible" @exitHome="settingsVisible = false; exitVisible = true" />
    <mediaTaskCenter v-model="taskCenterVisible" :recover="recoverMediaTask" />
  </main>
  <el-dialog v-model="exitVisible" title="退出项目" width="360px" alignCenter appendToBody :closeOnClickModal="!leavingProject" :closeOnPressEscape="!leavingProject" :showClose="!leavingProject">
    <span>是否退出当前项目并返回首页？</span>
    <template #footer>
      <el-button :disabled="leavingProject" @click="exitVisible = false">取消</el-button>
      <el-button type="primary" :loading="leavingProject" @click="exitProject">退出项目</el-button>
    </template>
  </el-dialog>
  <el-dialog v-model="leaveDialogVisible" title="项目未保存" width="460px" :closeOnClickModal="false" :closeOnPressEscape="false" @close="chooseLeave('stay')">
    <p>无法保存项目：{{ leaveError }}。文件或目录可能已被移动或删除。请选择退出方式。备份只包含已保存到磁盘的内容，未保存的修改会丢失。</p>
    <p v-if="!backupAvailable">项目目录已不可用，无法备份。</p>
    <template #footer>
      <el-button @click="chooseLeave('stay')">留在项目</el-button>
      <el-button @click="chooseLeave('retry')">等待并退出</el-button>
      <el-button type="primary" plain :disabled="!backupAvailable" @click="chooseLeave('backup')">备份已保存内容后退出</el-button>
      <el-button type="danger" @click="chooseLeave('discard')">仍然退出</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { translate } from "@easyvideogen/i18n/vue";
import { computed, defineAsyncComponent, nextTick, onMounted, onScopeDispose, provide, ref, shallowRef, watch, type ComponentPublicInstance } from "vue";
import { isNavigationFailure, onBeforeRouteLeave, useRouter } from "vue-router";
import axios from "axios";
import { IconVector, IconFileText, IconTimeline, IconLayoutDashboard } from "@tabler/icons-vue";
import { ElMessage } from "element-plus";
import settings from "@/components/settings/index.vue";
import "@/assets/easyvideogen-ui.css";
import { useWorkspaceStore } from "@/stores/workspace";
import { useTimelineStore } from "@/stores/timeline";
import { registerWorkspaceControl, waitForControlValue } from "@/lib/mcpControl";
import { requestNodeEdit } from "@/lib/agentControl";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import saveFile from "@/lib/saveFile";
import { useTimelineTools } from "./panels/timeline/useTimelineTools";
import canvasPanel from "./panels/canvas/canvasHost.vue";
import logoUrl from "@easyvideogen/assets/logo.png";
import type { DocumentNodeOptions } from "./panels/canvas/canvasFiles";
import workspaceMenu from "./components/workspaceMenu.vue";
import floatingAgent from "./components/floatingAgent.vue";
import mediaTaskCenter from "@/components/mediaTaskCenter/index.vue";
import type { MediaTaskRecoveryTarget } from "@/lib/mediaTaskRecovery";
const documentPanel = defineAsyncComponent(() => import("./panels/document/index.vue"));
const timelinePanel = defineAsyncComponent(() => import("./panels/timeline/index.vue"));
const workbenchPanel = defineAsyncComponent(() => import("./panels/workbench/index.vue"));

const router = useRouter();
const workspaceStore = useWorkspaceStore();
const timelineStore = useTimelineStore();
const activePanel = ref<"canvas" | "workbench" | "document" | "timeline">("canvas");
const exitVisible = ref(false);
const leavingProject = ref(false);
const sideButtonEvents = ["mousedown", "mouseup", "auxclick"] as const;
// 鼠标侧键会直接触发原生历史导航，需在 DOM 事件阶段拦截，避免生成中的工作区被误关闭。
function preventSideButtonNavigation(event: MouseEvent) {
  if (event.button === 3 || event.button === 4) event.preventDefault();
}
onMounted(() => {
  // ACT: 关窗/页面隐藏时不能再等路由守卫，直接触发防抖中的画布与文档保存。
  window.addEventListener("beforeunload", flushBeforeUnload);
  window.addEventListener("pagehide", flushBeforeUnload);
  document.addEventListener("visibilitychange", flushOnHidden);
  for (const eventName of sideButtonEvents) window.addEventListener(eventName, preventSideButtonNavigation, true);
});
onScopeDispose(() => {
  for (const eventName of sideButtonEvents) window.removeEventListener(eventName, preventSideButtonNavigation, true);
});
async function exitProject() {
  if (leavingProject.value) return;
  leavingProject.value = true;
  try {
    const failure = await router.push("/home");
    exitVisible.value = false;
    if (isNavigationFailure(failure)) return;
    workspaceStore.closeProject();
  } catch (error) {
    console.error("返回首页失败：", error);
    exitVisible.value = false;
    ElMessage.error("返回首页失败，请重试。");
  } finally {
    leavingProject.value = false;
  }
}

type LeaveChoice = "retry" | "backup" | "discard" | "stay";
const leaveDialogVisible = ref(false);
const leaveError = ref("");
const backupAvailable = ref(false);
let resolveLeaveChoice: ((choice: LeaveChoice) => void) | undefined;

function workspaceErrorMessage(error: unknown, fallback: string) {
  if (axios.isAxiosError<{ message?: string }>(error)) return error.response?.data?.message || error.message;
  return error instanceof Error ? error.message : fallback;
}

function chooseLeave(choice: LeaveChoice) {
  const resolve = resolveLeaveChoice;
  resolveLeaveChoice = undefined;
  leaveDialogVisible.value = false;
  resolve?.(choice);
}

async function requestLeaveChoice(error: unknown) {
  leaveError.value = workspaceErrorMessage(error, translate("项目保存失败"));
  backupAvailable.value = false;
  const directory = workspaceStore.project?.directory;
  if (directory) {
    try {
      await useWorkspaceFiles(directory).list();
      backupAvailable.value = true;
    } catch { /* 不可用目录无法导出工作区 */ }
  }
  leaveDialogVisible.value = true;
  return new Promise<LeaveChoice>(resolve => { resolveLeaveChoice = resolve; });
}

function cancelWorkspaceSaves() {
  documentPanelRef.value?.cancelSave();
  canvasPanelRef.value?.cancelSave();
}

const panelOptions = [
  { label: "画布", value: "canvas", icon: IconVector },
  { label: "工作台", value: "workbench", icon: IconLayoutDashboard },
  { label: "文档", value: "document", icon: IconFileText },
  { label: "时间轴", value: "timeline", icon: IconTimeline },
];
const agentVisible = ref(true);
const settingsVisible = ref(false);
const taskCenterVisible = ref(false);
const canvasPanelRef = ref<InstanceType<typeof canvasPanel>>();
watch(() => canvasPanelRef.value?.canvasListReady, ready => {
  workspaceStore.projectLoading = !ready;
}, { immediate: true });
onScopeDispose(() => { workspaceStore.projectLoading = false; });
const documentPanelCache = shallowRef<{ directory: string; instance: InstanceType<typeof documentPanel> }>();
const documentPanelRef = computed(() => documentPanelCache.value?.directory === workspaceStore.project?.directory ? documentPanelCache.value?.instance : undefined);
watch(() => workspaceStore.project?.directory, () => {
  documentPanelCache.value?.instance.cancelSave();
  documentPanelCache.value = undefined;
}, { flush: "sync" });
// ACT: 工作台没有未保存内容，只保留实例用于切换面板时断开事件流。
const workbenchPanelCache = shallowRef<{ directory: string; instance: InstanceType<typeof workbenchPanel> }>();
const workbenchPanelRef = computed(() => workbenchPanelCache.value?.directory === workspaceStore.project?.directory ? workbenchPanelCache.value?.instance : undefined);
watch(() => workspaceStore.project?.directory, () => { workbenchPanelCache.value = undefined; }, { flush: "sync" });
function setWorkbenchPanel(value: Element | ComponentPublicInstance | null) {
  const directory = workspaceStore.project?.directory;
  if (value && directory) workbenchPanelCache.value = { directory, instance: value as InstanceType<typeof workbenchPanel> };
}
function setDocumentPanel(value: Element | ComponentPublicInstance | null) {
  const directory = workspaceStore.project?.directory;
  // KeepAlive 失活会清空模板 ref，保留同一工作区实例以协调后台文档保存和文件操作。
  if (value && directory) documentPanelCache.value = { directory, instance: value as InstanceType<typeof documentPanel> };
}
provide("canvas", () => canvasPanelRef.value?.getCanvasContext());
// ACT: 主 Agent 会话按固定 canvasId 解析画布；未挂载时后台 ensureCanvas，不切换前台画布。
provide("resolveCanvasContext", (canvasId: string) => canvasPanelRef.value?.resolveCanvasContext(canvasId));
// ACT: 节点内“让 Agent 修改”只打开该节点所在画布绑定的会话；不发送到其它画布会话。
provide("askAgentAboutNode", async (nodeId: string) => {
  const canvasId = canvasPanelRef.value?.canvasId;
  if (!canvasId) throw new Error("当前没有可用的画布");
  await requestNodeEdit({ canvasId, nodeId });
});
// ACT: 成片节点的“修改来源/时间轴”只打开现有时间轴面板，不伪造 Prompt 重生成入口。
provide("openFilmTimeline", () => switchPanel("timeline"));
provide("ensureCanvas", (canvasId: string, signal?: AbortSignal) => canvasPanelRef.value?.ensureCanvas(canvasId, signal));
provide("timeline", useTimelineTools(() => canvasPanelRef.value?.canvasId ?? ""));
provide("currentCanvasPath", () => canvasPanelRef.value?.canvasId ?? "");
provide("activateCanvasPanel", () => switchPanel("canvas"));
provide("performWorkspaceFileAction", async (directory: string, action: "copy" | "rename" | "move" | "delete", path: string, target?: string, entryType: "canvas" | "directory" = "canvas") => {
  // ACT: 文件操作前先落盘时间轴，避免画布改名/删除后防抖保存把旧归属写回。
  await timelineStore.flushSave();
  if (documentPanelRef.value) return documentPanelRef.value.performFileAction(directory, action, path, target, entryType);
  return performFileAction(directory, action, path, target);
});

const controlLifetime = new AbortController();
onScopeDispose(() => {
  window.removeEventListener("beforeunload", flushBeforeUnload);
  window.removeEventListener("pagehide", flushBeforeUnload);
  document.removeEventListener("visibilitychange", flushOnHidden);
  controlLifetime.abort(new Error("工作区已关闭"));
  // 离开守卫已完成保存，先释放文档观察者，避免画布卸载被当成节点删除。
  documentPanelRef.value?.cancelSave();
});
registerWorkspaceControl({
  getState: () => ({
    directory: workspaceStore.project?.directory ?? null,
    canvasId: canvasPanelRef.value?.canvasId || null,
    panel: activePanel.value,
    tools: canvasPanelRef.value?.canvasReady ? canvasPanelRef.value.getCanvasContext()?.tools ?? [] : [],
    document: documentPanelRef.value?.getDocument(false),
  }),
  flushSave,
  async call(request, signal) {
    const directory = workspaceStore.project?.directory;
    if (!directory) throw new Error("请先打开工作区");
    const callSignal = AbortSignal.any([signal, controlLifetime.signal]);
    const checkDirectory = () => {
      callSignal.throwIfAborted();
      if (directory !== workspaceStore.project?.directory) throw new Error("工作区已切换，本次调用已停止");
    };
    checkDirectory();
    if (request.name === "switchPanel") {
      if (request.args.panel !== "canvas" && request.args.panel !== "document" && request.args.panel !== "timeline") throw new Error("未知面板");
      if (!(await switchPanel(request.args.panel))) throw new Error("面板切换失败，请检查文档是否保存成功");
      if (request.args.panel === "document") await waitForControlValue(() => documentPanelRef.value?.ready ? documentPanelRef.value : undefined, callSignal);
      checkDirectory();
      return { panel: activePanel.value };
    }
    if (["getDocument", "openDocument", "writeDocument"].includes(request.name)) {
      if (!(await switchPanel("document"))) throw new Error("文档面板无法打开");
      const panel = await waitForControlValue(() => documentPanelRef.value?.ready ? documentPanelRef.value : undefined, callSignal);
      checkDirectory();
      if (request.name === "openDocument") await panel.openDocument(request.args, callSignal);
      if (request.name === "writeDocument") await panel.writeDocument(request.args, callSignal);
      checkDirectory();
      return panel.getDocument();
    }
    if (!(await switchPanel("canvas"))) throw new Error("画布面板无法打开");
    const context = await waitForControlValue(
      () => (canvasPanelRef.value?.canvasReady || (!canvasPanelRef.value?.canvasId && canvasPanelRef.value?.canvasListReady) ? canvasPanelRef.value.getCanvasContext() : undefined),
      callSignal
    );
    checkDirectory();
    return context.call({ name: request.name, args: request.args }, callSignal);
  },
});

async function flushSave() {
  await documentPanelRef.value?.flushSave();
  await canvasPanelRef.value?.flushSave();
  await timelineStore.flushSave();
}

type RecoveryCanvasContext = {
  call(request: { name: string; args: unknown }, signal?: AbortSignal): Promise<unknown>;
};
type RecoveryMediaEntry = { url: string; version?: number };
/** 恢复使用的单条引用：key 是目标节点真实入边，url/version 只来自本次实际匹配到的版本。 */
type RecoveryReference = { key: string; nodeId: string; handle: string; url?: string; version?: number };

function recoveryPath(value: string) {
  return value.replaceAll("\\", "/").replace(/^\.?\//, "");
}

function recoveryReferenceKey(nodeId: string, handle: string) {
  return encodeURIComponent(JSON.stringify([nodeId, handle]));
}

function parseRecoveryReferenceKey(key: string): { nodeId: string; handle: string } | undefined {
  try {
    const parsed = JSON.parse(decodeURIComponent(key)) as unknown;
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return undefined;
    return { nodeId: parsed[0], handle: parsed[1] };
  } catch {
    return undefined;
  }
}

/**
 * ACT: 任务快照里的 referenceOrder 是媒体引用对象数组，节点 applyResult 需要画布入边 key 字符串。
 * 每个引用保留自己的完整匹配结果（key/nodeId/handle/url/version），后续 provenance 只能使用这一条，
 * 不再“先按 path 找 key、再取该 key 的第一个版本”。任务快照之外的当前入边一律不混入。
 */
async function recoveryReferenceOrder(context: RecoveryCanvasContext, nodeId: string, request: Record<string, unknown>) {
  const raw = request.referenceOrder;
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const edges: { source?: unknown; sourceHandle?: unknown; targetHandle?: unknown; kind?: unknown }[] = [];
  let cursor: string | undefined;
  do {
    const page = await context.call({
      name: "getCanvasEdges",
      args: { nodeIds: [nodeId], direction: "incoming", cursor, limit: 200 },
    }) as { edges?: { source?: unknown; sourceHandle?: unknown; targetHandle?: unknown; kind?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    edges.push(...(page.edges ?? []));
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);
  // ACT: derived 只表达血缘，不进入生成输入；同一组端口同时存在 flow/derived 时只保留 flow。
  const incoming = edges.filter(edge => edge.kind !== "derived" && edge.targetHandle === "in" && typeof edge.source === "string" && edge.source);
  if (!incoming.length) throw new Error("任务快照包含 referenceOrder，但目标节点没有任何画布入边，无法恢复引用顺序");
  const keys = [...new Set(incoming.map(edge => recoveryReferenceKey(edge.source as string, typeof edge.sourceHandle === "string" ? edge.sourceHandle : "")))];
  const projections = new Map<string, { data?: { versions?: { state?: unknown; version?: unknown; media?: { url?: unknown } }[] }; outputs?: Record<string, { dataType?: unknown; value?: unknown }> }>();
  const sourceIds = [...new Set(incoming.map(edge => edge.source as string))];
  for (let offset = 0; offset < sourceIds.length; offset += 20) {
    const page = await context.call({
      name: "getCanvasNodes",
      args: { nodeIds: sourceIds.slice(offset, offset + 20), fields: ["outputs", "data"], dataKeys: ["versions"] },
    }) as { nodes?: { id?: unknown; data?: { versions?: { state?: unknown; version?: unknown; media?: { url?: unknown } }[] }; outputs?: Record<string, { dataType?: unknown; value?: unknown }> }[] };
    for (const node of page.nodes ?? []) if (typeof node.id === "string") projections.set(node.id, node);
  }
  const mediaByKey = new Map<string, RecoveryMediaEntry[]>();
  const textKeys: string[] = [];
  for (const edge of incoming) {
    const key = recoveryReferenceKey(edge.source as string, typeof edge.sourceHandle === "string" ? edge.sourceHandle : "");
    if (mediaByKey.has(key) || textKeys.includes(key)) continue;
    const node = projections.get(edge.source as string);
    const entries: RecoveryMediaEntry[] = [];
    for (const version of node?.data?.versions ?? []) {
      if (typeof version.media?.url !== "string" || !version.media.url) continue;
      entries.push({ url: version.media.url, ...(typeof version.version === "number" ? { version: version.version } : {}) });
    }
    for (const output of Object.values(node?.outputs ?? {})) {
      const value = output?.value as { url?: unknown } | undefined;
      if (typeof value?.url === "string" && value.url && !entries.some(entry => entry.url === value.url)) entries.push({ url: value.url });
    }
    if (entries.length) mediaByKey.set(key, entries);
    else textKeys.push(key);
  }
  const images = Array.isArray(request.images) ? request.images as { path?: unknown }[] : [];
  const videos = Array.isArray(request.videos) ? request.videos as { path?: unknown }[] : [];
  const audios = Array.isArray(request.audios) ? request.audios as { path?: unknown }[] : [];
  const firstFrame = request.firstFrame as { path?: unknown } | undefined;
  const lastFrame = request.lastFrame as { path?: unknown } | undefined;
  const pathFor = (reference: Record<string, unknown>) => {
    const pathAt = (items: { path?: unknown }[], index: unknown) => {
      if (typeof index !== "number") return undefined;
      const path = items[index]?.path;
      return typeof path === "string" ? path : undefined;
    };
    if (reference.type === "image") return pathAt(images, reference.index);
    if (reference.type === "video") return pathAt(videos, reference.index);
    if (reference.type === "audio") return pathAt(audios, reference.index);
    if (reference.type === "firstFrame") return typeof firstFrame?.path === "string" ? firstFrame.path : undefined;
    if (reference.type === "lastFrame") return typeof lastFrame?.path === "string" ? lastFrame.path : undefined;
    return undefined;
  };
  const references: RecoveryReference[] = [];
  const used = new Set<string>();
  const addKey = (key: string, path?: string) => {
    const parsed = parseRecoveryReferenceKey(key);
    if (!parsed) throw new Error(`任务快照的引用 key ${key} 无法解析，不能伪造引用顺序`);
    const entries = mediaByKey.get(key) ?? [];
    if (path === undefined) {
      if (entries.length > 1) throw new Error(`引用 key ${key} 对应 ${entries.length} 个版本，但任务快照没有给出素材路径，无法确定 provenance 版本`);
      references.push({ key, ...parsed, ...(entries[0] ? { url: entries[0].url, ...(entries[0].version !== undefined ? { version: entries[0].version } : {}) } : {}) });
      return;
    }
    const matched = entries.filter(entry => recoveryPath(entry.url) === recoveryPath(path));
    if (!matched.length) throw new Error(`任务引用的素材 ${path} 不在该入边的真实版本/输出中，无法恢复 referenceOrder`);
    const versions = new Set(matched.map(entry => entry.version ?? "output"));
    if (versions.size > 1) throw new Error(`任务引用的素材 ${path} 在该入边历史中有多个版本（${[...versions].join("、")}），无法确定 provenance 版本`);
    references.push({ key, ...parsed, url: matched[0]!.url, ...(matched[0]!.version !== undefined ? { version: matched[0]!.version } : {}) });
  };
  for (const item of raw) {
    if (typeof item === "string") {
      if (!keys.includes(item)) throw new Error(`任务快照的引用 key ${item} 不在目标节点当前入边中，无法恢复引用顺序`);
      if (used.has(item)) throw new Error(`任务快照的引用 key ${item} 重复出现，无法恢复唯一引用顺序`);
      if (!mediaByKey.has(item) && !textKeys.includes(item)) throw new Error(`任务快照的引用 key ${item} 无法对应任何真实入边，无法恢复引用顺序`);
      used.add(item);
      addKey(item);
      continue;
    }
    if (!item || typeof item !== "object") throw new Error("任务快照的 referenceOrder 含无效条目，无法恢复引用顺序");
    const reference = item as Record<string, unknown>;
    if (reference.type === "text") {
      const candidates = textKeys.filter(value => !used.has(value));
      if (candidates.length !== 1) throw new Error(`任务快照的文本引用有 ${candidates.length} 个候选入边，无法唯一映射；不会取第一个`);
      used.add(candidates[0]!);
      addKey(candidates[0]!);
      continue;
    }
    const path = pathFor(reference);
    if (!path) throw new Error(`任务快照的 ${String(reference.type)} 引用缺少可恢复的素材路径，不能伪造引用顺序`);
    const candidates = keys.filter(value => !used.has(value)
      && (mediaByKey.get(value) ?? []).some(entry => recoveryPath(entry.url) === recoveryPath(path)));
    if (!candidates.length) throw new Error(`任务引用的素材 ${path} 找不到目标节点对应的画布入边，无法恢复 referenceOrder；请先接好素材再恢复`);
    if (candidates.length > 1) throw new Error(`任务引用的素材 ${path} 同时匹配 ${candidates.length} 个画布入边，无法唯一映射；不会取第一个`);
    used.add(candidates[0]!);
    addKey(candidates[0]!, path);
  }
  // ACT: 快照只记录当时真实提交的引用；生成后新增/无法解释的入边不能补进旧版本来源。
  // 文本入边同样无法证明属于本次快照，宁可明确失败，也不静默改写 {{ref N}} 顺序。
  const unexpectedMedia = keys.filter(key => !used.has(key) && mediaByKey.has(key));
  const unexpectedText = keys.filter(key => !used.has(key) && !mediaByKey.has(key));
  if (unexpectedMedia.length || unexpectedText.length) {
    const detail = [
      ...unexpectedMedia.map(key => `媒体 ${key}`),
      ...unexpectedText.map(key => `文本 ${key}`),
    ].join("、");
    throw new Error(`生成后画布输入已变化：当前画布多出任务快照之外的入边（${detail}），不能把新增输入写进旧版本恢复；请先移除多余连线或重新生成`);
  }
  return { references, keys: references.map(reference => reference.key) };
}

/** 从恢复后的引用构造 lineage/provenance；provenance 只用本次实际匹配到的版本，不再取版本列表 [0]。 */
function recoveryLineage(taskId: string, mediaType: "image" | "video" | "audio", shotId: string | undefined, version: number, references: readonly RecoveryReference[]) {
  const mediaReferences = references.filter(reference => reference.url);
  const lineage = {
    schema: 1 as const,
    lineageId: crypto.randomUUID(),
    ...(shotId ? { shotId } : {}),
    role: mediaType === "video" ? "segmentVideo" : mediaType === "image" ? "image" : "audio",
    version,
    // ACT: derivedFrom 记录全部已验证引用（含文本节点），文本保留真实 nodeId/handle，不伪造媒体版本。
    derivedFrom: references.map(reference => ({ nodeId: reference.nodeId, handle: reference.handle, ...(reference.version !== undefined ? { version: reference.version } : {}) })),
    producedBy: { kind: "tool" as const, tool: "mediaTaskRecovery", at: new Date().toISOString() },
  };
  // ACT: 有 shotId 但没有媒体引用时仍写 provenance.inputs=[]，明确表示“无引用”而不是“没有镜头”。
  const provenance = shotId || mediaReferences.length ? {
    ...(shotId ? { shotId } : {}),
    inputs: mediaReferences.map(reference => ({
      nodeId: reference.nodeId, handle: reference.handle, kind: "media" as const, url: reference.url!,
      ...(reference.version !== undefined ? { version: reference.version } : {}),
    })),
  } : undefined;
  return { lineage, ...(provenance ? { provenance } : {}) };
}

async function recoverMediaTask(target: MediaTaskRecoveryTarget): Promise<{ applied: boolean; message?: string }> {
  const directory = workspaceStore.project?.directory;
  if (!directory) throw new Error("请先选择工作目录");
  const host = canvasPanelRef.value;
  if (!host) throw new Error("画布尚未就绪，无法应用产物");
  const nodes = await host.readDocumentNodes(directory, {});
  const matches = nodes.filter(node => node.nodeId === target.nodeId);
  if (!matches.length) throw new Error(`找不到节点 ${target.nodeId}；请确认该画布仍保存着该生成节点`);
  if (matches.length > 1) throw new Error(`节点 ${target.nodeId} 在多个画布中出现（${matches.map(node => node.canvasPath).join("、")}），无法确定唯一落点`);
  const node = matches[0]!;
  const expectedType = `remote-${target.mediaType}GenerationNode`;
  if (node.nodeType !== expectedType) throw new Error(`节点 ${target.nodeId} 的类型是 ${node.nodeType || "未知"}，不是 ${target.mediaType} 生成节点，未写入产物`);
  const panel = await host.ensureCanvas(node.canvasPath);
  const context = panel.getCanvasContext();
  if (!context) throw new Error("目标画布尚未就绪，请稍后重试");
  const media = target.result[0];
  if (!media) throw new Error("任务记录没有真实产物，无法应用回节点");
  if (target.result.length > 1) throw new Error("该任务包含多个产物，无法唯一应用回单一节点；请手动选择对应文件");
  const live = panel.getRetainedNodes().find(item => item.id === target.nodeId) as
    | { data?: { versions?: { state?: unknown; version?: unknown; media?: { url?: unknown }; params?: { recoveryTaskId?: unknown; taskId?: unknown } }[] } }
    | undefined;
  const nextVersion = Math.max(0, ...(live?.data?.versions ?? []).map(version => typeof version.version === "number" ? version.version : 0)) + 1;
  // ACT: 幂等检查覆盖全部版本，不只 active；同一 taskId 或同一产物 path 都不重复追加。
  const duplicate = live?.data?.versions?.find(version =>
    (typeof version.media?.url === "string" && recoveryPath(version.media.url) === recoveryPath(media.path))
    || version.params?.recoveryTaskId === target.taskId
    || version.params?.taskId === target.taskId);
  if (duplicate) {
    return {
      applied: false,
      message: duplicate.state === "active"
        ? "当前节点已是同一产物，没有重复添加版本"
        : "该产物已在节点历史版本中，没有重复添加版本；如需使用请先在节点内切换版本",
    };
  }
  const request = target.request ?? {};
  const prompt = typeof request.prompt === "string" ? request.prompt : "";
  const model = typeof request.providerId === "string" && typeof request.modelId === "string" ? `${request.providerId}/${request.modelId}` : undefined;
  const shotId = typeof request.shotId === "string" && request.shotId.trim() ? request.shotId.trim() : undefined;
  // ACT: referenceOrder 必须从任务媒体引用对象转换为节点入边 key；转换失败明确报缺证据，不伪造。
  const order = await recoveryReferenceOrder(context as unknown as RecoveryCanvasContext, target.nodeId, request);
  // ACT: 没有 referenceOrder 但有可信 shotId 时仍恢复镜头 lineage；provenance.inputs=[] 明确表示“无引用”。
  const recovery = order || shotId
    ? recoveryLineage(target.taskId, target.mediaType, shotId, nextVersion, order?.references ?? [])
    : undefined;
  const delivered = typeof media.durationSeconds === "number" && Number.isFinite(media.durationSeconds) && media.durationSeconds > 0
    ? media.durationSeconds : undefined;
  const requested = typeof media.requestedDurationSeconds === "number" && Number.isFinite(media.requestedDurationSeconds) && media.requestedDurationSeconds > 0
    ? media.requestedDurationSeconds
    : typeof request.duration === "number" && Number.isFinite(request.duration) && request.duration > 0 ? request.duration : undefined;
  // ACT: 真实交付时长写 sourceDurationSeconds/durationSeconds；请求时长只写 requestedDurationSeconds，不冒充探测结果。
  const params = {
    ...request,
    recoveryTaskId: target.taskId,
    ...(requested !== undefined ? { requestedDurationSeconds: requested } : {}),
    ...(delivered !== undefined ? { sourceDurationSeconds: delivered, durationSeconds: delivered } : {}),
    ...(typeof media.width === "number" && Number.isFinite(media.width) ? { width: media.width } : {}),
    ...(typeof media.height === "number" && Number.isFinite(media.height) ? { height: media.height } : {}),
  };
  await context.call({
    name: "nodeTools",
    args: {
      nodeId: target.nodeId,
      name: "node:applyResult",
      args: {
        url: media.path,
        mimeType: media.mimeType,
        prompt,
        ...(model ? { model } : {}),
        params,
        ...(order?.keys.length ? { referenceOrder: order.keys } : {}),
        ...(recovery?.lineage ? { lineage: recovery.lineage } : {}),
        ...(recovery?.provenance ? { provenance: recovery.provenance } : {}),
      },
    },
  }, AbortSignal.timeout(30000));
  // ACT: 应用成功后走现有画布 flush，保证刷新后仍在；失败原样抛给任务中心。
  await panel.flushSave();
  return { applied: true };
}

function flushBeforeUnload() {
  void flushSave().catch(() => {});
}

// ACT: pagehide/beforeunload 已在上方注册；这里只补 visibilitychange，
// 覆盖“切标签页/最小化”这类不触发 pagehide 的场景。仍是普通异步写，不改变保存语义。
// 已知上限：直接关窗/强杀时在途 PUT 仍可能被浏览器中断，最后约 500ms 的编辑可能丢失；根治需把 flush 换成 keepalive 请求，已登记为独立需求。
function flushOnHidden() {
  if (document.visibilityState === "hidden") flushBeforeUnload();
}

onBeforeRouteLeave(async () => {
  if (canvasPanelRef.value?.saveBusy) {
    ElMessage.warning("画布操作尚未完成，请稍后退出");
    return false;
  }
  try {
    await flushSave();
    return true;
  } catch (error) {
    const choice = await requestLeaveChoice(error);
    if (choice === "stay") return false;
    if (choice === "discard") {
      cancelWorkspaceSaves();
      return true;
    }
    if (choice === "retry") {
      try {
        await flushSave();
        return true;
      } catch (retryError) {
        ElMessage.error(`重试保存失败：${workspaceErrorMessage(retryError, translate("项目保存失败"))}`);
        return false;
      }
    }
    const project = workspaceStore.project;
    if (!project) return false;
    try {
      const archive = await useWorkspaceFiles(project.directory).exportZip();
      if (!await saveFile(archive, "project.backup.easyvideogen.zip")) return false;
      cancelWorkspaceSaves();
      return true;
    } catch (backupError) {
      ElMessage.error(`另存副本失败：${workspaceErrorMessage(backupError, translate("项目导出失败"))}`);
      return false;
    }
  }
});

async function onPanelClick(value: "canvas" | "workbench" | "document" | "timeline") {
  if (value === activePanel.value) return;
  await switchPanel(value);
}

async function switchPanel(value: string | number | boolean) {
  if (value !== "canvas" && value !== "workbench" && value !== "document" && value !== "timeline") return false;
  const panelName = { canvas: "画布", workbench: "工作台", document: "文档", timeline: "时间轴" }[activePanel.value];
  try {
    if (activePanel.value === "canvas") await canvasPanelRef.value?.flushSave();
    if (activePanel.value === "workbench") await workbenchPanelRef.value?.flushSave();
    if (activePanel.value === "document") await documentPanelRef.value?.flushSave();
    if (activePanel.value === "timeline") await timelineStore.flushSave();
    activePanel.value = value;
    await nextTick();
    return true;
  } catch (error) {
    ElMessage.error(workspaceErrorMessage(error, `保存失败：${panelName}`));
    return false;
  }
}

function readDocumentNode(directory: string, canvasPath: string, nodeId: string) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.readDocumentNode(directory, canvasPath, nodeId);
}

function readDocumentNodes(directory: string, options?: DocumentNodeOptions) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.readDocumentNodes(directory, options);
}

async function focusDocumentNode(directory: string, canvasPath: string, nodeId: string) {
  if (!directory || workspaceStore.project?.directory !== directory) throw new Error("工作目录已切换，请重新选择节点");
  if (!await switchPanel("canvas")) throw new Error("画布面板无法打开");
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  await canvasPanelRef.value.focusDocumentNode(directory, canvasPath, nodeId);
}

function mountDocumentNode(directory: string, canvasPath: string, nodeId: string, target: HTMLElement) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.mountDocumentNode(directory, canvasPath, nodeId, target);
}

function resolveDocumentNodeFile(directory: string, path: string) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.resolveDocumentNodeFile(directory, path);
}

function observeDocumentNode(directory: string, canvasPath: string, nodeId: string, onState: (state: { dirty: boolean; error: string; deleted: boolean }) => void) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.observeDocumentNode(directory, canvasPath, nodeId, onState);
}

async function flushDocumentNodes() {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  await canvasPanelRef.value.flushSave();
}

function performFileAction(directory: string, action: "copy" | "rename" | "move" | "delete", path: string, target?: string, nodeId?: string) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.performFileAction(directory, action, path, target, nodeId);
}

function saveDocumentNode(directory: string, canvasPath: string, nodeId: string, handleId: string, text: string, expectedText?: string) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.saveDocumentNode(directory, canvasPath, nodeId, handleId, text, expectedText);
}
</script>

<style scoped lang="scss">
.workspacePage {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 344px;
  grid-template-rows: minmax(0, 1fr);
  width: 100%;
  height: 100dvh;
  overflow: hidden;
  background-color: var(--evg-bg, var(--el-bg-color));
  transition: grid-template-columns 0.4s cubic-bezier(0.2, 0.8, 0.2, 1);

  &.ai-collapsed {
    grid-template-columns: minmax(0, 1fr) 0px;
  }

  :deep(.workspaceTopbar.topbar) {
    position: relative;
    left: auto;
    right: auto;
    top: auto;
    grid-column: 1 / -1;
    width: 100%;
  }

  .workspaceStage {
    position: relative;
    grid-column: 1;
    grid-row: 1;
    width: auto;
    height: auto;
    min-width: 0;
    min-height: 0;
    padding-top: 0;
    overflow: hidden;
  }

  :deep(.dockedAi) {
    grid-column: 2;
    grid-row: 1;
    align-self: stretch;
    min-width: 0;
    min-height: 0;
    height: auto;
  }

  :deep(.canvasMenu),
  :deep(.balanceCard),
  :deep(.canvasControlsCard) {
    background: color-mix(in srgb, var(--el-bg-color-overlay) 70%, transparent);
    backdrop-filter: blur(6px);
    border-color: var(--el-border-color-light);
    box-shadow: var(--el-box-shadow-light);
  }

  .canvasPanel {
    position: absolute;
    inset: 0;
    container: canvasWorkspace / inline-size;

    &.backgroundPanel {
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
    }
  }

  .workspaceMenu {
    position: absolute;
    top: 18px;
    left: 20px;
    z-index: 12;
  }

  .settingsBadge {
    :deep(.el-badge__content.is-dot) {
      right: 7px;
      top: 7px;
    }
  }
}
</style>
