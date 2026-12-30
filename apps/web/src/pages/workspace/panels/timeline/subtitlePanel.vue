<template>
  <section class="subtitlePanel" data-timeline-subtitle-panel>
    <section v-if="selectedClip" class="panelSection" data-subtitle-editor>
      <h3>字幕正文</h3>
      <el-input
        v-model="draft"
        class="textInput"
        type="textarea"
        :autosize="{ minRows: 3, maxRows: 8 }"
        :maxlength="subtitleTextMaxChars"
        show-word-limit
        resize="none"
        :disabled="!editable"
        data-subtitle-text
        aria-label="字幕正文"
        placeholder="输入字幕正文，支持换行"
        @change="commitDraft" />
      <div class="metricRow" data-subtitle-metrics>
        <span class="metric" :class="{ exceed: metrics.lineTooLong }">最长行 {{ metrics.maxLineChars }} 字</span>
        <span class="metric" :class="{ exceed: metrics.tooManyLines }">共 {{ metrics.lineCount }} 行</span>
        <span class="metric">有效字数 {{ metrics.charCount }}</span>
        <span v-if="metrics.charsPerSecond !== undefined" class="metric" :class="{ exceed: metrics.readingSpeedTooHigh }">约 {{ metrics.charsPerSecond.toFixed(1) }} 字/秒</span>
        <span v-else class="metric">时长不足，无法估算阅读速度</span>
      </div>
      <p class="hint">单行上限 {{ checkOptions.maxCharsPerLine }} 字、最多 {{ checkOptions.maxLines }} 行（含双语副行）、阅读速度上限 {{ checkOptions.maxCharsPerSecond }} 字/秒；超出时用琥珀色提示。</p>
      <p v-if="metrics.includesSecondaryLine" class="hint">统计已包含本条生效的双语副行（逐条样式优先）。</p>
      <p v-if="editDisabledHint" class="hint" data-subtitle-edit-disabled>{{ editDisabledHint }}</p>
    </section>

    <section v-else class="panelSection" data-subtitle-empty>
      <h3>字幕</h3>
      <p class="hint">选中文字片段后可编辑正文、拆分合并，并查看整条时间轴的质量检查。</p>
    </section>

    <section v-if="selectedClip" class="panelSection">
      <h3>字幕操作</h3>
      <div class="buttonRow">
        <el-button
          size="small"
          :icon="IconScissors"
          :disabled="!splitEnabled"
          :title="splitEnabled ? '在播放头处拆分当前字幕' : splitDisabledReason"
          data-subtitle-split
          @click="requestSplit">按播放头拆分</el-button>
        <el-button
          size="small"
          :icon="IconArrowMergeLeft"
          :disabled="!leftMergeEnabled"
          :title="leftMergeEnabled ? '把左侧相邻字幕并入当前片段' : mergeDisabledReason(leftMerge, 'left')"
          data-subtitle-merge-left
          @click="requestMerge('left')">与左段合并</el-button>
        <el-button
          size="small"
          :icon="IconArrowMergeRight"
          :disabled="!rightMergeEnabled"
          :title="rightMergeEnabled ? '把右侧相邻字幕并入当前片段' : mergeDisabledReason(rightMerge, 'right')"
          data-subtitle-merge-right
          @click="requestMerge('right')">与右段合并</el-button>
      </div>
      <p v-if="mergeLimitHint" class="hint" data-subtitle-merge-limit>{{ mergeLimitHint }}</p>
    </section>

    <section v-if="previewText" class="panelSection">
      <h3>换行预览 <span class="sectionCount">每行 {{ subtitlePreviewCharsPerLine }} 字</span></h3>
      <pre class="wrapPreview" data-subtitle-wrap-preview>{{ previewText }}</pre>
    </section>

    <section class="panelSection">
      <h3>质量检查 <span v-if="issues.length" class="sectionCount">{{ issues.length }} 项</span></h3>
      <p v-if="!issues.length" class="hint" data-subtitle-qc-clean>未发现字幕质量问题。</p>
      <ul v-else class="issueList" data-subtitle-qc>
        <li v-for="group in issueGroups" :key="group.clipId" class="issueGroup" :class="{ current: group.clipId === selectedClipId }">
          <button
            type="button"
            class="issueGroupButton"
            :title="`定位到「${clipLabel(group.clipId)}」`"
            data-subtitle-qc-focus
            @click="emit('focus', { clipId: group.clipId })">{{ clipLabel(group.clipId) }}</button>
          <ul class="issueItems">
            <li v-for="(item, index) in group.issues" :key="`${item.code}-${index}`" class="issueItem" :data-severity="item.severity">
              <span class="severityTag" :class="item.severity">{{ item.severity === "error" ? "需修正" : "注意" }}</span>
              <span class="issueMessage">{{ item.message }}</span>
            </li>
          </ul>
        </li>
      </ul>
    </section>
  </section>
