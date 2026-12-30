<template>
  <section v-if="suggestions.length" class="suggestionReview" data-timeline-suggestions aria-label="Agent 修改建议">
    <header class="reviewHeader">
      <span class="reviewTitle">Agent 修改建议</span>
      <span class="reviewCount" data-suggestion-count>{{ suggestions.length }} 条待复核</span>
    </header>
    <ul class="suggestionList">
      <li v-for="item in suggestions" :key="item.suggestionId" class="suggestionCard" :data-suggestion-id="item.suggestionId">
        <div class="cardHeader">
          <h3 class="cardTitle">{{ item.title }}</h3>
          <span class="cardTime">{{ timeLabel(item.createdAt) }}</span>
        </div>
        <p v-if="item.summary" class="cardSummary">{{ item.summary }}</p>
        <ul class="commandList" aria-label="建议包含的命令">
          <li v-for="(command, index) in item.commands" :key="`${command.name}-${index}`" class="commandItem">
            <span class="commandLabel">{{ commandLabel(command) }}</span>
            <span v-if="commandTarget(command)" class="commandTarget">{{ commandTarget(command) }}</span>
          </li>
        </ul>
        <ul v-if="locateItems(item).length" class="locateList" data-suggestion-locate aria-label="建议定位">
          <li v-for="entry in locateItems(item)" :key="entry.index">
            <button type="button" class="locateItem" :data-locate-kind="entry.kind" :data-locate-ticks="entry.ticks" :aria-label="`定位到${entry.label}，第 ${entry.ticks} tick`" @click="locate(item.suggestionId, entry)">
              <icon-plus v-if="entry.glyph === 'plus'" :size="14" aria-hidden="true" />
              <icon-slash v-else-if="entry.glyph === 'slash'" class="mutedGlyph" :size="14" aria-hidden="true" />
              <icon-alert-triangle v-else class="warningGlyph" :size="14" aria-hidden="true" />
              <span>{{ entry.label }}</span>
              <span class="locateTicks">{{ entry.ticks }} tick</span>
            </button>
          </li>
        </ul>
        <p class="diffSummary" data-suggestion-diff>{{ diffSummary(item) }}</p>
        <ul v-if="item.warnings.length" class="warningList" data-suggestion-warnings aria-label="建议注意事项">
          <li v-for="(warning, index) in item.warnings" :key="index">{{ warning }}</li>
        </ul>
        <div class="cardActions">
          <el-button
            size="small"
            type="primary"
            :disabled="!canAccept"
            :title="acceptTitle"
            data-suggestion-accept
            @click="emit('accept', item.suggestionId)">接受</el-button>
          <el-button
            size="small"
            text
            title="拒绝并移除这条建议；不会改动时间轴"
            data-suggestion-reject
            @click="emit('reject', item.suggestionId)">拒绝</el-button>
        </div>
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { IconAlertTriangle, IconPlus, IconSlash } from "@tabler/icons-vue";
import { locateSuggestionChanges, type SuggestionLocateItem } from "./suggestionLocate";
import { timelineEditEntry, type TimelineEditCommand } from "@easyvideogen/node-shared/timeline";
import type { PendingTimelineSuggestion } from "@/stores/timeline";

const props = defineProps<{
  suggestions: PendingTimelineSuggestion[];
  canAccept: boolean;
}>();

const emit = defineEmits<{
  accept: [suggestionId: string];
  reject: [suggestionId: string];
  /** 逐项定位：只请求视口滚动与临时高亮，不改草稿与选区。 */
  locate: [target: { suggestionId: string; item: SuggestionLocateItem }];
}>();

function locateItems(item: PendingTimelineSuggestion) {
  return locateSuggestionChanges(item.diff);
}

function locate(suggestionId: string, item: SuggestionLocateItem) {
  emit("locate", { suggestionId, item });
}

const acceptTitle = computed(() => props.canAccept
  ? "接受并把这条建议应用到时间轴（可撤销）"
  : "时间轴当前不可编辑，请先处理只读、保存冲突或待核对状态");

function commandLabel(command: TimelineEditCommand) {
  return timelineEditEntry(command.name)?.label ?? command.name;
}

function commandTarget(command: TimelineEditCommand) {
  const args = command.args as { clipId?: unknown; trackId?: unknown; assetRef?: { assetId?: unknown } };
  if (typeof args.clipId === "string" && args.clipId) return `片段 ${args.clipId}`;
  if (typeof args.trackId === "string" && args.trackId) return `轨道 ${args.trackId}`;
  if (typeof args.assetRef?.assetId === "string" && args.assetRef.assetId) return `素材 ${args.assetRef.assetId}`;
  return "";
}

function diffSummary(item: PendingTimelineSuggestion) {
  const diff = item.diff;
  // ACT: 建议只认它自己的预览；基线变化后直接作废，不存在「按当前时间轴重算差异」。
  if (!diff || !diff.changes.length) return "这条建议没有可展示的差异预览，接受时按已算好的预览提交。";
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const change of diff.changes) {
    if (change.kind === "added") added += 1;
    else if (change.kind === "removed") removed += 1;
    else changed += 1;
  }
  const parts = [added ? `新增 ${added} 处` : "", removed ? `移除 ${removed} 处` : "", changed ? `修改 ${changed} 处` : ""].filter(Boolean);
  const affected = new Set([...diff.affectedClipIds, ...diff.affectedTrackIds]).size;
  return `共 ${diff.changes.length} 处改动：${parts.join("、")}${affected ? `，涉及 ${affected} 个片段/轨道` : ""}。`;
}

function timeLabel(createdAt: number) {
  return new Date(createdAt).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
}
</script>

<style scoped lang="scss">
.suggestionReview {
  margin: 0 12px 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid color-mix(in srgb, var(--el-color-warning) 40%, var(--el-border-color));
  border-radius: var(--ui-radius-medium, 8px);
  background: color-mix(in srgb, var(--el-color-warning) 7%, transparent);
}

.reviewHeader {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.reviewTitle {
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.reviewCount {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.suggestionList {
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  list-style: none;
}

.suggestionCard {
  flex: 1 1 300px;
  min-width: 0;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid var(--el-border-color-light);
  border-radius: var(--ui-radius-medium, 8px);
  background: var(--el-bg-color);
}

.cardHeader {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.cardTitle {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.cardTime {
  flex: none;
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

.cardSummary {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-regular);
  white-space: pre-wrap;
}

.commandList {
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  list-style: none;
}

.commandItem {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--el-color-primary) 8%, transparent);
  font-size: 11px;
}

.commandLabel {
  color: var(--el-text-color-primary);
}

.commandTarget {
  color: var(--el-text-color-secondary);
}

.locateList {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;

  .locateItem {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    font-size: 11px;
    color: inherit;
    cursor: pointer;
    background: transparent;
    border: 1px solid var(--el-border-color);
    border-radius: var(--ui-radius-small, 4px);
  }

  .mutedGlyph { color: var(--el-text-color-disabled); }
  .warningGlyph { color: var(--el-color-warning); }
  .locateTicks { color: var(--el-text-color-secondary); }
}

.diffSummary {
  margin: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.warningList {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  color: var(--el-color-warning);
}

.cardActions {
  display: flex;
  align-items: center;
  gap: 6px;
}
</style>
