import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { mkdirSync, readFileSync, writeAtomicSync } from "@easyvideogen/file";
import conf from "@/utils/conf";
import { stableStringify } from "@/utils/media/modelOverrides";
import type { AgentTaskGrant } from "@/agent/runtime/authorization";

// ACT: 根内委派配额与并发按 rootSessionFile 共享：同一根的后代（临时子、团队协调者、
// delegate 成员、远端调用、消息唤醒）都从这份注册表取额度/活动槽，任一入口不能靠新工具实例重置。
export const maxDelegationDepth = 3;
export const maxTasksPerBatch = 8;
export const maxAdmittedTasksPerRoot = 32;
export const defaultSubAgentConcurrency = 3;
export const maxSubAgentConcurrency = 32;

export type DelegationLimitErrorCode =
  | "AGENT_DELEGATION_DEPTH"
  | "AGENT_DELEGATION_BATCH_SIZE"
  | "AGENT_DELEGATION_TOTAL"
  | "AGENT_DELEGATION_CONFLICT"
  | "AGENT_DELEGATION_ABORTED";

export class DelegationLimitError extends Error {
  readonly status = 403;
  readonly code: DelegationLimitErrorCode;
  constructor(code: DelegationLimitErrorCode, message: string) {
    super(message);
    this.name = "DelegationLimitError";
    this.code = code;
  }
}

/** ACT: 同一 taskId 已在上一进程派发，但无法证明是否产生副作用；禁止自动重派，交人工/原任务核对。 */
export class DelegationReconcileRequiredError extends Error {
  readonly status = 409;
  readonly code = "AGENT_DELEGATION_RECONCILE_REQUIRED";
  constructor(readonly taskId: string, message: string) {
    super(message);
    this.name = "DelegationReconcileRequiredError";
  }
}

export type DelegationAdmission = {
  rootSessionFile: string;
  taskId: string;
  depth: number;
  reused: boolean;
  /** 稳定任务 ID 必须绑定同一规范化请求；换任务/成员/授权不得复用旧结果。 */
  requestKey?: string;
  /** 额度记录所在工作区；子会话关联与重启核对都按它定位，避免二次反推落到进程 cwd。 */
  cwd: string;
};

type AdmittedTaskRecord = { settled: false; inflight: Promise<unknown> } | { settled: true; value?: unknown; error?: unknown };

type DelegationWaiter = { resolve: () => void; reject: (reason: unknown) => void };

/**
 * ACT: 跨进程记录一个稳定 taskId 的准入、派发与结果。
 * admitted 可安全执行；dispatched 表示可能已产生副作用，重启必须先查原任务；succeeded/failed 直接复用不得重派。
 */
export type PersistedDelegationTask = {
  requestKey?: string;
  /**
   * ACT: legacyUnknown = 从 v1 持久文件读到的 admitted 记录（当时没有派发/结果证据，无法证明是否已执行）。
   * 只读/待核对：禁止自动执行、禁止当成功复用，必须由用户核对后以新 taskId 表达新意图。
   */
  status: "admitted" | "dispatched" | "succeeded" | "failed" | "legacyUnknown";
  name?: string;
  /** 本地子会话文件与其父会话：重启时按父会话里的 easyvideogenSubAgent 终态核对。 */
  childFile?: string;
  parentFile?: string;
  /** 远端 A2A 业务任务身份；有它时重启先按 getTask 核对。 */
  remoteTaskId?: string;
  result?: unknown;
  resultTruncated?: boolean;
  error?: string;
  errorCode?: string;
  errorStatus?: number;
  updatedAt: string;
};

type RootDelegationBudget = {
  rootSessionFile: string;
  /** 额度记录所在工作区目录；根键不是绝对路径时由 resolveBudgetCwd 回落并在此固化，避免进程内漂移。 */
  cwd: string;
  rootRunId?: string;
  concurrencyLimit: number;
  active: number;
  admitted: Set<string>;
  requestKeys: Map<string, string>;
  tasks: Map<string, PersistedDelegationTask>;
  results: Map<string, AdmittedTaskRecord>;
  waiters: DelegationWaiter[];
};

const budgetsByRoot = new Map<string, RootDelegationBudget>();

/** 当前持久格式；读取兼容 v1（只有 admitted/requestKeys）。 */
const persistedVersion = 2;
const supportedPersistedVersions = new Set([1, persistedVersion]);
const persistedTaskStatuses = new Set<PersistedDelegationTask["status"]>(["admitted", "dispatched", "succeeded", "failed", "legacyUnknown"]);
// ACT: 结果随准入记录落盘，超长结果只留完成标记，避免额度文件被一次大输出撑爆；重放时返回“已完成、勿重派”。
const maxPersistedResultChars = 200_000;

