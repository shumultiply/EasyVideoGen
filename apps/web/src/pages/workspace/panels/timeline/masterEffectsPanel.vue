<template>
  <section class="masterEffectsPanel" data-master-effects-panel aria-label="主效果总线">
    <header class="masterHeader">
      <span class="masterTitle">主效果总线</span>
      <el-tag size="small" effect="plain" :type="rows.length >= maxEffects ? 'warning' : 'info'" data-master-effect-count>{{ countText }}</el-tag>
    </header>

    <p class="masterHint">作用于最终合成画面（整幅叠加），不改轨道与片段；按下面从上到下的顺序应用，最多 {{ maxEffects }} 个。</p>

    <ul v-if="rows.length" class="masterList" data-master-effect-list>
      <li
        v-for="row in rows"
        :key="row.instance.id"
        class="masterRow"
        :class="{ inactive: !row.active }"
        :data-master-effect="row.instance.id"
        :data-master-effect-position="row.position">
        <div class="masterRowHead">
          <span class="masterOrder">#{{ row.position }}</span>
          <span
            class="masterThumb"
            :class="row.def ? effectThumbClass(row.def.category) : 'thumbBase'"
            :style="row.def ? effectThumbStyle(row.def) : undefined"
            aria-hidden="true" />
          <span class="masterName">{{ row.def?.name ?? row.instance.effectId }}</span>
          <span class="masterMeta">{{ row.def ? row.def.category : "未知效果" }}</span>
          <span v-if="row.def && effectExportOnlyNote(row.def)" class="masterExportOnly" :title="effectExportOnlyNote(row.def)" data-master-effect-export-only>导出生效</span>
          <span class="masterSpacer" />
          <el-switch
            :model-value="row.active"
            size="small"
            :disabled="!canEdit"
            :aria-label="`启用 ${row.def?.name ?? '主效果'}`"
            data-master-effect-enabled
            @change="value => setEnabled(row, value)" />
          <el-button
            text
            size="small"
            :icon="IconTrash"
            :disabled="!canEdit"
            aria-label="删除该主效果"
            title="从主效果总线删除"
            data-master-effect-remove
            @click="removeEffect(row)" />
        </div>

        <div v-if="row.def?.params.length" class="masterGrid">
          <label v-for="param in row.def.params" :key="param.key" class="masterField" :data-master-effect-param-row="param.key">
            <span>{{ param.label }}</span>
            <el-input-number
              v-if="param.kind === 'number'"
              :model-value="effectNumberValue(row, param)"
              :min="param.min"
              :max="param.max"
              :step="param.step ?? 1"
              :precision="effectParamPrecision(param)"
              :controls="false"
              size="small"
              :disabled="!canEdit"
              :data-master-effect-param="param.key"
              @change="value => setParam(row, param, value)" />
            <el-select
              v-else-if="param.kind === 'select'"
              :model-value="effectSelectValue(row, param)"
              size="small"
              :disabled="!canEdit"
              :data-master-effect-param="param.key"
              @change="value => setParam(row, param, value)">
              <el-option v-for="option in param.options ?? []" :key="option.value" :label="option.label" :value="option.value" />
            </el-select>
            <el-input
              v-else-if="isFileEffectParam(param)"
              :model-value="effectFileInputValue(effectFileDrafts, row, param)"
              size="small"
              :disabled="!canEdit"
              :placeholder="effectFileParamPlaceholder"
              :maxlength="param.maxLength"
              :data-master-effect-param="param.key"
              @change="value => onEffectFileInput(row, param, value)" />
            <el-switch
              v-else
              :model-value="effectBooleanValue(row, param)"
              size="small"
              :disabled="!canEdit"
              :data-master-effect-param="param.key"
              @change="value => setParam(row, param, value)" />
            <span
              v-if="isFileEffectParam(param) && effectFileParamNoticeText(effectFileInputValue(effectFileDrafts, row, param))"
              class="masterParamNotice"
              :data-master-effect-param-warning="param.key">
              {{ effectFileParamNoticeText(effectFileInputValue(effectFileDrafts, row, param)) }}
            </span>
          </label>
        </div>
      </li>
    </ul>
    <p v-else class="masterEmpty" data-master-effect-empty>主效果总线还是空的；从下面的画面效果里挑一个，叠加到最终合成画面上。</p>

    <div class="masterActions">
      <el-button text size="small" :disabled="!canEdit || !rows.length" data-master-effect-clear @click="clearEffects">清空</el-button>
      <span v-if="addState.reason" class="masterNotice" data-master-effect-disabled>{{ addState.reason }}</span>
    </div>

    <details class="masterLibrary" data-master-effect-library :open="rows.length === 0">
      <summary>从效果库添加画面效果</summary>
      <div class="masterCardGrid">
        <button
          v-for="candidate in candidates"
          :key="candidate.def.id"
          type="button"
          class="masterCard"
          :class="{ applied: candidate.applied }"
          :disabled="addState.disabled"
          :title="`添加${candidate.def.name}：${candidate.def.description}`"
          :data-master-effect-candidate="candidate.def.id"
          @click="addEffect(candidate.def)">
          <span class="masterCardThumb" :class="effectThumbClass(candidate.def.category)" :style="effectThumbStyle(candidate.def)" aria-hidden="true" />
          <span class="masterCardName">{{ candidate.def.name }}</span>
          <span v-if="candidate.applied" class="masterCardApplied">已添加</span>
        </button>
      </div>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { IconTrash } from "@tabler/icons-vue";
