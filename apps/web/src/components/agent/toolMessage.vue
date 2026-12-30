<template>
  <component v-if="renderer" :is="renderer" :tool="tool" :directory="directory" :toolSessionId="toolSessionId" :active="isAskUser ? active : undefined" />
  <el-text v-if="rendererError" type="info">工具界面暂时不可用，可以在下方继续用文字说明。</el-text>
  <chat-reasoning v-model:collapsed="collapsed" class="messageReasoning toolCall" expandIconPlacement="left">
    <template #expandIcon><component :is="collapsed ? IconChevronRight : IconChevronDown" :size="14" aria-hidden="true" /></template>
    <template #header>
      <span class="toolHeader" :data-status="phase">
        <icon-tool :size="14" />
        <span class="toolName">{{ toolNameLabel }}</span>
        <span v-if="actionSummary" class="toolAction">{{ actionSummary }}</span>
        <span class="toolState">{{ phaseLabel }}{{ countLabel }}</span>
      </span>
    </template>
    <div v-if="!collapsed" class="toolDetails">
      <p v-if="detailText" class="toolSummary" :class="{ toolAttention: phase === 'warning' }">{{ detailText }}</p>
      <p v-if="suggestion" class="toolSuggestion">{{ suggestion }}</p>
      <p v-if="correctionCount" class="toolGroupHint">自动纠正 {{ correctionCount }} 次。</p>
      <p v-else-if="attemptList.length > 1 && phase === 'failed'" class="toolGroupHint">已尝试 {{ attemptList.length }} 次，可以调整后再试。</p>
      <p v-else-if="(count ?? 0) > 1 && phase === 'success'" class="toolGroupHint">已合并 {{ count }} 次相同操作。</p>
      <details v-if="rendererError" class="technicalDetails">
        <summary>工具界面诊断详情</summary>
        <pre class="toolData toolPlain" tabindex="0" aria-label="工具界面诊断详情">{{ rendererError }}</pre>
      </details>
      <details class="technicalDetails">
        <summary>技术详情（原始参数与结果）</summary>
        <div v-for="attempt in formattedAttempts" :key="attempt.key" class="technicalAttempt">
          <div class="technicalAttemptHeader">
            <span>{{ attempt.title }}</span>
            <span class="technicalStatus" :data-status="attempt.status">{{ attempt.statusLabel }}</span>
          </div>
          <template v-if="attempt.args">
            <span class="toolLabel">参数</span>
            <pre class="toolData toolPlain" tabindex="0" aria-label="工具参数">{{ attempt.args }}</pre>
          </template>
          <template v-if="attempt.result">
            <span class="toolLabel">结果</span>
            <pre class="toolData toolPlain" :class="{ toolError: attempt.status === 'failed' }" tabindex="0" aria-label="工具结果">{{ attempt.result }}</pre>
          </template>
        </div>
      </details>
    </div>
  </chat-reasoning>
</template>

<script setup lang="ts">
import { computed, onErrorCaptured, ref, shallowRef, watch, type Component } from "vue";
import { getCachedToolComponent, loadToolComponent } from "@easyvideogen/tools-scaffold/client";
import { IconChevronDown, IconChevronRight, IconTool } from "@tabler/icons-vue";
import chatReasoning from "@tdesign-vue-next/chat/es/chat-reasoning";
import type { AgentToolCall } from "@easyvideogen/server/agent/types";
import { mediaQualityWarningPattern, mediaToolNames, toolOutcome, type ToolOutcome } from "./toolOutcome";
import { describeNodeError, type NodeErrorKind } from "@easyvideogen/node-shared/nodeErrorAdvice";

