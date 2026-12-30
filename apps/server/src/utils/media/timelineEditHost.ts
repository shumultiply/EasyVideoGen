import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { mkdir, readFile, writeAtomic } from "@easyvideogen/file";
import {
  canvasTimelineDocumentPath,
  canvasTimelineKey,
  createEmptyTimeline,
  deserializeTimeline,
  diffTimeline,
  emptyCanvasTimelineDocument,
  migrateTimeline,
  normalizeCanvasPath,
  normalizeTimeline,
  planTimelineEdits,
  previewResultFromPlan,
  readCanvasTimelineDocument,
  serializeCanvasTimelineDocument,
  timelineCommandDigest,
  timelinePreviewTtlMs,
  type CanvasTimelineDocument,
  type Timeline,
  type TimelineDiff,
  type TimelineEditCommand,
  type TimelineEditResult,
  type TimelinePreviewResult,
  type TimelineTransactionReceipt,
} from "@easyvideogen/node-shared/timeline";
import { lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";

/**
 * 无界面时间轴宿主：没有活动 Web 写权威时，服务端直接基于已保存文档执行同一套共享编辑规则。
 *
 * 边界：
 * - 读取、批量预览、批量应用、撤销/重做自己最近事务都走这里；规则来自 nodeShared，不复制落位/裁剪/字幕逻辑。
 * - 写入在现有工作区文件锁内比较整份文档 revision 再 CAS；冲突返回 409，不覆盖他人写入。
 * - 迁移工程首次写回前备份原始字节；备份失败不写回。
 * - 撤销历史按画布落在工作区内部记录 `.agent/timeline/history/`，重启后仍可撤销/重做；只在宿主自己的写入账本内追加，
 *   不另建事件溯源。历史文件原子写、权限 0600；快照保存事务前后两份时间轴，因为共享契约没有可逆补丁。
 * - 真正的编辑授权、素材采用门、导出与制作记录仍由 Agent 工具/既有服务负责。
 */

export class TimelineEditHostError extends Error {
  readonly status: number;
  readonly code: string;
  readonly data?: Record<string, unknown>;

  constructor(message: string, code: string, status = 409, data?: Record<string, unknown>) {
    super(message);
    this.name = "TimelineEditHostError";
    this.status = status;
    this.code = code;
    if (data) this.data = { code, ...data };
  }
}

function conflict(message: string, data?: Record<string, unknown>) {
  return new TimelineEditHostError(message, "TIMELINE_EDIT_CONFLICT", 409, data);
}

function invalidDocument(message: string) {
  return new TimelineEditHostError(message, "TIMELINE_DOCUMENT_INVALID", 409);
}

interface DocumentState {
  path: string;
  bytes?: Buffer;
  revision: string;
  document: CanvasTimelineDocument;
}

export interface HeadlessTimelineSnapshot {
  canvasPath: string;
  timeline: Timeline;
  status: "loaded" | "missing";
  revision: string;
  migration?: {
    migratedFrom: number;
    lossy: { clipId?: string; field: "text"; originalLength: number; keptLength: number }[];
  };
}

function documentRevision(bytes: Buffer | undefined) {
  return bytes ? createHash("sha256").update(bytes).digest("hex") : "";
}

function parseDocument(bytes: Buffer): CanvasTimelineDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalidDocument("时间轴画布归属文件不是合法 JSON，不能无界面修改");
  }
  const document = readCanvasTimelineDocument(parsed);
  if (!document) throw invalidDocument("时间轴画布归属文件格式无效，不能无界面修改");
  return document;
}

async function readDocumentState(cwd: string): Promise<DocumentState> {
  const { path } = await resolveWorkspacePath(cwd, canvasTimelineDocumentPath, true);
  const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (!bytes) {
    return { path, revision: "", document: emptyCanvasTimelineDocument() };
  }
  return { path, bytes, revision: documentRevision(bytes), document: parseDocument(bytes) };
}

