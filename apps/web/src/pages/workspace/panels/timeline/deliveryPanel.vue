<template>
  <el-dialog
    v-model="visible"
    class="timelineDeliveryDialog"
    title="交付验收"
    width="min(560px, calc(100vw - 32px))"
    alignCenter
    appendToBody
    :closeOnClickModal="false"
    data-timeline-delivery-dialog>
    <div class="deliveryBody">
      <section class="deliverySection">
        <div class="sectionHeader">
          <h3>交付合同</h3>
          <el-switch v-model="draft.enabled" size="small" data-timeline-delivery-enabled />
        </div>
        <p class="hint">
          启用后导出会带上交付合同并做核验；关闭时按旧行为导出，不校验声音、字幕与响度。
        </p>
      </section>

      <section class="deliverySection">
        <h3>声音交付</h3>
        <el-radio-group v-model="draft.soundMode" size="small" :disabled="!draft.enabled" data-timeline-delivery-sound-mode>
          <el-radio-button value="native">原声</el-radio-button>
          <el-radio-button value="post">后期声音</el-radio-button>
          <el-radio-button value="none">无声</el-radio-button>
        </el-radio-group>
        <p class="hint">原声=使用视频自带声音；后期=配音/音效/音乐单独交付；无声=成片不能有音轨。</p>

        <template v-if="draft.soundMode === 'post'">
          <div class="subHeader">
            <span>后期媒体（{{ selectedPaths.length }}/{{ deliveryPathLimit }}）</span>
            <span class="hint">无法判定类别的按音乐归入</span>
          </div>
          <ul v-if="selectedPaths.length" class="pathList" data-timeline-delivery-selected>
            <li v-for="item in selectedPaths" :key="item.path" class="pathItem">
              <span class="pathText" :title="item.path">{{ item.path }}</span>
              <span class="pathCategory">{{ item.label }}</span>
              <el-button text size="small" :disabled="!draft.enabled" data-timeline-delivery-remove @click="removePath(item)">移除</el-button>
            </li>
          </ul>
          <p v-else class="hint" data-timeline-delivery-selected-empty>还没有勾选后期媒体；可从下方时间轴音频轨候选中选择，或手动输入路径。</p>

          <div class="candidateList" data-timeline-delivery-candidates>
            <p v-if="!candidates.length" class="hint">时间轴音频轨没有可用素材；仍可手动输入工作区相对路径。</p>
            <div v-for="candidate in candidates" :key="candidate.path" class="candidateItem">
              <el-checkbox
                :model-value="isSelected(candidate.path)"
                :disabled="!draft.enabled"
                :aria-label="`选择后期媒体 ${candidate.path}`"
                @change="toggleCandidate(candidate)" />
              <span class="pathText" :title="(candidate.name ? candidate.name + ' · ' : '') + candidate.path">{{ candidate.name ? `${candidate.name} · ` : "" }}{{ candidate.path }}</span>
              <span class="pathCategory">{{ categoryLabel(candidate.category) }}</span>
            </div>
          </div>

          <div class="manualRow">
            <el-input
              v-model="manualInput"
              size="small"
              :disabled="!draft.enabled"
              placeholder="工作区相对路径，如 assets/audio/voiceover.wav"
              aria-label="手动输入后期媒体路径"
              data-timeline-delivery-manual
              @keyup.enter="addManualPath" />
            <el-button size="small" :disabled="!draft.enabled" data-timeline-delivery-manual-add @click="addManualPath">添加</el-button>
          </div>
          <p class="hint">手动输入最多 {{ deliveryPathLimit }} 条；路径相对工作区根目录，不能是绝对路径或包含 ..。</p>
        </template>
      </section>

      <section class="deliverySection">
        <h3>字幕</h3>
        <div class="switchRow">
          <el-switch v-model="draft.subtitles" size="small" :disabled="!draft.enabled" data-timeline-delivery-subtitles />
          <span>要求成片带字幕（需要时间轴有真实字幕文本）</span>
        </div>
      </section>

      <section class="deliverySection">
        <h3>响度规格</h3>
        <div class="loudnessGrid">
          <label class="loudnessField">
            <span>目标响度（LUFS）</span>
            <el-input-number v-model="draft.loudness.targetLufs" :min="-70" :max="0" :step="0.5" :precision="1" :controls="false" :disabled="!draft.enabled" :value-on-clear="undefined" data-timeline-delivery-target-lufs />
          </label>
          <label class="loudnessField">
            <span>允许偏差（LU）</span>
            <el-input-number v-model="draft.loudness.toleranceLufs" :min="0" :max="30" :step="0.1" :precision="1" :controls="false" :disabled="!draft.enabled" :value-on-clear="undefined" data-timeline-delivery-tolerance-lufs />
          </label>
          <label class="loudnessField">
            <span>true peak 上限（dBFS）</span>
            <el-input-number v-model="draft.loudness.maxTruePeakDbfs" :min="-70" :max="20" :step="0.5" :precision="1" :controls="false" :disabled="!draft.enabled" :value-on-clear="undefined" data-timeline-delivery-max-true-peak />
          </label>
          <label class="loudnessField">
            <span>LRA 上限（LU）</span>
            <el-input-number v-model="draft.loudness.maxLra" :min="0" :max="60" :step="0.5" :precision="1" :controls="false" :disabled="!draft.enabled" :value-on-clear="undefined" data-timeline-delivery-max-lra />
          </label>
        </div>
        <p class="hint">留空的项不做判定；实测响度需要真实导出，由服务端 FFmpeg 采集后写入回执。</p>
      </section>

      <section class="deliverySection">
        <h3>镜头清单</h3>
        <p class="hint">镜头清单由 Agent 制作流程维护；手动导出可留空（合同 shots 传空数组）。</p>
      </section>

      <section v-if="receipt" class="deliverySection" data-timeline-delivery-receipt>
        <div class="sectionHeader">
          <h3>上次导出回执</h3>
          <span class="receiptState" :class="{ blocked: !receiptPassed }" :data-passed="receiptPassed ? 'true' : 'false'" data-timeline-delivery-receipt-state>
            {{ receiptPassed ? "交付核验通过" : receipt.ok ? "交付证据未核验" : "交付核验未通过" }}
          </span>
        </div>
        <ul class="evidenceList" data-timeline-delivery-evidence>
          <li
            v-for="row in evidenceRowsList"
            :key="row.key"
            class="evidenceRow"
            :data-evidence-key="row.key"
            :data-evidence-tone="row.tone">
            <span class="evidenceLabel">{{ row.label }}</span>
            <span class="evidenceValue" :class="{ warning: row.tone === 'warning' }">{{ row.value }}</span>
          </li>
        </ul>
        <p v-if="locatedClipId" class="hint" data-timeline-delivery-located>已定位到片段：{{ locatedClipId }}</p>
        <p v-if="receipt.loudness" class="hint" data-timeline-delivery-loudness>
          实测响度：
          <template v-if="receipt.loudness.integratedLufs !== undefined">integrated {{ receipt.loudness.integratedLufs.toFixed(1) }} LUFS</template>
          <template v-if="receipt.loudness.truePeakDbfs !== undefined"> · true peak {{ receipt.loudness.truePeakDbfs.toFixed(1) }} dBFS</template>
          <template v-if="receipt.loudness.lra !== undefined"> · LRA {{ receipt.loudness.lra.toFixed(1) }} LU</template>
        </p>
        <div v-if="issueGroups.errors.length" class="issueGroup" data-timeline-delivery-errors>
          <h4>阻断项（{{ issueGroups.errors.length }}）</h4>
          <ul class="issueList">
            <li v-for="(issue, index) in issueGroups.errors" :key="`error-${issue.code}-${index}`" class="issueItem" data-severity="error">
              <span class="issueMessage">{{ issueMessage(issue).body }}</span>
              <el-button
                v-if="issueLocatable(issue)"
                text
                size="small"
                data-timeline-delivery-locate
                @click="locate(issue)">定位片段</el-button>
              <el-button
                text
                size="small"
                :loading="recheckingCode === issue.code"
                :disabled="!canRecheck"
                :title="canRecheck ? '对当前时间轴重新核验这条问题' : '修正时间轴后先保存快照，再复检'"
                data-timeline-delivery-recheck
                @click="recheck(issue.code)">复检</el-button>
              <span v-if="recheckNotices[issue.code]" class="recheckNotice" data-timeline-delivery-recheck-notice>{{ recheckNotices[issue.code] }}</span>
              <details v-if="issueMessage(issue).detail" class="technicalDetails" data-timeline-delivery-technical>
                <summary>技术详情</summary>
                <pre class="technicalBody">{{ issueMessage(issue).detail }}</pre>
              </details>
            </li>
          </ul>
        </div>
        <div v-if="issueGroups.warnings.length" class="issueGroup" data-timeline-delivery-warnings>
          <h4>需注意（{{ issueGroups.warnings.length }}）</h4>
          <ul class="issueList">
            <li v-for="(issue, index) in issueGroups.warnings" :key="`warning-${issue.code}-${index}`" class="issueItem" data-severity="warning">
              <span class="issueMessage">{{ issueMessage(issue).body }}</span>
              <el-button
                v-if="issueLocatable(issue)"
                text
                size="small"
                data-timeline-delivery-locate
                @click="locate(issue)">定位片段</el-button>
              <el-button
                text
                size="small"
                :loading="recheckingCode === issue.code"
                :disabled="!canRecheck"
                :title="canRecheck ? '对当前时间轴重新核验这条问题' : '修正时间轴后先保存快照，再复检'"
                data-timeline-delivery-recheck
                @click="recheck(issue.code)">复检</el-button>
              <span v-if="recheckNotices[issue.code]" class="recheckNotice" data-timeline-delivery-recheck-notice>{{ recheckNotices[issue.code] }}</span>
              <details v-if="issueMessage(issue).detail" class="technicalDetails" data-timeline-delivery-technical>
                <summary>技术详情</summary>
                <pre class="technicalBody">{{ issueMessage(issue).detail }}</pre>
              </details>
            </li>
          </ul>
        </div>
        <p v-if="!receipt.issues.length" class="hint" data-timeline-delivery-clean>本次导出没有交付问题。</p>
        <p v-if="lastRecheckNotice" class="hint" data-timeline-delivery-last-recheck>{{ lastRecheckNotice }}</p>
        <p v-if="recheckError" class="recheckError" role="alert" data-timeline-delivery-recheck-error>{{ recheckError }}</p>
      </section>
    </div>
    <template #footer>
      <el-button type="primary" data-timeline-delivery-close @click="visible = false">关闭</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { ElMessage } from "element-plus";
