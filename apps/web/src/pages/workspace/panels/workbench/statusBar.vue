<template>
  <footer class="workbenchStatus" role="status" aria-live="polite">
    <span class="statusItem">{{ enabledLabel }}</span>
    <span v-if="state?.phase && state.phase !== 'idle'" class="statusItem running">{{ phaseLabel }}</span>
    <span class="statusItem">{{ nextRunLabel }}</span>
    <span v-if="state?.lastSuccessAt" class="statusItem">上次成功 {{ formatTime(state.lastSuccessAt) }}</span>
    <span v-if="state?.corrupt" class="statusItem corrupt">任务数据已损坏</span>
    <span class="statusSpacer" />
    <el-button :disabled="!task || busy || running" size="small" @click="emit('run')">立即刷新</el-button>
    <el-button v-if="task?.enabled" size="small" @click="emit('pause')">暂停</el-button>
    <el-button v-else-if="task" size="small" @click="emit('resume')">恢复</el-button>
    <el-button v-if="task" size="small" plain @click="emit('remove')">删除</el-button>
  </footer>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { WorkbenchState, WorkbenchTask } from "@easyvideogen/server/workbenchTypes";

const props = defineProps<{ task?: WorkbenchTask; state?: WorkbenchState; busy: boolean }>();
const emit = defineEmits<{ run: []; pause: []; resume: []; remove: [] }>();

const running = computed(() => !!props.state && props.state.phase !== "idle");
const enabledLabel = computed(() => !props.task ? "未选择任务" : props.task.enabled ? "已启用" : "已暂停");
const phaseLabel = computed(() => {
  const labels = { collecting: "采集中", reporting: "生成报告中", publishing: "发布中", idle: "" };
  return labels[props.state?.phase ?? "idle"];
});

function formatTime(iso: string) {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const nextRunLabel = computed(() => {
  if (!props.state || !props.task?.enabled) return "";
  return `下次运行 ${formatTime(props.state.nextRunAt)}`;
});
</script>

<style scoped lang="scss">
.workbenchStatus {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  border-top: 1px solid var(--el-border-color-lighter);
  font-size: 12px;
  color: var(--el-text-color-secondary);
  flex-wrap: wrap;

  .statusItem.running { color: var(--el-color-primary); }
  .statusItem.corrupt { color: var(--el-text-color-secondary); }
  .statusSpacer { flex: 1; }
  :deep(.el-button + .el-button) { margin-left: 0; }
}
</style>