<template>
  <el-dialog :model-value="visible" title="时间轴编排" width="min(1060px, calc(100vw - 32px))"
    append-to-body :close-on-click-modal="false" @update:model-value="value => { if (!value) emit('cancel'); }"
    data-timeline-compose-dialog>
    <template v-if="stage === 'settings'">
      <div class="composeControls">
        <label>排列顺序
          <el-select :model-value="order" @update:model-value="emit('update:order', $event)">
            <el-option label="镜头编号" value="shot" /><el-option label="勾选顺序" value="picked" />
            <el-option label="素材名称" value="name" />
          </el-select>
        </label>
        <label>默认展示时长（秒）<el-input-number :model-value="defaultSeconds" :min="0.5" :max="60" :step="0.5"
          @update:model-value="emit('update:defaultSeconds', $event ?? 5)" /></label>
        <label>配乐起点（秒）<el-input-number :model-value="musicSeconds" :min="0"
          @update:model-value="emit('update:musicSeconds', $event ?? 0)" /></label>
      </div>
      <p>视频和音频使用完整源时长；默认时长用于图片、字幕和探测失败的媒体。</p>
      <el-table :data="assets" max-height="440" row-key="key" data-compose-settings>
        <el-table-column label="素材" min-width="180"><template #default="{ row }">{{ row.name }}</template></el-table-column>
        <el-table-column label="用途" width="145"><template #default="{ row }">
          <el-select :model-value="row.purpose" @update:model-value="emit('purpose', row.key, $event)">
            <el-option v-for="purpose in assetPurposeOptions[row.kind as TimelineAssetKind]" :key="purpose"
              :label="assetPurposeLabels[purpose]" :value="purpose" />
          </el-select>
        </template></el-table-column>
        <el-table-column label="字幕正文" min-width="300"><template #default="{ row }">
          <template v-if="row.purpose === 'subtitle'">
            <el-input :model-value="subtitles[row.key]?.text ?? ''" type="textarea" :rows="2" placeholder="输入字幕正文"
              @update:model-value="emit('subtitle', row.key, $event)" />
            <el-button size="small" :disabled="!subtitles[row.key]?.text.trim() || subtitles[row.key]?.confirmed"
              @click="emit('confirmSubtitle', row.key)">{{ subtitles[row.key]?.confirmed ? '正文已确认' : '确认正文' }}</el-button>
          </template>
          <span v-else>{{ row.shotNumber ? `镜头 ${row.shotNumber}` : row.candidateShotNumber ? `候选镜头 ${row.candidateShotNumber}` : '—' }}</span>
        </template></el-table-column>
      </el-table>
    </template>
    <template v-else-if="stage === 'probing'">
      <p role="status">正在探测媒体时长并生成编排预览…</p>
    </template>
    <template v-else-if="preview">
      <p data-compose-counts>已选 {{ assets.length }} 项 · 将加入 {{ preview.placements.length }} 项 · 跳过 {{ preview.skipped.length }} 项</p>
      <p v-if="stale" class="composeWarning">编排依据已变化，确认时会重新生成预览，请再次核对。</p>
      <el-table :data="preview.placements" max-height="340" data-compose-preview>
        <el-table-column label="素材" min-width="150"><template #default="{ row }">{{ row.asset.name }}</template></el-table-column>
        <el-table-column label="用途" width="70"><template #default="{ row }">{{ assetPurposeLabels[row.asset.purpose as AssetPurpose] }}</template></el-table-column>
        <el-table-column label="目标轨" min-width="110"><template #default="{ row }">{{ trackName(row.trackId) }}</template></el-table-column>
        <el-table-column label="起点" width="90"><template #default="{ row }">{{ seconds(row.actualStartTicks) }}s</template></el-table-column>
        <el-table-column label="时长" width="90"><template #default="{ row }">{{ seconds(row.actualDurationTicks) }}s</template></el-table-column>
        <el-table-column label="对齐依据" min-width="135"><template #default="{ row }">{{ alignmentLabels[row.alignment as PlacementAlignment] }}{{ row.matchedShotId ? ` · ${row.matchedShotId}` : '' }}</template></el-table-column>
        <el-table-column label="说明 / 字幕正文" min-width="200"><template #default="{ row }">{{ [row.note, row.asset.subtitleText].filter(Boolean).join('；') || '—' }}</template></el-table-column>
      </el-table>
      <el-table v-if="preview.skipped.length" :data="preview.skipped" max-height="200" data-compose-skipped>
        <el-table-column label="跳过素材" min-width="180"><template #default="{ row }">{{ row.asset.name }}</template></el-table-column>
        <el-table-column prop="reason" label="原因" min-width="260" />
      </el-table>
    </template>
    <template #footer>
      <el-button @click="emit('cancel')">取消</el-button>
      <el-button v-if="stage === 'preview'" @click="emit('settings')">返回设置</el-button>
      <el-button v-if="stage === 'settings'" type="primary" :disabled="!assets.length" @click="emit('preview')">生成编排预览</el-button>
      <el-button v-if="stage === 'preview'" type="primary" :disabled="!preview?.placements.length || busy"
        :loading="busy" @click="emit('confirm')">{{ stale ? '重新生成预览' : '确认加入' }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { assetPurposeLabels, assetPurposeOptions, type AssetArrangeOrder, type AssetPurpose,
  type ComposableAsset, type PlacementAlignment, type TimelineAssetKind } from "@easyvideogen/node-shared/timeline";
import type { CompositionPreview } from "./timelineComposition";

const props = defineProps<{
  visible: boolean; stage: "settings" | "probing" | "preview";
  assets: ComposableAsset[]; subtitles: Record<string, { text: string; confirmed: boolean }>;
  order: AssetArrangeOrder; defaultSeconds: number; musicSeconds: number;
  preview?: CompositionPreview; busy: boolean; stale: boolean;
}>();
const emit = defineEmits<{
  cancel: []; settings: []; preview: []; confirm: [];
  purpose: [key: string, purpose: AssetPurpose]; subtitle: [key: string, text: string]; confirmSubtitle: [key: string];
  "update:order": [value: AssetArrangeOrder]; "update:defaultSeconds": [value: number]; "update:musicSeconds": [value: number];
}>();
const alignmentLabels: Record<PlacementAlignment, string> = {
  mainline: "主线追加", "shot-new": "本次镜头", "shot-existing": "已有镜头", bed: "配乐起点",
};
function seconds(ticks: number | undefined) { return ((ticks ?? 0) / (props.preview?.candidateTimeline.timebase ?? 90000)).toFixed(3); }
function trackName(id: string) {
  const tracks = props.preview?.candidateTimeline.tracks ?? [];
  const index = tracks.findIndex(track => track.id === id);
  return `${index + 1} · ${tracks[index]?.name ?? id}`;
}
</script>

<style scoped>
.composeControls { display: flex; gap: 20px; flex-wrap: wrap; margin-bottom: 16px; }
.composeControls label { display: flex; flex-direction: column; gap: 8px; min-width: 160px; }
.composeControls .el-select { width: 160px; }
.composeWarning { color: var(--el-color-warning); }
</style>
