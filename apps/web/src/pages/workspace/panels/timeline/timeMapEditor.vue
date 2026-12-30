<template>
  <section class="timeMapEditor" data-timemap-panel aria-label="速度曲线编辑器">
    <header class="timeMapHeader">
      <span class="timeMapTitle">速度曲线</span>
      <el-tag v-if="clip" size="small" effect="plain" :type="hasCurve ? 'success' : 'info'" data-timemap-state>{{ stateLabel }}</el-tag>
    </header>

    <p v-if="!eligible" class="timeMapNotice" data-timemap-unavailable>{{ unavailableHint }}</p>

    <template v-else>
      <p class="timeMapSummary" data-timemap-summary>{{ summaryText }}</p>
      <p v-if="hasCurve" class="timeMapNotice" data-timemap-mutex>速度曲线与恒定速度、倒放、定格互斥，也不支持裁剪与切分；需要这些操作时请先清除曲线。</p>

      <div class="timeMapActions">
        <el-button v-if="!hasCurve" size="small" plain :disabled="!editable" data-timemap-enable @click="enableCurve">启用速度曲线</el-button>
        <el-button
          v-for="preset in timeMapPresets"
          :key="preset.id"
          size="small"
          :disabled="!editable"
          :title="preset.hint"
          :data-timemap-preset="preset.id"
          @click="applyPreset(preset.id)">{{ preset.label }}</el-button>
        <el-button v-if="hasCurve" size="small" plain type="warning" :disabled="!editable" data-timemap-clear @click="clearCurve">清除曲线</el-button>
      </div>

      <p v-if="actionError" class="timeMapNotice" role="alert" data-timemap-error>{{ actionError }}</p>

      <ul v-if="hasCurve" class="timeMapList" data-timemap-points>
        <li v-for="(point, index) in points" :key="`${point.atTicks}-${inputResetToken}`" class="timeMapRow" :data-timemap-point="index">
          <span class="timeMapIndex">#{{ index + 1 }}</span>
          <template v-if="isEndpoint(index)">
            <span class="timeMapFixed" data-timemap-point-at>{{ toSeconds(point.atTicks).toFixed(3) }}s</span>
            <span class="timeMapArrow" aria-hidden="true">→</span>
            <span class="timeMapFixed" data-timemap-point-source>{{ toSeconds(point.sourceTicks).toFixed(3) }}s</span>
          </template>
          <template v-else>
            <el-input-number
              class="timeMapInput"
              :model-value="toSeconds(point.atTicks)"
              :min="0"
              :max="toSeconds(clipDurationTicks)"
              :step="frameSeconds"
              :precision="3"
              :controls="false"
              size="small"
              :disabled="!editable"
              :aria-label="`第 ${index + 1} 个控制点的时间轴位置（秒）`"
              data-timemap-point-at
              @change="value => onPointChange(index, 'atTicks', value)" />
            <span class="timeMapArrow" aria-hidden="true">→</span>
            <el-input-number
              class="timeMapInput"
              :model-value="toSeconds(point.sourceTicks)"
              :min="0"
              :step="frameSeconds"
              :precision="3"
              :controls="false"
              size="small"
              :disabled="!editable"
              :aria-label="`第 ${index + 1} 个控制点的源位置（秒）`"
              data-timemap-point-source
              @change="value => onPointChange(index, 'sourceTicks', value)" />
            <el-button text size="small" :icon="IconTrash" :disabled="!editable" aria-label="删除该控制点" data-timemap-point-remove @click="removePoint(index)" />
          </template>
        </li>
      </ul>

      <el-button v-if="hasCurve" size="small" plain :icon="IconPlus" :disabled="!editable" data-timemap-add-point @click="addPoint">添加控制点</el-button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { IconPlus, IconTrash } from "@tabler/icons-vue";
import { frameTicks, locateClip, roundTicksToFrame, type Timeline } from "@easyvideogen/node-shared/timeline";
import {
  addTimeMapPoint,
  defaultTimeMapPoints,
  presetTimeMapPoints,
  removeTimeMapPoint,
  timeMapFacts,
  timeMapPointsError,
  timeMapPresets,
  timeMapSpeedRange,
  type TimeMapPointDraft,
  type TimeMapPreset,
} from "./timeMapEditorHelpers";

const props = defineProps<{
  timeline: Timeline;
  clipId?: string;
  canEdit: boolean;
}>();

const emit = defineEmits<{
  command: [payload: { name: "updateClipTimeMap"; args: Record<string, unknown> }];
}>();

const actionError = ref("");
// ACT: Element Plus 的受控输入在父级未应用修改时仍会保留键入值，用 token 重建行把显示拉回真实数据。
const inputResetToken = ref(0);

const location = computed(() => props.clipId ? locateClip(props.timeline, props.clipId) : undefined);
const clip = computed(() => location.value?.clip);
const trackLocked = computed(() => location.value?.track.locked === true);
const editable = computed(() => props.canEdit && !trackLocked.value);
const points = computed<TimeMapPointDraft[]>(() => (clip.value?.timeMap ?? []).map(point => ({ atTicks: point.atTicks, sourceTicks: point.sourceTicks })));
const hasCurve = computed(() => points.value.length >= 2);
const frame = computed(() => frameTicks(props.timeline));
const frameSeconds = computed(() => frame.value / props.timeline.timebase);
const clipDurationTicks = computed(() => clip.value?.duration.ticks ?? 0);
const speedRange = computed(() => timeMapSpeedRange(points.value));

