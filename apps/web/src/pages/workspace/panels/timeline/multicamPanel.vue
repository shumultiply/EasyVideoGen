<template>
  <section class="multicamPanel" data-multicam-panel aria-label="多机位">
    <p v-if="!group" class="multicamNotice" data-multicam-missing>该多机位组已不存在，可能已被删除。</p>

    <template v-else>
      <label class="multicamField wide">
        <span>组名称</span>
        <el-input :model-value="groupName" size="small" :disabled="!editable" placeholder="留空则自动命名" data-multicam-name @change="renameGroup" />
      </label>

      <div class="multicamHead">
        <span class="multicamRange" data-multicam-range>{{ rangeLabel }}</span>
        <span class="multicamCurrent" data-multicam-current>{{ currentLabel }}</span>
      </div>

      <ul class="multicamAngleList" data-multicam-angles>
        <li
          v-for="(angle, index) in angles"
          :key="angle.clipId"
          class="multicamAngleRow"
          :class="{ current: index === currentAngleIndex }"
          :data-multicam-angle="index">
          <span class="multicamAngleLabel">{{ angleLabel(index) }}</span>
          <el-tag v-if="index === currentAngleIndex" size="small" effect="plain" type="success" data-multicam-angle-current>当前</el-tag>
          <span class="multicamAngleClip" :title="angleLabel(index)">{{ angleLabel(index) }}</span>
          <el-button
            text
            size="small"
            :disabled="!editable || !playheadInRange"
            :title="playheadInRange ? '在播放头处插入或替换切换点' : '播放头不在多机位组范围内，先把播放头移到组内'"
            data-multicam-angle-switch
            @click="switchToAngle(index)">切到该角度</el-button>
        </li>
      </ul>

      <p v-if="actionError" class="multicamNotice" role="alert" data-multicam-error>{{ actionError }}</p>

      <p v-if="!switches.length" class="multicamHint" data-multicam-switches-empty>还没有切换点，整组显示第一个角度；播放头在组内时点「切到该角度」会以当前切换点列表为准插入切换。</p>

      <ul v-else class="multicamSwitchList" data-multicam-switches>
        <li v-for="(row, index) in switches" :key="`${row.atTicks}-${inputResetToken}`" class="multicamSwitchRow" :data-multicam-switch="index">
          <span class="multicamSwitchIndex">#{{ index + 1 }}</span>
          <el-input-number
            v-if="index > 0"
            class="multicamSwitchTime"
            :model-value="toSeconds(row.atTicks)"
            :min="0"
            :step="frameSeconds"
            :precision="3"
            :controls="false"
            size="small"
            :disabled="!editable"
            :aria-label="`第 ${index + 1} 个切换点的时间（秒）`"
            data-multicam-switch-time
            @change="value => onSwitchTimeChange(row, value)" />
          <span v-else class="multicamSwitchFixed" data-multicam-switch-time>{{ toSeconds(row.atTicks).toFixed(3) }}s</span>
          <el-select
            class="multicamSwitchAngle"
            :model-value="row.angleIndex"
            size="small"
            :disabled="!editable"
            :aria-label="`第 ${index + 1} 个切换点的角度`"
            data-multicam-switch-angle
            @change="value => onSwitchAngleChange(row, value)">
            <el-option v-for="(angle, angleIndex) in angles" :key="angle.clipId" :label="angleLabel(angleIndex)" :value="angleIndex" />
          </el-select>
          <el-button
            v-if="index > 0"
            text
            size="small"
            :icon="IconTrash"
            :disabled="!editable"
            aria-label="删除该切换点"
            data-multicam-switch-remove
            @click="removeSwitch(row)" />
        </li>
      </ul>

      <p v-if="switchError" class="multicamNotice" role="alert" data-multicam-switch-error>{{ switchError }}</p>

      <div class="multicamActions">
        <el-button size="small" plain :disabled="!editable || !switches.length" data-multicam-switch-clear @click="clearSwitches">清空切换</el-button>
        <el-button size="small" plain type="warning" :disabled="!editable" data-multicam-remove-group @click="removeGroup">删除多机位组</el-button>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ElMessageBox } from "element-plus";
