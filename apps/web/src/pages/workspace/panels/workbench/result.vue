<template>
  <div class="workbenchResult">
    <div v-if="error" class="resultIssue" role="status">{{ error }}</div>
    <div v-else-if="!report" class="resultEmpty">还没有已发布的报告</div>
    <div v-else ref="content" class="reportBody" />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { markdownDom } from "@easyvideogen/node-text/markdownContent";

// ACT: 只渲染已发布的 report.md。首版禁用所有图片：正文是外部网页抓来的，
// 加载远程图片会向第三方泄露阅读行为，也不经过工作区路径校验。

const props = defineProps<{ report: string }>();

const content = ref<HTMLElement>();
const error = ref("");
let frame: number | undefined;

function clear() {
  if (frame !== undefined) cancelAnimationFrame(frame);
  frame = undefined;
  content.value?.replaceChildren();
}

watch([content, () => props.report], () => {
  if (frame !== undefined) cancelAnimationFrame(frame);
  const element = content.value;
  error.value = "";
  if (!element) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    if (content.value !== element) return;
    try {
      const dom = markdownDom(props.report);
      for (const image of dom.querySelectorAll("img")) image.remove();
      for (const checkbox of dom.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) checkbox.disabled = true;
      element.replaceChildren(...dom.childNodes);
    } catch (cause) {
      element.replaceChildren();
      error.value = cause instanceof Error ? cause.message : "报告渲染失败";
    }
  });
}, { immediate: true, flush: "post" });

onBeforeUnmount(clear);
</script>

<style scoped lang="scss">
.workbenchResult {
  height: 100%;
  overflow: auto;
  padding: 12px 16px;

  .resultIssue {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .resultEmpty {
    color: var(--el-text-color-secondary);
    font-size: 13px;
  }

  .reportBody {
    font-size: 14px;
    line-height: 1.8;
    overflow-wrap: anywhere;

    :deep(> :first-child) { margin-top: 0; }
    :deep(blockquote) {
      margin: 0 0 12px;
      padding: 8px 12px;
      border-left: 3px solid var(--el-color-primary);
      background: var(--el-fill-color-light);
      font-size: 12px;
      color: var(--el-text-color-regular);
    }
    :deep(h2) { font-size: 1.3em; margin: 1em 0 0.5em; }
    :deep(h3) { font-size: 1.1em; margin: 0.9em 0 0.4em; }
    :deep(ul), :deep(ol) { padding-left: 1.6em; }
    :deep(code) { font-size: 0.9em; }
  }
}
</style>