import type { Timeline } from "@easyvideogen/node-shared/timeline";
import { recheckDeliveryFindings, TimelineExportError } from "./timelineExport";
import {
  evidenceRows,
  locateIssue,
  publicMessage,
  selectIssueTarget,
  type DeliveryEvidence,
  type EvidenceRow,
} from "./deliveryEvidenceView";
import {
  applyFindingRecheck,
  buildDeliveryContract,
  collectPostAudioCandidates,
  deliveryPathLimit,
  groupDeliveryIssues,
  normalizeDeliveryPath,
  type DeliveryAudioCandidate,
  type DeliveryIssue,
  type DeliveryPathCategory,
  type DeliveryReceipt,
  type DeliverySettings,
} from "./deliveryPanelHelpers";

const props = defineProps<{
  /** 面板编辑中的交付设置；由时间轴面板持有并持久化。 */
  settings: DeliverySettings;
  /** 当前时间轴（只读），用于生成后期声音候选。 */
  timeline: Timeline;
  /** 最近一次导出（或交付核验失败）的回执。 */
  receipt?: DeliveryReceipt;
  directory: string;
  canvasPath: string;
}>();

type DeliveryIssueEvidence = DeliveryIssue & { clipId?: string; fieldPath?: string; technicalDetail?: string };