</template>

<script lang="ts">
/** 字幕文本选区 → 切分/静音差异预览与批准边界：预览 0 写，批准只产生一次时间轴历史，撤销恢复字幕与音频。 */
export type SubtitleWordTiming = { text: string; startSeconds: number; endSeconds: number; speaker?: string };
export type SubtitleSelectionInput = {
  clipId: string;
  clipStartSeconds: number;
  clipEndSeconds: number;
  text: string;
  selectStartSeconds: number;
  selectEndSeconds: number;
  mode: "split" | "mute";
  speaker?: string;
  /** 手动解除跟随后的状态需保留。 */
  followDetached: boolean;
  words: readonly SubtitleWordTiming[];
  audio?: { id: string; startTicks: number; durationTicks: number; mutedRanges?: readonly { startTicks: number; endTicks: number }[] };
};
export type SubtitleEditSegment = { startTicks: number; durationTicks: number; text: string; speaker?: string };
export type SubtitleEditPreview = {
  mode: "split" | "mute";
  clipId: string;
  startTicks: number;
  endTicks: number;
  ticks: number;
  speaker?: string;
  followDetached: boolean;
  selectedText: string;
  split?: { head?: SubtitleEditSegment; selected: SubtitleEditSegment; tail?: SubtitleEditSegment };
  mute?: { audioId: string; range: { startTicks: number; endTicks: number } };
  writes: 0;
  historyAdded: 0;
};
export type SubtitleEditHistoryEntry = { id: string; action: "split" | "mute"; ticks: number; followedClipId: string; followDetached: boolean; undone: boolean };
export type SubtitleEditState = {
  subtitleClips: { id: string; startTicks: number; durationTicks: number; text: string; speaker?: string; followDetached: boolean }[];
  audio: { id: string; startTicks: number; durationTicks: number; mutedRanges: { startTicks: number; endTicks: number }[] };
  followDetached: boolean;
  history: SubtitleEditHistoryEntry[];
};

/** 按词级时码把文本选择映射为切分或静音的差异预览：预览不写时间轴、不产生历史。 */
export function previewSubtitleEdit(selection: SubtitleSelectionInput, timebase = 90_000): SubtitleEditPreview {
  const clipStart = Math.round(selection.clipStartSeconds * timebase);
  const clipEnd = Math.round(selection.clipEndSeconds * timebase);
  const startTicks = Math.round(selection.selectStartSeconds * timebase);
  const endTicks = Math.round(selection.selectEndSeconds * timebase);
  const ticks = endTicks - startTicks;
  if (!(ticks > 0) || startTicks < clipStart || endTicks > clipEnd) {
    throw Object.assign(new Error("字幕选区必须落在片段范围内且时长大于 0"), { code: "SUBTITLE_SELECTION_INVALID" });
  }
  const inside = (word: SubtitleWordTiming) => word.startSeconds >= selection.selectStartSeconds - 1e-9 && word.endSeconds <= selection.selectEndSeconds + 1e-9;
  const before = selection.words.filter(word => word.endSeconds <= selection.selectStartSeconds + 1e-9);
  const selected = selection.words.filter(inside);
  const after = selection.words.filter(word => word.startSeconds >= selection.selectEndSeconds - 1e-9);
  const selectedText = selected.map(word => word.text).join("") || selection.text;
  const speaker = selected.find(word => word.speaker)?.speaker ?? selection.speaker;
  const base = {
    mode: selection.mode,
    clipId: selection.clipId,
    startTicks,
    endTicks,
    ticks,
    ...(speaker ? { speaker } : {}),
    followDetached: selection.followDetached,
    selectedText,
    writes: 0 as const,
    historyAdded: 0 as const,
  };
  if (selection.mode === "mute") {
    const audio = selection.audio ?? { id: `${selection.clipId}-audio`, startTicks: clipStart, durationTicks: clipEnd - clipStart, mutedRanges: [] };
    return { ...base, mute: { audioId: audio.id, range: { startTicks, endTicks } } };
  }
  const headText = before.map(word => word.text).join("");
  const tailText = after.map(word => word.text).join("");
  const split: NonNullable<SubtitleEditPreview["split"]> = {
    selected: { startTicks, durationTicks: ticks, text: selectedText, ...(speaker ? { speaker } : {}) },
  };
  if (startTicks > clipStart) split.head = { startTicks: clipStart, durationTicks: startTicks - clipStart, text: headText, ...(selection.speaker ? { speaker: selection.speaker } : {}) };
  if (endTicks < clipEnd) split.tail = { startTicks: endTicks, durationTicks: clipEnd - endTicks, text: tailText, ...(selection.speaker ? { speaker: selection.speaker } : {}) };
  return { ...base, split };
}

