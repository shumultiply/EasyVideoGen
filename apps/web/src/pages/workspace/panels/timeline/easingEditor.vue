<template>
  <div class="easingEditor" data-easing-editor>
    <el-select
      class="easingKindSelect"
      :model-value="kind"
      size="small"
      :disabled="disabled"
      aria-label="缓动方式"
      data-easing-kind
      @change="onKindChange">
      <el-option v-for="choice in easingKindChoices" :key="choice" :label="easingKindLabels[choice]" :value="choice" />
    </el-select>

    <template v-if="kind === 'bezier'">
      <div class="easingPoints" data-easing-points>
        <label v-for="field in bezierFields" :key="field.key" class="easingPointField">
          <span>{{ field.label }}</span>
          <el-input-number
            :key="`${field.key}-${inputResetToken}`"
            :model-value="controls[field.key]"
            :min="field.min"
            :max="field.max"
            :step="0.01"
            :precision="2"
            :controls="false"
            size="small"
            :disabled="disabled"
            :aria-label="`贝塞尔控制点 ${field.label}`"
            :data-easing-point="field.key"
            @change="value => onPointChange(field.key, value)" />
        </label>
      </div>

      <svg
        class="easingCurve"
        viewBox="0 0 1 3"
        preserveAspectRatio="none"
        role="img"
        aria-label="缓动曲线预览：横向是时间，纵向是进度，超出 0 到 1 的部分是过冲"
        data-easing-curve>
        <line class="easingGuide" x1="0" y1="1" x2="1" y2="1" vector-effect="non-scaling-stroke" />
        <line class="easingGuide" x1="0" y1="2" x2="1" y2="2" vector-effect="non-scaling-stroke" />
        <path class="easingPath" :d="curvePath" vector-effect="non-scaling-stroke" data-easing-curve-path />
        <circle class="easingEndpoint" cx="0" cy="2" r="0.02" />
        <circle class="easingEndpoint" cx="1" cy="1" r="0.02" />
      </svg>

      <p v-if="actionError" class="easingError" role="alert" data-easing-error>{{ actionError }}</p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { bezierEasingBounds, type Easing, type TimelineEasing } from "@easyvideogen/node-shared/timeline";
import {
  bezierControlError,
  bezierCurvePath,
  bezierOf,
  clampBezierControl,
  easingKindChoices,
  easingKindLabels,
  easingKindOf,
  type BezierControlPoints,
  type EasingKindChoice,
} from "./easingEditorHelpers";

const props = withDefaults(defineProps<{
  /** 当前缓动；未设置按线性显示。 */
  modelValue?: TimelineEasing;
  disabled?: boolean;
}>(), { disabled: false });

const emit = defineEmits<{
  change: [easing: TimelineEasing];
}>();

const actionError = ref("");
// ACT: Element Plus 的受控输入在父级未应用修改时仍会保留键入值，用 token 重建输入把显示拉回真实数据。
const inputResetToken = ref(0);

const kind = computed<EasingKindChoice>(() => easingKindOf(props.modelValue));
const controls = computed<BezierControlPoints>(() => bezierOf(props.modelValue));
const curvePath = computed(() => bezierCurvePath(controls.value, 32));

const bezierFields: readonly { key: keyof BezierControlPoints; label: string; min: number; max: number }[] = [
  { key: "x1", label: "X1", min: bezierEasingBounds.xMin, max: bezierEasingBounds.xMax },
  { key: "y1", label: "Y1", min: bezierEasingBounds.yMin, max: bezierEasingBounds.yMax },
  { key: "x2", label: "X2", min: bezierEasingBounds.xMin, max: bezierEasingBounds.xMax },
  { key: "y2", label: "Y2", min: bezierEasingBounds.yMin, max: bezierEasingBounds.yMax },
];

watch(() => props.modelValue, () => {
  actionError.value = "";
  inputResetToken.value += 1;
});

function onKindChange(value: unknown) {
  if (props.disabled) return;
  if (typeof value !== "string" || !(easingKindChoices as readonly string[]).includes(value)) return;
  actionError.value = "";
  if (value === "bezier") {
    if (kind.value === "bezier") return;
    emit("change", bezierOf(props.modelValue));
    return;
  }
  emit("change", value as Easing);
}

function onPointChange(key: keyof BezierControlPoints, value: number | undefined) {
  if (props.disabled) return;
  if (value === undefined || !Number.isFinite(value)) {
    inputResetToken.value += 1;
    return;
  }
  const points: BezierControlPoints = { ...controls.value, [key]: Number(value) };
  if (points[key] === controls.value[key]) return;
  const error = bezierControlError(points);
  if (error) {
    actionError.value = error;
    inputResetToken.value += 1;
    return;
  }
  actionError.value = "";
  emit("change", clampBezierControl(points));
}
</script>

<style scoped lang="scss">
.easingEditor {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.easingKindSelect {
  width: 100%;
}

.easingPoints {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 6px;
}

.easingPointField {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  color: var(--el-text-color-secondary);
  font-size: 10px;

  :deep(.el-input-number) {
    width: 100%;
  }

  :deep(.el-input__inner) {
    font-variant-numeric: tabular-nums;
  }
}

.easingCurve {
  width: 100%;
  height: 52px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-light);
}

.easingGuide {
  stroke: var(--el-border-color);
  stroke-dasharray: 4 3;
  stroke-width: 1;
}

.easingPath {
  fill: none;
  stroke: var(--el-color-primary);
  stroke-width: 1.5;
}

.easingEndpoint {
  fill: var(--el-color-primary);
  stroke: none;
}

.easingError {
  margin: 0;
  color: var(--el-color-warning);
  font-size: 11px;
  line-height: 1.4;
}
</style>
