<template>
  <main ref="workspacePageRef" class="workspacePage evg-shell" :style="{ '--agent-width': `${agentWidth}px` }" :class="{ 'ai-collapsed': !agentDocked || activePanel === 'workbench', 'is-resizing': agentResizing, 'agent-overlay': agentOverlay, 'agent-narrow': agentNarrow, stageCompact, stageNarrow }" :inert="workspaceStore.projectLoadingVisible">
    <div class="workspaceStage">
    <nav class="view-switch stageViewSwitch" aria-label="切换面板">
      <button
        v-for="item in panelOptions"
        :key="item.value"
        type="button"
        class="navtab"
        :class="{ on: activePanel === item.value }"
        :title="item.label"
        :aria-label="item.label"
        :aria-current="activePanel === item.value ? 'page' : undefined"
        @click="onPanelClick(item.value)">
        <component :is="item.icon" :size="16" aria-hidden="true" />
        <span>{{ item.label }}</span>
      </button>
    </nav>
    <canvasPanel
      :key="`${workspaceStore.project?.directory ?? ''}:${canvasReloadKey}`"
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
      <timelinePanel v-if="activePanel === 'timeline'" ref="timelinePanelRef" />
    </keep-alive>
    <workspaceMenu
      class="workspaceMenu"
      :nodeSearchVisible="activePanel === 'canvas'"
      :nodeSearchDisabled="!canvasPanelRef?.canvasReady || settingsVisible"
      @openSettings="settingsVisible = true"
      @exitProject="requestExit"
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
    <div
      v-if="agentDocked && activePanel !== 'workbench'"
      class="agentResizeHandle"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整对话面板宽度"
      :aria-valuenow="agentWidth"
      :aria-valuemin="agentMinWidth"
      :aria-valuemax="agentMaxWidth"
      tabindex="0"
      @pointerdown="startAgentResize"
      @pointermove="moveAgentResize"
      @pointerup="endAgentResize"
      @pointercancel="endAgentResize"
      @keydown.left.prevent="resizeAgentBy(-16)"
      @keydown.right.prevent="resizeAgentBy(16)" />
    <!-- ACT: 工作台有独立助手弹窗，这里只隐藏画布主 Agent，不卸载——卸载会触发 stopProject 停掉正在跑的轮次。 -->
    <floatingAgent ref="floatingAgentRef" v-model="agentVisible" :suspended="activePanel === 'workbench'" :inert="workspaceStore.projectLoadingVisible" />
    <settings v-model="settingsVisible" @exitHome="settingsVisible = false; requestExit()" />
    <mediaTaskCenter v-model="taskCenterVisible" :recover="recoverMediaTask" :readAppliedTaskIds="readAppliedMediaTaskState" />
  </main>
  <el-dialog v-model="exitVisible" title="返回首页" width="360px" alignCenter appendToBody :closeOnClickModal="!leavingProject" :closeOnPressEscape="!leavingProject" :showClose="!leavingProject">
    <span v-if="agentRunningAtExit">当前对话仍在执行。返回首页不会停止本轮 Agent，任务会在后台继续；可重新进入项目接入对话。已经提交给供应商的生成订单可能继续执行并计费。</span>
    <span v-else>是否返回首页？已开始的任务会在后台继续，可重新进入项目查看。</span>
    <template #footer>
      <el-button :disabled="leavingProject" @click="exitVisible = false">取消</el-button>
      <el-button type="primary" :loading="leavingProject" @click="exitProject">返回首页</el-button>
    </template>
  </el-dialog>
  <el-dialog v-model="leaveDialogVisible" title="项目未保存" width="460px" :closeOnClickModal="false" :closeOnPressEscape="false" @close="chooseLeave('stay')">
    <p>项目没有保存完成，文件或目录可能已被移动或删除。请选择退出方式。备份只包含已保存到磁盘的内容，未保存的修改会丢失。</p>
    <p v-if="!backupAvailable">项目目录已不可用，无法备份。</p>
    <details class="saveFailureDetails">
      <summary>技术详情</summary>
      <pre>{{ leaveError }}</pre>
    </details>
    <template #footer>
      <el-button @click="chooseLeave('stay')">留在项目</el-button>
      <el-button @click="chooseLeave('retry')">等待并退出</el-button>
      <el-button type="primary" plain :disabled="!backupAvailable" @click="chooseLeave('backup')">备份已保存内容后退出</el-button>
      <el-button type="warning" @click="chooseLeave('discard')">仍然退出</el-button>
    </template>
  </el-dialog>
</template>

<script lang="ts">
/** 通知激活要恢复的目标：宿主解析并已一次性消费的工程目录与会话文件。 */
export type NotificationActivationTarget = { directory: string; session: string };
export type NotificationActivationSession = { directory: string; file: string; name: string };
export type NotificationActivationSnapshot = { focus: string; draft: string };

