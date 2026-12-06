<template>
  <!-- ACT: 工作台背景保持白板，所有交互都在助手弹窗里完成。 -->
  <section class="workbenchPanel" aria-label="工作台">
    <workbenchAgentDialog v-model="agentVisible" :directory="directory" @close="onDialogClosed" />
  </section>
</template>

<script setup lang="ts">
import { onActivated, onMounted, ref } from "vue";
import workbenchAgentDialog from "./workbenchAgentDialog.vue";

defineProps<{ directory: string }>();
const emit = defineEmits<{ close: [] }>();

const agentVisible = ref(false);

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

// 工作台没有未保存内容，保留与其他面板一致的切换接口。
defineExpose({ flushSave: async () => {} });
</script>

<style scoped lang="scss">
.workbenchPanel {
  height: 100%;
  min-height: 0;
  background: var(--el-bg-color);
}
</style>
