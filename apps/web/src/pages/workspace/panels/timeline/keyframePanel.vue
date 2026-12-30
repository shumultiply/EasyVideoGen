<template>
  <section class="keyframePanel" data-keyframe-panel aria-label="关键帧编辑器">
    <header class="keyframeHeader">
      <span class="keyframeTitle">关键帧</span>
      <el-tag v-if="clip" size="small" effect="plain" :type="stateType" data-keyframe-state>{{ stateLabel }}</el-tag>
    </header>

    <div v-if="!clip" class="keyframeEmpty" data-keyframe-empty>{{ emptyText }}</div>

    <div v-else class="keyframeBody">
      <p v-if="!editable" class="keyframeNotice" data-keyframe-readonly>{{ readonlyHint }}</p>

      <label class="keyframeField">
        <span>属性</span>
        <el-select :model-value="selectedProperty" size="small" data-keyframe-property @change="onPropertyChange">
          <el-option v-for="option in propertyOptions" :key="option.property" :label="option.label" :value="option.property" />
        </el-select>
      </label>

      <div class="keyframeSample" data-keyframe-sample>
        <span class="keyframeSampleLabel">播放头采样</span>
        <strong v-if="sampleLabel !== undefined" class="keyframeSampleValue" data-keyframe-sample-value>{{ sampleLabel }}</strong>
        <span v-else class="keyframeMuted">{{ playheadHint }}</span>
      </div>

      <el-button
        class="keyframeAdd"
        size="small"
        plain
        :icon="IconPlus"
        :disabled="!canAddKeyframe"
        :title="addDisabledReason || undefined"
        data-keyframe-add
        @click="addAtPlayhead">在播放头添加关键帧</el-button>

      <p v-if="actionError" class="keyframeNotice" role="alert" data-keyframe-error>{{ actionError }}</p>

      <div v-if="!keyframes.length" class="keyframeEmpty" data-keyframe-no-keyframes>
        {{ selectedPropertyLabel }} 还没有关键帧。<template v-if="editable">把播放头移到片段内后点上方按钮添加。</template>
      </div>

      <ul v-else class="keyframeList" data-keyframe-list>
        <li
          v-for="(keyframe, index) in keyframes"
          :key="`${keyframe.atTicks}-${inputResetToken}`"
          class="keyframeRow"
          :class="{ current: keyframe.atTicks === playheadLocal }"
          :data-keyframe-at="keyframe.atTicks">
          <div class="keyframeRowHead">
            <span class="keyframeIndex">#{{ index + 1 }}</span>
            <span class="keyframeTimeLabel">{{ formatKeyframeSeconds(keyframe.atTicks, timeline.timebase) }}s</span>
            <span class="keyframeSpacer" />
            <el-button
              text
              size="small"
              :icon="IconFocusCentered"
              aria-label="定位到该关键帧"
              title="把播放头移到该关键帧"
              data-keyframe-seek
              @click="seekToKeyframe(keyframe)" />
            <el-button
              text
              size="small"
              :icon="IconTrash"
              :disabled="!editable"
              aria-label="删除该关键帧"
              title="删除该关键帧"
              data-keyframe-remove
              @click="removeKeyframe(keyframe)" />
          </div>
          <div class="keyframeRowBody">
            <label class="keyframeField wide">
              <span>时间（秒）</span>
              <el-input-number
                :model-value="localTicksToSeconds(keyframe.atTicks, timeline.timebase)"
                :min="0"
                :max="clipSeconds"
                :step="frameSeconds"
                :precision="3"
                :controls="false"
                size="small"
                :disabled="!editable"
                data-keyframe-time
                @change="value => onTimeChange(keyframe, value)" />
            </label>
            <label class="keyframeField">
              <span>值</span>
              <el-input-number
                :model-value="keyframe.value"
                :min="field.min"
                :max="field.max"
                :step="field.step"
                :precision="field.precision"
                :controls="false"
                size="small"
                :disabled="!editable"
                data-keyframe-value
                @change="value => onValueChange(keyframe, value)" />
            </label>
            <div class="keyframeField wide">
              <span>缓动</span>
              <easingEditor
                :model-value="keyframe.easing"
                :disabled="!editable"
                data-keyframe-easing
                @change="value => onEasingChange(keyframe, value)" />
            </div>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { IconFocusCentered, IconPlus, IconTrash } from "@tabler/icons-vue";