import { maxMasterEffects, type Timeline, type TimelineEffectDefinition, type TimelineEffectParam } from "@easyvideogen/node-shared/timeline";
import {
  effectBooleanValue,
  effectExportOnlyNote,
  effectFileInputValue,
  effectFileParamNoticeText,
  effectFileParamPlaceholder,
  effectNumberValue,
  effectParamPrecision,
  effectSelectValue,
  effectThumbClass,
  effectThumbStyle,
  isFileEffectParam,
  mergeEffectParams,
  resolveEffectFileInput,
} from "./effectsPanelHelpers";
import {
  masterEffectAddState,
  masterEffectCandidates,
  masterEffectCountText,
  masterEffectRows,
  type MasterEffectCommandName,
  type MasterEffectRow,
} from "./masterEffectsPanelHelpers";

const props = defineProps<{
  timeline: Timeline;
  canEdit: boolean;
}>();

const emit = defineEmits<{
  command: [payload: { name: MasterEffectCommandName; args: Record<string, unknown>; coalesce?: boolean }];
}>();

const maxEffects = maxMasterEffects;

const rows = computed(() => masterEffectRows(props.timeline));
const candidates = computed(() => masterEffectCandidates(props.timeline));
const addState = computed(() => masterEffectAddState(props.timeline, props.canEdit));
const countText = computed(() => masterEffectCountText(props.timeline));

function addEffect(def: TimelineEffectDefinition) {
  if (addState.value.disabled) return;
  emit("command", { name: "addMasterEffect", args: { effectId: def.id } });
}

function setEnabled(row: MasterEffectRow, value: string | number | boolean) {
  if (!props.canEdit) return;
  emit("command", { name: "updateMasterEffect", args: { masterEffectId: row.instance.id, enabled: value === true } });
}

// ACT: 非法文件路径会被归一化回落默认，先留在草稿里提示，不提交半截路径。
const effectFileDrafts = ref(new Map<string, string>());

function onEffectFileInput(row: MasterEffectRow, param: TimelineEffectParam, value: string) {
  const resolved = resolveEffectFileInput(effectFileDrafts.value, row, param, value ?? "");
  effectFileDrafts.value = resolved.drafts;
  if (resolved.commit !== null) setParam(row, param, resolved.commit);
}

function setParam(row: MasterEffectRow, param: TimelineEffectParam, value: unknown) {
  const def = row.def;
  if (!props.canEdit || !def) return;
  if (param.kind === "number" && (typeof value !== "number" || !Number.isFinite(value))) return;
  if (param.kind === "select" && typeof value !== "string") return;
  if (param.kind === "boolean" && typeof value !== "boolean") return;
  if (isFileEffectParam(param) && typeof value !== "string") return;
  const params = mergeEffectParams(def, row.params, param.key, value as number | string | boolean);
  emit("command", {
    name: "updateMasterEffect",
    args: { masterEffectId: row.instance.id, params },
    coalesce: param.kind === "number",
  });
}

function removeEffect(row: MasterEffectRow) {
  if (!props.canEdit) return;
  emit("command", { name: "removeMasterEffect", args: { masterEffectId: row.instance.id } });
}

function clearEffects() {
  if (!props.canEdit) return;
  for (const row of rows.value) {
    emit("command", { name: "removeMasterEffect", args: { masterEffectId: row.instance.id } });
  }
}
</script>

<style scoped lang="scss">
.masterEffectsPanel {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  overflow-y: auto;
}

.masterHeader {
  display: flex;
  align-items: center;
  gap: 6px;
}

.masterTitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.masterHeader .el-tag {
  margin-left: auto;
}