const emit = defineEmits<{
  change: [settings: DeliverySettings];
  "update:receipt": [receipt: DeliveryReceipt];
  /** 沿证据行定位到片段：宿主可据此选中时间轴片段。 */
  locate: [payload: { clipId: string; selection: string[] }];
}>();

const visible = defineModel<boolean>({ default: false });
const draft = ref<DeliverySettings>(cloneSettings(props.settings));
const manualInput = ref("");
const recheckingCode = ref("");
const recheckError = ref("");
const recheckNotices = shallowRef<Record<string, string>>({});

const candidates = computed(() => collectPostAudioCandidates(props.timeline));
const issueGroups = computed(() => groupDeliveryIssues(props.receipt?.issues ?? []));
const selectedClipIds = ref<string[]>([]);
const locatedClipId = ref("");
/** 证据行取自回执的散列/解码状态；缺证据显示未核验，不沿用旧结论。 */
const evidenceRowsList = computed<EvidenceRow[]>(() => evidenceRows(props.receipt as (DeliveryReceipt & DeliveryEvidence) | undefined));
/** 只有当前回执 ok、输出散列齐备且全解码已核验时才显示“通过”；换输出散列后缺新证据即消失。 */
const receiptPassed = computed(() => {
  const receipt = props.receipt;
  if (!receipt || receipt.ok !== true) return false;
  const rows = evidenceRowsList.value;
  const outputVerified = rows.find(row => row.key === "outputHash")?.tone === "neutral";
  const decodeVerified = rows.find(row => row.key === "decode")?.value === "已核验";
  return outputVerified && decodeVerified;
});

