import { lstat, mkdir, readFile, readdir, realpath, rm, writeAtomic } from "@easyvideogen/file";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { z } from "zod";
import type { TaskSummary, WorkbenchIndex, WorkbenchIndexEntry, WorkbenchState, WorkbenchTask } from "./types";

// ACT: 工作台存储层是 .workbench/ 的唯一写入口。任务数据可能被用户手工改过，
// 读取一律结构校验；失败标记 corrupt，不自动修复、不覆盖原文件。

export const workbenchDirectory = ".workbench";

export { contractVersion, taskSchema, stateSchema, indexSchema } from "./contract";
import { indexSchema, stateSchema, taskSchema } from "./contract";

export class WorkbenchError extends Error {
  constructor(message: string, readonly code: "INVALID" | "DUPLICATE" | "ESTALE" | "NOT_FOUND" | "CORRUPT" | "BUSY") {
    super(message);
  }
}

/** 读取时结构校验失败：保留原文件，只返回损坏标记 */
export class WorkbenchCorruptError extends WorkbenchError {
  constructor(path: string, cause: unknown) {
    super(`工作台数据已损坏：${path}`, "CORRUPT");
    this.cause = cause;
  }
}

// ACT: 任务级串行。键为任务目录，任务定义与轮次状态在同一临界区内读写，
// 避免「任务写入」和「状态版本递增」跨文件竞态。上限=单进程，跨进程并发写不支持。
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, action: () => Promise<T>) {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(action, action);
  const settled = next.then(() => {}, () => {});
  queues.set(key, settled);
  // ACT: 释放时要比较 settled（存入队列的值），比较 next 永不相等，条目会一直泄漏。
  void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
  return next;
}

export function tasksDirectory(directory: string) {
  return join(directory, workbenchDirectory, "tasks");
}

export function taskDirectory(directory: string, taskId: string) {
  return join(tasksDirectory(directory), taskId);
}

export function runsDirectory(directory: string, taskId: string) {
  return join(taskDirectory(directory, taskId), "runs");
}

export function runDirectory(directory: string, taskId: string, runId: string) {
  return join(runsDirectory(directory, taskId), runId);
}

function indexPath(directory: string) {
  return join(directory, workbenchDirectory, "index.json");
}

function taskPath(directory: string, taskId: string) {
  return join(taskDirectory(directory, taskId), "task.json");
}

function statePath(directory: string, taskId: string) {
  return join(taskDirectory(directory, taskId), "state.json");
}

/**
 * ACT: 项目根目录已由 resolveWorkspace 授权，但磁盘上的项目可能被移动、替换或含符号链接。
 * 每次写盘前重新核验真实路径仍在授权根内，并拒绝通过符号链接落到项目外。
 */
export async function assertInsideProject(directory: string, target: string) {
  const root = await realpath(directory).catch(() => {
    throw new WorkbenchError("项目目录已不存在，请重新打开项目", "NOT_FOUND");
  });
  const offset = relative(root, target);
  if (offset === ".." || offset.startsWith(`..${"/"}`) || offset.startsWith(`..${"\\"}`) || isAbsolute(offset)) {
    throw new WorkbenchError("工作台路径超出了已授权的项目目录", "INVALID");
  }
  // ACT: 逐级向上核验。只对目标本身 realpath 不够，父目录（例如 .workbench/tasks）被替换成
  // 指向项目外的符号链接时，写入会悄悄落到项目外；这里对每一级已存在的祖先都要求不是符号链接，
  // 并且真实路径坐标仍在项目内。目标尚未创建（祖先已存在）时同样受保护。
  let current = target;
  for (;;) {
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (info?.isSymbolicLink()) throw new WorkbenchError(`工作台不通过符号链接读写文件：${relative(root, current)}`, "INVALID");
    if (current === root || current === dirname(current)) break;
    current = dirname(current);
  }
  return target;
}

/** 写盘统一入口：先核验边界，再原子写 */
async function writeProjectFile(directory: string, path: string, content: string, exclusive = false) {
  await assertInsideProject(directory, path);
  await writeAtomic(path, content, exclusive ? { exclusive: true } : {});
}

async function readJson(path: string) {
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as unknown; }
  catch (error) { throw new WorkbenchCorruptError(path, error); }
}

function parse<T>(schema: z.ZodType<T>, value: unknown, path: string) {
  const result = schema.safeParse(value);
  if (!result.success) throw new WorkbenchCorruptError(path, result.error);
  return result.data;
}