/**
 * ACT: 根键可能是绝对会话路径、`workspace:<cwd>`（工作区兜底键）、`a2a:<name>` 或真实会话的 basename。
 * 绝对会话路径按 `<cwd>/.agent/sessions/<file>` 反推工作区；basename/伪键无法反推时回落到服务进程 cwd。
 * 取舍：进程 cwd 在单次运行内稳定，能保证真实会话仍落盘到工作区 `.agent/delegation`（旧实现直接不持久化），
 * 但不保证与动态工作区目录一致；要精确按工作区隔离需要在调用点传入 cwd。
 */
export function resolveBudgetCwd(rootSessionFile: string) {
  const workspaceKey = rootSessionFile.startsWith("workspace:");
  const raw = workspaceKey ? rootSessionFile.slice("workspace:".length) : rootSessionFile;
  if (!isAbsolute(raw)) return process.cwd();
  // 工作区键本身就是 cwd；绝对会话文件是 <cwd>/.agent/sessions/<file>.jsonl。
  return workspaceKey ? raw : resolve(dirname(raw), "../..");
}

/**
 * 已准入任务按根会话持久化：重启后同一根不会因进程内 Map 清空而重新获得 32 个额度。
 * 现在同时持久化每个稳定 taskId 的派发/结果状态；进程内 Promise 仍只服务未落盘的并发等待。
 */
function delegationBudgetFilePath(rootSessionFile: string, cwd: string) {
  const digest = createHash("sha256").update(rootSessionFile).digest("hex").slice(0, 16);
  return join(cwd, ".agent", "delegation", `${digest}.json`);
}

function normalizePersistedTask(value: unknown): PersistedDelegationTask | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.status !== "string" || !persistedTaskStatuses.has(record.status as PersistedDelegationTask["status"])) return undefined;
  const text = (key: string) => typeof record[key] === "string" && record[key] ? record[key] as string : undefined;
  return {
    status: record.status as PersistedDelegationTask["status"],
    requestKey: text("requestKey"),
    name: text("name"),
    childFile: text("childFile"),
    parentFile: text("parentFile"),
    remoteTaskId: text("remoteTaskId"),
    error: text("error"),
    errorCode: text("errorCode"),
    ...(typeof record.errorStatus === "number" && Number.isFinite(record.errorStatus) ? { errorStatus: record.errorStatus } : {}),
    ...(record.result !== undefined ? { result: record.result } : {}),
    ...(record.resultTruncated === true ? { resultTruncated: true } : {}),
    updatedAt: text("updatedAt") ?? new Date().toISOString(),
  };
}

function readPersistedAdmissions(rootSessionFile: string, cwd: string) {
  const path = delegationBudgetFilePath(rootSessionFile, cwd);
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8") as string) as { version?: unknown; admitted?: unknown; requestKeys?: unknown; tasks?: unknown };
    if (typeof parsed?.version !== "number" || !supportedPersistedVersions.has(parsed.version) || !Array.isArray(parsed.admitted)) {
      // ACT: 额度文件结构损坏不能按“零额度”静默重启，否则重启即可绕过根内 32 项上限。
      throw new Error("委派额度记录结构损坏");
    }
    const admitted = parsed.admitted.filter((item): item is string => typeof item === "string" && item.length > 0);
    const requestKeys: Record<string, string> = {};
    if (parsed.requestKeys && typeof parsed.requestKeys === "object" && !Array.isArray(parsed.requestKeys)) {
      for (const [key, value] of Object.entries(parsed.requestKeys as Record<string, unknown>)) {
        if (typeof value === "string" && value && admitted.includes(key)) requestKeys[key] = value;
      }
    }
    const tasks = new Map<string, PersistedDelegationTask>();
    // ACT: v1 文件只有 admitted/requestKeys，没有派发/结果证据；读取即标记 legacyUnknown（待核对），
    // 不得再把 admitted 当成“未派发可安全执行”。v2 行为不变。
    if (parsed.version === 1) {
      const at = new Date().toISOString();
      for (const key of admitted) tasks.set(key, { status: "legacyUnknown", updatedAt: at });
    }
    if (parsed.tasks !== undefined) {
      if (!parsed.tasks || typeof parsed.tasks !== "object" || Array.isArray(parsed.tasks)) throw new Error("委派额度记录的任务状态结构损坏");
      for (const [key, value] of Object.entries(parsed.tasks as Record<string, unknown>)) {
        const task = normalizePersistedTask(value);
        // ACT: 任务状态损坏时不能当成“没派发过”继续执行，否则可能重复副作用；直接 fail-closed。
        if (!task) throw new Error(`委派额度记录中任务 ${key} 的状态损坏`);
        if (admitted.includes(key)) tasks.set(key, task);
      }
    }
    return { admitted, requestKeys, tasks };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { admitted: [] as string[], requestKeys: {} as Record<string, string>, tasks: new Map<string, PersistedDelegationTask>() };
    // ACT: 读不出/损坏时 fail-closed：本进程拒绝继续准入，而不是拿到一份清零的额度继续派发。
    throw Object.assign(new Error(`委派额度持久记录不可读，已拒绝新的委派：${error instanceof Error ? error.message : String(error)}`), { code: "AGENT_DELEGATION_BUDGET_UNREADABLE" });
  }
}