export type NotificationActivationInput = {
  target: NotificationActivationTarget;
  /** 目标工程可见的会话；同名会话按工程目录 + 会话文件区分，不按显示名猜。 */
  sessions: readonly NotificationActivationSession[];
  /** 当前焦点与未保存输入。 */
  state: NotificationActivationSnapshot;
  /** 当前是否有未保存编辑；有则切换前必须保留确认。 */
  hasUnsavedEdits: boolean;
  /** 请求用户确认放弃未保存编辑；false 表示拒绝。 */
  confirmDiscard: () => boolean | Promise<boolean>;
  /** 既有切换工程与会话流程。 */
  switchTo: (session: NotificationActivationSession) => void | Promise<void>;
};

export type NotificationActivationResult =
  | { switched: true; session: NotificationActivationSession; state: NotificationActivationSnapshot }
  | { switched: false; reason: "unknownTarget" | "cancelled"; state: NotificationActivationSnapshot };

/** 处理通知激活：只按目标工程内的会话文件命中；遇未保存编辑先确认，拒绝时原焦点与未保存输入逐字不变。 */
export async function applyNotificationActivation(input: NotificationActivationInput): Promise<NotificationActivationResult> {
  const directory = input.target.directory.trim();
  const sessionFile = input.target.session.trim();
  const session = directory && sessionFile
    ? input.sessions.find(item => item.directory === directory && item.file === sessionFile)
    : undefined;
  if (!session) return { switched: false, reason: "unknownTarget", state: input.state };
  if (input.hasUnsavedEdits) {
    const confirmed = await input.confirmDiscard();
    if (!confirmed) return { switched: false, reason: "cancelled", state: input.state };
  }
  await input.switchTo(session);
  return { switched: true, session, state: { focus: session.file, draft: input.state.draft } };
}

// ── 工作区可用宽度与对话面板布局 ──
export const agentPanelWidthStorageKey = "easyvideogen:agentPanelWidth";
export const agentPanelMinWidth = 300;
export const agentPanelMaxWidth = 720;
export const agentPanelDefaultWidth = 344;
/** 停靠侧栏的临时下限与设计最小宽度一致；再窄就改为不占画布宽度的浮层。 */
export const agentPanelTemporaryMinWidth = agentPanelMinWidth;
/** 画布区域保留的最小操作宽度；空间不足时先收缩侧栏，再让顶部区域换行/收起文字。 */
export const workspaceStageMinWidth = 420;
/** 停靠侧栏与最小画布放不下时的视口宽度；低于它改为浮层并默认收起侧栏，画布保留整屏宽度。 */
export const workspaceAgentDockBreakpoint = workspaceStageMinWidth + agentPanelTemporaryMinWidth;
/** 画布宽度不足以同时摆下顶部菜单与视图切换时，进一步压缩顶部间距并换行。 */
export const workspaceStageNarrowBreakpoint = 380;
/** 对话侧栏窄于该宽度时输入区一行放不下全部操作，改为模型独占一行并压缩无人值守文案。 */
export const workspaceAgentNarrowWidth = 240;
export const workspaceStageCompactBreakpoint = 920;

export type AgentPanelLayout = {
  viewportWidth: number;
  preferredWidth: number;
  /** 侧栏显示宽度：停靠时为停靠宽度，浮层模式下为浮层宽度。 */
  effectiveWidth: number;
  minWidth: number;
  maxWidth: number;
  /** 画布实际可用宽度；浮层模式下为完整视口宽度。 */
  stageWidth: number;
  compact: boolean;
  /** 是否可停靠；极窄视口下为 false，侧栏默认收起、按浮层打开，不再挤压画布。 */
  docked: boolean;
  /** 侧栏宽度不足以单行摆下输入区操作按钮，需要换行并压缩文案。 */
  narrowAgent: boolean;
};

/** 读取用户偏好：缺失、非法或 0 都必须回落到默认宽度，不能用 Number(null)=0 把默认值挤成最小值。 */
export function readAgentPanelPreferredWidth(stored: string | null | undefined): number {
  if (stored === null || stored === undefined || stored.trim() === "") return agentPanelDefaultWidth;
  const value = Number(stored);
  return Number.isFinite(value) && value > 0 ? clampAgentPanelPreferredWidth(value) : agentPanelDefaultWidth;
}

export function clampAgentPanelPreferredWidth(value: number): number {
  if (!Number.isFinite(value)) return agentPanelDefaultWidth;
  return Math.round(Math.max(agentPanelMinWidth, Math.min(agentPanelMaxWidth, value)));
}

/**
 * 根据工作区实际可用宽度解析对话面板：用户偏好保留在 300–720；
 * 窗口变小时先临时收缩停靠侧栏，画布区域优先保留最小操作空间；
 * 连最小侧栏 + 最小画布都放不下（低于 workspaceAgentDockBreakpoint）时不再停靠，
 * 侧栏改为浮层并默认收起，画布始终拿到完整视口宽度，避免出现零宽画布。
 * 窗口恢复后回到用户偏好。
 */
