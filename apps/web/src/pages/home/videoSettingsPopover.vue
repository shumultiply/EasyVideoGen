<template>
  <el-popover
    v-model:visible="visible"
    trigger="click"
    placement="top-start"
    :width="360"
    :offset="10"
    :show-arrow="false"
    :fallback-placements="['bottom-start', 'top-start']"
    popper-class="videoSettingsPopover"
    :popper-style="{ padding: '16px', maxWidth: 'calc(100vw - 24px)', maxHeight: 'min(60vh, 480px)', overflowY: 'auto' }">
    <template #reference>
      <el-button
        class="videoSettingsButton"
        text
        :disabled="disabled"
        :aria-expanded="visible"
        :aria-label="buttonLabel"
        :title="buttonLabel">
        <icon-adjustments-horizontal :size="15" aria-hidden="true" />
        <span class="videoSettingsButtonLabel">{{ summary }}</span>
        <icon-chevron-up v-if="visible" :size="14" aria-hidden="true" />
        <icon-chevron-down v-else :size="14" aria-hidden="true" />
      </el-button>
    </template>

    <div class="videoSettingsPanel" @pointerdown.stop @mousedown.stop>
      <div class="videoSettingsTitle">视频设置</div>
      <div v-if="modelLoading" class="videoSettingsHint">正在读取视频模型能力...</div>
      <div v-if="capabilityWarning" class="videoSettingsWarning" role="alert">{{ capabilityWarning }}</div>

      <section class="videoSettingsSection">
        <div class="videoSettingsLabel">画面比例</div>
        <div class="videoRatioGrid" role="group" aria-label="画面比例">
          <el-button
            v-for="item in ratioOptions"
            :key="item"
            class="videoRatioButton"
            :class="{ selected: draft.ratio === item }"
            :disabled="disabled || item === 'auto' && unattended"
            :aria-label="`比例 ${item === 'auto' ? '自动' : item}`"
            :aria-pressed="draft.ratio === item"
            @click="setRatio(item)">
            <span class="ratioShape" :style="ratioStyle(item)" aria-hidden="true" />
            <span>{{ item === "auto" ? "自动" : item }}</span>
          </el-button>
        </div>
        <div v-if="unattended" class="videoSettingsHint">无人值守时必须明确选择画面比例</div>
      </section>


      <section class="videoSettingsSection">
        <div class="videoSettingsLabel">成片时长</div>
        <div class="durationModes" role="radiogroup" aria-label="成片时长">
          <el-button class="durationButton" :class="{ selected: draft.targetDuration.mode === 'auto' }" :disabled="disabled" :aria-pressed="draft.targetDuration.mode === 'auto'" @click="setDurationAuto">自动</el-button>
          <el-button class="durationButton" :class="{ selected: draft.targetDuration.mode === 'custom' }" :disabled="disabled" :aria-pressed="draft.targetDuration.mode === 'custom'" @click="setDurationCustom">自定义</el-button>
        </div>
        <div v-if="draft.targetDuration.mode === 'custom'" class="customDuration">
          <span class="customDurationLabel">目标总时长</span>
          <el-input-number v-model="customSeconds" :min="1" :step="1" :precision="0" :disabled="disabled" controls-position="right" aria-label="目标总时长（秒）" />
          <span class="secondsUnit">秒</span>
        </div>
        <div v-else class="videoSettingsHint">自动时长</div>
      </section>

      <section class="videoSettingsSection">
        <div class="videoSettingsLabel">分辨率</div>
        <el-select v-model="resolutionModel" :disabled="disabled" :teleported="false" aria-label="生成分辨率">
          <el-option v-for="item in resolutionOptions" :key="item" :value="item" :label="item === 'auto' ? '自动' : item" />
        </el-select>
      </section>
      <section class="videoSettingsSection last">
        <div class="videoSettingsLabel">首尾帧策略</div>
        <div class="framePolicyOptions" role="group" aria-label="首尾帧策略">
          <el-button v-for="policy in VIDEO_FRAME_POLICIES" :key="policy"
            class="durationButton" :class="{ selected: draft.framePolicy === policy }"
            :disabled="disabled" :aria-pressed="draft.framePolicy === policy"
            @click="setFramePolicy(policy)">{{ VIDEO_FRAME_LABELS[policy] }}</el-button>
        </div>
        <div class="videoSettingsHint">{{ framePolicyHint }}</div>
      </section>
    </div>
  </el-popover>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ElButton, ElInputNumber, ElOption, ElPopover, ElSelect } from "element-plus";
