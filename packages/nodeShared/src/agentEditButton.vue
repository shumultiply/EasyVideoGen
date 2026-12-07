<template>
  <el-button
    v-if="handler"
    class="agentEditButton"
    text
    size="small"
    :loading="pending"
    :disabled="disabled || pending"
    :icon="IconSparkles"
    title="打开此画布绑定的 Agent 会话，修改当前节点的实际最终 Prompt"
    aria-label="让 Agent 修改"
    @click.stop="requestEdit">
    让 Agent 修改
  </el-button>
</template>

<script setup lang="ts">
import { inject, ref } from "vue";
import { ElButton } from "element-plus";
import { IconSparkles } from "@tabler/icons-vue";

const props = defineProps<{ nodeId: string; disabled?: boolean }>();
// ACT: 入口只把节点交给画布绑定的主 Agent 会话；具体 mention、会话选择与草稿由宿主处理。
const handler = inject<((nodeId: string) => Promise<void>) | undefined>("askAgentAboutNode", undefined);
const pending = ref(false);

async function requestEdit() {
  if (!handler || pending.value) return;
  pending.value = true;
  try {
    await handler(props.nodeId);
  } finally {
    pending.value = false;
  }
}
</script>

<style scoped lang="scss">
.agentEditButton {
  height: 20px;
  margin: -2px 0 6px;
  padding: 0 4px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
</style>