function persistAdmissions(budget: RootDelegationBudget, cwd: string) {
  const path = delegationBudgetFilePath(budget.rootSessionFile, cwd);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeAtomicSync(path, JSON.stringify({
      version: persistedVersion,
      admitted: [...budget.admitted],
      requestKeys: Object.fromEntries(budget.requestKeys),
      tasks: Object.fromEntries(budget.tasks),
      updatedAt: new Date().toISOString(),
    }, null, 2), { mode: 0o600 });
  } catch (error) {
    // ACT: 落盘失败必须阻止新准入：只留在内存里的额度会在重启后清零，等于给同一根重新发额度。
    throw Object.assign(
      new Error(`委派额度持久记录不可写，已拒绝新的委派：${error instanceof Error ? error.message : String(error)}`),
      { code: "AGENT_DELEGATION_BUDGET_UNWRITABLE", status: 503 },
    );
  }
}

/** ACT: 稳定 taskId 的规范化请求摘要；调用方用它把“同一任务”绑定到同一份派发参数。 */
export function delegationRequestKey(value: unknown) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function readDelegationConcurrency() {
  const value = conf.get("settings", {}).subAgentConcurrency;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, maxSubAgentConcurrency)
    : defaultSubAgentConcurrency;
}

function budgetKey(rootSessionFile: string) {
  return process.platform === "win32" ? rootSessionFile.toLowerCase() : rootSessionFile;
}

export function getRootDelegationBudget(rootSessionFile: string, options: { rootRunId?: string; concurrencyLimit?: number; cwd?: string } = {}) {
  const key = budgetKey(rootSessionFile);
  let budget = budgetsByRoot.get(key);
  if (!budget) {
    const cwd = options.cwd ?? resolveBudgetCwd(rootSessionFile);
    const persisted = readPersistedAdmissions(rootSessionFile, cwd);
    budget = {
      rootSessionFile,
      cwd,
      ...(options.rootRunId ? { rootRunId: options.rootRunId } : {}),
      concurrencyLimit: Math.min(options.concurrencyLimit ?? readDelegationConcurrency(), maxSubAgentConcurrency),
      active: 0,
      admitted: new Set(persisted.admitted),
      requestKeys: new Map(Object.entries(persisted.requestKeys)),
      tasks: persisted.tasks,
      results: new Map(),
      waiters: [],
    };
    budgetsByRoot.set(key, budget);
    return budget;
  }
  // ACT: 显式上限来自宿主/验收注入；同一根只保留一个上限，后来的入口不能把共享并发改大。
  if (options.concurrencyLimit !== undefined && Number.isSafeInteger(options.concurrencyLimit) && options.concurrencyLimit > 0) {
    budget.concurrencyLimit = Math.min(options.concurrencyLimit, maxSubAgentConcurrency);
  }
  if (options.rootRunId) budget.rootRunId = options.rootRunId;
  return budget;
}

export function delegationBudgetSnapshot(rootSessionFile: string) {
  const budget = getRootDelegationBudget(rootSessionFile);
  return {
    rootSessionFile: budget.rootSessionFile,
    rootRunId: budget.rootRunId,
    maxDepth: maxDelegationDepth,
    maxTasksPerBatch,
    maxAdmittedTasksPerRoot,
    admittedTasks: budget.admitted.size,
    activeExecutions: budget.active,
    concurrencyLimit: budget.concurrencyLimit,
    dispatchedTasks: [...budget.tasks.values()].filter(task => task.status === "dispatched").length,
  };
}

/** 写一条任务状态；失败回滚内存，调用方决定是拒绝执行还是只告警。 */
function writePersistedTask(budget: RootDelegationBudget, taskId: string, record: PersistedDelegationTask) {
  const previous = budget.tasks.get(taskId);
  budget.tasks.set(taskId, record);
  try {
    persistAdmissions(budget, budget.cwd);
  } catch (error) {
    if (previous) budget.tasks.set(taskId, previous);
    else budget.tasks.delete(taskId);
    throw error;
  }
  return record;
}

