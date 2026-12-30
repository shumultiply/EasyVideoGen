import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { lstat, lstatSync, realpathSync } from "@easyvideogen/file";
import { getEasyVideoGenDatabase, rebuildEasyVideoGenDatabase } from "@/utils/database";
import { stableStringify } from "@/utils/media/modelOverrides";
import type { GeneratedMedia, MediaGenerationRequest } from "@easyvideogen/tools-scaffold/runtime";
import { t } from "@/lib/i18n";
import { classifyFailure, failureAdviceOf, isTaskFailureType, type TaskFailureType } from "@/utils/media/failureType";
import { beginMediaGeneration, pollMediaJob, resolveMediaRequest } from "@/utils/media/generation";
import { probeMedia } from "@/utils/media/probe";
import { acquireMediaSlot } from "@/utils/media/semaphore";
import { reusableMediaTask, reusableMediaTaskBlocksExactContent } from "@/utils/media/taskReuse";
import { isWithin, resolveWorkspacePath } from "@/utils/workspace/files";

type MediaType = "image" | "video";
// ACT: 生成入口已不接受音频；历史音频任务仍要能在任务中心查询与认领产物，任务表读出的类型单独保留 audio。
type StoredMediaType = MediaType | "audio";
type MediaTaskStatus = "pending" | "running" | "unknown" | "succeeded" | "failed" | "canceled";
type MediaTaskOrigin = "node" | "tool" | "api";
export type UnknownTaskReason = "submit_unconfirmed" | "restart_without_handle" | "poll_exhausted" | "lifetime_exceeded" | "canceledAfterSubmit";

/**
 * ACT: 外部调用前后的持久证据级别，每级都能从任务行直接判定，不靠内存推断。
 * - registered：已登记、尚未发往供应商（不可能计费，重启后可安全放弃）。
 * - maybeSent：已进入供应商调用但没拿到句柄（可能已受理；重启后只能按不明处理）。
 * - handle：已拿到供应商句柄（按原句柄续查，绝不新投）。
 * - providerTerminal：供应商终态（成功/失败/取消）已落库。
 * - collected：终态回执已被制作记录消费。
 */
export type MediaTaskSubmitState = "registered" | "maybeSent" | "handle" | "providerTerminal" | "collected";

/** ACT: 提交前绑定的稳定业务身份；同一 opId 的归属、目标与规范化参数摘要不可变化。 */
export type MediaTaskIdentity = {
  /** 一次业务意图的稳定 ID；跨请求重投保持同一个。 */
  opId?: string;
  productionId?: string;
  /** ACT: 本次精确制作身份的主稿 ID；任务行/结算/重试都沿用同一归属。 */
  rootProductionId?: string;
  branchId?: string;
  /** 制作槽身份（图片 asset/镜头等），与请求快照里的槽锚一致。 */
  slot?: string;
  runId?: string;
  controlRevision?: number;
  /** 授权快照：来源/代次等审计字段；不保存凭据。 */
  authorization?: Record<string, unknown>;
  /** 归一化请求摘要；缺省由服务端按稳定内容计算。 */
  requestHash?: string;
};

function normalizeOrigin(origin: unknown): MediaTaskOrigin {
  if (origin === "tool" || origin === "agent") return "tool";
  if (origin === "api") return "api";
  return "node";
}