const { tool, directory, toolSessionId, count, attempts, active } = defineProps<{ tool: AgentToolCall; directory?: string; toolSessionId?: string; count?: number; attempts?: AgentToolCall[]; active?: boolean }>();
const renderer = shallowRef<Component>();
const rendererError = ref("");
watch(() => [tool.name, tool.question?.callId] as const, async ([name, callId], previous, onCleanup) => {
  let alive = true;
  onCleanup(() => { alive = false; });
  const componentName = callId ? "askUser" : name;
  const previousComponentName = previous?.[1] ? "askUser" : previous?.[0];
  if (componentName !== previousComponentName) renderer.value = componentName === "subAgent" ? undefined : getCachedToolComponent(componentName);
  rendererError.value = "";
  if (componentName === "subAgent") return;
  const initialRenderer = renderer.value;
  try {
    const component = await loadToolComponent(componentName);
    if (alive && (!rendererError.value || component !== initialRenderer)) {
      renderer.value = component;
      rendererError.value = "";
      if (!component && tool.status === "running" && tool.question?.callId) rendererError.value = "该工具未提供可用的交互组件";
    }
  } catch (error) {
    if (alive) {
      renderer.value = undefined;
      rendererError.value = error instanceof Error ? error.message : String(error);
    }
  }
}, { immediate: true });
onErrorCaptured(error => {
  if (!renderer.value) return;
  renderer.value = undefined;
  rendererError.value = error.message;
  return false;
});
const collapsed = defineModel<boolean>("collapsed", { default: true });
type ToolPhase = "processing" | "success" | "warning" | "partial" | "pending" | "failed" | "stopped" | "waiting" | "canceled" | "unknown" | "blocked";
const phaseLabels: Record<ToolPhase, string> = {
  processing: "正在处理",
  success: "已完成",
  warning: "已完成 · 需要注意",
  partial: "部分完成",
  pending: "仍在生成",
  failed: "需要调整",
  stopped: "已停止",
  waiting: "等待确认",
  canceled: "已取消",
  unknown: "状态待核对",
  blocked: "需要调整",
};
const toolNameLabels: Record<string, string> = {
  askUser: "确认信息",
  nodeTools: "画布操作",
  generateImage: "生成图片",
  generateVideo: "生成视频",
  generateMediaBatch: "批量生成",
  shotPlanCheck: "检查镜头计划",
  web_search: "联网搜索",
  listMediaModels: "查询可用模型",
  subAgent: "子任务",
};
type AttemptOutcome = ToolOutcome;
const attemptStatusLabels: Record<AttemptOutcome, string> = {
  success: "成功", partial: "部分完成", pending: "仍在生成", failed: "未完成", running: "进行中", interrupted: "已停止",
  waiting: "等待确认", canceled: "已取消", unknown: "状态待核对", blocked: "未开始",
};
const warningPattern = /(?:提示|警告|质量提示)[：:]/;
const isAskUser = computed(() => tool.name === "askUser");
const isMediaTool = computed(() => mediaToolNames.has(tool.name));
const attemptList = computed(() => attempts?.length ? attempts : [tool]);
const latestResultText = computed(() => {
  if (!isMediaTool.value) return "";
  const mediaAttempt = [...attemptList.value].reverse().find(attempt => mediaToolNames.has(attempt.name));
  return mediaAttempt?.result ?? "";
});
const mediaReason = computed(() => {
  if (!isMediaTool.value) return undefined;
  return [...attemptList.value].reverse().find(attempt => mediaToolNames.has(attempt.name))?.media?.reason;
});
const reviewItems = computed(() => {
  const warnings = latestResultText.value
    .split("\n")
    .filter(line => mediaQualityWarningPattern.test(line))
    .join(" ");
  if (!warnings) return [];
  const items: string[] = [];
  if (/画面|画幅|比例|分辨率|宽高|DAR|SAR|黑帧|构图|像素|留边/i.test(warnings)) items.push("画面与画幅");
  if (/声音|音频|音轨|静音|音量|爆音|噪声|声道/i.test(warnings)) items.push("声音");
  if (/时长|秒|duration|帧/i.test(warnings)) items.push("时长");
  return items.length ? items : ["生成结果"];
});
const outcomes = computed(() => attemptList.value.map(attemptOutcome));
const latestAttempt = computed(() => attemptList.value.at(-1));
const latestOutcome = computed(() => outcomes.value.at(-1));
// ACT: 批量工具本地停止后仍正常返回 results，只有结构化 reason 能区分“未提交”和“已提交后停止”。
const mediaInterrupted = computed(() => isMediaTool.value && latestAttempt.value?.media?.reason === "interrupted");
const phase = computed<ToolPhase>(() => {
  if (latestOutcome.value === "success") {
    const result = latestAttempt.value?.result ?? "";
    const warning = isMediaTool.value ? mediaQualityWarningPattern.test(result) : warningPattern.test(result);
    return warning ? "warning" : "success";
  }
  if (latestOutcome.value === "partial") return "partial";
  if (latestOutcome.value === "pending") return "pending";
  if (latestOutcome.value === "waiting") return "waiting";
  // ACT: 已提交后停止与未提交前取消都归为 canceled；主状态必须按真实停止原因区分，不能只改详情。
  if (latestOutcome.value === "canceled") return mediaInterrupted.value ? "stopped" : "canceled";
  if (latestOutcome.value === "unknown") return "unknown";
  if (latestOutcome.value === "blocked") return "blocked";
  if (latestOutcome.value === "interrupted") return "stopped";
  if (latestOutcome.value === "running") return active ? "processing" : "stopped";
  return "failed";
});
const toolNameLabel = computed(() => toolNameLabels[tool.name] ?? tool.name ?? "工具调用");
// ACT: 折叠时只显示「浏览器 · 操作完成」，看不出这一步在做什么；补上动作名，
// 连续多次浏览也能一眼看出是滚动、读正文还是截图。
const actionLabels: Record<string, string> = {
  open: "打开网页", navigate: "访问网页", snapshot: "读取页面结构", read: "读取正文", hover: "悬停",
  click: "点击", type: "填写", pressKey: "按键", scroll: "滚动", screenshot: "截图",
  tabs: "查看标签页", newTab: "新建标签页", selectTab: "切换标签页", closeTab: "关闭标签页", close: "关闭浏览器",
};
const actionSummary = computed(() => {
  const action = tool.args?.action;
  return typeof action === "string" ? actionLabels[action] ?? "" : "";
});
const phaseLabel = computed(() => {
  if (isMediaTool.value) {
    if (phase.value === "warning") return "已生成，待复核";
    if (phase.value === "success") return "已生成";
    if (phase.value === "partial") return "部分生成，待处理";
    if (phase.value === "pending") return "仍在生成";
    if (phase.value === "waiting") return "等待确认";
    if (phase.value === "canceled") return "已取消";
    if (phase.value === "unknown") return "状态待核对";
    if (phase.value === "blocked") return "需要调整";
    if (phase.value === "stopped") return "已停止";
    if (phase.value === "failed") return "需要调整";
    return phase.value === "processing" ? "正在处理" : phaseLabels[phase.value];
  }
  if (phase.value !== "processing") return phaseLabels[phase.value];
  if (!isAskUser.value) return "正在处理";
  return tool.question?.callId ? "等待回答" : "正在整理";
});
const correctionCount = computed(() => {
  if (latestOutcome.value !== "success" && latestOutcome.value !== "partial") return 0;
  return outcomes.value.slice(0, -1).filter(outcome => outcome === "failed").length;
});
const countLabel = computed(() => (count ?? 0) > 1 && !correctionCount.value && ["success", "warning", "partial"].includes(phase.value) ? ` ×${count}` : "");
// ACT: 失败卡只给「发生了什么 + 下一步」；原始异常/堆栈只留在技术详情里，归因由共享分类决定。
const failureDetailByKind: Partial<Record<NodeErrorKind, string>> = {
  cancelled: "操作已取消。",
  userStopped: "本轮制作已停止。",
  autoModeOff: "自动模式已关闭。",
  authorizationChanged: "本轮自动授权已失效。",
  referenceIdentityConflict: "参考图身份冲突。",
  contentVersionQuota: "素材版本名额已满。",
  productionQuota: "本次制作的提交额度已触发限制。",
  pendingUserInput: "有新的用户输入尚未处理。",
  exportBlocked: "本次导出被阻止。",
  runtimeStateChanged: "运行状态或执行端已变化。",
  orderStatusUnknown: "任务结果需要核对。",
  security: "下载地址被安全策略拦截。",
  storage: "本地存储读写失败。",
  contentRejected: "内容没有通过安全审核。",
  providerAuth: "供应商鉴权或额度不足。",
  providerQuota: "供应商额度不足。",
  rateLimited: "请求被供应商限流。",
  modelUnavailable: "所选模型不可用。",
  fileTooLarge: "文件大小超过上限。",
  timeout: "等待供应商响应超时。",
  network: "网络连接异常。",
  contract: "请求参数或配置不符合约定。",
  internal: "程序内部出错。",
  provider: "供应商处理失败。",
  businessBlocked: "当前操作被业务前置条件阻止。",
  unknown: "这一步没有完成。",
};
const latestFailedText = computed(() => {
  const failed = [...attemptList.value].reverse().find(attempt => attemptOutcome(attempt) === "failed");
  return (failed?.result ?? latestResultText.value ?? "").trim();
});
const failureAdvice = computed(() => (phase.value === "failed" && !isAskUser.value ? describeNodeError(latestFailedText.value || "工具执行失败") : undefined));
const failureHint = computed(() => {
  if (isAskUser.value) return { detail: "需要补充。", suggestion: "可以直接在下方继续说明，或让我重新整理一次。" };
  const advice = failureAdvice.value;
  if (!advice) return { detail: "这一步没有完成。", suggestion: "请查看技术详情后再决定下一步。" };
  return { detail: failureDetailByKind[advice.kind] ?? "这一步没有完成。", suggestion: advice.hint };
});
const detailText = computed(() => {
  if (phase.value === "processing") return "";
  if (isMediaTool.value) {
    if (phase.value === "warning") return `内容已生成，采用前请检查${reviewItems.value.join("、")}。`;
    if (phase.value === "partial") return mediaInterrupted.value ? "部分条目已生成；停止时仍有条目等待完成，供应商侧可能已经受理。" : "部分条目已生成，其他条目还需要处理。";
    if (phase.value === "pending") return "还有条目仍在生成，结果会显示在任务中心。";
    if (phase.value === "waiting") return "预算确认尚未完成，本次没有提交生成。";
    if (phase.value === "canceled") return mediaInterrupted.value ? "已停止本地等待；供应商侧任务可能仍在执行。" : "已取消，本次没有提交新的生成。";
    if (phase.value === "unknown") return mediaReason.value === "contextIrUnknown"
      ? "ContextIR 状态不明：本次没有提交视频；ContextIR 可能已单独计费，请先核对供应商后台，避免重复提交。"
      : "供应商可能已经受理任务；请先在任务中心核对产物，避免重复生成。";
    if (phase.value === "blocked") return "预算或方案限制阻止了本次生成，没有提交供应商任务。";
    if (phase.value === "stopped") return "已停止本地等待；供应商侧任务可能仍在执行。";
    if (phase.value === "failed") return mediaInterrupted.value ? "已停止本地等待；供应商侧可能仍有条目在执行。" : failureHint.value.detail;
    return "";
  }
  if (phase.value === "warning") return "已完成，但结果中有需要留意的提示。";
  if (phase.value === "partial") return "部分结果需要调整。";
  if (phase.value === "failed") return failureHint.value.detail;
  if (phase.value === "stopped") return "已停止。";
  return "";
});
const suggestion = computed(() => {
  if (isMediaTool.value) {
    if (phase.value === "warning") return `复核${reviewItems.value.join("、")}后再采用。`;
    if (phase.value === "partial") return mediaInterrupted.value ? "先核对任务中心；需要继续时从输入框说明。" : "可在输入框说明要补做的条目，继续未完成部分。";
    if (phase.value === "pending") return "可在任务中心查看进度，不要重复提交。";
    if (phase.value === "waiting") return "请在确认框中选择后继续。";
    if (phase.value === "canceled") return mediaInterrupted.value ? "先核对任务中心；需要继续时从输入框说明。" : "";
    if (phase.value === "unknown") return mediaReason.value === "contextIrUnknown"
      ? "先核对供应商后台，不要重复提交。"
      : "先核对任务中心，不要重复提交。";
    if (phase.value === "blocked") return "预算或方案满足后可从输入框重新发起。";
    if (phase.value === "stopped") return "先核对任务中心；需要继续时从输入框说明。";
    if (phase.value === "failed") return mediaInterrupted.value ? "先核对任务中心；需要继续时从输入框说明。" : failureHint.value.suggestion;
    return "";
  }
  if (phase.value === "partial") return "可在输入框说明要补做的条目，继续未完成部分。";
  if (phase.value === "failed") return failureHint.value.suggestion;
  if (phase.value === "stopped") return "需要时可从输入框重新发起这一步。";
  return "";
});
const formattedAttempts = computed(() => attemptList.value.map((attempt, index) => {
  const outcome = attemptOutcome(attempt);
  return {
    key: `${attempt.id}:${index}`,
    title: attemptList.value.length > 1 ? `第 ${index + 1} 次` : "本次调用",
    status: outcome,
    statusLabel: outcome === "canceled" && attempt.media?.reason === "interrupted" ? "已停止" : attemptStatusLabels[outcome],
    args: formatToolContent(attempt.args),
    result: formatToolContent(attempt.result),
  };
}));