function persistTaskPatch(budget: RootDelegationBudget, taskId: string, patch: Partial<PersistedDelegationTask>, bestEffort = false) {
  const previous = budget.tasks.get(taskId);
  const record: PersistedDelegationTask = {
    ...(previous ?? { status: "dispatched" as const, updatedAt: new Date().toISOString() }),
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  try {
    return writePersistedTask(budget, taskId, record);
  } catch (error) {
    if (!bestEffort) throw error;
    // ACT: 结果落盘失败不回滚已产生的副作用；记录停在 dispatched，重启按“已派发但结果不明”核对而不是重派。
    console.warn(`[委派] 写入任务 ${taskId} 的持久状态失败：`, error);
    return undefined;
  }
}

function serializeDelegationResult(value: unknown): Pick<PersistedDelegationTask, "result" | "resultTruncated"> {
  try {
    const text = JSON.stringify(value);
    if (text === undefined || text.length > maxPersistedResultChars) return { resultTruncated: true };
    return { result: JSON.parse(text) as unknown };
  } catch {
    return { resultTruncated: true };
  }
}

function persistedRemoteTaskId(value: unknown) {
  const result = (value as { result?: { taskId?: unknown } } | undefined)?.result;
  return typeof result?.taskId === "string" && result.taskId ? result.taskId : undefined;
}

function zeroDelegationUsage() {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** 只读核对父会话里该子会话的最后一条 easyvideogenSubAgent 终态；不做任何重放。 */
function readPersistedSubAgentRecord(cwd: string, parentFile: string | undefined, childFile: string) {
  if (!parentFile) return undefined;
  let text: string;
  try {
    text = readFileSync(join(cwd, ".agent/sessions", parentFile), "utf8") as string;
  } catch {
    return undefined;
  }
  let found: { name?: string; status?: string; result?: string } | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; customType?: unknown; data?: unknown };
      if (entry?.type !== "custom" || entry.customType !== "easyvideogenSubAgent") continue;
      const data = entry.data as { file?: unknown; name?: unknown; status?: unknown; result?: unknown } | undefined;
      if (data?.file !== childFile) continue;
      found = {
        name: typeof data.name === "string" ? data.name : undefined,
        status: typeof data.status === "string" ? data.status : undefined,
        result: typeof data.result === "string" ? data.result : undefined,
      };
    } catch {
      // ACT: 单行损坏按“结果不明”处理，不据此重派有副作用的子任务。
    }
  }
  return found;
}

/** ACT: 重启发现已派发但结果不明时，先查原任务（本地子会话终态）；查不到就交核对，禁止重派。
 * 取舍：远端 A2A 只能在完成时拿到 taskId，派发中无法在本文件内持久化远端身份（需要 remote.ts 回传），
 * 所以无子会话的 dispatched 记录一律 fail-closed 抛 reconcileRequired，宁可不重派也不重复产生远端副作用。 */
async function resolveDispatchedDelegationTask(budget: RootDelegationBudget, record: PersistedDelegationTask) {
  if (record.childFile) {
    const saved = readPersistedSubAgentRecord(budget.cwd, record.parentFile, record.childFile);
    if (saved?.status === "completed" || saved?.status === "limited" || saved?.status === "inputRequired") {
      return {
        kind: "value" as const,
        value: {
          result: { name: saved.name ?? record.name ?? record.childFile, file: record.childFile, status: saved.status, result: saved.result ?? "" },
          usage: zeroDelegationUsage(),
        },
      };
    }
    if (saved?.status === "error" || saved?.status === "cancelled") {
      return { kind: "error" as const, error: Object.assign(new Error(saved.result ?? "子任务在上一进程中已结束但未成功"), { code: "AGENT_DELEGATION_TASK_FAILED", status: 500 }) };
    }
  }
  return { kind: "unknown" as const };
}

function delegationValueFromPersisted(record: PersistedDelegationTask) {
  if (record.result !== undefined) return record.result;
  // ACT: 结果过大未落盘时也不能重派；返回“已完成”占位，调用方据此停止重复提交。
  return {
    result: { name: record.name ?? "委派任务", status: "completed", result: "该任务已在上一进程完成；结果过大未随准入记录保存，请按原 taskId/子会话核对，不要重复派发。" },
    usage: zeroDelegationUsage(),
  };
}

function delegationErrorFromPersisted(record: PersistedDelegationTask) {
  return Object.assign(
    new Error(record.error ?? "该委派任务在上一进程中失败；同一 taskId 不重试"),
    { code: record.errorCode ?? "AGENT_DELEGATION_TASK_FAILED", ...(record.errorStatus !== undefined ? { status: record.errorStatus } : {}) },
  );
}