import { IconAdjustmentsHorizontal, IconChevronDown, IconChevronUp } from "@tabler/icons-vue";
import { settings } from "@/stores/settings";
import { DEFAULT_VIDEO_SETTINGS, VIDEO_RATIOS, VIDEO_FRAME_POLICIES, VIDEO_FRAME_LABELS, formatVideoSettingsSummary, normalizeVideoSettings, supportsVideoFrameStrategy, type VideoFramePolicy, type VideoSettings } from "@easyvideogen/node-shared/videoSettings";
import { ratioStyle } from "@easyvideogen/node-shared/ratioOptions";

type VideoModel = {
  providerId: string;
  modelId: string;
  label?: string;
  type?: string;
  ratios?: string[];
  durationResolutionMap?: { duration: number[]; resolution: string[] }[];
  defaults?: { duration?: number; resolution?: string; ratio?: string };
  mode?: unknown[];
};

const props = withDefaults(defineProps<{ disabled?: boolean; unattended?: boolean; directory?: string }>(), { disabled: false, unattended: false, directory: "" });
const videoSettings = defineModel<VideoSettings>({ default: () => ({ ...DEFAULT_VIDEO_SETTINGS, targetDuration: { mode: "auto" } }) });
const visible = ref(false);
const draft = ref<VideoSettings>(normalizeVideoSettings(videoSettings.value));
const models = ref<VideoModel[]>([]);
const modelLoading = ref(false);


const selectedModel = computed(() => {
  const rawPreference = settings.value.mediaModelPreference;
  const preference = rawPreference && typeof rawPreference === "object" && !Array.isArray(rawPreference)
    ? (rawPreference as { video?: { providerId?: unknown; modelId?: unknown } }).video : undefined;
  if (!preference) return undefined;
  return models.value.find(model => model.providerId === preference.providerId && model.modelId === preference.modelId);
});
const ratioOptions = computed(() => {
  const supported = selectedModel.value
    ? selectedModel.value.ratios?.filter(item => (VIDEO_RATIOS as readonly string[]).includes(item)) ?? []
    : [...VIDEO_RATIOS];
  const preferred = selectedModel.value?.defaults?.ratio;
  const values = [...new Set(["auto", ...(preferred && supported.includes(preferred) ? [preferred] : []), ...supported])];
  if (draft.value.ratio !== "auto" && !values.includes(draft.value.ratio)) values.push(draft.value.ratio);
  return props.unattended ? values.filter(item => item !== "auto") : values;
});
const resolutionOptions = computed(() => {
  const supported = [...new Set(selectedModel.value?.durationResolutionMap?.flatMap(item => item.resolution) ?? [])];
  const preferred = selectedModel.value?.defaults?.resolution;
  const values = ["auto", ...(preferred && supported.includes(preferred) ? [preferred] : []), ...supported.filter(item => item !== preferred)];
  if (draft.value.resolution !== "auto" && !values.includes(draft.value.resolution)) values.push(draft.value.resolution);
  return values;
});
const customSeconds = computed<number>({
  get: () => draft.value.targetDuration.mode === "custom" ? draft.value.targetDuration.seconds : 1,
  set: value => { draft.value.targetDuration = { mode: "custom", seconds: Math.max(1, Math.round(value || 1)) }; emitSettings(); },
});
const resolutionModel = computed({
  get: () => draft.value.resolution,
  set: value => { draft.value.resolution = value; emitSettings(); },
});
const invalidRatio = computed(() => !!selectedModel.value && draft.value.ratio !== "auto" && !selectedModel.value.ratios?.includes(draft.value.ratio));
const invalidResolution = computed(() => {
  const supported = selectedModel.value?.durationResolutionMap?.flatMap(item => item.resolution) ?? [];
  return !!selectedModel.value && draft.value.resolution !== "auto" && !supported.includes(draft.value.resolution);
});
const capabilityWarning = computed(() => {
  const model = selectedModel.value;
  const name = model?.label || model && `${model.providerId}/${model.modelId}`;
  if (invalidRatio.value) return `当前视频模型${name ? `「${name}」` : ""}不支持比例 ${draft.value.ratio}，请切换模型或修改设置。`;
  if (invalidResolution.value) return `当前视频模型${name ? `「${name}」` : ""}不支持分辨率 ${draft.value.resolution}，请切换模型或修改设置。`;
  if (model?.mode?.length && draft.value.framePolicy && draft.value.framePolicy !== "auto" && !supportsVideoFrameStrategy(draft.value.framePolicy, model.mode)) return `当前视频模型${name ? `「${name}」` : ""}不支持「${VIDEO_FRAME_LABELS[draft.value.framePolicy]}」，请切换模型或修改策略。`;
  return "";
});
const framePolicyHint = computed(() => ({
  auto: "AI 按片段判断是否需要首帧或首尾帧，说明理由；可在各片段手动修改。",
  first: "默认策略（有帧优先）：固定片段的起始画面，结束画面由模型生成；可逐片段修改。",
  firstLast: "按需同时固定片段的起始和结束画面；优先复用已有图片，可逐片段修改。",
  none: "不额外制作首尾帧，仍可使用角色和场景参考图；可逐片段修改。",
}[draft.value.framePolicy ?? "first"]));
const summary = computed(() => formatVideoSettingsSummary(draft.value));
const buttonLabel = computed(() => draft.value.targetDuration.mode === "custom"
  ? summary.value.replace(`目标 ${draft.value.targetDuration.seconds} 秒`, `目标成片时长 ${draft.value.targetDuration.seconds} 秒`)
  : summary.value);