function timelineFromEntry(value: unknown): { timeline: Timeline; migration?: HeadlessTimelineSnapshot["migration"] } {
  const migration = migrateTimeline(value);
  if (migration.readOnly) throw invalidDocument("时间轴版本高于当前契约，只能只读打开，不能无界面修改");
  const timeline = deserializeTimeline(JSON.stringify(migration.value));
  return {
    timeline,
    // ACT: 只有旧格式（1→2）或实际截断才提示备份；2→3 只是新增可选字段。
    ...(migration.migratedFrom !== undefined && (migration.migratedFrom < 2 || (migration.lossy?.length ?? 0) > 0)
      ? { migration: { migratedFrom: migration.migratedFrom, lossy: migration.lossy ?? [] } }
      : {}),
  };
}

/** 读取指定画布的已保存文档；无界面路径不读任何 Web 草稿。 */
export async function readHeadlessTimeline(cwd: string, canvasPath: string): Promise<HeadlessTimelineSnapshot> {
  const state = await readDocumentState(cwd);
  const key = canvasTimelineKey(state.document, canvasPath);
  if (!key) {
    return { canvasPath, timeline: createEmptyTimeline(), status: "missing", revision: state.revision };
  }
  const parsed = timelineFromEntry(state.document.timelines[key]);
  return {
    canvasPath,
    timeline: parsed.timeline,
    status: "loaded",
    revision: state.revision,
    ...(parsed.migration ? { migration: parsed.migration } : {}),
  };
}

async function backupMigratedDocument(cwd: string, bytes: Buffer) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const relative = `timeline/canvases.backup-${stamp}${attempt ? `-${attempt}` : ""}.json`;
    const { path } = await resolveWorkspacePath(cwd, relative, true);
    try {
      await writeWorkspaceFile(path, bytes, true);
      return;
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      break;
    }
  }
  throw new TimelineEditHostError(
    `旧版时间轴备份失败，本次未写回新版工程：${lastError instanceof Error ? lastError.message : String(lastError)}`,
    "TIMELINE_MIGRATION_BACKUP_FAILED",
    409,
  );
}

async function writeTimelineDocument(cwd: string, canvasPath: string, next: Timeline, expectedRevision: string): Promise<string> {
  const { path } = await resolveWorkspacePath(cwd, canvasTimelineDocumentPath, true);
  const release = lockWorkspaceFiles([path]);
  try {
    const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    const currentRevision = documentRevision(bytes);
    if (currentRevision !== expectedRevision) {
      throw conflict("时间轴文档已被其他写入修改，本次编辑未落盘；请重新读取后再试", {
        expectedRevision,
        currentRevision,
      });
    }
    const document = bytes ? parseDocument(bytes) : emptyCanvasTimelineDocument();
    const key = canvasTimelineKey(document, canvasPath) ?? normalizeCanvasPath(canvasPath);
    if (!key) throw new TimelineEditHostError("画布路径为空，无法写入时间轴", "TIMELINE_CANVAS_REQUIRED", 400);
    const existing = document.timelines[key];
    if (existing !== undefined) {
      const existingMigration = migrateTimeline(existing);
      if (existingMigration.readOnly) throw invalidDocument("时间轴版本高于当前契约，只能只读打开，不能无界面修改");
      // ACT: 只有旧格式（1→2）或真正有损时才备份；2→3 仅新增可选字段，不产生多余备份。
      const needsBackup = existingMigration.migratedFrom !== undefined && (existingMigration.migratedFrom < 2 || (existingMigration.lossy?.length ?? 0) > 0);
      if (needsBackup && bytes) await backupMigratedDocument(cwd, bytes);
    }
    const nextDocument: CanvasTimelineDocument = {
      ...document,
      timelines: { ...document.timelines, [key]: normalizeTimeline(next) },
    };
    const text = serializeCanvasTimelineDocument(nextDocument);
    await writeWorkspaceFile(path, text, currentRevision === "");
    return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
  } finally {
    release();
  }
}

