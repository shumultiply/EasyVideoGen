<template>
  <el-dialog v-model="visible" title="任务中心" width="880px" alignCenter appendToBody @open="start" @closed="stop">
    <el-tabs v-model="tab">
      <el-tab-pane label="全部任务" name="all">
        <p class="taskHint">媒体生成与时间轴导出合并展示，每 2 秒刷新一次。取消只终止本地任务，重试会重新过条数门。</p>
        <div v-if="refreshError" class="refreshError" role="status" data-task-refresh-error>
          <span>任务状态暂时没有更新：{{ refreshError }}</span>
          <el-button link size="small" :loading="loading" @click="refresh">重试</el-button>
        </div>
        <el-empty v-if="!loading && !rows.length" description="当前工作区还没有任务" />
        <el-table v-else :data="rows" v-loading="loading" size="small" :maxHeight="440">
          <el-table-column label="来源" width="72">
            <template #default="{ row }">{{ sourceLabel(row as TaskRow) }}</template>
          </el-table-column>
          <el-table-column label="状态" width="92">
            <template #default="{ row }">
              <el-tag size="small" effect="plain" :type="statusType(row.status)">{{ statusLabel(row.status) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="进度" width="76">
            <template #default="{ row }">{{ progressLabel(row as TaskRow) }}</template>
          </el-table-column>
          <el-table-column label="镜头 / 文件" min-width="200">
            <template #default="{ row }">
              <span class="taskName">{{ taskName(row as TaskRow) }}</span>
              <el-tag v-if="row.error" class="attentionTag" size="small" type="info" effect="plain">需要调整</el-tag>
              <details v-if="row.error" class="taskDetails">
                <summary>技术详情</summary>
                <pre>{{ row.error }}</pre>
              </details>
            </template>
          </el-table-column>
          <el-table-column label="提交时间" width="150">
            <template #default="{ row }">{{ formatTime(row.createdAt) }}</template>
          </el-table-column>
          <el-table-column label="操作" width="300">
            <template #default="{ row }">
              <el-button v-if="canCancel(row as TaskRow)" link size="small" type="warning" @click="cancelTask(row as TaskRow)">取消</el-button>
              <el-button v-if="canRetry(row as TaskRow)" link size="small" type="primary" @click="retryTask(row as TaskRow)">重试</el-button>
              <el-button v-if="canRecover(row as TaskRow)" link size="small" type="success" :loading="recovering === row.id" @click="recoverTask(row as TaskRow)">应用回节点</el-button>
              <el-button v-if="locatePath(row as TaskRow)" link size="small" @click="locate(row as TaskRow)">定位</el-button>
              <el-button link size="small" @click="copy(row.id)">复制 ID</el-button>
            </template>
          </el-table-column>
        </el-table>
      </el-tab-pane>
      <el-tab-pane label="状态不明" name="unknown">
        <p class="taskHint">这些任务无法确认供应商是否已受理。请在供应商后台核对后，认领已有产物或确认无产物；不会自动重新生成。</p>
        <el-empty v-if="!unknownTasks.length" description="没有状态不明的任务" />
        <el-table v-else :data="unknownTasks" size="small" :maxHeight="440">
          <el-table-column label="类型" width="64">
            <template #default="{ row }">{{ mediaLabel(row.mediaType) }}</template>
          </el-table-column>
          <el-table-column label="原因" width="120">
            <template #default="{ row }">{{ reasonLabel(row.reason) }}</template>
          </el-table-column>
          <el-table-column label="模型" width="120">
            <template #default="{ row }">{{ row.modelType || "—" }}</template>
          </el-table-column>
          <el-table-column label="供应商任务 ID" min-width="180">
            <template #default="{ row }">
              <span class="jobId">{{ row.providerJobId || "（无句柄）" }}</span>
              <el-button v-if="row.providerJobId" link size="small" @click="copy(row.providerJobId)">复制</el-button>
            </template>
          </el-table-column>
          <el-table-column label="请求时间" width="150">
            <template #default="{ row }">{{ formatTime(row.requestedAt) }}</template>
          </el-table-column>
          <el-table-column label="操作" width="210">
            <template #default="{ row }">
              <el-button link size="small" @click="startClaim(row as UnknownTask)">认领产物</el-button>
              <el-button link size="small" type="warning" @click="confirmAbsent(row as UnknownTask)">确认无产物</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div v-if="claiming" class="claimBox">
          <span>工作区相对路径：</span>
          <el-input v-model="claimPath" placeholder="例如 assets/generated/xxx.png" size="small" />
          <el-button size="small" type="primary" :loading="submitting" @click="submitClaim">提交认领</el-button>
          <el-button size="small" @click="claiming = null">取消</el-button>
        </div>
      </el-tab-pane>
    </el-tabs>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { translate } from "@easyvideogen/i18n/vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { useWorkspaceStore } from "@/stores/workspace";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { writeClipboardText } from "@/lib/clipboard";
import type { MediaTaskRecoveryTarget } from "@/lib/mediaTaskRecovery";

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
type UnknownTask = {
  taskId: string;
  mediaType: "image" | "video" | "audio";
  modelType?: string;
  providerJobId?: string;
  requestedAt: number;
  reason: "submit_unconfirmed" | "restart_without_handle" | "poll_exhausted" | "lifetime_exceeded";
};

const visible = defineModel<boolean>({ default: false });
const props = defineProps<{ recover?: (target: MediaTaskRecoveryTarget) => Promise<{ applied: boolean; message?: string }> }>();
const recovering = ref("");
const workspaceStore = useWorkspaceStore();
const directory = computed(() => workspaceStore.project?.directory ?? "");
const files = useWorkspaceFiles(directory);
const tab = ref("all");
const rows = ref<TaskRow[]>([]);
const unknownTasks = ref<UnknownTask[]>([]);
const loading = ref(false);
const claiming = ref<UnknownTask | null>(null);
const claimPath = ref("");
const submitting = ref(false);
const refreshError = ref("");
const refreshFailing = ref(false);
let timer: ReturnType<typeof setInterval> | undefined;
// ACT: 2 秒轮询与手动刷新可能并发返回；只接受最后一次请求，避免旧响应覆盖新行或切目录后写回旧工作区数据。
let refreshRequest = 0;

const reasonLabels: Record<UnknownTask["reason"], string> = {
  submit_unconfirmed: "提交未确认",
  restart_without_handle: "重启后无法确认",
  poll_exhausted: "查询超时",
  lifetime_exceeded: "等待超时",
};

const statusLabels: Record<TaskStatus, string> = {
  pending: "排队中",
  running: "进行中",
  unknown: "状态不明",
  succeeded: "已完成",
  failed: "需要调整",
  canceled: "已取消",
};

function reasonLabel(reason: UnknownTask["reason"]) {
  return reasonLabels[reason] ?? reason;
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

function canRetry(row: TaskRow) {
  return row.status === "failed" || row.status === "canceled";
}

/** ACT: 只对 node 来源且 outputDirectory 严格等于 assets/<nodeId> 的成功任务提供恢复入口。 */
function recoveryTarget(row: TaskRow): MediaTaskRecoveryTarget | undefined {
  if (row.source !== "media" || row.status !== "succeeded" || row.origin !== "node") return;
  const match = row.outputDirectory?.match(/^assets\/([^/]+)$/);
  if (!match || !row.result?.length) return;
  return {
    taskId: row.id,
    mediaType: row.mediaType,
    nodeId: match[1]!,
    outputDirectory: row.outputDirectory!,
    result: row.result,
    ...(row.request ? { request: row.request } : {}),
  };
}

function canRecover(row: TaskRow) {
  return !!props.recover && !!recoveryTarget(row);
}

async function recoverTask(row: TaskRow) {
  const target = recoveryTarget(row);
  if (!target || !props.recover) return;
  recovering.value = row.id;
  try {
    const outcome = await props.recover(target);
    if (outcome.applied) ElMessage.success("产物已应用回节点");
    else ElMessage.info(outcome.message || "当前节点已是同一产物，没有重复添加版本");
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "应用回节点失败");
  } finally {
    recovering.value = "";
  }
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
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1", ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.message || "请求没有完成");
  return body;
}

async function refresh() {
  if (!directory.value) return;
  const requestId = ++refreshRequest;
  const requestedDirectory = directory.value;
  loading.value = true;
  try {
    const query = `directory=${encodeURIComponent(requestedDirectory)}`;
    const [media, exported, unknown] = await Promise.all([
      request(`/api/ai/media/tasks?${query}`),
      request(`/api/ffmpeg/exportTask/list?${query}`),
      request(`/api/ai/media/audit?${query}`),
    ]);
    if (requestId !== refreshRequest || requestedDirectory !== directory.value) return;
    const merged: TaskRow[] = [
      ...((media?.data?.tasks ?? []) as Omit<MediaTaskRow, "source">[]).map(task => ({ ...task, source: "media" as const })),
      ...((exported?.data?.tasks ?? []) as Omit<ExportTaskRow, "source">[]).map(task => ({ ...task, source: "export" as const })),
    ];
    rows.value = merged.sort((left, right) => right.createdAt - left.createdAt);
    unknownTasks.value = unknown?.data?.tasks ?? [];
    refreshError.value = "";
    refreshFailing.value = false;
  } catch (error) {
    if (requestId !== refreshRequest) return;
    // ACT: 轮询失败保留最后一次成功数据；只在状态从正常变为失败时提示一次，后续失败只更新内联状态。
    const detail = error instanceof Error && error.message ? error.message : "请稍后重试";
    // 英文/原始网络错误只留诊断，内联状态给可执行的中文说明。
    refreshError.value = /failed to fetch|networkerror|timeout|econn|abort/i.test(detail) ? "网络或服务暂时不可用" : detail;
    console.warn("读取任务没有完成", error);
    if (!refreshFailing.value) {
      refreshFailing.value = true;
      ElMessage.warning("任务状态暂时没有更新，已保留上次结果；可在任务中心手动重试");
    }
  } finally {
    if (requestId === refreshRequest) loading.value = false;
  }
}

watch(directory, () => {
  // 切目录立即作废在途请求；弹窗仍打开时按新目录重新拉取。
  refreshRequest++;
  rows.value = [];
  unknownTasks.value = [];
  refreshError.value = "";
  refreshFailing.value = false;
  if (visible.value) void refresh();
});

function start() {
  refreshError.value = "";
  refreshFailing.value = false;
  void refresh();
  if (timer) clearInterval(timer);
  timer = setInterval(() => void refresh(), 2000);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = undefined;
}

onBeforeUnmount(stop);

async function copy(text: string) {
  try {
    const outcome = await writeClipboardText(text);
    if (outcome === "confirmed") ElMessage.success("已复制");
    else console.info("[任务中心] 复制结果未确认，不提示用户");
  } catch (error) {
    console.warn("[任务中心] 复制明确失败", error);
    ElMessage.warning("复制没有完成，请手动选择文本");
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
    await refresh();
  } catch (error) {
    console.warn("取消任务没有完成", error);
    ElMessage.warning(error instanceof Error && error.message ? error.message : "取消没有完成，请稍后重试");
  }
}

async function retryTask(row: TaskRow) {
  try {
    if (row.source === "export") {
      await request("/api/ffmpeg/exportTask/retry", { method: "POST", body: JSON.stringify({ directory: directory.value, taskId: row.id }) });
    } else {
      await request("/api/ai/media/retry", { method: "POST", body: JSON.stringify({ directory: directory.value, id: row.id }) });
    }
    ElMessage.success("已重新提交");
    await refresh();
  } catch (error) {
    console.warn("重新提交任务没有完成", error);
    ElMessage.warning(error instanceof Error && error.message ? error.message : "重新提交没有完成，请稍后重试");
  }
}

async function locate(row: TaskRow) {
  const path = locatePath(row);
  if (!path) return;
  try {
    await files.reveal(path);
  } catch (error) {
    console.warn("定位任务产物没有完成", error);
    ElMessage.warning("暂时无法定位文件");
  }
}

function startClaim(task: UnknownTask) {
  claiming.value = task;
  claimPath.value = "";
}

async function submitClaim() {
  const task = claiming.value;
  if (!task || !claimPath.value.trim()) return;
  submitting.value = true;
  try {
    await request("/api/ai/media/collect", {
      method: "POST",
      body: JSON.stringify({ taskId: task.taskId, assets: [{ path: claimPath.value.trim(), mediaType: task.mediaType }] }),
    });
    ElMessage.success("认领成功");
    claiming.value = null;
    await refresh();
  } catch (error) {
    console.warn("认领产物没有完成", error);
    ElMessage.warning(error instanceof Error && error.message ? error.message : "认领没有完成，请检查路径后重试");
  } finally {
    submitting.value = false;
  }
}

async function confirmAbsent(task: UnknownTask) {
  try {
    await ElMessageBox.confirm("确认供应商侧没有产物？任务将关闭，之后可以重新发起。", "确认无产物", { type: "warning" });
  } catch {
    return;
  }
  try {
    await request("/api/ai/media/collect", { method: "POST", body: JSON.stringify({ taskId: task.taskId, absent: true }) });
    ElMessage.success("已确认无产物");
    await refresh();
  } catch (error) {
    console.warn("确认无产物没有完成", error);
    ElMessage.warning(error instanceof Error && error.message ? error.message : "操作没有完成，请稍后重试");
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

.attentionTag {
  margin-right: 6px;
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
  align-items: center;
  gap: 8px;
  margin-top: 12px;
}
</style>