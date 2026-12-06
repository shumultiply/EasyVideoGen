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
import { isWithin, resolveWorkspacePath } from "@/utils/workspace/files";

type MediaType = "image" | "video";
// ACT: 生成入口已不接受音频；历史音频任务仍要能在任务中心查询与认领产物，任务表读出的类型单独保留 audio。
type StoredMediaType = MediaType | "audio";
type MediaTaskStatus = "pending" | "running" | "unknown" | "succeeded" | "failed" | "canceled";
type MediaTaskOrigin = "node" | "tool" | "api";
export type UnknownTaskReason = "submit_unconfirmed" | "restart_without_handle" | "poll_exhausted" | "lifetime_exceeded";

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
  modelType?: string;
  origin: MediaTaskOrigin;
  sessionFile?: string;
  recovered: boolean;
  failureType: TaskFailureType;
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
  /** 显式绕过已成功结果缓存；仍复用同键的 pending/running 任务。 */
  force?: boolean;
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
};

const settledListeners = new Set<(event: MediaTaskSettledEvent) => void>();

function failureMessageOf(message: string, type: TaskFailureType) {
  return `${failureAdviceOf(type)}（原始错误：${message.trim()}）`;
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
  const event: MediaTaskSettledEvent = {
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
    result: typeof row.result === "string" ? JSON.parse(row.result) as GeneratedMedia[] : undefined,
  };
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
// ACT: 连续可重试错误达到上限即失败；同时在进程重启后仍用任务创建时间兜底（默认 2 小时），避免永久轮询。
const jobPollMaxAttempts = Math.max(1, Number(process.env.EASYVIDEOGEN_MEDIA_JOB_MAX_ATTEMPTS) || 10);
const jobMaxLifetime = Math.max(60000, Number(process.env.EASYVIDEOGEN_MEDIA_JOB_MAX_LIFETIME_MS) || 2 * 60 * 60 * 1000);

type JobRow = { id: string; workspace: string; mediaType: StoredMediaType; request: string; providerJobId: string; createdAt: number };
const jobAttempts = new Map<string, number>();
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
  quotedPrice REAL,
  chargedPrice REAL,
  currency TEXT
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
  ["quotedPrice", "REAL"],
  ["chargedPrice", "REAL"],
  ["currency", "TEXT"],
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
  // 唯一约束只覆盖活动任务；force 允许同键任务在此前成功后再生成。
  database.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_mediaTasks_idempotencyActive ON mediaTasks(idempotencyKey) WHERE idempotencyKey IS NOT NULL AND status IN ('pending', 'running')");
  database.run("CREATE INDEX IF NOT EXISTS idx_mediaTasks_idempotencyLookup ON mediaTasks(workspace, mediaType, idempotencyKey, status, createdAt DESC) WHERE idempotencyKey IS NOT NULL");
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

function getDb(triggerRecovery = true) {
  let database: Database;
  try {
    database = getEasyVideoGenDatabase();
    if (tablesReadyFor !== database) setupMediaTaskTables(database);
  } catch (error) {
    // ACT: 数据库文件损坏时改名备份后重建一次，避免媒体任务接口永久 500；旧文件留作人工排查，历史任务记录随之清空（任务本身幂等可重放）。
    console.error("媒体任务数据库打不开，改名备份后重建：", error);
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

// ACT: 供应商对开单并发/每分钟请求有限额，超限返回 HTTP 429（未受理、不计费）。原实现直接判失败，
// 用户看到“调用频繁”却要手动重交；这里按 2s、4s 退避重试同一任务，不新建任务也不改变任务 ID。
function isRateLimitError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /\bhttp\s*429\b|rate.?limit|too many requests|调用频繁|请求过于频繁/i.test(message);
}

function waitBeforeRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function runMediaTask(id: string, cwd: string, mediaType: MediaType, request: MediaGenerationRequest) {
  const database = getDb();
  const controller = new AbortController();
  controllers.set(id, controller);
  try {
    for (let attempt = 1; ; attempt++) {
      let releaseSlot: (() => void) | undefined;
      try {
        // ACT: 全局并发闸门只覆盖启动阶段，拿到供应商句柄后即释放；排队期间保持 pending，取消会立即退出队列。
        releaseSlot = await acquireMediaSlot(controller.signal);
        // ACT: 同时记录首次提交给供应商的时刻；取消后据此区分「排队中取消」与「在途取消（可能仍计费）」。
        const runningUpdate = database.run("UPDATE mediaTasks SET status = 'running', submittedAt = COALESCE(submittedAt, ?), updatedAt = ? WHERE id = ? AND status <> 'canceled'", [Date.now(), Date.now(), id]);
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
          const now = Date.now();
          const updated = database.run("UPDATE mediaTasks SET status = 'running', providerJobId = ?, modelType = ?, updatedAt = ? WHERE id = ? AND status <> 'canceled'",
            [started.providerJobId, started.modelId, now, id]);
          if (updated.changes) startJobPoller();
          return;
        }
        const now = Date.now();
        const settled = database.run("UPDATE mediaTasks SET status = 'succeeded', result = ?, error = NULL, failureType = 'unknown', completedAt = ?, updatedAt = ? WHERE id = ? AND status <> 'canceled'",
          [JSON.stringify(started.result), now, now, id]);
        if (settled.changes) emitTaskSettled(database, id);
        return;
      } catch (error) {
        if (attempt < rateLimitAttempts && !controller.signal.aborted && isRateLimitError(error)) {
          await waitBeforeRetry(attempt * 2000, controller.signal);
          continue;
        }
        throw error;
      } finally {
        releaseSlot?.();
      }
    }
  } catch (error) {
    // 已被取消的任务保留 canceled 状态与取消原因，不覆盖为失败；失败分类统一走 classifyFailure。
    const message = error instanceof Error ? error.message : String(error);
    const failureType = classifyFailure(error);
    const now = Date.now();
    // ACT: 提交请求超时/连接中断且本地没有 providerJobId 时，供应商可能已受理并计费；
    // 转 unknown 等人工核对，不自动重投。明确 4xx/参数错误仍走 failed。
    if ((failureType === "timeout" || failureType === "networkError")) {
      const unknown = database.run("UPDATE mediaTasks SET status = 'unknown', unknownReason = 'submit_unconfirmed', error = ?, failureType = 'unknown', updatedAt = ? WHERE id = ? AND providerJobId IS NULL AND status IN ('pending', 'running')",
        [message, now, id]);
      if (unknown.changes) {
        emitTaskSettled(database, id, "unknown");
        return;
      }
    }
    const failureMessage = failureMessageOf(message, failureType);
    database.run(`UPDATE mediaTasks SET
      status = CASE WHEN status = 'canceled' THEN status ELSE 'failed' END,
      error = CASE WHEN status = 'canceled' THEN error ELSE ? END,
      failureType = CASE WHEN status = 'canceled' THEN failureType ELSE ? END,
      completedAt = CASE WHEN status = 'canceled' THEN completedAt ELSE ? END,
      updatedAt = ? WHERE id = ?`, [failureMessage, failureType, now, now, id]);
    emitTaskSettled(database, id, "failed");
  } finally {
    controllers.delete(id);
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
    console.warn("媒体任务缓存结果无法解析，已按新任务处理：", error instanceof Error ? error.message : String(error));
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

export function submitMediaTask(cwd: string, mediaType: MediaType, request: MediaGenerationRequest, options: MediaTaskSubmitOptions = {}): MediaTaskSubmission {
  const database = getDb();
  // ACT: 落库请求快照带上解析后的 providerId/modelId；重启续轮询无需再依赖当时的设置偏好。
  const resolved = resolveMediaRequest(request, mediaType as MediaType);
  // ACT: 视频任务快照必须带真实 adapter；旧任务或直接调用缺适配器时在计费前拒绝，重启后也不再重猜协议。
  if (mediaType === "video" && !resolved.adapter) {
    throw Object.assign(new Error("视频模型未登记版本化 adapter，已拒绝创建计费任务；请更新供应商适配文件"), { status: 400 });
  }
  // ACT: 哈希完整规范化请求，免维护参数白名单；新增参数、时长与引用变化都会自然改变任务键。
  const idempotencyKey = createHash("sha256").update(stableStringify({ workspace: cwd, mediaType, request: resolved })).digest("hex");
  const activeTask = database.query("SELECT id FROM mediaTasks WHERE workspace = ? AND mediaType = ? AND idempotencyKey = ? AND status IN ('pending', 'running') ORDER BY createdAt LIMIT 1")
    .get(cwd, mediaType, idempotencyKey) as { id: string } | null;
  if (activeTask) return { id: activeTask.id };
  if (!options.force) {
    const cachedTask = database.query("SELECT id, result FROM mediaTasks WHERE workspace = ? AND mediaType = ? AND idempotencyKey = ? AND status = 'succeeded' ORDER BY createdAt DESC, rowid DESC LIMIT 1")
      .get(cwd, mediaType, idempotencyKey) as { id: string; result: string | null } | null;
    const cached = readCachedResult(cachedTask?.result);
    if (cachedTask && cached && cachedResultFilesExist(cwd, cached)) return { id: cachedTask.id, cacheHit: true, result: cached };
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  const modelType = options.modelType ?? resolved.modelId;
  const shotId = shotIdFromRequest(JSON.stringify(resolved));
  try {
    database.run("INSERT INTO mediaTasks (id, workspace, mediaType, status, request, idempotencyKey, modelType, origin, sessionFile, createdAt, updatedAt, shotId, quantity, quotedPrice, chargedPrice, currency) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL)",
      [id, cwd, mediaType, JSON.stringify(resolved), idempotencyKey, modelType, options.origin ?? "node", options.sessionFile ?? null, now, now, shotId]);
  } catch (error) {
    const concurrentTask = database.query("SELECT id FROM mediaTasks WHERE workspace = ? AND mediaType = ? AND idempotencyKey = ? AND status IN ('pending', 'running') ORDER BY createdAt LIMIT 1")
      .get(cwd, mediaType, idempotencyKey) as { id: string } | null;
    if (concurrentTask) return { id: concurrentTask.id };
    throw error;
  }
  const started: MediaTaskStartedEvent = { id, workspace: cwd, mediaType, status: "pending", modelType, origin: options.origin ?? "node", sessionFile: options.sessionFile, recovered: false, ...(shotId ? { shotId } : {}) };
  for (const listener of startedListeners) {
    try { listener(started); }
    catch (error) { console.warn("媒体任务开始事件订阅者异常：", error); }
  }
  void runMediaTask(id, cwd, mediaType, resolved).catch(error => console.error("媒体任务执行失败：", error));
  return { id };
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

// ACT: 重启只做一次性 sweep：无 providerJobId 的 pending/running 无法确认是否已提交，
// 统一转 unknown 等人工 collect；不自动扫描目录认领产物（契约禁止猜测产物），有句柄的任务由 initializeMediaTasks 续轮询。
async function recoverMediaTasks(database: Database, recoveryStart: number) {
  const now = Date.now();
  database.run("UPDATE mediaTasks SET recovered = 1, updatedAt = ? WHERE status IN ('pending', 'running') AND createdAt < ?", [now, recoveryStart]);
  database.run("UPDATE mediaTasks SET status = 'unknown', unknownReason = 'restart_without_handle', updatedAt = ? WHERE status IN ('pending', 'running') AND providerJobId IS NULL AND createdAt < ?", [now, recoveryStart]);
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
    error = CASE WHEN status = 'canceled' THEN error ELSE ? END,
    failureType = CASE WHEN status = 'canceled' THEN failureType ELSE ? END,
    completedAt = CASE WHEN status = 'canceled' THEN completedAt ELSE ? END,
    updatedAt = ? WHERE id = ?`, [failureMessage, type, now, now, id]);
  emitTaskSettled(getDb(false), id, "failed");
  jobAttempts.delete(id);
}

function markJobUnknown(id: string, message: string, reason: UnknownTaskReason) {
  const now = Date.now();
  const updated = getDb(false).run("UPDATE mediaTasks SET status = 'unknown', unknownReason = ?, error = ?, failureType = 'unknown', updatedAt = ? WHERE id = ? AND status IN ('pending', 'running')",
    [reason, message, now, id]);
  if (updated.changes) emitTaskSettled(getDb(false), id, "unknown");
  jobAttempts.delete(id);
}

async function pollJobRow(row: JobRow) {
  if (activeJobs.has(row.id) || controllers.has(row.id)) return;
  activeJobs.add(row.id);
  const controller = new AbortController();
  controllers.set(row.id, controller);
  try {
    const request = JSON.parse(row.request) as MediaGenerationRequest;
    if (!request.providerId || !request.modelId) {
      // ACT: 供应商快照落库之前创建的旧任务没有 providerId/modelId，无法安全重建查询上下文；直接失败而不是猜测供应商。
      markJobFailed(row.id, "任务缺少供应商或模型快照，无法恢复轮询，请重新提交", "invalidParams");
      return;
    }
    // ACT: 创建时间兜底先于状态分支，pending/started 等供应商侧不返回终态的任务同样会超时；避免每 5 秒无限轮询。
    if (Date.now() - row.createdAt >= jobMaxLifetime) {
      markJobUnknown(row.id, "任务轮询超过最长生命周期，已转入状态不明；请核对供应商记录后认领产物", "lifetime_exceeded");
      return;
    }
    // ACT: 历史音频任务没有可用供应商适配，直接失败，不再猜测协议继续轮询。
    if (row.mediaType === "audio") {
      markJobFailed(row.id, "音频生成能力已移除，历史音频任务无法继续轮询，请核对供应商记录后认领产物", "invalidParams");
      return;
    }
    const result = await pollMediaJob(row.workspace, row.mediaType as MediaType, {
      providerId: request.providerId, modelId: request.modelId, providerJobId: row.providerJobId,
    }, request, request.outputDirectory, controller.signal);
    const now = Date.now();
    if (result.status === "succeeded") {
      const settled = getDb(false).run("UPDATE mediaTasks SET status = 'succeeded', result = ?, error = NULL, failureType = 'unknown', completedAt = ?, updatedAt = ? WHERE id = ? AND status <> 'canceled'",
        [JSON.stringify(result.result), now, now, row.id]);
      if (settled.changes) emitTaskSettled(getDb(false), row.id);
      jobAttempts.delete(row.id);
      return;
    }
    if (result.status === "failed") {
      markJobFailed(row.id, result.error, "providerError");
      return;
    }
    if (result.status === "attempt_failed") {
      const attempts = (jobAttempts.get(row.id) ?? 0) + 1;
      jobAttempts.set(row.id, attempts);
      const lifetimeExceeded = now - row.createdAt >= jobMaxLifetime;
      if (attempts >= jobPollMaxAttempts || lifetimeExceeded) {
        markJobUnknown(row.id, result.error?.trim() || "供应商任务多次查询失败，已转入状态不明；请核对供应商记录后认领产物",
          lifetimeExceeded ? "lifetime_exceeded" : "poll_exhausted");
        return;
      }
    }
    getDb(false).run("UPDATE mediaTasks SET updatedAt = ? WHERE id = ? AND status <> 'canceled'", [now, row.id]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (classifyFailure(error) === "quality") {
      markJobFailed(row.id, message, "quality");
      return;
    }
    const attempts = (jobAttempts.get(row.id) ?? 0) + 1;
    jobAttempts.set(row.id, attempts);
    const lifetimeExceeded = Date.now() - row.createdAt >= jobMaxLifetime;
    if (attempts >= jobPollMaxAttempts || lifetimeExceeded) {
      markJobUnknown(row.id, message, lifetimeExceeded ? "lifetime_exceeded" : "poll_exhausted");
      return;
    }
    // ACT: 查询异常按可重试处理；保留任务状态，等待下一轮 interval，避免一次网络抖动判死。
    getDb(false).run("UPDATE mediaTasks SET updatedAt = ? WHERE id = ? AND status <> 'canceled'", [Date.now(), row.id]);
  } finally {
    controllers.delete(row.id);
    activeJobs.delete(row.id);
  }
}

async function pollProviderJobs() {
  if (jobScanRunning) return;
  jobScanRunning = true;
  try {
    const rows = getDb(false)
      .query("SELECT id, workspace, mediaType, request, providerJobId, createdAt FROM mediaTasks WHERE providerJobId IS NOT NULL AND status IN ('pending', 'running') ORDER BY updatedAt")
      .all() as JobRow[];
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
  // ACT: 与 initializeExportTasks 同一启动钩子，一次性 sweep：无供应商句柄的在途任务无法确认是否已提交，
  // 转 unknown 等人工核对；只在本进程启动阶段执行，之后新建/在途任务不会再被扫到。
  database.run("UPDATE mediaTasks SET recovered = 1, updatedAt = ? WHERE status IN ('pending', 'running')", [now]);
  const swept = database.run("UPDATE mediaTasks SET status = 'unknown', unknownReason = 'restart_without_handle', updatedAt = ? WHERE status IN ('pending', 'running') AND providerJobId IS NULL", [now]);
  if (swept.changes) console.log(`[媒体任务] 重启扫描将 ${swept.changes} 个无句柄任务转入状态不明`);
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
    modelType: typeof row.modelType === "string" ? row.modelType : undefined,
    origin: normalizeOrigin(row.origin),
    sessionFile: typeof row.sessionFile === "string" ? row.sessionFile : undefined,
    recovered: row.recovered === 1,
    failureType: isTaskFailureType(row.failureType) ? row.failureType : "unknown",
    createdAt: row.createdAt as number,
    updatedAt: row.updatedAt as number,
    completedAt: typeof row.completedAt === "number" ? row.completedAt : undefined,
  };
}

export function bindMediaTaskOwner(id: string, sessionFile: string) {
  const result = getDb().run("UPDATE mediaTasks SET sessionFile = ? WHERE id = ? AND (sessionFile IS NULL OR sessionFile = ?)", [sessionFile, id, sessionFile]);
  return result.changes > 0;
}

export function getMediaTask(id: string): MediaTask | null {
  const row = getDb().query("SELECT id, mediaType, status, request, result, error, providerJobId, modelType, origin, sessionFile, recovered, failureType, createdAt, updatedAt, completedAt, shotId, quantity FROM mediaTasks WHERE id = ?")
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
  const rows = getDb().query("SELECT id, mediaType, status, modelType, origin, shotId, quantity, result, request, error, createdAt, updatedAt, completedAt FROM mediaTasks WHERE workspace = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?")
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
      createdAt: row.createdAt as number,
      updatedAt: row.updatedAt as number,
      ...(typeof row.completedAt === "number" ? { completedAt: row.completedAt } : {}),
    };
  });
}

/** 重试：取回提交时的请求快照；只允许失败/已取消任务，额度仍由调用方过条数门。 */
export function getMediaTaskRecord(id: string, workspace: string) {
  const row = getDb().query("SELECT mediaType, status, request, origin, sessionFile FROM mediaTasks WHERE id = ? AND workspace = ?")
    .get(id, workspace) as { mediaType: MediaType; status: MediaTaskStatus; request: string; origin: unknown; sessionFile: string | null } | null;
  if (!row) return null;
  let request: MediaGenerationRequest | null = null;
  try { request = JSON.parse(row.request) as MediaGenerationRequest; } catch { request = null; }
  return {
    mediaType: row.mediaType,
    status: row.status,
    request,
    origin: normalizeOrigin(row.origin),
    sessionFile: row.sessionFile ?? undefined,
  };
}

export function getMediaTaskBudgetCounts(workspace: string) {
  const database = getDb();
  const rows = database.query("SELECT status, COALESCE(SUM(quantity), 0) AS quantity FROM mediaTasks WHERE workspace = ? GROUP BY status")
    .all(workspace) as { status: MediaTaskStatus; quantity: number }[];
  // ACT: canceled 任务区分「排队中取消」（未提交供应商）与「在途取消」；后者供应商可能仍计费，单列。
  const committedQuantity = rows.filter(row => row.status !== "unknown" && row.status !== "canceled").reduce((total, row) => total + row.quantity, 0);
  const unknownQuantity = rows.find(row => row.status === "unknown")?.quantity ?? 0;
  const canceledQuantity = (database.query("SELECT COALESCE(SUM(quantity), 0) AS quantity FROM mediaTasks WHERE workspace = ? AND status = 'canceled' AND submittedAt IS NOT NULL")
    .get(workspace) as { quantity: number }).quantity;
  const byShot = database.query("SELECT shotId, COALESCE(SUM(quantity), 0) AS quantity FROM mediaTasks WHERE workspace = ? AND shotId IS NOT NULL AND status != 'canceled' GROUP BY shotId")
    .all(workspace) as { shotId: string; quantity: number }[];
  return { committedQuantity, unknownQuantity, canceledQuantity, byShot };
}

export function getMediaTaskReceipt(workspace: string, sessionFile: string, since: number) {
  const rows = getDb().query("SELECT shotId, COALESCE(SUM(quantity), 0) AS quantity FROM mediaTasks WHERE workspace = ? AND sessionFile = ? AND createdAt >= ? GROUP BY shotId ORDER BY shotId")
    .all(workspace, sessionFile, since) as { shotId: string | null; quantity: number }[];
  return {
    totalQuantity: rows.reduce((total, row) => total + row.quantity, 0),
    byShotId: rows.map(row => ({ shotId: row.shotId, quantity: row.quantity })),
  };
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
    let request: Record<string, unknown> = {};
    if (typeof row.request === "string") {
      try { request = JSON.parse(row.request) as Record<string, unknown>; } catch { request = {}; }
    }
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

export function cancelMediaTask(id: string): boolean {
  const now = Date.now();
  const error = Object.assign(new Error(t`任务已取消`), { name: "AbortError" });
  const result = getDb().run("UPDATE mediaTasks SET status = 'canceled', error = ?, failureType = ?, completedAt = ?, updatedAt = ? WHERE id = ? AND status IN ('pending', 'running')",
    [error.message, classifyFailure(error), now, now, id]);
  if (!result.changes) return false;
  emitTaskSettled(getDb(false), id, "canceled");
  controllers.get(id)?.abort();
  // ACT: 已返回句柄的任务没有统一取消端点，这里只停止宿主轮询；供应商侧任务可能继续执行并计费。
  return true;
}

/** Agent 直连生成也复用持久任务；等待只订阅终态，不持有供应商句柄的局部副本。 */
export async function waitForMediaTask(id: string, signal?: AbortSignal): Promise<GeneratedMedia[]> {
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
        reject(new Error(task.error || (task.status === "canceled" ? "任务已取消" : "任务状态不明，请在任务中心核对供应商记录后认领产物")));
      }
    };
    const abort = () => {
      if (done) return;
      // ACT: 必须先封口再取消任务；cancelMediaTask 会同步派发 canceled 终态，
      // 否则订阅回调会抢先用“任务已取消”覆盖真实的本地停止原因。
      done = true;
      cleanup();
      try { cancelMediaTask(id); }
      finally { reject(signal?.reason ?? new Error("任务已取消")); }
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

export type UnknownTaskAudit = {
  taskId: string;
  shotId?: string;
  workspace: string;
  mediaType: MediaType;
  providerId?: string;
  modelType?: string;
  providerJobId?: string;
  outputDirectory?: string;
  requestedAt: number;
  lastPollAt?: number;
  reason: UnknownTaskReason;
  origin: MediaTaskOrigin;
  sessionFile?: string;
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
    console.warn("认领记录无法解析，按未认领处理：", error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/** 只读列出 unknown 任务，不修改状态、不调用供应商。 */
export function auditUnknownMediaTasks(workspace: string): UnknownTaskAudit[] {
  const rows = getDb(false)
    .query("SELECT id, workspace, mediaType, request, providerJobId, modelType, origin, sessionFile, createdAt, updatedAt, unknownReason FROM mediaTasks WHERE workspace = ? AND status = 'unknown' ORDER BY createdAt DESC")
    .all(workspace) as Record<string, unknown>[];
  return rows.map(row => {
    let request: Partial<MediaGenerationRequest> = {};
    try {
      request = JSON.parse(String(row.request)) as Partial<MediaGenerationRequest>;
    } catch (error) {
      console.warn("任务请求 JSON 损坏，audit 已省略请求字段：", error instanceof Error ? error.message : String(error));
    }
    return {
      taskId: row.id as string,
      ...(typeof request.shotId === "string" && request.shotId.trim() ? { shotId: request.shotId.trim() } : {}),
      workspace: row.workspace as string,
      mediaType: row.mediaType as MediaType,
      providerId: typeof request.providerId === "string" ? request.providerId : undefined,
      modelType: typeof row.modelType === "string" ? row.modelType : undefined,
      providerJobId: typeof row.providerJobId === "string" ? row.providerJobId : undefined,
      outputDirectory: typeof request.outputDirectory === "string" ? request.outputDirectory : undefined,
      requestedAt: row.createdAt as number,
      lastPollAt: row.updatedAt as number,
      reason: isUnknownTaskReason(row.unknownReason) ? row.unknownReason : "restart_without_handle",
      origin: normalizeOrigin(row.origin),
      sessionFile: typeof row.sessionFile === "string" ? row.sessionFile : undefined,
    };
  });
}

/** 认领不重投。只把用户确认的产物写回任务，绝不调用 generate*。 */
export async function collectMediaTask(input: MediaCollectInput): Promise<MediaCollectOutcome> {
  const database = getDb(false);
  const row = database.query("SELECT id, workspace, mediaType, status FROM mediaTasks WHERE id = ?").get(input.taskId) as
    { id: string; workspace: string; mediaType: StoredMediaType; status: MediaTaskStatus } | null;
  if (!row) return { error: { status: 404, code: "MEDIA_COLLECT_NOT_FOUND", message: "任务不存在" } };
  // 幂等判定先于状态判定：collect 造成的终态直接返回上次结果。
  const stored = readCollectRecord(database, input.taskId);
  if (stored) return { result: stored };
  if (row.status !== "unknown") {
    return { error: { status: 409, code: "MEDIA_COLLECT_NOT_UNKNOWN", message: "任务当前状态不是状态不明，无法认领" } };
  }
  const now = Date.now();
  if (input.absent === true) {
    const result: MediaCollectResult = { taskId: input.taskId, status: "failed", assets: [], warnings: [] };
    database.run("UPDATE mediaTasks SET status = 'failed', error = ?, failureType = 'unknown', collectRecord = ?, completedAt = ?, updatedAt = ? WHERE id = ? AND status = 'unknown'",
      ["用户在供应商侧确认无产物", JSON.stringify({ result, collectedAt: now }), now, now, input.taskId]);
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
      return { error: { status: 400, code: "MEDIA_COLLECT_INVALID_PATH", message: error instanceof Error ? error.message : String(error) } };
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
  const updated = database.run("UPDATE mediaTasks SET status = 'succeeded', result = ?, error = NULL, failureType = 'unknown', collectRecord = ?, completedAt = ?, updatedAt = ? WHERE id = ? AND status = 'unknown'",
    [JSON.stringify(collected), JSON.stringify({ result, collectedAt: now }), now, now, input.taskId]);
  if (!updated.changes) {
    // 并发下另一请求先完成：按其幂等记录返回，不再重复写产物。
    const concurrent = readCollectRecord(database, input.taskId);
    if (concurrent) return { result: concurrent };
    return { error: { status: 409, code: "MEDIA_COLLECT_NOT_UNKNOWN", message: "任务已被其他请求认领或状态已变化，请刷新后重试" } };
  }
  emitTaskSettled(database, input.taskId, "succeeded");
  return { result };
}
