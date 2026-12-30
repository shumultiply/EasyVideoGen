<template>
  <el-card class="questionCard" shadow="never" @keydown.stop @keyup.stop>
    <div class="questionHeader">
      <icon-message-question :size="18" />
      <span class="questionTitle">{{ title }}</span>
      <span v-if="waiting && remainingText" class="countdownText" role="status">{{ remainingText }}</span>
      <el-tag size="small" :type="answer && !skipped ? 'success' : 'info'">{{ statusText }}</el-tag>
    </div>
    <template v-if="organizing">
      <p class="questionText">正在整理需要确认的内容…</p>
    </template>
    <template v-else-if="stopped">
      <p class="questionText">这次确认已停止。</p>
    </template>
    <template v-else-if="unfinished">
      <p class="questionText">需要补充。</p>
      <p class="questionHint">可以直接在下方继续说明，或让我重新整理一次。</p>
      <details v-if="tool.result" class="technicalDetails">
        <summary>技术详情</summary>
        <pre class="errorText">{{ tool.result }}</pre>
      </details>
    </template>
    <p v-else-if="question" class="questionText">{{ question }}</p>
    <p v-if="waiting && impact" class="impactText" role="note">{{ impact }}</p>
    <template v-if="waiting">
      <form-create v-if="formRules.length" v-model="formValues" v-model:api="formApi" :rule="formRules" :option="formOptions" />
      <template v-else-if="confirmMode">
        <p class="confirmHint">确认后按上方影响范围执行；取消只结束本次确认，不继续生成。</p>
        <template v-if="supplementMode">
          <p class="supplementLabel">补充（选填）</p>
          <el-input
            v-model="supplement"
            class="supplementField"
            type="textarea"
            :autosize="{ minRows: 2, maxRows: 6 }"
            :disabled="submitting"
            :maxlength="8000"
            placeholder="填写修改意见后点「提交补充」，我会先修改最终 Prompt 再重新确认；补充不为空时不能直接确认"
            aria-label="补充修改意见" />
        </template>
      </template>
      <template v-else>
        <el-radio-group v-if="options.length" v-model="selected" class="questionOptions" :disabled="submitting" :aria-label="question">
          <el-radio v-for="option in options" :key="option.value" :value="option.value" border>
            <span class="optionText">{{ option.label }}</span>
            <span v-if="isRecommended(option)" class="optionRecommended">推荐</span>
            <span v-if="option.description" class="optionDescription">{{ option.description }}</span>
          </el-radio>
          <el-radio value="" border>自行填写</el-radio>
        </el-radio-group>
        <el-input
          v-model="text"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 6 }"
          :disabled="submitting"
          :maxlength="8000"
          :placeholder="options.length ? '也可以直接回答或补充说明' : '输入你的回答'"
          aria-label="回答问题" />
        <el-text v-if="draftAnswer.length > 8000" type="info">回答（含选项）不能超过 8000 字</el-text>
      </template>
      <div v-if="confirmMode" class="questionActions">
        <!-- ACT: confirm 用明确确认/取消，不渲染选项 radio；只有 confirmed=true 才算授权。 -->
        <el-button type="primary" plain :loading="submitting" :disabled="!canRespond || (supplementMode && !!supplement.trim())" @click="submitConfirm(true)">确认</el-button>
        <el-button v-if="supplementMode" :loading="submitting" :disabled="!canRespond || !supplement.trim()" @click="submitSupplement">提交补充</el-button>
        <el-button :loading="submitting" :disabled="!canRespond || submitting" @click="submitConfirm(false)">取消</el-button>
      </div>
      <div v-else class="questionActions">
        <el-button type="primary" :loading="submitting" :disabled="!canRespond || (formRules.length ? !formApi : !draftAnswer || draftAnswer.length > 8000)" @click="submitAnswer(false)">
          提交回答
        </el-button>
        <el-button :loading="submitting" :disabled="!canRespond || submitting" @click="submitAnswer(true)">跳过</el-button>
      </div>
      <p v-if="submitHint" class="questionHint" role="status">{{ submitHint }}</p>
      <div v-if="submitError" class="submitIssue">
        <span role="status">{{ submitErrorSummary }}</span>
        <details class="technicalDetails">
          <summary>技术详情</summary>
          <pre class="errorText">{{ submitError }}</pre>
        </details>
      </div>
    </template>
    <template v-else-if="forceClosed">
      <p class="questionText">这次确认已结束，不用再提交。</p>
      <div v-if="submitError" class="submitIssue">
        <span role="status">{{ submitErrorSummary }}</span>
        <details class="technicalDetails">
          <summary>技术详情</summary>
          <pre class="errorText">{{ submitError }}</pre>
        </details>
      </div>
    </template>
    <template v-else>
      <el-radio-group v-if="options.length" :model-value="displaySelection" class="questionOptions" disabled :aria-label="question">
        <el-radio v-for="option in options" :key="option.value" :value="option.value" border>
          <span class="optionText">{{ option.label }}</span>
          <span v-if="isRecommended(option)" class="optionRecommended">推荐</span>
          <span v-if="option.description" class="optionDescription">{{ option.description }}</span>
        </el-radio>
      </el-radio-group>
      <p v-if="displayAnswer" class="answerText">{{ displayAnswer }}</p>
    </template>
  </el-card>
