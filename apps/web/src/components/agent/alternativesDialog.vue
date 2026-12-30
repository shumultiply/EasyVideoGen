<template>
  <el-dialog v-model="visible" class="alternativesDialog" :title="translate('备选方案')" width="min(980px, calc(100vw - 32px))" alignCenter appendToBody>
    <div v-if="manifest" class="alternativesContent">
      <div class="alternativesSummary">
        <span>{{ translate("方案对比") }}</span>
        <span class="alternativesMeta">
          {{ statusLabel(manifest.status) }}
          · {{ translate("分支") }} {{ manifest.branches.length }}
          <template v-if="manifest.comparison?.recommendedId"> · {{ translate("推荐") }} {{ recommendedTitle }}</template>
          <template v-if="manifest.selection"> · {{ translate("当前选择") }} {{ manifest.selection.title }}<template v-if="selectionStale">（{{ translate("原选择已失效待核对") }}）</template></template>
          <template v-else> · {{ translate("尚未选择") }}</template>
        </span>
      </div>
      <div class="alternativesBody">
      <p class="alternativesHint">{{ translate("按分支清单展示：制作中的分支也能看到状态/摘要；只有已通过独立验收、按技术核验交付或已交付并附差距、且有真实成片的分支可选。选择/改选会持久保存；未选分支不删除。每个分支可直接打开它的画布继续编辑。") }}</p>
      <p v-if="manifest.comparison?.reason" class="alternativeRecommend">{{ translate("推荐理由") }}：{{ manifest.comparison.reason }}</p>
      <div v-for="row in rows" :key="row.branchId" class="alternativeRow" :class="{ alternativeSelected: row.selected && !row.stale, alternativeEliminated: row.status === 'eliminated', alternativeStaleRow: row.stale }">
        <div class="alternativeHead">
          <span class="alternativeTitle">{{ row.title }}</span>
          <span class="alternativeStatus">{{ row.stale ? translate("验收结论已失效") : statusLabel(row.status) }}</span>
          <span v-if="row.recommended && !row.stale" class="alternativeBadge">{{ translate("推荐") }}</span>
          <span v-if="row.selected && !row.stale" class="alternativeBadge">{{ translate("已选择") }}</span>
          <span v-if="row.selected && row.stale" class="alternativeStaleBadge">{{ translate("原选择已失效待核对") }}</span>
          <span v-if="row.rank" class="alternativeRank">{{ translate("排序") }} {{ row.rank }}</span>
        </div>
        <div v-if="row.stale" class="alternativeStaleText">
          {{ translate("验收结论已失效") }}：{{ staleReasonText(row) }}，{{ translate("请重新验收/重新导出后改选") }}
        </div>
        <div v-if="row.creativeDirection || row.brief" class="alternativeBrief">{{ row.creativeDirection || row.brief }}</div>
        <div class="alternativeLine">
          <span>{{ translate("成片") }}：{{ row.outputPath || translate("尚未产出") }}</span>
          <template v-if="row.status !== 'eliminated' && row.review && !row.stale">
            · {{ reviewLabel(row.review) }}
            · {{ translate("评分") }} {{ row.review.score ?? "-" }}
            · {{ translate("轮次") }} {{ row.rounds }}
            · {{ row.review.deliveryStatus ?? "-" }}
          </template>
          <template v-else-if="row.status !== 'eliminated' && !row.stale"> · {{ translate("无独立验收结论") }} · {{ translate("轮次") }} {{ row.rounds }}</template>
        </div>
        <div class="alternativeLine">
          <span>{{ translate("画布") }}：{{ row.canvasPath || "-" }}</span>
          <el-button v-if="row.canvasPath" text size="small" :loading="openingBranch === row.branchId" @click="openBranchCanvas(row)">{{ translate("打开画布") }}</el-button>
          <el-button text size="small" @click="copyCanvas(row.branchId)">{{ translate("复制画布路径") }}</el-button>
          <el-button v-if="row.outputPath" text size="small" @click="togglePreview(row)">
            {{ previewOf(row.branchId) ? translate("收起成片") : translate("查看成片") }}
          </el-button>
          <el-button v-if="row.status !== 'eliminated'" text size="small" :disabled="!selectable(row)" :loading="selecting === row.branchId" @click="select(row)">
            {{ row.selected ? translate("保持选择") : manifest.selection ? translate("改选此方案") : translate("选择此方案") }}
          </el-button>
        </div>
        <div v-if="row.gaps.length" class="alternativeGaps">{{ translate("差距") }}：{{ row.gaps.join("；") }}</div>
        <div v-if="row.elimination" class="alternativeGaps">{{ translate("淘汰原因") }}：{{ row.elimination.reason }}（{{ row.elimination.evidence.join("、") }}）</div>
        <div class="alternativeLine alternativeDelivery">
          <span>{{ translate("交付清单") }}：{{ row.deliverablesManifestPath || "-" }}</span>
          <span>{{ translate("验收报告") }}：{{ row.reportPath || "-" }}</span>
        </div>
        <div v-if="row.checklistText" class="alternativeLine">
          <span>{{ translate("交付核对") }}：{{ row.checklistText }}</span>
        </div>
        <div v-if="row.pendingTasks.length || row.reconcile.length" class="alternativeGaps">
          {{ translate("待对账") }}：
          <span v-for="task in row.pendingTasks" :key="`task-${task.taskId}`">{{ task.taskId }}（{{ task.status }}）</span>
          <span v-for="item in row.reconcile" :key="`reconcile-${item.kind}-${item.id}`">{{ item.kind }}：{{ item.id }}{{ item.detail ? `（${item.detail}）` : "" }}</span>
        </div>
        <video v-if="previewOf(row.branchId)" class="alternativeVideo" :src="previewOf(row.branchId)" controls preload="metadata" />
      </div>
        <div class="alternativesFooter">
          <span>{{ translate("方案清单") }}：{{ loadedPath || "-" }}</span>
          <el-button text size="small" :loading="loading" @click="refresh">{{ translate("刷新") }}</el-button>
        </div>
      </div>
    </div>
    <p v-else-if="loading" class="alternativesHint" role="status">{{ translate("正在读取方案清单…") }}</p>
    <p v-else class="alternativesHint" role="note">{{ contextMissing ? translate("请先打开对应会话，再从本入口查看备选方案。") : translate("当前会话没有可查看的备选方案清单。") }}</p>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import axios from "axios";