.masterHint {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.masterList {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.masterRow {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
  background: var(--el-fill-color-blank);

  &.inactive {
    opacity: 0.6;
  }
}

.masterRowHead {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.masterOrder {
  color: var(--el-text-color-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.masterThumb {
  display: block;
  width: 18px;
  height: 12px;
  flex: 0 0 18px;
  border-radius: 3px;
  background:
    radial-gradient(circle at 30% 25%, rgba(255, 255, 255, 0.6), transparent 42%),
    linear-gradient(135deg, var(--effectThumbA, #5b7cfa), var(--effectThumbB, #2fbf8f));
  transform-origin: center;

  &.thumbBase {
    --effectThumbA: #5b7cfa;
    --effectThumbB: #a86be0;
  }

  &.thumbColor {
    --effectThumbA: #e0a02f;
    --effectThumbB: #e05f5f;
  }

  &.thumbBlur {
    --effectThumbA: #2fbf8f;
    --effectThumbB: #5b7cfa;
  }

  &.thumbStyle {
    --effectThumbA: #a86be0;
    --effectThumbB: #5b7cfa;
  }

  &.thumbGlitch {
    --effectThumbA: #e05f8f;
    --effectThumbB: #2fbf8f;
  }

  &.thumbAudio {
    --effectThumbA: #4f9cff;
    --effectThumbB: #2fbf8f;
  }
}

.masterName {
  min-width: 0;
  overflow: hidden;
  color: var(--el-text-color-primary);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.masterMeta {
  flex-shrink: 0;
  color: var(--el-text-color-secondary);
  font-size: 10px;
}

.masterExportOnly {
  flex-shrink: 0;
  padding: 0 4px;
  border: 1px solid color-mix(in srgb, var(--el-color-warning) 40%, transparent);
  border-radius: 3px;
  background: color-mix(in srgb, var(--el-color-warning) 16%, transparent);
  color: color-mix(in srgb, var(--el-color-warning) 72%, var(--el-text-color-primary));
  font-size: 10px;
  line-height: 14px;
  white-space: nowrap;
}

.masterSpacer {
  flex: 1;
}

.masterGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 6px;
}

.masterField {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;

  :deep(.el-select),
  :deep(.el-input-number),
  :deep(.el-input) {
    width: 100%;
  }

  :deep(.el-input__inner) {
    font-variant-numeric: tabular-nums;
  }
}

.masterParamNotice {
  color: var(--el-color-warning);
  font-size: 10px;
  line-height: 1.4;
}

.masterEmpty {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.masterActions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.masterNotice {
  color: var(--el-color-warning);
  font-size: 11px;
  line-height: 1.4;
}

.masterLibrary {
  display: flex;
  flex-direction: column;
  gap: 6px;

  summary {
    color: var(--el-text-color-secondary);
    font-size: 11px;
    cursor: pointer;
  }
}

.masterCardGrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(84px, 1fr));
  gap: 6px;
  margin-top: 6px;
}

.masterCard {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  padding: 4px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 6px;
  background: var(--el-fill-color-blank);
  color: var(--el-text-color-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover:not(:disabled) {
    border-color: var(--el-color-primary);
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.55;
  }

  &.applied {
    border-color: color-mix(in srgb, var(--el-color-primary) 45%, var(--el-border-color));
  }
}

.masterCardThumb {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 10;
  border-radius: 4px;
  background:
    radial-gradient(circle at 30% 25%, rgba(255, 255, 255, 0.6), transparent 42%),
    linear-gradient(135deg, var(--effectThumbA, #5b7cfa), var(--effectThumbB, #2fbf8f));
  transform-origin: center;

  &.thumbBase {
    --effectThumbA: #5b7cfa;
    --effectThumbB: #a86be0;
  }

  &.thumbColor {
    --effectThumbA: #e0a02f;
    --effectThumbB: #e05f5f;
  }

  &.thumbBlur {
    --effectThumbA: #2fbf8f;
    --effectThumbB: #5b7cfa;
  }

  &.thumbStyle {
    --effectThumbA: #a86be0;
    --effectThumbB: #5b7cfa;
  }

  &.thumbGlitch {
    --effectThumbA: #e05f8f;
    --effectThumbB: #2fbf8f;
  }
}

.masterCardName {
  min-width: 0;
  overflow: hidden;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.masterCardApplied {
  align-self: flex-start;
  padding: 0 4px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--el-color-primary) 16%, transparent);
  color: var(--el-color-primary);
  font-size: 10px;
  line-height: 14px;
}
</style>