</template>

<script lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import axios from "axios";
import formCreate, { type Api, type Options, type Rule } from "@form-create/element-ui";
import {
  ElCard, ElTag, ElButton, ElText,
  ElForm, ElFormItem, ElRow, ElCol,
  ElInput, ElInputNumber, ElSwitch, ElSelect,
  ElOption, ElCheckbox, ElCheckboxGroup, ElRadio, ElRadioGroup,
} from "element-plus";
import "element-plus/es/components/base/style/css";
import "element-plus/es/components/card/style/css";
import "element-plus/es/components/tag/style/css";
import "element-plus/es/components/button/style/css";
import "element-plus/es/components/text/style/css";
import "element-plus/es/components/form/style/css";
import "element-plus/es/components/form-item/style/css";
import "element-plus/es/components/row/style/css";
import "element-plus/es/components/col/style/css";
import "element-plus/es/components/input/style/css";
import "element-plus/es/components/input-number/style/css";
import "element-plus/es/components/switch/style/css";
import "element-plus/es/components/select/style/css";
import "element-plus/es/components/option/style/css";
import "element-plus/es/components/checkbox/style/css";
import "element-plus/es/components/checkbox-group/style/css";
import "element-plus/es/components/radio/style/css";
import "element-plus/es/components/radio-group/style/css";
import { IconMessageQuestion } from "@tabler/icons-vue";
import type { AskUserOption, ToolCall } from "@easyvideogen/tools-scaffold/runtime";

for (const component of [
  ElForm, ElFormItem, ElRow, ElCol, ElInput, ElInputNumber, ElSwitch,
  ElSelect, ElOption, ElCheckbox, ElCheckboxGroup, ElRadio, ElRadioGroup,
]) formCreate.component(component);
</script>