export function resolveAgentPanelLayout(input: { viewportWidth: number; preferredWidth: number }): AgentPanelLayout {
  const preferredWidth = clampAgentPanelPreferredWidth(input.preferredWidth);
  const viewportWidth = Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? Math.floor(input.viewportWidth) : 0;
  if (!viewportWidth) {
    return {
      viewportWidth: 0,
      preferredWidth,
      effectiveWidth: preferredWidth,
      minWidth: agentPanelMinWidth,
      maxWidth: agentPanelMaxWidth,
      stageWidth: 0,
      compact: false,
      docked: true,
      narrowAgent: preferredWidth < workspaceAgentNarrowWidth,
    };
  }
  if (viewportWidth < workspaceAgentDockBreakpoint) {
    // ACT: 浮层宽度不超过视口，关掉浮层后画布占满视口；不在极窄视口保留“停靠侧栏 + 零宽画布”的无效状态。
    const overlayWidth = Math.max(1, Math.min(preferredWidth, viewportWidth));
    return {
      viewportWidth,
      preferredWidth,
      effectiveWidth: overlayWidth,
      minWidth: Math.min(agentPanelMinWidth, overlayWidth),
      maxWidth: Math.min(agentPanelMaxWidth, viewportWidth),
      stageWidth: viewportWidth,
      compact: viewportWidth <= workspaceStageCompactBreakpoint,
      docked: false,
      narrowAgent: overlayWidth < workspaceAgentNarrowWidth,
    };
  }
  const dynamicMax = Math.min(agentPanelMaxWidth, Math.max(agentPanelTemporaryMinWidth, viewportWidth - workspaceStageMinWidth));
  const effectiveWidth = Math.max(1, Math.min(preferredWidth, dynamicMax));
  const stageWidth = Math.max(0, viewportWidth - effectiveWidth);
  return {
    viewportWidth,
    preferredWidth,
    effectiveWidth,
    minWidth: Math.min(agentPanelMinWidth, dynamicMax),
    maxWidth: dynamicMax,
    stageWidth,
    compact: stageWidth <= workspaceStageCompactBreakpoint,
    docked: true,
    narrowAgent: effectiveWidth < workspaceAgentNarrowWidth,
  };
}

/** 按画布实际宽度决定顶部布局密度：紧凑档收起导航文字，极窄档再让顶部控件换行并压缩底部工具条。 */
export function resolveStageDensity(stageWidth: number) {
  return {
    compact: stageWidth > 0 && stageWidth <= workspaceStageCompactBreakpoint,
    narrow: stageWidth > 0 && stageWidth <= workspaceStageNarrowBreakpoint,
  };
}
</script>

<script setup lang="ts">
import { translate } from "@easyvideogen/i18n/vue";
import { computed, defineAsyncComponent, nextTick, onMounted, onScopeDispose, provide, ref, shallowRef, watch, type ComponentPublicInstance } from "vue";
import { isNavigationFailure, onBeforeRouteLeave, useRouter } from "vue-router";
import axios from "axios";
import { IconVector, IconFileText, IconTimeline, IconLayoutDashboard } from "@tabler/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import settings from "@/components/settings/index.vue";
import "@/assets/easyvideogen-ui.css";
import { useWorkspaceStore } from "@/stores/workspace";
import { useTimelineStore } from "@/stores/timeline";
import { registerWorkspaceControl, waitForControlValue } from "@/lib/mcpControl";
import { activeAgentDirectory, activeAgentSession, isTargetManuallyPaused, requestNodeEdit, targetOwnerEpoch } from "@/lib/agentControl";
import { consumePendingNotificationTarget, subscribeNotificationTargets, type NotificationTarget } from "@/lib/notification";
import useWorkspaceFiles, { type WorkspaceWriteAuthority } from "@/lib/workspaceFiles";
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
const agentRunningAtExit = ref(false);
const floatingAgentRef = ref<InstanceType<typeof floatingAgent>>();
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
/** ACT: 打开展示确认之前先取一次运行状态，让用户知道任务会在后台继续。 */
function requestExit() {
  agentRunningAtExit.value = floatingAgentRef.value?.isRunning() ?? false;
  exitVisible.value = true;
}