function markDelegationTaskDispatched(budget: RootDelegationBudget, admission: DelegationAdmission) {
  const previous = budget.tasks.get(admission.taskId);
  return persistTaskPatch(budget, admission.taskId, {
    ...(previous ?? { status: "dispatched" as const, updatedAt: new Date().toISOString() }),
    ...(admission.requestKey ? { requestKey: admission.requestKey } : {}),
    status: "dispatched",
  });
}

function completeDelegationTask(budget: RootDelegationBudget, admission: DelegationAdmission, value: unknown) {
  const remoteTaskId = persistedRemoteTaskId(value);
  persistTaskPatch(budget, admission.taskId, {
    ...(admission.requestKey ? { requestKey: admission.requestKey } : {}),
    status: "succeeded",
    ...serializeDelegationResult(value),
    ...(remoteTaskId ? { remoteTaskId } : {}),
    error: undefined,
    errorCode: undefined,
    errorStatus: undefined,
  }, true);
}

function failDelegationTask(budget: RootDelegationBudget, admission: DelegationAdmission, error: unknown) {
  const failure = error as { code?: unknown; status?: unknown } | null;
  persistTaskPatch(budget, admission.taskId, {
    ...(admission.requestKey ? { requestKey: admission.requestKey } : {}),
    status: "failed",
    error: (error instanceof Error ? error.message : String(error)).slice(0, 4000),
    ...(typeof failure?.code === "string" ? { errorCode: failure.code } : {}),
    ...(typeof failure?.status === "number" ? { errorStatus: failure.status } : {}),
  }, true);
}

/**
 * ACT: 同一根内某稳定 taskId 已派发/已完成时，把子会话与父会话写进持久记录；
 * 重启核对先查这份关联。落盘失败只告警：任务已创建，不能因此中断执行；记录停在 dispatched 会被判“结果不明”。
 */
export function noteDelegationChild(admission: DelegationAdmission | undefined, input: { childFile: string; parentFile?: string }) {
  if (!admission) return false;
  try {
    const budget = getRootDelegationBudget(admission.rootSessionFile, { cwd: admission.cwd });
    const previous = budget.tasks.get(admission.taskId);
    // 已完成/失败的任务不因补写关联被降级。
    if (previous?.status === "succeeded" || previous?.status === "failed") return true;
    persistTaskPatch(budget, admission.taskId, {
      ...(admission.requestKey ? { requestKey: admission.requestKey } : {}),
      status: "dispatched",
      childFile: input.childFile,
      ...(input.parentFile ? { parentFile: input.parentFile } : {}),
    }, true);
    return true;
  } catch (error) {
    console.warn(`[委派] 记录子会话关联失败（taskId ${admission.taskId}）：`, error);
    return false;
  }
}

/**
 * 一次批量在任何子任务开始前原子校验并登记全部额度：
 * 深度（父 +1 ≤ 3）、单批 ≤8、同一根累计准入 ≤32；已在注册表中的稳定 taskId 复用额度。
 * ACT: 准入前先对整批建立 taskId→请求摘要 映射，同时校验批内与历史记录；
 * 同 ID 异摘要整批拒绝（AGENT_DELEGATION_CONFLICT），同 ID 同摘要只准入一次。
 * 登记后即使任务被取消也不退还总额（防止反复派发绕过上限）。
 */