interface HeadlessPreview {
  id: string;
  cwd: string;
  canvasPath: string;
  baseRevision: string;
  before: Timeline;
  next: Timeline;
  diff: TimelineDiff;
  results: TimelineEditResult[];
  commands: TimelineEditCommand[];
  commandDigest: string;
  createdAt: number;
}

/**
 * 前台写权租约：Web 窗口在编辑期间登记持有时，后台无界面宿主不得直接写同一份时间轴。
 * ACT: 租约只在本进程内按 TTL 生效，用于避免“前台草稿 vs 后台直写”互相覆盖；最终仍以文档 revision CAS 为准。
 */
export type TimelineWriteLease = { holder: string; expiresAt: number };

const timelineWriteLeases = new Map<string, TimelineWriteLease>();
const timelineWriteLeaseTtlMs = 30_000;

function timelineWriteLeaseKey(cwd: string, canvasPath: string) {
  return `${cwd}\u0000${normalizeCanvasPath(canvasPath)}`;
}

/** 登记前台写者；返回释放函数，窗口关闭时调用。 */
export function claimTimelineWriteLease(cwd: string, requestedCanvasPath: string, holder: string, now = Date.now()) {
  const canvasPath = assertCanvasPath(requestedCanvasPath);
  const key = timelineWriteLeaseKey(cwd, canvasPath);
  timelineWriteLeases.set(key, { holder, expiresAt: now + timelineWriteLeaseTtlMs });
  return () => {
    if (timelineWriteLeases.get(key)?.holder === holder) timelineWriteLeases.delete(key);
  };
}

/** 当前仍在有效期内的前台写者；过期租约按未持有处理。 */
export function timelineWriteLeaseHolder(cwd: string, requestedCanvasPath: string, now = Date.now()) {
  const canvasPath = assertCanvasPath(requestedCanvasPath);
  const key = timelineWriteLeaseKey(cwd, canvasPath);
  const lease = timelineWriteLeases.get(key);
  if (!lease) return undefined;
  if (lease.expiresAt <= now) {
    timelineWriteLeases.delete(key);
    return undefined;
  }
  return lease.holder;
}

/** 后台写前复核：有人持有时只能由持有者执行，否则本次写入不执行。 */
function assertNoForeignTimelineWriter(cwd: string, canvasPath: string, holder: string | undefined) {
  const leaseHolder = timelineWriteLeaseHolder(cwd, canvasPath);
  if (leaseHolder && leaseHolder !== holder) {
    throw conflict("前台窗口正在编辑这份时间轴，本次后台写入没有执行；请在窗口内保存或等它释放后再试", {
      reason: "frontend-writer",
      holder: leaseHolder,
    });
  }
}

/** 画布键必须是工作区相对路径；拒绝绝对路径/上级目录，避免拼错后写出孤立条目。 */
function assertCanvasPath(canvasPath: string) {
  const normalized = normalizeCanvasPath(canvasPath);
  if (!normalized || /^[a-z][a-z\d+.-]*:/i.test(canvasPath) || canvasPath.startsWith("/") || canvasPath.startsWith("\\") || normalized.split("/").some(part => part === "..")) {
    throw new TimelineEditHostError("画布路径必须是工作区相对路径", "TIMELINE_CANVAS_REQUIRED", 400);
  }
  return normalized;
}

const previews = new Map<string, HeadlessPreview>();

function evictPreviews() {
  const now = Date.now();
  for (const [id, preview] of previews) if (now - preview.createdAt > timelinePreviewTtlMs) previews.delete(id);
  while (previews.size > 20) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    previews.delete(oldest);
  }
}

