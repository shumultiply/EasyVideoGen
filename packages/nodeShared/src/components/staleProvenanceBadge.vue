<template>
  <el-tooltip placement="top" :trigger="['hover', 'focus']" :showArrow="false">
    <template #content>
      <div class="staleDetail">
        <div v-for="item in items" :key="item.nodeId" class="staleDetailLine">{{ item.label }} · {{ item.detail }}</div>
      </div>
    </template>
    <span class="staleChip" role="status" tabindex="0" aria-label="上游已更新，查看明细" @click.stop>上游已更新</span>
  </el-tooltip>
</template>

<script setup lang="ts">
import { ElTooltip } from "element-plus";
import type { StaleProvenanceInput } from "../useProvenanceStatus";

defineProps<{ items: StaleProvenanceInput[] }>();
</script>

<style scoped lang="scss">
.staleChip {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--el-color-warning-light-5);
  border-radius: var(--el-border-radius-base);
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: default;
}

.staleDetail {
  .staleDetailLine {
    max-width: 280px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
</style>