import { translate } from "@easyvideogen/i18n/vue";
import { ElMessage } from "element-plus";
import useWorkspaceFiles, { getActiveAlternativeContext, isAlternativeCanvasDocument, rememberAlternativeCanvasContext, useActiveAlternativeContext } from "@/lib/workspaceFiles";
import { writeClipboardText } from "@/lib/clipboard";

type AlternativeBranchReviewView = { pass?: boolean; score?: number; deliveryStatus?: string; summary?: string; reportPath?: string; rounds?: number };
type AlternativeComparisonRowView = {
  branchId: string;
  title: string;
  status: string;
  outputPath: string;
  productionId?: string;
  rounds: number;
  rank: number;
  selected?: boolean;
  review?: AlternativeBranchReviewView;
  gaps: string[];
  elimination?: { reason: string; evidence: string[] };
  deliverablesManifestPath?: string;
  reportPath?: string;
  checklistText?: string;
  pendingTasks: { taskId: string; status: string }[];
  reconcile: { kind: string; id: string; detail?: string }[];
};
type DeliveryChecklistView = {
  adopted?: unknown[];
  notInCut?: unknown[];
  spare?: unknown[];
  reconcile?: { kind: string; id: string; detail?: string }[];
  failedReferences?: { path: string; reasons: string[] }[];
  ok?: boolean;
  contractValid?: boolean;
};
type BranchDeliveryView = {
  branchId: string;
  status?: string;
  outputPath?: string;
  reportPath?: string;
  deliverablesManifestPath?: string;
  elimination?: { reason: string; evidence: string[] };
  gaps: string[];
};
/** 服务端只读“交付结论新鲜度”审计：stale 由服务端复用交付前精确绑定校验得出，前端只展示。 */
type BranchDeliveryAuditView = {
  branchId: string;
  status: string;
  stale: boolean;
  staleReasons: string[];
};
type AlternativeManifestView = {
  question: string;
  status: "pendingBranches" | "inProgress" | "settled";
  sessionFile?: string;
  branches: {
    id: string; title: string; canvasPath: string; status: string; brief?: string; creativeDirection?: string;
    productionId?: string; outputPath?: string; review?: AlternativeBranchReviewView; gaps?: string[];
    elimination?: { reason: string; evidence: string[] };
  }[];
  comparison?: { recommendedId?: string; reason: string; order?: string[]; rows: AlternativeComparisonRowView[] };
  selection?: { branchId: string; title: string };
  /** 收尾时写入的主成片/备选成片/报告路径/差距清单（只读展示，不据此改写制作记录）。 */
  delivery?: { branches: BranchDeliveryView[]; gaps: string[] };
};
/** 只读制作进度（/api/agent/production/get）：用于展示该支交付清单、核对摘要与待对账任务。 */
type BranchProgressView = {
  final?: { deliverables?: { manifestPath?: string; finalReviewPath?: string; checklist?: DeliveryChecklistView } } | null;
  pendingTasks?: { taskId: string; status: string; origin: string; slot?: string }[];
};