import {
  frameTicks,
  isValidEasing,
  listKeyframes,
  locateClip,
  type AnimationProperty,
  type KeyframeSnapshot,
  type PropertyKeyframes,
  type Timeline,
  type TimelineEasing,
} from "@easyvideogen/node-shared/timeline";
import easingEditor from "./easingEditor.vue";
import { sameEasing } from "./easingEditorHelpers";
import {
  animationProperties,
  buildPropertyOptions,
  formatKeyframeSeconds,
  formatPropertyValue,
  keyframeTimeError,
  keyframeValueError,
  localTicksToSeconds,
  playheadLocalTicks,
  propertyFields,
  propertyLabels,
  propertyValueAt,
  roundPropertyValue,
  secondsToLocalTicks,
} from "./keyframePanelHelpers";

type KeyframeCommandName = "insertKeyframe" | "updateKeyframe" | "removeKeyframe";

interface KeyframeCommandPayload {
  name: KeyframeCommandName;
  args: Record<string, unknown>;
}

const props = defineProps<{
  timeline: Timeline;
  clipId?: string;
  playheadTicks?: number;
  canEdit: boolean;
}>();

const emit = defineEmits<{
  command: [payload: KeyframeCommandPayload];
  seek: [ticks: number];
}>();

const selectedProperty = ref<AnimationProperty>("position.x");
const actionError = ref("");
// ACT: Element Plus 的受控输入在父级未应用修改时仍会保留键入值，用 token 重建行把显示拉回真实数据。
const inputResetToken = ref(0);

const location = computed(() => props.clipId ? locateClip(props.timeline, props.clipId) : undefined);
const clip = computed(() => location.value?.clip);
const trackLocked = computed(() => location.value?.track.locked === true);
const editable = computed(() => props.canEdit && !trackLocked.value);

const stateLabel = computed(() => editable.value ? "可编辑" : trackLocked.value ? "轨道已锁定" : "只读");
const stateType = computed<"success" | "warning" | "info">(() => editable.value ? "success" : trackLocked.value ? "warning" : "info");
const readonlyHint = computed(() => trackLocked.value
  ? "轨道已锁定，关键帧写入已禁用；解锁后可继续编辑。"
  : "当前时间轴只读，关键帧修改不会应用。");
const emptyText = computed(() => props.clipId ? "所选片段已不存在，可能已被删除。" : "在时间轴选择片段后可编辑关键帧。");

const curves = computed<PropertyKeyframes[]>(() => {
  const target = clip.value;
  return target ? listKeyframes(props.timeline, target.id) : [];
});
const propertyOptions = computed(() => buildPropertyOptions(curves.value));
const keyframes = computed(() => curves.value.find(curve => curve.property === selectedProperty.value)?.keyframes ?? []);
const selectedPropertyLabel = computed(() => propertyLabels[selectedProperty.value]);
const field = computed(() => propertyFields[selectedProperty.value]);

const playheadLocal = computed(() => {
  const target = clip.value;
  return target ? playheadLocalTicks(target, props.playheadTicks) : undefined;
});
const playheadHint = computed(() => props.playheadTicks === undefined ? "未提供播放头位置" : "播放头不在片段内");
const sampleValue = computed(() => {
  const target = clip.value;
  const localTicks = playheadLocal.value;
  if (!target || localTicks === undefined) return undefined;
  return propertyValueAt(props.timeline, target, selectedProperty.value, localTicks);
});
const sampleLabel = computed(() => sampleValue.value === undefined ? undefined : formatPropertyValue(selectedProperty.value, sampleValue.value));

const keyframeAtPlayhead = computed(() => playheadLocal.value === undefined
  ? undefined
  : keyframes.value.find(keyframe => keyframe.atTicks === playheadLocal.value));
const canAddKeyframe = computed(() => editable.value && playheadLocal.value !== undefined && keyframeAtPlayhead.value === undefined);
const addDisabledReason = computed(() => {
  if (!editable.value) return readonlyHint.value;
  if (playheadLocal.value === undefined) return props.playheadTicks === undefined ? "未提供播放头位置" : "播放头不在片段内，无法添加关键帧";
  if (keyframeAtPlayhead.value) return "播放头处已有关键帧，可直接编辑该帧";
  return "";
});

const clipSeconds = computed(() => clip.value ? clip.value.duration.ticks / props.timeline.timebase : 0);
const frameSeconds = computed(() => frameTicks(props.timeline) / props.timeline.timebase);

watch([() => props.clipId, selectedProperty], () => {
  actionError.value = "";
  inputResetToken.value += 1;
});
watch(() => props.playheadTicks, () => {
  actionError.value = "";
});

function resetInputs() {
  inputResetToken.value += 1;
}

function onPropertyChange(value: unknown) {
  if (!animationProperties.includes(value as AnimationProperty)) return;
  selectedProperty.value = value as AnimationProperty;
}