/** 索引缺失 = 空列表；索引损坏 = 显式报错 */
export async function readIndex(directory: string) {
  const path = indexPath(directory);
  const raw = await readJson(path);
  if (raw === undefined) return { version: 1, tasks: [] } as WorkbenchIndex;
  return parse(indexSchema, raw, path);
}

function taskNotFound(taskId: string) {
  return new WorkbenchError(`任务不存在：${taskId}`, "NOT_FOUND");
}

export async function readTask(directory: string, taskId: string) {
  // ACT: 读取同样校验边界；只有路径确实不存在时才继续走「任务不存在」分支。
  await assertInsideProject(directory, taskPath(directory, taskId));
  const raw = await readJson(taskPath(directory, taskId));
  // 文件不存在是「任务不存在」（404），不是数据损坏；损坏只用于存在但无法解析。
  if (raw === undefined) throw taskNotFound(taskId);
  return parse(taskSchema, raw, taskPath(directory, taskId));
}

export async function readState(directory: string, taskId: string) {
  const raw = await readJson(statePath(directory, taskId));
  if (raw === undefined) throw taskNotFound(taskId);
  return parse(stateSchema, raw, statePath(directory, taskId));
}

export function createInitialState(nextRunAt: string): WorkbenchState {
  return {
    version: 0, currentRunId: null, phase: "idle", lastResult: null, latestPublishedRunId: null, lastSuccessAt: null,
    nextRunAt, runCount: 0, consecutiveFailures: 0, coverageQuality: "none", baselines: {}, corrupt: false,
  };
}

function sameTask(a: WorkbenchTask, b: WorkbenchTask) {
  const { createdAt: _a, ...restA } = a;
  const { createdAt: _b, ...restB } = b;
  return JSON.stringify(restA) === JSON.stringify(restB);
}

function toIndexEntry(task: WorkbenchTask): WorkbenchIndexEntry {
  return { id: task.id, title: task.title, enabled: task.enabled, createdAt: task.createdAt };
}

async function commitIndex(directory: string, index: WorkbenchIndex, task: WorkbenchTask) {
  const tasks = [...index.tasks.filter(entry => entry.id !== task.id), toIndexEntry(task)];
  await writeProjectFile(directory, indexPath(directory), JSON.stringify({ version: 1, tasks } satisfies WorkbenchIndex, null, 2));
  return task;
}

/**
 * 创建顺序：索引锁内校验 ID → 独占写 task.json / state.json → 原子更新 index.json。
 * 任务写入索引后才对列表可见。
 */
export async function createTask(directory: string, task: WorkbenchTask, nextRunAt: string) {
  const parsed = taskSchema.parse(task);
  return serialize(indexPath(directory), async () => {
    const index = await readIndex(directory);
    if (index.tasks.some(entry => entry.id === parsed.id)) throw new WorkbenchError("任务 ID 已存在", "DUPLICATE");
    // 文件已写完、唯独索引提交失败：相同定义可补交索引，定义不同（或文件损坏）按冲突处理。
    const stored = await readTask(directory, parsed.id).catch(() => undefined);
    if (stored) {
      if (!sameTask(stored, parsed)) throw new WorkbenchError("任务目录已存在且定义不同", "DUPLICATE");
      return commitIndex(directory, index, parsed);
    }
    await mkdir(tasksDirectory(directory), { recursive: true });
    await mkdir(taskDirectory(directory, parsed.id), { recursive: true });
    await writeProjectFile(directory, taskPath(directory, parsed.id), JSON.stringify(parsed, null, 2), true)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
        throw new WorkbenchError("任务目录已存在且未登记，请更换任务 ID 或先清理", "DUPLICATE");
      });
    await writeProjectFile(directory, statePath(directory, parsed.id), JSON.stringify(createInitialState(nextRunAt), null, 2), true)
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    return commitIndex(directory, index, parsed);
  });
}

/** 用最新任务定义同步索引条目（标题、启用状态），索引锁内执行 */
export async function syncIndexEntry(directory: string, task: WorkbenchTask) {
  return serialize(indexPath(directory), async () => {
    const index = await readIndex(directory);
    const entry = toIndexEntry(task);
    const current = index.tasks.find(item => item.id === task.id);
    if (current && JSON.stringify(current) === JSON.stringify(entry)) return;
    const tasks = current ? index.tasks.map(item => item.id === task.id ? entry : item) : [...index.tasks, entry];
    await writeProjectFile(directory, indexPath(directory), JSON.stringify({ version: 1, tasks } satisfies WorkbenchIndex, null, 2));
  });
}

/**
 * 任务级临界区：任务定义与状态在同一把锁内读写。
 * 回调拿到「最新」的任务与状态，返回 undefined 表示不写；返回新状态则递增版本后提交。
 */