async function exitProject() {
  if (leavingProject.value) return;
  // ACT: 对话框打开后才开始的任务也要看见后台继续提示：先更新确认框，再让用户点第二次。
  if (!agentRunningAtExit.value && (floatingAgentRef.value?.isRunning() ?? false)) {
    agentRunningAtExit.value = true;
    return;
  }
  leavingProject.value = true;
  try {
    const failure = await router.push("/home");
    exitVisible.value = false;
    if (isNavigationFailure(failure)) return;
    workspaceStore.closeProject();
  } catch (error) {
    console.error("返回首页失败：", error);
    exitVisible.value = false;
    ElMessage.warning("返回首页失败，请重试。");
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
] as const;
// ACT: 极窄视口没有停靠侧栏的可用空间，首次进入默认收起侧栏，让画布拿到完整宽度；需要对话时再以浮层打开。
const agentVisible = ref(typeof window === "undefined" ? true : window.innerWidth >= workspaceAgentDockBreakpoint);
// ACT: 用户偏好宽度持久化到 localStorage；显示宽度由工作区实际可用宽度动态约束，窗口变小时临时收缩，
// 画布区域优先保留最小操作空间，窗口恢复后回到用户偏好。
function loadPreferredAgentWidth() {
  try { return readAgentPanelPreferredWidth(localStorage.getItem(agentPanelWidthStorageKey)); } catch { return agentPanelDefaultWidth; }
}
const preferredAgentWidth = ref(loadPreferredAgentWidth());
const workspacePageRef = ref<HTMLElement>();
const layoutWidth = ref(typeof window === "undefined" ? 0 : window.innerWidth);
function syncLayoutWidth() {
  const pageWidth = workspacePageRef.value?.clientWidth ?? 0;
  const width = pageWidth > 0 ? pageWidth : (typeof window === "undefined" ? 0 : window.innerWidth);
  if (width > 0) layoutWidth.value = width;
}
const agentLayout = computed(() => resolveAgentPanelLayout({ viewportWidth: layoutWidth.value, preferredWidth: preferredAgentWidth.value }));
const agentWidth = computed(() => agentLayout.value.effectiveWidth);
const agentMinWidth = computed(() => agentLayout.value.minWidth);
const agentMaxWidth = computed(() => agentLayout.value.maxWidth);
const agentDocked = computed(() => agentVisible.value && agentLayout.value.docked);
const agentOverlay = computed(() => agentVisible.value && !agentLayout.value.docked);
const agentNarrow = computed(() => agentLayout.value.narrowAgent);
const stageLayoutWidth = computed(() => agentDocked.value && activePanel.value !== "workbench"
  ? agentLayout.value.stageWidth
  : layoutWidth.value);
const stageDensity = computed(() => resolveStageDensity(stageLayoutWidth.value));
const stageCompact = computed(() => stageDensity.value.compact);
const stageNarrow = computed(() => stageDensity.value.narrow);
// ACT: 缩窄到无法停靠时自动收起侧栏；只有本次自动收起且用户没有手动开关过，恢复宽度时才自动展开。
let autoCollapsedForNarrow = false;
watch(() => agentLayout.value.docked, (docked, wasDocked) => {
  if (wasDocked === undefined || docked === wasDocked) return;
  if (!docked && agentVisible.value) {
    autoCollapsedForNarrow = true;
    agentVisible.value = false;
  } else if (docked && autoCollapsedForNarrow) {
    autoCollapsedForNarrow = false;
    agentVisible.value = true;
  }
});
watch(agentVisible, visible => {
  if (visible && !agentLayout.value.docked) autoCollapsedForNarrow = false;
});
// ACT: 首页待提交事务需要 conversation watcher 处于 active；极窄视口默认收起时自动展开，避免遮罩等不到事务启动。
watch(
  () => workspaceStore.pendingAgentMessage,
  message => {
    if (!message) return;
    agentVisible.value = true;
    autoCollapsedForNarrow = false;
  },
  { immediate: true },
);
let layoutResizeObserver: ResizeObserver | undefined;
onMounted(() => {
  syncLayoutWidth();
  if (typeof ResizeObserver !== "undefined" && workspacePageRef.value) {
    layoutResizeObserver = new ResizeObserver(() => syncLayoutWidth());
    layoutResizeObserver.observe(workspacePageRef.value);
  }
  window.addEventListener("resize", syncLayoutWidth);
});
onScopeDispose(() => {
  layoutResizeObserver?.disconnect();
  layoutResizeObserver = undefined;
  window.removeEventListener("resize", syncLayoutWidth);
});
const agentResizing = shallowRef<{ startX: number; startWidth: number }>();
function setAgentWidth(width: number) {
  preferredAgentWidth.value = clampAgentPanelPreferredWidth(width);
}
function persistAgentWidth() {
  try { localStorage.setItem(agentPanelWidthStorageKey, String(preferredAgentWidth.value)); } catch { /* 存储不可用时只保留本次会话。 */ }
}
function startAgentResize(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  // ACT: 对话面板宽度变化就是时间轴可用宽度的真实拖拽；先冻结断点布局，避免拖过 959/960 时中途跳变。
  timelinePanelRef.value?.beginDockResize?.();
  agentResizing.value = { startX: event.clientX, startWidth: agentWidth.value };
}
function moveAgentResize(event: PointerEvent) {
  const state = agentResizing.value;
  if (!state) return;
  setAgentWidth(state.startWidth + state.startX - event.clientX);
}
function endAgentResize() {
  if (!agentResizing.value) return;
  timelinePanelRef.value?.endDockResize?.();
  agentResizing.value = undefined;
  persistAgentWidth();
}
function resizeAgentBy(delta: number) {
  setAgentWidth(agentWidth.value + delta);
  persistAgentWidth();
}
const settingsVisible = ref(false);
const taskCenterVisible = ref(false);
// ACT: 输入框模型选择器里的“模型设置”复用这个既有设置对话框，不新增设置路由或第二套入口。
provide("openSettings", () => { settingsVisible.value = true; });
const canvasPanelRef = ref<InstanceType<typeof canvasPanel>>();
const timelinePanelRef = ref<{ beginDockResize?: () => void; endDockResize?: () => void } | null>(null);
// ACT: 工作台等外部写入画布文件后，用递增键让画布宿主按磁盘重新装载，避免隐藏面板的旧内存状态回写覆盖刚写入的节点。
const canvasReloadKey = ref(0);
watch(
  [
    () => canvasPanelRef.value?.canvasListReady,
    () => workspaceStore.pendingHomeBlocking,
    () => workspaceStore.pendingAgentMessage?.canvasId,
    () => workspaceStore.pendingAgentMessage?.sessionFile,
    () => activeAgentSession.value,
    () => canvasPanelRef.value?.canvasId,
    () => canvasPanelRef.value?.canvasReady,
  ],
  ([ready, pendingBlocking, pendingCanvasId, pendingSessionFile, activeSessionFile, activeCanvasId, activeReady]) => {
    // ACT: 首页提交事务未完成时，遮罩必须等“本次指定的画布”就绪，不能列表加载完就撤（否则先露旧画布）。
    const pendingMessage = workspaceStore.pendingAgentMessage;
    // ACT: 事务已绑定到其它会话时不阻塞当前会话的界面。
    const pendingBelongsToActiveSession = !pendingSessionFile || pendingSessionFile === activeSessionFile;
    const waitingPendingCanvas = Boolean(pendingMessage) && pendingBlocking && pendingBelongsToActiveSession
      && (!pendingCanvasId || activeCanvasId !== pendingCanvasId || !activeReady);
    workspaceStore.projectLoading = !ready || waitingPendingCanvas;
  },
  { immediate: true },
);
// ACT: 画布就绪且当前会话已确定后广播本机事件：等待画布恢复的 Agent 面板和等待执行端租约的会话据此重查，
// 避免慢画布/晚挂载场景永久停在空白对话或“等待浏览器执行端”。
watch(
  [() => canvasPanelRef.value?.canvasId, () => canvasPanelRef.value?.canvasReady, () => activeAgentSession.value],
  ([canvasId, ready, sessionFile]) => {
    const directory = workspaceStore.project?.directory;
    if (!directory || !ready || !canvasId) return;
    window.dispatchEvent(new CustomEvent("easyvideogen:canvasReady", { detail: { directory, canvasId } }));
    if (sessionFile) window.dispatchEvent(new CustomEvent("easyvideogen:executorReady", { detail: { directory, canvasId, sessionFile } }));
  },
  { flush: "post" },
);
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
provide("ensureCanvas", (canvasId: string, signal?: AbortSignal, activate = false) => canvasPanelRef.value?.ensureCanvas(canvasId, signal, activate));
// ACT: 导演入轨端口只在时间轴面板打开时受理；面板未打开时保留参数，等人工打开目标时间轴后重新预览。
provide("timeline", useTimelineTools(() => canvasPanelRef.value?.canvasId ?? "", { requirePanelForDirectorInsert: true }));
provide("currentCanvasPath", () => canvasPanelRef.value?.canvasId ?? "");
// ACT: 首页确认的项目视频设置供节点导出冻结画幅；未设置时由节点按 16:9。
provide("videoSettings", () => (workspaceStore.project as { videoSettings?: { ratio?: unknown } } | null)?.videoSettings);
// ACT: 仅重新装载画布宿主（磁盘为准）；调用方在写入成功后触发，不暴露任意画布写入口。
provide("reloadCanvasFromDisk", async () => {
  canvasReloadKey.value += 1;
  await nextTick();
});
provide("activateCanvasPanel", () => switchPanel("canvas"));
provide("performWorkspaceFileAction", async (directory: string, action: "copy" | "rename" | "move" | "delete", path: string, target?: string, _entryType: "canvas" | "directory" = "canvas", authority?: WorkspaceWriteAuthority) => {
  // ACT: 文件操作前先落盘时间轴，避免画布改名/删除后防抖保存把旧归属写回。
  await timelineStore.flushSave();
  // ACT: 画布列表的文件操作统一复用画布宿主的领域编排（预检、时间轴键迁移、会话绑定同步、失败回滚），
  // Agent 改名把桥接身份作为本次授权输入透传；不再绕到文档面板的通用文件操作，那会跳过时间轴/绑定同步。
  if (canvasPanelRef.value) return canvasPanelRef.value.performFileAction(directory, action, path, target, undefined, authority);
  if (documentPanelRef.value) return documentPanelRef.value.performFileAction(directory, action, path, target, _entryType);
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
  // ACT: lineage 身份由本次恢复的引用与镜头决定；任务 id 参数保留以维持调用形状。
  void taskId;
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
  const mediaPath = recoveryPath(media.path);
  const mediaParent = mediaPath.includes("/") ? mediaPath.slice(0, mediaPath.lastIndexOf("/")) : "";
  const listing = await useWorkspaceFiles(directory).list(mediaParent).catch(() => undefined);
  if (!listing?.entries.some(entry => entry.type === "file" && recoveryPath(entry.path) === mediaPath)) {
    throw new Error("任务记录的产物文件不存在，无法应用回节点；请先确认产物仍保存在工作区");
  }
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
  const baseline = request.targetBaseline && typeof request.targetBaseline === "object" && !Array.isArray(request.targetBaseline)
    ? request.targetBaseline as {
      workspace?: unknown; canvasId?: unknown; nodeId?: unknown; nodeType?: unknown; maxVersion?: unknown;
      outputPath?: unknown; ownerEpoch?: unknown; objectEpoch?: unknown; activeTaskId?: unknown;
    }
    : undefined;
  if (baseline) {
    const activeVersion = live?.data?.versions?.find(version => version.state === "active") as
      | { media?: { url?: unknown }; params?: { taskId?: unknown; recoveryTaskId?: unknown } }
      | undefined;
    const workspaceMatches = typeof baseline.workspace !== "string" || recoveryPath(directory) === recoveryPath(baseline.workspace);
    const canvasMatches = typeof baseline.canvasId !== "string" || recoveryPath(node.canvasPath) === recoveryPath(String(baseline.canvasId));
    const nodeMatches = typeof baseline.nodeId !== "string" || baseline.nodeId === target.nodeId;
    const typeMatches = typeof baseline.nodeType !== "string" || baseline.nodeType === node.nodeType;
    const versionMatches = typeof baseline.maxVersion !== "number" || nextVersion - 1 === baseline.maxVersion;
    const outputMatches = typeof baseline.outputPath !== "string" || recoveryPath(String(activeVersion?.media?.url ?? "")) === recoveryPath(baseline.outputPath);
    const activeTaskId = typeof activeVersion?.params?.taskId === "string" ? activeVersion.params.taskId
      : typeof activeVersion?.params?.recoveryTaskId === "string" ? activeVersion.params.recoveryTaskId : "";
    const taskMatches = baseline.activeTaskId === undefined || activeTaskId === String(baseline.activeTaskId ?? "");
    const baseOwner = typeof baseline.ownerEpoch === "number" ? baseline.ownerEpoch : 0;
    const baseObject = typeof baseline.objectEpoch === "number" ? baseline.objectEpoch : 0;
    const paused = isTargetManuallyPaused({ directory, canvasPath: node.canvasPath })
      || isTargetManuallyPaused({ directory, canvasPath: node.canvasPath, objectId: target.nodeId });
    const takeoverMatches = baseline.ownerEpoch === undefined && baseline.objectEpoch === undefined
      ? true
      : !paused
        && targetOwnerEpoch({ directory, canvasPath: node.canvasPath }) <= baseOwner
        && targetOwnerEpoch({ directory, canvasPath: node.canvasPath, objectId: target.nodeId }) <= baseObject;
    if (!workspaceMatches || !canvasMatches || !nodeMatches || !typeMatches || !versionMatches || !outputMatches || !taskMatches || !takeoverMatches) {
      return { applied: false, message: "目标节点或其原画布在生成期间已有更新，未自动写入，也未覆盖当前版本；如需使用请确认当前节点后手动应用产物" };
    }
  }
  const prompt = typeof request.prompt === "string" ? request.prompt : "";
  const model = typeof request.providerId === "string" && typeof request.modelId === "string" ? `${request.providerId}/${request.modelId}` : undefined;
  const shotId = typeof request.shotId === "string" && request.shotId.trim() ? request.shotId.trim() : undefined;
  const { targetBaseline: _targetBaseline, ...storedRequest } = request;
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
    ...storedRequest,
    taskId: target.taskId,
    ...(typeof media.sha256 === "string" && media.sha256 ? { contentHash: media.sha256 } : {}),
    ...(requested !== undefined ? { requestedDurationSeconds: requested } : {}),
    ...(delivered !== undefined ? { sourceDurationSeconds: delivered, durationSeconds: delivered } : {}),
    ...(typeof media.width === "number" && Number.isFinite(media.width) ? { width: media.width } : {}),
    ...(typeof media.height === "number" && Number.isFinite(media.height) ? { height: media.height } : {}),
  };
  const applied = await context.call({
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
  if (applied && typeof applied === "object" && (applied as { duplicate?: unknown }).duplicate === true) {
    return { applied: false, message: "当前节点已是同一产物，没有重复添加版本" };
  }
  // ACT: 应用成功后走现有画布 flush，保证刷新后仍在；失败原样抛给任务中心。
  await panel.flushSave();
  return { applied: true };
}

function flushBeforeUnload() {
  void flushSave().catch(() => {});
}

// ACT: pagehide/beforeunload 已在上方注册；这里只补 visibilitychange，
// 覆盖“切标签页/最小化”这类不触发 pagehide 的场景。仍是普通异步写，不改变保存语义。
// 已知上限：直接关窗/强杀时在途 PUT 仍可能被浏览器中断，最后约 500ms 的编辑可能丢失。
function flushOnHidden() {
  if (document.visibilityState === "hidden") flushBeforeUnload();
}

// ACT: 通知激活携带宿主解析且只消费一次的目标；按目标工程内会话文件恢复，遇未保存编辑保留确认，拒绝不切换。
function currentAgentInputState() {
  const panel = document.getElementById("agentPanel");
  const draft = panel
    ? [...panel.querySelectorAll<HTMLTextAreaElement | HTMLInputElement | HTMLElement>("textarea, input:not([type='hidden']), [contenteditable='true']")]
      .map(element => {
        if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) return element.value;
        return element.textContent ?? "";
      })
      .filter(value => value.trim().length > 0)
      .join("\n")
    : "";
  return { focus: activeAgentSession.value ?? "", draft };
}

async function openAgentSessionFromNotification(session: { directory: string; file: string; name: string }) {
  if (workspaceStore.project?.directory !== session.directory) await workspaceStore.openProject(session.directory);
  agentVisible.value = true;
  // ACT: 真点击定位：先记录当前活动会话（命令面/绑定身份随之切换），再交给既有对话面板按工程 + 会话文件选择；同名会话不按显示名猜。
  activeAgentSession.value = session.file;
  activeAgentDirectory.value = session.directory;
  window.dispatchEvent(new CustomEvent("easyvideogen:open-agent-session", { detail: { directory: session.directory, sessionFile: session.file } }));
}

function activateNotificationTarget(target: NotificationTarget | undefined) {
  const directory = typeof target?.directory === "string" ? target.directory.trim() : "";
  const session = typeof target?.session === "string" ? target.session.trim() : "";
  if (!directory || !session) return;
  void (async () => {
    try {
      // 既有会话列表接口：按目标工程列出会话，同名会话只在目标工程内按文件命中。
      const { data } = await axios.get<{ code: number; data?: { file?: unknown; name?: unknown }[] }>("/api/agent/list", {
        params: { directory }, headers: { "x-easyvideogen-workspace": "1" },
      });
      const sessions = (Array.isArray(data.data) ? data.data : []).flatMap(item => typeof item.file === "string" && item.file
        ? [{ directory, file: item.file, name: typeof item.name === "string" ? item.name : item.file }]
        : []);
      const state = currentAgentInputState();
      const result = await applyNotificationActivation({
        target: { directory, session },
        sessions,
        state,
        hasUnsavedEdits: state.draft.trim().length > 0,
        confirmDiscard: async () => {
          try {
            await ElMessageBox.confirm("切换工程与会话会放弃当前未保存的输入，是否继续？", "通知激活", {
              confirmButtonText: "继续切换", cancelButtonText: "取消", type: "warning",
            });
            return true;
          } catch { return false; }
        },
        switchTo: openAgentSessionFromNotification,
      });
      if (!result.switched && result.reason === "unknownTarget") ElMessage.warning("通知对应的工程或会话已不可用，未切换");
    } catch (error) {
      ElMessage.warning(axios.isAxiosError(error) ? error.response?.data?.message || "恢复通知会话失败" : error instanceof Error ? error.message : "恢复通知会话失败");
    }
  })();
}

let stopNotificationTargets: (() => void) | undefined;
function consumeNotificationTarget() {
  const target = consumePendingNotificationTarget();
  if (target) activateNotificationTarget(target);
}

onMounted(() => {
  stopNotificationTargets = subscribeNotificationTargets(consumeNotificationTarget);
  consumeNotificationTarget();
});
onScopeDispose(() => {
  stopNotificationTargets?.();
  stopNotificationTargets = undefined;
});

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
        console.error("重试保存失败：", retryError);
        ElMessage.warning("重试保存失败，请稍后再试。");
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
      console.error("另存副本失败：", backupError);
      ElMessage.warning("另存副本失败，请重试。");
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
    console.error(`切换面板保存失败：${panelName}`, error);
    ElMessage.warning(`${panelName}保存失败，请稍后重试。`);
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

function readAppliedMediaTaskState(directory: string) {
  if (!canvasPanelRef.value) return Promise.resolve({ taskIds: [] as string[], nodes: [] as { nodeId: string; nodeType: string; canvasPath: string; paths: string[] }[] });
  return canvasPanelRef.value.readAppliedMediaTaskState(directory);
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
  grid-template-columns: minmax(0, 1fr) var(--agent-width, 344px);
  grid-template-rows: minmax(0, 1fr);
  width: 100%;
  height: 100dvh;
  overflow: hidden;
  background-color: var(--evg-bg, var(--el-bg-color));
  transition: grid-template-columns 0.4s cubic-bezier(0.2, 0.8, 0.2, 1);

  &.is-resizing {
    transition: none;
  }

  &.ai-collapsed {
    grid-template-columns: minmax(0, 1fr) 0px;
  }

  // ACT: 极窄视口侧栏不再停靠，打开时浮在画布上方；关掉后画布仍占满整屏，避免把画布压成零宽。
  &.agent-overlay {
    :deep(.dockedAi) {
      position: absolute;
      top: 0;
      right: 0;
      bottom: 0;
      z-index: 15;
      // ACT: 绝对定位的网格子项默认以第 2 列（已收起为 0px）为包含块；取消网格落位后按整个工作区宽度计算浮层宽度。
      grid-column: auto;
      grid-row: auto;
      width: var(--agent-width, 344px);
      max-width: 100%;
      height: auto;
      border-left: 1px solid var(--evg-line, var(--el-border-color));
      box-shadow: -8px 0 24px rgb(0 0 0 / 12%);
    }
  }

  // ACT: 200px 级侧栏一行放不下输入区操作：模型选择独占一行，无人值守只留图标，避免首尾按钮被裁到侧栏外无法点击。
  &.agent-narrow {
    :deep(.agentConversation .senderActions) {
      flex-wrap: wrap;
      row-gap: 4px;
    }

    :deep(.agentConversation .senderActions .modelPopover) {
      flex: 1 1 100%;
    }

    :deep(.agentConversation .senderActions .unattendedToggleText) {
      display: none;
    }
  }

  .agentResizeHandle {
    position: absolute;
    top: 0;
    bottom: 0;
    right: var(--agent-width, 344px);
    z-index: 6;
    width: 10px;
    transform: translateX(50%);
    cursor: col-resize;
    outline: none;

    &::after {
      content: "";
      position: absolute;
      top: 0;
      bottom: 0;
      left: 50%;
      width: 2px;
      transform: translateX(-50%);
      background: transparent;
      transition: background-color 0.15s;
    }

    &:hover::after,
    &:focus-visible::after {
      background: var(--el-color-primary-light-5);
    }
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

  // ACT: 画布菜单与视图导航共用顶部空间：宽画布左侧菜单为右侧导航预留位置，
  // 窄画布优先收起导航文字并把画布菜单换到下一行，避免覆盖“切换画布”的点击命中。
  :deep(.canvasPanel .canvasMenuPanel.vue-flow__panel) {
    min-width: 0;
    max-width: calc(100% - 156px - 392px);
  }

  &.stageCompact {
    :deep(.canvasPanel .canvasMenuPanel.vue-flow__panel) {
      margin-top: 64px;
      margin-left: 16px;
      max-width: calc(100% - 32px);
    }

    // ACT: 画布菜单换到第二行后，原顶部的“来源链/素材对应”顺延到第三行，避免新重叠。
    :deep(.canvasPanel .lineageDock) {
      margin-top: 108px;
      margin-left: 16px;
    }

    .stageViewSwitch {
      top: 14px;
      right: 14px;

      .navtab {
        padding: 8px 10px;
      }

      .navtab span {
        display: none;
      }
    }
  }

  // ACT: 极窄画布放不下顶部菜单与视图切换同一行：菜单换到第二行，画布菜单/来源链继续下移；
  // 底部画布工具条允许换行，按钮不被裁出视口，关键操作仍可点击。
  &.stageNarrow {
    .workspaceMenu {
      top: 54px;
      left: 8px;
    }

    .stageViewSwitch {
      top: 8px;
      right: 8px;

      .navtab {
        padding: 6px 7px;
      }
    }

    :deep(.canvasPanel .canvasMenuPanel.vue-flow__panel) {
      margin-top: 96px;
      margin-left: 8px;
      max-width: calc(100% - 16px);
    }

    :deep(.canvasPanel .lineageDock) {
      margin-top: 148px;
      margin-left: 8px;
    }

    :deep(.canvasPanel .canvasControlsPanel.vue-flow__panel) {
      left: 8px;
      bottom: 8px;
      margin: 0;
      // ACT: 右下角保留“打开对话”入口，工具条换行时不与它重叠；200px 宽下仍能点到每个按钮。
      max-width: calc(100% - 72px);
    }

    :deep(.canvasPanel .canvasControlsCard) {
      height: auto;
      max-width: 100%;
    }

    :deep(.canvasPanel .canvasControls) {
      flex-wrap: wrap;
      max-width: 100%;
    }

    :deep(.canvasPanel .canvasMiniMap.vue-flow__minimap) {
      left: 8px;
      bottom: 84px;
    }
  }

  .settingsBadge {
    :deep(.el-badge__content.is-dot) {
      right: 7px;
      top: 7px;
    }
  }
}

// ACT: 画布选择器由 Element Plus 挂到 body；窄视口下把弹出层限制在视口内，避免“切换画布”的选项被裁出屏幕。
:global(.el-popover:has(.canvasPicker)) {
  width: min(320px, calc(100vw - 16px)) !important;
  max-width: calc(100vw - 16px);
}

.saveFailureDetails {
  margin-top: 8px;
  color: var(--el-text-color-secondary);
  font-size: 12px;

  summary { cursor: pointer; }
  pre {
    max-height: 160px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
}
</style>