function attemptOutcome(attempt: AgentToolCall): AttemptOutcome {
  return toolOutcome(attempt);
}

// ACT: 用户默认只看到中性状态；原始 Zod/JSON/节点 ID 留在折叠的技术详情里，不删除也不改写。
function formatToolContent(value: unknown) {
  if (value === undefined) return;
  try {
    return JSON.stringify(typeof value === "string" ? JSON.parse(value) : value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}
</script>

<style scoped lang="scss">
.toolCall {
  min-width: 0;
  :deep(.t-collapse-panel__icon) { color: var(--el-text-color-secondary); }

  .toolHeader {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    color: var(--el-text-color-secondary);

    .toolName {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .toolAction {
      flex-shrink: 0;
      font-size: 12px;
    }

    .toolState {
      flex-shrink: 0;
      font-size: 12px;
    }

    &[data-status="failed"] .toolState { color: var(--el-text-color-secondary); }
    &[data-status="warning"] .toolState { color: var(--el-color-warning-dark-2); }
    &[data-status="partial"] .toolState { color: var(--el-color-warning-dark-2); }
    &[data-status="pending"] .toolState { color: var(--el-color-warning-dark-2); }
    &[data-status="processing"] .toolState { color: var(--el-color-primary); }
  }

  .toolDetails {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    font-size: 12px;

    .toolSummary,
    .toolSuggestion,
    .toolGroupHint {
      margin: 0;
      line-height: 1.6;
    }

    .toolSummary { color: var(--el-text-color-regular); }
    .toolSuggestion { color: var(--el-text-color-secondary); }
    .toolAttention { color: var(--el-color-warning-dark-2); }
    .toolGroupHint { color: var(--el-text-color-placeholder); }

    .technicalDetails {
      margin-top: 2px;
      color: var(--el-text-color-secondary);

      summary {
        cursor: pointer;
      }
    }

    .technicalAttempt {
      padding-top: 8px;
      margin-top: 8px;
      border-top: 1px solid var(--el-border-color-lighter);
    }

    .technicalAttemptHeader {
      display: flex;
      align-items: center;
      gap: 8px;

      .technicalStatus {
        color: var(--el-text-color-placeholder);

        &[data-status="success"] { color: var(--el-color-success); }
        &[data-status="partial"] { color: var(--el-color-warning-dark-2); }
        &[data-status="failed"] { color: var(--el-text-color-secondary); }
        &[data-status="running"] { color: var(--el-color-warning-dark-2); }
      }
    }

    .toolLabel {
      display: flex;
      align-items: center;
      justify-content: space-between;
      color: var(--el-text-color-secondary);
    }

    .toolData {
      margin: 0 0 6px;
      font-size: 12px;
      line-height: 1.5;

      &.toolPlain {
        min-width: 0;
        max-width: 100%;
        max-height: 240px;
        padding: 12px;
        overflow: auto;
        overscroll-behavior: contain;
        white-space: pre;
        overflow-wrap: normal;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        color: var(--el-text-color-primary);
        background: var(--el-fill-color-light);
        border: 1px solid var(--el-border-color-lighter);
        border-radius: var(--ui-radius);

        &.toolError { border-color: var(--el-border-color-light); }
      }
    }
  }
}
</style>