const eligible = computed(() => {
  const target = clip.value;
  if (!target) return false;
  if (target.assetRef.kind !== "video" && target.assetRef.kind !== "audio") return false;
  return target.reverse !== true && target.freeze !== true;
});

const unavailableHint = computed(() => {
  const target = clip.value;
  if (!target) return "所选片段已不存在，可能已被删除。";
  if (target.assetRef.kind !== "video" && target.assetRef.kind !== "audio") return "速度曲线只支持视频或音频片段。";
  if (target.reverse === true) return "倒放片段不能再叠加速度曲线；先关闭倒放。";
  return "定格片段不能再叠加速度曲线；先关闭定格。";
});

const stateLabel = computed(() => hasCurve.value ? "已启用" : "未启用");

const summaryText = computed(() => {
  const target = clip.value;
  if (!target) return "未选择片段。";
  const duration = toSeconds(target.duration.ticks).toFixed(3);
  if (!hasCurve.value) {
    return `当前恒定速度 ${target.speed ?? 1}×，总时长 ${duration}s；启用后可按控制点分段变速。`;
  }
  const range = speedRange.value;
  const rangeText = range ? `，段速度 ${range.min.toFixed(2)}×–${range.max.toFixed(2)}×` : "";
  return `曲线共 ${points.value.length} 个控制点，总时长 ${duration}s${rangeText}。`;
});

watch(() => props.clipId, () => {
  actionError.value = "";
  inputResetToken.value += 1;
});

function toSeconds(ticks: number) {
  return ticks / props.timeline.timebase;
}

function isEndpoint(index: number) {
  return index === 0 || index === points.value.length - 1;
}

function resetInputs() {
  inputResetToken.value += 1;
}

/** 校验通过才 emit：命令层仍会再校验一次并与后续片段查重叠。 */
function commitPoints(next: readonly TimeMapPointDraft[] | null) {
  const target = clip.value;
  if (!editable.value || !target) return;
  if (next) {
    const error = timeMapPointsError(next, timeMapFacts(target));
    if (error) {
      actionError.value = error;
      resetInputs();
      return;
    }
  }
  actionError.value = "";
  emit("command", { name: "updateClipTimeMap", args: { clipId: target.id, points: next } });
}

function enableCurve() {
  const target = clip.value;
  if (!editable.value || !target) return;
  const built = defaultTimeMapPoints(timeMapFacts(target), frame.value);
  if (!built) {
    actionError.value = "片段太短，无法生成默认控制点；请先加长片段或调整入出点。";
    return;
  }
  commitPoints(built);
}

function applyPreset(preset: TimeMapPreset) {
  const target = clip.value;
  if (!editable.value || !target) return;
  const built = presetTimeMapPoints(preset, timeMapFacts(target), frame.value);
  if (!built) {
    actionError.value = "片段太短，无法生成该预设的控制点；请先加长片段或调整入出点。";
    return;
  }
  commitPoints(built);
}

function clearCurve() {
  const target = clip.value;
  if (!editable.value || !target) return;
  actionError.value = "";
  emit("command", { name: "updateClipTimeMap", args: { clipId: target.id, points: null } });
}

function addPoint() {
  const next = addTimeMapPoint(points.value, frame.value);
  if (!next) {
    actionError.value = "没有可插入控制点的间隔；请先调整现有控制点或清除曲线。";
    return;
  }
  commitPoints(next);
}

function removePoint(index: number) {
  const next = removeTimeMapPoint(points.value, index);
  if (!next) return;
  commitPoints(next);
}

function onPointChange(index: number, field: "atTicks" | "sourceTicks", value: number | undefined) {
  if (value === undefined || !Number.isFinite(Number(value))) {
    resetInputs();
    return;
  }
  const ticks = field === "atTicks"
    ? roundTicksToFrame(Math.round(Number(value) * props.timeline.timebase), frame.value)
    : Math.round(Number(value) * props.timeline.timebase);
  const next = points.value.map((point, pointIndex) => pointIndex === index ? { ...point, [field]: ticks } : point);
  commitPoints(next);
}
</script>

<style scoped lang="scss">
.timeMapEditor {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.timeMapHeader {
  display: flex;
  align-items: center;
  gap: 6px;
}

.timeMapTitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.timeMapHeader .el-tag {
  margin-left: auto;
}

.timeMapSummary {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.timeMapNotice {
  margin: 0;
  color: var(--el-color-warning);
  font-size: 11px;
  line-height: 1.5;
}

.timeMapActions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.timeMapActions .el-button {
  margin-left: 0;
}

.timeMapList {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.timeMapRow {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 4px 6px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-blank);
}

.timeMapIndex {
  color: var(--el-text-color-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.timeMapInput {
  flex: 1 1 0;
  min-width: 0;

  :deep(.el-input__inner) {
    font-variant-numeric: tabular-nums;
  }
}

.timeMapFixed {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-regular);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.timeMapArrow {
  color: var(--el-text-color-secondary);
  font-size: 11px;
}
</style>
