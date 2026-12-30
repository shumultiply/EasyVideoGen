<template>
  <section class="effectsPanel" data-effects-panel aria-label="效果库">
    <el-input
      v-model="search"
      class="effectsSearch"
      size="small"
      clearable
      :prefix-icon="IconSearch"
      placeholder="搜索效果"
      aria-label="搜索效果（名称、类目、说明）"
      data-effects-search />
    <div class="effectsBody">
      <nav class="effectsCategories" aria-label="效果类目">
        <button
          v-for="item in effectCategoryTabs"
          :key="item.id"
          type="button"
          class="effectCategory"
          :class="{ active: category === item.id }"
          :aria-pressed="category === item.id"
          :data-effects-category="item.id"
          @click="category = item.id">
          {{ item.label }}
        </button>
      </nav>
      <div class="effectsContent">
        <p v-if="applyState.disabled" class="effectsNotice" data-effects-disabled>{{ applyState.reason }}</p>
        <p v-else-if="appliedCount" class="effectsNotice" data-effects-applied-count>该片段已应用 {{ appliedCount }} 个效果，可在检查器调整参数。</p>
        <p v-if="!filteredEffects.length" class="effectsEmpty" data-effects-empty>{{ emptyHint }}</p>
        <div v-else class="effectGrid" data-effect-grid>
          <div
            v-for="def in filteredEffects"
            :key="def.id"
            class="effectCardWrap"
            :data-effect-id="def.id"
            :data-effect-category="def.category"
            draggable="true"
            @pointerenter="ensureThumbnail(def)"
            @focusin="ensureThumbnail(def)"
            @dragstart="onEffectDragStart($event, def)"
            @dragend="emit('effectDragEnd')">
            <button
              type="button"
              class="effectCard"
              :class="{ applied: appliedIds.has(def.id) }"
              :disabled="applyState.disabled || !effectScopeSupported(def, applyState.scopes)"
              :aria-disabled="applyState.disabled || !effectScopeSupported(def, applyState.scopes)"
              :title="applyState.disabled ? applyState.reason : !effectScopeSupported(def, applyState.scopes) ? `${def.name}${def.scope === 'audio' ? '只作用于片段声音：请选音频片段或带原声的视频片段' : '只作用于画面：请选视频或图片片段'}` : `应用${def.name}：${def.description}`"
              @click="applyEffect(def)">
              <span class="effectThumb" :class="effectThumbClass(def.category)" :style="effectThumbStyle(def)" aria-hidden="true">
                <img v-if="thumbnailFor(def.id)" class="effectThumbImage" :src="thumbnailFor(def.id)" alt="" data-effect-thumbnail />
              </span>
              <span class="effectCardBody">
                <span class="effectCardName">
                  <span class="effectCardLabel">{{ def.name }}</span>
                  <span
                    v-if="effectExportOnlyNote(def)"
                    class="effectExport"
                    :title="effectExportOnlyNote(def)"
                    data-effect-export-note>导出生效</span>
                  <span v-if="appliedIds.has(def.id)" class="effectApplied" data-effect-applied>已应用</span>
                </span>
                <span class="effectCardMeta">{{ def.category }}<template v-if="def.scope === 'audio'"> · 音频</template></span>
                <span v-if="effectParamSummary(def)" class="effectCardParams">{{ effectParamSummary(def) }}</span>
              </span>
            </button>
            <button
              type="button"
              class="effectFavorite"
              :class="{ active: isFavorite(def.id) }"
              :aria-pressed="isFavorite(def.id)"
              :aria-label="isFavorite(def.id) ? `取消收藏${def.name}` : `收藏${def.name}`"
              :title="isFavorite(def.id) ? `取消收藏${def.name}` : `收藏${def.name}`"
              data-effect-favorite
              @click.stop="toggleFavorite(def)">
              <IconStarFilled v-if="isFavorite(def.id)" :size="12" />
              <IconStar v-else :size="12" />
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useWorkspaceStore } from "@/stores/workspace";
import { IconSearch, IconStar, IconStarFilled } from "@tabler/icons-vue";
import { locateClip, type Timeline, type TimelineEffectDefinition } from "@easyvideogen/node-shared/timeline";
import {
  appliedEffectIds,
  effectApplyState,
  effectCategoryTabs,
  effectScopeSupported,
  effectExportOnlyNote,
  effectParamSummary,
  effectThumbClass,
  effectThumbStyle,
  filterEffectDefinitions,
  type EffectCategoryFilter,
  type TimelineEffectCommandName,
} from "./effectsPanelHelpers";
import {
  pushRecentEffect,
  readEffectPreferences,
  toggleEffectFavorite,
  writeEffectFavorites,
  writeRecentEffects,
} from "./effectsPreferences";