type AlternativeRowView = {
  branchId: string;
  title: string;
  status: string;
  outputPath: string;
  canvasPath: string;
  brief?: string;
  creativeDirection?: string;
  productionId?: string;
  rounds: number;
  rank?: number;
  recommended?: boolean;
  selected?: boolean;
  /** 服务端交付结论新鲜度审计为失效：只展示服务端原因，不在前端重算 hash/状态。 */
  stale?: boolean;
  staleReasons?: string[];
  review?: AlternativeBranchReviewView;
  gaps: string[];
  elimination?: { reason: string; evidence: string[] };
  deliverablesManifestPath?: string;
  reportPath?: string;
  checklistText?: string;
  pendingTasks: { taskId: string; status: string }[];
  reconcile: { kind: string; id: string; detail?: string }[];
};

const props = defineProps<{ modelValue: boolean; directory?: string }>();
const emit = defineEmits<{ "update:modelValue": [value: boolean] }>();
const visible = computed({ get: () => props.modelValue, set: (value: boolean) => emit("update:modelValue", value) });
const activeContext = useActiveAlternativeContext();
const sessionFile = ref<string>();
const manifestPath = ref<string>();
const contextMissing = ref(false);
const files = useWorkspaceFiles(() => props.directory);
/** ACT: 从备选方案对话框打开分支画布复用工作区画布宿主；归属先登记，服务端仍按会话/清单成员校验。 */
const ensureCanvas = inject<((canvasId: string, signal?: AbortSignal, activate?: boolean) => Promise<unknown>) | undefined>("ensureCanvas", undefined);
const activateCanvasPanel = inject<(() => void) | undefined>("activateCanvasPanel", undefined);
const openingBranch = ref<string>();
const manifest = ref<AlternativeManifestView>();
/** 服务端每次 GET 返回的交付结论新鲜度审计，按 branchId 索引；不持久化、不前端重算。 */
const deliveryAudit = ref<Record<string, BranchDeliveryAuditView>>({});
const loadedPath = ref("");
const loading = ref(false);
const selecting = ref<string>();
/** ACT: 预览开关必须是响应式状态（Map 不参与依赖收集），切换清单/卸载时要能释放旧视频 URL。 */
type PreviewEntry = { url: string; release: () => void; generation: number };
const previews = ref<Record<string, PreviewEntry>>({});
/** ACT: 每次打开预览递增；关闭/重开/切清单后旧代次的异步 URL 必须丢弃，避免写入新记录或泄漏 blob URL。 */
let previewGeneration = 0;
const branchProgress = ref<Record<string, BranchProgressView>>({});
/** 每次查询递增；响应回来时只有仍属于发起查询的工作区+会话才允许写入面板。 */
let refreshRequestId = 0;
/** 当前面板已应用的归属身份；身份变化即视为切换清单，需要释放旧视频并清空旧内容。 */
let appliedIdentity = "";

function ownershipIdentity(directory: string, manifestPath?: string, sessionFile?: string) {
  return `${directory}\u0000${manifestPath ?? ""}\u0000${sessionFile ?? ""}`;
}

function releasePreviews() {
  for (const preview of Object.values(previews.value)) preview.release();
  previews.value = {};
}

