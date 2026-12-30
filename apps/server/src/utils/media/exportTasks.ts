import type { Database } from "bun:sqlite";
import { readExportJob, type ExportJobRecord } from "@easyvideogen/node-shared/exportJobView";
import { getEasyVideoGenDatabase } from "@/utils/database";

export type ExportTaskStatus = "pending" | "running" | "succeeded" | "failed" | "canceled";

export interface ExportTask {
  id: string;
  workspace: string;
  outputName: string;
  status: ExportTaskStatus;
  progress: number;
  error: string | null;
  result: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
}

type ActiveExport = { controller: AbortController; finished: Promise<void> };
type ExportTaskUpdate = {
  status?: ExportTaskStatus;
  progress?: number;
  error?: string | null;
  result?: Record<string, unknown>;
};

const createExportTasksTable = `CREATE TABLE IF NOT EXISTS exportTasks (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  outputName TEXT NOT NULL,
  status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  error TEXT,
  result TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
)`;

const activeExports = new Map<string, ActiveExport>();
let tablesReadyFor: Database | undefined;
let activeIndexReadyFor: Database | undefined;

function getDb(deferActiveIndex = false) {
  const database = getEasyVideoGenDatabase();
  if (tablesReadyFor !== database) {
    database.run(createExportTasksTable);
    tablesReadyFor = database;
  }
  if (activeIndexReadyFor !== database) {
    database.run("DROP INDEX IF EXISTS idx_exportTasks_workspace_output_active");
    if (!deferActiveIndex) {
      database.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_exportTasks_workspace_active ON exportTasks(workspace) WHERE status IN ('pending', 'running')");
      activeIndexReadyFor = database;
    }
  }
  return database;
}

function normalizeExportTaskRow(row: Record<string, unknown> | null): ExportTask | null {
  if (!row) return null;
  let result: Record<string, unknown> | null = null;
  if (typeof row.result === "string") {
    const parsed: unknown = JSON.parse(row.result);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) result = parsed as Record<string, unknown>;
  }
  return {
    id: String(row.id),
    workspace: String(row.workspace),
    outputName: String(row.outputName),
    status: row.status as ExportTaskStatus,
    progress: Number(row.progress),
    error: typeof row.error === "string" ? row.error : null,
    result,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

function findExportTask(id: string) {
  return normalizeExportTaskRow(getDb().query("SELECT * FROM exportTasks WHERE id = ?").get(id) as Record<string, unknown> | null);
}

export function createExportTask(id: string, workspace: string, outputName: string, controller: AbortController, finished: Promise<void>) {
  const database = getDb();
  const now = Date.now();
  try {
    database.run("INSERT INTO exportTasks (id, workspace, outputName, status, progress, createdAt, updatedAt) VALUES (?, ?, ?, 'running', 0, ?, ?)", [id, workspace, outputName, now, now]);
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes("UNIQUE constraint failed")) {
      throw Object.assign(new Error("该工作区已有导出任务正在运行"), { status: 409, code: "EXPORT_BUSY" });
    }
    throw cause;
  }
  activeExports.set(id, { controller, finished });
}

export function updateExportTask(id: string, update: ExportTaskUpdate) {
  if (update.status === undefined && update.error === undefined && update.result === undefined && update.progress !== undefined) {
    getDb().run("UPDATE exportTasks SET progress = ?, updatedAt = ? WHERE id = ? AND status IN ('pending', 'running')", [update.progress, Date.now(), id]);
    return;
  }
  const task = findExportTask(id);
  if (!task) return;
  const result = update.result ? { ...task.result, ...update.result } : task.result;
  getDb().run("UPDATE exportTasks SET status = ?, progress = ?, error = ?, result = ?, updatedAt = ? WHERE id = ?", [
    update.status ?? task.status,
    update.progress ?? task.progress,
    update.error === undefined ? task.error : update.error,
    result ? JSON.stringify(result) : null,
    Date.now(),
    id,
  ]);
}

export function getExportTask(id: string, workspace: string) {
  return normalizeExportTaskRow(getDb().query("SELECT * FROM exportTasks WHERE id = ? AND workspace = ?").get(id, workspace) as Record<string, unknown> | null);
}

export function getActiveExportTask(workspace: string) {
  return normalizeExportTaskRow(getDb().query("SELECT * FROM exportTasks WHERE workspace = ? AND status IN ('pending', 'running') ORDER BY createdAt LIMIT 1").get(workspace) as Record<string, unknown> | null);
}

/** 任务中心：工作区导出任务历史，含进度与结果路径。 */
export function listExportTasks(workspace: string, limit = 100) {
  const rows = getDb().query("SELECT * FROM exportTasks WHERE workspace = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?")
    .all(workspace, limit) as Record<string, unknown>[];
  return rows.flatMap(row => {
    const task = normalizeExportTaskRow(row);
    return task ? [task] : [];
  });
}

export function initializeExportTasks() {
  const now = Date.now();
  const database = getDb(true);
  const result = database.run("UPDATE exportTasks SET status = 'failed', error = ?, updatedAt = ? WHERE status IN ('pending', 'running')", ["服务已重启，导出已中断，请重新导出", now]);
  database.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_exportTasks_workspace_active ON exportTasks(workspace) WHERE status IN ('pending', 'running')");
  activeIndexReadyFor = database;
  activeExports.clear();
  return result.changes;
}

export async function cancelExportTask(id: string, workspace: string) {
  const task = getExportTask(id, workspace);
  if (!task || task.status === "succeeded" || task.status === "failed" || task.status === "canceled") return task;
  const active = activeExports.get(id);
  if (active) {
    active.controller.abort();
    await active.finished;
  } else {
    updateExportTask(id, { status: "canceled", error: "已取消导出" });
  }
  return getExportTask(id, workspace);
}

export function releaseExportTask(id: string) {
  activeExports.delete(id);
}

/**
 * 作业读模型：把现有任务表投影成紧凑只读视图，人工端与代理端口径一致。
 * ACT: 只读投影不写源文件；未知作业返回结构化失败，重放同 opId 不新增产物。
 */
export function readExportJobView(ledger: readonly ExportJobRecord[], input: { jobId: string; requester: "manual" | "agent" }) {
  return readExportJob(ledger, input);
}