function emitSettings() {
  videoSettings.value = normalizeVideoSettings(draft.value);
}
function setRatio(value: string) {
  if (value === draft.value.ratio) return;
  draft.value.ratio = value as VideoSettings["ratio"];
  emitSettings();
}
function setFramePolicy(value: VideoFramePolicy) {
  draft.value.framePolicy = value;
  emitSettings();
}
function setDurationAuto() {
  draft.value.targetDuration = { mode: "auto" };
  emitSettings();
}
function setDurationCustom() {
  draft.value.targetDuration = { mode: "custom", seconds: draft.value.targetDuration.mode === "custom" ? draft.value.targetDuration.seconds : 1 };
  emitSettings();
}
async function loadModels() {
  if (models.value.length || modelLoading.value) return;
  modelLoading.value = true;
  try {
    const response = await fetch("/api/ai/media/models", { credentials: "include" });
    const payload = await response.json();
    if (payload.code === 200 && Array.isArray(payload.data)) models.value = payload.data.filter((item: VideoModel) => item.type === "video");
  } catch { /* 能力目录不可用时保留全量静态选项，服务端仍会拒绝无法验证的硬约束。 */ }
  finally { modelLoading.value = false; }
}
watch(() => props.unattended, enabled => {
  if (enabled && draft.value.ratio === "auto") setRatio(ratioOptions.value[0] ?? "16:9");
});
watch(videoSettings, value => { draft.value = normalizeVideoSettings(value); }, { deep: true });
watch(visible, open => { if (open) void loadModels(); });
</script>

<style scoped lang="scss">
.videoSettingsButton { flex-shrink: 1; min-width: 0; height: 28px; padding: 0 8px; color: var(--el-text-color-regular); }
.videoSettingsButton :deep(> span) { display: flex; align-items: center; gap: 5px; min-width: 0; }
.videoSettingsButtonLabel { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.videoSettingsPanel { text-align: left; color: var(--el-text-color-primary); }
.videoSettingsTitle { margin-bottom: 14px; font-size: 15px; font-weight: 600; }
.videoSettingsSection { margin-bottom: 18px; }
.videoSettingsSection.last { margin-bottom: 0; }
.videoSettingsLabel { margin-bottom: 8px; color: var(--el-text-color-secondary); font-size: 12px; font-weight: 500; }
.videoRatioGrid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; }
.videoRatioButton { display: flex; height: 56px; flex-direction: column; align-items: center; justify-content: center; gap: 6px; margin: 0; padding: 5px 3px; color: var(--el-text-color-secondary); font-size: 12px; }
.videoRatioButton.selected, .durationButton.selected { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); color: var(--el-color-primary); }
.ratioShape { display: inline-block; flex-shrink: 0; border: 1px solid currentColor; border-radius: 2px; box-sizing: border-box; }
.durationModes { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.framePolicyOptions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.framePolicyOptions > .durationButton { width: 100%; margin: 0; }
.durationButton { margin: 0; }
.customDuration { display: flex; align-items: center; gap: 7px; margin-top: 10px; }
.customDurationLabel { color: var(--el-text-color-secondary); font-size: 12px; }
.customDuration .el-input-number { width: 130px; }
.secondsUnit, .videoSettingsHint { color: var(--el-text-color-secondary); font-size: 12px; }
.videoSettingsHint { margin-top: 7px; line-height: 18px; }
.videoSettingsWarning { margin-bottom: 14px; padding: 8px 10px; border: 1px solid var(--el-color-warning-light-5); border-radius: 4px; background: var(--el-color-warning-light-9); color: var(--el-color-warning-dark-2); font-size: 12px; line-height: 18px; }
.videoSettingsSection :deep(.el-select) { width: 100%; }
</style>
