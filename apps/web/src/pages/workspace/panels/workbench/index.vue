<template>
  <!-- ACT: 工作台背景保持白板，所有交互都在助手弹窗里完成。 -->
  <section class="workbenchPanel" aria-label="工作台">
    <workbenchAgentDialog
      v-model="agentVisible"
      :directory="directory"
      :resolveTargetCanvas="resolveTargetCanvas"
      :reloadCanvas="reloadCanvas"
      :openRevokedEvidence="openRevokedEvidence"
      @close="onDialogClosed" />
  </section>
</template>

<script setup lang="ts">
import { inject, onActivated, onMounted, ref } from "vue";
import { ElMessage } from "element-plus";
import type { TimelineContext } from "@easyvideogen/tools-scaffold/runtime";
import { useTimelineStore } from "@/stores/timeline";
import { useWorkspaceStore } from "@/stores/workspace";
import { locateRevokedNewsEvidence, type NewsEvidenceEntry, type NewsEvidenceLocateTarget } from "./newsPreview";
import workbenchAgentDialog from "./workbenchAgentDialog.vue";

const props = defineProps<{ directory: string }>();
const emit = defineEmits<{ close: [] }>();
const workspaceStore = useWorkspaceStore();
// ACT: 目标画布取当前活动画布，画布面板未就绪时回退到最近使用的画布；写入后由工作区宿主按磁盘重载画布。
const injectedCurrentCanvasPath = inject<(() => string) | undefined>("currentCanvasPath", undefined);
const injectedReloadCanvas = inject<(() => Promise<void>) | undefined>("reloadCanvasFromDisk", undefined);
const createTimelineContext = inject<(() => TimelineContext | undefined) | undefined>("timeline", undefined);
/** 工作区宿主提供的面板切换：工作台里有对话弹窗，定位新闻镜头前必须先让时间轴面板可见。 */
const openTimelinePanel = inject<(() => Promise<boolean> | boolean) | undefined>("openFilmTimeline", undefined);
const timelineStore = useTimelineStore();

const agentVisible = ref(false);

function resolveTargetCanvas() {
  return injectedCurrentCanvasPath?.() || workspaceStore.lastCanvasByProject[props.directory] || "";
}

async function reloadCanvas() {
  await injectedReloadCanvas?.();
}

// ACT: 进入工作台直接弹出助手窗口，背景保持空白。面板被 KeepAlive 缓存，再次进入也要重新弹出。
function openDialog() {
  agentVisible.value = true;
}
onMounted(openDialog);
onActivated(openDialog);

// ACT: 用 close（点 X 立即触发）而不是 closed（要等过渡动画结束）。
// 动画在减少动效、后台标签页或卡顿时可能不触发，等它会让用户永远退不出工作台。
function onDialogClosed() {
  emit("close");
}

/**
 * 撤证条目跳回新闻镜头：用现有时间轴定位动作高亮目标 clipId 并定位区间，播放头目标取 startTicks；
 * 只读定位，保留编辑草稿与其它选中来源，不落盘。工作台弹窗打开时时间轴面板尚未挂载，
 * 先切到时间轴面板并等它就绪，再按当前画布发起定位。
 */
function openRevokedEvidence(entries: readonly NewsEvidenceEntry[], sourceId: string, context: { draft?: string; selectedSourceIds?: readonly string[] } = {}) {
  return locateRevokedNewsEvidence({
    entries,
    sourceId,
    ...context,
    locate: (target) => {
      void revealNewsEvidence(target);
    },
  });
}

async function revealNewsEvidence(target: NewsEvidenceLocateTarget) {
  const canvasPath = injectedCurrentCanvasPath?.() || workspaceStore.lastCanvasByProject[props.directory] || "";
  if (!canvasPath) {
    ElMessage.warning("当前没有打开的画布，无法定位到新闻镜头");
    return;
  }
  if (!timelineStore.panelVisible && openTimelinePanel) {
    const switched = await Promise.resolve(openTimelinePanel()).catch(() => false);
    if (switched === false) return;
    // 时间轴面板是异步组件且挂载后会异步读盘；等面板可见并载入目标画布后再下发定位，
    // 避免被“面板没有打开”拒绝，或被读盘完成时的播放头归零覆盖。
    const ready = () => timelineStore.panelVisible && timelineStore.loaded && timelineStore.canvasPath === canvasPath;
    for (let attempt = 0; attempt < 160 && !ready(); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!timelineStore.panelVisible) {
      ElMessage.warning("时间轴面板未能打开，无法定位到新闻镜头；请手动打开时间轴后重试");
      return;
    }
    if (!ready()) {
      ElMessage.warning("时间轴尚未载入目标画布，请稍后重试定位");
      return;
    }
  }
  const active = createTimelineContext?.();
  if (!active) return;
  try {
    await active.call({
      name: "stageTimelineView",
      canvasPath,
      args: {
        highlightClipIds: [target.clipId],
        focusRange: { startTicks: target.ticks, endTicks: target.endTicks ?? target.ticks },
        reveal: true,
        playheadTicks: target.ticks,
        message: "定位被撤证据对应的新闻镜头",
      },
    });
  } catch (error) {
    ElMessage.warning("没有定位到时间轴上的新闻镜头；请打开对应画布与时间轴后重试");
    console.warn("[workbench] 撤证证据定位失败：", error);
  }
}

// 工作台没有未保存内容，保留与其他面板一致的切换接口。
defineExpose({ flushSave: async () => {}, openRevokedEvidence });
</script>

<style scoped lang="scss">
.workbenchPanel {
  height: 100%;
  min-height: 0;
  background: var(--el-bg-color);
}
</style>