export function admitDelegationBatch(options: {
  rootSessionFile: string; rootRunId?: string; parentDepth: number;
  /** 工作区目录；缺省时按 rootSessionFile 反推（见 resolveBudgetCwd）。 */
  cwd?: string;
  /** ACT: requestKey 是该稳定 taskId 对应的规范化请求摘要；同一 taskId 换请求/成员/授权必须冲突。 */
  tasks: readonly { taskId?: string; requestKey?: string }[]; concurrencyLimit?: number;
}): DelegationAdmission[] {
  const { rootSessionFile, parentDepth, tasks } = options;
  if (!Number.isSafeInteger(parentDepth) || parentDepth < 0) {
    throw new DelegationLimitError("AGENT_DELEGATION_DEPTH", "父任务深度无效，无法计算派生深度");
  }
  const depth = parentDepth + 1;
  if (depth > maxDelegationDepth) {
    throw new DelegationLimitError("AGENT_DELEGATION_DEPTH", `委派深度超限：最多 3 层后代，本次请求第 ${depth} 层`);
  }
  if (tasks.length > maxTasksPerBatch) {
    throw new DelegationLimitError("AGENT_DELEGATION_BATCH_SIZE", `单批委派超限：每个 tasks 数组最多 ${maxTasksPerBatch} 项，本次 ${tasks.length} 项；整批未准入`);
  }
  if (!tasks.length) return [];
  const budget = getRootDelegationBudget(rootSessionFile, {
    ...(options.rootRunId ? { rootRunId: options.rootRunId } : {}),
    ...(options.concurrencyLimit !== undefined ? { concurrencyLimit: options.concurrencyLimit } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
  const keys = tasks.map(task => (task.taskId?.trim() ? `task:${task.taskId.trim()}` : `auto:${crypto.randomUUID()}`));
  // ACT: 批内映射先于任何登记/落盘；同 ID 出现两次但摘要不同（或一次缺摘要）无法证明是同一请求，整批拒绝。
  const batchRequestKeys = new Map<string, string | undefined>();
  for (const [index, key] of keys.entries()) {
    const requestKey = tasks[index]?.requestKey?.trim() || undefined;
    if (!batchRequestKeys.has(key)) {
      batchRequestKeys.set(key, requestKey);
      continue;
    }
    if (batchRequestKeys.get(key) !== requestKey) {
      throw new DelegationLimitError(
        "AGENT_DELEGATION_CONFLICT",
        `同一批委派中稳定任务 ID ${key} 绑定了不同的委派请求（成员/任务/授权不同或缺少摘要）；整批未准入，同 ID 同摘要只执行一次，异任务必须使用不同 taskId`,
      );
    }
  }
  // ACT: 稳定 taskId 必须绑定同一份规范化请求摘要；换成员/换任务/换授权不能复用旧名额与旧结果。
  for (const [key, requestKey] of batchRequestKeys) {
    const existing = budget.requestKeys.get(key);
    if (existing !== undefined && requestKey !== undefined && existing !== requestKey) {
      throw new DelegationLimitError(
        "AGENT_DELEGATION_CONFLICT",
        `稳定任务 ID ${key} 已绑定另一份委派请求（成员/任务/授权不同）；两次有意派发必须使用不同 taskId`,
      );
    }
  }
  const uniqueNewKeys = [...new Set(keys.filter(key => !budget.admitted.has(key)))];
  if (budget.admitted.size + uniqueNewKeys.length > maxAdmittedTasksPerRoot) {
    throw new DelegationLimitError(
      "AGENT_DELEGATION_TOTAL",
      `同一根最多准入 ${maxAdmittedTasksPerRoot} 项显式派生任务；已准入 ${budget.admitted.size} 项，本次需新增 ${uniqueNewKeys.length} 项，超出的部分连同本批均未准入`,
    );
  }
  for (const key of uniqueNewKeys) budget.admitted.add(key);
  const addedRequestKeys: string[] = [];
  for (const [key, requestKey] of batchRequestKeys) {
    if (requestKey && !budget.requestKeys.has(key)) {
      budget.requestKeys.set(key, requestKey);
      addedRequestKeys.push(key);
    }
  }
  const addedTaskKeys: string[] = [];
  const at = new Date().toISOString();
  for (const key of uniqueNewKeys) {
    if (budget.tasks.has(key)) continue;
    const requestKey = batchRequestKeys.get(key) ?? budget.requestKeys.get(key);
    budget.tasks.set(key, { ...(requestKey ? { requestKey } : {}), status: "admitted", updatedAt: at });
    addedTaskKeys.push(key);
  }
  if (uniqueNewKeys.length || addedRequestKeys.length) {
    try {
      persistAdmissions(budget, budget.cwd);
    } catch (error) {
      // ACT: 落盘失败时回滚本次内存登记，否则调用方重试会命中“已准入复用”而绕过持久化。
      for (const key of uniqueNewKeys) budget.admitted.delete(key);
      for (const key of addedRequestKeys) budget.requestKeys.delete(key);
      for (const key of addedTaskKeys) budget.tasks.delete(key);
      throw error;
    }
  }
  return keys.map(key => {
    const requestKey = batchRequestKeys.get(key) ?? budget.requestKeys.get(key);
    return {
      rootSessionFile,
      taskId: key,
      depth,
      reused: !uniqueNewKeys.includes(key),
      ...(requestKey ? { requestKey } : {}),
      cwd: budget.cwd,
    };
  });
}

/**
 * ACT: 入口收口——单任务准入入口（A2A 入站、团队唤醒）在执行前必须拒绝无法证明“未执行”的已有记录：
 * - legacyUnknown（v1 只有 admitted、没有派发证据）：不得当成“已准入可执行”；
 * - dispatched（上一进程/上一入口已派发，结果不明）：不得自动重派。
 * 只拦截这两类；admitted（v2 合法未派发）与 succeeded/failed 复用语义不变（v2 行为不回退）。
 */
export function assertDelegationEntryExecutable(admission: DelegationAdmission | undefined) {
  if (!admission) return;
  const budget = getRootDelegationBudget(admission.rootSessionFile, { cwd: admission.cwd });
  const persisted = budget.tasks.get(admission.taskId);
  if (!persisted) return;
  if (persisted.status === "legacyUnknown") {
    throw new DelegationReconcileRequiredError(
      admission.taskId,
      `委派任务 ${admission.taskId} 来自旧版（v1）准入记录：无法证明是否已执行，不能自动执行，也不能当成功复用。请用户核对原任务/子会话/远端记录后，以新的 taskId 表达新意图再派发。`,
    );
  }
  if (persisted.status === "dispatched") {
    throw new DelegationReconcileRequiredError(
      admission.taskId,
      `委派任务 ${admission.taskId} 已在上一进程/上一入口派发，但无法确认是否已经执行；为避免重复副作用，本次不再执行。请先按原 taskId/子会话/远端任务核对结论后再决定是否用新 taskId 重试。`,
    );
  }
}

export function admitDelegationTask(options: {
  rootSessionFile: string; rootRunId?: string; parentDepth: number; cwd?: string; taskId?: string; requestKey?: string; concurrencyLimit?: number;
}): DelegationAdmission {
  const admission = admitDelegationBatch({ ...options, tasks: [{ ...(options.taskId ? { taskId: options.taskId } : {}), ...(options.requestKey ? { requestKey: options.requestKey } : {}) }] })[0]!;
  // ACT: 入口准入即拦截 legacyUnknown/跨进程 dispatched，避免 A2A/唤醒入口绕过 runAdmittedDelegationTask 直接执行。
  assertDelegationEntryExecutable(admission);
  return admission;
}

export type AdmittedTaskOutcome<T> = { value: T; reused: boolean };

/**
 * 重复派发按稳定 taskId 复用：已结算的结果直接返回，仍在执行的等待同一 Promise，不重复执行也不重复扣额。
 * ACT: 执行前先把 dispatched 落盘；重启后同一 taskId 命中 dispatched/succeeded/failed 时先查原任务，
 * 查不到终态就抛 DelegationReconcileRequiredError 禁止重派，保证已产生副作用的子任务最多执行一次。
 */
export async function runAdmittedDelegationTask<T>(rootSessionFile: string, admission: DelegationAdmission, operation: () => Promise<T>): Promise<AdmittedTaskOutcome<T>> {
  const budget = getRootDelegationBudget(rootSessionFile, { cwd: admission.cwd });
  const existing = budget.results.get(admission.taskId);
  if (existing?.settled) {
    if (existing.error !== undefined) throw existing.error;
    return { value: existing.value as T, reused: true };
  }
  if (existing && !existing.settled) return { value: (await existing.inflight) as T, reused: true };
  const persisted = budget.tasks.get(admission.taskId);
  if (persisted) {
    // ACT: 准入已拦历史摘要冲突，这里再防御一次，避免内存/持久记录被外部改动后串用结果。
    if (admission.requestKey && persisted.requestKey && admission.requestKey !== persisted.requestKey) {
      const error = new DelegationLimitError("AGENT_DELEGATION_CONFLICT", `稳定任务 ID ${admission.taskId} 已绑定另一份委派请求；本次未执行`);
      budget.results.set(admission.taskId, { settled: true, error });
      throw error;
    }
    if (persisted.status === "succeeded") {
      const value = delegationValueFromPersisted(persisted);
      budget.results.set(admission.taskId, { settled: true, value });
      return { value: value as T, reused: true };
    }
    if (persisted.status === "failed") {
      const error = delegationErrorFromPersisted(persisted);
      budget.results.set(admission.taskId, { settled: true, error });
      throw error;
    }
    if (persisted.status === "dispatched") {
      const resolved = await resolveDispatchedDelegationTask(budget, persisted);
      if (resolved.kind === "value") {
        persistTaskPatch(budget, admission.taskId, { ...(admission.requestKey ? { requestKey: admission.requestKey } : {}), status: "succeeded", ...serializeDelegationResult(resolved.value), error: undefined }, true);
        budget.results.set(admission.taskId, { settled: true, value: resolved.value });
        return { value: resolved.value as T, reused: true };
      }
      if (resolved.kind === "error") {
        failDelegationTask(budget, admission, resolved.error);
        budget.results.set(admission.taskId, { settled: true, error: resolved.error });
        throw resolved.error;
      }
      const error = new DelegationReconcileRequiredError(
        admission.taskId,
        `委派任务 ${admission.taskId} 已在上一进程派发，但无法确认是否已经执行；为避免重复副作用，本次不再派发。请先按原 taskId/子会话/远端任务核对结论后再决定是否用新 taskId 重试。`,
      );
      budget.results.set(admission.taskId, { settled: true, error });
      throw error;
    }
    if (persisted.status === "legacyUnknown") {
      // ACT: v1/legacyUnknown 记录无法证明未执行（没有原子会话/业务 op/远端任务证据），
      // 不得自动执行，也不得当成功复用；补齐 legacyUnknown 标记后抛待核对错误。
      persistTaskPatch(budget, admission.taskId, { ...(admission.requestKey ? { requestKey: admission.requestKey } : {}), status: "legacyUnknown" }, true);
      const error = new DelegationReconcileRequiredError(
        admission.taskId,
        `委派任务 ${admission.taskId} 来自旧版（v1）准入记录：无法证明是否已执行，不能自动重派，也不能当成功复用。请用户核对原任务/子会话/远端记录后，以新的 taskId 表达新意图再派发。`,
      );
      budget.results.set(admission.taskId, { settled: true, error });
      throw error;
    }
    // admitted：只登记过额度，尚未派发，可安全执行。
  }
  // ACT: dispatched 必须先落盘再执行；写不进去就不执行，避免重启后无法证明副作用是否发生。
  markDelegationTaskDispatched(budget, admission);
  // 包一层 async 让同步抛出的 operation 也走失败落盘，避免记录停在 dispatched。
  const inflight = (async () => operation())();
  budget.results.set(admission.taskId, { settled: false, inflight });
  try {
    const value = await inflight;
    budget.results.set(admission.taskId, { settled: true, value });
    completeDelegationTask(budget, admission, value);
    return { value, reused: false };
  } catch (error) {
    budget.results.set(admission.taskId, { settled: true, error });
    failDelegationTask(budget, admission, error);
    throw error;
  }
}

export type DelegationExecutionSlot = { release: () => void };

/** 根内共享活动槽：默认 subAgentConcurrency（封顶 32），并发为 1 时父等待子任务需先释放再取回。 */
export async function acquireDelegationExecutionSlot(rootSessionFile: string, signal?: AbortSignal): Promise<DelegationExecutionSlot> {
  const budget = getRootDelegationBudget(rootSessionFile);
  signal?.throwIfAborted();
  while (budget.active >= budget.concurrencyLimit) {
    await new Promise<void>((resolveWaiter, rejectWaiter) => {
      const waiter: DelegationWaiter = {
        resolve: () => {
          signal?.removeEventListener("abort", abort);
          resolveWaiter();
        },
        reject: reason => {
          signal?.removeEventListener("abort", abort);
          rejectWaiter(reason);
        },
      };
      const abort = () => {
        const index = budget.waiters.indexOf(waiter);
        if (index >= 0) budget.waiters.splice(index, 1);
        waiter.reject(signal?.reason ?? new DelegationLimitError("AGENT_DELEGATION_ABORTED", "等待根内并发槽时任务被取消"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      budget.waiters.push(waiter);
    });
    signal?.throwIfAborted();
  }
  budget.active += 1;
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      budget.active = Math.max(0, budget.active - 1);
      const waiter = budget.waiters.shift();
      waiter?.resolve();
    },
  };
}

export type DelegationExecutionContext = {
  rootSessionFile: string;
  rootRunId?: string;
  depth: number;
  grant: AgentTaskGrant;
  sessionFile?: string;
  parentFile?: string;
  taskId?: string;
  admission?: DelegationAdmission;
  /** 当前执行自身持有的活动槽释放器；父任务等待子任务时先释放，恢复执行前再取回。 */
  releaseHeldSlot?: () => void;
  reacquireHeldSlot?: () => Promise<void>;
};

const delegationContext = new AsyncLocalStorage<DelegationExecutionContext>();

export function runInDelegationContext<T>(context: DelegationExecutionContext, operation: () => Promise<T>): Promise<T> {
  return delegationContext.run(context, operation);
}

export function currentDelegationContext() {
  return delegationContext.getStore();
}

/** 无 runtime 接线时的兜底根键；按工作区共享配额，接线后由 rootSessionFile 精确分开。 */
export function fallbackRootSessionFile(cwd: string) {
  return `workspace:${resolve(cwd)}`;
}

export function resolveDelegationParentDepth(depth: number | undefined, context: DelegationExecutionContext | undefined) {
  const value = depth ?? context?.depth ?? 0;
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}