export function transactTask<T>(
  directory: string,
  taskId: string,
  action: (current: { task: WorkbenchTask; state: WorkbenchState }) => Promise<{ task?: WorkbenchTask; state?: WorkbenchState; result: T } | undefined>,
) {
  return serialize(taskDirectory(directory, taskId), async () => {
    const task = await readTask(directory, taskId);
    const state = await readState(directory, taskId);
    const outcome = await action({ task, state });
    if (!outcome) return undefined;
    const nextState = outcome.state ? stateSchema.parse({ ...outcome.state, version: state.version + 1 }) : undefined;
    const nextTask = outcome.task ? taskSchema.parse(outcome.task) : undefined;
    // ACT: 先写任务定义再写状态；状态写入（含版本递增）是本次事务的提交点。
    if (nextTask) await writeProjectFile(directory, taskPath(directory, taskId), JSON.stringify(nextTask, null, 2));
    if (nextState) await writeProjectFile(directory, statePath(directory, taskId), JSON.stringify(nextState, null, 2));
    if (nextTask) await syncIndexEntry(directory, nextTask);
    return { result: outcome.result, task: nextTask ?? task, state: nextState ?? state };
  });
}

/** 只改任务定义（不改版本），仍走任务级临界区 */
export function updateTask(directory: string, taskId: string, update: (task: WorkbenchTask) => WorkbenchTask) {
  return transactTask(directory, taskId, async ({ task, state }) => ({ task: update(task), state, result: undefined }))
    .then(entry => entry?.task ?? readTask(directory, taskId));
}

/** 只改轮次状态，回调内拿到的 state 一定是最新落盘值 */
export function updateState(directory: string, taskId: string, update: (state: WorkbenchState) => WorkbenchState | "stale") {
  return transactTask(directory, taskId, async ({ task, state }) => {
    const result = update(state);
    return result === "stale" ? undefined : { task, state: result, result: undefined };
  }).then(entry => {
    if (!entry) throw new WorkbenchError("任务状态已被修改，请刷新后重试", "ESTALE");
    return entry.state;
  });
}

/** 带版本校验的更新：版本已过期则不写，抛 ESTALE */
export function updateStateVersioned(directory: string, taskId: string, expectedVersion: number, update: (state: WorkbenchState) => WorkbenchState) {
  return updateState(directory, taskId, state => state.version === expectedVersion ? update(state) : "stale");
}

/**
 * 列表视图：索引是唯一入口，未进入索引的任务目录不自动认领。
 * 单个任务文件缺失或损坏只影响该条，不拖垮整张列表。
 */
export async function listTasks(directory: string): Promise<TaskSummary[]> {
  const index = await readIndex(directory);
  return Promise.all(index.tasks.map(async entry => {
    try {
      const task = await readTask(directory, entry.id);
      return { id: task.id, title: task.title, enabled: task.enabled, createdAt: task.createdAt, corrupt: false };
    } catch (error) {
      if (!(error instanceof WorkbenchError)) throw error;
      return { id: entry.id, title: entry.title, enabled: entry.enabled, createdAt: entry.createdAt, corrupt: true };
    }
  }));
}

/** 读取全部已登记任务；缺失或损坏的跳过并记日志 */
export async function readSchedulableTasks(directory: string) {
  const index = await readIndex(directory);
  const tasks: WorkbenchTask[] = [];
  for (const entry of index.tasks) {
    try { tasks.push(await readTask(directory, entry.id)); }
    catch (error) {
      if (!(error instanceof WorkbenchError)) throw error;
      console.error(`[workbench] ${entry.id} ${error.message}，跳过调度`);
    }
  }
  return tasks;
}

/** 删除任务目录并从索引摘除；调用方负责确认该任务没有正在运行的轮次 */
export async function removeTask(directory: string, taskId: string) {
  return serialize(indexPath(directory), async () => {
    await assertInsideProject(directory, taskDirectory(directory, taskId));
    const index = await readIndex(directory);
    if (!index.tasks.some(entry => entry.id === taskId)) throw taskNotFound(taskId);
    await rm(taskDirectory(directory, taskId), { recursive: true, force: true });
    await writeProjectFile(directory, indexPath(directory), JSON.stringify({ version: 1, tasks: index.tasks.filter(entry => entry.id !== taskId) } satisfies WorkbenchIndex, null, 2));
  });
}

export async function listTaskDirectories(directory: string) {
  return readdir(tasksDirectory(directory), { withFileTypes: true })
    .then(entries => entries.filter(entry => entry.isDirectory()).map(entry => entry.name))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
}