/** ACT: 缺归属（新聊天/切换瞬间）时清空面板，绝不能回落到工作区最近清单。 */
function clearPanel() {
  releasePreviews();
  manifest.value = undefined;
  deliveryAudit.value = {};
  loadedPath.value = "";
  branchProgress.value = {};
}

/** ACT: 备选方案里的“打开画布”入口；先登记归属再交给画布宿主前台打开。 */
async function openBranchCanvas(row: AlternativeRowView) {
  const directory = props.directory;
  const ownerSessionFile = sessionFile.value?.trim() || undefined;
  const ownerManifestPath = loadedPath.value || manifestPath.value?.trim() || undefined;
  if (!directory || !row.canvasPath || openingBranch.value) return;
  if (!isAlternativeCanvasDocument(row.canvasPath)) {
    ElMessage.warning(translate("该分支画布路径不属于备选方案目录，已拒绝打开"));
    return;
  }
  if (!ensureCanvas) {
    ElMessage.warning(translate("画布面板尚未就绪，无法打开分支画布"));
    return;
  }
  openingBranch.value = row.branchId;
  try {
    rememberAlternativeCanvasContext(directory, row.canvasPath, {
      ...(ownerSessionFile ? { sessionFile: ownerSessionFile } : {}),
      ...(ownerManifestPath ? { manifestPath: ownerManifestPath } : {}),
    });
    await ensureCanvas(row.canvasPath, AbortSignal.timeout(30000), true);
    activateCanvasPanel?.();
    window.dispatchEvent(new CustomEvent("easyvideogen:alternativeCanvasOpened", { detail: { directory, canvasPath: row.canvasPath } }));
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : translate("打开分支画布失败"));
  } finally {
    openingBranch.value = undefined;
  }
}

/** 与服务端同一交付口径：pass=true + deliveredWithGaps 是“评审通过但按差距交付”，不能显示成“未通过”。 */
function reviewLabel(review: AlternativeBranchReviewView) {
  if (review.deliveryStatus === "deliveredWithGaps") return translate("评审通过，已按差距交付");
  if (review.deliveryStatus === "cannotDeliverPlayable") return translate("未通过（无法交付可播放成片）");
  if (review.deliveryStatus === "passed") return translate("评审通过");
  return review.pass === true ? translate("评审通过") : translate("未通过");
}

/** 只读核对摘要：采用/未入片/备料/待对账/入片引用失效；不臆造缺失数据。 */
function checklistTextOf(checklist: DeliveryChecklistView | undefined) {
  if (!checklist) return "";
  const adopted = checklist.adopted?.length ?? 0;
  const notInCut = checklist.notInCut?.length ?? 0;
  const spare = checklist.spare?.length ?? 0;
  const reconcile = checklist.reconcile?.length ?? 0;
  const failed = checklist.failedReferences?.length ?? 0;
  const parts = [
    `${translate("采用")} ${adopted}`,
    `${translate("未入片")} ${notInCut}`,
    `${translate("备料")} ${spare}`,
    `${translate("待对账")} ${reconcile}`,
  ];
  if (failed) parts.push(`${translate("入片引用失效")} ${failed}`);
  if (checklist.ok === false) parts.push(translate("核对未通过"));
  else if (checklist.ok === true) parts.push(translate("核对通过"));
  return parts.join(" · ");
}

async function loadBranchProgress(branchId: string, requestId: number, directory: string, ownerSessionFile?: string) {
  if (!ownerSessionFile || !/^[\w-]+\.jsonl$/.test(ownerSessionFile)) return;
  try {
    const query = new URLSearchParams({ directory, sessionFile: ownerSessionFile, branchId });
    const { data } = await axios.get<{ data?: BranchProgressView | null }>(`/api/agent/production/get?${query}`, { headers: { "x-easyvideogen-workspace": "1" } });
    // ACT: 晚到的分支进度只允许写回发起时的同一工作区+会话，丢弃过期响应。
    if (requestId !== refreshRequestId || props.directory !== directory || (sessionFile.value?.trim() || undefined) !== ownerSessionFile) return;
    if (data?.data) branchProgress.value = { ...branchProgress.value, [branchId]: data.data };
  } catch (error) {
    // 只读核对信息读取失败不影响清单展示。
    console.warn("[Agent] 读取分支制作进度失败", error);
  }
}