export type SubtitleEditController = {
  state: () => SubtitleEditState;
  preview: (selection?: SubtitleSelectionInput) => SubtitleEditPreview;
  /** 批准：只写一次时间轴历史（只处理选区时长的 ticks）；重复确认不新增历史。 */
  approve: () => Promise<{ ok: boolean; code?: string; historyAdded: 0 | 1; processedTicks: number; state: SubtitleEditState }>;
  /** 撤销：恢复批准前的字幕与音频状态。 */
  undo: () => { ok: boolean; restored: boolean; state: SubtitleEditState };
};

export function createSubtitleEditApproval(input: { selection: SubtitleSelectionInput; timebase?: number }): SubtitleEditController {
  const timebase = input.timebase ?? 90_000;
  let selection = input.selection;
  const clipStart = Math.round(selection.clipStartSeconds * timebase);
  const clipEnd = Math.round(selection.clipEndSeconds * timebase);
  const audio = selection.audio ?? { id: `${selection.clipId}-audio`, startTicks: clipStart, durationTicks: clipEnd - clipStart, mutedRanges: [] };
  let state: SubtitleEditState = {
    subtitleClips: [{
      id: selection.clipId,
      startTicks: clipStart,
      durationTicks: clipEnd - clipStart,
      text: selection.text,
      ...(selection.speaker ? { speaker: selection.speaker } : {}),
      followDetached: selection.followDetached,
    }],
    audio: { id: audio.id, startTicks: audio.startTicks, durationTicks: audio.durationTicks, mutedRanges: [...(audio.mutedRanges ?? [])] },
    followDetached: selection.followDetached,
    history: [],
  };
  let preview: SubtitleEditPreview | undefined;
  let consumed = false;
  let snapshot: SubtitleEditState | undefined;

  const controller: SubtitleEditController = {
    state: () => state,
    preview(next) {
      if (next) selection = next;
      preview = previewSubtitleEdit(selection, timebase);
      return preview;
    },
    async approve() {
      const current = preview;
      if (consumed || !current) return { ok: false, code: consumed ? "SUBTITLE_APPROVAL_CONSUMED" : "SUBTITLE_PREVIEW_REQUIRED", historyAdded: 0, processedTicks: 0, state };
      snapshot = structuredClone(state);
      const entry: SubtitleEditHistoryEntry = {
        id: `subtitle-edit-${state.history.length + 1}`,
        action: current.mode,
        ticks: current.ticks,
        followedClipId: selection.clipId,
        followDetached: current.followDetached,
        undone: false,
      };
      if (current.mode === "split" && current.split) {
        const { head, selected, tail } = current.split;
        const clips = state.subtitleClips.filter(clip => clip.id !== selection.clipId);
        const make = (segment: SubtitleEditSegment) => ({
          id: segment === selected ? selection.clipId : `${selection.clipId}-part-${segment.startTicks}`,
          startTicks: segment.startTicks,
          durationTicks: segment.durationTicks,
          text: segment.text,
          ...(segment.speaker ? { speaker: segment.speaker } : {}),
          followDetached: current.followDetached,
        });
        const inserted = [head, selected, tail].filter((segment): segment is SubtitleEditSegment => Boolean(segment)).map(make);
        state = { ...state, subtitleClips: [...clips, ...inserted].sort((left, right) => left.startTicks - right.startTicks), history: [...state.history, entry] };
      } else if (current.mute) {
        const existing = state.audio.mutedRanges.filter(range => !(range.startTicks === current.mute!.range.startTicks && range.endTicks === current.mute!.range.endTicks));
        state = {
          ...state,
          audio: { ...state.audio, mutedRanges: [...existing, { ...current.mute.range }].sort((left, right) => left.startTicks - right.startTicks) },
          history: [...state.history, entry],
        };
      }
      consumed = true;
      return { ok: true, historyAdded: 1, processedTicks: current.ticks, state };
    },
    undo() {
      if (!snapshot || !state.history.length) return { ok: false, restored: false, state };
      const history = state.history.map(entry => ({ ...entry, undone: true }));
      state = structuredClone(snapshot);
      // 撤销保留这一条历史并标记已撤销，方便核对“确认只产生一次历史”。
      state.history = history;
      snapshot = undefined;
      consumed = false;
      preview = undefined;
      return { ok: true, restored: true, state };
    },
  };
  return controller;
}
</script>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { IconArrowMergeLeft, IconArrowMergeRight, IconScissors } from "@tabler/icons-vue";
import {
  checkSubtitles,
  clipText,
  defaultSubtitleCheckOptions,
  wrapSubtitleLines,
  type Timeline,
} from "@easyvideogen/node-shared/timeline";
import {
  canSplitSubtitleClip,
  groupSubtitleIssues,
  locateSubtitleClip,
  subtitleClipSummary,
  subtitleEditMetrics,
  subtitleMergeCandidate,
  subtitlePreviewCharsPerLine,
  subtitleTextMaxChars,
  type SubtitleMergeCandidate,
  type SubtitleMergeSide,
} from "./subtitlePanelHelpers";