<script setup lang="ts">
const props = defineProps<{ tool: ToolCall; directory?: string; toolSessionId?: string; active?: boolean }>();
const title = computed(() => props.tool.question?.title || (typeof props.tool.args?.title === "string" ? props.tool.args.title.trim() : "") || "请确认");
const selected = ref("");
const text = ref("");
const supplement = ref("");
const submitting = ref(false);
const submitError = ref("");
// ACT: 服务端已结算但前端工具状态尚未刷新时，本地强制结束等待，避免按钮反复点却无变化。
const forceClosed = ref(false);
const submittedAnswer = ref("");
const submittedSkipped = ref(false);
const submittedConfirmed = ref(false);
const submittedSupplement = ref(false);
const formApi = shallowRef<Api>();
const formValues = ref<Record<string, unknown>>({});
const formOptions = computed<Options>(() => ({ form: { labelPosition: "top", disabled: submitting.value }, submitBtn: false, resetBtn: false }));
const formRules = computed<Rule[]>(() => (props.tool.question?.fields ?? []).map(field => ({
  type: field.type === "textarea" ? "input" : field.type,
  field: field.field,
  title: field.title,
  value: field.type === "checkbox" ? [] : field.type === "switch" ? false : field.type === "inputNumber" ? undefined : "",
  props: {
    placeholder: field.placeholder,
    ...(field.type === "textarea" ? { type: "textarea", autosize: { minRows: 2, maxRows: 6 } } : {}),
    ...(["input", "textarea"].includes(field.type) ? { maxlength: 8000 } : {}),
    ...(field.type === "select" ? { clearable: true } : {}),
  },
  options: field.options?.map(value => ({ label: value, value })),
  validate: field.required ? [{
    required: true,
    type: field.type === "checkbox" ? "array" : field.type === "inputNumber" ? "number" : field.type === "switch" ? "boolean" : "string",
    message: `请填写${field.title}`,
    ...(field.type === "checkbox" ? { min: 1 } : {}),
    ...(["input", "textarea"].includes(field.type) ? { whitespace: true } : {}),
  }] : [],
})));
const question = computed(() => props.tool.question?.question ?? (typeof props.tool.args?.question === "string" ? props.tool.args.question : ""));
// 选项兼容旧字符串数组与 {value,label,description} 对象，统一按 value 去重。
const options = computed<AskUserOption[]>(() => {
  const values: unknown = props.tool.question?.options ?? props.tool.args?.options;
  if (!Array.isArray(values)) return [];
  const result: AskUserOption[] = [];
  const seen = new Set<string>();
  for (const value of values as (string | AskUserOption)[]) {
    const option = typeof value === "string" ? { value, label: value } : value;
    if (!option || typeof option.value !== "string" || typeof option.label !== "string") continue;
    const optionValue = option.value.trim();
    if (!optionValue || seen.has(optionValue)) continue;
    seen.add(optionValue);
    result.push({ value: optionValue, label: option.label, ...(option.description?.trim() ? { description: option.description.trim() } : {}) });
  }
  return result;
});
const impact = computed(() => props.tool.question?.impact ?? "");
// confirm 级呈现区分；question 事件缺 level 时（旧事件回放）回退读工具入参。
const confirmMode = computed(() => (props.tool.question?.level ?? props.tool.args?.level) === "confirm");
// ACT: 只有最终 Prompt 确认开启 freeText；ContextIR 授权等 confirm 卡不显示补充输入。
const supplementMode = computed(() => confirmMode.value && (props.tool.question?.freeText ?? props.tool.args?.freeText) === true);
// ACT: 推荐只复用 defaultValue 与 label，不新增额外字段；label 已写「推荐」时不重复渲染徽标。
const recommendedValue = computed(() => {
  const value = props.tool.question?.defaultValue ?? props.tool.args?.defaultValue;
  return typeof value === "string" ? value : undefined;
});
const isRecommended = (option: AskUserOption) => option.value === recommendedValue.value && !/(推荐|recommended)/i.test(option.label);
const canRespond = computed(() => !!props.tool.question?.callId && (!!props.toolSessionId || !!props.directory));
const clock = ref(Date.now());
let clockTimer: ReturnType<typeof setInterval> | undefined;
const remainingText = computed(() => {
  const deadline = props.tool.question?.deadline;
  if (!deadline) return "";
  const remaining = new Date(deadline).getTime() - clock.value;
  if (!Number.isFinite(remaining)) return "";
  if (remaining <= 0) return "已超时";
  const seconds = Math.ceil(remaining / 1000);
  return `剩余 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
});
const toolResult = computed(() => {
  if (props.tool.status !== "success" || !props.tool.result) return;
  try {
    return JSON.parse(props.tool.result) as { answer?: unknown; skipped?: boolean; confirmed?: boolean; delegatedToAgent?: boolean; supplement?: unknown; resolution?: { answered?: boolean; value?: unknown; by?: string } };
  } catch { return; }
});
const skipped = computed(() => submittedSkipped.value || toolResult.value?.skipped === true);
const answer = computed(() => {
  if (submittedAnswer.value) return submittedAnswer.value;
  if (props.tool.status !== "success") return "";
  // ACT: 最终 Prompt 卡提交补充后，工具结果是带 supplement 的 blocked 快照，不能把整段 JSON 当回答展示；
  // 补充结果同时带 skipped，必须在早退前识别，否则回放会隐藏补充内容。
  if (typeof toolResult.value?.supplement === "string" && toolResult.value.supplement) {
    return `用户要求先按以下意见修改最终 Prompt，再重新确认：\n${toolResult.value.supplement}`;
  }
  // ACT: 超时、界面不可用、跳过、取消都是 answered=false；默认项只作预选，不能渲染成用户回答。
  if (toolResult.value?.resolution?.answered === false || toolResult.value?.skipped === true) return "";
  return typeof toolResult.value?.answer === "string" ? toolResult.value.answer : props.tool.result ?? "";
});
// ACT: 回放已回答/已跳过的选择题时保留只读选项；超时默认项 answered=false，不能被渲染成用户已选。
const displaySelection = computed(() => {
  if (toolResult.value?.resolution?.answered === false) return "";
  const raw = typeof toolResult.value?.answer === "string" ? toolResult.value.answer : "";
  const first = raw.split("\n")[0]?.trim() ?? "";
  return options.value.some(option => option.value === raw) ? raw : options.value.some(option => option.value === first) ? first : "";
});
const displayAnswer = computed(() => {
  const raw = answer.value;
  if (!raw) return "";
  const first = raw.split("\n")[0]?.trim() ?? "";
  const option = options.value.find(item => item.value === raw || item.value === first);
  if (!option) return raw;
  const extra = raw.slice(first.length).trim();
  return extra ? `${option.label}\n${extra}` : option.label;
});
const waiting = computed(() => !forceClosed.value && props.tool.status === "running" && !!props.tool.question?.callId && !answer.value);
// ACT: 参数校验未通过但回合仍在运行时，只提示正在整理；回合结束后才给出一次中性的「需要补充」提示。
const organizing = computed(() => !!props.active && !props.tool.question?.callId && (props.tool.status === "running" || props.tool.status === "error"));
const stopped = computed(() => props.tool.status === "interrupted");
// ACT: 等待用户确认时 run 会暂停，active 可能为 false；此时仍必须展示真实问题/最终 Prompt，不能误判为“需要补充”。
const unfinished = computed(() => !props.active && !waiting.value && !stopped.value && props.tool.status !== "success" && !forceClosed.value);
const submitErrorSummary = computed(() => {
  if (!submitError.value) return "";
  if (forceClosed.value || /提问不存在或已结束|提问所属对话已结束/.test(submitError.value)) {
    return "这次确认已在服务端结束，不用再点提交。";
  }
  return "提交没有完成，请重试。";
});
watch(waiting, active => {
  clearInterval(clockTimer);
  clockTimer = undefined;
  if (!active) return;
  clock.value = Date.now();
  clockTimer = setInterval(() => { clock.value = Date.now(); }, 1000);
}, { immediate: true });
onBeforeUnmount(() => clearInterval(clockTimer));
const draftAnswer = computed(() => [selected.value, text.value.trim()].filter(Boolean).join("\n"));
const submitHint = computed(() => {
  if (!waiting.value || submitting.value || confirmMode.value) return "";
  if (!canRespond.value) return "当前无法提交：工作区未就绪。";
  if (formRules.value.length) return formApi.value ? "" : "表单还在加载，请稍后再试。";
  if (!draftAnswer.value) return "请先选择选项或填写回答；也可以点「跳过」。";
  if (draftAnswer.value.length > 8000) return "回答（含选项）不能超过 8000 字。";
  return "";
});
// ACT: callId 变化时重置本地结束态；ack 仍只在真正等待回答时发送，避免已结束提问被重新打开。
watch(() => props.tool.question?.callId, (callId, previousCallId) => {
  if (!callId || callId === previousCallId) return;
  submitError.value = "";
  forceClosed.value = false;
  supplement.value = "";
  // choice 级默认项预选；旧字符串选项没有 defaultValue，行为不变。
  const defaultValue = props.tool.question?.defaultValue;
  if (defaultValue !== undefined && options.value.some(option => option.value === defaultValue)) selected.value = defaultValue;
}, { immediate: true });
watch(() => waiting.value ? props.tool.question?.callId : undefined, callId => {
  if (!callId || (!props.toolSessionId && !props.directory)) return;
  void axios.post(props.toolSessionId ? "/api/singleAgent/answer" : "/api/agent/answer", {
    ...(props.toolSessionId ? { sessionId: props.toolSessionId } : { directory: props.directory }),
    callId,
    acknowledged: true,
  }, { headers: { "x-easyvideogen-workspace": "1" } }).catch(() => {});
}, { immediate: true });
const statusText = computed(() => {
  if (organizing.value) return "正在整理";
  if (forceClosed.value) return "已结束";
  if (unfinished.value) return "需要补充";
  // ACT: 无人值守交还主 Agent 自主决定是正常结果，不是用户回答，也不是“未完成/失败”。
  if (toolResult.value?.delegatedToAgent === true) return "已交主 Agent 决定";
  // ACT: 无人值守自动结果必须与用户回答区分，审计口径只认服务端生成的 by=auto。
  if (toolResult.value?.resolution?.by === "auto") {
    if (toolResult.value.resolution.answered === false) return "无人值守未完成";
    return toolResult.value.confirmed === true ? "自动确认" : "自动选择";
  }
  if (submittedConfirmed.value || toolResult.value?.confirmed === true) return "已确认";
  if (submittedSupplement.value || toolResult.value?.resolution?.value === "supplement") return "已提交补充";
  if (typeof toolResult.value?.supplement === "string" && toolResult.value.supplement) return "已提交补充";
  if (skipped.value) return confirmMode.value ? "已取消" : "已跳过";
  if (answer.value) return "已回答";
  if (stopped.value) return "已停止";
  return waiting.value ? "等待回答" : "提问记录";
});

function readSubmitError(error: unknown, fallback: string) {
  if (axios.isAxiosError(error)) {
    const message = error.response?.data?.message || error.message;
    return typeof message === "string" && message.trim() ? message : fallback;
  }
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function isEndedQuestionError(error: unknown, message: string) {
  if (/提问不存在或已结束|提问所属对话已结束/.test(message)) return true;
  return axios.isAxiosError(error) && error.response?.status === 404;
}

function closeEndedQuestion(message: string) {
  forceClosed.value = true;
  submittedSkipped.value = true;
  submitError.value = message;
}

function guardRespond(callId: string | undefined) {
  if (!waiting.value || submitting.value) return false;
  if (!callId || !canRespond.value) {
    submitError.value = !callId ? "提问标识缺失，无法提交" : "当前工作区不可用，无法提交回答";
    return false;
  }
  return true;
}

async function submitConfirm(confirmed: boolean) {
  const callId = props.tool.question?.callId;
  if (!guardRespond(callId)) return;
  // ACT: 补充不为空时必须先提交补充，不能直接按旧 Prompt 确认放行。
  if (confirmed && supplementMode.value && supplement.value.trim()) {
    submitError.value = "已填写补充意见时，请先点「提交补充」，不能直接确认。";
    return;
  }
  submitting.value = true;
  submitError.value = "";
  try {
    const response = await axios.post(props.toolSessionId ? "/api/singleAgent/answer" : "/api/agent/answer", {
      ...(props.toolSessionId ? { sessionId: props.toolSessionId } : { directory: props.directory }),
      callId,
      confirmed,
    }, { headers: { "x-easyvideogen-workspace": "1" } });
    if (response.data.code !== 200) throw new Error(response.data.message || "提交回答没有完成");
    submittedAnswer.value = typeof response.data.data.answer === "string" ? response.data.data.answer : confirmed ? "确认" : "取消";
    submittedSkipped.value = response.data.data.skipped === true;
    submittedConfirmed.value = response.data.data.confirmed === true;
  } catch (error) {
    const message = readSubmitError(error, "提交回答没有完成");
    if (isEndedQuestionError(error, message)) closeEndedQuestion(message);
    else submitError.value = message;
    console.warn("提交确认没有完成", error);
  } finally {
    submitting.value = false;
  }
}

async function submitSupplement() {
  const callId = props.tool.question?.callId;
  const value = supplement.value.trim();
  if (!guardRespond(callId)) return;
  if (!value) {
    submitError.value = "请先填写补充意见。";
    return;
  }
  submitting.value = true;
  submitError.value = "";
  try {
    const response = await axios.post(props.toolSessionId ? "/api/singleAgent/answer" : "/api/agent/answer", {
      ...(props.toolSessionId ? { sessionId: props.toolSessionId } : { directory: props.directory }),
      callId,
      supplement: value,
    }, { headers: { "x-easyvideogen-workspace": "1" } });
    if (response.data.code !== 200) throw new Error(response.data.message || "提交补充没有完成");
    submittedAnswer.value = typeof response.data.data.answer === "string" ? response.data.data.answer : value;
    submittedSkipped.value = true;
    submittedSupplement.value = true;
  } catch (error) {
    const message = readSubmitError(error, "提交补充没有完成");
    if (isEndedQuestionError(error, message)) closeEndedQuestion(message);
    else submitError.value = message;
    console.warn("提交补充没有完成", error);
  } finally {
    submitting.value = false;
  }
}

async function submitAnswer(skip: boolean) {
  const callId = props.tool.question?.callId;
  const value = draftAnswer.value;
  if (!guardRespond(callId)) return;
  if (!skip && !formRules.value.length && (!value || value.length > 8000)) {
    submitError.value = !value ? "请先选择选项或填写回答，也可以点「跳过」。" : "回答不能超过 8000 字。";
    return;
  }
  submitting.value = true;
  submitError.value = "";
  try {
    if (!skip && formRules.value.length && !(await formApi.value?.validate().catch(() => false))) {
      submitError.value = "请按要求填写表单后再提交。";
      return;
    }
    const response = await axios.post(props.toolSessionId ? "/api/singleAgent/answer" : "/api/agent/answer", {
      ...(props.toolSessionId ? { sessionId: props.toolSessionId } : { directory: props.directory }),
      callId,
      ...(skip ? { skipped: true } : formRules.value.length ? { values: formApi.value!.formData() } : { answer: value }),
    }, { headers: { "x-easyvideogen-workspace": "1" } });
    if (response.data.code !== 200) throw new Error(response.data.message || "提交回答没有完成");
    submittedAnswer.value = response.data.data.answer;
    submittedSkipped.value = response.data.data.skipped === true;
  } catch (error) {
    const message = readSubmitError(error, "提交回答没有完成");
    if (isEndedQuestionError(error, message)) closeEndedQuestion(message);
    else submitError.value = message;
    console.warn("提交回答没有完成", error);
  } finally {
    submitting.value = false;
  }
}
</script>

<style scoped lang="scss">
.questionCard {
  // ACT: 工作台要求全程不出现红色提示；Element Plus 的校验错误文案、错误边框和必填星号默认用 danger 色，
  // 在卡片范围内改为中性色，不影响其他界面。
  :deep(.el-form-item__error),
  :deep(.el-form-item.is-required:not(.is-no-asterisk).asterisk-left > .el-form-item__label::before) {
    color: var(--el-text-color-secondary);
  }

  :deep(.el-form-item.is-error .el-form-item__content .el-input__wrapper),
  :deep(.el-form-item.is-error .el-form-item__content .el-textarea__inner),
  :deep(.el-form-item.is-error .el-form-item__content .el-select__wrapper) {
    box-shadow: 0 0 0 1px var(--el-text-color-secondary) inset;
  }

  .questionHeader {
    display: flex;
    align-items: center;
    gap: 8px;

    .questionTitle {
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .countdownText {
      flex-shrink: 0;
      color: var(--el-text-color-secondary);
      font-size: 12px;
    }

    .el-tag {
      margin-left: auto;
      flex-shrink: 0;
    }
  }

  .questionText,
  .answerText,
  .errorText {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .questionHint {
    margin: 4px 0 0;
    color: var(--el-text-color-secondary);
    font-size: 13px;
    line-height: 1.6;
  }

  .confirmHint {
    margin: 8px 0 0;
    color: var(--el-text-color-secondary);
    font-size: 13px;
  }

  .supplementLabel {
    margin: 8px 0 4px;
    color: var(--el-text-color-secondary);
    font-size: 13px;
  }

  .supplementField {
    margin-top: 4px;
  }

  .impactText {
    padding: 8px 12px;
    margin: 8px 0 0;
    border-left: 3px solid var(--el-color-warning);
    background: var(--el-color-warning-light-9);
    color: var(--el-text-color-primary);
    font-size: 13px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .technicalDetails {
    color: var(--el-text-color-secondary);
    font-size: 12px;

    summary {
      cursor: pointer;
    }

    .errorText {
      max-height: 240px;
      margin-bottom: 0;
      overflow: auto;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    }
  }

  .submitIssue {
    margin-top: 8px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  // ACT: form-create 表单内的单选/多选沿用 EP 默认不换行样式，长选项会被卡片 overflow 截断
  :deep(.el-radio),
  :deep(.el-checkbox) {
    height: auto;
    white-space: normal;

    .el-radio__label,
    .el-checkbox__label {
      white-space: normal;
      overflow-wrap: anywhere;
    }
  }

  .questionOptions {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
    margin-bottom: 12px;

    .el-radio {
      width: 100%;
      height: auto;
      margin: 0;
      padding: 8px 12px;

      :deep(.el-radio__label) {
        white-space: normal;
        overflow-wrap: anywhere;
      }

      .optionRecommended {
        margin-left: 6px;
        color: var(--el-color-primary);
        font-size: 12px;
      }

      .optionDescription {
        display: block;
        color: var(--el-text-color-secondary);
        font-size: 12px;
      }
    }
  }

  .questionActions {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-top: 12px;

    .el-button {
      margin: 0;
    }
  }
}
</style>