const props = defineProps<{
  timeline: Timeline;
  clipId?: string;
  canEdit: boolean;
  /** 当前面板画布路径；缩略图需要它定位片段与素材。 */
  canvasPath?: string;
}>();

const emit = defineEmits<{
  command: [payload: { name: TimelineEffectCommandName; args: Record<string, unknown> }];
  effectDragStart: [payload: { effectId: string }];
  effectDragEnd: [];
}>();

const storedPreferences = readEffectPreferences();
const search = ref("");
const category = ref<EffectCategoryFilter>("全部");
const favorites = ref<string[]>(storedPreferences.favorites);
const recent = ref<string[]>(storedPreferences.recent);

// ACT: 缩略图按需取：指针进入卡片才请求真实素材帧，失败就保留渐变占位，不打扰用户。
const workspace = useWorkspaceStore();
const thumbnails = ref(new Map<string, string>());
const thumbnailPending = new Set<string>();
let thumbnailGeneration = 0;

watch(() => [props.clipId, props.canvasPath, props.timeline] as const, () => {
  thumbnailGeneration += 1;
  thumbnailPending.clear();
  thumbnails.value = new Map();
});

function thumbnailFor(effectId: string): string | undefined {
  return thumbnails.value.get(effectId);
}

async function ensureThumbnail(def: TimelineEffectDefinition) {
  if (def.scope !== "video") return;
  if (thumbnails.value.has(def.id) || thumbnailPending.has(def.id)) return;
  const directory = workspace.project?.directory ?? "";
  const canvasPath = props.canvasPath ?? "";
  const clipId = props.clipId ?? "";
  if (!directory || !canvasPath || !clipId) return;
  thumbnailPending.add(def.id);
  const generation = thumbnailGeneration;
  try {
    const response = await fetch("/api/timeline/effectThumbnail", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({ directory, canvasPath, clipId, effectId: def.id, params: {} }),
    });
    const payload = await response.json() as { code?: number; data?: { dataUrl?: string } };
    if (generation !== thumbnailGeneration) return;
    const dataUrl = payload.code === 200 ? payload.data?.dataUrl : undefined;
    if (!dataUrl) return;
    const next = new Map(thumbnails.value);
    next.set(def.id, dataUrl);
    thumbnails.value = next;
  } catch {
    // 缩略图只是辅助信息；FFmpeg 不可用或抽帧失败时保持渐变占位。
  } finally {
    thumbnailPending.delete(def.id);
  }
}

const targetClip = computed(() => props.clipId ? locateClip(props.timeline, props.clipId)?.clip : undefined);
const applyState = computed(() => effectApplyState(props.timeline, props.clipId, props.canEdit));
const appliedIds = computed(() => appliedEffectIds(targetClip.value));
const appliedCount = computed(() => targetClip.value?.effects?.length ?? 0);
const filteredEffects = computed(() => filterEffectDefinitions(category.value, search.value, {
  favorites: favorites.value,
  recent: recent.value,
}));
const emptyHint = computed(() => {
  if (search.value.trim()) return "没有匹配的效果";
  if (category.value === "收藏") return "还没有收藏的效果：把鼠标移到效果卡片上，点右上角星标即可收藏。";
  if (category.value === "最近") return "还没有最近使用的效果：应用后会出现在这里。";
  return "没有匹配的效果";
});