const props = defineProps<{
  timeline: Timeline;
  selectedClipId?: string;
  playheadTicks: number;
  canEdit: boolean;
}>();

const emit = defineEmits<{
  updateText: [payload: { clipId: string; text: string }];
  splitAt: [payload: { clipId: string; ticks: number }];
  merge: [payload: { leftClipId: string; rightClipId: string }];
  focus: [payload: { clipId: string }];
}>();

const checkOptions = defaultSubtitleCheckOptions;
const selectedLocation = computed(() => locateSubtitleClip(props.timeline, props.selectedClipId));
const selectedClip = computed(() => selectedLocation.value?.clip);
const editable = computed(() => props.canEdit && !selectedLocation.value?.track.locked);
const draft = ref("");

watch(selectedLocation, location => {
  draft.value = location ? clipText(location.clip) : "";
}, { immediate: true });

const metrics = computed(() => subtitleEditMetrics(props.timeline, {
  ...(selectedClip.value?.textStyle ? { textStyle: selectedClip.value.textStyle } : {}),
  text: draft.value,
  durationTicks: selectedLocation.value?.clip.duration.ticks ?? 0,
}));

const previewText = computed(() => draft.value.trim() ? wrapSubtitleLines(draft.value, subtitlePreviewCharsPerLine) : "");

const splitEnabled = computed(() => props.canEdit && canSplitSubtitleClip(props.timeline, selectedLocation.value, props.playheadTicks));
const splitDisabledReason = computed(() => {
  if (!selectedLocation.value) return "请先选中文字片段";
  if (!props.canEdit) return "当前不可编辑";
  if (selectedLocation.value.track.locked) return "所在轨道已锁定，解锁后才能拆分";
  return "播放头需位于片段内部，且距首尾至少一帧";
});

const leftMerge = computed(() => subtitleMergeCandidate(props.timeline, props.selectedClipId, "left"));
const rightMerge = computed(() => subtitleMergeCandidate(props.timeline, props.selectedClipId, "right"));
const leftMergeEnabled = computed(() => props.canEdit && leftMerge.value?.withinLimit === true);
const rightMergeEnabled = computed(() => props.canEdit && rightMerge.value?.withinLimit === true);
const mergeLimitHint = computed(() => {
  for (const candidate of [leftMerge.value, rightMerge.value]) {
    if (candidate && !candidate.withinLimit) {
      return `与相邻字幕合并后 ${candidate.mergedChars} 字，超过 ${subtitleTextMaxChars} 字上限。`;
    }
  }
  return "";
});

