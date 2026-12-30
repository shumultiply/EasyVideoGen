<template>
  <aside
    v-bind="$attrs"
    v-show="visible && !suspended"
    id="agentPanel"
    class="floatingAgent dockedAi"
    aria-label="AI 对话">
    <agent ref="agentRef" v-model="visible" />
  </aside>
</template>

<script setup lang="ts">
import { onBeforeUnmount, reactive, ref } from "vue";
import agent from "@/components/agent/index.vue";
const visible = defineModel<boolean>({ default: false });
const agentRef = ref<InstanceType<typeof agent>>();
/** ACT: 透传运行状态给工作区，退出项目前据此提示“会停止本轮”。 */
function isRunning() {
  return agentRef.value?.isRunning() ?? false;
}
defineExpose({ isRunning });
// ACT: 用显示开关隐藏，不用 v-if 卸载——卸载会触发 agent 的 onBeforeUnmount → stopProject()，
// 切到工作台会停掉画布主 Agent 正在跑的轮次。
withDefaults(defineProps<{ suspended?: boolean }>(), { suspended: false });
// ACT: 面板已改为停靠布局，不需要拖拽/缩放定位；保留显示开关、运行状态与视口尺寸同步。
const viewport = reactive({ width: window.innerWidth, height: window.innerHeight });

function resizeViewport() {
  viewport.width = window.innerWidth;
  viewport.height = window.innerHeight;
}

window.addEventListener("resize", resizeViewport);
onBeforeUnmount(() => {
  window.removeEventListener("resize", resizeViewport);
});
</script>

<style scoped lang="scss">
.floatingAgent.dockedAi {
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: auto;
  height: auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border: 0;
  border-left: 1px solid var(--evg-line, var(--el-border-color));
  border-radius: 0;
  background: var(--evg-surface, var(--el-bg-color-overlay));
  box-shadow: none;

  :deep(.agent) {
    flex: 1;
    height: auto;
    min-height: 0;
    border-radius: 0;
    background: transparent;
  }

  :deep(.agentMenu) {
    gap: 10px;
    cursor: default;
    height: 74px;
    padding: 18px 14px 0;
    box-sizing: border-box;
    align-items: center;
  }
}
</style>