/** 一笔可撤销的无界面事务：保留前后两份时间轴快照与写盘 revision，撤销/重做都在同一记录上推进。 */
interface HeadlessHistoryEntry {
  transactionId: string;
  canvasPath: string;
  status: "applied" | "undone";
  before: Timeline;
  after: Timeline;
  /** 提交前磁盘文档 revision（空串=当时还没有文档）。 */
  beforeRevision: string;
  /** 提交后磁盘文档 revision；撤销/重做成功后同步为最新写入值。 */
  afterRevision: string;
  /** 撤销写盘后的文档 revision；status=undone 时必填，重做前用它校验。 */
  undoneRevision?: string;
  createdAt: string;
  updatedAt: string;
}

interface HeadlessHistoryFile {
  version: 1;
  canvasPath: string;
  entries: HeadlessHistoryEntry[];
}

/** 撤销历史条数上限：按事务清理最旧，避免快照无限增长。 */
const headlessHistoryLimit = 30;

const historyLocks = new Map<string, Promise<unknown>>();

/** 同一画布的历史读改写串行化；文档本身仍由 writeTimelineDocument 的文件锁 + revision CAS 兜底。 */
async function withHistoryLock<T>(cwd: string, canvasPath: string, task: () => Promise<T>): Promise<T> {
  const key = `${cwd}\u0000${canvasPath}`;
  const previous = historyLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const guard = next.catch(() => undefined);
  historyLocks.set(key, guard);
  try {
    return await next;
  } finally {
    if (historyLocks.get(key) === guard) historyLocks.delete(key);
  }
}

/**
 * 画布指纹用规范化路径的 sha256：同一画布任何写法落到同一份历史，也不把画布路径拼进文件名。
 * ACT: 历史是内部记录（`.agent`），文件接口不能改；因此用户改不了撤销记录，迁移/清理也只由本宿主负责。
 */
function historyRelativePath(canvasPath: string) {
  const fingerprint = createHash("sha256").update(canvasPath).digest("hex");
  return `.agent/timeline/history/${fingerprint}.json`;
}

function historyCorrupt(canvasPath: string) {
  return new TimelineEditHostError(
    "时间轴撤销历史损坏，无法确认可用事务；请检查或移出 .agent/timeline/history 下对应画布的记录后重试",
    "TIMELINE_HISTORY_CORRUPT",
    409,
    { canvasPath },
  );
}

function readHistoryEntry(value: unknown, canvasPath: string): HeadlessHistoryEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.transactionId !== "string" || !record.transactionId) return undefined;
  if (record.canvasPath !== canvasPath) return undefined;
  if (record.status !== "applied" && record.status !== "undone") return undefined;
  if (typeof record.beforeRevision !== "string" || typeof record.afterRevision !== "string") return undefined;
  if (record.status === "undone" && typeof record.undoneRevision !== "string") return undefined;
  let before: Timeline;
  let after: Timeline;
  try {
    before = deserializeTimeline(JSON.stringify(record.before));
    after = deserializeTimeline(JSON.stringify(record.after));
  } catch {
    return undefined;
  }
  const createdAt = typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString();
  return {
    transactionId: record.transactionId,
    canvasPath,
    status: record.status,
    before,
    after,
    beforeRevision: record.beforeRevision,
    afterRevision: record.afterRevision,
    ...(typeof record.undoneRevision === "string" ? { undoneRevision: record.undoneRevision } : {}),
    createdAt,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : createdAt,
  };
}