function isFavorite(id: string): boolean {
  return favorites.value.includes(id);
}

function toggleFavorite(def: TimelineEffectDefinition) {
  favorites.value = toggleEffectFavorite(favorites.value, def.id);
  writeEffectFavorites(favorites.value);
}

function rememberRecent(id: string) {
  recent.value = pushRecentEffect(recent.value, id);
  writeRecentEffects(recent.value);
}

/** 拖拽效果到片段：把效果 id 放进 dataTransfer，落在时间轴片段上直接应用。 */
function onEffectDragStart(event: DragEvent, def: TimelineEffectDefinition) {
  emit("effectDragStart", { effectId: def.id });
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData("application/x-easyvideogen-effect", def.id);
  event.dataTransfer.setData("text/plain", def.id);
}

function applyEffect(def: TimelineEffectDefinition) {
  const clipId = props.clipId;
  if (!clipId || applyState.value.disabled || !effectScopeSupported(def, applyState.value.scopes)) return;
  emit("command", { name: "addClipEffect", args: { clipId, effectId: def.id } });
  // ACT: 命令由父面板同步执行且不回传结果；面板已按同一口径校验，通过校验即记录最近使用。
  rememberRecent(def.id);
}
</script>

<style scoped lang="scss">
.effectsPanel {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
}

.effectsSearch {
  flex: 0 0 auto;

  :deep(.el-input__inner) {
    font-size: 12px;
  }
}

.effectsBody {
  display: grid;
  grid-template-columns: 58px minmax(0, 1fr);
  gap: 6px;
  flex: 1;
  min-height: 0;
}

.effectsCategories {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  overflow-y: auto;
}

.effectCategory {
  padding: 3px 4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--el-text-color-secondary);
  font: inherit;
  font-size: 11px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--el-fill-color-light);
    color: var(--el-text-color-primary);
  }

  &.active {
    background: color-mix(in srgb, var(--el-color-primary) 14%, transparent);
    color: var(--el-color-primary);
  }
}

.effectsContent {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
}

.effectsNotice {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.effectsEmpty {
  margin: 0;
  color: var(--el-text-color-placeholder);
  font-size: 11px;
}

.effectGrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  gap: 6px;
}

.effectCardWrap {
  position: relative;
  display: flex;
  min-width: 0;

  &:hover .effectFavorite,
  &:focus-within .effectFavorite {
    opacity: 1;
  }
}

.effectFavorite {
  position: absolute;
  top: 4px;
  right: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: color-mix(in srgb, #000 30%, transparent);
  color: color-mix(in srgb, #fff 82%, transparent);
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s ease;

  &:focus-visible,
  &.active {
    opacity: 1;
  }

  &.active {
    color: var(--el-color-warning);
  }
}

.effectThumbImage {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.effectCard {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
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

.effectThumb {
  position: relative;
  display: block;
  aspect-ratio: 16 / 10;
  width: 100%;
  overflow: hidden;
  border-radius: 4px;
  background:
    radial-gradient(circle at 30% 25%, rgba(255, 255, 255, 0.6), transparent 42%),
    linear-gradient(135deg, var(--effectThumbA, #5b7cfa), var(--effectThumbB, #2fbf8f));
  transform-origin: center;

  &::after {
    content: "";
    position: absolute;
    inset: 18% 26%;
    border-radius: 999px;
    background: color-mix(in srgb, #fff 32%, transparent);
  }

  &:has(.effectThumbImage)::after {
    display: none;
  }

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

.effectCardBody {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.effectCardName {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
  font-size: 12px;
}

.effectCardLabel {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.effectApplied {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--el-color-primary) 16%, transparent);
  color: var(--el-color-primary);
  font-size: 10px;
  line-height: 14px;
}

.effectExport {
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

.effectCardMeta {
  color: var(--el-text-color-secondary);
  font-size: 10px;
}

.effectCardParams {
  overflow: hidden;
  color: var(--el-text-color-placeholder);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
