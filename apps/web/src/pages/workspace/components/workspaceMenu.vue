<template>
  <div class="workspaceMenu cv-toolgroup">
    <button type="button" class="cv-ic" aria-label="退出项目" title="退出" @click="emit('exitProject')">
      <icon-logout :size="16" aria-hidden="true" />
    </button>
    <el-badge :value="reconcileTaskCount" :hidden="!reconcileTaskCount" :max="99" class="cvBadgeWrap">
      <button type="button" class="cv-ic" :aria-label="taskCenterLabel" title="提醒" @click="emit('openTaskCenter')">
        <icon-alert-triangle :size="16" aria-hidden="true" />
      </button>
    </el-badge>
    <el-tooltip v-if="nodeSearchVisible" content="搜索节点" placement="bottom" :showArrow="false" :hideAfter="0" :enterable="false" :triggerKeys="[]">
      <button type="button" class="cv-ic" :disabled="nodeSearchDisabled" aria-label="搜索节点" title="搜索" @click="emit('openNodeSearch')">
        <icon-search :size="16" aria-hidden="true" />
      </button>
    </el-tooltip>
    <button type="button" class="cv-ic" aria-label="画布设置" title="设置" @click="emit('openSettings')">
      <icon-settings :size="16" aria-hidden="true" />
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { IconAlertTriangle, IconLogout, IconSearch, IconSettings } from "@tabler/icons-vue";
import { useWorkspaceStore } from "@/stores/workspace";

withDefaults(defineProps<{ nodeSearchVisible?: boolean; nodeSearchDisabled?: boolean }>(), { nodeSearchVisible: false, nodeSearchDisabled: true });
const emit = defineEmits<{ openTaskCenter: []; openNodeSearch: []; openSettings: []; exitProject: [] }>();
const workspaceStore = useWorkspaceStore();
const reconcileTaskCount = ref(0);
const taskCenterLabel = computed(() => reconcileTaskCount.value ? `任务中心，${reconcileTaskCount.value} 个待对账任务` : "任务中心");
const directory = computed(() => workspaceStore.project?.directory ?? "");
let timer: ReturnType<typeof setInterval> | undefined;
let inFlight = false;

// 与任务中心「待对账」页同一口径：audit 返回的待对账任务条数。
async function refreshReconcileCount() {
  const current = directory.value;
  if (!current) {
    reconcileTaskCount.value = 0;
    return;
  }
  // ACT: 串行请求，上一轮没结束就跳过，避免慢请求堆积。
  if (inFlight) return;
  inFlight = true;
  try {
    const response = await fetch(`/api/ai/media/audit?directory=${encodeURIComponent(current)}`, { headers: { "x-easyvideogen-workspace": "1" } });
    if (!response.ok) return;
    const body = await response.json();
    if (current === directory.value) reconcileTaskCount.value = body?.data?.tasks?.length ?? 0;
  } catch (error) {
    // 读取失败保留上次计数，避免角标闪没；下一轮轮询或窗口聚焦时重试。
    console.warn("读取待对账任务数量没有完成", error);
  } finally {
    inFlight = false;
    if (current !== directory.value) void refreshReconcileCount();
  }
}

function refreshOnFocus() {
  void refreshReconcileCount();
}

function refreshOnVisible() {
  if (!document.hidden) void refreshReconcileCount();
}

onMounted(() => {
  void refreshReconcileCount();
  timer = setInterval(() => void refreshReconcileCount(), 30_000);
  window.addEventListener("focus", refreshOnFocus);
  document.addEventListener("visibilitychange", refreshOnVisible);
});

onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
  timer = undefined;
  window.removeEventListener("focus", refreshOnFocus);
  document.removeEventListener("visibilitychange", refreshOnVisible);
});

watch(directory, () => {
  // 切目录后旧工作区计数立即失效，避免角标短暂显示别的项目的数据。
  reconcileTaskCount.value = 0;
  void refreshReconcileCount();
});
</script>

<style scoped lang="scss">
.workspaceMenu {
  :deep(.cvBadgeWrap .el-badge__content) {
    right: 2px;
    top: 2px;
  }
}
</style>