function issueMessage(issue: DeliveryIssue) {
  return publicMessage(issue as DeliveryIssueEvidence);
}

function issueLocatable(issue: DeliveryIssue) {
  return locateIssue(issue as DeliveryIssueEvidence).locatable;
}

/** 按问题定位片段：有目标才更新选择并通知宿主；无目标问题不改变当前选择。 */
function locate(issue: DeliveryIssue) {
  const target = selectIssueTarget({ issue: issue as DeliveryIssueEvidence, selectedClipIds: selectedClipIds.value });
  if (!target.locatable || !target.changed) return;
  selectedClipIds.value = target.selection;
  locatedClipId.value = target.selection[0] ?? "";
  if (locatedClipId.value) emit("locate", { clipId: locatedClipId.value, selection: [...target.selection] });
}
const canRecheck = computed(() => !!buildDeliveryContract(draft.value) && !!props.directory && !!props.canvasPath && !recheckingCode.value);
const lastRecheckNotice = computed(() => {
  const entries = Object.entries(recheckNotices.value);
  const last = entries[entries.length - 1];
  return last ? last[1] : "";
});
const selectedPaths = computed(() => {
  const items: { path: string; label: string; manual: boolean }[] = [];
  const seen = new Set<string>();
  for (const item of draft.value.postPaths) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    items.push({ path: item.path, label: categoryLabel(item.category), manual: false });
  }
  for (const path of draft.value.manualPaths) {
    if (seen.has(path)) continue;
    seen.add(path);
    items.push({ path, label: categoryLabel("music"), manual: true });
  }
  return items;
});

function cloneSettings(settings: DeliverySettings): DeliverySettings {
  return {
    enabled: settings.enabled,
    soundMode: settings.soundMode,
    subtitles: settings.subtitles,
    loudness: { ...settings.loudness },
    postPaths: settings.postPaths.map(item => ({ ...item })),
    manualPaths: [...settings.manualPaths],
  };
}

function categoryLabel(category: DeliveryPathCategory) {
  if (category === "voiceover") return "配音";
  if (category === "sfx") return "音效";
  return "音乐";
}

function isSelected(path: string) {
  return draft.value.postPaths.some(item => item.path === path) || draft.value.manualPaths.includes(path);
}

function toggleCandidate(candidate: DeliveryAudioCandidate) {
  if (!draft.value.enabled) return;
  if (isSelected(candidate.path)) {
    draft.value.postPaths = draft.value.postPaths.filter(item => item.path !== candidate.path);
    draft.value.manualPaths = draft.value.manualPaths.filter(path => path !== candidate.path);
    return;
  }
  if (selectedPaths.value.length >= deliveryPathLimit) {
    ElMessage.warning(`后期媒体最多 ${deliveryPathLimit} 条，请先移除不需要的路径`);
    return;
  }
  draft.value.postPaths = [...draft.value.postPaths, { path: candidate.path, category: candidate.category }];
}

function removePath(item: { path: string; manual: boolean }) {
  if (!draft.value.enabled) return;
  if (item.manual) draft.value.manualPaths = draft.value.manualPaths.filter(path => path !== item.path);
  else draft.value.postPaths = draft.value.postPaths.filter(entry => entry.path !== item.path);
}