// ACT: 以 manifest.branches 为准（settled 前也可见 3 支状态/摘要），comparison 只补充推荐/排序/选择标记。
const rows = computed<AlternativeRowView[]>(() => {
  const current = manifest.value;
  if (!current) return [];
  const comparisonRows = new Map((current.comparison?.rows ?? []).map(row => [row.branchId, row]));
  const deliveryRows = new Map((current.delivery?.branches ?? []).map(row => [row.branchId, row]));
  const derived = current.branches.map(branch => {
    const comparisonRow = comparisonRows.get(branch.id);
    const deliveryRow = deliveryRows.get(branch.id);
    const progress = branchProgress.value[branch.id];
    const checklist = progress?.final?.deliverables?.checklist;
    const audit = deliveryAudit.value[branch.id];
    const stale = audit?.stale === true;
    const pendingTasks = (progress?.pendingTasks ?? []).filter(task => task.status === "unknown" || task.status === "reconcileRequired");
    return {
      branchId: branch.id,
      title: branch.title,
      status: branch.status,
      outputPath: comparisonRow?.outputPath || branch.outputPath || "",
      canvasPath: branch.canvasPath,
      ...(branch.brief ? { brief: branch.brief } : {}),
      ...(branch.creativeDirection ? { creativeDirection: branch.creativeDirection } : {}),
      ...(branch.productionId ? { productionId: branch.productionId } : {}),
      rounds: comparisonRow?.rounds ?? branch.review?.rounds ?? 0,
      ...(comparisonRow?.rank ? { rank: comparisonRow.rank } : {}),
      ...(branch.id === current.comparison?.recommendedId && !stale ? { recommended: true } : {}),
      ...(branch.id === current.selection?.branchId ? { selected: true } : {}),
      ...(stale ? { stale: true, staleReasons: audit.staleReasons ?? [] } : {}),
      ...(branch.review ? { review: branch.review } : {}),
      gaps: branch.gaps ?? comparisonRow?.gaps ?? [],
      ...(branch.elimination ?? comparisonRow?.elimination ? { elimination: branch.elimination ?? comparisonRow!.elimination! } : {}),
      ...(progress?.final?.deliverables?.manifestPath ?? deliveryRow?.deliverablesManifestPath
        ? { deliverablesManifestPath: progress?.final?.deliverables?.manifestPath ?? deliveryRow?.deliverablesManifestPath }
        : {}),
      ...(branch.review?.reportPath ?? deliveryRow?.reportPath ? { reportPath: branch.review?.reportPath ?? deliveryRow?.reportPath } : {}),
      ...(checklist ? { checklistText: checklistTextOf(checklist) } : {}),
      pendingTasks,
      reconcile: checklist?.reconcile ?? [],
    } satisfies AlternativeRowView;
  });
  const order = current.comparison?.order ?? [];
  return derived.sort((left, right) => {
    const leftIndex = order.indexOf(left.branchId);
    const rightIndex = order.indexOf(right.branchId);
    return (leftIndex < 0 ? 999 : leftIndex) - (rightIndex < 0 ? 999 : rightIndex);
  });
});
const recommendedTitle = computed(() => {
  const id = manifest.value?.comparison?.recommendedId;
  return rows.value.find(row => row.branchId === id)?.title ?? "";
});
/** 原选择保留，但服务端已判交付结论失效时明确标注待核对，不继续显示成“当前有效选择”。 */
const selectionStale = computed(() => {
  const id = manifest.value?.selection?.branchId;
  return Boolean(id && deliveryAudit.value[id]?.stale);
});

/** 服务端给出的失效原因（原样展示，前端不重算 hash/状态）。 */
function staleReasonText(row: AlternativeRowView) {
  return row.staleReasons?.length ? row.staleReasons.join("；") : translate("交付结论核对失败");
}

function statusLabel(status: string) {
  if (status === "pendingBranches") return translate("待建立 3 个分支");
  if (status === "inProgress") return translate("制作中/待交付");
  if (status === "settled") return translate("备选方案已交付");
  if (status === "delivered") return translate("已通过技术核验交付");
  if (status === "passed") return translate("已通过独立验收");
  if (status === "deliveredWithGaps") return translate("已交付并附差距");
  if (status === "suspended") return translate("已挂起（留 gap，未交付）");
  if (status === "eliminated") return translate("已淘汰（质量不合格）");
  if (status === "exported") return translate("已导出待验收");
  if (status === "active") return translate("制作中");
  return translate("待制作");
}