export type MediaTask = {
  id: string;
  shotId: string | null;
  quantity: number;
  quotedPrice: number | null;
  chargedPrice: number | null;
  currency: string | null;
  mediaType: MediaType;
  status: MediaTaskStatus;
  result?: GeneratedMedia[];
  error?: string;
  providerJobId?: string;
  /** 首次提交给供应商的时刻；有值时取消仍是「在途取消」，供应商可能继续执行并计费。 */
  submittedAt?: number;
  batchId?: string;
  modelType?: string;
  origin: MediaTaskOrigin;
  sessionFile?: string;
  recovered: boolean;
  failureType: TaskFailureType;
  /** 稳定业务身份与授权快照。 */
  opId?: string;
  productionId?: string;
  /** ACT: 精确主稿归属；重启/重试按原任务行取回，不按当前 control 重派生。 */
  rootProductionId?: string;
  branchId?: string;
  /** ACT: 服务端计算的请求内容版本（规范化请求 + 引用素材内容 hash）。 */
  contentVersion?: string;
  /** ACT: 人工重试 lineage：本任务由哪条原任务重试而来。 */
  retryOfTaskId?: string;
  slot?: string;
  requestHash?: string;
  runId?: string;
  controlRevision?: number;
  authorization?: Record<string, unknown>;
  /** 持久证据级别。 */
  submitState: MediaTaskSubmitState;
  /** 进程内单调累计的已观察耗时（休眠/重启的时间空档不计入）。 */
  observedElapsedMs: number;
  pollCount: number;
  pollFailures: number;
  /** 本次实际提交的派生参考与供应商请求证据；旧任务没有该字段。 */
  requestEvidence?: unknown;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

export type MediaTaskSubmitOptions = {
  /** 供应商侧模型标识；缺省从 request.modelId 读取。 */
  modelType?: string;
  /** 工具调用由工具结果回流，节点任务由终态事件唤醒会话。 */
  origin?: MediaTaskOrigin;
  /** 发起会话归属；节点调用方缺少上下文时由任务开始事件绑定一次。 */
  sessionFile?: string;
  /** 显式绕过已成功结果缓存；仍复用同键的 pending/running 任务，不得绕过 unknown/未对账取消的幂等屏障。 */
  force?: boolean;
  /** 提交所属批次；用于节点停止/删节点在拿不到 taskId 时按批次撤回尚未发往供应商的排队任务。 */
  batchId?: string;
  /** 稳定业务身份（opId/制作/分支/槽/run/授权快照）。缺省时仍按内容键幂等。 */
  identity?: MediaTaskIdentity;
  /** ACT: 服务端请求内容版本；写入任务行供缓存查询同源比对。缺省表示调用方未接线（不享受免额，也不作缓存命中依据）。 */
  contentVersion?: string;
  /** ACT: 人工重试 lineage（原任务 ID），只写入新任务行，不参与幂等身份。 */
  retryOfTaskId?: string;
  /**
   * ACT: 明确的新业务意图（人工重试）。同内容已有 pending/running 时不复用、另建一单；
   * 网络重放由调用方先按稳定 opId 命中原订单，不会走到这里。普通 force 仍保留“同内容在途复用”的防重复扣费行为。
   */
  explicitNewOrder?: boolean;
  /**
   * ACT: 真正发往供应商前（拿到并发槽后、429 退避重试前）再执行一次授权/输入检查。
   * 排队等待期间用户可能关闭无人值守或插话；只在建队列前检查会让已排队任务继续开单。
   */
  beforeSubmit?: () => void | Promise<void>;
};

type MediaTaskSubmission = { id: string } | { id: string; cacheHit: true; result: GeneratedMedia[] };

let tablesReadyFor: Database | null = null;
const controllers = new Map<string, AbortController>();

export type MediaTaskStartedEvent = {
  id: string;
  shotId?: string;
  workspace: string;
  mediaType: MediaType;
  status: "pending";
  modelType?: string;
  origin: MediaTaskOrigin;
  sessionFile?: string;
  recovered: false;
};

const startedListeners = new Set<(event: MediaTaskStartedEvent) => void>();

export function onMediaTaskStarted(listener: (event: MediaTaskStartedEvent) => void) {
  startedListeners.add(listener);
  return () => { startedListeners.delete(listener); };
}

export type MediaTaskSettledEvent = {
  /** 任务 id；同时以 taskId 明示，避免订阅方把事件 id 误当成通知 id。 */
  taskId: string;
  id: string;
  shotId?: string;
  workspace: string;
  mediaType: MediaType;
  status: "succeeded" | "failed" | "canceled" | "unknown";
  error?: string;
  modelType?: string;
  origin: MediaTaskOrigin;
  sessionFile?: string;
  recovered: boolean;
  result?: GeneratedMedia[];
  /** 产物路径的稳定投影；没有窗口在线时也足以定位产物。 */
  resultPaths: string[];
};

const settledListeners = new Set<(event: MediaTaskSettledEvent) => void>();

function failureMessageOf(message: string, type: TaskFailureType) {
  return `${failureAdviceOf(type)}（原始错误：${message.trim()}）`;
}

// ACT: 供应商适配器在独立 VM 上下文里抛出的 Error 不是宿主 Error 实例，直接 String(error) 会带 "Error:" 前缀；
// 优先取 message 字符串，让技术详情保留供应商原文而不是包装前缀。
function errorMessageOf(error: unknown) {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" && message ? message : String(error);
}

/** 订阅媒体任务终态事件（succeeded/failed/canceled）；返回退订函数。 */
export function onMediaTaskSettled(listener: (event: MediaTaskSettledEvent) => void) {
  settledListeners.add(listener);
  return () => { settledListeners.delete(listener); };
}

function emitTaskSettled(database: Database, id: string, onlyStatus?: MediaTaskStatus) {
  const row = database.query("SELECT id, workspace, mediaType, status, result, error, modelType, origin, sessionFile, recovered, request FROM mediaTasks WHERE id = ?")
    .get(id) as Record<string, unknown> | null;
  if (!row) return;
  const status = row.status as MediaTaskStatus;
  if (status !== "succeeded" && status !== "failed" && status !== "canceled" && status !== "unknown") return;
  if (onlyStatus && status !== onlyStatus) return;
  const result = typeof row.result === "string" ? JSON.parse(row.result) as GeneratedMedia[] : undefined;
  const resultPaths = Array.isArray(result) ? result.flatMap(item => typeof item?.path === "string" ? [item.path] : []) : [];
  const event: MediaTaskSettledEvent = {
    taskId: row.id as string,
    id: row.id as string,
    ...(shotIdFromRequest(row.request) ? { shotId: shotIdFromRequest(row.request)! } : {}),
    workspace: row.workspace as string,
    mediaType: row.mediaType as MediaType,
    status,
    error: typeof row.error === "string" ? row.error : undefined,
    modelType: typeof row.modelType === "string" ? row.modelType : undefined,
    origin: normalizeOrigin(row.origin),
    sessionFile: typeof row.sessionFile === "string" ? row.sessionFile : undefined,
    recovered: row.recovered === 1,
    result,
    resultPaths,
  };
  // ACT: 终态先落一条持久回执再通知在线订阅者；所有窗口离线时产物与归属不丢，重新上线可按 sessionFile 幂等认领。
  persistMediaTaskCompletion(database, event);
  for (const listener of settledListeners) {
    try {
      listener(event);
    } catch (error) {
      console.warn("媒体任务事件订阅者异常：", error);
    }
  }
}

// ACT: 独立轮询默认 5 秒一轮、串行执行；可用环境变量小幅调高并发（1-8），保守值避免触发供应商限流。
const jobPollInterval = Math.min(60000, Math.max(1000, Number(process.env.EASYVIDEOGEN_MEDIA_JOB_POLL_INTERVAL_MS) || 5000));
const jobPollConcurrency = Math.min(8, Math.max(1, Number(process.env.EASYVIDEOGEN_MEDIA_JOB_POLL_CONCURRENCY) || 1));
// ACT: 偶发查询失败按“进程内单调累计的真实失败窗口”判 unknown，不再用任务创建时间的墙钟兜底；
// 休眠/重启造成的时间空档不推断供应商失败，健康但无进展只降频/挂起，继续按原句柄查询。
const jobMaxLifetime = Math.max(60000, Number(process.env.EASYVIDEOGEN_MEDIA_JOB_MAX_LIFETIME_MS) || 2 * 60 * 60 * 1000);
const jobMaxPollInterval = Math.max(jobPollInterval, Number(process.env.EASYVIDEOGEN_MEDIA_JOB_MAX_POLL_INTERVAL_MS) || 5 * 60 * 1000);
// ACT: 每次轮询只按“实际观察到的等待”累计，单步上限避免把进程休眠/系统挂起的长空档算成供应商耗时。
const jobObservedStepCap = Math.max(1000, jobPollInterval * 4);
// ACT: 429 且供应商没有给 Retry-After 时的保守默认退避。
const jobRateLimitBackoff = Math.max(jobPollInterval, 30_000);

/** 进程内单调时钟：只在真实运行期间前进，重启归零；仅用于失败窗口判断。 */

type JobRow = {
  id: string;
  workspace: string;
  mediaType: StoredMediaType;
  request: string;
  providerJobId: string;
  createdAt: number;
  submitState: MediaTaskSubmitState | null;
  pollCount: number;
  pollFailures: number;
  pollNextAt: number | null;
  lastPollAt: number | null;
  observedElapsedMs: number;
};
const activeJobs = new Set<string>();
let jobPoller: ReturnType<typeof setInterval> | null = null;
let jobScanRunning = false;

const createMediaTasksTable = `CREATE TABLE IF NOT EXISTS mediaTasks (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  mediaType TEXT NOT NULL,
  status TEXT NOT NULL,
  request TEXT NOT NULL,
  idempotencyKey TEXT,
  result TEXT,
  error TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  providerJobId TEXT,
  modelType TEXT,
  origin TEXT NOT NULL DEFAULT 'node',
  sessionFile TEXT,
  recovered INTEGER NOT NULL DEFAULT 0,
  failureType TEXT NOT NULL DEFAULT 'unknown',
  completedAt INTEGER,
  unknownReason TEXT,
  collectRecord TEXT,
  shotId TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  submittedAt INTEGER,
  /** 稳定内容键：只由真实生成内容决定，旧库按存量请求回填后同样参与幂等查找。 */
  contentKey TEXT,
  /** 提交所属批次；节点停止/删节点拿不到 taskId 时按批次撤回未发出的请求。 */
  batchId TEXT,
  quotedPrice REAL,
  chargedPrice REAL,
  currency TEXT,
  opId TEXT,
  productionId TEXT,
  rootProductionId TEXT,
  branchId TEXT,
  requestHash TEXT,
  /** ACT: 服务端请求内容版本（规范化请求 + 引用素材内容 hash）；缓存查询唯一依据。 */
  contentVersion TEXT,
  /** ACT: 人工重试 lineage。 */
  retryOfTaskId TEXT,
  runId TEXT,
  controlRevision INTEGER,
  authorization TEXT,
  slot TEXT,
  submitState TEXT,
  /** 明确未受理（如 429）的提交尝试次数与最近证据；不参与轮询，只用于审计与取消判定。 */
  submitAttempts INTEGER NOT NULL DEFAULT 0,
  lastSubmitAt INTEGER,
  lastSubmitError TEXT,
  pollCount INTEGER NOT NULL DEFAULT 0,
  pollFailures INTEGER NOT NULL DEFAULT 0,
  pollNextAt INTEGER,
  lastPollAt INTEGER,
  observedElapsedMs INTEGER NOT NULL DEFAULT 0
)`;

// ACT: 批量提交先落请求快照与每行决定，再创建任务；进程中断后可按批次对账，不依赖客户端内存。
const createMediaTaskBatchesTable = `CREATE TABLE IF NOT EXISTS mediaTaskBatches (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  mediaType TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT '',
  sessionFile TEXT,
  force INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  requests TEXT NOT NULL DEFAULT '[]',
  results TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  completedAt INTEGER,
  /** 工作区+归属+媒体类型+顺序+逐行有效参数+逐行 force 的规范化指纹；不同即冲突。 */
  fingerprint TEXT,
  /** 逐行 force，回放时必须一并比较。 */
  rowForces TEXT NOT NULL DEFAULT '[]',
  /** 逐行稳定 opId，重入时按原身份核对。 */
  rowOpIds TEXT NOT NULL DEFAULT '[]'
)`;

// ACT: 终态回执落库；窗口离线时产物不丢，认领按 taskId 幂等，只回灌一次。
const createMediaTaskCompletionsTable = `CREATE TABLE IF NOT EXISTS mediaTaskCompletions (
  taskId TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  sessionFile TEXT,
  mediaType TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  resultPaths TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  settledAt INTEGER NOT NULL,
  claimedAt INTEGER,
  claimedBy TEXT,
  /** 同一 taskId 每次真实新终态（如 unknown→succeeded）递增；旧版本消费记录不得吞掉新产物。 */
  settlementVersion INTEGER NOT NULL DEFAULT 1,
  /** 两阶段认领的临时处理权；崩溃/写失败后按租约回收。 */
  claimToken TEXT,
  leaseUntil INTEGER,
  claimAttempts INTEGER NOT NULL DEFAULT 0,
  claimedVersion INTEGER,
  /** 通知按任务+结算版本去重；补发只补未通知版本。 */
  notifiedVersion INTEGER
)`;

// ACT: 只保留有生产者和消费方的列；旧库用 PRAGMA table_info 判存在后逐列 ALTER，绝不重建库。
const mediaTaskColumns: readonly (readonly [string, string])[] = [
  ["providerJobId", "TEXT"],
  ["idempotencyKey", "TEXT"],
  ["modelType", "TEXT"],
  ["origin", "TEXT NOT NULL DEFAULT 'node'"],
  ["sessionFile", "TEXT"],
  ["recovered", "INTEGER NOT NULL DEFAULT 0"],
  ["failureType", "TEXT NOT NULL DEFAULT 'unknown'"],
  ["completedAt", "INTEGER"],
  // ACT: 孤儿任务审计只需这两个标记列；价格列尚未落地，不得为 audit 提前添加。
  ["unknownReason", "TEXT"],
  ["collectRecord", "TEXT"],
  ["shotId", "TEXT"],
  ["quantity", "INTEGER NOT NULL DEFAULT 1"],
  // ACT: 取消发生在提交给供应商之后时，供应商侧可能仍计费；用提交时刻区分「排队中取消」与「在途取消」。
  ["submittedAt", "INTEGER"],
  ["contentKey", "TEXT"],
  ["batchId", "TEXT"],
  ["quotedPrice", "REAL"],
  ["chargedPrice", "REAL"],
  ["currency", "TEXT"],
  // ACT: 稳定业务身份与制作归属，外部调用前落库；opId 重投必须命中同一行。
  ["opId", "TEXT"],
  ["productionId", "TEXT"],
  // ACT: 精确主稿归属、服务端内容版本与人工重试 lineage；旧库逐列 ALTER。
  ["rootProductionId", "TEXT"],
  ["branchId", "TEXT"],
  ["requestHash", "TEXT"],
  ["contentVersion", "TEXT"],
  ["retryOfTaskId", "TEXT"],
  ["runId", "TEXT"],
  ["controlRevision", "INTEGER"],
  ["authorization", "TEXT"],
  ["slot", "TEXT"],
  // ACT: 提交证据级别。旧库按 submittedAt/providerJobId 回填，无法确定的一律按可能已发。
  ["submitState", "TEXT"],
  // ACT: 明确未受理的提交尝试单独留证据，允许把 submittedAt 回退到“已登记未发”，
  // 否则一次 429 之后下一次出队前的授权复核失败会因旧 submittedAt 永久卡在 running。
  ["submitAttempts", "INTEGER NOT NULL DEFAULT 0"],
  ["lastSubmitAt", "INTEGER"],
  ["lastSubmitError", "TEXT"],
  // ACT: 轮询调度与进程内单调观察窗口；与 createdAt 墙钟寿命彻底分开。
  ["pollCount", "INTEGER NOT NULL DEFAULT 0"],
  ["pollFailures", "INTEGER NOT NULL DEFAULT 0"],
  ["pollNextAt", "INTEGER"],
  ["lastPollAt", "INTEGER"],
  ["observedElapsedMs", "INTEGER NOT NULL DEFAULT 0"],
  // ACT: 本次生成实际使用的派生参考与供应商请求证据（JSON）；只留证据，不改任务身份或幂等键。
  ["requestEvidence", "TEXT"],
];

// ACT: 完成回执的结算版本、可回收租约与通知版本；旧库逐列 ALTER。
const mediaTaskCompletionColumns: readonly (readonly [string, string])[] = [
  ["settlementVersion", "INTEGER NOT NULL DEFAULT 1"],
  ["claimToken", "TEXT"],
  ["leaseUntil", "INTEGER"],
  ["claimAttempts", "INTEGER NOT NULL DEFAULT 0"],
  ["claimedVersion", "INTEGER"],
  ["notifiedVersion", "INTEGER"],
];

// ACT: 前端任务进度走轮询，终态事件走 onMediaTaskSettled 进程内订阅；frontendSubscriber 列从未有生产者，幂等删除遗留空列。
const droppedMediaTaskColumns = ["frontendSubscriber"] as const;

function migrateMediaTasks(database: Database) {
  const columns = new Set((database.query("PRAGMA table_info('mediaTasks')").all() as { name: string }[]).map(column => column.name));
  for (const [column, definition] of mediaTaskColumns) {
    if (!columns.has(column)) database.run(`ALTER TABLE mediaTasks ADD COLUMN ${column} ${definition}`);
  }
  for (const column of droppedMediaTaskColumns) {
    if (columns.has(column)) database.run(`ALTER TABLE mediaTasks DROP COLUMN ${column}`);
  }
  // ACT: 句柄只需在供应商命名空间内唯一；空句柄不参与约束，多个内部轮询任务可共存。
  database.run("DROP INDEX IF EXISTS idx_mediaTasks_providerJobId");
  database.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_mediaTasks_providerJobId ON mediaTasks(json_extract(request, '$.providerId'), providerJobId) WHERE providerJobId IS NOT NULL");
  // ACT: 唯一约束只覆盖 pending/running；不给 unknown 建唯一索引（旧库可能已有同键多条 unknown，建索引失败会触发整库重建），
  // unknown 的同键屏障由 submitMediaTask 的应用层查询负责，force 也不得绕过。
  database.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_mediaTasks_idempotencyActive ON mediaTasks(idempotencyKey) WHERE idempotencyKey IS NOT NULL AND status IN ('pending', 'running')");
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTasks_idempotencyLookup ON mediaTasks(workspace, mediaType, idempotencyKey, status, createdAt DESC) WHERE idempotencyKey IS NOT NULL");
  // ACT: 旧库的 idempotencyKey 可能按“含授权字段的完整请求”计算；回填只由内容决定的 contentKey，
  // 新查询同时按稳定键、旧键内容和 contentKey 查找，同一内容不会再重复下单。
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTasks_contentKey ON mediaTasks(workspace, mediaType, status, contentKey) WHERE contentKey IS NOT NULL");
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTasks_batchId ON mediaTasks(batchId) WHERE batchId IS NOT NULL");
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTasks_sessionBarrier ON mediaTasks(workspace, status, submittedAt)");
  // ACT: opId 是业务意图身份，同一工作区内不得对应不同任务行。
  database.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_mediaTasks_opId ON mediaTasks(workspace, opId) WHERE opId IS NOT NULL");
  // ACT: 缓存查询按服务端内容版本命中；旧行 contentVersion 为空不参与缓存（宁可重生成，不复用无法证明同内容的旧结果）。
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTasks_contentVersion ON mediaTasks(workspace, mediaType, status, contentVersion) WHERE contentVersion IS NOT NULL");
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTasks_pollSchedule ON mediaTasks(status, pollNextAt)");
  backfillMediaTaskContentKeys(database);
  backfillMediaTaskSubmitStates(database);
  database.run(createMediaTaskBatchesTable);
  migrateMediaTaskBatches(database);
  database.run(createMediaTaskCompletionsTable);
  migrateMediaTaskCompletions(database);
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTaskBatches_workspace ON mediaTaskBatches(workspace, createdAt DESC)");
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTaskCompletions_unclaimed ON mediaTaskCompletions(workspace, sessionFile, claimedVersion, settlementVersion, settledAt)");
}

// ACT: 旧批次账本没有指纹/逐行 force/opId；补空列后回放时按“无法证明相同”处理，宁可要求新批次。
function migrateMediaTaskBatches(database: Database) {
  const columns = new Set((database.query("PRAGMA table_info('mediaTaskBatches')").all() as { name: string }[]).map(column => column.name));
  for (const [column, definition] of [["fingerprint", "TEXT"], ["rowForces", "TEXT NOT NULL DEFAULT '[]'"], ["rowOpIds", "TEXT NOT NULL DEFAULT '[]'"]] as const) {
    if (!columns.has(column)) database.run(`ALTER TABLE mediaTaskBatches ADD COLUMN ${column} ${definition}`);
  }
}

function migrateMediaTaskCompletions(database: Database) {
  const columns = new Set((database.query("PRAGMA table_info('mediaTaskCompletions')").all() as { name: string }[]).map(column => column.name));
  for (const [column, definition] of mediaTaskCompletionColumns) {
    if (!columns.has(column)) database.run(`ALTER TABLE mediaTaskCompletions ADD COLUMN ${column} ${definition}`);
  }
  // ACT: 旧库只有 claimedAt；已认领视为已消费该版本，未认领保持可认领。
  database.run("UPDATE mediaTaskCompletions SET claimedVersion = settlementVersion WHERE claimedVersion IS NULL AND claimedAt IS NOT NULL");
  database.run("UPDATE mediaTaskCompletions SET notifiedVersion = claimedVersion WHERE notifiedVersion IS NULL AND claimedVersion IS NOT NULL");
}

// ACT: 按已有字段回填提交证据。旧库无法证明“未发出”的行一律按可能已发（unknown 屏障更保守）；
// 明确没有 submittedAt/providerJobId 的历史行在重启恢复时才按未发出处理。
function backfillMediaTaskSubmitStates(database: Database) {
  database.run("UPDATE mediaTasks SET submitState = 'handle' WHERE submitState IS NULL AND providerJobId IS NOT NULL");
  database.run("UPDATE mediaTasks SET submitState = 'maybeSent' WHERE submitState IS NULL AND providerJobId IS NULL AND submittedAt IS NOT NULL");
  database.run("UPDATE mediaTasks SET submitState = 'registered' WHERE submitState IS NULL AND providerJobId IS NULL AND submittedAt IS NULL AND status IN ('pending', 'running')");
  database.run("UPDATE mediaTasks SET submitState = 'providerTerminal' WHERE submitState IS NULL AND status IN ('succeeded', 'failed')");
  database.run("UPDATE mediaTasks SET submitState = 'maybeSent' WHERE submitState IS NULL AND status = 'unknown'");
  database.run("UPDATE mediaTasks SET submitState = 'registered' WHERE submitState IS NULL AND status = 'canceled' AND providerJobId IS NULL AND submittedAt IS NULL");
  database.run("UPDATE mediaTasks SET submitState = 'providerTerminal' WHERE submitState IS NULL AND status = 'canceled' AND (providerJobId IS NOT NULL OR submittedAt IS NOT NULL)");
}

// ACT: 存量任务按当时的完整请求回填稳定内容键；损坏的请求跳过并在查询时按原始键兜底，绝不因此重复下单。
function backfillMediaTaskContentKeys(database: Database) {
  const rows = database.query("SELECT id, workspace, mediaType, request FROM mediaTasks WHERE contentKey IS NULL AND idempotencyKey IS NOT NULL")
    .all() as { id: string; workspace: string; mediaType: MediaType; request: string }[];
  if (!rows.length) return;
  const update = database.prepare("UPDATE mediaTasks SET contentKey = ? WHERE id = ? AND contentKey IS NULL");
  for (const row of rows) {
    try {
      const request = JSON.parse(row.request) as MediaGenerationRequest;
      update.run(mediaTaskContentKey(row.workspace, row.mediaType, request), row.id);
    } catch (error) {
      console.warn("媒体任务请求快照无法解析，contentKey 未回填：", row.id, errorMessageOf(error));
    }
  }
}

function shotIdFromRequest(raw: unknown) {
  if (typeof raw !== "string") return null;
  try {
    const shotId = (JSON.parse(raw) as { shotId?: unknown }).shotId;
    return typeof shotId === "string" && shotId.trim() ? shotId.trim() : null;
  } catch {
    return null;
  }
}

function setupMediaTaskTables(database: Database) {
  database.run(createMediaTasksTable);
  migrateMediaTasks(database);
  database.run("UPDATE mediaTasks SET shotId = NULLIF(trim(json_extract(request, '$.shotId')), '') WHERE shotId IS NULL AND json_type(request, '$.shotId') = 'text'");
  tablesReadyFor = database;
}

function isMediaTaskDatabaseCorruption(error: unknown) {
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB";
}

function getDb(triggerRecovery = true) {
  let database: Database;
  try {
    database = getEasyVideoGenDatabase();
    if (tablesReadyFor !== database) setupMediaTaskTables(database);
  } catch (error) {
    // ACT: 只有驱动明确报告物理损坏才重建；busy、JSON、约束和 I/O 错误必须保留原库并上抛。
    if (!isMediaTaskDatabaseCorruption(error)) throw error;
    console.error("媒体任务数据库明确损坏，改名备份后重建：", error);
    database = rebuildEasyVideoGenDatabase();
    setupMediaTaskTables(database);
  }
  // ACT: 无句柄任务的产物扫描仍在首个媒体任务请求时 lazy 触发；启动入口只恢复 providerJobId 轮询。
  if (triggerRecovery) void ensureRecovery(database);
  return database;
}

let recovery: Promise<void> | null = null;
function ensureRecovery(database: Database) {
  const recoveryStart = Date.now();
  // ACT: 同步记录扫描时间，避免同 tick 新插入的任务被误判为遗留任务重放；先记录 recovery 再执行恢复体，防止 runMediaTask 内 getDb 同步重入产生第二个 Promise。
  recovery ??= Promise.resolve().then(() => recoverMediaTasks(database, recoveryStart)).catch(error => console.error("媒体任务恢复失败：", error));
  return recovery;
}

const rateLimitAttempts = 3;

// ACT: 提交结果分类优先采用结构化 status；供应商 SDK 文本（如“402 status code (no body)”“status code 402”）
// 与网关“HTTP 402”同样能证明请求未被受理，不能只认 HTTP 字样。只认明确状态码语境，避免把任务 ID/计数当状态码。
// ACT: AIOS 等插件在一次 generate 内完成创建、查询与下载；只有创建阶段（缺省或 stage=create）才能按状态码判定未受理，
// 查询/下载阶段失败（如 404）不能当成创建被拒而允许重新 POST。
function isCreationStageError(error: unknown): boolean {
  const record = (error ?? {}) as { stage?: unknown; cause?: { stage?: unknown } };
  const stage = typeof record.stage === "string" && record.stage.trim()
    ? record.stage.trim()
    : typeof record.cause?.stage === "string" && record.cause.stage.trim() ? record.cause.stage.trim() : "";
  return !stage || stage === "create" || stage === "submit";
}

function submissionStatusFromError(error: unknown): number | undefined {
  if (!isCreationStageError(error)) return undefined;
  const record = (error ?? {}) as { status?: unknown; statusCode?: unknown; httpStatus?: unknown; cause?: { status?: unknown; statusCode?: unknown; httpStatus?: unknown }; message?: unknown };
  const candidate = [record.status, record.statusCode, record.httpStatus, record.cause?.status, record.cause?.statusCode, record.cause?.httpStatus]
    .map(value => typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN)
    .find(value => Number.isFinite(value) && value >= 400 && value <= 599);
  if (candidate !== undefined) return candidate;
  const text = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : typeof record.message === "string" ? record.message : String(error);
  // ACT: 供应商错误串常带全角标点（如“失败，HTTP 401：…”），不能要求 HTTP 前是 ASCII 空白；
  // 任意非字母数字分隔都接受，否则明确 4xx 会被误判为 unknown，把槽位永久转成待对账、阻止合法重试。
  const http = /(?:^|[^A-Za-z0-9])HTTP\s*(?:\/[\d.]+)?\s*[:：]?\s*([45]\d\d)(?:\D|$)/i.exec(text);
  if (http?.[1]) return Number(http[1]);
  const suffixed = /\b([45]\d\d)\s+status(?:[\s_-]*code)?\b/i.exec(text);
  if (suffixed?.[1]) return Number(suffixed[1]);
  const prefixed = /\bstatus(?:[\s_-]*code)?\s*[:=：]?\s*([45]\d\d)\b/i.exec(text);
  return prefixed?.[1] ? Number(prefixed[1]) : undefined;
}

// ACT: 供应商对开单并发/每分钟请求有限额，超限返回 HTTP 429（未受理、不计费）。原实现直接判失败，
// 用户看到“调用频繁”却要手动重交；这里按 2s、4s 退避重试同一任务，不新建任务也不改变任务 ID。
function isRateLimitError(error: unknown) {
  const status = submissionStatusFromError(error);
  if (status !== undefined) return status === 429;
  const message = errorMessageOf(error);
  return /\bhttp\s*429\b|rate.?limit|too many requests|调用频繁|请求过于频繁/i.test(message);
}

export function isDefinitiveSubmissionRejection(error: unknown) {
  // ACT: 落盘/下载阶段失败（outputStage）或非创建阶段错误不得按创建被拒处理，避免重新 POST 已受理订单。
  if ((error as { mediaOutputStage?: unknown } | null)?.mediaOutputStage === true) return false;
  if (!isCreationStageError(error)) return false;
  const status = submissionStatusFromError(error);
  // ACT: 408/409 可能已受理；429 与明确的其他 4xx 响应证明本次请求未被受理。
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409;
}

/**
 * ACT: 明确未受理的尝试（429 等）必须先留证据再把“可能已发”回退到 registered。
 * 只保留 submittedAt 会让下一次出队前的授权复核失败无法用 cancelMediaTask(onlyUnsubmitted) 取消，
 * 任务永久停在 running/maybeSent 且没有供应商句柄；这里不重建订单，只更新同一任务行。
 */
function recordUnsubmittedAttempt(database: Database, id: string, error: unknown) {
  const now = Date.now();
  const message = errorMessageOf(error).slice(0, 1000);
  database.run("UPDATE mediaTasks SET submitAttempts = submitAttempts + 1, lastSubmitAt = ?, lastSubmitError = ?, submitState = 'registered', submittedAt = NULL, updatedAt = ? WHERE id = ? AND providerJobId IS NULL AND status IN ('pending', 'running')",
    [now, message, now, id]);
}

function waitBeforeRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** ACT: 429 优先使用供应商给出的 Retry-After（秒或毫秒），拿不到才退回保守默认。 */
function retryAfterNumber(value: unknown): number | undefined {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : undefined;
}

function retryAfterMsOf(error: unknown): number | undefined {
  const record = (error ?? {}) as { retryAfterMs?: unknown; retryAfter?: unknown; cause?: { retryAfterMs?: unknown; retryAfter?: unknown } };
  const millis = retryAfterNumber(record.retryAfterMs ?? record.cause?.retryAfterMs);
  if (millis !== undefined) return millis;
  const seconds = retryAfterNumber(record.retryAfter ?? record.cause?.retryAfter);
  if (seconds !== undefined) return seconds * 1000;
  const message = errorMessageOf(error);
  const matched = /retry[-_ ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s)?/i.exec(message);
  if (matched) {
    const value = Number(matched[1]);
    if (Number.isFinite(value)) return matched[2]?.toLowerCase() === "ms" ? value : value * 1000;
  }
  return undefined;
}

// ACT: 同批止损——同一批里某行明确模型/能力不可用后，后续依赖同一供应商/模型的未提交行不能再逐行试探：
// 同模型行先只放行一条做提交探针，其余等待它的提交结果；探针确认模型不可用则等待行本地失败并写明原因，
// 不调用供应商、不产生费用，也不换模型、删参考或降规格。其它供应商/模型的行各自并行，不受影响。
type ModelUnavailableNotice = { taskId: string };
type BatchModelGate = {
  createdAt: number;
  probeTaskId: string;
  resolved: boolean;
  unavailable?: ModelUnavailableNotice;
  waiters: Set<() => void>;
};
const batchModelGates = new Map<string, BatchModelGate>();
const batchModelGateTtlMs = 30 * 60 * 1000;

function pruneBatchModelGates(now: number) {
  for (const [key, gate] of batchModelGates) if (now - gate.createdAt > batchModelGateTtlMs) batchModelGates.delete(key);
}

type BatchModelGateEntry =
  | { role: "probe"; state: BatchModelGate }
  | { role: "waiter"; state: BatchModelGate }
  | { role: "go" }
  | { role: "blocked"; unavailable: ModelUnavailableNotice };

function enterBatchModelGate(cwd: string, batchId: string | undefined, request: MediaGenerationRequest, taskId: string): BatchModelGateEntry | undefined {
  if (!batchId || !request.providerId || !request.modelId) return undefined;
  const now = Date.now();
  pruneBatchModelGates(now);
  const key = `${cwd}\u0000${batchId}\u0000${request.providerId}\u0000${request.modelId}`;
  const existing = batchModelGates.get(key);
  if (!existing) {
    const state: BatchModelGate = { createdAt: now, probeTaskId: taskId, resolved: false, waiters: new Set() };
    batchModelGates.set(key, state);
    return { role: "probe", state };
  }
  if (existing.unavailable) return { role: "blocked", unavailable: existing.unavailable };
  if (existing.resolved) return { role: "go" };
  return { role: "waiter", state: existing };
}

function waitForBatchModelGate(state: BatchModelGate, signal: AbortSignal): Promise<ModelUnavailableNotice | "go" | "aborted"> {
  if (state.resolved) return Promise.resolve(state.unavailable ?? "go");
  if (signal.aborted) return Promise.resolve("aborted");
  return new Promise(resolve => {
    const finish = () => {
      signal.removeEventListener("abort", abort);
      state.waiters.delete(finish);
      resolve(state.unavailable ?? "go");
    };
    const abort = () => {
      state.waiters.delete(finish);
      resolve("aborted");
    };
    state.waiters.add(finish);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function releaseBatchModelGate(entry: BatchModelGateEntry | undefined, taskId: string) {
  if (!entry || entry.role !== "probe" || entry.state.resolved) return;
  const row = getDb(false).query("SELECT status, failureType FROM mediaTasks WHERE id = ?").get(taskId) as { status?: string; failureType?: string } | null;
  if (row?.status === "failed" && row.failureType === "modelUnavailable") entry.state.unavailable = { taskId };
  entry.state.resolved = true;
  for (const wake of [...entry.state.waiters]) wake();
  entry.state.waiters.clear();
}

/** 探针确认模型不可用：本行未发往供应商、未计费，本地记失败并把真实原因写回任务行。 */
function blockTaskForUnavailableModel(database: Database, id: string, request: MediaGenerationRequest) {
  const model = `${request.providerId ?? "（未指定）"}/${request.modelId ?? "（未指定）"}`;
  const reason = `同一批次已确认模型不可用（${model}），本行未提交供应商、未产生费用；请改用实际可用的模型后重新生成，不要原样重试`;
  const now = Date.now();
  const updated = database.run(`UPDATE mediaTasks SET status = 'failed', submitState = 'providerTerminal', error = ?, failureType = 'modelUnavailable', completedAt = ?, updatedAt = ? WHERE id = ? AND status IN ('pending', 'running') AND providerJobId IS NULL AND submittedAt IS NULL`,
    [failureMessageOf(reason, "modelUnavailable"), now, now, id]);
  if (updated.changes) emitTaskSettled(database, id, "failed");
}

async function runMediaTask(id: string, cwd: string, mediaType: MediaType, request: MediaGenerationRequest, options: MediaTaskSubmitOptions) {
  const database = getDb();
  const controller = new AbortController();
  controllers.set(id, controller);
  // ACT: 进入时同步登记同批同模型探针/等待位，保证同一批内按提交顺序判断，不依赖异步调度先后。
  const modelGate = enterBatchModelGate(cwd, options.batchId, request, id);
  try {
    if (modelGate?.role === "blocked") {
      blockTaskForUnavailableModel(database, id, request);
      return;
    }
    if (modelGate?.role === "waiter") {
      const verdict = await waitForBatchModelGate(modelGate.state, controller.signal);
      if (verdict === "aborted") throw controller.signal.reason ?? Object.assign(new Error("任务已取消"), { name: "AbortError" });
      if (verdict !== "go") {
        blockTaskForUnavailableModel(database, id, request);
        return;
      }
    }
    for (let attempt = 1; ; attempt++) {
      let releaseSlot: (() => void) | undefined;
      try {
        // ACT: 全局并发闸门只覆盖启动阶段，拿到供应商句柄后即释放；排队期间保持 pending，取消会立即退出队列。
        releaseSlot = await acquireMediaSlot(controller.signal);
        // ACT: 出队后、真正调用供应商前再复核一次实时授权/待处理输入；等待期间关闭无人值守或插话必须挡下。
        // ACT: 复核可能是异步的（桥执行代次要读持久账本），必须 await 后才允许提交。
        await options.beforeSubmit?.();
        // ACT: 取消占位在出队时同样阻止提交；单条提交也不能绕过批次 tombstone。
        assertMediaTaskBatchNotCanceled(cwd, options.batchId);
        // ACT: submittedAt 只证明“可能发出”，与 submitState 同时落库；此时还没拿到供应商句柄。
        const now = Date.now();
        const runningUpdate = database.run("UPDATE mediaTasks SET status = 'running', submitState = 'maybeSent', submittedAt = COALESCE(submittedAt, ?), lastPollAt = ?, updatedAt = ? WHERE id = ? AND status <> 'canceled' AND submitState IN ('registered', 'maybeSent')",
          [now, now, now, id]);
        // ACT: UPDATE 未命中说明任务在恢复扫描或排队的 await 期间已被取消，直接返回，避免一次无谓且可能计费的生成。
        if (runningUpdate.changes === 0) return;
        // ACT: 音频生成能力已移除；历史音频任务若走到重跑路径，在提交前直接失败，不能靠类型强转继续调用供应商。
        if ((mediaType as string) === "audio") {
          markJobFailed(id, "音频生成能力已移除，历史音频任务无法重新生成", "invalidParams");
          return;
        }
        const started = await beginMediaGeneration(cwd, mediaType as MediaType, request, controller.signal);
        if (started.kind === "pending") {
          // ACT: 句柄写入任务库后交给独立轮询；进程重启时按 providerJobId 续轮询，不重复提交计费任务。
          // 取消后才收到句柄也必须保留句柄与提交证据（用户停止意图已由 canceled 状态保留），供对账/只查询入口使用。
          const handedAt = Date.now();
          const updated = database.run(`UPDATE mediaTasks SET
            status = CASE WHEN status = 'canceled' THEN 'canceled' WHEN status IN ('pending', 'running') THEN 'running' ELSE status END,
            submitState = CASE WHEN status IN ('pending', 'running', 'canceled') THEN 'handle' ELSE submitState END,
            providerJobId = COALESCE(providerJobId, ?), modelType = COALESCE(modelType, ?),
            pollCount = CASE WHEN status IN ('pending', 'running') THEN 0 ELSE pollCount END,
            pollFailures = CASE WHEN status IN ('pending', 'running') THEN 0 ELSE pollFailures END,
            pollNextAt = CASE WHEN status IN ('pending', 'running', 'canceled') THEN ? ELSE pollNextAt END,
            lastPollAt = CASE WHEN status IN ('pending', 'running') THEN ? ELSE lastPollAt END,
            observedElapsedMs = CASE WHEN status IN ('pending', 'running') THEN 0 ELSE observedElapsedMs END,
            requestEvidence = COALESCE(?, requestEvidence),
            updatedAt = ? WHERE id = ? AND status IN ('pending', 'running', 'canceled', 'failed')`,
            [started.providerJobId, started.modelId, handedAt, handedAt, handedAt, started.evidence ? JSON.stringify(started.evidence) : null, id]);
          if (updated.changes) startJobPoller();
          return;
        }
        const settledAt = Date.now();
        // ACT: 已取消任务保留 canceled 与用户停止意图，但真实产物证据仍落库（不丢、不自动改成功）。
        const settled = database.run(`UPDATE mediaTasks SET status = CASE WHEN status = 'canceled' THEN status ELSE 'succeeded' END,
          submitState = 'providerTerminal', result = ?, error = CASE WHEN status = 'canceled' THEN error ELSE NULL END,
          failureType = CASE WHEN status = 'canceled' THEN failureType ELSE 'unknown' END, completedAt = COALESCE(completedAt, ?),
          requestEvidence = COALESCE(?, requestEvidence), updatedAt = ?
          WHERE id = ? AND status IN ('pending', 'running', 'canceled')`,
          [JSON.stringify(started.result), settledAt, started.evidence ? JSON.stringify(started.evidence) : null, settledAt, id]);
        if (settled.changes) {
          const fresh = database.query("SELECT status FROM mediaTasks WHERE id = ?").get(id) as { status: MediaTaskStatus } | null;
          if (fresh && fresh.status !== "canceled") emitTaskSettled(database, id);
        }
        return;
      } catch (error) {
        // ACT: 授权/输入在排队期间失效：本地取消未提交任务，不调用供应商、不产生费用。
        if ((error as { code?: unknown } | undefined)?.code === "MEDIA_TASK_AUTHORIZATION_REVOKED"
          || (error as { code?: unknown } | undefined)?.code === "MEDIA_TASK_BATCH_CANCELED") {
          if (cancelMediaTask(id, { onlyUnsubmitted: true })) return;
          // ACT: 取消未命中说明已有提交证据/句柄，不能静默停在 running；交给外层终态分类保留对账屏障。
          throw error;
        }
        // ACT: 明确未受理（429 等）先持久记录本次尝试，再把 submittedAt 回退到 registered，
        // 然后释放并发槽并退避。顺序不能反：下一次出队前的授权复核失败必须能按“未提交”取消。
        const rejectedWithoutHandle = !(error as { providerJobId?: unknown } | null)?.providerJobId
          && (isDefinitiveSubmissionRejection(error) || (error as { mediaSubmissionAttempted?: unknown } | null)?.mediaSubmissionAttempted === false);
        if (isRateLimitError(error) && rejectedWithoutHandle) {
          recordUnsubmittedAttempt(database, id, error);
          if (attempt < rateLimitAttempts && !controller.signal.aborted) {
            releaseSlot?.();
            releaseSlot = undefined;
            await waitBeforeRetry(retryAfterMsOf(error) ?? attempt * 2000, controller.signal);
            continue;
          }
        }
        throw error;
      } finally {
        releaseSlot?.();
      }
    }
  } catch (error) {
    // 已被取消的任务保留 canceled 状态与取消原因，不覆盖为失败；失败分类统一走 classifyFailure。
    const message = errorMessageOf(error);
    const failureType = classifyFailure(error);
    const now = Date.now();
    // ACT: 失败尝试（如明确 413）也保留本次派生参考与真实请求证据，供核对修正。
    const failedEvidence = (error as { evidence?: unknown } | null)?.evidence;
    if (failedEvidence) database.run("UPDATE mediaTasks SET requestEvidence = ?, updatedAt = ? WHERE id = ?", [JSON.stringify(failedEvidence), now, id]);
    // ACT: 适配器在发出供应商请求前抛的本地校验/准备错误（未受理）必须记为 failed 可重试，
    // 不能因为提交前打点的 maybeSent 就转成 unknown，让任务中心出现永远只能对账的假订单。
    const submissionAttempted = (error as { mediaSubmissionAttempted?: unknown } | null)?.mediaSubmissionAttempted;
    const unsubmitted = submissionAttempted === false;
    const outputStage = (error as { mediaOutputStage?: unknown } | null)?.mediaOutputStage === true;
    // ACT: 供应商已返回结果后的下载/落盘错误不是创建被拒；质量失败按技术失败结算，其余保留待核对。
    if (outputStage && failureType === "quality") {
      markJobFailed(id, message, "quality");
      return;
    }
    // ACT: 进入 maybeSent 后，只有供应商明确拒绝受理才允许 failed/retry；响应损坏、5xx、缺句柄及本地回接失败一律保持不明。
    if (!unsubmitted && (outputStage || !isDefinitiveSubmissionRejection(error))) {
      // ACT: unknown 也是终态证据，必须同时落 completedAt；否则“状态已写、回执未写”时进程退出，补扫永远找不回这次结算。
      const unknown = database.run("UPDATE mediaTasks SET status = 'unknown', unknownReason = 'submit_unconfirmed', error = ?, failureType = 'unknown', completedAt = COALESCE(completedAt, ?), updatedAt = ? WHERE id = ? AND providerJobId IS NULL AND status IN ('pending', 'running') AND (submitState = 'maybeSent' OR submittedAt IS NOT NULL)",
        [message, now, now, id]);
      if (unknown.changes) {
        emitTaskSettled(database, id, "unknown");
        return;
      }
    }
    // ACT: 未发出请求的本地失败若无法进一步归类，按参数/配置错误提示用户修正后重试，而不是让用户去供应商后台核对。
    const effectiveFailureType = unsubmitted && failureType === "unknown" ? "invalidParams" as const : failureType;
    const failureMessage = failureMessageOf(message, effectiveFailureType);
    database.run(`UPDATE mediaTasks SET
      status = CASE WHEN status = 'canceled' THEN status ELSE 'failed' END,
      submitState = CASE WHEN status = 'canceled' THEN submitState ELSE 'providerTerminal' END,
      error = CASE WHEN status = 'canceled' THEN error ELSE ? END,
      failureType = CASE WHEN status = 'canceled' THEN failureType ELSE ? END,
      completedAt = CASE WHEN status = 'canceled' THEN completedAt ELSE ? END,
      updatedAt = ? WHERE id = ? AND status IN ('pending', 'running')`, [failureMessage, effectiveFailureType, now, now, id]);
    // ACT: 供应商已成功、状态已落 succeeded 后才失败在“本地回执持久化”的异常，不能把任务改回 failed；
    // 兜底只处理仍在途的任务，成功后回执由启动 backfill/补扫补齐，避免同内容重试再下一笔真实订单。
    emitTaskSettled(database, id, "failed");
  } finally {
    controllers.delete(id);
    releaseBatchModelGate(modelGate, id);
  }
}

// ACT: 缓存命中只是省一次计费的优化；结果快照缺失或损坏时降级为新建任务，不能阻断生成
// （Agent 生成路径无法传 force，硬抛错会让同参数请求永久失败）。
function readCachedResult(raw: string | null | undefined): GeneratedMedia[] | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const result = JSON.parse(raw) as GeneratedMedia[];
    return Array.isArray(result) && result.length ? result : undefined;
  } catch (error) {
    console.warn("媒体任务缓存结果无法解析，已按新任务处理：", errorMessageOf(error));
    return undefined;
  }
}

function cachedResultFilesExist(cwd: string, result: GeneratedMedia[]) {
  // submitMediaTask is synchronous; mirror resolveWorkspacePath's safety checks without changing its callers.
  let root: string;
  try {
    root = realpathSync(cwd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  for (const media of result) {
    if (!media || typeof media.path !== "string") return false;
    const path = media.path;
    if (isAbsolute(path) || path.split(/[\\/]/).some(part => part === ".." || /[<>:\\"|?*\x00-\x1f]/.test(part)
      || (process.platform === "win32" && part !== "." && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\\.|$)/i.test(part))))) return false;
    try {
      const target = resolve(root, path);
      if (!isWithin(root, realpathSync(target))) return false;
      const info = lstatSync(target);
      if (info.isSymbolicLink() || !info.isFile()) return false;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  }
  return true;
}

/**
 * ACT: 幂等键只由真实提交内容决定，不能把“本次 run/控制代次/产品授权代次”算进去；否则换 run 后同内容
 * unknown 会被当成新任务重复计费。质检经验注入的策略 revision 与实际 Prompt 是真实提交内容，必须参与身份：
 * 否则改了策略还会命中旧的成功缓存，按新策略付款的生成结果无法追溯。同一策略重复提交仍然幂等。
 */
function stableMediaRequest(request: MediaGenerationRequest) {
  const stable = { ...request } as Record<string, unknown>;
  delete stable.unattendedRunId;
  delete stable.unattendedControlRevision;
  delete stable.productAuthorizationRunId;
  delete stable.productAuthorizationControlRevision;
  // ACT: 槽锚只用于制作记录的稳定槽身份，不改变供应商请求内容与幂等身份。
  delete stable.qualitySlotKey;
  delete stable.targetBaseline;
  // ACT: 素材来源节点身份只用于落点归属，属于内部证据，不改变内容与幂等身份。
  delete stable.referenceSources;
  // 判断理由和人工/自动来源不改变视频内容；真实 mode 与首尾图片仍参与缓存身份。
  delete stable.framePlan;
  return stable;
}

/** 稳定内容键：只由真实生成内容决定，新写入统一用它作为 idempotencyKey。 */
function mediaTaskContentKey(cwd: string, mediaType: MediaType, request: MediaGenerationRequest) {
  return createHash("sha256").update(stableStringify({ workspace: cwd, mediaType, request: stableMediaRequest(request) })).digest("hex");
}

/** 旧版键：历史任务按“含授权字段的完整请求”计算；新查询同时命中它，旧记录才不会被漏掉。 */
function legacyMediaTaskKey(cwd: string, mediaType: MediaType, request: MediaGenerationRequest) {
  return createHash("sha256").update(stableStringify({ workspace: cwd, mediaType, request })).digest("hex");
}

type BarrierMediaTaskRow = {
  id: string;
  status: "pending" | "running" | "unknown" | "canceled";
  providerJobId: string | null;
  submittedAt: number | null;
  idempotencyKey: string | null;
  contentKey: string | null;
  request: string;
  result: string | null;
};

// ACT: “已发出但未对账”覆盖 pending/running/unknown，以及以 canceled 结束但已有供应商句柄/提交时刻的任务；
// 后者供应商仍可能执行并计费，必须和 unknown 一样挡在重复提交之前。
const reconcileBarrierSql = "(status IN ('pending', 'running', 'unknown') OR (status = 'canceled' AND (providerJobId IS NOT NULL OR submittedAt IS NOT NULL)))";

function sameMediaTaskContent(row: BarrierMediaTaskRow, stableKey: string, legacyKey: string, stableContent: string) {
  if (row.idempotencyKey === stableKey || row.idempotencyKey === legacyKey || row.contentKey === stableKey) return true;
  if (row.contentKey !== null) return false;
  // ACT: contentKey 尚未回填（旧库/损坏请求）时按规范化内容比较；宁可多挡一次，也不能重复下单。
  try {
    return stableStringify(stableMediaRequest(JSON.parse(row.request) as MediaGenerationRequest)) === stableContent;
  } catch {
    return false;
  }
}

// ACT: 内容匹配命中的旧记录顺手回填 contentKey（不改进旧 idempotencyKey），下一次查找不再依赖内容比较。
function annotateMediaTaskContentKey(database: Database, row: BarrierMediaTaskRow, stableKey: string) {
  if (row.contentKey !== null) return;
  try {
    database.run("UPDATE mediaTasks SET contentKey = ? WHERE id = ? AND contentKey IS NULL", [stableKey, row.id]);
    row.contentKey = stableKey;
  } catch (error) {
    console.warn("媒体任务 contentKey 回填失败，已按内容匹配继续：", errorMessageOf(error));
  }
}

function findBarrierMediaTask(database: Database, cwd: string, mediaType: MediaType, stableKey: string, legacyKey: string, stableContent: string) {
  // ACT: 先按稳定键/旧键/contentKey 精确命中（有索引），只有全部未命中时才做一次受限的旧库内容扫描；
  // 旧实现把两类查询混在一起并统一 LIMIT 200，旧库超过 200 条未回填记录时可能漏掉屏障，导致重复下单。
  const exact = database.query(`SELECT id, status, providerJobId, submittedAt, idempotencyKey, contentKey, request, result FROM mediaTasks
    WHERE workspace = ? AND mediaType = ? AND ${reconcileBarrierSql}
      AND (idempotencyKey IN (?, ?) OR contentKey = ?)
    ORDER BY createdAt, rowid LIMIT 20`)
    .all(cwd, mediaType, stableKey, legacyKey, stableKey) as BarrierMediaTaskRow[];
  let matched = exact.find(row => sameMediaTaskContent(row, stableKey, legacyKey, stableContent));
  if (!matched) {
    // ACT: 旧库未回填 contentKey 的记录可能很多；分页扫描到命中或耗尽，不能因 LIMIT 200 漏掉第 201 条 unknown
    // 而重复提交供应商已受理的同一内容。只要最终匹配上一条，正确性优先于扫描成本。
    for (let offset = 0; ; offset += 200) {
      const legacyRows = database.query(`SELECT id, status, providerJobId, submittedAt, idempotencyKey, contentKey, request, result FROM mediaTasks
        WHERE workspace = ? AND mediaType = ? AND ${reconcileBarrierSql} AND contentKey IS NULL
        ORDER BY createdAt, rowid LIMIT 200 OFFSET ?`)
        .all(cwd, mediaType, offset) as BarrierMediaTaskRow[];
      matched = legacyRows.find(row => sameMediaTaskContent(row, stableKey, legacyKey, stableContent));
      if (matched || legacyRows.length < 200) break;
    }
  }
  if (matched) annotateMediaTaskContentKey(database, matched, stableKey);
  return matched ?? null;
}

// ACT: 同屏障：先精确键查询；旧库 contentKey 为空时再做一次受限内容扫描，避免 LIMIT 200 把可免费复用的记录挡掉。
function succeededMediaTaskRows(database: Database, cwd: string, mediaType: MediaType, stableKey: string, legacyKey: string) {
  const exact = database.query(`SELECT id, status, providerJobId, submittedAt, idempotencyKey, contentKey, request, result FROM mediaTasks
    WHERE workspace = ? AND mediaType = ? AND status = 'succeeded'
      AND (idempotencyKey IN (?, ?) OR contentKey = ?)
    ORDER BY createdAt DESC, rowid DESC LIMIT 20`)
    .all(cwd, mediaType, stableKey, legacyKey, stableKey) as BarrierMediaTaskRow[];
  const legacy = exact.length ? [] : database.query(`SELECT id, status, providerJobId, submittedAt, idempotencyKey, contentKey, request, result FROM mediaTasks
    WHERE workspace = ? AND mediaType = ? AND status = 'succeeded' AND contentKey IS NULL
    ORDER BY createdAt DESC, rowid DESC LIMIT 200`)
    .all(cwd, mediaType) as BarrierMediaTaskRow[];
  return exact.length ? exact : legacy;
}

function hasMediaTaskCompletion(database: Database, taskId: string) {
  return Boolean(database.query("SELECT 1 FROM mediaTaskCompletions WHERE taskId = ?").get(taskId));
}

function findCachedMediaTask(database: Database, cwd: string, mediaType: MediaType, stableKey: string, legacyKey: string, stableContent: string, contentVersion?: string) {
  const rows = contentVersion
    // ACT: 接线了服务端内容版本后只按内容版本命中——参考素材内容被替换时旧请求键会命中错误缓存。
    ? database.query(`SELECT id, status, providerJobId, submittedAt, idempotencyKey, contentKey, request, result FROM mediaTasks
        WHERE workspace = ? AND mediaType = ? AND status = 'succeeded' AND contentVersion = ?
        ORDER BY createdAt DESC, rowid DESC LIMIT 20`).all(cwd, mediaType, contentVersion) as BarrierMediaTaskRow[]
    : succeededMediaTaskRows(database, cwd, mediaType, stableKey, legacyKey);
  for (const row of rows) {
    if (!contentVersion && !sameMediaTaskContent(row, stableKey, legacyKey, stableContent)) continue;
    const cached = readCachedResult(row.result);
    // ACT: 缓存只是省一次计费的优化；文件已不在时继续找更早的同内容成功记录，不能挡住真实生成。
    if (cached && cachedResultFilesExist(cwd, cached)) {
      annotateMediaTaskContentKey(database, row, stableKey);
      return { id: row.id, result: cached };
    }
  }
  return null;
}

/**
 * ACT: 查询“同一服务端内容版本”的已知成功缓存（SQLite 真实成功 + 产物文件仍存在）。
 * 调用方必须在任何容量预留之前调用：命中即直接返回原产物，零新任务行、零供应商调用、零额度；
 * 预留后再用同一函数复核，缓存失效时必须重新取得额度（不得 0 尝试生成）。
 */
export function findCachedMediaTaskResult(cwd: string, mediaType: MediaType, request: MediaGenerationRequest, contentVersion: string | undefined) {
  if (!contentVersion) return null;
  const resolved = resolveMediaTaskRequest(mediaType, request);
  const database = getDb();
  const stableContent = stableStringify(stableMediaRequest(resolved));
  const stableKey = mediaTaskContentKey(cwd, mediaType, resolved);
  const legacyKey = legacyMediaTaskKey(cwd, mediaType, resolved);
  return findCachedMediaTask(database, cwd, mediaType, stableKey, legacyKey, stableContent, contentVersion);
}

/**
 * ACT: 供应商已成功、但本地结算回执从未落库（emitTaskSettled 写回执失败/进程中断）的同一内容任务。
 * 这不是“已交付成功缓存”，不能按缺失文件放行真实生成；也没有结算版本可供认领。命中时复用原任务 id，
 * 由启动 backfill/补扫补回执，绝不重新下单。
 */
function findUnacknowledgedMediaTask(database: Database, cwd: string, mediaType: MediaType, stableKey: string, legacyKey: string, stableContent: string) {
  for (const row of succeededMediaTaskRows(database, cwd, mediaType, stableKey, legacyKey)) {
    if (!sameMediaTaskContent(row, stableKey, legacyKey, stableContent)) continue;
    if (!readCachedResult(row.result)) continue;
    if (hasMediaTaskCompletion(database, row.id)) continue;
    annotateMediaTaskContentKey(database, row, stableKey);
    return row;
  }
  return null;
}

export type MediaTaskSubmissionDecision =
  | { kind: "reuse"; id: string }
  | { kind: "cache"; id: string; request: MediaGenerationRequest; result: GeneratedMedia[] }
  | { kind: "create"; request: MediaGenerationRequest; idempotencyKey: string }
  | { kind: "barrier"; code: "MEDIA_TASK_UNKNOWN" | "MEDIA_TASK_UNRECONCILED"; taskId: string; status: "unknown" | "canceled"; submittedAt?: number; providerJobId?: string };

type MediaTaskBarrierDecision = Extract<MediaTaskSubmissionDecision, { kind: "barrier" }>;

// ACT: 视频任务快照必须带真实 adapter；旧任务或直接调用缺适配器时在计费前拒绝，重启后也不再重猜协议。
function resolveMediaTaskRequest(mediaType: MediaType, request: MediaGenerationRequest) {
  const resolved = resolveMediaRequest(request, mediaType);
  if (mediaType === "video" && !resolved.adapter) {
    throw Object.assign(new Error("视频模型未登记版本化 adapter，已拒绝创建计费任务；请更新供应商适配文件"), { status: 400 });
  }
  return resolved;
}

type MediaTaskDecisionOptions = { force?: boolean; contentVersion?: string; explicitNewOrder?: boolean; identity?: MediaTaskIdentity };

function decideResolvedMediaTaskSubmission(cwd: string, mediaType: MediaType, resolved: MediaGenerationRequest, options: MediaTaskDecisionOptions = {}): MediaTaskSubmissionDecision {
  const database = getDb();
  const stableContent = stableStringify(stableMediaRequest(resolved));
  const stableKey = mediaTaskContentKey(cwd, mediaType, resolved);
  const legacyKey = legacyMediaTaskKey(cwd, mediaType, resolved);
  const existing = findBarrierMediaTask(database, cwd, mediaType, stableKey, legacyKey, stableContent);
  // ACT: 同键 pending/running 直接复用原任务 id；不得再建第二单。
  // ACT: 唯一例外是“明确人工重试（explicitNewOrder）”——两次人工点击是两个独立意图，必须各建一单；
  // 同一 HTTP 网络重放由更高层先按 requestKey 派生的稳定 opId 命中原任务，不会走到这里。
  if (!options.explicitNewOrder && (existing?.status === "pending" || existing?.status === "running")) return { kind: "reuse", id: existing.id };
  if (!options.force) {
    // ACT: 先看可免费复用的成功缓存；命中缓存不新增订单，因此可以优先于同键旧 unknown 返回。
    const cached = findCachedMediaTask(database, cwd, mediaType, stableKey, legacyKey, stableContent, options.contentVersion);
    if (cached) return { kind: "cache", id: cached.id, request: resolved, result: cached.result };
  }
  // ACT: 供应商已成功但本地结算回执缺失的任务按原任务复用，不进 unknown/取消屏障也不新建订单；
  // force 同样不能绕过，否则一次回执写失败就会变成第二笔真实扣费。
  const unacknowledged = findUnacknowledgedMediaTask(database, cwd, mediaType, stableKey, legacyKey, stableContent);
  if (unacknowledged) return { kind: "reuse", id: unacknowledged.id };
  // ACT: 只有同制作同分支的请求、镜头、目标或槽位（或旧记录/未归属请求的精确内容）构成局部屏障；其他独立制作可以继续。
  const scopedTask = reusableMediaTask(database, cwd, mediaType, stableKey, {
    shotId: resolved.shotId,
    targetNodeId: resolved.targetNodeId,
    assetId: resolved.assetId,
    characterId: resolved.characterId,
    view: resolved.view,
    ...(options.identity?.productionId ? { productionId: options.identity.productionId } : {}),
    ...(options.identity?.rootProductionId ? { rootProductionId: options.identity.rootProductionId } : {}),
    ...(options.identity?.branchId ? { branchId: options.identity.branchId } : {}),
  });
  const exactContentBarrier = existing && (existing.status === "unknown" || existing.status === "canceled")
    && reusableMediaTaskBlocksExactContent(database, existing.id, options.identity) ? existing : null;
  const scopedBarrier = scopedTask ?? exactContentBarrier;
  if (scopedBarrier) {
    // ACT: 发送结果不明/已发后取消的屏障，force 也不能绕过。
    const canceled = scopedBarrier.status === "canceled";
    return {
      kind: "barrier",
      code: canceled ? "MEDIA_TASK_UNRECONCILED" : "MEDIA_TASK_UNKNOWN",
      taskId: scopedBarrier.id,
      status: canceled ? "canceled" : "unknown",
      ...(scopedBarrier.submittedAt ? { submittedAt: scopedBarrier.submittedAt } : {}),
      ...(scopedBarrier.providerJobId ? { providerJobId: scopedBarrier.providerJobId } : {}),
    };
  }
  return { kind: "create", request: resolved, idempotencyKey: stableKey };
}

/** 单条提交决策：复用/缓存/新建/屏障；force 只影响缓存，不改变屏障判定。 */
export function decideMediaTaskSubmission(cwd: string, mediaType: MediaType, request: MediaGenerationRequest, options: MediaTaskDecisionOptions = {}) {
  return decideResolvedMediaTaskSubmission(cwd, mediaType, resolveMediaTaskRequest(mediaType, request), options);
}

export function mediaTaskBarrierError(decision: MediaTaskBarrierDecision): Error & { status: number; code: string; data: Record<string, unknown> } {
  const message = decision.code === "MEDIA_TASK_UNKNOWN"
    ? `同一请求或同一制作/分支内相同镜头、目标、槽位的媒体任务（${decision.taskId}）状态不明，供应商侧可能已受理并计费；对账完成前已阻止受影响范围的重复付费，其他独立制作、镜头或素材可继续。请到任务中心「状态不明」核对供应商记录后认领产物，或确认无产物后再重试`
    : `同一请求或同一制作/分支内相同镜头、目标、槽位的媒体任务（${decision.taskId}）已显式取消，但已发出给供应商（${decision.providerJobId ? `句柄 ${decision.providerJobId}` : "已记录提交时刻"}），供应商可能仍在执行并计费；未对账前已阻止受影响范围的重复付费，其他独立制作、镜头或素材可继续。请到任务中心核对供应商记录并认领产物，不要重复下单`;
  return Object.assign(new Error(message), {
    status: 409,
    code: decision.code,
    data: {
      code: decision.code,
      taskId: decision.taskId,
      status: decision.status,
      ...(decision.providerJobId ? { providerJobId: decision.providerJobId } : {}),
      ...(decision.submittedAt ? { submittedAt: decision.submittedAt } : {}),
    },
  });
}

/** 提交资格预检：与 submitMediaTask 用同一套决策；force 不得绕过屏障。 */
export function assertMediaTasksSubmittable(cwd: string, mediaType: MediaType, requests: MediaGenerationRequest[], options: { force?: boolean; perRowForce?: readonly (boolean | undefined)[]; identity?: MediaTaskIdentity } = {}) {
  for (const [index, request] of requests.entries()) {
    const decision = decideMediaTaskSubmission(cwd, mediaType, request, { force: options.perRowForce?.[index] ?? options.force, ...(options.identity ? { identity: options.identity } : {}) });
    if (decision.kind === "barrier") throw mediaTaskBarrierError(decision);
  }
}

function batchCanceledError(batchId: string) {
  return Object.assign(new Error("该批生成已被停止，未创建任何新任务"), {
    status: 409, code: "MEDIA_TASK_BATCH_CANCELED", data: { code: "MEDIA_TASK_BATCH_CANCELED", batchId },
  });
}

/** ACT: 取消占位对单条提交同样生效，不能只挡批次入口。 */
function assertMediaTaskBatchNotCanceled(cwd: string, batchId: string | undefined) {
  if (!batchId) return;
  const row = getDb(false).query("SELECT workspace, status FROM mediaTaskBatches WHERE id = ?").get(batchId) as { workspace: string; status: MediaTaskBatchStatus } | null;
  if (!row) return;
  if (row.workspace !== cwd) {
    throw Object.assign(new Error("批次标识冲突，请重新提交"), { status: 409, code: "MEDIA_TASK_BATCH_CONFLICT" });
  }
  if (row.status === "canceled") throw batchCanceledError(batchId);
}

type MediaTaskIdentityRow = {
  id: string;
  mediaType: StoredMediaType;
  requestHash: string | null;
  contentKey: string | null;
  opId: string | null;
  origin: string;
  sessionFile: string | null;
  productionId: string | null;
  rootProductionId: string | null;
  branchId: string | null;
  slot: string | null;
  runId: string | null;
  controlRevision: number | null;
  authorization: string | null;
};

const mediaTaskIdentitySelection = "id, mediaType, requestHash, contentKey, opId, origin, sessionFile, productionId, rootProductionId, branchId, slot, runId, controlRevision, authorization";

function normalizedTaskAuthorization(value: unknown) {
  if (typeof value === "string") {
    try { return stableStringify(JSON.parse(value)); }
    catch { return stableStringify(value); }
  }
  return stableStringify(value ?? null);
}

function sameMediaTaskIdentity(row: MediaTaskIdentityRow, mediaType: MediaType, options: MediaTaskSubmitOptions) {
  const identity = options.identity ?? {};
  return row.mediaType === mediaType
    && (row.opId ?? null) === (identity.opId ?? null)
    && normalizeOrigin(row.origin) === (options.origin ?? "node")
    && (row.sessionFile ?? null) === (options.sessionFile ?? null)
    && (row.productionId ?? null) === (identity.productionId ?? null)
    && (row.rootProductionId ?? null) === (identity.rootProductionId ?? null)
    && (row.branchId ?? null) === (identity.branchId ?? null)
    && (row.slot ?? null) === (identity.slot ?? null)
    && (row.runId ?? null) === (identity.runId ?? null)
    && (row.controlRevision ?? null) === (identity.controlRevision ?? null)
    && normalizedTaskAuthorization(row.authorization) === normalizedTaskAuthorization(identity.authorization ?? null);
}

function mediaTaskOperationConflict(opId: string | undefined, taskId: string): never {
  throw Object.assign(new Error("同一业务操作 ID 的归属、执行者、授权或请求参数已变化，已拒绝复用；两次有意操作必须使用不同 opId"), {
    status: 409, code: "MEDIA_TASK_OP_CONFLICT",
    data: { code: "MEDIA_TASK_OP_CONFLICT", ...(opId ? { opId } : {}), taskId },
  });
}

/** opId 判定必须先于内容缓存/在途复用；旧行任一持久身份字段不同都不得当成原操作。 */
function readMediaTaskOperation(cwd: string, mediaType: MediaType, resolved: MediaGenerationRequest, options: MediaTaskSubmitOptions): MediaTaskSubmission | null {
  const identity = options.identity ?? {};
  if (!identity.opId) return null;
  const existing = getDb(false).query(`SELECT ${mediaTaskIdentitySelection} FROM mediaTasks WHERE workspace = ? AND opId = ?`)
    .get(cwd, identity.opId) as MediaTaskIdentityRow | null;
  if (!existing) return null;
  const requestHash = identity.requestHash ?? createHash("sha256").update(stableStringify(stableMediaRequest(resolved))).digest("hex");
  const contentKey = mediaTaskContentKey(cwd, mediaType, resolved);
  const sameRequest = (existing.requestHash ?? existing.contentKey) === requestHash || existing.contentKey === contentKey;
  if (!sameRequest || !sameMediaTaskIdentity(existing, mediaType, options)) mediaTaskOperationConflict(identity.opId, existing.id);
  return { id: existing.id };
}

function hasMediaTaskResultOwnership(options: MediaTaskSubmitOptions) {
  const identity = options.identity ?? {};
  return Boolean(options.sessionFile || identity.opId || identity.productionId || identity.branchId || identity.slot || identity.runId || identity.controlRevision !== undefined);
}

function mediaTaskResultMatchesOwner(database: Database, taskId: string, mediaType: MediaType, options: MediaTaskSubmitOptions) {
  const row = database.query(`SELECT ${mediaTaskIdentitySelection} FROM mediaTasks WHERE id = ?`).get(taskId) as MediaTaskIdentityRow | null;
  return !!row && sameMediaTaskIdentity(row, mediaType, options);
}

function executeMediaTaskDecision(cwd: string, mediaType: MediaType, decision: MediaTaskSubmissionDecision, options: MediaTaskSubmitOptions): MediaTaskSubmission {
  const database = getDb();
  const identity = options.identity ?? {};
  if (decision.kind === "reuse") {
    if (hasMediaTaskResultOwnership(options) && !mediaTaskResultMatchesOwner(database, decision.id, mediaType, options)) {
      // ACT: 他人的在途订单不能换归属复用；成功缓存则在下面建立只含本地证据的新回执，不调用供应商。
      mediaTaskOperationConflict(identity.opId, decision.id);
    }
    return { id: decision.id };
  }
  if (decision.kind === "barrier") throw mediaTaskBarrierError(decision);
  if (decision.kind === "cache") {
    // ACT: 已知缓存是零成本复用，绝不新建任务行（原实现会插一条只含本地证据的 succeeded 行）。
    // 直接返回原缓存任务 id 与产物：任务中心不新增可见任务，调用方零供应商调用、零额度、零新行。
    // 归属差异由“原任务行 productionId”决定，结算/重试按原行取归属，不按当前 control 重派生。
    return { id: decision.id, cacheHit: true, result: decision.result };
  }
  assertMediaTaskBatchNotCanceled(cwd, options.batchId);
  const resolved = decision.request;
  const existingOperation = readMediaTaskOperation(cwd, mediaType, resolved, options);
  if (existingOperation) return existingOperation;
  const requestHash = identity.requestHash ?? createHash("sha256").update(stableStringify(stableMediaRequest(resolved))).digest("hex");
  const id = crypto.randomUUID();
  const now = Date.now();
  const modelType = options.modelType ?? resolved.modelId ?? null;
  const shotId = shotIdFromRequest(JSON.stringify(resolved));
  // ACT: 明确新意图可能与同内容在途任务并存；给 idempotencyKey 加本单稳定 opId，
  // 避免撞“pending/running 同内容唯一索引”，contentKey 仍保持稳定用于缓存/屏障查询。
  const contentKey = decision.idempotencyKey;
  const idempotencyKey = options.explicitNewOrder && identity.opId ? `${contentKey}#${identity.opId}` : contentKey;
  try {
    database.run(`INSERT INTO mediaTasks (id, workspace, mediaType, status, request, idempotencyKey, contentKey, modelType, origin, sessionFile, createdAt, updatedAt, shotId, quantity, batchId, quotedPrice, chargedPrice, currency,
      opId, productionId, rootProductionId, branchId, requestHash, contentVersion, retryOfTaskId, runId, controlRevision, authorization, slot, submitState)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered')`,
      [id, cwd, mediaType, JSON.stringify(resolved), idempotencyKey, contentKey, modelType, options.origin ?? "node", options.sessionFile ?? null, now, now, shotId, options.batchId ?? null,
        identity.opId ?? null, identity.productionId ?? null, identity.rootProductionId ?? null, identity.branchId ?? null, requestHash,
        options.contentVersion ?? null, options.retryOfTaskId ?? null,
        identity.runId ?? null, identity.controlRevision ?? null,
        identity.authorization ? JSON.stringify(identity.authorization) : null, identity.slot ?? null]);
  } catch (error) {
    // ACT: 并发插入撞唯一索引后按同一屏障重查；对方已转 unknown/未对账取消时同样拒绝，不抛原始约束错误。
    if (identity.opId) {
      const existing = readMediaTaskOperation(cwd, mediaType, resolved, options);
      if (existing) return existing;
    }
    const retried = decideResolvedMediaTaskSubmission(cwd, mediaType, resolved, { force: options.force, ...(options.contentVersion ? { contentVersion: options.contentVersion } : {}), ...(options.explicitNewOrder ? { explicitNewOrder: true } : {}), ...(options.identity ? { identity: options.identity } : {}) });
    if (retried.kind === "reuse" || retried.kind === "cache") return executeMediaTaskDecision(cwd, mediaType, retried, options);
    if (retried.kind === "barrier") throw mediaTaskBarrierError(retried);
    throw error;
  }
  const started: MediaTaskStartedEvent = { id, workspace: cwd, mediaType, status: "pending", ...(modelType ? { modelType } : {}), origin: options.origin ?? "node", sessionFile: options.sessionFile, recovered: false, ...(shotId ? { shotId } : {}) };
  for (const listener of startedListeners) {
    try { listener(started); }
    catch (error) { console.warn("媒体任务开始事件订阅者异常：", error); }
  }
  void runMediaTask(id, cwd, mediaType, resolved, options).catch(error => console.error("媒体任务执行失败：", error));
  return { id };
}

export function submitMediaTask(cwd: string, mediaType: MediaType, request: MediaGenerationRequest, options: MediaTaskSubmitOptions = {}): MediaTaskSubmission {
  const resolved = resolveMediaTaskRequest(mediaType, request);
  assertMediaTaskBatchNotCanceled(cwd, options.batchId);
  const existingOperation = readMediaTaskOperation(cwd, mediaType, resolved, options);
  if (existingOperation) return existingOperation;
  const decision = decideResolvedMediaTaskSubmission(cwd, mediaType, resolved, { force: options.force, ...(options.contentVersion ? { contentVersion: options.contentVersion } : {}), ...(options.explicitNewOrder ? { explicitNewOrder: true } : {}), ...(options.identity ? { identity: options.identity } : {}) });
  return executeMediaTaskDecision(cwd, mediaType, decision, options);
}

export type MediaTaskBatchSubmission = { batchId: string; submissions: (MediaTaskSubmission | undefined)[]; blockedIndexes: number[] };

export type MediaTaskBatchSubmitOptions = MediaTaskSubmitOptions & {
  /** 逐条覆盖 force；缺省用 force。批量预检与提交必须用同一份逐行决定，回放时逐行比较。 */
  perRowForce?: readonly (boolean | undefined)[];
  /** 逐行稳定 opId（Agent 工具逐条登记时使用）；批量节点入口共用 options.identity.opId。 */
  perRowOpIds?: readonly (string | undefined)[];
  /** 逐行稳定业务身份；缺省用 options.identity。 */
  perRowIdentity?: readonly (MediaTaskIdentity | undefined)[];
  /**
   * ACT: 只参与批次指纹的逐行归属。productionId 等提交后才创建的派生身份不能进指纹，
   * 否则首次建单会改变同一批次的回放身份；任务行仍使用 perRowIdentity 的精确身份。
   */
  perRowFingerprintIdentity?: readonly (MediaTaskIdentity | undefined)[];
  /** ACT: 逐行服务端内容版本；缺省用 options.contentVersion。 */
  perRowContentVersion?: readonly (string | undefined)[];
  /**
   * ACT: 调用方在批次身份登记后逐行给出的已知缓存命中（原 task id + 产物）。
   * 缓存行不建新单，但仍是该批次的一行并落确定结果。
   */
  perRowCached?: readonly ({ id: string; result: GeneratedMedia[] } | undefined)[];
  /**
   * ACT: 预算未放行/明确不提交的行；作为该批次一行的 blocked 结果写入账本，不建单，也不从指纹消失。
   * 与 perRowCached 一样，行集合始终是完整原始行。
   */
  perRowBlocked?: readonly ({ code?: string; reason: string } | undefined)[];
};

/** ACT: 批次身份与逐行任务身份的唯一定义；准备与提交共用，保证两次调用得到同一指纹。 */
function mediaTaskBatchIdentity(cwd: string, mediaType: MediaType, requests: MediaGenerationRequest[], options: MediaTaskBatchSubmitOptions) {
  const batchId = options.batchId ?? crypto.randomUUID();
  const resolvedRequests = requests.map(request => resolveMediaTaskRequest(mediaType, request));
  // ACT: 批次级 opId 是业务意图，逐行任务身份在意图下按下标稳定派生；重投同批次得到同一组逐行 opId。
  const perRowOpIds = resolvedRequests.map((_, index) => options.perRowOpIds?.[index] ?? (options.identity?.opId ? `${options.identity.opId}#${index}` : undefined));
  const perRowIdentities = resolvedRequests.map((_, index): MediaTaskIdentity => ({
    ...(options.identity ?? {}),
    ...(options.perRowIdentity?.[index] ?? {}),
    ...(perRowOpIds[index] ? { opId: perRowOpIds[index] } : {}),
  }));
  const input: MediaTaskBatchIdentityInput = {
    batchId,
    workspace: cwd,
    mediaType,
    origin: options.origin ?? "node",
    sessionFile: options.sessionFile,
    force: options.force === true,
    requests: resolvedRequests,
    perRowForce: options.perRowForce,
    perRowOpIds,
    identity: options.identity,
    perRowIdentity: options.perRowIdentity,
    ...(options.perRowFingerprintIdentity ? { perRowFingerprintIdentity: options.perRowFingerprintIdentity } : {}),
    perRowContentVersion: options.perRowContentVersion,
  };
  return { batchId, resolvedRequests, perRowOpIds, perRowIdentities, input };
}

function mediaTaskBatchTerminalError(batch: MediaTaskBatchRecord): Error {
  return Object.assign(new Error(batch.error || "该批生成此前已失败/被拦截；同一批次不会重新建单，请核对批次账本或使用新批次"), {
    status: 409, code: batch.status === "blocked" ? "MEDIA_TASK_BATCH_BLOCKED" : "MEDIA_TASK_BATCH_FAILED",
    data: { code: "MEDIA_TASK_BATCH_REPLAY", batchId: batch.id, status: batch.status, error: batch.error ?? null, results: batch.results },
  });
}

export type MediaTaskBatchReplayRows = {
  /** 与请求下标对齐；blocked 行留空。 */
  submissions: MediaTaskSubmission[];
  /** 账本里 outcome=blocked 的原始行下标（预算未放行等），调用方按原 index 回传 blocked。 */
  blockedIndexes: number[];
};

/** 由批次账本的原行结果还原与请求下标对齐的提交回执；blocked 行按原 index 标记，缺任务行不允许当成成功。 */
function mediaTaskBatchReplayRows(batch: MediaTaskBatchRecord, length: number): MediaTaskBatchReplayRows {
  const byIndex = new Map(batch.results.map(row => [row.index, row]));
  const submissions: MediaTaskSubmission[] = [];
  const blockedIndexes: number[] = [];
  for (let index = 0; index < length; index += 1) {
    const row = byIndex.get(index);
    if (row?.outcome === "blocked") {
      blockedIndexes.push(index);
      continue;
    }
    if (!row?.taskId) {
      throw Object.assign(new Error(`批次 ${batch.id} 第 ${index + 1} 行没有已登记的任务；不能把该批次当成提交成功返回，请到任务中心核对批次账本`), {
        status: 409, code: "MEDIA_TASK_BATCH_ROW_MISSING", data: { code: "MEDIA_TASK_BATCH_ROW_MISSING", batchId: batch.id, index },
      });
    }
    submissions[index] = row.outcome === "cacheHit"
      ? { id: row.taskId, cacheHit: true, result: getMediaTask(row.taskId)?.result ?? [] }
      : { id: row.taskId };
  }
  return { submissions, blockedIndexes };
}

/**
 * ACT: 只登记/比较批次身份并返回账本，不创建任何任务行。
 * 调用方必须先用它核对完整原始行（含将命中缓存的行），再逐行决定复用/缓存/新建；
 * 已提交的批次在这里就能原样返回，缓存命中不会让参与指纹的行集合发生变化。
 */
export function prepareMediaTaskBatch(cwd: string, mediaType: MediaType, requests: MediaGenerationRequest[], options: MediaTaskBatchSubmitOptions = {}): { batchId: string; batch: MediaTaskBatchRecord } {
  const identity = mediaTaskBatchIdentity(cwd, mediaType, requests, options);
  const begin = beginMediaTaskBatch(identity.input);
  if (begin.canceled) throw batchCanceledError(identity.batchId);
  const batch = begin.existing ?? getMediaTaskBatch(cwd, identity.batchId);
  if (!batch) throw Object.assign(new Error("批次账本写入后无法读回，已中止本次提交"), { status: 500, code: "MEDIA_TASK_BATCH_LEDGER_MISSING", data: { batchId: identity.batchId } });
  if (batch.status === "blocked" || batch.status === "failed") throw mediaTaskBatchTerminalError(batch);
  return { batchId: identity.batchId, batch };
}

/**
 * ACT: 只读检查已有批次能否直接重放，供预算估算/确认之前短路。
 * - 返回 undefined = 没有可重放账本（新批次）或半批次（planning/submitting，需要真实新提交）；
 * - 已提交 = 按原行返回原 task id（缓存行带 cacheHit），零新任务/零供应商/零额度；
 * - 已 blocked/failed = 保留原错误语义；同 ID 换参数/归属/顺序/force = 409。
 * 指纹与 submit/prepare 共用同一函数，不存在第二套批次决定逻辑。
 */
export function readCompletedMediaTaskBatch(cwd: string, mediaType: MediaType, requests: MediaGenerationRequest[], options: MediaTaskBatchSubmitOptions = {}): ({ batchId: string } & MediaTaskBatchReplayRows) | undefined {
  const identity = mediaTaskBatchIdentity(cwd, mediaType, requests, options);
  const batch = getMediaTaskBatch(cwd, identity.batchId);
  if (!batch) return undefined;
  const { fingerprint } = mediaTaskBatchFingerprint(identity.input);
  if (batch.status === "canceled") throw batchCanceledError(batch.id);
  if (batch.fingerprint !== fingerprint) {
    throw Object.assign(new Error("同一批次标识的请求参数、归属、顺序或 force 已变化，已拒绝；请使用新批次重新提交"), {
      status: 409, code: "MEDIA_TASK_BATCH_CONFLICT", data: { code: "MEDIA_TASK_BATCH_CONFLICT", batchId: identity.batchId },
    });
  }
  if (batch.status === "blocked" || batch.status === "failed") throw mediaTaskBatchTerminalError(batch);
  if (batch.status !== "submitted") return undefined;
  return { batchId: batch.id, ...mediaTaskBatchReplayRows(batch, identity.resolvedRequests.length) };
}

/**
 * ACT: 批量提交统一入口。批次身份（工作区/归属/媒体类型/顺序/逐行参数/逐行 force）先落账本并比较：
 * 相同批次返回原行；同 ID 换参数或归属冲突；planning/submitting 的半批次按原行身份续做，已建单行不重建。
 * perRowCached 的行只登记 cacheHit 结果并返回原 task id，不建新单。
 */
export function submitMediaTaskBatch(cwd: string, mediaType: MediaType, requests: MediaGenerationRequest[], options: MediaTaskBatchSubmitOptions = {}): MediaTaskBatchSubmission {
  const identity = mediaTaskBatchIdentity(cwd, mediaType, requests, options);
  const { batchId, resolvedRequests, perRowIdentities } = identity;
  const begin = beginMediaTaskBatch(identity.input);
  if (begin.canceled) throw batchCanceledError(batchId);
  const existingBatch = begin.existing;
  const priorRows = new Map<number, MediaTaskBatchRowResult>();
  if (existingBatch) {
    for (const row of existingBatch.results) priorRows.set(row.index, row);
    if (existingBatch.status === "submitted") {
      return { batchId, ...mediaTaskBatchReplayRows(existingBatch, resolvedRequests.length) };
    }
    if (existingBatch.status === "blocked" || existingBatch.status === "failed") throw mediaTaskBatchTerminalError(existingBatch);
  }
  const blockedRowIndexes = new Set<number>();
  const blockedReasons = new Map<number, { code?: string; reason: string; taskId?: string }>();
  resolvedRequests.forEach((_, index) => {
    const blocked = options.perRowBlocked?.[index];
    if (blocked) {
      blockedRowIndexes.add(index);
      blockedReasons.set(index, blocked);
    }
  });
  const decisions = resolvedRequests.map((request, index): MediaTaskSubmissionDecision => {
    // ACT: 调用方在批次身份登记后给出的缓存命中是逐行确定结果；不因缓存而从批次身份里消失。
    const cached = options.perRowCached?.[index];
    if (cached) return { kind: "cache", id: cached.id, request, result: cached.result };
    const existingOperation = readMediaTaskOperation(cwd, mediaType, request, { ...options, batchId, identity: perRowIdentities[index] });
    if (existingOperation) return { kind: "reuse", id: existingOperation.id };
    const rowContentVersion = options.perRowContentVersion?.[index] ?? options.contentVersion;
    return decideResolvedMediaTaskSubmission(cwd, mediaType, request, { force: options.perRowForce?.[index] ?? options.force, ...(rowContentVersion ? { contentVersion: rowContentVersion } : {}), identity: perRowIdentities[index] });
  });
  for (const [index, decision] of decisions.entries()) {
    if (priorRows.get(index)?.taskId || blockedRowIndexes.has(index) || decision.kind !== "barrier") continue;
    const error = mediaTaskBarrierError(decision);
    blockedRowIndexes.add(index);
    blockedReasons.set(index, { code: decision.code, reason: error.message, taskId: decision.taskId });
  }
  const results: MediaTaskBatchRowResult[] = decisions.map((_, index) => {
    const prior = priorRows.get(index);
    if (prior) return prior;
    const blocked = blockedReasons.get(index);
    return blocked
      ? { index, outcome: "blocked" as const, ...(blocked.taskId ? { taskId: blocked.taskId } : {}), ...(blocked.code ? { code: blocked.code } : {}), reason: blocked.reason }
      : { index, outcome: "reused" as const };
  });
  const submissions: MediaTaskSubmission[] = [];
  for (const [index, decision] of decisions.entries()) {
    const prior = priorRows.get(index);
    if (prior?.taskId) {
      submissions[index] = prior.outcome === "cacheHit"
        ? { id: prior.taskId, cacheHit: true, result: getMediaTask(prior.taskId)?.result ?? [] }
        : { id: prior.taskId };
      continue;
    }
    // ACT: 预算未放行或命中局部订单屏障的行按原 index 落 blocked 结果；其他行继续各自处理。
    if (blockedRowIndexes.has(index)) continue;
    try {
      // ACT: 服务端生成的 batchId 也要写回任务行，停止时才能按批次撤回排队任务；
      // 半批次续做复用原行下标与逐行身份，已建单行在上面直接返回，绝不二次建单。
      const identity = perRowIdentities[index]!;
      const rowContentVersion = options.perRowContentVersion?.[index] ?? options.contentVersion;
      const submission = executeMediaTaskDecision(cwd, mediaType, decision, { ...options, batchId, identity, ...(rowContentVersion ? { contentVersion: rowContentVersion } : {}) });
      submissions[index] = submission;
      results[index] = { index, outcome: decision.kind === "create" ? "created" : decision.kind === "cache" ? "cacheHit" : "reused", taskId: submission.id };
    } catch (error) {
      results[index] = { index, outcome: "failed", reason: errorMessageOf(error) };
      recordMediaTaskBatchRows(batchId, results);
      finishMediaTaskBatch(batchId, "failed", results[index]?.reason);
      // ACT: 半批失败必须让上层看到已经建出的行（taskId），按 SQLite 已建行与行身份逐笔结算；
      // 整批按“明确未执行”释放会把已在途/已计费订单的占额一起抹掉。
      if (error && (typeof error === "object" || typeof error === "function")) {
        Object.assign(error as Record<string, unknown>, {
          mediaTaskBatchId: batchId,
          mediaTaskBatchResults: results,
        });
      }
      throw error;
    }
    // ACT: 每建一行就落一次结果；进程在建单中途退出时，已建任务 id 与未执行行都能按批次对账。
    recordMediaTaskBatchRows(batchId, results);
  }
  // ACT: 循环里 continue 的 prior/blocked 行不会各自落一次结果，这里统一落最终行结果（含 blocked 行）。
  recordMediaTaskBatchRows(batchId, results);
  // ACT: 返回成功前逐行断言已有真实 task id（预算未放行的 blocked 行除外）；缺行的批次不能以 200 返回。
  const missingTaskRow = resolvedRequests.map((_, index) => index).filter(index => !blockedRowIndexes.has(index) && !submissions[index]?.id);
  if (missingTaskRow.some(index => index >= 0) && missingTaskRow.length > 0) {
    const missing = missingTaskRow;
    recordMediaTaskBatchRows(batchId, results);
    finishMediaTaskBatch(batchId, "failed", `批次缺少任务行：${missing.map(index => index + 1).join("、")}`);
    throw Object.assign(new Error(`批次提交后第 ${missing.map(index => index + 1).join("、")} 行没有任务 id；已中止，不能返回成功`), {
      status: 500, code: "MEDIA_TASK_BATCH_ROW_MISSING", data: { code: "MEDIA_TASK_BATCH_ROW_MISSING", batchId, missing },
    });
  }
  finishMediaTaskBatch(batchId, "submitted");
  return { batchId, submissions, blockedIndexes: [...blockedRowIndexes].sort((left, right) => left - right) };
}

// ACT: 与 generation.ts 的 mediaExtensions 对齐，缺列格式的产物恢复时不被认领会重放付费生成；webm 视频/音频同扩展名，mime 按任务类型区分。
const mimeTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif", bmp: "image/bmp", tiff: "image/tiff",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", ogv: "video/ogg",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", flac: "audio/flac", aac: "audio/aac", opus: "audio/opus", pcm: "audio/pcm",
};

const productExtensions: Record<StoredMediaType, string[]> = {
  image: ["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "tiff"],
  video: ["mp4", "mov", "webm", "ogv"],
  audio: ["mp3", "wav", "m4a", "ogg", "webm", "flac", "aac", "opus", "pcm"],
};

/**
 * ACT: 重启/进程内补扫按持久证据分流，而不是一律 unknown：
 * - submitState=registered（已登记未发、无 submittedAt）→ 取消，证明未计费，且不再形成重复提交屏障；
 * - 可能已发/已有句柄 → 不明或续查，绝不自动新投。
 * 不自动扫描目录猜产物，有句柄任务由 initializeMediaTasks 续轮询。
 */
function sweepInFlightMediaTasks(database: Database, before: number) {
  const now = Date.now();
  database.run("UPDATE mediaTasks SET recovered = 1, updatedAt = ? WHERE status IN ('pending', 'running') AND createdAt < ?", [now, before]);
  const rows = database.query(`SELECT id, providerJobId, submittedAt, submitState FROM mediaTasks
    WHERE status IN ('pending', 'running') AND providerJobId IS NULL AND createdAt < ?`).all(before) as {
    id: string; providerJobId: string | null; submittedAt: number | null; submitState: MediaTaskSubmitState | null;
  }[];
  const unsent: string[] = [];
  const ambiguous: string[] = [];
  for (const row of rows) {
    const registered = row.submitState === "registered" || (row.submitState === null && row.submittedAt === null);
    if (registered) unsent.push(row.id);
    else ambiguous.push(row.id);
  }
  if (unsent.length) {
    // ACT: 尚未发出的任务不能标成 providerTerminal（那表示供应商已给终态证据）；保持 registered，
  // 取消占位仍阻止后来的提交，但账本不得伪造“已到供应商”。
    database.run(`UPDATE mediaTasks SET status = 'canceled', error = ?, failureType = 'cancelledByUser', completedAt = ?, updatedAt = ?
      WHERE id IN (${unsent.map(() => "?").join(", ")}) AND status IN ('pending', 'running')`,
      ["进程重启前任务尚未发出给供应商，已安全取消；可按原请求重新提交", now, now, ...unsent]);
  }
  if (ambiguous.length) {
    // ACT: 状态不明同样是终态，写 completedAt 才能被启动补扫按同一游标补回执。
    database.run(`UPDATE mediaTasks SET status = 'unknown', unknownReason = 'restart_without_handle', completedAt = COALESCE(completedAt, ?), updatedAt = ?
      WHERE id IN (${ambiguous.map(() => "?").join(", ")}) AND status IN ('pending', 'running')`,
      [now, now, ...ambiguous]);
  }
  // ACT: 两类都是一次终态，必须落完成回执；离线窗口重新上线后按会话认领，未发出的不会挡住重投。
  for (const id of [...unsent, ...ambiguous]) emitTaskSettled(database, id);
  return { unsent: unsent.length, ambiguous: ambiguous.length };
}

async function recoverMediaTasks(database: Database, recoveryStart: number) {
  sweepInFlightMediaTasks(database, recoveryStart);
}

/**
 * ACT: 终态任务缺少回执（进程在状态写入与事件之间退出）时按游标分页补齐。
 * 不再用 24 小时/500 条截止：超过旧窗口的终态仍要能按制作记录里的 taskId 补回。
 */
function backfillMediaTaskCompletions(database: Database) {
  let cursorCompletedAt = Number.NEGATIVE_INFINITY;
  let cursorId = "";
  for (let page = 0; page < 1000; page++) {
    const rows = database.query(`SELECT t.id AS id, t.completedAt AS completedAt FROM mediaTasks t
      WHERE t.status IN ('succeeded', 'failed', 'canceled', 'unknown') AND t.completedAt IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM mediaTaskCompletions c WHERE c.taskId = t.id)
        AND (t.completedAt > ? OR (t.completedAt = ? AND t.id > ?))
      ORDER BY t.completedAt, t.id LIMIT 500`).all(cursorCompletedAt, cursorCompletedAt, cursorId) as { id: string; completedAt: number }[];
    if (!rows.length) break;
    for (const row of rows) emitTaskSettled(database, row.id);
    const last = rows[rows.length - 1]!;
    cursorCompletedAt = last.completedAt;
    cursorId = last.id;
  }
  // ACT: 历史/异常写入可能已是终态却没有 completedAt，上面的扫描永远够不到；
  // 只补“没有回执”的终态，并按 updatedAt 游标推进，不回退重扫，避免死循环。
  let cursorUpdatedAt = Number.NEGATIVE_INFINITY;
  let cursorUnknownId = "";
  for (let page = 0; page < 1000; page++) {
    const rows = database.query(`SELECT t.id AS id, t.updatedAt AS updatedAt FROM mediaTasks t
      WHERE t.status IN ('succeeded', 'failed', 'canceled', 'unknown') AND t.completedAt IS NULL
        AND NOT EXISTS (SELECT 1 FROM mediaTaskCompletions c WHERE c.taskId = t.id)
        AND (t.updatedAt > ? OR (t.updatedAt = ? AND t.id > ?))
      ORDER BY t.updatedAt, t.id LIMIT 500`).all(cursorUpdatedAt, cursorUpdatedAt, cursorUnknownId) as { id: string; updatedAt: number }[];
    if (!rows.length) break;
    for (const row of rows) emitTaskSettled(database, row.id);
    const last = rows[rows.length - 1]!;
    cursorUpdatedAt = last.updatedAt;
    cursorUnknownId = last.id;
  }
}

function startJobPoller() {
  if (jobPoller) return;
  jobPoller = setInterval(() => { void pollProviderJobs(); }, jobPollInterval);
  // ACT: 轮询定时器不阻止进程退出（测试与桌面端关闭时无需手动清理）。
  (jobPoller as { unref?: () => void }).unref?.();
}

function markJobFailed(id: string, message: string, failureType?: TaskFailureType) {
  const now = Date.now();
  const type = failureType ?? classifyFailure(new Error(message));
  const failureMessage = failureMessageOf(message, type);
  getDb(false).run(`UPDATE mediaTasks SET
    status = CASE WHEN status = 'canceled' THEN status ELSE 'failed' END,
    submitState = CASE WHEN status = 'canceled' THEN submitState ELSE 'providerTerminal' END,
    error = CASE WHEN status = 'canceled' THEN error ELSE ? END,
    failureType = CASE WHEN status = 'canceled' THEN failureType ELSE ? END,
    completedAt = CASE WHEN status = 'canceled' THEN completedAt ELSE ? END,
    updatedAt = ? WHERE id = ? AND status IN ('pending', 'running')`, [failureMessage, type, now, now, id]);
  emitTaskSettled(getDb(false), id, "failed");
}

/** ACT: 每次调度只按实际观察到的短间隔累计；休眠/重启造成的长空档不计入业务寿命。 */
function observedStep(row: Pick<JobRow, "lastPollAt">, now: number) {
  if (!row.lastPollAt) return 0;
  return Math.max(0, Math.min(now - row.lastPollAt, jobObservedStepCap));
}

function jobPollCadence(observedElapsedMs: number, pollCount: number) {
  if (observedElapsedMs >= jobMaxLifetime) {
    // ACT: 超过业务寿命但供应商仍健康 → 降频挂起，继续用原句柄核对；绝不把墙钟空档当失败。
    return jobMaxPollInterval;
  }
  const step = Math.floor(pollCount / 12);
  return Math.min(jobMaxPollInterval, jobPollInterval * 2 ** Math.min(step, 6));
}

function scheduleJobPoll(id: string, nextAt: number, patch: { observedElapsedMs?: number; pollFailures?: number; pollCount?: number; submitState?: MediaTaskSubmitState } = {}) {
  const assignments = ["pollNextAt = ?", "lastPollAt = ?", "updatedAt = ?"];
  const params: (string | number | null)[] = [nextAt, Date.now(), Date.now()];
  if (patch.observedElapsedMs !== undefined) { assignments.push("observedElapsedMs = ?"); params.push(patch.observedElapsedMs); }
  if (patch.pollFailures !== undefined) { assignments.push("pollFailures = ?"); params.push(patch.pollFailures); }
  if (patch.pollCount !== undefined) { assignments.push("pollCount = ?"); params.push(patch.pollCount); }
  if (patch.submitState !== undefined) { assignments.push("submitState = ?"); params.push(patch.submitState); }
  params.push(id);
  return getDb(false).run(`UPDATE mediaTasks SET ${assignments.join(", ")} WHERE id = ? AND status IN ('pending', 'running')`, params).changes > 0;
}

// ACT: 固定次序——先确认可用句柄 → 查询一次 → 结算终态或更新退避。没有句柄的任务不会在这里被提交。
function queryAuthFailureHint(message: string) {
  return /(?:\bHTTP\s*)?(?:401|403)\b|unauthorized|forbidden|api\s*[-_]?\s*key|访问令牌|密钥|凭证|鉴权|认证失败|未授权|未配置/i.test(message)
    ? `供应商查询认证失效或配置缺失：${message}。原任务与句柄已保留，不会重新提交；请检查模型供应商配置后等待原任务继续查询。`
    : message;
}

async function pollJobRow(row: JobRow) {
  if (activeJobs.has(row.id) || controllers.has(row.id)) return;
  activeJobs.add(row.id);
  const controller = new AbortController();
  controllers.set(row.id, controller);
  try {
    // 以库内最新状态为准，避免扫描快照覆盖刚写入的句柄/终态。
    const fresh = getDb(false).query(`SELECT id, workspace, mediaType, request, providerJobId, createdAt, submitState, pollCount, pollFailures, pollNextAt, lastPollAt, observedElapsedMs
      FROM mediaTasks WHERE id = ? AND status IN ('pending', 'running') AND providerJobId IS NOT NULL`).get(row.id) as JobRow | null;
    if (!fresh) return;
    if (fresh.pollNextAt && Date.now() < fresh.pollNextAt) return;
    const request = JSON.parse(fresh.request) as MediaGenerationRequest;
    if (!request.providerId || !request.modelId) {
      // ACT: 供应商快照落库之前创建的旧任务没有 providerId/modelId，无法安全重建查询上下文；直接失败而不是猜测供应商。
      markJobFailed(fresh.id, "任务缺少供应商或模型快照，无法恢复轮询，请重新提交", "invalidParams");
      return;
    }
    // ACT: 历史音频任务没有可用供应商适配，直接失败，不再猜测协议继续轮询。
    if (fresh.mediaType === "audio") {
      markJobFailed(fresh.id, "音频生成能力已移除，历史音频任务无法继续轮询，请核对供应商记录后认领产物", "invalidParams");
      return;
    }
    const result = await pollMediaJob(fresh.workspace, fresh.mediaType as MediaType, {
      providerId: request.providerId, modelId: request.modelId, providerJobId: fresh.providerJobId,
    }, request, request.outputDirectory, controller.signal);
    const now = Date.now();
    const observedElapsed = fresh.observedElapsedMs + observedStep(fresh, now);
    if (result.status === "succeeded") {
      // ACT: 只有仍在途的任务才能被轮询终态改写；人工 absent/collect 已结清后到达的迟到结果只保留证据，不静默复活。
      const settled = getDb(false).run("UPDATE mediaTasks SET status = 'succeeded', submitState = 'providerTerminal', result = ?, error = NULL, failureType = 'unknown', completedAt = ?, observedElapsedMs = ?, updatedAt = ? WHERE id = ? AND status IN ('pending', 'running')",
        [JSON.stringify(result.result), now, observedElapsed, now, fresh.id]);
      if (settled.changes) emitTaskSettled(getDb(false), fresh.id);
          return;
    }
    if (result.status === "failed") {
      markJobFailed(fresh.id, result.error);
      return;
    }
    if (result.status === "attempt_failed") {
      const message = result.error?.trim() || "供应商任务查询暂时失败，保留原句柄继续核对";
      const errorUpdate = getDb(false).run("UPDATE mediaTasks SET error = ? WHERE id = ? AND status IN ('pending', 'running')", [queryAuthFailureHint(message), fresh.id]);
      if (!errorUpdate.changes) return;
      // ACT: 429/限流是“未受理”信号，按 Retry-After 单独退避，不计入真实连续查询失败。
      if (isRateLimitError(message)) {
        scheduleJobPoll(fresh.id, now + (retryAfterMsOf(result) ?? retryAfterMsOf(message) ?? jobRateLimitBackoff), { observedElapsedMs: observedElapsed, pollCount: fresh.pollCount + 1 });
        return;
      }
      const failures = fresh.pollFailures + 1;
      const backoff = Math.min(jobMaxPollInterval, jobPollInterval * 2 ** Math.min(failures, 6));
      scheduleJobPoll(fresh.id, now + backoff, { observedElapsedMs: observedElapsed, pollFailures: failures, pollCount: fresh.pollCount + 1 });
      return;
    }
    // ACT: pending/started 是健康响应；清零失败计数，按已观察耗时降频，绝不因墙钟空档判死。
    const pollCount = fresh.pollCount + 1;
    getDb(false).run("UPDATE mediaTasks SET error = NULL WHERE id = ? AND status IN ('pending', 'running')", [fresh.id]);
    scheduleJobPoll(fresh.id, now + jobPollCadence(observedElapsed, pollCount), { observedElapsedMs: observedElapsed, pollFailures: 0, pollCount });
  } catch (error) {
    const message = errorMessageOf(error);
    const now = Date.now();
    const fresh = getDb(false).query("SELECT pollCount, pollFailures, lastPollAt, observedElapsedMs FROM mediaTasks WHERE id = ? AND status IN ('pending', 'running')").get(row.id) as
      { pollCount: number; pollFailures: number; lastPollAt: number | null; observedElapsedMs: number } | null;
    if (!fresh) return;
    if (classifyFailure(error) === "quality") {
      markJobFailed(row.id, message, "quality");
      return;
    }
    const observedElapsed = fresh.observedElapsedMs + observedStep(fresh, now);
    const errorUpdate = getDb(false).run("UPDATE mediaTasks SET error = ? WHERE id = ? AND status IN ('pending', 'running')", [queryAuthFailureHint(message), row.id]);
    if (!errorUpdate.changes) return;
    // ACT: 查询 429 优先使用 Retry-After，不计入连续失败；其他异常进入单调失败窗口。
    if (isRateLimitError(error)) {
      scheduleJobPoll(row.id, now + (retryAfterMsOf(error) ?? jobRateLimitBackoff), { observedElapsedMs: observedElapsed, pollCount: fresh.pollCount + 1 });
      return;
    }
    const failures = fresh.pollFailures + 1;
    const backoff = Math.min(jobMaxPollInterval, jobPollInterval * 2 ** Math.min(failures, 6));
    scheduleJobPoll(row.id, now + backoff, { observedElapsedMs: observedElapsed, pollFailures: failures, pollCount: fresh.pollCount + 1 });
  } finally {
    controllers.delete(row.id);
    activeJobs.delete(row.id);
  }
}

async function pollProviderJobs() {
  if (jobScanRunning) return;
  jobScanRunning = true;
  try {
    // ACT: 扫描只看“到点的句柄任务”；nextPollAt 由健康降频、失败退避和 Retry-After 分别推进。
    const rows = getDb(false)
      .query(`SELECT id, workspace, mediaType, request, providerJobId, createdAt, submitState, pollCount, pollFailures, pollNextAt, lastPollAt, observedElapsedMs
        FROM mediaTasks WHERE providerJobId IS NOT NULL AND status IN ('pending', 'running')
          AND (pollNextAt IS NULL OR pollNextAt <= ?) ORDER BY COALESCE(pollNextAt, updatedAt), updatedAt`).all(Date.now()) as JobRow[];
    for (let index = 0; index < rows.length; index += jobPollConcurrency) {
      await Promise.all(rows.slice(index, index + jobPollConcurrency).map(row => pollJobRow(row)));
    }
  } catch (error) {
    console.error("供应商任务轮询失败：", error);
  } finally {
    jobScanRunning = false;
  }
}

/** 启动时恢复 providerJobId 任务的轮询；无句柄任务仍由首个媒体请求触发原有 lazy 恢复。 */
export function initializeMediaTasks() {
  const database = getDb(false);
  const now = Date.now();
  // ACT: 与 initializeExportTasks 同一启动钩子：按持久证据分流在途任务，再补扫全部终态回执。
  const swept = sweepInFlightMediaTasks(database, now);
  if (swept.unsent || swept.ambiguous) {
    console.log(`[媒体任务] 重启扫描：未发出 ${swept.unsent} 个已安全取消，可能已发 ${swept.ambiguous} 个转入状态不明`);
  }
  backfillMediaTaskCompletions(database);
  // ACT: 重启回不沿用旧墙钟空档；句柄任务立刻按原句柄重新核对一次。
  database.run("UPDATE mediaTasks SET pollNextAt = NULL, pollFailures = 0, lastPollAt = ? WHERE providerJobId IS NOT NULL AND status IN ('pending', 'running')", [now]);
  const row = database.query("SELECT COUNT(*) AS count FROM mediaTasks WHERE providerJobId IS NOT NULL AND status IN ('pending', 'running')").get() as { count: number };
  startJobPoller();
  if (row.count) console.log(`[媒体任务] 已恢复 ${row.count} 个供应商任务轮询`);
  void pollProviderJobs();
}

function normalizeMediaTaskRow(row: Record<string, unknown>): MediaTask {
  return {
    id: row.id as string,
    shotId: typeof row.shotId === "string" ? row.shotId : shotIdFromRequest(row.request),
    quantity: typeof row.quantity === "number" ? row.quantity : 1,
    quotedPrice: null,
    chargedPrice: null,
    currency: null,
    mediaType: row.mediaType as MediaType,
    status: row.status as MediaTaskStatus,
    result: typeof row.result === "string" ? JSON.parse(row.result) : undefined,
    error: typeof row.error === "string" ? row.error : undefined,
    providerJobId: typeof row.providerJobId === "string" ? row.providerJobId : undefined,
    submittedAt: typeof row.submittedAt === "number" ? row.submittedAt : undefined,
    batchId: typeof row.batchId === "string" ? row.batchId : undefined,
    modelType: typeof row.modelType === "string" ? row.modelType : undefined,
    origin: normalizeOrigin(row.origin),
    sessionFile: typeof row.sessionFile === "string" ? row.sessionFile : undefined,
    recovered: row.recovered === 1,
    failureType: isTaskFailureType(row.failureType) ? row.failureType : "unknown",
    ...(typeof row.opId === "string" ? { opId: row.opId } : {}),
    ...(typeof row.productionId === "string" ? { productionId: row.productionId } : {}),
    ...(typeof row.rootProductionId === "string" ? { rootProductionId: row.rootProductionId } : {}),
    ...(typeof row.branchId === "string" ? { branchId: row.branchId } : {}),
    ...(typeof row.contentVersion === "string" ? { contentVersion: row.contentVersion } : {}),
    ...(typeof row.retryOfTaskId === "string" ? { retryOfTaskId: row.retryOfTaskId } : {}),
    ...(typeof row.slot === "string" ? { slot: row.slot } : {}),
    ...(typeof row.requestHash === "string" ? { requestHash: row.requestHash } : {}),
    ...(typeof row.runId === "string" ? { runId: row.runId } : {}),
    ...(typeof row.controlRevision === "number" ? { controlRevision: row.controlRevision } : {}),
    ...(typeof row.authorization === "string" ? { authorization: (() => { try { return JSON.parse(row.authorization) as Record<string, unknown>; } catch { return undefined; } })() } : {}),
    submitState: typeof row.submitState === "string" ? row.submitState as MediaTaskSubmitState : "registered",
    observedElapsedMs: typeof row.observedElapsedMs === "number" ? row.observedElapsedMs : 0,
    pollCount: typeof row.pollCount === "number" ? row.pollCount : 0,
    pollFailures: typeof row.pollFailures === "number" ? row.pollFailures : 0,
    ...(typeof row.requestEvidence === "string" ? { requestEvidence: (() => { try { return JSON.parse(row.requestEvidence) as unknown; } catch { return undefined; } })() } : {}),
    createdAt: row.createdAt as number,
    updatedAt: row.updatedAt as number,
    completedAt: typeof row.completedAt === "number" ? row.completedAt : undefined,
  };
}

export function bindMediaTaskOwner(id: string, sessionFile: string) {
  const database = getDb();
  const result = database.run("UPDATE mediaTasks SET sessionFile = ? WHERE id = ? AND (sessionFile IS NULL OR sessionFile = ?)", [sessionFile, id, sessionFile]);
  // ACT: 任务可能已终态落回执；绑定会话同时补回执归属，离线后按 sessionFile 才能认领到。
  // 只补“尚未消费当前结算版本”的回执，已消费版本不能因为绑定会话被重新认领。
  database.run("UPDATE mediaTaskCompletions SET sessionFile = ? WHERE taskId = ? AND sessionFile IS NULL AND (claimedVersion IS NULL OR claimedVersion < settlementVersion)", [sessionFile, id]);
  return result.changes > 0;
}

/** 当前任务回执的权威结算版本；节点回传通知必须与消费者使用同一版本去重。 */
export function getMediaTaskSettlementVersion(taskId: string): number {
  const row = getDb(false).query("SELECT settlementVersion FROM mediaTaskCompletions WHERE taskId = ?").get(taskId) as { settlementVersion?: unknown } | null;
  const version = Number(row?.settlementVersion);
  return Number.isFinite(version) && version > 0 ? version : 1;
}

/** ACT: 任务已有回执时返回其结算版本；没有回执返回 undefined，由调用方决定兜底版本。 */
export function getMediaTaskCompletionVersion(taskId: string): number | undefined {
  const row = getDb(false).query("SELECT settlementVersion FROM mediaTaskCompletions WHERE taskId = ?").get(taskId) as { settlementVersion?: unknown } | null;
  const version = Number(row?.settlementVersion);
  return Number.isFinite(version) && version > 0 ? version : undefined;
}

export function getMediaTask(id: string): MediaTask | null {
  const row = getDb().query("SELECT id, mediaType, status, request, result, error, providerJobId, submittedAt, batchId, modelType, origin, sessionFile, recovered, failureType, createdAt, updatedAt, completedAt, shotId, quantity, opId, productionId, rootProductionId, branchId, contentVersion, retryOfTaskId, slot, requestHash, runId, controlRevision, authorization, submitState, observedElapsedMs, pollCount, pollFailures, requestEvidence FROM mediaTasks WHERE id = ?")
    .get(id) as Record<string, unknown> | null;
  return row ? normalizeMediaTaskRow(row) : null;
}

export type MediaTaskListItem = {
  id: string;
  mediaType: MediaType;
  status: MediaTaskStatus;
  modelType?: string;
  origin: MediaTaskOrigin;
  shotId: string | null;
  quantity: number;
  error?: string;
  resultPaths: string[];
  /** 真实产物完整记录；任务中心恢复“应用回节点”必须使用这里的路径与 MIME。 */
  result: GeneratedMedia[];
  /** 节点任务的实际落盘目录；严格等于 assets/<nodeId> 时才允许自动找回节点。 */
  outputDirectory?: string;
  /** 收敛后的真实请求快照；已剔除任何密钥类字段，供恢复与审计读取。 */
  request?: MediaGenerationRequest;
  /** 首次提交给供应商的时刻；有值时取消/失败仍可能已计费。 */
  submittedAt?: number;
  batchId?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

/** ACT: 恢复入口只需要能证明最终提交内容的字段；密钥类字段一律不进入任务中心。 */
function publicMediaRequest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicMediaRequest);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).flatMap(([key, item]) =>
    /key|token|secret|password|authorization|credential/i.test(key) ? [] : [[key, publicMediaRequest(item)]]));
}

/** 任务中心：工作区最近任务；恢复所需字段只读回展，不带供应商句柄与密钥。 */
export function listMediaTasks(workspace: string, limit = 100): MediaTaskListItem[] {
  const rows = getDb().query("SELECT id, mediaType, status, modelType, origin, shotId, quantity, result, request, error, submittedAt, providerJobId, batchId, createdAt, updatedAt, completedAt FROM mediaTasks WHERE workspace = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?")
    .all(workspace, limit) as Record<string, unknown>[];
  return rows.map(row => {
    let result: GeneratedMedia[] = [];
    if (typeof row.result === "string") {
      try { result = JSON.parse(row.result) as GeneratedMedia[]; } catch { result = []; }
    }
    let request: MediaGenerationRequest | undefined;
    if (typeof row.request === "string") {
      try { request = publicMediaRequest(JSON.parse(row.request)) as MediaGenerationRequest; } catch { request = undefined; }
    }
    const outputDirectory = typeof request?.outputDirectory === "string" && request.outputDirectory ? request.outputDirectory : undefined;
    return {
      id: row.id as string,
      mediaType: row.mediaType as MediaType,
      status: row.status as MediaTaskStatus,
      ...(typeof row.modelType === "string" ? { modelType: row.modelType } : {}),
      origin: normalizeOrigin(row.origin),
      shotId: typeof row.shotId === "string" ? row.shotId : null,
      quantity: typeof row.quantity === "number" ? row.quantity : 1,
      ...(typeof row.error === "string" ? { error: row.error } : {}),
      resultPaths: Array.isArray(result) ? result.flatMap(item => typeof item?.path === "string" ? [item.path] : []) : [],
      result,
      ...(outputDirectory ? { outputDirectory } : {}),
      ...(request ? { request } : {}),
      ...(typeof row.submittedAt === "number" ? { submittedAt: row.submittedAt } : {}),
      ...(typeof row.providerJobId === "string" ? { providerJobId: row.providerJobId } : {}),
      // ACT: 已提交后取消/状态不明在 UI 上不能显示“重试”，要与待对账页共用同一谓词。
      unreconciled: row.status === "unknown" || (row.status === "canceled" && (typeof row.providerJobId === "string" || typeof row.submittedAt === "number")),
      ...(typeof row.batchId === "string" ? { batchId: row.batchId } : {}),
      createdAt: row.createdAt as number,
      updatedAt: row.updatedAt as number,
      ...(typeof row.completedAt === "number" ? { completedAt: row.completedAt } : {}),
    };
  });
}

/**
 * ACT: 按稳定 opId 查已有任务行 id（网络重放短路用）。
 * 同一 requestKey 派生的 opId 已有任务时直接返回原订单，不需要重新 reserve/提交，也不受过早的待核对闸门影响。
 */
export function findMediaTaskIdByOpId(workspace: string, opId: string): string | undefined {
  if (!opId) return undefined;
  const row = getDb(false).query("SELECT id FROM mediaTasks WHERE workspace = ? AND opId = ? ORDER BY createdAt LIMIT 1")
    .get(workspace, opId) as { id?: unknown } | null;
  return typeof row?.id === "string" ? row.id : undefined;
}

/**
 * ACT: 手动无会话节点把失败回传到任务账本，避免刷新后节点与任务中心都没有失败痕迹。
 * 只更新任务行证据，不新建制作记录/回执，也不把已成功的任务改成失败。
 */
export function recordMediaTaskNodeError(workspace: string, taskId: string, message: string): boolean {
  const error = message.trim().slice(0, 2000);
  if (!error) return false;
  const now = Date.now();
  const updated = getDb(false).run(`UPDATE mediaTasks SET error = ?,
    completedAt = CASE WHEN status IN ('failed', 'canceled', 'unknown') THEN COALESCE(completedAt, ?) ELSE completedAt END,
    updatedAt = ? WHERE id = ? AND workspace = ? AND status <> 'succeeded'`,
    [error, now, now, taskId, workspace]);
  return updated.changes > 0;
}

/** 重试：取回提交时的请求快照；未对账的 unknown/在途取消不得直接重交，额度仍由调用方过条数门。 */
export function getMediaTaskRecord(id: string, workspace: string) {
  // ACT: 回执接回制作记录时需要任务行在建单前落库的稳定 opId（节点批次/重试按行预留），
  // 让 started/结算与容量预留共用同一业务身份，避免一次真实生成被计成两次尝试。
  const row = getDb().query("SELECT mediaType, status, request, origin, sessionFile, providerJobId, submittedAt, batchId, opId, runId, productionId, rootProductionId, branchId, contentVersion, retryOfTaskId, authorization FROM mediaTasks WHERE id = ? AND workspace = ?")
    .get(id, workspace) as { mediaType: MediaType; status: MediaTaskStatus; request: string; origin: unknown; sessionFile: string | null; providerJobId: string | null; submittedAt: number | null; batchId: string | null; opId: string | null; runId: string | null; productionId: string | null; rootProductionId: string | null; branchId: string | null; contentVersion: string | null; retryOfTaskId: string | null; authorization: string | null } | null;
  if (!row) return null;
  let request: MediaGenerationRequest | null = null;
  try { request = JSON.parse(row.request) as MediaGenerationRequest; } catch { request = null; }
  return {
    mediaType: row.mediaType,
    status: row.status,
    request,
    origin: normalizeOrigin(row.origin),
    sessionFile: row.sessionFile ?? undefined,
    providerJobId: row.providerJobId ?? undefined,
    submittedAt: row.submittedAt ?? undefined,
    batchId: row.batchId ?? undefined,
    opId: row.opId ?? undefined,
    runId: row.runId ?? undefined,
    // ACT: 重试必须沿用原任务的精确归属；任务中心按原任务行取回，不按当前 control 重派生。
    productionId: row.productionId ?? undefined,
    rootProductionId: row.rootProductionId ?? undefined,
    branchId: row.branchId ?? undefined,
    contentVersion: row.contentVersion ?? undefined,
    retryOfTaskId: row.retryOfTaskId ?? undefined,
    // ACT: 授权快照随任务账本返回；失败任务重试时据此还原 runId/控制代次，请求快照里未必有。
    ...(typeof row.authorization === "string" ? { authorization: (() => { try { return JSON.parse(row.authorization) as Record<string, unknown>; } catch { return undefined; } })() } : {}),
    /** ACT: 已发给供应商但没有对账的终态（unknown / 在途取消）只能走任务中心核对与认领，不能重投。 */
    unreconciled: row.status === "unknown" || (row.status === "canceled" && (row.providerJobId !== null || row.submittedAt !== null)),
  };
}

export function getMediaTaskBudgetCounts(workspace: string) {
  const database = getDb();
  const rows = database.query("SELECT status, COALESCE(SUM(quantity), 0) AS quantity FROM mediaTasks WHERE workspace = ? GROUP BY status")
    .all(workspace) as { status: MediaTaskStatus; quantity: number }[];
  // ACT: 计费口径：已提交供应商后取消/状态不明仍占用条数（供应商可能仍计费）；只有「未提交的排队取消」不算已生成。
  const submittedCancel = "(status = 'canceled' AND (submittedAt IS NOT NULL OR providerJobId IS NOT NULL))";
  const committedQuantity = rows.filter(row => row.status !== "unknown" && row.status !== "canceled").reduce((total, row) => total + row.quantity, 0);
  const unknownQuantity = rows.find(row => row.status === "unknown")?.quantity ?? 0;
  const canceledQuantity = (database.query(`SELECT COALESCE(SUM(quantity), 0) AS quantity FROM mediaTasks WHERE workspace = ? AND ${submittedCancel}`)
    .get(workspace) as { quantity: number }).quantity;
  const byShot = database.query(`SELECT shotId, COALESCE(SUM(quantity), 0) AS quantity FROM mediaTasks
    WHERE workspace = ? AND shotId IS NOT NULL AND (status != 'canceled' OR ${submittedCancel}) GROUP BY shotId`)
    .all(workspace) as { shotId: string; quantity: number }[];
  return { committedQuantity, unknownQuantity, canceledQuantity, byShot };
}

export type MediaTaskReceiptTask = {
  taskId: string;
  shotId: string | null;
  status: MediaTaskStatus;
  quantity: number;
  retryOfTaskId: string | null;
};

export function getMediaTaskReceipt(workspace: string, sessionFile: string, since: number) {
  const rows = getDb().query("SELECT shotId, COALESCE(SUM(quantity), 0) AS quantity FROM mediaTasks WHERE workspace = ? AND sessionFile = ? AND createdAt >= ? GROUP BY shotId ORDER BY shotId")
    .all(workspace, sessionFile, since) as { shotId: string | null; quantity: number }[];
  // ACT: 回执同时带逐单结果（镜头、状态、重试来源、数量），前端才能按唯一镜头汇总成功/失败并把重试另列，而不是把尝试次数当镜头数。
  const taskRows = getDb().query("SELECT id, shotId, status, quantity, retryOfTaskId FROM mediaTasks WHERE workspace = ? AND sessionFile = ? AND createdAt >= ? ORDER BY createdAt, rowid")
    .all(workspace, sessionFile, since) as { id: string; shotId: string | null; status: MediaTaskStatus; quantity: number; retryOfTaskId: string | null }[];
  return {
    totalQuantity: rows.reduce((total, row) => total + row.quantity, 0),
    byShotId: rows.map(row => ({ shotId: row.shotId, quantity: row.quantity })),
    tasks: taskRows.map(row => ({ taskId: row.id, shotId: row.shotId, status: row.status, quantity: row.quantity, retryOfTaskId: row.retryOfTaskId } satisfies MediaTaskReceiptTask)),
  };
}

export type MediaTaskCompletionStatus = "succeeded" | "failed" | "canceled" | "unknown";

export type MediaTaskCompletion = {
  taskId: string;
  workspace: string;
  sessionFile?: string;
  mediaType: MediaType;
  status: MediaTaskCompletionStatus;
  result: GeneratedMedia[];
  resultPaths: string[];
  error?: string;
  settledAt: number;
  /** 同一任务的新终态（如 unknown→succeeded）形成新结算版本。 */
  settlementVersion: number;
};

/**
 * ACT: 终态回执先落库再广播。同一 taskId 的相同终态重复写入保持原版本（幂等）；
 * 状态/产物/错误真正变化时才递增 settlementVersion，旧 claimedAt 不能吞掉新产物。
 */
function persistMediaTaskCompletion(database: Database, event: MediaTaskSettledEvent): number {
  const result = event.result ? JSON.stringify(event.result) : null;
  const resultPaths = JSON.stringify(event.resultPaths);
  const error = event.error ?? null;
  const now = Date.now();
  const existing = database.query("SELECT settlementVersion, status, result, resultPaths, error FROM mediaTaskCompletions WHERE taskId = ?")
    .get(event.taskId) as { settlementVersion: number; status: string; result: string | null; resultPaths: string; error: string | null } | null;
  if (!existing) {
    database.run(`INSERT INTO mediaTaskCompletions (taskId, workspace, sessionFile, mediaType, status, result, resultPaths, error, settledAt, settlementVersion)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [event.taskId, event.workspace, event.sessionFile ?? null, event.mediaType, event.status, result, resultPaths, error, now]);
    return 1;
  }
  const unchanged = existing.status === event.status && existing.result === result && existing.resultPaths === resultPaths && existing.error === error;
  if (unchanged) {
    // ACT: 同一终态的重复事件保持首次结算时间，不能把旧回执刷新到同名重建会话之后。
    database.run("UPDATE mediaTaskCompletions SET sessionFile = COALESCE(sessionFile, ?) WHERE taskId = ?",
      [event.sessionFile ?? null, event.taskId]);
    return existing.settlementVersion;
  }
  const nextVersion = existing.settlementVersion + 1;
  database.run(`UPDATE mediaTaskCompletions SET workspace = ?, mediaType = ?, status = ?, result = ?, resultPaths = ?, error = ?,
    settledAt = ?, settlementVersion = ?, claimToken = NULL, leaseUntil = NULL, notifiedVersion = NULL
    WHERE taskId = ?`,
    [event.workspace, event.mediaType, event.status, result, resultPaths, error, now, nextVersion, event.taskId]);
  return nextVersion;
}

// ACT: 两阶段认领的默认租约；持有者崩溃时到期后其他消费者可再次取得，不会永久吞掉回执。
const completionLeaseMs = Math.max(1000, Number(process.env.EASYVIDEOGEN_MEDIA_CLAIM_LEASE_MS) || 60_000);

export type MediaTaskCompletionCursor = { settledAt: number; taskId: string };

export type MediaTaskCompletionClaimOptions = {
  /**
   * 精确会话归属：传字符串只取该会话的回执；省略（或 null）只取无会话的手动任务回执。
   * ACT: 按工作区认领绝不能顺带领走别的会话回执。
   */
  sessionFile?: string | null;
  /** 服务端恢复端跨会话补扫时显式放开；业务消费者不得使用。 */
  allSessions?: boolean;
  /** 认领方标识（窗口/会话消费者），只写入 claimedBy 供审计。 */
  consumer: string;
  /** 指定任务 id 时只认领这些任务。 */
  taskIds?: readonly string[];
  limit?: number;
  /** 租约时长；测试/恢复端可显式指定。 */
  leaseMs?: number;
  /** 游标分页：只取 settledAt/taskId 之后的行，保证长时间补扫可达。 */
  cursor?: MediaTaskCompletionCursor | null;
};

export type MediaTaskCompletionClaim = {
  token: string;
  leaseUntil: number;
  completions: MediaTaskCompletion[];
  /** 本页最后一行的位置；下一页从这里继续。 */
  cursor: MediaTaskCompletionCursor | null;
};

function mapCompletionRow(row: Record<string, unknown>): MediaTaskCompletion {
  let result: GeneratedMedia[] = [];
  if (typeof row.result === "string") {
    try { result = JSON.parse(row.result) as GeneratedMedia[]; } catch { result = []; }
  }
  let resultPaths: string[] = [];
  if (typeof row.resultPaths === "string") {
    try { resultPaths = JSON.parse(row.resultPaths) as string[]; } catch { resultPaths = []; }
  }
  return {
    taskId: row.taskId as string,
    workspace: row.workspace as string,
    ...(typeof row.sessionFile === "string" ? { sessionFile: row.sessionFile } : {}),
    mediaType: row.mediaType as MediaType,
    status: row.status as MediaTaskCompletionStatus,
    result,
    resultPaths,
    ...(typeof row.error === "string" ? { error: row.error } : {}),
    settledAt: row.settledAt as number,
    settlementVersion: typeof row.settlementVersion === "number" ? row.settlementVersion : 1,
  };
}

/**
 * ACT: 临时取得处理权（token + 可回收租约）。取得时不写 claimedAt；
 * 消费者写完制作记录后必须 confirm，写失败/崩溃由 release 或租约到期回收。
 */
export function claimMediaTaskCompletions(workspace: string, options: MediaTaskCompletionClaimOptions): MediaTaskCompletionClaim {
  const database = getDb(false);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  const token = `${options.consumer}#${crypto.randomUUID()}`;
  const now = Date.now();
  const leaseUntil = now + Math.max(0, options.leaseMs ?? completionLeaseMs);
  const conditions = [
    "workspace = ?",
    "(claimedVersion IS NULL OR claimedVersion < settlementVersion)",
    "(claimToken IS NULL OR leaseUntil IS NULL OR leaseUntil <= ?)",
  ];
  const params: (string | number)[] = [workspace, now];
  if (options.sessionFile) { conditions.push("sessionFile = ?"); params.push(options.sessionFile); }
  else if (!options.allSessions) conditions.push("sessionFile IS NULL");
  if (options.taskIds?.length) { conditions.push(`taskId IN (${options.taskIds.map(() => "?").join(", ")})`); params.push(...options.taskIds); }
  if (options.cursor) {
    conditions.push("(settledAt > ? OR (settledAt = ? AND taskId > ?))");
    params.push(options.cursor.settledAt, options.cursor.settledAt, options.cursor.taskId);
  }
  const claim = database.transaction(() => {
    const candidates = database.query(`SELECT taskId, settledAt FROM mediaTaskCompletions WHERE ${conditions.join(" AND ")} ORDER BY settledAt, taskId LIMIT ?`)
      .all(...params, limit) as { taskId: string; settledAt: number }[];
    if (!candidates.length) return null;
    const ids = candidates.map(row => row.taskId);
    database.run(`UPDATE mediaTaskCompletions SET claimToken = ?, leaseUntil = ?, claimedBy = ?, claimAttempts = claimAttempts + 1
      WHERE taskId IN (${ids.map(() => "?").join(", ")}) AND (claimedVersion IS NULL OR claimedVersion < settlementVersion)`,
      [token, leaseUntil, token, ...ids]);
    const rows = database.query("SELECT taskId, workspace, sessionFile, mediaType, status, result, resultPaths, error, settledAt, settlementVersion FROM mediaTaskCompletions WHERE claimToken = ? ORDER BY settledAt, taskId")
      .all(token) as Record<string, unknown>[];
    return { rows, last: candidates[candidates.length - 1] };
  });
  const result = claim();
  if (!result) return { token, leaseUntil, completions: [], cursor: options.cursor ?? null };
  return {
    token,
    leaseUntil,
    completions: result.rows.map(mapCompletionRow),
    cursor: result.last ? { settledAt: result.last.settledAt, taskId: result.last.taskId } : (options.cursor ?? null),
  };
}

/** ACT: 确认消费。只有制作记录写成功后才调用；重复确认幂等。 */
export function confirmMediaTaskClaims(workspace: string, token: string, taskIds?: readonly string[]): number {
  const database = getDb(false);
  const now = Date.now();
  const conditions = ["workspace = ?", "claimToken = ?"];
  const params: (string | number)[] = [workspace, token];
  if (taskIds?.length) { conditions.push(`taskId IN (${taskIds.map(() => "?").join(", ")})`); params.push(...taskIds); }
  // ACT: 确认消费后任务行落到“产物已接回”证据级别；未成功的终态保持原证据（失败/不明不代表产物已接回）。
  const collectedConditions = [...conditions];
  const collectedParams = [...params];
  database.run(`UPDATE mediaTasks SET submitState = 'collected' WHERE status = 'succeeded' AND id IN
    (SELECT taskId FROM mediaTaskCompletions WHERE ${collectedConditions.join(" AND ")})`, collectedParams);
  return database.run(`UPDATE mediaTaskCompletions SET claimedAt = ?, claimedVersion = settlementVersion, claimToken = NULL, leaseUntil = NULL
    WHERE ${conditions.join(" AND ")}`, [now, ...params]).changes;
}

/** ACT: 写制作失败时立即释放临时处理权，不等租约到期。 */
export function releaseMediaTaskClaims(workspace: string, token: string, taskIds?: readonly string[]): number {
  const database = getDb(false);
  const conditions = ["workspace = ?", "claimToken = ?"];
  const params: (string | number)[] = [workspace, token];
  if (taskIds?.length) { conditions.push(`taskId IN (${taskIds.map(() => "?").join(", ")})`); params.push(...taskIds); }
  return database.run(`UPDATE mediaTaskCompletions SET claimToken = NULL, leaseUntil = NULL WHERE ${conditions.join(" AND ")}`, params).changes;
}

/** ACT: 通知按任务+结算版本去重；只标记实际写成功的版本。 */
export function markMediaTaskCompletionNotified(workspace: string, taskId: string, settlementVersion: number): void {
  getDb(false).run("UPDATE mediaTaskCompletions SET notifiedVersion = MAX(COALESCE(notifiedVersion, 0), ?) WHERE workspace = ? AND taskId = ? AND settlementVersion = ?",
    [settlementVersion, workspace, taskId, settlementVersion]);
}

/** ACT: 已认领但尚未通知的结算版本；attach 与启动恢复补发的唯一查询入口。 */
export function listUnnotifiedMediaTaskCompletions(workspace: string, options: { sessionFile?: string; limit?: number } = {}): MediaTaskCompletion[] {
  const limit = Math.min(200, Math.max(1, options.limit ?? 100));
  const conditions = ["workspace = ?", "claimedVersion IS NOT NULL", "(notifiedVersion IS NULL OR notifiedVersion < settlementVersion)"];
  const params: (string | number)[] = [workspace];
  // ACT：attach 只补发该会话的回执；未传时由启动恢复端跨会话补扫。
  if (options.sessionFile) { conditions.push("sessionFile = ?"); params.push(options.sessionFile); }
  params.push(limit);
  const rows = getDb(false).query(`SELECT taskId, workspace, sessionFile, mediaType, status, result, resultPaths, error, settledAt, settlementVersion
    FROM mediaTaskCompletions
    WHERE ${conditions.join(" AND ")}
    ORDER BY COALESCE(claimedAt, settledAt), taskId LIMIT ?`).all(...params) as Record<string, unknown>[];
  return rows.map(mapCompletionRow);
}

/** ACT: 启动补扫需要枚举全部工作区。 */
export function listMediaTaskCompletionWorkspaces(): string[] {
  const rows = getDb(false).query("SELECT DISTINCT workspace FROM mediaTaskCompletions ORDER BY workspace").all() as { workspace: string }[];
  return rows.map(row => row.workspace);
}

export type MediaTaskCompletionConsumeResult = {
  token: string | null;
  consumed: MediaTaskCompletion[];
  failed: { taskId: string; error: string }[];
};

/**
 * ACT: 四类消费者统一消费契约——取得临时处理权 → 写制作/回执 → 确认消费；写失败立即释放。
 * write 回调负责“先写 SQLite/制作 JSON”，这里只保证两阶段与幂等生命周期一致。
 */
export async function consumeMediaTaskCompletions(
  workspace: string,
  options: MediaTaskCompletionClaimOptions,
  write: (completion: MediaTaskCompletion) => Promise<void> | void,
): Promise<MediaTaskCompletionConsumeResult> {
  const claim = claimMediaTaskCompletions(workspace, options);
  if (!claim.completions.length) return { token: null, consumed: [], failed: [] };
  const consumed: MediaTaskCompletion[] = [];
  const failed: { taskId: string; error: string }[] = [];
  for (const completion of claim.completions) {
    try {
      await write(completion);
      confirmMediaTaskClaims(workspace, claim.token, [completion.taskId]);
      consumed.push(completion);
    } catch (error) {
      failed.push({ taskId: completion.taskId, error: errorMessageOf(error) });
    }
  }
  if (failed.length) releaseMediaTaskClaims(workspace, claim.token, failed.map(item => item.taskId));
  return { token: claim.token, consumed, failed };
}

export type MediaTaskBatchStatus = "planning" | "submitting" | "submitted" | "blocked" | "failed" | "canceled";
export type MediaTaskBatchRowOutcome = "created" | "cacheHit" | "reused" | "blocked" | "failed";

/** 批量提交账本的一行：成功/缓存命中/拒绝及原因、任务 id；按请求下标对回。 */
export type MediaTaskBatchRowResult = {
  index: number;
  outcome: MediaTaskBatchRowOutcome;
  taskId?: string;
  code?: string;
  reason?: string;
};

export type MediaTaskBatchRecord = {
  id: string;
  workspace: string;
  mediaType: MediaType | "";
  origin: MediaTaskOrigin | "";
  sessionFile?: string;
  force: boolean;
  status: MediaTaskBatchStatus;
  requests: MediaGenerationRequest[];
  results: MediaTaskBatchRowResult[];
  /** 回放比较用的规范化指纹（工作区+归属+媒体类型+顺序+逐行有效参数+逐行 force）。 */
  fingerprint?: string;
  rowForces: boolean[];
  rowOpIds: (string | undefined)[];
  error?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

type MediaTaskBatchIdentityInput = {
  batchId: string;
  workspace: string;
  mediaType: MediaType;
  origin: MediaTaskOrigin;
  sessionFile?: string;
  force: boolean;
  requests: MediaGenerationRequest[];
  perRowForce?: readonly (boolean | undefined)[];
  perRowOpIds?: readonly (string | undefined)[];
  identity?: MediaTaskIdentity;
  perRowIdentity?: readonly (MediaTaskIdentity | undefined)[];
  perRowFingerprintIdentity?: readonly (MediaTaskIdentity | undefined)[];
  perRowContentVersion?: readonly (string | undefined)[];
};

/**
 * ACT: 批次回放身份 = 工作区 + 归属（origin/sessionFile）+ 媒体类型 + 顺序 + 每行有效参数 + 每行 force。
 * 不能只按 batchId 返回旧行，否则同 ID 换参数或归属会被静默接受。
 */
function mediaTaskBatchFingerprint(input: MediaTaskBatchIdentityInput) {
  const rowForces = input.requests.map((_, index) => (input.perRowForce?.[index] ?? input.force) === true);
  const fingerprintIdentity = input.perRowFingerprintIdentity ?? input.perRowIdentity;
  const rows = input.requests.map((request, index) => {
    const identity: MediaTaskIdentity = {
      ...(input.identity ?? {}),
      ...(fingerprintIdentity?.[index] ?? {}),
      ...(input.perRowOpIds?.[index] ? { opId: input.perRowOpIds[index] } : {}),
    };
    return {
      request: stableStringify(stableMediaRequest(request)),
      force: rowForces[index],
      // ACT: 引用素材内容变化也会改变内容版本；批次回放必须一并比较，不能只比路径。
      contentVersion: input.perRowContentVersion?.[index] ?? null,
      // ACT: 业务身份与内容键分开比较；制作/槽/执行者/授权任一变化都不能回放原行。
      identity: stableStringify({
        opId: identity.opId ?? null,
        productionId: identity.productionId ?? null,
        rootProductionId: identity.rootProductionId ?? null,
        branchId: identity.branchId ?? null,
        slot: identity.slot ?? null,
        runId: identity.runId ?? null,
        controlRevision: identity.controlRevision ?? null,
        authorization: normalizedTaskAuthorization(identity.authorization ?? null),
      }),
    };
  });
  const fingerprint = createHash("sha256").update(stableStringify({
    workspace: input.workspace,
    origin: input.origin,
    sessionFile: input.sessionFile ?? null,
    mediaType: input.mediaType,
    rows,
  })).digest("hex");
  return { fingerprint, rowForces };
}

/**
 * ACT: 批次行先以 planning 状态落库再决定每行；客户端停止可能先于批次到达，因此 tombstone 会被 begin 检查。
 * 返回 `canceled: true` 表示该批次已被停止，调用方必须在创建任何新任务之前整批放弃；
 * 返回 `existing` 表示同一批次的半完成/已完成账本，调用方只能在原行身份上续做。
 */
function beginMediaTaskBatch(input: MediaTaskBatchIdentityInput): { canceled: boolean; existing: MediaTaskBatchRecord | null } {
  const database = getDb(false);
  const now = Date.now();
  const { fingerprint, rowForces } = mediaTaskBatchFingerprint(input);
  const rowOpIds = input.requests.map((_, index) => input.perRowOpIds?.[index]);
  database.run(`INSERT OR IGNORE INTO mediaTaskBatches (id, workspace, mediaType, origin, sessionFile, force, status, requests, results, createdAt, updatedAt, fingerprint, rowForces, rowOpIds)
    VALUES (?, ?, ?, ?, ?, ?, 'planning', ?, '[]', ?, ?, ?, ?, ?)`,
    [input.batchId, input.workspace, input.mediaType, input.origin, input.sessionFile ?? null, input.force ? 1 : 0,
      JSON.stringify(input.requests), now, now, fingerprint, JSON.stringify(rowForces), JSON.stringify(rowOpIds)]);
  const row = database.query("SELECT workspace, status, fingerprint FROM mediaTaskBatches WHERE id = ?")
    .get(input.batchId) as { workspace: string; status: MediaTaskBatchStatus; fingerprint: string | null } | null;
  if (!row || row.workspace !== input.workspace) {
    throw Object.assign(new Error("批次标识冲突，请重新提交"), { status: 409, code: "MEDIA_TASK_BATCH_CONFLICT" });
  }
  // ACT: 取消占位优先于身份比较——已停止的批次即使重发不同参数也必须按“已停止”拒绝，不能变成可重投。
  if (row.status === "canceled") return { canceled: true, existing: null };
  // ACT: 同 ID 换参数/归属/顺序/force 一律冲突；旧账本没有指纹时无法证明相同，同样拒绝，要求使用新批次。
  if (row.fingerprint !== fingerprint) {
    throw Object.assign(new Error("同一批次标识的请求参数、归属、顺序或 force 已变化，已拒绝；请使用新批次重新提交"), {
      status: 409, code: "MEDIA_TASK_BATCH_CONFLICT", data: { code: "MEDIA_TASK_BATCH_CONFLICT", batchId: input.batchId },
    });
  }
  // ACT: 已完成/被拦截/失败批次不建立新行；半批次（planning/submitting）按原行身份核对后继续，requests 不再被覆盖。
  if (row.status === "planning" || row.status === "submitting") {
    database.run("UPDATE mediaTaskBatches SET status = 'submitting', updatedAt = ? WHERE id = ? AND status IN ('planning', 'submitting')", [now, input.batchId]);
    return { canceled: false, existing: getMediaTaskBatch(input.workspace, input.batchId) };
  }
  return { canceled: false, existing: getMediaTaskBatch(input.workspace, input.batchId) };
}

function recordMediaTaskBatchRows(batchId: string, results: MediaTaskBatchRowResult[]) {
  getDb(false).run("UPDATE mediaTaskBatches SET results = ?, updatedAt = ? WHERE id = ?", [JSON.stringify(results), Date.now(), batchId]);
}

function finishMediaTaskBatch(batchId: string, status: MediaTaskBatchStatus, error?: string) {
  const now = Date.now();
  getDb(false).run("UPDATE mediaTaskBatches SET status = ?, error = ?, completedAt = ?, updatedAt = ? WHERE id = ?", [status, error ?? null, now, now, batchId]);
}

/** 读回一批的请求快照与每行结果；用于进程中断后按批次对账。 */
export function getMediaTaskBatch(workspace: string, batchId: string): MediaTaskBatchRecord | null {
  const row = getDb(false).query("SELECT id, workspace, mediaType, origin, sessionFile, force, status, requests, results, error, createdAt, updatedAt, completedAt, fingerprint, rowForces, rowOpIds FROM mediaTaskBatches WHERE workspace = ? AND id = ?")
    .get(workspace, batchId) as Record<string, unknown> | null;
  if (!row) return null;
  const parse = <T>(value: unknown, fallback: T): T => {
    if (typeof value !== "string") return fallback;
    try { return JSON.parse(value) as T; } catch { return fallback; }
  };
  return {
    id: row.id as string,
    workspace: row.workspace as string,
    mediaType: (row.mediaType as MediaType | "") ?? "",
    origin: normalizeOrigin(row.origin) as MediaTaskOrigin | "",
    ...(typeof row.sessionFile === "string" ? { sessionFile: row.sessionFile } : {}),
    force: row.force === 1,
    status: row.status as MediaTaskBatchStatus,
    requests: parse<MediaGenerationRequest[]>(row.requests, []),
    results: parse<MediaTaskBatchRowResult[]>(row.results, []),
    ...(typeof row.fingerprint === "string" ? { fingerprint: row.fingerprint } : {}),
    rowForces: parse<boolean[]>(row.rowForces, []),
    rowOpIds: parse<(string | undefined)[]>(row.rowOpIds, []),
    ...(typeof row.error === "string" ? { error: row.error } : {}),
    createdAt: row.createdAt as number,
    updatedAt: row.updatedAt as number,
    ...(typeof row.completedAt === "number" ? { completedAt: row.completedAt } : {}),
  };
}

/** Session recovery reads durable outcomes even when no browser received SSE. */
export function listAgentMediaTaskEvents(workspace: string, sessionFile: string) {
  return getDb().query("SELECT id, mediaType, status, error, modelType FROM mediaTasks WHERE workspace = ? AND sessionFile = ? AND status IN ('succeeded', 'failed', 'canceled', 'unknown') ORDER BY createdAt, rowid")
    .all(workspace, sessionFile) as { id: string; mediaType: StoredMediaType; status: "succeeded" | "failed" | "canceled" | "unknown"; error: string | null; modelType: string | null }[];
}

export type MediaTaskBrief = {
  shotId: string | null;
  mediaType: MediaType;
  status: MediaTaskStatus;
  prompt: string;
  modelType?: string;
  ratio?: string;
  size?: string;
  resolution?: string;
  duration?: number;
  quotedPrice: number | null;
  chargedPrice: number | null;
  currency: string | null;
  resultPaths: string[];
  createdAt: number;
};

/** 审片对照页专用的只读快照：提示词、参数与金额，不含供应商句柄和二进制。 */
export function listMediaTaskBriefs(workspace: string): MediaTaskBrief[] {
  const rows = getDb().query("SELECT shotId, mediaType, status, request, result, modelType, quotedPrice, chargedPrice, currency, createdAt FROM mediaTasks WHERE workspace = ? ORDER BY createdAt")
    .all(workspace) as Record<string, unknown>[];
  return rows.map(row => {
    // ACT: null/数组/标量请求同样收敛为空对象；否则审片表会被一条历史坏记录整批打断。
    const request = readStoredRequestObject(row.request);
    let result: { path?: unknown }[] = [];
    if (typeof row.result === "string") {
      try { result = JSON.parse(row.result) as { path?: unknown }[]; } catch { result = []; }
    }
    const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
    const modelType = text(row.modelType) ?? text(request.modelId);
    return {
      shotId: typeof row.shotId === "string" ? row.shotId : shotIdFromRequest(row.request),
      mediaType: row.mediaType as MediaType,
      status: row.status as MediaTaskStatus,
      prompt: text(request.prompt) ?? "",
      ...(modelType ? { modelType } : {}),
      ...(text(request.ratio) ? { ratio: text(request.ratio) } : {}),
      ...(text(request.size) ? { size: text(request.size) } : {}),
      ...(text(request.resolution) ? { resolution: text(request.resolution) } : {}),
      ...(typeof request.duration === "number" && Number.isFinite(request.duration) ? { duration: request.duration } : {}),
      quotedPrice: typeof row.quotedPrice === "number" ? row.quotedPrice : null,
      chargedPrice: typeof row.chargedPrice === "number" ? row.chargedPrice : null,
      currency: typeof row.currency === "string" ? row.currency : null,
      resultPaths: result.flatMap(item => typeof item?.path === "string" ? [item.path] : []),
      createdAt: typeof row.createdAt === "number" ? row.createdAt : 0,
    };
  });
}

export function cancelMediaTask(id: string, options: { onlyUnsubmitted?: boolean } = {}): boolean {
  const now = Date.now();
  // ACT: 停止/删节点只应取消“还没提交给供应商”的排队任务；已提交/已有句柄的任务可能已计费，
  // 不能被本地停止顺手取消。需要强制取消时由任务中心显式调用不带 onlyUnsubmitted 的接口。
  if (options.onlyUnsubmitted) {
    const row = getDb(false).query("SELECT providerJobId, submittedAt FROM mediaTasks WHERE id = ? AND status IN ('pending', 'running')")
      .get(id) as { providerJobId?: string | null; submittedAt?: number | null } | null;
    if (!row || row.providerJobId || row.submittedAt) return false;
  }
  const error = Object.assign(new Error(t`任务已取消`), { name: "AbortError" });
  const evidence = getDb(false).query("SELECT providerJobId, submittedAt FROM mediaTasks WHERE id = ? AND status IN ('pending', 'running')")
    .get(id) as { providerJobId: string | null; submittedAt: number | null } | null;
  // ACT: 取消只改状态，不丢供应商句柄/提交证据；已发出的取消保留给对账（真实终态仍可认领）。
  const result = getDb().run("UPDATE mediaTasks SET status = 'canceled', error = ?, failureType = ?, completedAt = ?, updatedAt = ? WHERE id = ? AND status IN ('pending', 'running')",
    [error.message, classifyFailure(error), now, now, id]);
  if (!result.changes) return false;
  emitTaskSettled(getDb(false), id, "canceled");
  // ACT: 提交中的调用不 abort——否则会丢掉“取消后才返回的句柄/产物证据”，供应商侧可能已计费；
  // 让在途调用自然返回后按证据落库，状态仍保持 canceled，用户停止意图不被覆盖。
  if (!(evidence?.submittedAt && !evidence.providerJobId)) controllers.get(id)?.abort();
  // ACT: 已返回句柄的任务没有统一取消端点，这里只停止宿主轮询；供应商侧任务可能继续执行并计费。
  return true;
}

export type UnsubmittedCancelFilter = {
  /** 只取消尚未发往供应商的排队任务：已有 providerJobId 或已记录提交时刻的任务保留给供应商终态。 */
  batchId?: string;
  sessionFile?: string;
  /** 停止/重试按 run 代次撤回：旧 run 的停止请求不得取消新 run 排队的任务。 */
  runId?: string;
  /** 节点任务的实际落盘目录（严格等值，如 assets/<nodeId>），用于拿不到 taskId 时按节点撤回。 */
  outputDirectories?: readonly string[];
};

/**
 * 按批次/会话/节点撤回尚未发往供应商的排队任务。
 * ACT: 节点停止、删节点时可能还不知道 taskId；只要任务仍无 providerJobId 且未到提交时刻，就能安全本地取消。
 */
export function cancelUnsubmittedMediaTasks(workspace: string, filter: UnsubmittedCancelFilter): string[] {
  const hasFilter = Boolean(filter.batchId) || Boolean(filter.sessionFile) || Boolean(filter.runId) || Boolean(filter.outputDirectories?.length);
  // ACT: 未提供任何归属条件时拒绝批量取消，避免把整个工作区的排队任务误清空。
  if (!hasFilter) return [];
  const conditions = ["workspace = ?", "status IN ('pending', 'running')", "providerJobId IS NULL", "submittedAt IS NULL"];
  const params: (string | number)[] = [workspace];
  if (filter.batchId) { conditions.push("batchId = ?"); params.push(filter.batchId); }
  if (filter.sessionFile) { conditions.push("sessionFile = ?"); params.push(filter.sessionFile); }
  if (filter.runId) { conditions.push("runId = ?"); params.push(filter.runId); }
  if (filter.outputDirectories?.length) {
    conditions.push(`json_extract(request, '$.outputDirectory') IN (${filter.outputDirectories.map(() => "?").join(", ")})`);
    params.push(...filter.outputDirectories);
  }
  const rows = getDb(false).query(`SELECT id FROM mediaTasks WHERE ${conditions.join(" AND ")} ORDER BY createdAt, rowid`)
    .all(...params) as { id: string }[];
  const canceled: string[] = [];
  for (const row of rows) {
    if (cancelMediaTask(row.id, { onlyUnsubmitted: true })) canceled.push(row.id);
  }
  return canceled;
}

/**
 * 停止/取消一整批：先写批次 tombstone（批次请求可能还在路上），再撤回该批尚未发往供应商的排队任务。
 * ACT: 已创建但已提交供应商的任务不本地取消，保留给供应商终态，避免掩盖计费。
 */
export function cancelMediaTaskBatch(workspace: string, batchId: string): string[] {
  const database = getDb(false);
  const now = Date.now();
  database.run(`INSERT OR IGNORE INTO mediaTaskBatches (id, workspace, status, requests, results, createdAt, updatedAt)
    VALUES (?, ?, 'canceled', '[]', '[]', ?, ?)`, [batchId, workspace, now, now]);
  // ACT: 批次已提交后仍可能有排队/未发往供应商的任务；停止时批次状态统一收敛为 canceled，保留已提交任务给供应商终态。
  database.run("UPDATE mediaTaskBatches SET status = 'canceled', updatedAt = ? WHERE id = ? AND workspace = ? AND status <> 'canceled'", [now, batchId, workspace]);
  return cancelUnsubmittedMediaTasks(workspace, { batchId });
}

/**
 * Agent 直连生成也复用持久任务；等待只订阅终态，不持有供应商句柄的局部副本。
 * ACT: 中断等待与请求取消分离：默认 abort 只 reject、不取消任务；只有 cancelOnAbort: true 才真正取消。
 */
const pendingToolTaskIds = new Set<string>();

/** 工具前台等待超时后明确告诉回执消费者：该活动 run 仍需要一次终态通知。 */
export function markMediaTaskPendingForTool(taskId: string) {
  pendingToolTaskIds.add(taskId);
}

export function takeMediaTaskPendingForTool(taskId: string) {
  if (!pendingToolTaskIds.has(taskId)) return false;
  pendingToolTaskIds.delete(taskId);
  return true;
}

export async function waitForMediaTask(id: string, signal?: AbortSignal, options: { cancelOnAbort?: boolean } = {}): Promise<GeneratedMedia[]> {
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      unsubscribe();
      signal?.removeEventListener("abort", abort);
    };
    const finish = (task: MediaTask) => {
      if (done) return;
      if (task.status === "succeeded" && task.result) {
        done = true;
        cleanup();
        resolve(task.result);
      } else if (task.status === "failed" || task.status === "canceled" || task.status === "unknown") {
        done = true;
        cleanup();
        reject(new Error(task.status === "unknown"
          ? `任务状态不明（${task.id}），请在任务中心核对供应商记录后认领产物或确认无产物；不得重复提交该任务，不影响无依赖的其他镜头。${task.error ? `原始原因：${task.error}` : ""}`
          : task.error || (task.status === "canceled" ? "任务已取消" : "媒体生成失败")));
      }
    };
    const abort = () => {
      if (done) return;
      // ACT: 中断等待时只取消“尚未提交给供应商”的排队任务，防止停止后整批继续开单；
      // 已提交/已有句柄的任务保留给供应商终态，避免把已计费结果扔掉。显式 cancelOnAbort 才强制取消。
      done = true;
      cleanup();
      const row = getDb(false).query("SELECT providerJobId, submittedAt FROM mediaTasks WHERE id = ?").get(id) as
        { providerJobId?: string | null; submittedAt?: number | null } | null;
      const unsubmitted = !!row && !row.providerJobId && !row.submittedAt;
      if (options.cancelOnAbort || unsubmitted) {
        try { cancelMediaTask(id); }
        finally { reject(signal?.reason ?? new Error("任务已取消")); }
        return;
      }
      reject(signal?.reason ?? new Error("已停止等待媒体任务，任务继续在后台执行"));
    };
    const unsubscribe = onMediaTaskSettled(event => {
      if (event.id !== id) return;
      const task = getMediaTask(id);
      if (task) finish(task);
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    const task = getMediaTask(id);
    if (!task) {
      done = true;
      cleanup();
      reject(new Error("媒体任务不存在"));
      return;
    }
    finish(task);
  });
}

/** 历史请求可能是合法 JSON null/数组/标量；读取侧统一收敛为普通对象，坏记录只影响它自己。 */
function readStoredRequestObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export type MediaTaskReconcileAction = "query" | "attachHandle" | "collect" | "absent";

export type UnknownTaskAudit = {
  taskId: string;
  shotId?: string;
  productionId?: string;
  slot?: string;
  workspace: string;
  mediaType: MediaType;
  providerId?: string;
  promptSummary?: string;
  modelType?: string;
  providerJobId?: string;
  outputDirectory?: string;
  requestedAt: number;
  lastPollAt?: number;
  reason: UnknownTaskReason;
  origin: MediaTaskOrigin;
  sessionFile?: string;
  /** 任务当前终态；unknown 与“已提交后取消”都进入待对账列表。 */
  status: "unknown" | "canceled";
  reconcilable: boolean;
  /** 前端应提供的可执行动作；未提交的取消不能认领。 */
  allowedActions: MediaTaskReconcileAction[];
};

export type MediaCollectAsset = { path: string; mediaType: MediaType };

export type MediaCollectInput = {
  taskId: string;
  assets?: MediaCollectAsset[];
  /** 落地前为 no-op：任务表没有价格列，不作为写库依据。 */
  chargedPrice?: number;
  currency?: string;
  absent?: boolean;
};

export type MediaCollectResult = {
  taskId: string;
  status: "succeeded" | "failed";
  assets: GeneratedMedia[];
  warnings: string[];
};

export type MediaCollectOutcome =
  | { result: MediaCollectResult }
  | { error: { status: number; code: string; message: string } };

function isUnknownTaskReason(value: unknown): value is UnknownTaskReason {
  return value === "submit_unconfirmed" || value === "restart_without_handle" || value === "poll_exhausted" || value === "lifetime_exceeded";
}

function readCollectRecord(database: Database, taskId: string): MediaCollectResult | undefined {
  const row = database.query("SELECT collectRecord FROM mediaTasks WHERE id = ?").get(taskId) as { collectRecord: string | null } | null;
  if (!row?.collectRecord) return undefined;
  try {
    const record = JSON.parse(row.collectRecord) as { result?: MediaCollectResult };
    return record?.result;
  } catch (error) {
    console.warn("认领记录无法解析，按未认领处理：", errorMessageOf(error));
    return undefined;
  }
}

/**
 * 只读列出待对账任务（unknown + 已提交后取消），不修改状态、不调用供应商。
 * ACT: 逐条校验历史请求形状；一条坏记录只降级它自己的请求字段，不能让整批 500。
 * 返回 reconcilable/allowedActions，让任务中心与入口角标使用同一口径。
 */
export function auditUnknownMediaTasks(workspace: string): UnknownTaskAudit[] {
  const submittedCancel = "(status = 'canceled' AND (submittedAt IS NOT NULL OR providerJobId IS NOT NULL))";
  const rows = getDb(false)
    .query(`SELECT id, workspace, mediaType, request, providerJobId, modelType, origin, sessionFile, productionId, slot, createdAt, updatedAt, unknownReason, status, submittedAt
      FROM mediaTasks WHERE workspace = ? AND (status = 'unknown' OR ${submittedCancel}) ORDER BY createdAt DESC`)
    .all(workspace) as Record<string, unknown>[];
  return rows.map(row => {
    const request = readStoredRequestObject(row.request) as Partial<MediaGenerationRequest>;
    // 已提交后取消：有句柄才能按原单查询；无句柄但有提交时刻只能认领/确认无产物，不能重投。
    const status = row.status === "canceled" ? "canceled" as const : "unknown" as const;
    const providerJobId = typeof row.providerJobId === "string" ? row.providerJobId : undefined;
    const submittedAt = typeof row.submittedAt === "number" ? row.submittedAt : undefined;
    const hasEvidence = !!providerJobId || submittedAt !== undefined;
    const reason = isUnknownTaskReason(row.unknownReason) ? row.unknownReason
      : status === "canceled" ? "canceledAfterSubmit" as const : "restart_without_handle" as const;
    return {
      taskId: row.id as string,
      ...(typeof request.shotId === "string" && request.shotId.trim() ? { shotId: request.shotId.trim() } : {}),
      ...(typeof row.productionId === "string" && row.productionId.trim() ? { productionId: row.productionId.trim() } : {}),
      ...(typeof row.slot === "string" && row.slot.trim() ? { slot: row.slot.trim() } : {}),
      workspace: row.workspace as string,
      mediaType: row.mediaType as MediaType,
      providerId: typeof request.providerId === "string" ? request.providerId : undefined,
      promptSummary: typeof request.prompt === "string" ? request.prompt.trim().slice(0, 180) : undefined,
      modelType: typeof row.modelType === "string" ? row.modelType : undefined,
      ...(providerJobId ? { providerJobId } : {}),
      outputDirectory: typeof request.outputDirectory === "string" ? request.outputDirectory : undefined,
      requestedAt: row.createdAt as number,
      lastPollAt: row.updatedAt as number,
      reason,
      origin: normalizeOrigin(row.origin),
      sessionFile: typeof row.sessionFile === "string" ? row.sessionFile : undefined,
      status,
      reconcilable: true,
      // ACT: 无句柄的 unknown 也是未决订单，必须能确认无产物或认领已生成产物；
      // collectMediaTask 对 unknown 不要求 providerJobId，提交时刻只影响“提交后取消”的认领资格。
      allowedActions: [
        ...(providerJobId ? ["query" as const] : []),
        ...(!providerJobId && status === "unknown" && String(request.providerId ?? "").toLowerCase().includes("minimax") ? ["attachHandle" as const] : []),
        ...(status === "unknown" || hasEvidence ? ["collect" as const, "absent" as const] : []),
      ],
    };
  });
}

/** 用户在供应商后台核对后补录丢失的句柄；只绑定未决无句柄任务，不创建或提交新任务。 */
export function attachMediaTaskProviderHandle(workspace: string, taskId: string, providerJobId: string) {
  const database = getDb(false);
  const row = database.query("SELECT request, status, providerJobId, modelType FROM mediaTasks WHERE id = ? AND workspace = ?")
    .get(taskId, workspace) as { request: string; status: MediaTaskStatus; providerJobId: string | null; modelType: string | null } | null;
  if (!row) return { ok: false as const, status: 404, code: "MEDIA_HANDLE_TASK_NOT_FOUND", message: "任务不存在或不属于当前工作区" };
  if (row.status !== "unknown" || row.providerJobId) {
    return { ok: false as const, status: 409, code: "MEDIA_HANDLE_TASK_NOT_ELIGIBLE", message: "任务状态已变化或已有供应商任务 ID，请刷新后重试" };
  }
  let request: Record<string, unknown>;
  try { request = JSON.parse(row.request) as Record<string, unknown>; }
  catch { return { ok: false as const, status: 409, code: "MEDIA_HANDLE_BAD_REQUEST", message: "任务请求记录无法读取，不能安全绑定" }; }
  const providerId = typeof request.providerId === "string" ? request.providerId.toLowerCase() : "";
  if (!providerId.includes("minimax") && !String(row.modelType ?? "").toLowerCase().includes("minimax")) {
    return { ok: false as const, status: 409, code: "MEDIA_HANDLE_PROVIDER_UNSUPPORTED", message: "当前任务不是 MiniMax 任务，不能使用此方式补录任务 ID" };
  }
  const updated = database.run("UPDATE mediaTasks SET providerJobId = ?, submitState = 'handle', updatedAt = ? WHERE id = ? AND workspace = ? AND status = 'unknown' AND providerJobId IS NULL", [providerJobId, Date.now(), taskId, workspace]);
  if (!updated.changes) return { ok: false as const, status: 409, code: "MEDIA_HANDLE_TASK_CHANGED", message: "任务状态刚刚发生变化，请刷新后重试" };
  return { ok: true as const };
}

/** 认领不重投。只把用户确认的产物写回任务，绝不调用 generate*。 */
export async function collectMediaTask(input: MediaCollectInput): Promise<MediaCollectOutcome> {
  const database = getDb(false);
  const row = database.query("SELECT id, workspace, mediaType, status, providerJobId, submittedAt FROM mediaTasks WHERE id = ?").get(input.taskId) as
    { id: string; workspace: string; mediaType: StoredMediaType; status: MediaTaskStatus; providerJobId: string | null; submittedAt: number | null } | null;
  if (!row) return { error: { status: 404, code: "MEDIA_COLLECT_NOT_FOUND", message: "任务不存在" } };
  // 幂等判定先于状态判定：collect 造成的终态直接返回上次结果。
  const stored = readCollectRecord(database, input.taskId);
  // 人工确认无产物后仍允许用户从原认领入口补登迟到的真实产物；这是显式人工动作，不是自动复活任务。
  const lateClaimAfterAbsent = stored?.status === "failed" && row.status === "failed" && input.absent !== true && (input.assets?.length ?? 0) > 0;
  if (stored && !lateClaimAfterAbsent) return { result: stored };
  // ACT: 只有“不明”或“已发出后被取消”的任务能凭产物/无产物证据认领；未发出的取消维持原状。
  const collectable = lateClaimAfterAbsent || row.status === "unknown" || (row.status === "canceled" && (row.providerJobId !== null || row.submittedAt !== null));
  if (!collectable) {
    return { error: { status: 409, code: "MEDIA_COLLECT_NOT_UNKNOWN", message: "任务当前状态不是状态不明或已发出的取消，无法认领" } };
  }
  const now = Date.now();
  if (input.absent === true) {
    const result: MediaCollectResult = { taskId: input.taskId, status: "failed", assets: [], warnings: [] };
    const updated = database.run("UPDATE mediaTasks SET status = 'failed', submitState = 'providerTerminal', error = ?, failureType = 'unknown', collectRecord = ?, completedAt = ?, updatedAt = ? WHERE id = ? AND status = ?",
      ["用户在供应商侧确认无产物", JSON.stringify({ result, collectedAt: now }), now, now, input.taskId, row.status]);
    if (!updated.changes) {
      const concurrent = readCollectRecord(database, input.taskId);
      if (concurrent) return { result: concurrent };
      return { error: { status: 409, code: "MEDIA_COLLECT_NOT_UNKNOWN", message: "任务已被其他请求认领或状态已变化，请刷新后重试" } };
    }
    emitTaskSettled(database, input.taskId, "failed");
    return { result };
  }
  const assets = input.assets ?? [];
  if (!assets.length) {
    return { error: { status: 400, code: "MEDIA_COLLECT_EMPTY", message: "请至少提供一个认领产物，或确认供应商侧没有产物" } };
  }
  const warnings: string[] = [];
  const collected: GeneratedMedia[] = [];
  for (const asset of assets) {
    if (asset.mediaType !== row.mediaType) {
      return { error: { status: 400, code: "MEDIA_COLLECT_MEDIA_TYPE", message: `产物媒体类型 ${asset.mediaType} 与任务 ${row.mediaType} 不一致` } };
    }
    const extension = asset.path.split(".").pop()?.toLowerCase() ?? "";
    if (!productExtensions[row.mediaType].includes(extension)) {
      return { error: { status: 400, code: "MEDIA_COLLECT_MEDIA_TYPE", message: `产物扩展名 .${extension} 不属于 ${row.mediaType} 类型` } };
    }
    let resolved: { path: string };
    try {
      resolved = await resolveWorkspacePath(row.workspace, asset.path);
    } catch (error) {
      return { error: { status: 400, code: "MEDIA_COLLECT_INVALID_PATH", message: errorMessageOf(error) } };
    }
    const info = await lstat(resolved.path).catch(() => null);
    if (!info?.isFile()) {
      return { error: { status: 400, code: "MEDIA_COLLECT_INVALID_PATH", message: `产物 ${asset.path} 不存在或不是普通文件` } };
    }
    if (row.mediaType !== "image") {
      const probe = await probeMedia(resolved.path, row.mediaType);
      if (probe.available && !probe.degraded && !probe.hasStream) {
        return { error: { status: 400, code: "MEDIA_COLLECT_MEDIA_TYPE", message: `产物 ${asset.path} 缺少${row.mediaType === "video" ? "视频" : "音频"}流` } };
      }
      if (probe.degraded) warnings.push(`产物 ${asset.path} 探测降级，已放行但请人工确认`);
    }
    collected.push({
      path: relative(row.workspace, resolved.path).replace(/\\/g, "/"),
      // ACT: 历史音频任务读出的 mediaType 可能是 audio（见 StoredMediaType），webm 的 mime 要按行类型区分。
      mimeType: (row.mediaType as StoredMediaType) === "audio" && extension === "webm" ? "audio/webm" : mimeTypes[extension] ?? "application/octet-stream",
      mediaType: row.mediaType,
    });
  }
  const result: MediaCollectResult = { taskId: input.taskId, status: "succeeded", assets: collected, warnings };
  const updated = database.run("UPDATE mediaTasks SET status = 'succeeded', submitState = 'providerTerminal', result = ?, error = NULL, failureType = 'unknown', collectRecord = ?, completedAt = ?, updatedAt = ? WHERE id = ? AND status = ?",
    [JSON.stringify(collected), JSON.stringify({ result, collectedAt: now }), now, now, input.taskId, row.status]);
  if (!updated.changes) {
    // 并发下另一请求先完成：按其幂等记录返回，不再重复写产物。
    const concurrent = readCollectRecord(database, input.taskId);
    if (concurrent) return { result: concurrent };
    return { error: { status: 409, code: "MEDIA_COLLECT_NOT_UNKNOWN", message: "任务已被其他请求认领或状态已变化，请刷新后重试" } };
  }
  emitTaskSettled(database, input.taskId, "succeeded");
  return { result };
}

export type MediaTaskQueryOutcome =
  | { ok: true; status: MediaTaskStatus; result?: GeneratedMedia[]; error?: string; providerJobId: string; polled: boolean }
  | { ok: false; status: number; code: string; message: string };

/**
 * ACT: 有句柄的历史 unknown/canceled 只查询入口：按原供应商句柄查询一次并结算终态，绝不转 submit。
 * 无句柄不明保持 unknown，返回明确错误；任何分支都不调用 generate*。
 */
export async function queryMediaTask(id: string, options: { workspace?: string } = {}): Promise<MediaTaskQueryOutcome> {
  const database = getDb(false);
  const row = database.query("SELECT id, workspace, mediaType, status, request, result, error, providerJobId, submittedAt FROM mediaTasks WHERE id = ?").get(id) as {
    id: string; workspace: string; mediaType: StoredMediaType; status: MediaTaskStatus; request: string; result: string | null; error: string | null;
    providerJobId: string | null; submittedAt: number | null;
  } | null;
  if (!row || (options.workspace && row.workspace !== options.workspace)) {
    return { ok: false, status: 404, code: "MEDIA_QUERY_NOT_FOUND", message: "任务不存在或不属于当前工作区" };
  }
  if (row.status === "succeeded" || row.status === "failed") {
    let result: GeneratedMedia[] | undefined;
    if (typeof row.result === "string") { try { result = JSON.parse(row.result) as GeneratedMedia[]; } catch { result = undefined; } }
    // ACT: 已明确失败的账本原因必须随查询回执返回，任务中心与对话才能显示可见原因而不是空的失败状态。
    return { ok: true, status: row.status, ...(result ? { result } : {}), ...(row.error ? { error: row.error } : {}), providerJobId: row.providerJobId ?? "", polled: false };
  }
  if (!row.providerJobId) {
    return {
      ok: false, status: 409, code: "MEDIA_QUERY_NO_HANDLE",
      message: "该任务没有供应商句柄，无法只读查询；请到供应商后台核对后按用户确认的产物认领，不要自动重投",
    };
  }
  if (row.mediaType === "audio") {
    return { ok: false, status: 409, code: "MEDIA_QUERY_UNSUPPORTED", message: "历史音频任务无法继续查询，请人工核对" };
  }
  let request: MediaGenerationRequest;
  try { request = JSON.parse(row.request) as MediaGenerationRequest; } catch {
    return { ok: false, status: 409, code: "MEDIA_QUERY_BAD_SNAPSHOT", message: "任务请求快照损坏，无法安全查询" };
  }
  if (!request.providerId || !request.modelId) {
    return { ok: false, status: 409, code: "MEDIA_QUERY_BAD_SNAPSHOT", message: "任务缺少供应商或模型快照，无法安全查询" };
  }
  const now = Date.now();
  let result: Awaited<ReturnType<typeof pollMediaJob>>;
  try {
    result = await pollMediaJob(row.workspace, row.mediaType as MediaType, {
      providerId: request.providerId, modelId: request.modelId, providerJobId: row.providerJobId,
    }, request, request.outputDirectory);
  } catch (error) {
    // ACT: 查询失败绝不能降级为新提交；保留原状态与句柄，返回可重试原因。
    return { ok: false, status: 503, code: "MEDIA_QUERY_FAILED", message: errorMessageOf(error) };
  }
  if (result.status === "succeeded") {
    const updated = database.run("UPDATE mediaTasks SET status = 'succeeded', submitState = 'providerTerminal', result = ?, error = NULL, failureType = 'unknown', completedAt = ?, updatedAt = ? WHERE id = ? AND status IN ('unknown', 'canceled', 'pending', 'running')",
      [JSON.stringify(result.result), now, now, row.id]);
    if (updated.changes) emitTaskSettled(database, row.id);
    return { ok: true, status: "succeeded", result: result.result, providerJobId: row.providerJobId, polled: true };
  }
  if (result.status === "failed") {
    const failureType = classifyFailure(new Error(result.error));
    const updated = database.run("UPDATE mediaTasks SET status = 'failed', submitState = 'providerTerminal', error = ?, failureType = ?, completedAt = ?, updatedAt = ? WHERE id = ? AND status IN ('unknown', 'canceled', 'pending', 'running')",
      [result.error, failureType, now, now, row.id]);
    if (updated.changes) emitTaskSettled(database, row.id);
    return { ok: true, status: "failed", error: result.error, providerJobId: row.providerJobId, polled: true };
  }
  // pending/started/attempt_failed：保持原状态（unknown 仍是 unknown），只更新查看时间与查询计数。
  database.run("UPDATE mediaTasks SET pollCount = pollCount + 1, lastPollAt = ?, updatedAt = ? WHERE id = ? AND status IN ('unknown', 'canceled', 'pending', 'running')", [now, now, row.id]);
  return {
    ok: true, status: row.status, providerJobId: row.providerJobId, polled: true,
    ...(result.error ? { error: result.error } : {}),
  };
}