function addManualPath() {
  if (!draft.value.enabled) return;
  const path = normalizeDeliveryPath(manualInput.value);
  if (!path) {
    ElMessage.warning("请输入工作区相对路径，例如 assets/audio/voiceover.wav");
    return;
  }
  if (isSelected(path)) {
    ElMessage.warning("该路径已在交付清单中");
    return;
  }
  if (selectedPaths.value.length >= deliveryPathLimit) {
    ElMessage.warning(`后期媒体最多 ${deliveryPathLimit} 条，请先移除不需要的路径`);
    return;
  }
  draft.value.manualPaths = [...draft.value.manualPaths, path];
  manualInput.value = "";
}

async function recheck(code: string) {
  const receipt = props.receipt;
  const contract = buildDeliveryContract(draft.value);
  if (!receipt || !contract || recheckingCode.value) return;
  const targetDirectory = props.directory;
  const targetCanvas = props.canvasPath;
  recheckingCode.value = code;
  recheckError.value = "";
  try {
    const result = await recheckDeliveryFindings({
      directory: targetDirectory,
      canvasPath: targetCanvas,
      delivery: contract,
      code,
    });
    // ACT: 复检期间切走画布时丢弃旧画布结果，不能把别人的回执回填到当前画布。
    if (props.directory !== targetDirectory || props.canvasPath !== targetCanvas) return;
    emit("update:receipt", applyFindingRecheck(receipt, code, result.issues));
    recheckNotices.value = {
      ...recheckNotices.value,
      [code]: result.issues.length
        ? `复检后仍有 ${result.issues.length} 条同类问题`
        : "复检通过：该问题未再出现",
    };
  } catch (error) {
    // ACT: 复检失败不改回执；错误用一句话说明发生了什么与下一步，不展示堆栈。
    const reason = error instanceof TimelineExportError ? error.message : "复检请求失败";
    recheckError.value = `${reason}；请确认时间轴已保存后重试`;
  } finally {
    recheckingCode.value = "";
  }
}

watch(() => props.settings, next => {
  if (JSON.stringify(next) === JSON.stringify(draft.value)) return;
  draft.value = cloneSettings(next);
});
watch(() => [props.directory, props.canvasPath], () => {
  // ACT: 复检提示、输入与定位都属于上一张画布；切换作用域后清空，避免旧结论显示在新画布上。
  recheckingCode.value = "";
  recheckError.value = "";
  recheckNotices.value = {};
  manualInput.value = "";
  locatedClipId.value = "";
  selectedClipIds.value = [];
});
watch(draft, next => emit("change", cloneSettings(next)), { deep: true });
</script>

<style lang="scss" scoped>
.deliveryBody {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-height: min(560px, 68dvh);
  overflow-y: auto;
  padding-right: 4px;
}

.deliverySection {
  display: flex;
  flex-direction: column;
  gap: 8px;

  h3 {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
  }

  h4 {
    margin: 0;
    font-size: 12px;
    font-weight: 600;
    color: var(--el-text-color-secondary);
  }
}

.sectionHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.subHeader {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  color: var(--el-text-color-regular);
}

.hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}

.switchRow {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}

.pathList,
.issueList {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.pathItem {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--el-fill-color-lighter);
}

.pathText {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pathCategory {
  flex: none;
  color: var(--el-text-color-secondary);
}

.candidateList {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 160px;
  overflow-y: auto;
}

.candidateItem {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.manualRow {
  display: flex;
  gap: 8px;
}

.loudnessGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 12px;
}

.loudnessField {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--el-text-color-regular);
}

.receiptState {
  font-size: 12px;
  color: var(--el-color-success);

  &.blocked {
    color: var(--el-color-warning);
  }
}

.issueGroup {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.issueItem {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
  padding: 6px 8px;
  border-radius: 6px;
  border-left: 2px solid var(--el-color-warning);
  background: var(--el-color-warning-light-9);
}

.issueMessage {
  flex: 1 1 220px;
  min-width: 0;
  line-height: 1.5;
}

.recheckNotice {
  flex-basis: 100%;
  font-size: 12px;
  color: var(--el-color-warning);
}

.recheckError {
  margin: 0;
  font-size: 12px;
  color: var(--el-color-warning);
}
</style>
