<template>
  <div class="modelPopover">
    <el-popover
      v-model:visible="visible"
      trigger="click"
      placement="top-start"
      :width="340"
      :offset="10"
      :showArrow="false"
      popperClass="agentModelPopover"
      :popperStyle="{ padding: '20px', maxWidth: 'calc(100vw - 24px)' }">
      <template #reference>
        <el-button class="modelButton" text :disabled="disabled" :aria-label="buttonLabel" :title="buttonLabel">
          <template v-if="triggerLabel">
            <span class="triggerLabel">{{ triggerLabel }}</span>
          </template>
          <template v-else>
            <modelIcon v-if="selectedModelChoice" :model="selectedModelChoice.modelId" :size="14" />
            <span class="modelName">{{ selectedModelChoice?.label ?? "选择模型" }}</span>
            <template v-if="reasoningLevels.length && reasoningEffort">
              ·
              <span class="reasoningLabel">{{ reasoningLabel }}</span>
            </template>
          </template>
          <component :is="visible ? IconChevronUp : IconChevronDown" :size="14" aria-hidden="true" />
        </el-button>
      </template>
      <el-form class="modelOptions" labelPosition="top">
        <el-form-item label="模型">
          <el-select v-model="selectedModel" filterable :disabled="disabled" :teleported="false" placeholder="选择模型" aria-label="选择模型" noDataText="请先在设置中添加模型" @change="onTextModelChange">
            <template #prefix><modelIcon v-if="selectedModelChoice" :model="selectedModelChoice.modelId" :size="18" /></template>
            <el-option-group v-for="provider in modelGroups" :key="provider.id" :label="provider.label">
              <el-option v-for="model in provider.models" :key="model.id" :label="model.label" :value="JSON.stringify([provider.id, model.id])">
                <el-space :size="8">
                  <modelIcon :model="model.id" :size="16" />
                  <span>{{ model.label }}</span>
                </el-space>
              </el-option>
            </el-option-group>
          </el-select>
        </el-form-item>
        <el-form-item v-if="reasoningLevels.length" label="思考强度">
          <div class="reasoningSettings">
            <div class="reasoningGrid" role="radiogroup" aria-label="思考强度" :aria-describedby="`${reasoningId}Hint`" :style="{ gridTemplateColumns: `repeat(${reasoningColumns}, minmax(0, 1fr))` }">
              <label v-for="option in reasoningOptions" :key="option.value" class="reasoningOption">
                <input v-model="reasoningEffort" type="radio" :name="reasoningId" :value="option.value" :disabled="disabled" />
                <span class="reasoningOptionLabel">{{ option.label }}</span>
              </label>
            </div>
            <div :id="`${reasoningId}Hint`" class="reasoningHint">默认由模型决定</div>
          </div>
        </el-form-item>
        <template v-if="media">
          <el-form-item v-for="group in mediaGroups" :key="group.type" :label="group.label">
            <el-select v-model="mediaPreference[group.type]" clearable filterable :disabled="disabled" :teleported="false" placeholder="未指定（由助手决定）" :aria-label="group.label" noDataText="请先在设置中配置模型供应商">
              <el-option v-for="model in group.models" :key="`${model.providerId}/${model.modelId}`"             :label="`${model.providerLabel} · ${model.label}`" :value="`${model.providerId}/${model.modelId}`" />
            </el-select>
          </el-form-item>
        </template>
        <el-button v-if="openSettings" class="modelSettingsEntry" text size="small" @click="openModelSettings">{{ translate("模型设置") }}</el-button>
      </el-form>
    </el-popover>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, ref, useId, watch } from "vue";
import { translate } from "@easyvideogen/i18n/vue";
import { IconChevronDown, IconChevronUp } from "@tabler/icons-vue";
import { modelIcon } from "@easyvideogen/model-icons";
import type { ThinkingLevel } from "@easyvideogen/server/modelReasoning";
import { customProviders, modelChoices, settings } from "@/stores/settings";
import { buildMediaModelPreference, mediaModelPreferenceValues, parseModelPreference, preferenceFromModelValue, resolveInitialTextModel } from "@/lib/modelPreference";