/** 与服务端选择门槛一致：只有真实成片且已交付终态、且交付结论仍新鲜的分支可选。 */
function selectable(row: AlternativeRowView) {
  return !row.stale && (row.status === "passed" || row.status === "deliveredWithGaps" || row.status === "delivered")
    && Boolean(row.outputPath) && (row.status === "delivered" || Boolean(row.review));
}

async function refresh() {
  const directory = props.directory;
  const ownerManifestPath = manifestPath.value?.trim() || undefined;
  const ownerSessionFile = sessionFile.value?.trim() || undefined;
  const requestId = ++refreshRequestId;
  const identity = ownershipIdentity(directory ?? "", ownerManifestPath, ownerSessionFile);
  // ACT: 归属变化就是切换清单：先释放旧视频 URL、清掉旧面板，不能让上一份三方案留在新会话里。
  if (identity !== appliedIdentity) {
    appliedIdentity = identity;
    clearPanel();
  }
  // ACT: 缺目录或清单/会话归属时不发查询，服务端也只按明确归属返回；绝不取工作区最近清单。
  if (!directory || (!ownerManifestPath && !ownerSessionFile)) {
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const query = new URLSearchParams({ directory });
    // ACT: 优先按 manifestPath 定位；没有时按 sessionFile 回读该会话的清单，不取工作区最新。
    // 两者都带上，服务端据此再做一次“清单必须属于该会话”的精确归属复核。
    if (ownerManifestPath) query.set("manifestPath", ownerManifestPath);
    if (ownerSessionFile) query.set("sessionFile", ownerSessionFile);
    const { data } = await axios.get<{ data?: { manifestPath: string; manifest: AlternativeManifestView; branchDeliveryAudit?: BranchDeliveryAuditView[] } | null }>(`/api/agent/alternatives/get?${query}`, { headers: { "x-easyvideogen-workspace": "1" } });
    // ACT: 晚到的旧查询不得覆盖新面板：只写回发起时的同一工作区+会话+清单。
    if (requestId !== refreshRequestId
      || props.directory !== directory
      || (manifestPath.value?.trim() || undefined) !== ownerManifestPath
      || (sessionFile.value?.trim() || undefined) !== ownerSessionFile) return;
    manifest.value = data?.data?.manifest;
    deliveryAudit.value = Object.fromEntries((data?.data?.branchDeliveryAudit ?? []).map(item => [item.branchId, item]));
    loadedPath.value = data?.data?.manifestPath ?? "";
    // ACT: 逐支只读展示交付清单/报告/核对摘要与待对账；不修改任何制作或交付结论。
    branchProgress.value = {};
    await Promise.all((manifest.value?.branches ?? []).map(branch => loadBranchProgress(branch.id, requestId, directory, ownerSessionFile)));
  } catch (error) {
    // 没有方案清单不是错误：不显示面板即可。
    console.warn("[Agent] 读取三方案清单失败", error);
  } finally {
    if (requestId === refreshRequestId) loading.value = false;
  }
}

async function select(row: AlternativeRowView) {
  if (!props.directory || !selectable(row)) return;
  selecting.value = row.branchId;
  try {
    await axios.post("/api/agent/alternatives/select", {
      directory: props.directory,
      ...(loadedPath.value ? { manifestPath: loadedPath.value } : {}),
      ...(sessionFile.value ? { sessionFile: sessionFile.value } : {}),
      branchId: row.branchId,
    }, { headers: { "x-easyvideogen-workspace": "1" } });
    await refresh();
    ElMessage.success(translate("已记录选择"));
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : translate("记录选择失败"));
  } finally {
    selecting.value = undefined;
  }
}

function previewOf(branchId: string) {
  return previews.value[branchId]?.url;
}

function removePreview(branchId: string) {
  const existing = previews.value[branchId];
  if (!existing) return;
  existing.release();
  const next = { ...previews.value };
  delete next[branchId];
  previews.value = next;
}