function addAtPlayhead() {
  const target = clip.value;
  const localTicks = playheadLocal.value;
  if (!editable.value || !target || localTicks === undefined) return;
  const value = roundPropertyValue(selectedProperty.value, propertyValueAt(props.timeline, target, selectedProperty.value, localTicks));
  const error = keyframeValueError(selectedProperty.value, value);
  if (error) {
    actionError.value = error;
    return;
  }
  actionError.value = "";
  emit("command", {
    name: "insertKeyframe",
    args: { clipId: target.id, property: selectedProperty.value, atTicks: localTicks, value },
  });
}

function onTimeChange(keyframe: KeyframeSnapshot, value: number | undefined) {
  const target = clip.value;
  if (!editable.value || !target) return;
  if (value === undefined || !Number.isFinite(value)) {
    resetInputs();
    return;
  }
  const atTicks = secondsToLocalTicks(value, props.timeline.timebase);
  const occupied = keyframes.value.filter(item => item.atTicks !== keyframe.atTicks).map(item => item.atTicks);
  const error = keyframeTimeError(target, atTicks, occupied, props.timeline.timebase);
  if (error) {
    actionError.value = error;
    resetInputs();
    return;
  }
  actionError.value = "";
  if (atTicks === keyframe.atTicks) {
    resetInputs();
    return;
  }
  emit("command", {
    name: "updateKeyframe",
    args: { clipId: target.id, property: selectedProperty.value, atTicks: keyframe.atTicks, timeTicks: atTicks },
  });
}

function onValueChange(keyframe: KeyframeSnapshot, value: number | undefined) {
  const target = clip.value;
  if (!editable.value || !target) return;
  if (value === undefined || !Number.isFinite(value)) {
    resetInputs();
    return;
  }
  const rounded = roundPropertyValue(selectedProperty.value, value);
  const error = keyframeValueError(selectedProperty.value, rounded);
  if (error) {
    actionError.value = error;
    resetInputs();
    return;
  }
  actionError.value = "";
  if (rounded === keyframe.value) {
    resetInputs();
    return;
  }
  emit("command", {
    name: "updateKeyframe",
    args: { clipId: target.id, property: selectedProperty.value, atTicks: keyframe.atTicks, value: rounded },
  });
}

function onEasingChange(keyframe: KeyframeSnapshot, value: TimelineEasing) {
  const target = clip.value;
  if (!editable.value || !target) return;
  if (!isValidEasing(value)) {
    actionError.value = "缓动取值不在允许范围内，请检查贝塞尔控制点";
    return;
  }
  if (sameEasing(keyframe.easing, value)) return;
  actionError.value = "";
  emit("command", {
    name: "updateKeyframe",
    args: { clipId: target.id, property: selectedProperty.value, atTicks: keyframe.atTicks, easing: value },
  });
}

function removeKeyframe(keyframe: KeyframeSnapshot) {
  const target = clip.value;
  if (!editable.value || !target) return;
  actionError.value = "";
  emit("command", {
    name: "removeKeyframe",
    args: { clipId: target.id, property: selectedProperty.value, atTicks: keyframe.atTicks },
  });
}

function seekToKeyframe(keyframe: KeyframeSnapshot) {
  const target = clip.value;
  if (!target) return;
  actionError.value = "";
  emit("seek", target.start.ticks + keyframe.atTicks);
}
</script>

<style scoped lang="scss">
.keyframePanel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.keyframeHeader {
  display: flex;
  align-items: center;
  gap: 6px;
}

.keyframeTitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.keyframeHeader .el-tag {
  margin-left: auto;
}

.keyframeBody {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.keyframeEmpty {
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.keyframeNotice {
  margin: 0;
  color: var(--el-color-warning);
  font-size: 11px;
  line-height: 1.4;
}

.keyframeMuted {
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.keyframeSample {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

.keyframeSampleValue {
  margin-left: auto;
  color: var(--el-text-color-primary);
  font-variant-numeric: tabular-nums;
}

.keyframeAdd {
  width: 100%;
}

.keyframeField {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  color: var(--el-text-color-secondary);
  font-size: 11px;

  &.wide {
    grid-column: 1 / -1;
  }

  :deep(.el-input-number),
  :deep(.el-select) {
    width: 100%;
  }

  :deep(.el-input__inner) {
    font-variant-numeric: tabular-nums;
  }
}

.keyframeList {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.keyframeRow {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-blank);

  &.current {
    border-color: var(--el-border-color);
    background: var(--el-fill-color-light);
  }
}

.keyframeRowHead {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.keyframeIndex {
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.keyframeTimeLabel {
  color: var(--el-text-color-primary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.keyframeSpacer {
  flex: 1;
}

.keyframeRowBody {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 8px;
}
</style>