async function readHeadlessHistory(cwd: string, canvasPath: string): Promise<{ path: string; file: HeadlessHistoryFile }> {
  const { path } = await resolveWorkspacePath(cwd, historyRelativePath(canvasPath), true);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { path, file: { version: 1, canvasPath, entries: [] } };
    throw new TimelineEditHostError(
      "时间轴撤销历史无法读取，本次操作未执行；请检查工作区权限与 .agent/timeline/history 目录",
      "TIMELINE_HISTORY_UNREADABLE",
      409,
      { canvasPath },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw historyCorrupt(canvasPath);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw historyCorrupt(canvasPath);
  const value = parsed as Record<string, unknown>;
  if (value.version !== 1 || value.canvasPath !== canvasPath || !Array.isArray(value.entries)) throw historyCorrupt(canvasPath);
  const entries = value.entries.map(entry => readHistoryEntry(entry, canvasPath));
  if (entries.some(entry => !entry)) throw historyCorrupt(canvasPath);
  return { path, file: { version: 1, canvasPath, entries: entries as HeadlessHistoryEntry[] } };
}

async function persistHeadlessHistory(path: string, file: HeadlessHistoryFile, failure: string) {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeAtomic(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    throw new TimelineEditHostError(
      `${failure}：${error instanceof Error ? error.message : String(error)}`,
      "TIMELINE_HISTORY_WRITE_FAILED",
      409,
      { canvasPath: file.canvasPath },
    );
  }
}

/** 追加一笔事务并按上限清理最旧记录；撤销过的记录保留，重做要用。 */
function appendHeadlessHistory(file: HeadlessHistoryFile, entry: HeadlessHistoryEntry) {
  file.entries.push(entry);
  while (file.entries.length > headlessHistoryLimit) file.entries.shift();
}

/**
 * 轨道锁是人工干预手段：撤销/重做不得静默改动或解锁当前已锁定的轨道，否则等于绕过“Agent 不能解锁”的约束。
 * 返回目标快照会改动的锁定轨 id（删除、改内容或改锁定状态都算改动）。
 */
function lockedTracksTouched(current: Timeline, target: Timeline) {
  const targetTracks = new Map(target.tracks.map(track => [track.id, track]));
  return current.tracks
    .filter(track => track.locked === true)
    .filter(track => {
      const next = targetTracks.get(track.id);
      return !next || JSON.stringify(next) !== JSON.stringify(track);
    })
    .map(track => track.id);
}

function assertLockedTracksUntouched(current: Timeline, target: Timeline) {
  const trackIds = lockedTracksTouched(current, target);
  if (!trackIds.length) return;
  throw new TimelineEditHostError(
    "目标画布已有轨道被锁定，本次操作会改动锁定轨道，因此没有执行；请在时间轴面板解锁后再试",
    "TIMELINE_TRACK_LOCKED",
    409,
    { trackIds },
  );
}

function headlessReceipt(source: "agent" | "undo" | "redo", canvasPath: string, revision: string, diff: TimelineDiff): TimelineTransactionReceipt {
  return {
    transactionId: `tx-${source}-${crypto.randomUUID()}`,
    canvasPath,
    source,
    beforeDraftRevision: 0,
    afterDraftRevision: 0,
    documentRevision: revision,
    affectedClipIds: diff.affectedClipIds,
    affectedTrackIds: diff.affectedTrackIds,
  };
}

/** 无界面预览：返回完整 diff、真实新增 id、命令摘要与基线 revision；不写盘。 */
export async function previewHeadlessTimeline(cwd: string, requestedCanvasPath: string, edits: readonly TimelineEditCommand[]): Promise<{
  previewId: string;
  baseRevision: string;
} & TimelinePreviewResult> {
  if (!edits.length) throw new TimelineEditHostError("批量预览至少需要一条命令", "TIMELINE_EDIT_EMPTY", 400);
  const canvasPath = assertCanvasPath(requestedCanvasPath);
  const source = await readHeadlessTimeline(cwd, canvasPath);
  const plan = planTimelineEdits(source.timeline, edits, source.timeline.timebase);
  evictPreviews();
  const id = `preview-${crypto.randomUUID()}`;
  const preview: HeadlessPreview = {
    id,
    cwd,
    canvasPath,
    baseRevision: source.revision,
    before: source.timeline,
    next: plan.timeline,
    diff: plan.diff,
    results: plan.results,
    commands: edits.map(edit => ({ name: edit.name, args: edit.args })),
    commandDigest: timelineCommandDigest(edits),
    createdAt: Date.now(),
  };
  previews.set(id, preview);
  return { previewId: id, baseRevision: source.revision, ...previewResultFromPlan(plan, edits) };
}

export interface HeadlessApplyResult {
  results: TimelineEditResult[];
  diff: TimelineDiff;
  transaction: TimelineTransactionReceipt;
  revision: string;
}

/**
 * 无界面提交：带 previewId 时应用预览算好的同一份结果；否则在当前磁盘版本上重算。
 * 写入在同一文件锁内 CAS；成功返回事务回执，供 `undoHeadlessTransaction` 撤销。
 */
export async function applyHeadlessTimeline(
  cwd: string,
  requestedCanvasPath: string,
  edits: readonly TimelineEditCommand[],
  options: { previewId?: string; holder?: string } = {},
): Promise<HeadlessApplyResult> {
  const canvasPath = assertCanvasPath(requestedCanvasPath);
  assertNoForeignTimelineWriter(cwd, canvasPath, options.holder);
  let before: Timeline;
  let next: Timeline;
  let results: TimelineEditResult[];
  let baseRevision: string;
  if (options.previewId) {
    const preview = previews.get(options.previewId);
    if (!preview) throw conflict("预览不存在或已提交过，请重新预览后再提交", { reason: "missing" });
    previews.delete(options.previewId);
    if (preview.cwd !== cwd || preview.canvasPath !== canvasPath) {
      throw conflict("预览对应的画布已经切换，请重新预览后再提交", { reason: "canvas-mismatch" });
    }
    if (Date.now() - preview.createdAt > timelinePreviewTtlMs) {
      throw conflict("预览已过期，请重新预览后再提交", { reason: "expired" });
    }
    if (preview.commandDigest !== timelineCommandDigest(edits)) {
      throw conflict("提交命令与预览命令不一致，请重新预览后再提交", { reason: "commands-mismatch" });
    }
    before = preview.before;
    next = preview.next;
    results = preview.results;
    baseRevision = preview.baseRevision;
  } else {
    const source = await readHeadlessTimeline(cwd, canvasPath);
    const plan = planTimelineEdits(source.timeline, edits, source.timeline.timebase);
    before = source.timeline;
    next = plan.timeline;
    results = plan.results;
    baseRevision = source.revision;
  }
  return withHistoryLock(cwd, canvasPath, async () => {
    // ACT: 先确认撤销历史可读可写再提交文档；历史损坏时本次编辑不落盘，避免“改了但撤不回来”。
    const history = await readHeadlessHistory(cwd, canvasPath);
    const revision = await writeTimelineDocument(cwd, canvasPath, next, baseRevision);
    const diff = diffTimeline(before, next);
    const transaction = headlessReceipt("agent", canvasPath, revision, diff);
    const at = new Date().toISOString();
    appendHeadlessHistory(history.file, {
      transactionId: transaction.transactionId,
      canvasPath,
      status: "applied",
      before: normalizeTimeline(before),
      after: normalizeTimeline(next),
      beforeRevision: baseRevision,
      afterRevision: revision,
      createdAt: at,
      updatedAt: at,
    });
    await persistHeadlessHistory(
      history.path,
      history.file,
      "编辑已保存，但撤销历史写入失败；请不要再重复提交同一编辑，并检查 .agent/timeline/history 目录",
    );
    return { results, diff, transaction, revision };
  });
}

export interface HeadlessHistoryResult {
  diff: TimelineDiff;
  transaction: TimelineTransactionReceipt;
  revision: string;
}

/**
 * 撤销无界面宿主提交的事务；记录在磁盘上，进程重启后仍可撤销。
 * 只有当前文档 revision 仍等于该事务提交后的 revision 才执行，避免覆盖之后的人工或其他写入。
 */
export async function undoHeadlessTransaction(cwd: string, requestedCanvasPath: string, transactionId: string): Promise<HeadlessHistoryResult> {
  const canvasPath = assertCanvasPath(requestedCanvasPath);
  return withHistoryLock(cwd, canvasPath, async () => {
    const history = await readHeadlessHistory(cwd, canvasPath);
    const entry = history.file.entries.find(item => item.transactionId === transactionId);
    if (!entry) {
      throw conflict("该事务不存在或已被历史清理，本次撤销未执行；请重新读取当前时间轴确认", { reason: "unknown-transaction" });
    }
    if (entry.status === "undone") {
      throw conflict("该事务已经撤销过，不能重复撤销；如需恢复请用 redoTimeline 重做", {
        reason: "already-undone",
        transactionId: entry.transactionId,
      });
    }
    const current = await readHeadlessTimeline(cwd, canvasPath);
    if (current.revision !== entry.afterRevision) {
      throw conflict("该事务之后时间轴已被修改，本次撤销未执行；请重新读取确认", {
        reason: "revision-changed",
        expectedRevision: entry.afterRevision,
        currentRevision: current.revision,
      });
    }
    assertLockedTracksUntouched(current.timeline, entry.before);
    const revision = await writeTimelineDocument(cwd, canvasPath, entry.before, entry.afterRevision);
    entry.status = "undone";
    entry.undoneRevision = revision;
    entry.updatedAt = new Date().toISOString();
    await persistHeadlessHistory(
      history.path,
      history.file,
      "撤销已落盘，但撤销历史更新失败；请重新读取当前时间轴确认，不要重复撤销",
    );
    const diff = diffTimeline(current.timeline, entry.before);
    return { diff, transaction: headlessReceipt("undo", canvasPath, revision, diff), revision };
  });
}

/**
 * 重做无界面宿主的撤销；不传 transactionId 时重做该画布最近一次撤销。
 * 只有当前 revision 仍等于撤销写盘后的 revision 才执行。
 */
export async function redoHeadlessTransaction(cwd: string, requestedCanvasPath: string, transactionId?: string): Promise<HeadlessHistoryResult> {
  const canvasPath = assertCanvasPath(requestedCanvasPath);
  return withHistoryLock(cwd, canvasPath, async () => {
    const history = await readHeadlessHistory(cwd, canvasPath);
    const entry = transactionId
      ? history.file.entries.find(item => item.transactionId === transactionId)
      : [...history.file.entries].reverse().find(item => item.status === "undone");
    if (!entry) {
      throw conflict(
        transactionId ? "该事务不存在或已被历史清理，本次重做未执行；请重新读取当前时间轴确认" : "该画布没有可重做的撤销记录，本次重做未执行",
        { reason: transactionId ? "unknown-transaction" : "nothing-to-redo" },
      );
    }
    if (entry.status !== "undone" || !entry.undoneRevision) {
      throw conflict("该事务当前没有被撤销，不能重做；请先确认要重做哪一笔撤销", {
        reason: "not-undone",
        transactionId: entry.transactionId,
      });
    }
    const expectedRevision = entry.undoneRevision;
    const current = await readHeadlessTimeline(cwd, canvasPath);
    if (current.revision !== expectedRevision) {
      throw conflict("该撤销之后时间轴又被修改，本次重做未执行；请重新读取确认", {
        reason: "revision-changed",
        expectedRevision,
        currentRevision: current.revision,
      });
    }
    assertLockedTracksUntouched(current.timeline, entry.after);
    const revision = await writeTimelineDocument(cwd, canvasPath, entry.after, expectedRevision);
    entry.status = "applied";
    entry.afterRevision = revision;
    delete entry.undoneRevision;
    entry.updatedAt = new Date().toISOString();
    await persistHeadlessHistory(
      history.path,
      history.file,
      "重做已落盘，但撤销历史更新失败；请重新读取当前时间轴确认，不要重复重做",
    );
    const diff = diffTimeline(current.timeline, entry.after);
    return { diff, transaction: headlessReceipt("redo", canvasPath, revision, diff), revision };
  });
}
