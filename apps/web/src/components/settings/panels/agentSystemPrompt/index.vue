<template>
  <div class="agentSystemPrompt">
    <section class="settingSection" aria-labelledby="systemPromptTitle">
      <div class="settingInfo">
        <h3 id="systemPromptTitle">Agent 系统提示词</h3>
        <p class="description">编辑 Agent 的基础指令，保存后下一条消息生效。留空使用默认提示词。</p>
      </div>
      <el-button :icon="IconEdit" @click="dialogVisible = true">编辑提示词</el-button>
    </section>
    <systemPromptDialog v-if="dialogVisible" v-model="dialogVisible" />
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { IconEdit } from "@tabler/icons-vue";
import systemPromptDialog from "./systemPromptDialog.vue";

const dialogVisible = ref(false);
</script>

<style lang="scss" scoped>
.agentSystemPrompt {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 0 4px 8px;

  .settingSection {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 24px;
    min-width: 0;

    .settingInfo {
      min-width: 0;

      h3 {
        margin: 0;
        color: var(--el-text-color-primary);
        font-size: 14px;
        font-weight: 600;
      }

      .description {
        margin: 6px 0 0;
        color: var(--el-text-color-secondary);
        font-size: 12px;
        line-height: 1.6;
      }
    }

    > .el-button { flex-shrink: 0; }
  }
}
</style>