const selectedModel = defineModel<string>({ default: "" });
const reasoningEffort = defineModel<string>("reasoningEffort", { default: "" });
const props = withDefaults(defineProps<{ active?: boolean; disabled?: boolean; media?: boolean; triggerLabel?: string }>(), { active: true, disabled: false, media: false, triggerLabel: "" });
const visible = ref(false);
const openSettings = inject<(() => void) | undefined>("openSettings", undefined);
function openModelSettings() {
  visible.value = false;
  openSettings?.();
}
const reasoningId = useId();
const reasoningLabels: Record<ThinkingLevel, string> = { off: "关闭", minimal: "最小", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" };
const modelGroups = computed(() => customProviders.value);
const selectedModelChoice = computed(() => modelChoices.value.find(item => item.value === selectedModel.value));
const reasoningLevels = computed(() => selectedModelChoice.value?.reasoningLevels ?? []);
const reasoningOptions = computed(() => [{ label: "默认", value: "" }, ...reasoningLevels.value.map(value => ({ label: reasoningLabels[value], value }))]);
const reasoningColumns = computed(() => Math.min(4, reasoningOptions.value.length > 4 ? Math.ceil(reasoningOptions.value.length / 2) : reasoningOptions.value.length));
const reasoningLabel = computed(() => reasoningOptions.value.find(item => item.value === reasoningEffort.value)?.label ?? "默认");
// ACT: 无论是否显示固定文案，完整模型名与思考强度都保留在 title/aria-label，省略显示不丢失可核对信息。
const buttonLabel = computed(() => [
  props.triggerLabel,
  selectedModelChoice.value?.label ?? "未选择模型",
  reasoningLevels.value.length ? `思考强度：${reasoningLabel.value}` : "",
].filter(Boolean).join(" · "));
watch([modelChoices, () => settings.value.textModelPreference], ([items, saved]) => {
  if (selectedModel.value) return;
  // 新会话/首页默认沿用上次选择，但只在模型仍存在时生效；已有会话的模型优先。
  selectedModel.value = resolveInitialTextModel(items, "", saved);
}, { immediate: true });
function onTextModelChange(value: string) {
  reasoningEffort.value = "";
  const preference = preferenceFromModelValue(value);
  if (!preference) return;
  const saved = parseModelPreference(settings.value.textModelPreference);
  if (saved?.providerId === preference.providerId && saved.modelId === preference.modelId) return;
  settings.value.textModelPreference = preference;
}
watch([() => selectedModelChoice.value?.reasoningLevels, reasoningEffort], ([levels, effort]) => {
  if (levels && effort && !levels.includes(effort as ThinkingLevel)) reasoningEffort.value = "";
}, { immediate: true, flush: "post" });
watch(() => !props.active || props.disabled, close => { if (close) visible.value = false; });

type MediaModelItem = { providerId: string; providerLabel: string; modelId: string; label: string; type: MediaType };
type MediaType = "image" | "video";
const mediaTypes: { type: MediaType; label: string }[] = [
  { type: "image", label: "图片模型" },
  { type: "video", label: "视频模型" },
];
const mediaModels = ref<MediaModelItem[]>([]);
const mediaGroups = computed(() => mediaTypes.map(group => ({ ...group, models: mediaModels.value.filter(model => model.type === group.type) })));
const mediaPreference = ref<Record<MediaType, string>>({ image: "", video: "" });
const syncMediaPreference = () => {
  mediaPreference.value = mediaModelPreferenceValues(settings.value.mediaModelPreference);
};
syncMediaPreference();
watch(mediaPreference, value => {
  const next = buildMediaModelPreference(value);
  // ACT: 全部未指定时删除键，保持 settings.json 干净；settings 的 deep watch 会自动保存。
  if (Object.keys(next).length) settings.value.mediaModelPreference = next;
  else delete settings.value.mediaModelPreference;
}, { deep: true });
const loadMediaModels = async () => {
  try {
    const response = await fetch("/api/ai/media/models", { credentials: "include" });
    const payload = await response.json();
    // ACT: 拉取失败或返回形状异常时媒体区留空（选择仍显示「由助手决定」），不阻断文本模型选择。
    if (payload.code !== 200 || !Array.isArray(payload.data)) return;
    mediaModels.value = payload.data;
  } catch (error) {
    console.warn("拉取媒体模型失败，媒体模型区将留空：", error);
  }
};
watch(visible, open => {
  if (!open || !props.media) return;
  syncMediaPreference();
  void loadMediaModels();
});
</script>

<style lang="scss">
.modelPopover {
  display: inline-flex;
  min-width: 0;
  max-width: 100%;

  .modelButton {
    max-width: 100%;
    min-width: 0;
    height: 28px;
    padding: 0 8px;
    color: var(--el-text-color-regular);

    > span {
      display: flex;
      gap: 6px;
      min-width: 0;
    }
    svg {
      flex-shrink: 0;
    }

    .reasoningLabel {
      flex-shrink: 0;
      color: var(--el-text-color-secondary);
      font-size: 12px;
    }

    .modelName {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      text-align: left;
    }
  }

}

.agentModelPopover {
  .modelSettingsEntry {
    align-self: flex-start;
    margin: 16px 0 0;
    padding: 0 4px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .modelOptions {
    .el-form-item {
      margin-bottom: 20px;

      &:last-child {
        margin-bottom: 0;
      }
      .el-form-item__label {
        margin-bottom: 8px;
        font-weight: 500;
        color: var(--el-text-color-primary);
      }
      .el-select {
        width: 100%;
      }
      .reasoningSettings {
        width: 100%;

        .reasoningGrid {
          display: grid;
          gap: 6px;

          .reasoningOption {
            position: relative;
            min-width: 0;

            input {
              position: absolute;
              width: 1px;
              height: 1px;
              overflow: hidden;
              clip-path: inset(50%);

              &:checked + .reasoningOptionLabel {
                border-color: var(--el-color-primary-light-5);
                background: var(--el-color-primary-light-9);
                color: var(--el-color-primary);
                font-weight: 600;
              }
              &:focus-visible + .reasoningOptionLabel {
                outline: 2px solid var(--el-color-primary);
                outline-offset: 2px;
              }
              &:disabled + .reasoningOptionLabel {
                opacity: .5;
                cursor: not-allowed;
              }
            }
            .reasoningOptionLabel {
              display: flex;
              align-items: center;
              justify-content: center;
              min-height: 32px;
              padding: 4px 8px;
              border: 1px solid var(--el-border-color-lighter);
              border-radius: var(--el-border-radius-base);
              background: var(--el-fill-color-light);
              color: var(--el-text-color-regular);
              font-size: 12px;
              line-height: 20px;
              cursor: pointer;
              transition: background-color .15s, border-color .15s, color .15s;
            }
            &:hover input:not(:disabled) + .reasoningOptionLabel {
              border-color: var(--el-color-primary-light-5);
              color: var(--el-color-primary);
            }
          }
        }
        .reasoningHint {
          margin-top: 8px;
          color: var(--el-text-color-secondary);
          font-size: 12px;
          line-height: 18px;
        }
      }
    }
  }
}
</style>