import { IconTrash } from "@tabler/icons-vue";
import { frameTicks, multicamGroupRange, roundTicksToFrame, type Timeline } from "@easyvideogen/node-shared/timeline";
import {
  changeMulticamSwitchTime,
  currentMulticamAngleIndex,
  multicamAngleLabel,
  multicamSwitchListError,
  normalizeMulticamSwitches,
  removeMulticamSwitch,
  setMulticamSwitch,
  type MulticamSwitchDraft,
} from "./multicamPanelHelpers";

const props = defineProps<{
  timeline: Timeline;
  groupId: string;
  playheadTicks: number;
  canEdit: boolean;
}>();

const emit = defineEmits<{
  command: [payload: { name: "updateMulticamGroup" | "setMulticamSwitches" | "removeMulticamGroup"; args: Record<string, unknown> }];
}>();

const actionError = ref("");
// ACT: 受控输入在命令未应用时会保留键入值，用 token 重建行把显示拉回真实数据。
const inputResetToken = ref(0);

const editable = computed(() => props.canEdit);
const group = computed(() => props.timeline.multicamGroups?.find(item => item.id === props.groupId));
const angles = computed(() => group.value?.angles ?? []);
const range = computed(() => group.value ? multicamGroupRange(props.timeline, group.value) : undefined);
const switches = computed(() => normalizeMulticamSwitches(props.timeline.multicamSwitches?.find(item => item.groupId === props.groupId)?.switches));
const currentAngleIndex = computed(() => group.value ? currentMulticamAngleIndex(props.timeline, group.value, props.playheadTicks) : undefined);
const playheadInRange = computed(() => range.value
  ? props.playheadTicks >= range.value.startTicks && props.playheadTicks <= range.value.endTicks
  : false);
const switchError = computed(() => {
  const coverage = range.value;
  return coverage ? multicamSwitchListError(switches.value, coverage.startTicks, coverage.endTicks, angles.value.length) : undefined;
});
const frameSeconds = computed(() => frameTicks(props.timeline) / props.timeline.timebase);

const groupName = computed(() => group.value?.name ?? "");
const rangeLabel = computed(() => {
  const coverage = range.value;
  if (!coverage) return "组内角度片段缺失，无法确定覆盖范围";
  return `组范围 ${toSeconds(coverage.startTicks).toFixed(3)}s – ${toSeconds(coverage.endTicks).toFixed(3)}s`;
});
const currentLabel = computed(() => {
  const index = currentAngleIndex.value;
  if (index === undefined) return "播放头不在多机位范围内";
  return `播放头：${angleLabel(index)}`;
});

watch(() => props.groupId, () => {
  actionError.value = "";
  inputResetToken.value += 1;
});

watch(() => switches.value.map(row => `${row.atTicks}:${row.angleIndex}`).join(","), () => {
  inputResetToken.value += 1;
});

function toSeconds(ticks: number) {
  return ticks / props.timeline.timebase;
}

function angleLabel(angleIndex: number) {
  return group.value ? multicamAngleLabel(group.value, angleIndex) : `机位 ${angleIndex + 1}`;
}

function resetInputs() {
  inputResetToken.value += 1;
}

function submitSwitches(next: readonly MulticamSwitchDraft[]) {
  const target = group.value;
  const coverage = range.value;
  if (!editable.value || !target || !coverage) return;
  const error = multicamSwitchListError(next, coverage.startTicks, coverage.endTicks, angles.value.length);
  if (error) {
    actionError.value = error;
    resetInputs();
    return;
  }
  actionError.value = "";
  emit("command", { name: "setMulticamSwitches", args: { groupId: target.id, switches: next } });
}

function renameGroup(value: string) {
  const target = group.value;
  if (!editable.value || !target) return;
  const name = value.trim();
  if ((target.name ?? "") === name) {
    resetInputs();
    return;
  }
  actionError.value = "";
  emit("command", { name: "updateMulticamGroup", args: { groupId: target.id, name: name ? name : null } });
}

