<template>
  <div class="workspaceMenu cv-toolgroup">
    <button type="button" class="cv-ic" aria-label="退出项目" title="退出" @click="emit('exitProject')">
      <icon-logout :size="16" aria-hidden="true" />
    </button>
    <el-badge :value="unknownTaskCount" :hidden="!unknownTaskCount" :max="99" class="cvBadgeWrap">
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
import { computed, onMounted, ref } from "vue";
import { IconAlertTriangle, IconLogout, IconSearch, IconSettings } from "@tabler/icons-vue";
import { useWorkspaceStore } from "@/stores/workspace";

withDefaults(defineProps<{ nodeSearchVisible?: boolean; nodeSearchDisabled?: boolean }>(), { nodeSearchVisible: false, nodeSearchDisabled: true });
const emit = defineEmits<{ openTaskCenter: []; openNodeSearch: []; openSettings: []; exitProject: [] }>();
const workspaceStore = useWorkspaceStore();
const unknownTaskCount = ref(0);
const taskCenterLabel = computed(() => unknownTaskCount.value ? `任务中心，${unknownTaskCount.value} 个状态不明任务` : "任务中心");

async function refreshUnknownCount() {
  const directory = workspaceStore.project?.directory;
  if (!directory) {
    unknownTaskCount.value = 0;
    return;
  }
  try {
    const response = await fetch(`/api/ai/media/audit?directory=${encodeURIComponent(directory)}`, { headers: { "x-easyvideogen-workspace": "1" } });
    const body = response.ok ? await response.json() : null;
    unknownTaskCount.value = body?.data?.tasks?.length ?? 0;
  } catch {
    unknownTaskCount.value = 0;
  }
}

onMounted(refreshUnknownCount);
</script>

<style scoped lang="scss">
.workspaceMenu {
  :deep(.cvBadgeWrap .el-badge__content) {
    right: 2px;
    top: 2px;
  }
}
</style>