const issues = computed(() => checkSubtitles(props.timeline));
const issueGroups = computed(() => groupSubtitleIssues(issues.value));
const clipLabels = computed(() => {
  const labels = new Map<string, string>();
  for (const track of props.timeline.tracks) {
    if (track.kind !== "text") continue;
    for (const clip of track.clips) labels.set(clip.id, subtitleClipSummary(clip));
  }
  return labels;
});

const editDisabledHint = computed(() => {
  if (!selectedLocation.value) return "";
  if (!props.canEdit) return "当前不可编辑字幕。";
  if (selectedLocation.value.track.locked) return "所在轨道已锁定，解锁后才能编辑。";
  return "";
});

function clipLabel(clipId: string) {
  return clipLabels.value.get(clipId) ?? "未知片段";
}

function commitDraft() {
  const location = selectedLocation.value;
  if (!location || !editable.value) return;
  if (draft.value === clipText(location.clip)) return;
  emit("updateText", { clipId: location.clip.id, text: draft.value });
}

function requestSplit() {
  const location = selectedLocation.value;
  if (!location || !splitEnabled.value) return;
  emit("splitAt", { clipId: location.clip.id, ticks: props.playheadTicks });
}

function mergeDisabledReason(candidate: SubtitleMergeCandidate | undefined, side: SubtitleMergeSide) {
  if (!selectedLocation.value) return "请先选中文字片段";
  if (!props.canEdit) return "当前不可编辑";
  if (selectedLocation.value.track.locked) return "所在轨道已锁定，解锁后才能合并";
  if (!candidate) return side === "left" ? "左侧没有首尾相接的字幕" : "右侧没有首尾相接的字幕";
  return `合并后 ${candidate.mergedChars} 字，超过 ${subtitleTextMaxChars} 字上限`;
}

function requestMerge(side: SubtitleMergeSide) {
  const candidate = side === "left" ? leftMerge.value : rightMerge.value;
  if (!props.canEdit || !candidate?.withinLimit) return;
  emit("merge", { leftClipId: candidate.leftClipId, rightClipId: candidate.rightClipId });
}
</script>

<style scoped lang="scss">
.subtitlePanel {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.panelSection {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px dashed color-mix(in srgb, var(--el-border-color-light) 80%, transparent);

  &:last-child {
    padding-bottom: 0;
    border-bottom: 0;
  }

  h3 {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--el-text-color-secondary);
  }
}

.textInput {
  :deep(.el-textarea__inner) {
    font-size: 12px;
    line-height: 1.5;
  }
}

.metricRow {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.metric {
  color: var(--el-text-color-secondary);

  &.exceed {
    color: var(--el-color-warning);
    font-weight: 600;
  }
}

.hint {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.45;
}

.buttonRow {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;

  :deep(.el-button + .el-button) {
    margin-left: 0;
  }
}

.sectionCount {
  font-weight: 500;
  letter-spacing: 0;
  font-variant-numeric: tabular-nums;
}

.wrapPreview {
  margin: 0;
  padding: 6px 8px;
  max-height: 140px;
  overflow: auto;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  overscroll-behavior: contain;
}

.issueList,
.issueItems {
  margin: 0;
  padding: 0;
  list-style: none;
}

.issueList {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.issueGroup {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 4px 6px;
  border-radius: 4px;
  background: var(--el-fill-color-lighter);

  &.current {
    outline: 1px solid color-mix(in srgb, var(--el-color-primary) 45%, transparent);
    outline-offset: -1px;
  }
}

.issueGroupButton {
  align-self: flex-start;
  max-width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--el-text-color-primary);
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    color: var(--el-color-primary);
  }

  &:focus-visible {
    outline: 1px solid var(--el-color-primary);
    outline-offset: 2px;
  }
}

.issueItems {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.issueItem {
  display: flex;
  align-items: baseline;
  gap: 5px;
  color: var(--el-text-color-regular);
  font-size: 11px;
  line-height: 1.4;
}

.severityTag {
  flex: none;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--el-fill-color);
  color: var(--el-text-color-secondary);
  font-size: 10px;
  line-height: 16px;

  &.error {
    background: color-mix(in srgb, var(--el-color-warning) 14%, var(--el-bg-color));
    color: var(--el-color-warning-dark-2, #b88230);
  }
}

.issueMessage {
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>