function switchToAngle(angleIndex: number) {
  const target = group.value;
  const coverage = range.value;
  if (!editable.value || !target || !coverage) return;
  if (!playheadInRange.value) {
    actionError.value = "播放头不在多机位组范围内；先把播放头移到组内再切换角度。";
    return;
  }
  submitSwitches(setMulticamSwitch(switches.value, coverage.startTicks, Math.round(props.playheadTicks), angleIndex));
}

function onSwitchTimeChange(row: MulticamSwitchDraft, value: number | undefined) {
  if (value === undefined || !Number.isFinite(Number(value))) {
    resetInputs();
    return;
  }
  const atTicks = roundTicksToFrame(Math.round(Number(value) * props.timeline.timebase), frameTicks(props.timeline));
  const next = changeMulticamSwitchTime(switches.value, row.atTicks, atTicks);
  if (!next) {
    actionError.value = "该位置已有切换点；请换一个时间。";
    resetInputs();
    return;
  }
  if (atTicks === row.atTicks) {
    resetInputs();
    return;
  }
  submitSwitches(next);
}

function onSwitchAngleChange(row: MulticamSwitchDraft, value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= angles.value.length) return;
  if (value === row.angleIndex) return;
  submitSwitches(switches.value.map(point => point.atTicks === row.atTicks ? { ...point, angleIndex: value } : point));
}

function removeSwitch(row: MulticamSwitchDraft) {
  const target = group.value;
  if (!editable.value || !target) return;
  if (row.atTicks === range.value?.startTicks) return;
  submitSwitches(removeMulticamSwitch(switches.value, row.atTicks));
}

function clearSwitches() {
  const target = group.value;
  if (!editable.value || !target) return;
  actionError.value = "";
  emit("command", { name: "setMulticamSwitches", args: { groupId: target.id, switches: [] } });
}

async function removeGroup() {
  const target = group.value;
  if (!editable.value || !target) return;
  try {
    await ElMessageBox.confirm(
      "删除多机位组及其切换点？组内角度片段本身保留在时间轴上，可通过撤销恢复。",
      "删除多机位组",
      { confirmButtonText: "删除", cancelButtonText: "取消", type: "warning" },
    );
  } catch {
    return;
  }
  actionError.value = "";
  emit("command", { name: "removeMulticamGroup", args: { groupId: target.id } });
}
</script>

<style scoped lang="scss">
.multicamPanel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.multicamNotice {
  margin: 0;
  color: var(--el-color-warning);
  font-size: 11px;
  line-height: 1.5;
}

.multicamHint {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.multicamField {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  color: var(--el-text-color-secondary);
  font-size: 11px;

  :deep(.el-input) {
    width: 100%;
  }
}

.multicamHead {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.multicamCurrent {
  color: var(--el-text-color-primary);
  font-weight: 500;
}

.multicamAngleList,
.multicamSwitchList {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.multicamAngleRow {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 4px 6px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-blank);

  &.current {
    border-color: var(--el-color-success-light-5);
    background: var(--el-color-success-light-9);
  }

  .el-button {
    margin-left: auto;
  }
}

.multicamAngleLabel {
  color: var(--el-text-color-primary);
  font-size: 11px;
  font-weight: 500;
}

.multicamAngleClip {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-secondary);
  font-size: 11px;
}

.multicamSwitchRow {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 4px 6px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-blank);
}

.multicamSwitchIndex {
  color: var(--el-text-color-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.multicamSwitchTime {
  flex: 1 1 0;
  min-width: 0;

  :deep(.el-input__inner) {
    font-variant-numeric: tabular-nums;
  }
}

.multicamSwitchFixed {
  flex: 1 1 0;
  min-width: 0;
  color: var(--el-text-color-regular);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.multicamSwitchAngle {
  flex: 1 1 0;
  min-width: 0;
}

.multicamActions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.multicamActions .el-button {
  margin-left: 0;
}
</style>
