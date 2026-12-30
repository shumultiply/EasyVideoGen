<template>
  <el-dialog v-model="visible" title="任务中心" width="min(880px, calc(100vw - 32px))" alignCenter appendToBody>
    <el-tabs v-model="tab">
      <el-tab-pane label="全部任务" name="all">
        <p class="taskHint">{{ translate("媒体生成与时间轴导出合并展示，每 2 秒刷新一次。取消只终止本地任务，重试会重新过条数门。已提交给供应商后取消或状态不明的任务不再直接重试，请先到「待对账」核对。") }}</p>
        <div v-if="refreshError" class="refreshError" role="status" data-task-refresh-error>
          <span>任务状态暂时没有更新：{{ refreshError }}</span>
          <el-button link size="small" :loading="loading" @click="manualRefresh">重试</el-button>
        </div>
        <el-empty v-if="!loading && !rows.length" description="当前工作区还没有任务" />
        <el-table v-else :data="rows" v-loading="loading" size="small" :maxHeight="440">
          <el-table-column label="来源" width="60">
            <template #default="{ row }">{{ sourceLabel(row as TaskRow) }}</template>
          </el-table-column>
          <el-table-column label="状态" width="84">
            <template #default="{ row }">
              <el-tag size="small" effect="plain" :type="statusType(row.status)">{{ statusLabel(row.status) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="进度" width="66">
            <template #default="{ row }">{{ progressLabel(row as TaskRow) }}</template>
          </el-table-column>
          <el-table-column label="镜头 / 文件" min-width="160">
            <template #default="{ row }">
              <span class="taskName">{{ taskName(row as TaskRow) }}</span>
              <el-tag v-if="row.error" class="attentionTag" size="small" :type="needsReconcile(row as TaskRow) ? 'warning' : 'info'" effect="plain">{{ attentionLabel(row as TaskRow) }}</el-tag>
              <p v-if="row.error" class="taskReason">{{ errorHint(row as TaskRow) }}</p>
              <details v-if="row.error" class="taskDetails">
                <summary>技术详情</summary>
                <pre>{{ row.error }}</pre>
              </details>
            </template>
          </el-table-column>
          <el-table-column label="提交时间" width="132">
            <template #default="{ row }">{{ formatTime(row.createdAt) }}</template>
          </el-table-column>
          <el-table-column label="操作" min-width="220" class-name="taskActions">
            <template #default="{ row }">
              <el-button v-if="canCancel(row as TaskRow)" link size="small" type="warning" @click="cancelTask(row as TaskRow)">取消</el-button>
              <el-button v-if="canRetry(row as TaskRow)" link size="small" type="primary" @click="retryTask(row as TaskRow)">重试</el-button>
              <el-button v-if="isUnreconciled(row as TaskRow)" link size="small" type="warning" :loading="queryingTaskId === row.id" @click="reconcileRow(row as TaskRow)">{{ reconcileLabel(row as TaskRow) }}</el-button>
              <el-button v-if="canRecover(row as TaskRow)" link size="small" type="success" :loading="recovering === row.id" @click="recoverTask(row as TaskRow)">应用回节点</el-button>
              <el-button v-if="locatePath(row as TaskRow)" link size="small" @click="locate(row as TaskRow)">定位</el-button>
              <el-button link size="small" @click="copy(row.id)">复制 ID</el-button>
            </template>
          </el-table-column>
        </el-table>
      </el-tab-pane>
      <el-tab-pane label="待对账" name="reconcile">
        <p class="taskHint">{{ translate("这些任务可能已被供应商受理并计费，因此暂时不能重试。有供应商任务 ID 时可按原句柄查询；没有 ID 时，请到 MiniMax 后台按模型和请求时间核对，下载确认生成的产物到当前工作区后再认领。确认没有生成时再选择“确认无产物”。") }}</p>
        <div v-if="auditError" class="refreshError" role="status" data-task-audit-error>
          <span>待对账任务暂时没有更新：{{ auditError }}</span>
          <el-button link size="small" :loading="loading" @click="manualRefresh">重试</el-button>
        </div>
        <el-empty v-if="!reconcileTasks.length" description="没有待对账的任务" />
        <el-table v-else :data="reconcileTasks" v-loading="loading" size="small" :maxHeight="440">
          <el-table-column label="类型" width="64">
            <template #default="{ row }">{{ mediaLabel(row.mediaType) }}</template>
          </el-table-column>
          <el-table-column label="状态" width="100">
            <template #default="{ row }">
              <el-tag size="small" effect="plain" :type="row.status === 'canceled' ? 'info' : 'warning'">{{ reconcileStatusLabel(row.status as ReconcileStatus) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="原因" width="110">
            <template #default="{ row }">{{ reasonLabel(row.reason as ReconcileReason) }}</template>
          </el-table-column>
          <el-table-column label="镜头 / 制作位置" min-width="190">
            <template #default="{ row }">
              <span>{{ row.shotId ? `镜头 ${row.shotId}` : "未记录镜头" }}</span>
              <small v-if="row.slot || row.productionId" class="reconcileOwner">
                {{ [row.slot, row.productionId].filter(Boolean).join(" · ") }}
              </small>
            </template>
          </el-table-column>
          <el-table-column label="模型" width="120">
            <template #default="{ row }">{{ row.modelType || "—" }}</template>
          </el-table-column>
          <el-table-column label="请求摘要" min-width="200">
            <template #default="{ row }">{{ row.promptSummary || "—" }}</template>
          </el-table-column>
          <el-table-column label="供应商任务 ID" min-width="170">
            <template #default="{ row }">
              <span class="jobId">{{ row.providerJobId || "（无句柄）" }}</span>
              <el-button v-if="row.providerJobId" link size="small" @click="copy(row.providerJobId)">复制</el-button>
            </template>
          </el-table-column>
          <el-table-column label="请求时间" width="150">
            <template #default="{ row }">{{ formatTime(row.requestedAt) }}</template>
          </el-table-column>
          <el-table-column label="操作" width="320">
            <template #default="{ row }">
              <el-button
                v-if="row.allowedActions?.includes('query')"
                link
                size="small"
                type="primary"
                :loading="queryingTaskId === row.taskId"
                @click="queryTask(row as ReconcileTask)">按原句柄查询</el-button>
              <el-button v-if="row.allowedActions?.includes('attachHandle')" link size="small" type="primary" @click="attachProviderHandle(row as ReconcileTask)">补录 MiniMax 任务 ID</el-button>
              <el-button v-if="row.allowedActions?.includes('collect')" link size="small" @click="startClaim(row as ReconcileTask)">认领产物</el-button>
              <el-button v-if="row.allowedActions?.includes('absent')" link size="small" type="warning" @click="confirmAbsent(row as ReconcileTask)">确认无产物</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div v-if="claiming" class="claimBox" data-claim-review>
          <div class="claimTarget" data-claim-target>
            <span class="claimTargetShot">目标镜头：{{ claiming.shotId ? `镜头 ${claiming.shotId}` : "未记录镜头" }}</span>
            <span class="claimTargetNode">目标节点：{{ claimTargetNodeId || "未记录目标节点" }}</span>
            <small v-if="claiming.slot || claiming.productionId" class="claimTargetOwner">
              {{ [claiming.slot, claiming.productionId].filter(Boolean).join(" · ") }}
            </small>
            <small v-if="claiming.promptSummary" class="claimTargetPrompt">请求摘要：{{ claiming.promptSummary }}</small>
          </div>
          <div class="claimHelp">先在 MiniMax 后台确认并下载该任务的产物到项目工作区，再从文件列表中选择对应的{{ mediaLabel(claiming.mediaType) }}文件；核对预览与目标镜头后再确认认领。</div>
          <div class="claimPick">
            <el-input v-model="claimPath" placeholder="选择工作区内已有文件" size="small" readonly />
            <el-button size="small" @click="openClaimFilePicker">选择文件</el-button>
          </div>
          <assetPreview v-if="claimPreviewAsset" class="claimPreview" :asset="claimPreviewAsset" />
          <div class="claimActions">
            <el-button size="small" type="primary" :loading="submitting" :disabled="!claimPath" @click="submitClaim">确认认领</el-button>
            <el-button size="small" @click="cancelClaim">取消</el-button>
          </div>
        </div>
      </el-tab-pane>
    </el-tabs>
  </el-dialog>
  <el-dialog v-model="filePickerVisible" title="选择工作区产物" width="min(620px, calc(100vw - 32px))" appendToBody>
    <div class="filePickerPath">{{ filePickerPath || "工作区根目录" }}</div>
    <el-button v-if="filePickerPath" link @click="navigateFilePicker(filePickerParent)">返回上一级</el-button>
    <el-table :data="filePickerEntries" size="small" maxHeight="360" @row-dblclick="openFilePickerEntry">
      <el-table-column label="名称" min-width="300">
        <template #default="{ row }">{{ row.type === "directory" ? "📁 " : "" }}{{ row.name }}</template>
      </el-table-column>
      <el-table-column label="操作" width="100">
        <template #default="{ row }">
          <el-button v-if="row.type === 'directory'" link @click="navigateFilePicker(row.path)">打开</el-button>
          <el-button v-else-if="isClaimFile(row.path)" link type="primary" @click="selectClaimFile(row.path)">选择</el-button>
        </template>
      </el-table-column>
    </el-table>
    <el-empty v-if="!filePickerLoading && !filePickerEntries.length" description="此目录没有文件" />
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { translate } from "@easyvideogen/i18n/vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { useWorkspaceStore } from "@/stores/workspace";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { writeClipboardText } from "@/lib/clipboard";
import { describeNodeError } from "@easyvideogen/node-shared/nodeErrorAdvice";
import assetPreview from "@/pages/workspace/panels/timeline/assetPreview.vue";
import {
  dedupeMediaTaskRows,
  mediaTaskRecoveryMimeType,
  mediaTaskRecoveryNodeId,
  mediaTaskRecoveryTarget,
  type MediaTaskRecoveryNodeState,
  type MediaTaskRecoveryTarget,
} from "@/lib/mediaTaskRecovery";

type TaskStatus = "pending" | "running" | "unknown" | "succeeded" | "failed" | "canceled";
type MediaTaskRow = {
  source: "media";
  id: string;
  mediaType: "image" | "video" | "audio";
  status: TaskStatus;
  modelType?: string;
  origin: string;
  shotId: string | null;
  quantity: number;
  error?: string;
  resultPaths: string[];
  result?: { path: string; mimeType: string; mediaType?: "image" | "video" | "audio"; durationSeconds?: number; requestedDurationSeconds?: number; width?: number; height?: number }[];
  outputDirectory?: string;
  request?: Record<string, unknown>;
  submittedAt?: number;
  providerJobId?: string;
  /** 已提交给供应商后取消/状态不明：供应商可能仍在执行，前端不直接重试。 */
  unreconciled: boolean;
  createdAt: number;
  updatedAt: number;
};
type ExportTaskRow = {
  source: "export";
  id: string;
  outputName: string;
  status: TaskStatus;
  progress: number;
  error: string | null;
  result: { completed?: { outputPath?: string; assetPath?: string | null } } | null;
  createdAt: number;
  updatedAt: number;
};
type TaskRow = MediaTaskRow | ExportTaskRow;
type ReconcileStatus = "unknown" | "canceled";
type ReconcileAction = "query" | "attachHandle" | "collect" | "absent";
type ReconcileReason = "submit_unconfirmed" | "restart_without_handle" | "poll_exhausted" | "lifetime_exceeded" | "canceledAfterSubmit";
/** 与 /api/ai/media/audit 的「待对账集合」一一对应：unknown + 已提交后取消。 */
type ReconcileTask = {
  taskId: string;
  workspace: string;
  shotId?: string;
  productionId?: string;
  slot?: string;
  mediaType: "image" | "video" | "audio";
  status: ReconcileStatus;
  reconcilable: boolean;
  allowedActions: ReconcileAction[];
  reason: ReconcileReason;
  promptSummary?: string;
  modelType?: string;
  providerJobId?: string;
  outputDirectory?: string;
  requestedAt: number;
  lastPollAt?: number;
  origin: string;
  sessionFile?: string;
};
/** 与 /api/ai/media/decide 的行结构一致；预算门确认后按同一行重发。 */
type MediaBudgetLine = { shotId: string | null; providerId: string; modelId: string; mediaType: "image" | "video" | "audio"; quantity: number; parameterHash?: string };
type MediaBudgetEstimate = {
  estimateId: string;
  totalQuantity: number;
  lines: MediaBudgetLine[];
  overProjectCount: boolean;
  overShotIds: string[];
  shotCounts: Record<string, number>;
  committedQuantity: number;
  unknownQuantity: number;
  canceledQuantity: number;
  policy: { projectGenerationLimit?: number; perShotGenerationLimit?: number };
};

const visible = defineModel<boolean>({ default: false });
const props = defineProps<{
  recover?: (target: MediaTaskRecoveryTarget) => Promise<{ applied: boolean; message?: string }>;
  readAppliedTaskIds?: (directory: string) => Promise<{ taskIds: string[]; nodes: MediaTaskRecoveryNodeState[] }>;
}>();
const recovering = ref("");
const workspaceStore = useWorkspaceStore();
const directory = computed(() => workspaceStore.project?.directory ?? "");
const files = useWorkspaceFiles(directory);
const tab = ref("all");
const mediaRows = ref<MediaTaskRow[]>([]);
const exportRows = ref<ExportTaskRow[]>([]);
// ACT: 媒体任务与导出任务分开保留，任一路读取成功就立刻提交对应数据，失败只保留该路旧行。
const rows = computed<TaskRow[]>(() => [...mediaRows.value, ...exportRows.value].sort((left, right) => right.createdAt - left.createdAt));
const reconcileTasks = ref<ReconcileTask[]>([]);
const loading = ref(false);
const claiming = ref<ReconcileTask | null>(null);
const claimPath = ref("");
const filePickerVisible = ref(false);
const filePickerPath = ref("");
const filePickerEntries = ref<{ name: string; path: string; type: "file" | "directory" }[]>([]);
const filePickerLoading = ref(false);
const submitting = ref(false);
const queryingTaskId = ref("");
// ACT: 同一次打开里已经成功应用的恢复任务保持只读；日志回放与实时推送各来一次也只落点一次。
const appliedRecoveryTaskIds = reactive(new Set<string>());
const recoveryNodeStates = ref<MediaTaskRecoveryNodeState[]>([]);
let appliedRecoveryLoading: Promise<void> | undefined;
const recoveryPromises = new Map<string, Promise<void>>();
const listErrors = ref({ media: "", export: "" });
const auditError = ref("");
const refreshError = computed(() => listErrors.value.media || listErrors.value.export);
const refreshFailing = ref(false);
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let pollAbort: AbortController | null = null;
let pendingRefresh = false;
let refreshGeneration = 0;
let firstLoadPending = true;

const reasonLabels: Record<ReconcileReason, string> = {
  submit_unconfirmed: "提交未确认",
  restart_without_handle: "重启后无法确认",
  poll_exhausted: "查询超时",
  lifetime_exceeded: "等待超时",
  canceledAfterSubmit: "提交后取消",
};

const statusLabels: Record<TaskStatus, string> = {
  pending: "排队中",
  running: "进行中",
  unknown: "状态不明",
  succeeded: "已完成",
  failed: "需要调整",
  canceled: "已取消",
};

function reasonLabel(reason: ReconcileReason) {
  return reasonLabels[reason] ?? reason;
}

function reconcileStatusLabel(status: ReconcileStatus) {
  return status === "canceled" ? "提交后取消" : "状态不明";
}

function mediaLabel(mediaType: "image" | "video" | "audio") {
  return mediaType === "image" ? "图片" : mediaType === "video" ? "视频" : "音频";
}

function sourceLabel(row: TaskRow) {
  return row.source === "export" ? translate("导出") : mediaLabel(row.mediaType);
}

function statusLabel(status: TaskStatus) {
  return statusLabels[status] ?? status;
}

function statusType(status: TaskStatus): "primary" | "success" | "warning" | "info" {
  if (status === "succeeded") return "success";
  if (status === "failed") return "info";
  if (status === "unknown") return "warning";
  if (status === "canceled") return "info";
  return "primary";
}

function progressLabel(row: TaskRow) {
  return row.source === "export" ? `${Math.round(row.progress)}%` : "—";
}

// ACT: 错误分类只用于标签措辞，技术细节仍留在「技术详情」里。
const nodeErrorKindLabels: Record<string, string> = {
  cancelled: "已取消",
  userStopped: "已停止",
  autoModeOff: "自动模式关闭",
  authorizationChanged: "授权失效",
  referenceIdentityConflict: "参考图身份冲突",
  contentVersionQuota: "版本名额已满",
  productionQuota: "提交额度已满",
  pendingUserInput: "待处理新输入",
  exportBlocked: "导出已阻止",
  runtimeStateChanged: "运行状态变化",
  orderStatusUnknown: "待核对",
  contentRejected: "内容安全",
  providerAuth: "鉴权或额度",
  providerQuota: "额度不足",
  rateLimited: "限流",
  modelUnavailable: "模型不可用",
  fileTooLarge: "文件过大",
  network: "网络",
  timeout: "超时",
  storage: "本地存储",
  security: "安全策略",
  contract: "参数不符",
  provider: "供应商",
  internal: "内部错误",
  businessBlocked: "操作被阻止",
};

/** ACT: 状态不明/已提交后取消的任务按对账语义说明，不能沿用“可以重试”的普通失败提示。 */
function needsReconcile(row: TaskRow) {
  return row.source === "media" && (row.unreconciled || row.status === "unknown");
}

function attentionLabel(row: TaskRow) {
  if (needsReconcile(row)) return "待核对";
  const media = row.source === "media" ? row as MediaTaskRow : undefined;
  if (!media?.error) return "需要调整";
  const kind = describeNodeError(media.error).kind;
  if (["cancelled", "userStopped", "autoModeOff", "authorizationChanged", "orderStatusUnknown"].includes(kind)) return nodeErrorKindLabels[kind]!;
  return `需要调整 · ${nodeErrorKindLabels[kind] ?? "未分类"}`;
}

/** ACT: 主视图只给一句可操作的原因，原始异常留在技术详情里。 */
function errorHint(row: TaskRow) {
  if (needsReconcile(row)) return "供应商可能已受理，请到「待对账」按原句柄查询，不要重复提交。";
  const message = row.source === "media" ? row.error : row.error ?? "";
  return message ? describeNodeError(message).hint : "";
}

function taskName(row: TaskRow) {
  if (row.source === "export") return row.outputName;
  return row.shotId ? `镜头 ${row.shotId}` : (row.modelType || "未归属镜头");
}

function formatTime(value: number) {
  return new Date(value).toLocaleString();
}

function canCancel(row: TaskRow) {
  return row.status === "pending" || row.status === "running";
}

/** ACT: 已提交给供应商后取消/状态不明的行供应商可能还在执行，只允许去待对账核对，不提供直接重试。 */
function isUnreconciled(row: TaskRow) {
  return row.source === "media" && row.unreconciled;
}

/** ACT: 全部任务页已经拿到对账集合，行内直接给“按原句柄查询”，不必再切标签页。 */
function reconcileTaskFor(row: TaskRow) {
  return row.source === "media" ? reconcileTasks.value.find(task => task.taskId === row.id) : undefined;
}

function reconcileLabel(row: TaskRow) {
  return reconcileTaskFor(row)?.allowedActions.includes("query") ? "按原句柄查询" : "去对账";
}

function reconcileRow(row: TaskRow) {
  const task = reconcileTaskFor(row);
  if (task) void queryTask(task);
  else goReconcile();
}

function canRetry(row: TaskRow) {
  if (isUnreconciled(row)) return false;
  return row.status === "failed" || row.status === "canceled";
}

function recoveryTarget(row: TaskRow): MediaTaskRecoveryTarget | undefined {
  return row.source === "media" ? mediaTaskRecoveryTarget(row) : undefined;
}

function recoveryPath(value: string) {
  return value.replaceAll("\\", "/").replace(/^\.?\//, "");
}

/** ACT: 成功落点后同一任务只读；待核对/失败任务没有恢复入口，避免借恢复入口自动重写业务节点。 */
function canRecover(row: TaskRow) {
  const target = recoveryTarget(row);
  if (!props.recover || appliedRecoveryTaskIds.has(row.id) || !target) return false;
  const expectedType = `remote-${target.mediaType}GenerationNode`;
  const matches = recoveryNodeStates.value.filter(node => node.nodeId === target.nodeId);
  if (matches.length !== 1 || matches[0]!.nodeType !== expectedType) return false;
  const match = matches[0]!;
  const baseline = target.request?.targetBaseline && typeof target.request.targetBaseline === "object" && !Array.isArray(target.request.targetBaseline)
    ? target.request.targetBaseline as {
      canvasId?: unknown; nodeId?: unknown; nodeType?: unknown; maxVersion?: unknown; outputPath?: unknown;
    } : undefined;
  if (typeof baseline?.canvasId === "string" && recoveryPath(baseline.canvasId) !== recoveryPath(match.canvasPath)) return false;
  if (typeof baseline?.nodeId === "string" && baseline.nodeId !== target.nodeId) return false;
  if (typeof baseline?.nodeType === "string" && baseline.nodeType !== match.nodeType) return false;
  if (typeof baseline?.maxVersion === "number" && match.maxVersion !== baseline.maxVersion) return false;
  if (typeof baseline?.outputPath === "string" && recoveryPath(match.outputPath ?? "") !== recoveryPath(baseline.outputPath)) return false;
  if (match.taskIds?.includes(row.id)) return false;
  const media = target.result[0];
  return !media || !match.paths.some(path => recoveryPath(path) === recoveryPath(media.path));
}

async function recoverTask(row: TaskRow) {
  if (!props.recover) return;
  const target = recoveryTarget(row);
  if (!target) return;
  if (appliedRecoveryTaskIds.has(row.id)) {
    ElMessage.info("该产物已应用回节点，无需重复写入");
    return;
  }
  const pending = recoveryPromises.get(row.id);
  if (pending) {
    await pending;
    return;
  }
  // ACT: 同一任务从日志回放与实时推送各来一次时共用同一次恢复；只有失败才保留可重试入口。
  const run = (async () => {
      recovering.value = row.id;
    try {
      const outcome = await props.recover!(target);
      // 只有真实写入才把任务记成已应用；基线不符等返回 applied=false 时仍保留“应用回节点”入口。
      if (outcome.applied) appliedRecoveryTaskIds.add(row.id);
      if (outcome.applied) ElMessage.success("产物已应用回节点");
      else ElMessage.info(outcome.message || "当前节点已是同一产物，没有重复添加版本");
    } catch (error) {
      console.warn("应用产物回节点没有完成", error);
      showWarning(actionErrorText(error, "操作没有完成，请稍后重试"));
    } finally {
      recovering.value = "";
      recoveryPromises.delete(row.id);
    }
  })();
  recoveryPromises.set(row.id, run);
  await run;
}

function locatePath(row: TaskRow) {
  if (row.status !== "succeeded") return "";
  // outputPath 是 execute.ts:537 返回的成片工作区相对路径，可直接交给 reveal；
  // assetPath 只在素材库登记成功时存在，可能为 null，不代表成片本体。
  return row.source === "export" ? (row.result?.completed?.outputPath ?? "") : (row.resultPaths[0] ?? "");
}

async function request(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init,
    // ACT: 单次请求加 15s 上限；悬挂连接不能让串行轮询的 pendingRefresh 永久为真、首屏一直转圈。
    signal: init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1", ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    // ACT: 预算门等业务错误的结构化负载要留给调用方判断，错误提示仍用服务端 message。
    const code = body?.data?.code ?? body?.code;
    throw Object.assign(new Error(body?.message || "请求没有完成"), {
      status: response.status,
      ...(typeof code === "string" ? { code } : {}),
      data: body?.data,
    });
  }
  return body;
}

function errorDetail(error: unknown) {
  const detail = error instanceof Error && error.message ? error.message : "";
  // 英文/原始网络错误只留诊断，界面给可执行的中文说明。
  if (!detail) return "请稍后重试";
  if (/failed to fetch|networkerror|fetch failed|load failed|timeout|econn|abort/i.test(detail)) return "网络或服务暂时不可用，请稍后重试";
  if (/\bat\s+\S+:\d+|\b(?:TypeError|ReferenceError|SyntaxError|RangeError)\b|^\s*Error:|\bstack\b/i.test(detail)) return "操作没有完成，请稍后重试";
  return detail;
}

const recentWarnings = new Map<string, number>();
/** 同一操作提示在短时间内只弹一次，避免连续点击或重复回执刷出多条相同警告。 */
function showWarning(message: string) {
  const now = Date.now();
  const previous = recentWarnings.get(message);
  if (previous !== undefined && now - previous < 4000) return;
  if (recentWarnings.size > 50) {
    for (const [key, at] of recentWarnings) if (now - at > 10000) recentWarnings.delete(key);
  }
  recentWarnings.set(message, now);
  ElMessage.warning(message);
}

/** 动作失败提示：网络/原始异常/内部编号不进主提示，具体内容仍保留在任务行技术详情。 */
function actionErrorText(error: unknown, fallback: string) {
  const detail = error instanceof Error && error.message ? error.message : "";
  if (!detail) return fallback;
  if (/failed to fetch|networkerror|fetch failed|load failed|timeout|econn|abort/i.test(detail)) return "网络或服务暂时不可用，请稍后重试";
  if (/\bat\s+\S+:\d+|\b(?:TypeError|ReferenceError|SyntaxError|RangeError)\b|^\s*Error:|\bstack\b/i.test(detail)) return fallback;
  const cleaned = detail
    .replace(/\b(?:AGENT|BINDING|MEDIA|DIRECTOR)_[A-Z0-9_]+\b/g, "")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned || fallback;
}

/** ACT: 只接住预算门下发的条数确认，其余错误保持原有提示路径。 */
function mediaBudgetEstimate(error: unknown) {
  const failure = error as { data?: { code?: string; estimate?: MediaBudgetEstimate } } | undefined;
  return failure?.data?.code === "MEDIA_BUDGET_CONFIRM_REQUIRED" ? failure.data.estimate : undefined;
}

/** ACT: 确认卡只说明本次生成条数与超限项；确认后按新尝试计额，原任务不会自动重投。 */
async function confirmMediaBudget(estimate: MediaBudgetEstimate) {
  const projectLimit = estimate.policy.projectGenerationLimit;
  const shotLimit = estimate.policy.perShotGenerationLimit;
  const shotId = estimate.overShotIds[0];
  const mediaType = estimate.lines[0]?.mediaType;
  const detail = [
    `本次重试将生成 ${estimate.totalQuantity} 条${mediaType ? mediaLabel(mediaType) : ""}`,
    ...(estimate.overProjectCount
      ? [projectLimit === undefined ? "项目累计生成条数已超限" : `项目累计已用 ${estimate.committedQuantity + estimate.unknownQuantity + estimate.canceledQuantity} 次，上限 ${projectLimit} 次`]
      : []),
    ...(shotId ? [`镜头 ${shotId} 累计 ${estimate.shotCounts[shotId] ?? 0} 次${shotLimit === undefined ? "" : `，单镜上限 ${shotLimit} 次`}`] : []),
    "确认后按新尝试计额，原任务不会自动重投",
  ];
  return ElMessageBox.confirm(detail.join("；"), "确认本次重试的生成条数", {
    type: "warning",
    confirmButtonText: "确认重试",
    cancelButtonText: "取消",
    closeOnClickModal: false,
  }).then(() => true, () => false);
}

/** ACT: 与 /api/ai/media/decide 的确认语义对齐：确认写 proceed，取消写 cancel 释放本次确认占位。 */
async function decideMediaBudget(estimate: MediaBudgetEstimate, approved: boolean) {
  const lines = estimate.lines.map(({ shotId, providerId, modelId, mediaType, quantity, parameterHash }) => ({
    shotId, providerId, modelId, mediaType, quantity, ...(parameterHash ? { parameterHash } : {}),
  }));
  await request("/api/ai/media/decide", {
    method: "POST",
    body: JSON.stringify({
      directory: directory.value,
      estimateId: estimate.estimateId,
      lines,
      action: approved ? "proceed" : "cancel",
      approvedShotIds: approved ? lines.map(line => line.shotId) : [],
      partial: true,
    }),
  });
}

function reportListFailure() {
  if (refreshFailing.value) return;
  refreshFailing.value = true;
  showWarning("任务状态暂时没有更新，已保留上次结果；可在任务中心手动重试");
}

function clearListFailureIfHealthy() {
  if (!listErrors.value.media && !listErrors.value.export) refreshFailing.value = false;
}

function clearPollTimer() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = undefined;
}

/** ACT: 关闭弹窗/切目录/重新打开时取消在途请求并作废本轮代次，旧响应不会再写回。 */
function cancelRefresh() {
  refreshGeneration++;
  pollAbort?.abort();
  pollAbort = null;
  pendingRefresh = false;
  loading.value = false;
  clearPollTimer();
}

/** ACT: 上一轮结束之后再排下一轮，避免慢响应下每轮都 stale、2 秒固定间隔导致列表永不更新。 */
function schedulePoll() {
  clearPollTimer();
  if (!visible.value || !directory.value) return;
  pollTimer = setTimeout(() => void pollTick(), 2000);
}

async function pollTick() {
  pollTimer = undefined;
  if (!visible.value) return;
  try {
    await refresh(false);
  } finally {
    schedulePoll();
  }
}

async function refresh(manual = false) {
  if (!directory.value || !visible.value) return;
  if (pendingRefresh) {
    // 后台轮询遇到在途请求直接跳过本轮；手动重试则取消在途请求后立即重查。
    if (!manual) return;
    cancelRefresh();
  }
  pendingRefresh = true;
  const requestId = ++refreshGeneration;
  const controller = new AbortController();
  pollAbort = controller;
  const requestedDirectory = directory.value;
  const query = `directory=${encodeURIComponent(requestedDirectory)}`;
  const stale = () => requestId !== refreshGeneration || requestedDirectory !== directory.value || controller.signal.aborted;
  // ACT: 只有首屏（还没有已显示行）和手动重试显示表格 loading；后台轮询静默更新并保留已显示行。
  if (manual || firstLoadPending) loading.value = true;
  const mediaRequest = request(`/api/ai/media/tasks?${query}`, { signal: controller.signal })
    .then(body => {
      if (stale()) return;
      // ACT: 同一任务可能同时出现在任务日志与实时推送里，按任务 id 去重，任务中心只保留一行。
      const tasks = dedupeMediaTaskRows((body?.data?.tasks ?? []) as Omit<MediaTaskRow, "source">[], task => task.id);
      mediaRows.value = tasks.map(task => ({ ...task, source: "media" as const }));
      listErrors.value.media = "";
      clearListFailureIfHealthy();
    })
    .catch(error => {
      if (stale()) return;
      listErrors.value.media = errorDetail(error);
      console.warn("读取媒体任务没有完成", error);
      reportListFailure();
    });
  const exportRequest = request(`/api/ffmpeg/exportTask/list?${query}`, { signal: controller.signal })
    .then(body => {
      if (stale()) return;
      exportRows.value = ((body?.data?.tasks ?? []) as Omit<ExportTaskRow, "source">[]).map(task => ({ ...task, source: "export" as const }));
      listErrors.value.export = "";
      clearListFailureIfHealthy();
    })
    .catch(error => {
      if (stale()) return;
      listErrors.value.export = errorDetail(error);
      console.warn("读取导出任务没有完成", error);
      reportListFailure();
    });
  const auditRequest = request(`/api/ai/media/audit?${query}`, { signal: controller.signal })
    .then(body => {
      if (stale()) return;
      reconcileTasks.value = dedupeMediaTaskRows((body?.data?.tasks ?? []) as ReconcileTask[], task => task.taskId);
      auditError.value = "";
    })
    .catch(error => {
      if (stale()) return;
      // ACT: 待对账读取失败只降级待对账页与角标，保留旧数据，不影响已经提交的全部任务列表。
      auditError.value = errorDetail(error);
      console.warn("读取待对账任务没有完成", error);
    });
  try {
    // ACT: 首屏只等任务列表本身；待对账读取慢或悬挂时不能一直盖着 loading 遮罩，让用户以为任务中心打不开。
    await Promise.allSettled([mediaRequest, exportRequest]);
    if (requestId === refreshGeneration) loading.value = false;
    await auditRequest;
    if (requestId === refreshGeneration) await loadAppliedRecoveryTasks();
  } finally {
    if (requestId === refreshGeneration) {
      pendingRefresh = false;
      pollAbort = null;
      loading.value = false;
      firstLoadPending = false;
    }
  }
}

async function manualRefresh() {
  await refresh(true);
  schedulePoll();
}

/** 复用画布按版本缓存的读取结果；画布未变化时由宿主直接返回缓存，不重新扫码整份画布。 */
async function loadAppliedRecoveryTasks() {
  const current = directory.value;
  if (!current || !props.readAppliedTaskIds) return;
  if (appliedRecoveryLoading) return appliedRecoveryLoading;
  const loading = (async () => {
    try {
      const scan = await props.readAppliedTaskIds!(current);
      if (directory.value !== current) return;
      for (const id of scan.taskIds) appliedRecoveryTaskIds.add(id);
      recoveryNodeStates.value = scan.nodes;
    } catch (error) {
      console.warn("读取已应用任务失败，本次仍可按重复应用幂等保护处理：", error);
    }
  })();
  appliedRecoveryLoading = loading;
  void loading.finally(() => { if (appliedRecoveryLoading === loading) appliedRecoveryLoading = undefined; });
  return loading;
}

function noteAppliedMediaTask(event: Event) {
  const taskId = (event as CustomEvent<{ taskId?: unknown }>).detail?.taskId;
  if (typeof taskId === "string" && taskId) appliedRecoveryTaskIds.add(taskId);
}

function start() {
  cancelRefresh();
  listErrors.value = { media: "", export: "" };
  auditError.value = "";
  refreshFailing.value = false;
  // 首屏才转圈：已有行时重新打开弹窗也静默更新。
  firstLoadPending = rows.value.length === 0;
  void pollTick();
}

function stop() {
  cancelRefresh();
}

watch(visible, open => {
  if (open) {
    start();
    void loadAppliedRecoveryTasks();
  }
  else stop();
});

watch(directory, () => {
  // 切目录立即作废在途请求并清空旧工作区数据；弹窗仍打开时按新目录重新拉取。
  cancelRefresh();
  mediaRows.value = [];
  exportRows.value = [];
  reconcileTasks.value = [];
  listErrors.value = { media: "", export: "" };
  auditError.value = "";
  refreshFailing.value = false;
  firstLoadPending = true;
  claiming.value = null;
  claimPath.value = "";
  filePickerVisible.value = false;
  filePickerPath.value = "";
  filePickerEntries.value = [];
  appliedRecoveryTaskIds.clear();
  recoveryNodeStates.value = [];
  appliedRecoveryLoading = undefined;
  if (visible.value) void loadAppliedRecoveryTasks();
  recoveryPromises.clear();
  queryingTaskId.value = "";
  if (visible.value) start();
});

onMounted(() => {
  window.addEventListener("easyvideogen:mediaTaskApplied", noteAppliedMediaTask);
});
onBeforeUnmount(() => {
  window.removeEventListener("easyvideogen:mediaTaskApplied", noteAppliedMediaTask);
  stop();
});

async function copy(text: string) {
  try {
    const outcome = await writeClipboardText(text);
    if (outcome === "confirmed") ElMessage.success("已复制");
    else console.info("[任务中心] 复制结果未确认，不提示用户");
  } catch (error) {
    console.warn("[任务中心] 复制明确失败", error);
    showWarning("复制没有完成，请手动选择文本");
  }
}

async function cancelTask(row: TaskRow) {
  try {
    if (row.source === "export") {
      await request("/api/ffmpeg/exportTask/cancel", {
        method: "POST",
        body: JSON.stringify({ directory: directory.value, exportTaskId: row.id }),
      });
    } else {
      await request("/api/ai/media/cancel", { method: "POST", body: JSON.stringify({ id: row.id }) });
    }
    ElMessage.success("已取消任务");
    await refresh(false);
  } catch (error) {
    console.warn("取消任务没有完成", error);
    showWarning(actionErrorText(error, "取消没有完成，请稍后重试"));
  }
}

/** ACT: 导出重试被拒说明时间轴在导出后已变化；默认按最新版重新导出，取消则保留原失败任务、不产生新成片。 */
async function confirmTimelineChangedExport() {
  return ElMessageBox.confirm(
    "时间轴在导出后已变化，按原版本重试不会再导出确认过的那个版本。可以用最新版重新导出，或先不导出。",
    "时间轴已变化",
    { type: "warning", confirmButtonText: "用最新版重新导出", cancelButtonText: "先不导出", closeOnClickModal: false },
  ).then(() => true, () => false);
}

function isTimelineChangedError(error: unknown) {
  const failure = error as { status?: number; code?: string } | undefined;
  return failure?.status === 409 && failure.code === "EXPORT_TIMELINE_CHANGED";
}

function retryExportTask(row: ExportTaskRow, useLatest = false) {
  return request("/api/ffmpeg/exportTask/retry", {
    method: "POST",
    body: JSON.stringify({ directory: directory.value, taskId: row.id, ...(useLatest ? { useLatest: true } : {}) }),
  });
}

async function retryTask(row: TaskRow) {
  // ACT: 待核对任务只能按原句柄查询/认领/确认无产物，任何入口都不得借重试自动重新提交给供应商。
  if (isUnreconciled(row)) {
    showWarning("该任务待核对，不能直接重试；请先到「待对账」按原句柄查询或认领产物");
    return;
  }
  try {
    if (row.source === "export") {
      try {
        await retryExportTask(row);
      } catch (error) {
        if (!isTimelineChangedError(error)) throw error;
        if (!await confirmTimelineChangedExport()) return;
        await retryExportTask(row, true);
      }
    } else {
      // ACT: 一次点击生成一次请求键，只有明确再次点击才换新键；同一请求的网络重试复用该键，
      // 服务端据此稳定映射到同一业务订单（不同点击 = 不同 requestKey = 不同 opId = 两笔订单）。
      const retryBody = { directory: directory.value, id: row.id, requestKey: crypto.randomUUID() };
      try {
        await request("/api/ai/media/retry", { method: "POST", body: JSON.stringify(retryBody) });
      } catch (error) {
        const estimate = mediaBudgetEstimate(error);
        if (!estimate) throw error;
        // ACT: 条数确认在任务中心就地完成：确认后带 estimateId 重发同一请求，预算门与账本不变。
        const confirmed = await confirmMediaBudget(estimate);
        await decideMediaBudget(estimate, confirmed);
        if (!confirmed) return;
        await request("/api/ai/media/retry", { method: "POST", body: JSON.stringify({ ...retryBody, estimateId: estimate.estimateId }) });
      }
    }
    ElMessage.success("已重新提交");
    await refresh(false);
  } catch (error) {
    console.warn("重新提交任务没有完成", error);
    showWarning(actionErrorText(error, "重新提交没有完成，请稍后重试"));
  }
}

function goReconcile() {
  tab.value = "reconcile";
  void refresh(false);
}

async function locate(row: TaskRow) {
  const path = locatePath(row);
  if (!path) return;
  try {
    await files.reveal(path);
  } catch (error) {
    console.warn("定位任务产物没有完成", error);
    showWarning("暂时无法定位文件");
  }
}

function queryResultMessage(outcome: { status?: TaskStatus; error?: string } | undefined) {
  if (outcome?.status === "succeeded") return "查询完成：供应商已产出，产物已回写任务中心";
  if (outcome?.status === "failed") return outcome.error ? `查询完成：供应商侧任务失败：${outcome.error}` : "查询完成：供应商侧任务失败";
  return "查询完成：供应商仍在处理，稍后会自动刷新";
}

async function queryTask(task: ReconcileTask) {
  if (queryingTaskId.value) return;
  queryingTaskId.value = task.taskId;
  try {
    // ACT: 只按原供应商句柄只读查询并结算事实，不转成新提交。
    const body = await request(`/api/ai/media/query?directory=${encodeURIComponent(directory.value)}&id=${encodeURIComponent(task.taskId)}`);
    ElMessage.success(queryResultMessage(body?.data));
    await refresh(false);
  } catch (error) {
    console.warn("按原句柄查询没有完成", error);
    // 失败展示服务端 message（无句柄/请求快照损坏等可执行原因），不做前端改写。
    showWarning(actionErrorText(error, "查询没有完成，请稍后重试"));
  } finally {
    queryingTaskId.value = "";
  }
}

async function attachProviderHandle(task: ReconcileTask) {
  let providerJobId: string;
  try {
    const answer = await ElMessageBox.prompt(
      `请先在 MiniMax 后台确认模型、请求时间和提示词摘要均与此任务相符，再粘贴任务 ID。绑定错误会把其他任务结果关联到当前镜头。\n\n模型：${task.modelType || "未知"}\n请求时间：${formatTime(task.requestedAt)}\n提示词：${task.promptSummary || "无记录"}`,
      "补录 MiniMax 任务 ID",
      { inputPlaceholder: "MiniMax task_id", inputPattern: /\S+/, inputErrorMessage: "请输入任务 ID", type: "warning", confirmButtonText: "绑定并查询", cancelButtonText: "取消" },
    );
    providerJobId = answer.value.trim();
  } catch {
    return;
  }
  try {
    await request("/api/ai/media/query/attach-handle", {
      method: "POST",
      body: JSON.stringify({ directory: directory.value, taskId: task.taskId, providerJobId }),
    });
    await queryTask({ ...task, providerJobId, allowedActions: ["query"] });
  } catch (error) {
    showWarning(actionErrorText(error, "绑定任务 ID 失败，请刷新后重试"));
  }
}

function mediaRowFor(taskId: string) {
  return mediaRows.value.find(item => item.id === taskId);
}

const claimTargetNodeId = computed(() => {
  const task = claiming.value;
  if (!task) return "";
  const row = mediaRowFor(task.taskId);
  return (row ? mediaTaskRecoveryNodeId(row) : undefined)
    ?? mediaTaskRecoveryNodeId({ origin: task.origin, ...(task.outputDirectory ? { outputDirectory: task.outputDirectory } : {}) })
    ?? "";
});

const claimPreviewAsset = computed<{ kind: "image" | "video" | "audio"; name: string; path: string; mimeType: string } | undefined>(() => {
  const task = claiming.value;
  const path = claimPath.value.trim();
  if (!task || !path) return undefined;
  return {
    kind: task.mediaType,
    name: path.split("/").pop() || path,
    path,
    mimeType: mediaTaskRecoveryMimeType(path),
  };
});

function claimRecoveryTarget(task: ReconcileTask, path: string) {
  const claimed = { path, mimeType: mediaTaskRecoveryMimeType(path), mediaType: task.mediaType };
  const row = mediaRowFor(task.taskId);
  const fromRow = row ? mediaTaskRecoveryTarget({ ...row, status: "succeeded", result: [claimed] }) : undefined;
  if (fromRow) return fromRow;
  return mediaTaskRecoveryTarget({
    id: task.taskId,
    mediaType: task.mediaType,
    status: "succeeded",
    origin: task.origin,
    ...(task.outputDirectory ? { outputDirectory: task.outputDirectory } : {}),
    result: [claimed],
  });
}

const filePickerParent = computed(() => filePickerPath.value.split("/").slice(0, -1).join("/"));

function isClaimFile(path: string) {
  const extension = path.split(".").pop()?.toLowerCase();
  const extensions: Record<ReconcileTask["mediaType"], string[]> = {
    image: ["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "tiff"],
    video: ["mp4", "mov", "webm", "ogv"],
    audio: ["mp3", "wav", "m4a", "ogg", "webm", "flac", "aac", "opus", "pcm"],
  };
  return !!extension && !!claiming.value && extensions[claiming.value.mediaType].includes(extension);
}

async function navigateFilePicker(path: string) {
  filePickerLoading.value = true;
  try {
    const listing = await files.list(path);
    filePickerPath.value = path;
    filePickerEntries.value = listing.entries;
  } catch (error) {
    showWarning(actionErrorText(error, "无法读取工作区文件"));
  } finally {
    filePickerLoading.value = false;
  }
}

function openClaimFilePicker() {
  filePickerVisible.value = true;
  void navigateFilePicker("");
}

function openFilePickerEntry(row: { path: string; type: "file" | "directory" }) {
  if (row.type === "directory") void navigateFilePicker(row.path);
  else if (isClaimFile(row.path)) selectClaimFile(row.path);
}

function selectClaimFile(path: string) {
  claimPath.value = path;
  filePickerVisible.value = false;
}

function startClaim(task: ReconcileTask) {
  claiming.value = task;
  claimPath.value = "";
  filePickerVisible.value = false;
  filePickerPath.value = "";
  filePickerEntries.value = [];
}

/** 取消只收起核对区与文件选择，不提交认领、不写目标节点。 */
function cancelClaim() {
  claiming.value = null;
  claimPath.value = "";
  filePickerVisible.value = false;
}

async function submitClaim() {
  const task = claiming.value;
  const path = claimPath.value.trim();
  if (!task || !path || submitting.value) return;
  submitting.value = true;
  try {
    await request("/api/ai/media/collect", {
      method: "POST",
      body: JSON.stringify({ taskId: task.taskId, assets: [{ path, mediaType: task.mediaType }] }),
    });
    const target = claimRecoveryTarget(task, path);
    claiming.value = null;
    claimPath.value = "";
    // ACT: 认领成功后按同一恢复目标回填一次；取消或预览阶段都不写目标节点。
    let placementHint = "";
    if (target && props.recover) {
      try {
        const outcome = await props.recover(target);
        // 只有真的写入版本才记已应用；基线不符/重复等返回 applied=false 时保留补落点入口。
        if (outcome.applied) appliedRecoveryTaskIds.add(task.taskId);
        placementHint = outcome.applied ? "" : (outcome.message || "当前节点已是同一产物，没有重复添加版本");
      } catch (error) {
        console.warn("认领后回填目标节点没有完成", error);
        placementHint = `认领成功，但产物没有写回目标节点：${errorDetail(error)}；可稍后在任务列表点击「应用回节点」`;
      }
    }
    if (placementHint) ElMessage.info(placementHint);
    if (!target || !props.recover) ElMessage.success("认领成功");
    else if (!placementHint) ElMessage.success("认领成功，产物已应用回节点");
    await refresh(false);
  } catch (error) {
    console.warn("认领产物没有完成", error);
    showWarning(actionErrorText(error, "认领没有完成，请检查路径后重试"));
  } finally {
    submitting.value = false;
  }
}

async function confirmAbsent(task: ReconcileTask) {
  try {
    await ElMessageBox.confirm("确认供应商侧没有产物？任务将关闭，之后可以重新发起。", "确认无产物", { type: "warning" });
  } catch {
    return;
  }
  try {
    await request("/api/ai/media/collect", { method: "POST", body: JSON.stringify({ taskId: task.taskId, absent: true }) });
    ElMessage.success("已确认无产物");
    await refresh(false);
  } catch (error) {
    console.warn("确认无产物没有完成", error);
    showWarning(actionErrorText(error, "操作没有完成，请稍后重试"));
  }
}
</script>

<style scoped lang="scss">
.taskHint {
  margin: 0 0 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.6;
}

.refreshError {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--ui-radius);
  background: var(--el-fill-color-light);
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.taskName {
  margin-right: 6px;
}

:deep(.taskActions .cell) {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;

  .el-button {
    margin-left: 0;
  }
}

.attentionTag {
  margin-right: 6px;
}

.taskReason {
  margin: 4px 0 0;
  color: var(--el-text-color-regular);
  font-size: 12px;
  line-height: 1.5;
}

.taskDetails {
  margin-top: 4px;
  color: var(--el-text-color-secondary);
  font-size: 12px;

  summary { cursor: pointer; }

  pre {
    max-height: 120px;
    margin: 4px 0 0;
    padding: 6px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--el-text-color-regular);
    background: var(--el-fill-color-light);
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--ui-radius);
  }
}

.jobId {
  margin-right: 4px;
  font-family: var(--el-font-family-monospace);
  font-size: 12px;
}

.claimBox {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
}

.claimTarget {
  display: flex;
  flex-basis: 100%;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--ui-radius);
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-size: 12px;
  line-height: 1.5;
}

.claimTargetShot,
.claimTargetNode {
  font-weight: 600;
}

.claimTargetOwner,
.claimTargetPrompt,
.claimHelp,
.reconcileOwner,
.filePickerPath {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.claimTargetOwner,
.claimTargetPrompt {
  flex-basis: 100%;
  overflow-wrap: anywhere;
}

.claimHelp {
  flex-basis: 100%;
  line-height: 1.5;
}

.claimPick {
  display: flex;
  flex-basis: 100%;
  align-items: center;
  gap: 8px;
}

.claimPreview {
  flex: 1 1 100%;
  height: 180px;
  min-height: 180px;
}

.claimActions {
  display: flex;
  flex-basis: 100%;
  align-items: center;
  gap: 8px;
}

.reconcileOwner {
  display: block;
  margin-top: 3px;
  overflow-wrap: anywhere;
}

.filePickerPath {
  margin-bottom: 8px;
  overflow-wrap: anywhere;
}
</style>