function togglePreview(row: AlternativeRowView) {
  if (previews.value[row.branchId]) {
    removePreview(row.branchId);
    return;
  }
  if (!props.directory || !row.outputPath) return;
  try {
    const acquired = files.acquireUrl(row.outputPath, "video/mp4");
    const generation = ++previewGeneration;
    previews.value = { ...previews.value, [row.branchId]: { url: "", release: acquired.release, generation } };
    void acquired.url.then(url => {
      const record = previews.value[row.branchId];
      // ACT: 关闭→快速重开后旧 URL 晚到：代次不符就丢弃；旧 entry 在关闭时已 release，这里不能再写/再释放。
      if (!record || record.generation !== generation) return;
      record.url = url;
    }, error => {
      const record = previews.value[row.branchId];
      // 旧代次的失败不能清掉新打开的预览，也不重复报错。
      if (!record || record.generation !== generation) return;
      removePreview(row.branchId);
      ElMessage.warning(error instanceof Error ? error.message : translate("读取成片失败"));
    });
  } catch (error) {
    ElMessage.warning(error instanceof Error ? error.message : translate("读取成片失败"));
  }
}

async function copyCanvas(branchId: string) {
  const path = rows.value.find(row => row.branchId === branchId)?.canvasPath;
  if (!path) return;
  try {
    await writeClipboardText(path);
    ElMessage.success(translate("已复制画布路径"));
  } catch (error) {
    console.warn("[Agent] 复制画布路径失败", error);
    ElMessage.warning(translate("复制失败，请手动选择文本"));
  }
}

/** ACT: 只认当前活跃会话的清单归属；缺归属时不回落到工作区最近清单。 */
function resolveContext() {
  const active = getActiveAlternativeContext(props.directory);
  if (!active) {
    contextMissing.value = true;
    sessionFile.value = undefined;
    manifestPath.value = undefined;
    return false;
  }
  contextMissing.value = false;
  sessionFile.value = active.sessionFile;
  manifestPath.value = active.manifestPath;
  return true;
}

// ACT: 只在用户打开对话框时按需读取清单与逐分支详情；关闭即释放预览并作废在途响应。
watch([visible, activeContext, () => props.directory], () => {
  if (!visible.value) return;
  if (!resolveContext()) {
    clearPanel();
    loading.value = false;
    return;
  }
  void refresh();
}, { immediate: true });
watch(visible, opened => {
  if (opened) return;
  refreshRequestId += 1;
  clearPanel();
});
onBeforeUnmount(() => {
  refreshRequestId += 1;
  releasePreviews();
});
</script>

<style scoped>
.alternativesContent {
  border: 1px solid var(--el-border-color-light);
  border-radius: 6px;
  padding: 6px 10px;
  font-size: 12px;
}
.alternativesSummary { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.alternativesMeta { color: var(--el-text-color-secondary); margin-left: 8px; }
.alternativesBody { display: flex; flex-direction: column; gap: 8px; padding-top: 8px; }
.alternativesHint { color: var(--el-text-color-secondary); margin: 0; }
.alternativeRecommend { margin: 0; color: var(--el-text-color-primary); }
.alternativeRow { border: 1px solid var(--el-border-color-lighter); border-radius: 4px; padding: 6px 8px; display: flex; flex-direction: column; gap: 4px; }
.alternativeSelected { border-color: var(--el-color-primary); }
.alternativeStaleRow { border-color: var(--el-color-warning); }
.alternativeEliminated { opacity: 0.65; }
.alternativeHead { display: flex; align-items: center; gap: 6px; }
.alternativeTitle { font-weight: 600; }
.alternativeStatus { color: var(--el-text-color-secondary); }
.alternativeRank { color: var(--el-text-color-secondary); }
.alternativeBadge { color: var(--el-color-primary); border: 1px solid currentColor; border-radius: 4px; padding: 0 4px; }
.alternativeStaleBadge { color: var(--el-color-warning); border: 1px solid currentColor; border-radius: 4px; padding: 0 4px; }
.alternativeStaleText { color: var(--el-color-warning); }
.alternativeBrief { color: var(--el-text-color-regular); }
.alternativeLine { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.alternativeGaps { color: var(--el-color-warning); }
.alternativeVideo { max-width: 100%; max-height: 240px; background: #000; }
.alternativesFooter { display: flex; justify-content: space-between; align-items: center; color: var(--el-text-color-secondary); }
</style>
