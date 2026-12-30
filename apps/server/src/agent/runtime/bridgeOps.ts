import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { lstat, mkdir, open, readFile, readdir, unlink, writeAtomic } from "@easyvideogen/file";
import { absentFileRevision, type BridgeWriteDisposition } from "@easyvideogen/node-shared/agentBridgeProtocol";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { resolveWorkspacePath, lockWorkspaceFiles } from "@/utils/workspace/files";
import { stableStringify } from "@/utils/media/modelOverrides";

/**
 * 桥接写入的持久操作账本（服务端唯一写入者）。
 * ACT: 一次画布/时间轴写操作的生命周期固定为 pending（已登记）→ dispatched（已授予唯一执行端代次）
 * → completed（有匹配执行见证）或 notExecuted（执行前拒绝/从未下发）；已下发但中断/目标不符/回执丢失
 * 进入 reconcileRequired，保留待核对，禁止重放。前端只通过受控结果接口提交执行见证，不再直接写本目录。
 */
export type BridgeOperationKind = "timeline" | "canvas";
export type BridgeOperationStatus = "pending" | "dispatched" | "completed" | "notExecuted" | "reconcileRequired";

/** 执行见证：由实际执行端在动作之后提交；服务端据此结算，不能凭文件 revision 独自推断。 */
export type BridgeOperationWitness = {
  at: string;
  executorGeneration: number;
  executed: boolean;
  argsHash?: string;
  executedCanvasPath?: string;
  resultCanvasPath?: string;
  resultRevision?: string;
  /** 完整规范化回执摘要；重复回执必须逐字段一致。 */
  evidenceHash?: string;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
};

export type BridgeOperationRecord = {
  version: 2;
  opId: string;
  kind: BridgeOperationKind;
  status: BridgeOperationStatus;
  /** ACT: 目标的人工接管代次（画布级）；受理时冻结，人工显式接管同一目标时递增，旧记录没有该字段时按 0 读取。 */
  ownerEpoch: number;
  /** ACT: 受理时冻结的各目标对象人工接管代次（objectId → epoch）；派发与落盘前逐项复核。 */
  objectEpochs?: Record<string, number>;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  name?: string;
  argsHash?: string;
  /** 入队/下发时冻结的目标画布或时间轴文档归属；普通读写都必须带完整路径。 */
  canvasPath?: string;
  /** 新建/切换/改名的来源路径（改名记录旧路径，切换记录源画布）。 */
  sourceCanvasPath?: string;
  /** 实际执行后解析出的目标路径（新建/改名后的新路径）。 */
  resultCanvasPath?: string;
  /** 目标意图：existing/read 普通操作、create 新建、switch 切换、rename 改名。 */
  targetIntent?: "existing" | "create" | "switch" | "rename";
  /** 下发前目标文件 revision（不存在用哨兵）；仅用于对账提示，不单独证明执行。 */
  baseRevision?: string;
  /** ACT: 本条命令依赖的前置切换/新建/改名 opId；前置未成功时整条不执行。 */
  dependsOnOpId?: string;
  /** 实际受控写入口核对的文档路径；时间轴为整份共享文档。 */
  documentPath?: string;
  baseState?: string;
  unverifiable?: boolean;
  executorGeneration?: number;
  dispatchedAt?: string;
  sessionFile?: string;
  rootSessionFile?: string;
  parentFile?: string;
  runId?: string;
  witness?: BridgeOperationWitness;
  result?: unknown;
  error?: string;
  unavailable?: boolean;
  cancelled?: boolean;
  executed?: boolean;
  reconcileReason?: string;
  reconciledAt?: string;
  /** ACT: 账本文件已损坏且无法读取时的合成记录标记；只用于上报待核对，不伪造执行见证。 */
  corrupt?: boolean;
};

/** 人工接管代次的目标键：工作区由 cwd 界定，画布与对象共同定位。 */
export type BridgeOwnerTarget = {
  canvasPath?: string;
  objectId?: string;
};

export type BeginBridgeOperationInput = {
  opId: string;
  kind: BridgeOperationKind;
  name?: string;
  /** 发起时目标的人工接管代次；缺省按 0 记录。 */
  ownerEpoch?: number;
  /** 受理时冻结的目标对象人工接管代次；缺省不登记对象级目标。 */
  objectEpochs?: Record<string, number>;
  args?: unknown;
  canvasPath?: string;
  sourceCanvasPath?: string;
  targetIntent?: "existing" | "create" | "switch" | "rename";
  baseRevision?: string;
  /** ACT: 本条命令依赖的前置切换/新建/改名 opId。 */
  dependsOnOpId?: string;
  /** 实际受控写入口核对的文档路径；时间轴为整份共享文档。 */
  documentPath?: string;
  baseState?: string;
  unverifiable?: boolean;
  sessionFile?: string;
  rootSessionFile?: string;
  parentFile?: string;
  runId?: string;
};

export type SettleBridgeOperationInput = {
  kind: BridgeOperationKind;
  executorGeneration: number;
  canvasPath?: string;
  executedCanvasPath?: string;
  resultCanvasPath?: string;
  resultRevision?: string;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
  argsHash?: string;
  /** 回执携带的见证摘要；与账本不一致时按身份冲突拒绝。 */
  evidenceHash?: string;
  /** 进入真实副作用前的拒绝/取消为 false；已执行（含业务失败）为 true。 */
  executed: boolean;
  /** ACT: 执行端对本次写盘的结算分类；reconcileRequired 表示请求已发出但无法确认服务端是否已提交。 */
  disposition?: BridgeWriteDisposition;
  unavailable?: boolean;
  args?: unknown;
  result?: unknown;
  error?: string;
  cancelled?: boolean;
};

export type SettleBridgeOperationOutcome =
  | "confirmed"
  | "duplicate"
  | "notExecuted"
  | "staleGeneration"
  | "reconcileRequired"
  /** ACT: 待核对终态已保留一份执行见证，本次又收到不同证据；只留晚到见证，不改终态。 */
  | "reconcileConflict"
  | "identityMismatch"
  | "forbidden"
  | "targetMismatch"
  | "invalidWitness"
  | "unknownOperation";

export type SettleBridgeOperationResult = { outcome: SettleBridgeOperationOutcome; record?: BridgeOperationRecord };

const opIdPattern = /^[A-Za-z0-9_-]{1,80}$/;
const locks = new Map<string, Promise<unknown>>();
const executorGenerations = new Map<string, number>();
const executorLocks = new Map<string, Promise<unknown>>();
const executorGenerationPath = (cwd: string) => join(cwd, ".agent/bridge/executor.json");
const executorLockPath = (cwd: string) => join(cwd, ".agent/bridge/executor.lock");
// ACT: 执行代次必须跨进程单调：多个 Server 进程共享同一工作区时用 O_EXCL lockfile 串行化读改写，
// 锁持有者崩溃遗留的锁按超时视为陈旧并回收。
const executorLockStaleMs = 15_000;
const nowIso = () => new Date().toISOString();

function operationsDirectory(cwd: string) {
  return join(cwd, ".agent/bridge/ops");
}

function witnessDirectory(cwd: string) {
  return join(cwd, ".agent/bridge/witness");
}

function operationPath(cwd: string, opId: string) {
  if (!opIdPattern.test(opId)) throw Object.assign(new Error("桥接操作标识无效"), { status: 400 });
  return join(operationsDirectory(cwd), `${opId}.json`);
}

function normalizePath(path: string | undefined) {
  if (!path) return undefined;
  const normalized = normalizeCanvasPath(path);
  return normalized || undefined;
}

const ownerEpochsPath = (cwd: string) => join(cwd, ".agent/bridge/owner.json");

type OwnerEpochStore = { version: 1; targets: Record<string, number> };

/** 目标键同时包含画布与对象；工作区由 cwd 界定，换工作区不会命同一条接管记录。 */
function ownerEpochKey(target: BridgeOwnerTarget) {
  return JSON.stringify([normalizePath(target.canvasPath) ?? null, target.objectId ?? null]);
}

async function readOwnerEpochStore(cwd: string): Promise<OwnerEpochStore> {
  let text: string;
  try {
    text = await readFile(ownerEpochsPath(cwd), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, targets: {} };
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return corruptLedger();
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return corruptLedger();
  const value = raw as { version?: unknown; targets?: unknown };
  if (value.version !== 1 || !value.targets || typeof value.targets !== "object" || Array.isArray(value.targets)) return corruptLedger();
  const targets: Record<string, number> = {};
  for (const [key, epoch] of Object.entries(value.targets as Record<string, unknown>)) {
    if (!Number.isSafeInteger(epoch) || (epoch as number) < 0) return corruptLedger();
    targets[key] = epoch as number;
  }
  return { version: 1, targets };
}

/** 读取目标当前的人工接管代次；从未接管过为 0，接管账本损坏时按待核对拒绝。 */
export async function readOwnerEpoch(cwd: string, target: BridgeOwnerTarget): Promise<number> {
  const store = await readOwnerEpochStore(cwd);
  return store.targets[ownerEpochKey(target)] ?? 0;
}

async function withPathLock<T>(path: string, operation: () => Promise<T> | T): Promise<T> {
  const previous = locks.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  const guard = next.catch(() => undefined);
  locks.set(path, guard);
  try { return await next; }
  finally { if (locks.get(path) === guard) locks.delete(path); }
}

/**
 * 导演发布提交与人工接管共用的提交临界区：最终改名及其前的授权复核在此串行，
 * 接管（递增 ownerEpoch）要么先完成并被复核看到，要么等提交结束后再递增，不能插进复核与改名之间。
 */
export async function withDirectorCommitLock<T>(cwd: string, operation: () => Promise<T> | T): Promise<T> {
  return withPathLock(ownerEpochsPath(cwd), async () => operation());
}

async function updateOwnerEpochStore<T>(cwd: string, mutate: (store: OwnerEpochStore) => T): Promise<T> {
  return withPathLock(ownerEpochsPath(cwd), async () => {
    const path = ownerEpochsPath(cwd);
    const store = await readOwnerEpochStore(cwd);
    const result = mutate(store);
    await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
    await writeAtomic(path, JSON.stringify(store, null, 2), { mode: 0o600 });
    return result;
  });
}

/** 显式人工接管：只递增指定目标（工作区、画布、对象）的代次，落盘后返回新代次。 */
export async function raiseOwnerEpoch(cwd: string, target: BridgeOwnerTarget): Promise<number> {
  return updateOwnerEpochStore(cwd, store => {
    const key = ownerEpochKey(target);
    const epoch = (store.targets[key] ?? 0) + 1;
    store.targets[key] = epoch;
    return epoch;
  });
}

export type OwnerEpochClaim = { raised: boolean; ownerEpoch: number };

/**
 * 按基线代次接管：只有客户端读到的代次仍等于当前值时才递增；
 * ACT: 代次不符说明目标已被别人（另一个窗口或另一次接管）改过，返回当前值让调用方刷新，不能覆盖。
 */
export async function claimOwnerEpoch(cwd: string, target: BridgeOwnerTarget, expectedOwnerEpoch: number): Promise<OwnerEpochClaim> {
  return updateOwnerEpochStore(cwd, store => {
    const key = ownerEpochKey(target);
    const ownerEpoch = store.targets[key] ?? 0;
    if (ownerEpoch !== expectedOwnerEpoch) return { raised: false, ownerEpoch };
    const raised = ownerEpoch + 1;
    store.targets[key] = raised;
    return { raised: true, ownerEpoch: raised };
  });
}

function corruptLedger(): never {
  throw Object.assign(new Error("桥接操作账本损坏，无法确认该操作是否已执行"), { code: "AGENT_BRIDGE_LEDGER_CORRUPT", status: 409 });
}

/** 账本损坏是安全的“未知”状态，调用方必须按待核对处理，不得当成“没有记录”。 */
export function isBridgeLedgerCorruptError(error: unknown) {
  return (error as { code?: string } | undefined)?.code === "AGENT_BRIDGE_LEDGER_CORRUPT";
}

/** 损坏账本的只读占位记录：opId 来自文件名，其余字段不伪造；仅用于上报待核对与结束本地等待者。 */
function corruptLedgerRecord(opId: string): BridgeOperationRecord {
  const at = nowIso();
  return {
    version: 2,
    opId,
    kind: "canvas",
    status: "reconcileRequired",
    ownerEpoch: 0,
    createdAt: at,
    updatedAt: at,
    corrupt: true,
    reconcileReason: "桥接操作账本损坏，无法确认该操作是否已执行；保留待核对，禁止重放",
    reconciledAt: at,
  };
}

/** 新建操作的落点必须是工作区内的 JSON 文档；绝对路径、上跳与非常规扩展名一律拒绝。 */
function isWorkspaceJsonPath(path: string | undefined) {
  const normalized = normalizePath(path);
  if (!normalized || !/\.json$/i.test(normalized)) return false;
  if (/^[\\/]/.test(normalized) || /^[a-z][a-z\d+.-]*:/i.test(normalized)) return false;
  return !normalized.split("/").includes("..");
}

function pathDirname(path: string | undefined) {
  const normalized = normalizePath(path);
  if (!normalized) return "";
  const index = normalized.lastIndexOf("/");
  return index < 0 ? "" : normalized.slice(0, index);
}

/** 新建画布只允许落在“发起该新建的执行画布”所在目录（空工作区首次建画布则为根目录）。 */
function createTargetDirectory(record: BridgeOperationRecord) {
  // ACT: 记录只存来源画布（执行端加载的已存在实例），新建落点不得脱离来源目录。
  return pathDirname(record.sourceCanvasPath);
}

/** 冻结的 create 目标校验：有预测路径必须精确命中；没预测路径时只允许同一目录下的新 JSON。 */
function createTargetAllowed(record: BridgeOperationRecord, target: string | undefined) {
  if (!isWorkspaceJsonPath(target)) return false;
  const predicted = normalizePath(record.canvasPath);
  if (predicted) return normalizePath(target) === predicted;
  return pathDirname(target) === createTargetDirectory(record);
}

function normalizeStatus(value: unknown): BridgeOperationStatus {
  return value === "completed" ? "completed"
    : value === "dispatched" ? "dispatched"
      : value === "notExecuted" ? "notExecuted"
        // ACT: v1 的 abandoned 表示“可能已落盘、禁止重放”，等同新契约的 reconcileRequired。
        : value === "abandoned" || value === "reconcileRequired" ? "reconcileRequired"
          : value === "pending" ? "pending" : corruptLedger();
}

function normalizeRecord(raw: unknown, opId: string): BridgeOperationRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return corruptLedger();
  const value = raw as Record<string, unknown>;
  if ((typeof value.opId === "string" && value.opId !== opId) || (value.opId !== undefined && typeof value.opId !== "string")) return corruptLedger();
  const kind = value.kind === "canvas" ? "canvas" : value.kind === "timeline" ? "timeline" : undefined;
  // ACT: 只要记录存在，结构不明确就必须 fail-closed；绝不降级为读取调用或允许接管重放。
  if (!kind) return corruptLedger();
  if (value.executorGeneration !== undefined && (!Number.isSafeInteger(value.executorGeneration) || (value.executorGeneration as number) < 1)) return corruptLedger();
  if (value.ownerEpoch !== undefined && (!Number.isSafeInteger(value.ownerEpoch) || (value.ownerEpoch as number) < 0)) return corruptLedger();
  let objectEpochs: Record<string, number> | undefined;
  if (value.objectEpochs !== undefined) {
    if (!value.objectEpochs || typeof value.objectEpochs !== "object" || Array.isArray(value.objectEpochs)) return corruptLedger();
    objectEpochs = {};
    for (const [objectId, epoch] of Object.entries(value.objectEpochs as Record<string, unknown>)) {
      if (!objectId || !Number.isSafeInteger(epoch) || (epoch as number) < 0) return corruptLedger();
      objectEpochs[objectId] = epoch as number;
    }
    if (!Object.keys(objectEpochs).length) objectEpochs = undefined;
  }
  if (value.targetIntent !== undefined && !["existing", "create", "switch", "rename"].includes(String(value.targetIntent))) return corruptLedger();
  const at = nowIso();
  const witness = value.witness && typeof value.witness === "object" ? value.witness as Record<string, unknown> : undefined;
  return {
    version: 2,
    opId,
    kind,
    status: normalizeStatus(value.status),
    // ACT: 旧账本记录没有人工接管代次，按 0 读取，避免升级后把历史操作判成他人的。
    ownerEpoch: typeof value.ownerEpoch === "number" ? value.ownerEpoch : 0,
    ...(objectEpochs ? { objectEpochs } : {}),
    // ACT: 外部只写完成回执时可能没有 createdAt；沿用其 updatedAt，避免回读时伪造出晚于完成时间的创建时间。
    createdAt: typeof value.createdAt === "string" ? value.createdAt : typeof value.updatedAt === "string" ? value.updatedAt : at,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : at,
    ...(typeof value.completedAt === "string" ? { completedAt: value.completedAt } : {}),
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(typeof value.argsHash === "string" ? { argsHash: value.argsHash } : {}),
    ...(typeof value.canvasPath === "string" ? { canvasPath: value.canvasPath } : {}),
    ...(typeof value.sourceCanvasPath === "string" ? { sourceCanvasPath: value.sourceCanvasPath } : {}),
    ...(typeof value.resultCanvasPath === "string" ? { resultCanvasPath: value.resultCanvasPath } : {}),
    ...(value.targetIntent === "create" || value.targetIntent === "switch" || value.targetIntent === "rename" ? { targetIntent: value.targetIntent } : {}),
    ...(typeof value.baseRevision === "string" ? { baseRevision: value.baseRevision } : {}),
    ...(typeof value.dependsOnOpId === "string" ? { dependsOnOpId: value.dependsOnOpId } : {}),
    ...(typeof value.documentPath === "string" ? { documentPath: value.documentPath } : {}),
    ...(typeof value.baseState === "string" ? { baseState: value.baseState } : {}),
    ...(value.unverifiable === true ? { unverifiable: true } : {}),
    ...(typeof value.executorGeneration === "number" ? { executorGeneration: value.executorGeneration } : {}),
    ...(typeof value.dispatchedAt === "string" ? { dispatchedAt: value.dispatchedAt } : {}),
    ...(typeof value.sessionFile === "string" ? { sessionFile: value.sessionFile } : {}),
    ...(typeof value.rootSessionFile === "string" ? { rootSessionFile: value.rootSessionFile } : {}),
    ...(typeof value.parentFile === "string" ? { parentFile: value.parentFile } : {}),
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    ...(witness && typeof witness.executorGeneration === "number" ? {
      witness: {
        at: typeof witness.at === "string" ? witness.at : at,
        executorGeneration: witness.executorGeneration,
        executed: witness.executed === true,
        ...(typeof witness.argsHash === "string" ? { argsHash: witness.argsHash } : {}),
        ...(typeof witness.executedCanvasPath === "string" ? { executedCanvasPath: witness.executedCanvasPath } : {}),
        ...(typeof witness.resultCanvasPath === "string" ? { resultCanvasPath: witness.resultCanvasPath } : {}),
        ...(typeof witness.resultRevision === "string" ? { resultRevision: witness.resultRevision } : {}),
        ...(typeof witness.evidenceHash === "string" ? { evidenceHash: witness.evidenceHash } : {}),
        ...(typeof witness.sessionFile === "string" ? { sessionFile: witness.sessionFile } : {}),
        ...(typeof witness.rootSessionFile === "string" ? { rootSessionFile: witness.rootSessionFile } : {}),
        ...(typeof witness.runId === "string" ? { runId: witness.runId } : {}),
      },
    } : {}),
    ...(Object.hasOwn(value, "result") ? { result: value.result } : {}),
    ...(typeof value.error === "string" && value.error ? { error: value.error } : {}),
    ...(value.unavailable === true ? { unavailable: true } : {}),
    ...(value.cancelled === true ? { cancelled: true } : {}),
    ...(typeof value.executed === "boolean" ? { executed: value.executed } : {}),
    ...(typeof value.reconcileReason === "string" ? { reconcileReason: value.reconcileReason } : {}),
    ...(typeof value.reconciledAt === "string" ? { reconciledAt: value.reconciledAt } : {}),
  };
}

/** 读取单个操作记录；不存在返回 undefined。损坏（SyntaxError）按待核对处理，不折算为“未执行”。 */
export async function readBridgeOperation(cwd: string, opId: string): Promise<BridgeOperationRecord | undefined> {
  let text: string;
  try {
    text = await readFile(operationPath(cwd, opId), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return normalizeRecord(JSON.parse(text), opId);
  } catch {
    // ACT: 账本损坏不能当“没有记录”而让执行端重复执行；抛明确错误，调用方按待核对处理。
    throw Object.assign(new Error("桥接操作账本损坏，无法确认该操作是否已执行"), { code: "AGENT_BRIDGE_LEDGER_CORRUPT", status: 409 });
  }
}

/** 参数摘要：内容相同视为同一操作；只用于审计与核对，不替代 opId 幂等。 */
export function bridgeOperationArgsHash(args: unknown) {
  return createHash("sha256").update(stableStringify(args ?? null)).digest("hex");
}

async function updateOperation(cwd: string, opId: string, mutate: (existing: BridgeOperationRecord | undefined) => BridgeOperationRecord | undefined) {
  const path = operationPath(cwd, opId);
  const previous = locks.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const existing = await readBridgeOperation(cwd, opId);
    const updated = mutate(existing);
    if (!updated) return existing;
    await mkdir(operationsDirectory(cwd), { recursive: true });
    await writeAtomic(path, JSON.stringify(updated, null, 2), { mode: 0o600 });
    return updated;
  });
  const guard = next.catch(() => undefined);
  locks.set(path, guard);
  try { return await next; }
  finally { if (locks.get(path) === guard) locks.delete(path); }
}

/** 同一 opId 的归属、目标、动作、规范化参数摘要不可变化；有意相同编辑必须用两个 opId。 */
function assertSameOperationIdentity(existing: BridgeOperationRecord, input: BeginBridgeOperationInput) {
  const sameEpochs = (left?: Record<string, number>, right?: Record<string, number>) => {
    const leftKeys = Object.keys(left ?? {});
    const rightKeys = Object.keys(right ?? {});
    return leftKeys.length === rightKeys.length && leftKeys.every(key => left?.[key] === right?.[key]);
  };
  const same = existing.kind === input.kind
    && (input.ownerEpoch === undefined || existing.ownerEpoch === input.ownerEpoch)
    && (input.objectEpochs === undefined || sameEpochs(existing.objectEpochs, input.objectEpochs))
    && existing.name === input.name
    && existing.argsHash === (input.args === undefined ? existing.argsHash : bridgeOperationArgsHash(input.args))
    && normalizePath(existing.canvasPath) === normalizePath(input.canvasPath)
    && normalizePath(existing.sourceCanvasPath) === normalizePath(input.sourceCanvasPath)
    && normalizePath(existing.documentPath) === normalizePath(input.documentPath)
    && existing.baseRevision === input.baseRevision
    && existing.dependsOnOpId === input.dependsOnOpId
    && existing.sessionFile === input.sessionFile
    && existing.rootSessionFile === input.rootSessionFile
    && existing.parentFile === input.parentFile
    && existing.runId === input.runId;
  if (!same) throw Object.assign(new Error("同一 opId 的操作身份、目标或参数发生了变化，已拒绝执行"), { status: 409, code: "AGENT_BRIDGE_OP_IDENTITY_CONFLICT" });
}

/** 发出桥接调用前落盘 pending；已下发/已完成/待核对的操作不重新打开。 */
export async function beginBridgeOperation(cwd: string, input: BeginBridgeOperationInput) {
  const at = nowIso();
  return updateOperation(cwd, input.opId, existing => {
    if (existing) assertSameOperationIdentity(existing, input);
    // ACT: 已下发或已有终态的操作不能借重投改写状态；同一 opId 的重试只能复用原记录。
    if (existing && existing.status !== "pending" && existing.status !== "notExecuted") return existing;
    return {
      version: 2,
      opId: input.opId,
      kind: input.kind,
      status: "pending",
      ownerEpoch: input.ownerEpoch ?? existing?.ownerEpoch ?? 0,
      ...(input.objectEpochs ?? existing?.objectEpochs ? { objectEpochs: { ...(input.objectEpochs ?? existing?.objectEpochs ?? {}) } } : {}),
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      ...(input.name ? { name: input.name } : existing?.name ? { name: existing.name } : {}),
      ...(input.args !== undefined ? { argsHash: bridgeOperationArgsHash(input.args) } : existing?.argsHash ? { argsHash: existing.argsHash } : {}),
      ...(input.canvasPath ? { canvasPath: input.canvasPath } : existing?.canvasPath ? { canvasPath: existing.canvasPath } : {}),
      ...(input.sourceCanvasPath ? { sourceCanvasPath: input.sourceCanvasPath } : existing?.sourceCanvasPath ? { sourceCanvasPath: existing.sourceCanvasPath } : {}),
      ...(input.targetIntent ? { targetIntent: input.targetIntent } : existing?.targetIntent ? { targetIntent: existing.targetIntent } : {}),
      ...(input.baseRevision ? { baseRevision: input.baseRevision } : existing?.baseRevision ? { baseRevision: existing.baseRevision } : {}),
      ...(input.dependsOnOpId ? { dependsOnOpId: input.dependsOnOpId } : existing?.dependsOnOpId ? { dependsOnOpId: existing.dependsOnOpId } : {}),
      ...(input.documentPath ? { documentPath: input.documentPath } : existing?.documentPath ? { documentPath: existing.documentPath } : {}),
      ...(input.baseState ? { baseState: input.baseState } : existing?.baseState ? { baseState: existing.baseState } : {}),
      ...(input.unverifiable === true || existing?.unverifiable === true ? { unverifiable: true } : {}),
      ...(input.sessionFile ? { sessionFile: input.sessionFile } : existing?.sessionFile ? { sessionFile: existing.sessionFile } : {}),
      ...(input.rootSessionFile ? { rootSessionFile: input.rootSessionFile } : existing?.rootSessionFile ? { rootSessionFile: existing.rootSessionFile } : {}),
      ...(input.parentFile ? { parentFile: input.parentFile } : existing?.parentFile ? { parentFile: existing.parentFile } : {}),
      ...(input.runId ? { runId: input.runId } : existing?.runId ? { runId: existing.runId } : {}),
    };
  });
}

async function acquireExecutorFileLock(cwd: string) {
  const path = executorLockPath(cwd);
  await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
  const deadline = Date.now() + 15_000;
  let delay = 2;
  for (;;) {
    try {
      const handle = await open(path, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { await handle.close(); }
      return () => unlink(path).catch(() => undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await lstat(path).catch(() => undefined);
      // ACT: 只按锁文件 mtime 判陈旧：持有者刚创建、内容尚未写完时必须视为有效，
      // 否则并发进程会把刚拿到的锁当半截文件回收，重新出现代次碰撞。
      if (!info) continue;
      if (Date.now() - info.mtimeMs > executorLockStaleMs) {
        await unlink(path).catch(() => undefined);
        if (Date.now() > deadline) throw Object.assign(new Error("等待桥接执行端代次锁超时，请稍后重试"), { status: 503, code: "AGENT_BRIDGE_EXECUTOR_LOCK_TIMEOUT" });
        continue;
      }
      if (Date.now() > deadline) throw Object.assign(new Error("等待桥接执行端代次锁超时，请稍后重试"), { status: 503, code: "AGENT_BRIDGE_EXECUTOR_LOCK_TIMEOUT" });
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 100);
    }
  }
}

/** 授予唯一执行端点：代次持久单调递增；重启、接管和旧事件回放都不能复用旧代次。 */
export async function nextBridgeExecutorGeneration(cwd: string) {
  const key = executorGenerationPath(cwd);
  const previous = executorLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const { path } = await resolveWorkspacePath(cwd, ".agent/bridge/executor.json", true);
    const releaseLockFile = await acquireExecutorFileLock(cwd);
    let release = () => {};
    try {
      try { release = lockWorkspaceFiles([path]); }
      catch (error) {
        // ACT: 同进程另有执行代次写入时短暂让出（锁文件已保证跨进程顺序），避免把并发申请误报为文件占用。
        if ((error as { code?: string }).code !== "EBUSY") throw error;
        release = () => {};
      }
      let persisted = 0;
      try {
        const value = JSON.parse(await readFile(path, "utf8")) as { generation?: unknown };
        if (!Number.isSafeInteger(value.generation) || (value.generation as number) < 0) return corruptLedger();
        persisted = value.generation as number;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") persisted = 0;
        else if (error instanceof SyntaxError) return corruptLedger();
        else throw error;
      }
      const generation = Math.max(executorGenerations.get(cwd) ?? 0, persisted) + 1;
      await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
      await writeAtomic(path, JSON.stringify({ version: 1, generation }, null, 2), { mode: 0o600 });
      executorGenerations.set(cwd, generation);
      return generation;
    } finally {
      release();
      releaseLockFile();
    }
  });
  const guard = next.catch(() => undefined);
  executorLocks.set(key, guard);
  try { return await next; }
  finally { if (executorLocks.get(key) === guard) executorLocks.delete(key); }
}

export async function dispatchBridgeOperation(cwd: string, opId: string, executorGeneration: number, isCurrent: () => boolean = () => true) {
  const at = nowIso();
  return updateOperation(cwd, opId, existing => {
    if (!existing || !isCurrent()) return existing;
    if (existing.status === "completed" || existing.status === "reconcileRequired" || existing.status === "dispatched") return existing;
    return {
      ...existing,
      status: "dispatched",
      executorGeneration,
      dispatchedAt: at,
      updatedAt: at,
      witness: undefined,
      result: undefined,
      error: undefined,
      cancelled: undefined,
      executed: undefined,
    };
  });
}

/** 授权准备与实际交付共用一个入口；只有明确尚未调用写端才撤回代次。 */
export async function dispatchPendingBridgeOperation<T>(cwd: string, record: BridgeOperationRecord, input: {
  isCurrent: () => boolean;
  prepare: (generation: number) => Promise<T>;
  deliver: (generation: number, prepared: T) => void;
}) {
  if (!input.isCurrent()) return;
  const generation = await nextBridgeExecutorGeneration(cwd);
  if (!input.isCurrent()) return;
  const prepared = await input.prepare(generation);
  if (!input.isCurrent()) return;
  const dispatched = await dispatchBridgeOperation(cwd, record.opId, generation, input.isCurrent);
  if (dispatched?.status !== "dispatched" || dispatched.executorGeneration !== generation) return;
  if (!input.isCurrent()) {
    await markBridgeOperationNotExecuted(cwd, record.opId, "执行端已变化，本次授权尚未交付", { executorGeneration: generation });
    return;
  }
  input.deliver(generation, prepared);
}

export async function markBridgeOperationNotExecuted(cwd: string, opId: string, reason: string, expected?: { executorGeneration?: number }) {
  const at = nowIso();
  return updateOperation(cwd, opId, existing => {
    if (!existing || existing.status === "completed" || existing.status === "reconcileRequired") return existing;
    // ACT: 已下发的记录只允许仍持有当前执行代次的调用方结算为未执行；旧代次迟到的清理不能覆盖新授权。
    if ((existing.status === "dispatched" || expected?.executorGeneration !== undefined) && existing.executorGeneration !== expected?.executorGeneration) return existing;
    return {
      ...existing,
      status: "notExecuted",
      updatedAt: at,
      executed: false,
      error: reason.slice(0, 2000),
      ...(existing.executorGeneration === undefined ? {} : {
        witness: {
          at,
          executorGeneration: existing.executorGeneration,
          executed: false,
          ...(existing.argsHash ? { argsHash: existing.argsHash } : {}),
        },
      }),
    };
  });
}

/** 已下发但中断、目标不符、回执丢失或部分执行：挂起待核对，禁止新端重复执行。 */
export async function markBridgeOperationReconcileRequired(cwd: string, opId: string, reason: string, expected?: { executorGeneration?: number }) {
  const at = nowIso();
  return updateOperation(cwd, opId, existing => {
    if (!existing || existing.status === "completed" || existing.status === "reconcileRequired") return existing;
    // ACT: 同上：只有当前代次能把已下发操作改判待核对，迟到超时/撤销不能污染新一代替换。
    if ((existing.status === "dispatched" || expected?.executorGeneration !== undefined) && existing.executorGeneration !== expected?.executorGeneration) return existing;
    return { ...existing, status: "reconcileRequired", updatedAt: at, reconcileReason: reason.slice(0, 2000), reconciledAt: at };
  });
}

/**
 * 接管/刷新时撤销旧执行端：已下发但未确认的操作统一转 reconcileRequired 并返回给调用方，
 * 由调用方终止等待；从未下发的 pending 保持原样，交给新窗口重新申请执行权。
 */
export async function revokeBridgeExecutor(cwd: string, options: { kind?: BridgeOperationKind; sessionFile?: string; rootSessionFile?: string } = {}) {
  let entries: string[];
  try {
    entries = (await readdir(operationsDirectory(cwd))) as unknown as string[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const revoked: BridgeOperationRecord[] = [];
  const dispatched: BridgeOperationRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const opId = entry.slice(0, -".json".length);
    let record: BridgeOperationRecord | undefined;
    try {
      record = await readBridgeOperation(cwd, opId);
    } catch (error) {
      // ACT: 损坏账本不能当成“没有记录”静默跳过：按待核对上报，并结束该 opId 的本地等待者。
      if (!isBridgeLedgerCorruptError(error)) throw error;
      console.warn("[agent] 桥接操作账本损坏，按待核对处理：", opId);
      revoked.push(corruptLedgerRecord(opId));
      continue;
    }
    if (!record || record.status !== "dispatched") continue;
    if (options.kind && record.kind !== options.kind) continue;
    if (options.sessionFile && record.sessionFile !== options.sessionFile && record.rootSessionFile !== options.sessionFile) continue;
    dispatched.push(record);
  }
  if (!dispatched.length) return revoked;
  // ACT: 撤销与写入端共用同一工作区文件锁：先拿到目标文件锁，再改账本，
  // 避免旧端“已通过身份/基线校验、接管之后才落盘”的窗口。拿不到锁说明写入仍在校验+落盘过程中，
  // 此时撤销旧代次/改账本会与写入端竞争且无法保证“不撤销任何操作”，整次接管必须失败（由 attach 返回 409），
  // 不能 catch 后继续撤销。
  let releaseTargets: () => void;
  try {
    releaseTargets = await lockBridgeTargetFiles(cwd, dispatched);
  } catch (error) {
    throw Object.assign(
      new Error(`接管失败：桥接目标文件仍被写入占用，本次没有撤销任何执行端：${error instanceof Error ? error.message : String(error)}`),
      { code: "AGENT_BRIDGE_TAKEOVER_BUSY", status: 409 },
    );
  }
  try {
    for (const record of dispatched) {
      const updated = await markBridgeOperationReconcileRequired(cwd, record.opId, "执行端被接管/刷新，已下发操作无法确认是否已执行；保留待核对，不重放", { executorGeneration: record.executorGeneration });
      if (updated?.status === "reconcileRequired" && updated.executorGeneration === record.executorGeneration) revoked.push(updated);
    }
  } finally {
    releaseTargets();
  }
  return revoked;
}

/** 待撤销操作涉及的目标文件锁；写入端（workspaces/files/write、rename）使用同一把进程内文件锁。 */
async function lockBridgeTargetFiles(cwd: string, records: BridgeOperationRecord[]) {
  const keys = new Set<string>();
  for (const record of records) {
    for (const candidate of [record.documentPath, record.canvasPath, record.sourceCanvasPath, record.resultCanvasPath]) {
      if (!candidate) continue;
      try { keys.add((await resolveWorkspacePath(cwd, candidate)).path); }
      catch { /* 越界/损坏路径不参与加锁，仍按账本撤销旧代次 */ }
    }
  }
  if (!keys.size) return () => {};
  // 文件锁是进程内非阻塞锁：写入正在校验+落盘时会短暂 EBUSY，有界等待后再抢。
  const deadline = Date.now() + 2000;
  for (;;) {
    try { return lockWorkspaceFiles([...keys]); }
    catch (error) {
      if ((error as { code?: string }).code !== "EBUSY" || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}

function receiptArgsHash(record: BridgeOperationRecord, input: SettleBridgeOperationInput) {
  if (input.argsHash) return input.argsHash;
  if (input.args !== undefined) return bridgeOperationArgsHash(input.args);
  return record.argsHash;
}

/**
 * 规范化见证摘要：结果路由、写入端与账本使用同一份字段顺序，重复回执必须逐字段一致。
 * 只包含可比较的身份/结果字段，不含时间戳等一次性信息。
 */
function receiptEvidence(record: BridgeOperationRecord, input: SettleBridgeOperationInput) {
  return {
    opId: record.opId,
    kind: record.kind,
    executed: input.executed === true,
    executorGeneration: input.executorGeneration,
    argsHash: receiptArgsHash(record, input) ?? null,
    executedCanvasPath: normalizePath(input.executedCanvasPath) ?? null,
    resultCanvasPath: normalizePath(input.resultCanvasPath) ?? null,
    resultRevision: input.resultRevision ?? null,
    sessionFile: input.sessionFile ?? record.sessionFile ?? null,
    rootSessionFile: input.rootSessionFile ?? record.rootSessionFile ?? null,
    runId: input.runId ?? record.runId ?? null,
    error: input.error ?? null,
    cancelled: input.cancelled === true,
    result: input.result === undefined ? null : input.result,
  };
}

function receiptEvidenceHash(record: BridgeOperationRecord, input: SettleBridgeOperationInput) {
  return createHash("sha256").update(stableStringify(receiptEvidence(record, input))).digest("hex");
}

/**
 * 回执携带的主体/参数/运行身份必须与账本登记一致。
 * ACT: 账本登记了主体后，回执缺失主体不再视为“旧客户端可直接通过”——按迁移条约要求刷新/升级；
 * 否则别的窗口/会话可以凭 callId 结算别人的操作。
 */
function receiptIdentityMismatch(record: BridgeOperationRecord, input: SettleBridgeOperationInput) {
  if (input.argsHash && record.argsHash && input.argsHash !== record.argsHash) return true;
  if (input.args !== undefined && record.argsHash && bridgeOperationArgsHash(input.args) !== record.argsHash) return true;
  const sessions = [record.sessionFile, record.rootSessionFile].filter((value): value is string => !!value);
  if (sessions.length && (!input.sessionFile || !sessions.includes(input.sessionFile))) return true;
  if (record.rootSessionFile && input.rootSessionFile !== record.rootSessionFile) return true;
  if (record.runId && input.runId !== record.runId) return true;
  return false;
}

/** 只有执行代次仍是登记代次时，错误目标才可结算为待核对；否则不改变线上操作的终态。 */
function targetReceiptMismatch(record: BridgeOperationRecord, input: SettleBridgeOperationInput) {
  const targetIntent = record.targetIntent ?? "existing";
  const expected = normalizePath(record.canvasPath);
  // ACT: 新建回执的落点也要按冻结目标/来源目录核对，不能换个目录的同名 JSON 就算成功。
  if (targetIntent === "create") return !createTargetAllowed(record, normalizePath(input.resultCanvasPath ?? input.executedCanvasPath));
  const actual = normalizePath(input.executedCanvasPath ?? input.resultCanvasPath);
  if (!actual) return true;
  // ACT: 普通写、切换与改名都必须落在规范化后的完整路径；禁止同名 basename 或别目录画布冒充目标。
  if (targetIntent === "existing" || targetIntent === "switch" || targetIntent === "rename") return actual !== expected;
  return true;
}

function sameWitness(record: BridgeOperationRecord, input: SettleBridgeOperationInput): boolean {
  const witness = record.witness;
  if (!witness) return false;
  const evidenceHash = receiptEvidenceHash(record, input);
  if (witness.evidenceHash) return witness.evidenceHash === evidenceHash;
  // ACT: 兼容没有 evidenceHash 的旧账本；逐字段比较必须覆盖落点、主体与运行身份。
  return witness.executorGeneration === input.executorGeneration
    && witness.executed === input.executed
    && (record.argsHash ?? "") === (receiptArgsHash(record, input) ?? "")
    && normalizePath(witness.executedCanvasPath) === normalizePath(input.executedCanvasPath)
    && normalizePath(witness.resultCanvasPath) === normalizePath(input.resultCanvasPath)
    && (witness.resultRevision ?? "") === (input.resultRevision ?? "")
    && (record.error ?? "") === (input.error ?? "");
}

async function writeLateWitness(cwd: string, record: BridgeOperationRecord, input: SettleBridgeOperationInput, outcome: SettleBridgeOperationOutcome) {
  try {
    await mkdir(witnessDirectory(cwd), { recursive: true });
    const at = nowIso();
    // ACT: 同一毫秒内的多条晚到见证不能互相覆盖，文件名加随机后缀。
    const name = `${record.opId}-g${input.executorGeneration}-${Date.now()}-${randomUUID().slice(0, 8)}.json`;
    await writeAtomic(join(witnessDirectory(cwd), name), JSON.stringify({
      version: 1,
      opId: record.opId,
      kind: record.kind,
      outcome,
      receivedAt: at,
      expected: { executorGeneration: record.executorGeneration ?? null, canvasPath: record.canvasPath ?? null, sourceCanvasPath: record.sourceCanvasPath ?? null, status: record.status },
      receipt: {
        executorGeneration: input.executorGeneration,
        canvasPath: input.canvasPath ?? null,
        executedCanvasPath: input.executedCanvasPath ?? null,
        resultCanvasPath: input.resultCanvasPath ?? null,
        resultRevision: input.resultRevision ?? null,
        executed: input.executed,
        argsHash: receiptArgsHash(record, input) ?? null,
        evidenceHash: receiptEvidenceHash(record, input),
        sessionFile: input.sessionFile ?? record.sessionFile ?? null,
        rootSessionFile: input.rootSessionFile ?? record.rootSessionFile ?? null,
        runId: input.runId ?? record.runId ?? null,
        error: input.error ?? null,
      },
    }, null, 2), { mode: 0o600 });
  } catch (error) {
    console.warn("[agent] 保存晚到桥接见证失败：", error);
  }
}

/**
 * 结算一次执行见证。校验顺序固定：工作区/目标 → 操作身份 → 已下发代次 → 见证摘要；
 * 只有当前代次的待结算操作可以被结算一次；晚到/冲突见证只留证据，不改变终态。
 */
export async function settleBridgeOperation(cwd: string, opId: string, input: SettleBridgeOperationInput): Promise<SettleBridgeOperationResult> {
  const at = nowIso();
  let outcome: SettleBridgeOperationOutcome = "unknownOperation";
  // ACT: 接管撤销的待核对记录没有执行见证，本次回执直接补进账本；它已经是最新证据，不再另写晚到见证文件。
  let witnessRecordedInLedger = false;
  const record = await updateOperation(cwd, opId, existing => {
    if (!existing) { outcome = "unknownOperation"; return undefined; }
    if (existing.kind !== input.kind) { outcome = "identityMismatch"; return existing; }
    // ACT: 回执主体（会话/根会话/run）与参数摘要必须与账本登记一致；冲突只留证据，不改终态，
    // 且必须先于“重复回执只读重取”判定，防止别的会话拿 callId 读出已完成操作的结果。
    if (receiptIdentityMismatch(existing, input)) { outcome = "identityMismatch"; return existing; }
    if (existing.status === "completed") {
      outcome = sameWitness(existing, input) ? "duplicate" : "identityMismatch";
      return existing;
    }
    // ACT: 待核对是终态；同一份证据的重复回执只读返回（不得每次新增见证文件），
    // 不同证据只写晚到见证保留冲突，不改变终态。
    if (existing.status === "reconcileRequired") {
      const evidenceHash = receiptEvidenceHash(existing, input);
      if (existing.witness?.evidenceHash === evidenceHash) {
        outcome = "duplicate";
        return existing;
      }
      if (existing.witness?.evidenceHash) {
        outcome = "reconcileConflict";
        return existing;
      }
      // ACT: 接管撤销产生的待核对没有见证；用本次回执补见证（仍是待核对），后续同证据回执即可幂等读取。
      witnessRecordedInLedger = true;
      outcome = "reconcileRequired";
      const argsHash = receiptArgsHash(existing, input);
      return {
        ...existing,
        updatedAt: at,
        witness: {
          at,
          executorGeneration: input.executorGeneration,
          executed: input.executed,
          ...(argsHash ? { argsHash } : {}),
          ...(input.executedCanvasPath ? { executedCanvasPath: input.executedCanvasPath } : {}),
          ...(input.resultCanvasPath ? { resultCanvasPath: input.resultCanvasPath } : {}),
          ...(input.resultRevision ? { resultRevision: input.resultRevision } : {}),
          evidenceHash,
          ...(input.sessionFile ?? existing.sessionFile ? { sessionFile: input.sessionFile ?? existing.sessionFile } : {}),
          ...(input.rootSessionFile ?? existing.rootSessionFile ? { rootSessionFile: input.rootSessionFile ?? existing.rootSessionFile } : {}),
          ...(input.runId ?? existing.runId ? { runId: input.runId ?? existing.runId } : {}),
        },
      };
    }
    // ACT: 写前拒绝的 notExecuted 是终态；身份一致且仍声明未执行的重复回执只读原结算，
    // 不再要求路径/error 逐字段一致（本地未执行见证字段不完整）。
    if (existing.status === "notExecuted") {
      if (!input.executed) {
        outcome = "duplicate";
        return existing;
      }
      // ACT: 账本记未执行而执行端声称已执行，说明本次可能已落盘；必须转待核对并保留冲突证据，不得静默 confirmed。
      outcome = "reconcileConflict";
      const argsHash = receiptArgsHash(existing, input);
      return {
        ...existing,
        status: "reconcileRequired",
        updatedAt: at,
        reconciledAt: at,
        reconcileReason: "执行端回报已执行，但账本登记为未执行；无法确认是否已落盘，保留待核对，禁止重放",
        ...(input.error ? { error: input.error } : {}),
        witness: {
          at,
          executorGeneration: input.executorGeneration,
          executed: true,
          ...(argsHash ? { argsHash } : {}),
          ...(input.executedCanvasPath ? { executedCanvasPath: input.executedCanvasPath } : {}),
          ...(input.resultCanvasPath ? { resultCanvasPath: input.resultCanvasPath } : {}),
          ...(input.resultRevision ? { resultRevision: input.resultRevision } : {}),
          evidenceHash: receiptEvidenceHash(existing, input),
          ...(input.sessionFile ?? existing.sessionFile ? { sessionFile: input.sessionFile ?? existing.sessionFile } : {}),
          ...(input.rootSessionFile ?? existing.rootSessionFile ? { rootSessionFile: input.rootSessionFile ?? existing.rootSessionFile } : {}),
          ...(input.runId ?? existing.runId ? { runId: input.runId ?? existing.runId } : {}),
        },
      };
    }
    if (existing.status !== "dispatched") { outcome = "invalidWitness"; return existing; }
    const generationMatches = existing.executorGeneration !== undefined && existing.executorGeneration === input.executorGeneration;
    if (!generationMatches) {
      outcome = "staleGeneration";
      // ACT: 陈旧的未执行回执不影响当前代次；陈旧的已执行见证说明可能存在真实副作用，必须停止自动重放。
      if (!input.executed) return existing;
      return {
        ...existing,
        status: "reconcileRequired",
        updatedAt: at,
        reconcileReason: "收到失效代次的已执行回执，无法确认是否已落盘，保留待核对，禁止自动重放",
        reconciledAt: at,
      };
    }
    if (input.unavailable && (input.executed || input.disposition === "reconcileRequired")) {
      outcome = "invalidWitness";
      return existing;
    }
    // ACT: 写请求已发出但连接中断/缺服务端提交证据时，执行端明确登记待核对；
    // 不看 executed 字段（此时无法证明落点），保留见证供重复回执幂等读取。
    if (input.disposition === "reconcileRequired") {
      outcome = "reconcileRequired";
      const reconcileArgsHash = receiptArgsHash(existing, input);
      return {
        ...existing,
        ...(input.sessionFile ?? existing.sessionFile ? { sessionFile: input.sessionFile ?? existing.sessionFile } : {}),
        ...(input.rootSessionFile ?? existing.rootSessionFile ? { rootSessionFile: input.rootSessionFile ?? existing.rootSessionFile } : {}),
        ...(input.runId ?? existing.runId ? { runId: input.runId ?? existing.runId } : {}),
        status: "reconcileRequired",
        updatedAt: at,
        reconciledAt: at,
        reconcileReason: (input.error ?? "写请求已发出但无法确认服务端是否已提交，保留待核对，禁止自动重放").slice(0, 2000),
        ...(input.error ? { error: input.error } : {}),
        witness: {
          at,
          executorGeneration: input.executorGeneration,
          executed: false,
          ...(reconcileArgsHash ? { argsHash: reconcileArgsHash } : {}),
          ...(input.resultRevision ? { resultRevision: input.resultRevision } : {}),
          evidenceHash: receiptEvidenceHash(existing, input),
          ...(input.sessionFile ?? existing.sessionFile ? { sessionFile: input.sessionFile ?? existing.sessionFile } : {}),
          ...(input.rootSessionFile ?? existing.rootSessionFile ? { rootSessionFile: input.rootSessionFile ?? existing.rootSessionFile } : {}),
          ...(input.runId ?? existing.runId ? { runId: input.runId ?? existing.runId } : {}),
        },
      };
    }
    // ACT: 代次匹配后，执行端回报的落点必须与冻结目标一致；但未执行的拒绝/取消没有副作用，
    // 不因缺少落点被判成待核对（旧客户端未带回 executedCanvasPath 时仍按 notExecuted 结算）。
    if (input.executed && targetReceiptMismatch(existing, input)) {
      outcome = "targetMismatch";
      return {
        ...existing,
        status: "reconcileRequired",
        updatedAt: at,
        reconcileReason: "执行端回报的落点与冻结目标不一致，无法确认执行位置；保留待核对，禁止重放",
        reconciledAt: at,
      };
    }
    const argsHash = receiptArgsHash(existing, input);
    const witness: BridgeOperationWitness = {
      at,
      executorGeneration: input.executorGeneration,
      executed: input.executed,
      ...(argsHash ? { argsHash } : {}),
      ...(input.executedCanvasPath ? { executedCanvasPath: input.executedCanvasPath } : {}),
      ...(input.resultCanvasPath ? { resultCanvasPath: input.resultCanvasPath } : {}),
      ...(input.resultRevision ? { resultRevision: input.resultRevision } : {}),
      evidenceHash: receiptEvidenceHash(existing, input),
      ...(input.sessionFile ?? existing.sessionFile ? { sessionFile: input.sessionFile ?? existing.sessionFile } : {}),
      ...(input.rootSessionFile ?? existing.rootSessionFile ? { rootSessionFile: input.rootSessionFile ?? existing.rootSessionFile } : {}),
      ...(input.runId ?? existing.runId ? { runId: input.runId ?? existing.runId } : {}),
    };
    const identity = {
      ...(input.sessionFile ?? existing.sessionFile ? { sessionFile: input.sessionFile ?? existing.sessionFile } : {}),
      ...(input.rootSessionFile ?? existing.rootSessionFile ? { rootSessionFile: input.rootSessionFile ?? existing.rootSessionFile } : {}),
      ...(input.runId ?? existing.runId ? { runId: input.runId ?? existing.runId } : {}),
    };
    if (!input.executed) {
      outcome = "notExecuted";
      return {
        ...existing,
        ...identity,
        status: "notExecuted",
        updatedAt: at,
        executed: false,
        ...(input.error ? { error: input.error } : {}),
        // ACT: 写前未执行但回执带回了可信结果（例如 rePreview 新预览）时保留它，供 Agent 重新确认。
        ...(Object.hasOwn(input, "result") ? { result: input.result } : {}),
        witness,
      };
    }
    outcome = "confirmed";
    return {
      ...existing,
      ...identity,
      status: "completed",
      updatedAt: at,
      completedAt: at,
      executed: true,
      witness,
      ...(input.resultCanvasPath ? { resultCanvasPath: input.resultCanvasPath } : {}),
      ...(Object.hasOwn(input, "result") ? { result: input.result } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(input.cancelled === true ? { cancelled: true } : {}),
    };
  });
  // ACT: outcome 在锁回调内赋值，显式断言避免 TypeScript 把它窄化成初值。
  const settledOutcome = outcome as SettleBridgeOperationOutcome;
  if (record && !witnessRecordedInLedger && settledOutcome !== "confirmed" && settledOutcome !== "duplicate" && settledOutcome !== "notExecuted") {
    await writeLateWitness(cwd, record, input, settledOutcome);
  }
  // ACT: 离线时登记的 browserBound 桥步骤随回执收口；未跟踪的 opId 在 complete 内直接忽略。
  if (record?.sessionFile) {
    // ACT: 待核对记录的同证据重复回执也是 duplicate，但它没有变成“已完成”，不能把桥步骤收口成 done。
    const stepStatus = settledOutcome === "confirmed" || (settledOutcome === "duplicate" && record.status === "completed")
      ? "done"
      : settledOutcome === "notExecuted" ? "failed" : "reconcileRequired";
    void import("@/agent/runtime/productionState")
      .then(ps => ps.completeBrowserBridgeStep(cwd, record!.sessionFile, opId, stepStatus))
      .catch(error => console.warn("[agent] 收口浏览器桥步骤失败：", error));
  }
  return { outcome: settledOutcome, ...(record ? { record } : {}) };
}

/**
 * 目标文件（画布/时间轴文档）当前 revision。只有 ENOENT 才是“不存在”；
 * 权限、IO、超时等错误必须上抛，不能折算成空文件让调用方误判为可重放。
 */
/**
 * ACT: 排队写操作的依赖结算令牌。桥内命令只认前置操作实际返回的目标与版本：
 * 前置未成功时整条不派发；前置成功后用它返回的路径/revision 继续。
 */
export type BridgeQueueToken = {
  opId: string;
  settled: boolean;
  ok: boolean;
  canvasPath?: string;
  revision?: string;
  error?: string;
  /** ACT: 结算分类；未结算时 undefined。executed/notExecuted 可被后续读取重启，reconcileRequired 保留。 */
  disposition?: BridgeWriteDisposition;
  /** ACT: 本 token 关联的规范化文档路径；改名成功后迁移到实际落点。 */
  documentPath?: string;
  /** ACT: 本次写直接作用的目标对象；后续同文档写只有在对象重叠时才视为真正依赖。 */
  objectIds?: string[];
  /** ACT: 新建/切换/改名等结构操作失败的投影影响必须阻断依赖命令。 */
  structural?: boolean;
  wait: Promise<void>;
  resolve: () => void;
};

export function createBridgeQueueToken(opId: string): BridgeQueueToken {
  let resolve!: () => void;
  const wait = new Promise<void>(resolvePromise => { resolve = resolvePromise; });
  return { opId, settled: false, ok: false, wait, resolve };
}

/**
 * ACT: 失败回执的依赖分类。执行端明确回报的 disposition 优先：
 * notExecuted 表示写前拒绝/已证明未落盘；executed/reconcileRequired 表示已有副作用或结果不明，只能待核对。
 * 只有回执没带分类时才按“是否已下发”保守归类，不能把已下发的失败当成未执行而放开重放。
 */
export function bridgeFailureDisposition(
  response: { disposition?: BridgeWriteDisposition; executed?: boolean },
  dispatched: boolean,
): BridgeWriteDisposition {
  if (response.disposition === "notExecuted") return "notExecuted";
  if (response.disposition === "reconcileRequired" || response.disposition === "executed") return "reconcileRequired";
  if (response.executed === false && !dispatched) return "notExecuted";
  return dispatched ? "reconcileRequired" : "notExecuted";
}

export function settleBridgeQueueToken(token: BridgeQueueToken | undefined, outcome: { ok: boolean; disposition?: BridgeWriteDisposition; canvasPath?: string; revision?: string; error?: string }) {
  if (!token || token.settled) return;
  token.settled = true;
  token.ok = outcome.ok;
  token.disposition = outcome.disposition;
  token.canvasPath = outcome.canvasPath;
  token.revision = outcome.revision;
  token.error = outcome.error;
  token.resolve();
}

/**
 * ACT: 桥内命令的依赖令牌只按服务端账本状态结算；读账本最准，读不到时用调用方给的 fallback。
 * 账本损坏/读取失败一律 fail-closed 按 reconcileRequired，不能把它当成“未执行”而放开重试。
 */
export async function settleBridgeQueueTokenFromLedger(cwd: string, token: BridgeQueueToken | undefined, fallback: BridgeWriteDisposition): Promise<void> {
  if (!token || token.settled) return;
  let disposition = fallback;
  let record: BridgeOperationRecord | undefined;
  try {
    record = await readBridgeOperation(cwd, token.opId);
  } catch {
    disposition = "reconcileRequired";
  }
  if (record) {
    // ACT: pending 表示账本只登记、从未下发，等于已证明未执行；先把账本落成 notExecuted，
    // 否则后续 scanPendingBridgeOperations 又会把它收口成待核对，产生噪声。落盘失败忽略（token 仍按 pending 结算）。
    if (record.status === "pending") {
      await markBridgeOperationNotExecuted(cwd, token.opId, "未下发链路已按未执行结算").catch(() => undefined);
    }
    disposition = record.status === "completed" ? "executed"
      : record.status === "notExecuted" || record.status === "pending" ? "notExecuted"
        : "reconcileRequired";
    token.documentPath = token.documentPath ?? record.documentPath;
  }
  settleBridgeQueueToken(token, {
    ok: disposition === "executed",
    disposition,
    ...(record?.witness?.resultRevision ? { revision: record.witness.resultRevision } : {}),
    ...(record?.error ? { error: record.error } : {}),
    ...(record?.resultCanvasPath ? { canvasPath: record.resultCanvasPath } : {}),
  });
}

export async function readWorkspaceFileRevision(cwd: string, relativePath: string | undefined) {
  if (!relativePath) return absentFileRevision;
  try {
    const { path } = await resolveWorkspacePath(cwd, relativePath);
    const bytes = await readFile(path);
    return createHash("sha256").update(bytes).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as { status?: number }).status === 404) return absentFileRevision;
    throw error;
  }
}

/** 受理时读取并冻结画布与目标对象的当前人工接管代次；调用方不得沿用请求自填值。 */
export async function readBridgeOwnerSnapshot(cwd: string, target: { canvasPath?: string; objectIds?: readonly string[] }): Promise<{ ownerEpoch: number; objectEpochs?: Record<string, number> }> {
  const canvasPath = normalizePath(target.canvasPath);
  const ownerEpoch = canvasPath ? await readOwnerEpoch(cwd, { canvasPath }) : 0;
  const objectEpochs: Record<string, number> = {};
  for (const objectId of new Set(target.objectIds ?? [])) {
    if (!objectId) continue;
    objectEpochs[objectId] = await readOwnerEpoch(cwd, { ...(canvasPath ? { canvasPath } : {}), objectId });
  }
  return { ownerEpoch, ...(Object.keys(objectEpochs).length ? { objectEpochs } : {}) };
}

/**
 * 派发/落盘前对照受理时冻结的代次与当前代次：画布或任一目标对象被人工接管过就过期。
 * 返回拒绝原因；undefined 表示仍可执行。
 */
export async function bridgeOwnerEpochStaleReason(cwd: string, record: Pick<BridgeOperationRecord, "canvasPath" | "documentPath" | "ownerEpoch" | "objectEpochs">): Promise<string | undefined> {
  const canvasPath = normalizePath(record.canvasPath ?? record.documentPath);
  if (!canvasPath) return undefined;
  if ((await readOwnerEpoch(cwd, { canvasPath })) > record.ownerEpoch) return "目标已被人工接管，本次写入没有执行";
  for (const [objectId, frozen] of Object.entries(record.objectEpochs ?? {})) {
    if ((await readOwnerEpoch(cwd, { canvasPath, objectId })) > frozen) return "目标对象已被人工接管，本次写入没有执行";
  }
  return undefined;
}

function bridgeWriteConflict(message: string, code: string, status = 409) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * 受控写入口（工作区文件保存）在真正落盘前复核桥接操作身份：账本存在、已下发、代次匹配、
 * 目标路径与登记的目标/文档一致，且下发基线仍是磁盘当前版本。校验与 CAS 写在同一把文件锁内完成。
 * 返回应使用的写入基线（时间轴整份文档为共享文档路径）。
 */
export async function verifyBridgeApprovedWrite(cwd: string, relativePath: string, input: {
  opId: string;
  executorGeneration: number;
  kind?: BridgeOperationKind;
  sessionFile?: string;
}): Promise<{ expectedRevision?: string; record: BridgeOperationRecord }> {
  const record = await readBridgeOperation(cwd, input.opId);
  if (!record) throw bridgeWriteConflict("桥接操作不存在，写入已拒绝", "AGENT_BRIDGE_OP_UNKNOWN");
  if (record.status !== "dispatched") throw bridgeWriteConflict("桥接操作不在已下发状态，写入已拒绝", "AGENT_BRIDGE_OP_NOT_DISPATCHED");
  if (record.executorGeneration === undefined || record.executorGeneration !== input.executorGeneration) {
    throw bridgeWriteConflict("桥接执行代次已失效，写入已拒绝", "AGENT_BRIDGE_OP_STALE_GENERATION");
  }
  if (input.kind && record.kind !== input.kind) throw bridgeWriteConflict("桥接操作类型不匹配，写入已拒绝", "AGENT_BRIDGE_KIND_MISMATCH");
  if (input.sessionFile) {
    const sessions = [record.sessionFile, record.rootSessionFile].filter((value): value is string => !!value);
    if (sessions.length && !sessions.includes(input.sessionFile)) {
      throw bridgeWriteConflict("回执主体与桥接登记不一致，写入已拒绝", "AGENT_BRIDGE_SESSION_MISMATCH", 403);
    }
  }
  // ACT: 受理时冻结的画布/对象代次传到这里复核；下发后发生人工接管时，即使身份与基线都匹配也必须拒绝落盘。
  const staleOwner = await bridgeOwnerEpochStaleReason(cwd, record);
  if (staleOwner) throw bridgeWriteConflict(`${staleOwner}；本次写入未落盘，请重新读取核对后重试`, "AGENT_BRIDGE_OWNER_EPOCH_STALE");
  const target = normalizePath(relativePath);
  const approved = [record.canvasPath, record.documentPath, record.sourceCanvasPath, record.resultCanvasPath].map(normalizePath);
  // ACT: 新建也必须命中冻结目标（有预测路径时精确匹配）或来源目录内的新 JSON，
  // 不能凭 create 身份往工作区任意位置写 JSON。
  const allowed = record.targetIntent === "create" ? createTargetAllowed(record, target) : !!target && approved.includes(target);
  if (!allowed) throw bridgeWriteConflict("写入目标与桥接登记的文档不一致，写入已拒绝", "AGENT_BRIDGE_TARGET_MISMATCH");
  if (record.baseRevision === undefined) return { record };
  const current = await readWorkspaceFileRevision(cwd, relativePath);
  if (current !== record.baseRevision) {
    throw bridgeWriteConflict("文件基线在下发后已变化，本次写入未落盘；请重新读取后再保存", "AGENT_BRIDGE_BASE_MISMATCH");
  }
  return { expectedRevision: current, record };
}

/**
 * ACT: 节点生成等外部副作用在真正提交前复核桥执行代次。
 * 接管/撤销会把已下发操作转 reconcileRequired（或无记录/换代次），旧执行端不得再建单付费。
 */
export async function assertBridgeExecutorCurrent(cwd: string, opId: string, executorGeneration: number) {
  const record = await readBridgeOperation(cwd, opId);
  if (!record) throw bridgeWriteConflict("桥接操作不存在，外部动作已拒绝", "AGENT_BRIDGE_OP_UNKNOWN");
  if (record.status !== "dispatched") {
    throw bridgeWriteConflict("桥接操作不在已下发状态（可能已被接管/撤销/结算），外部动作已拒绝", "AGENT_BRIDGE_OP_NOT_DISPATCHED");
  }
  if (record.executorGeneration === undefined || record.executorGeneration !== executorGeneration) {
    throw bridgeWriteConflict("桥接执行代次已失效，外部动作已拒绝", "AGENT_BRIDGE_OP_STALE_GENERATION");
  }
  // ACT: 供应商提交前也要复核受理时冻结的 ownerEpoch；人工接管后旧任务不得借执行代次继续提交。
  const staleOwner = await bridgeOwnerEpochStaleReason(cwd, record);
  if (staleOwner) throw bridgeWriteConflict(`${staleOwner}；外部动作已拒绝，请重新读取核对后重试`, "AGENT_BRIDGE_OWNER_EPOCH_STALE");
  return record;
}

/**
 * ACT: 改名是桥接写操作，真正落盘前必须在同一文件锁内复核操作身份、代次、来源/目的路径与来源基线；
 * 不能走不带身份的普通文件 rename。
 */
export async function verifyBridgeApprovedRename(cwd: string, sourcePath: string, targetPath: string, input: {
  opId: string;
  executorGeneration: number;
  sessionFile?: string;
}): Promise<BridgeOperationRecord> {
  const record = await readBridgeOperation(cwd, input.opId);
  if (!record) throw bridgeWriteConflict("桥接操作不存在，改名已拒绝", "AGENT_BRIDGE_OP_UNKNOWN");
  if (record.status !== "dispatched") throw bridgeWriteConflict("桥接操作不在已下发状态，改名已拒绝", "AGENT_BRIDGE_OP_NOT_DISPATCHED");
  if (record.executorGeneration === undefined || record.executorGeneration !== input.executorGeneration) {
    throw bridgeWriteConflict("桥接执行代次已失效，改名已拒绝", "AGENT_BRIDGE_OP_STALE_GENERATION");
  }
  if (record.kind !== "canvas") throw bridgeWriteConflict("桥接操作类型不匹配，改名已拒绝", "AGENT_BRIDGE_KIND_MISMATCH");
  if (input.sessionFile) {
    const sessions = [record.sessionFile, record.rootSessionFile].filter((value): value is string => !!value);
    if (sessions.length && !sessions.includes(input.sessionFile)) {
      throw bridgeWriteConflict("回执主体与桥接登记不一致，改名已拒绝", "AGENT_BRIDGE_SESSION_MISMATCH", 403);
    }
  }
  if (record.targetIntent !== "rename") throw bridgeWriteConflict("桥接操作不是改名意图，改名已拒绝", "AGENT_BRIDGE_TARGET_MISMATCH");
  const source = normalizePath(sourcePath);
  const target = normalizePath(targetPath);
  if (!source || !target || source !== normalizePath(record.sourceCanvasPath) || target !== normalizePath(record.canvasPath)) {
    throw bridgeWriteConflict("改名目标与桥接登记的旧路径/新路径不一致，改名已拒绝", "AGENT_BRIDGE_TARGET_MISMATCH");
  }
  if (record.baseRevision !== undefined) {
    const current = await readWorkspaceFileRevision(cwd, record.sourceCanvasPath);
    if (current !== record.baseRevision) {
      throw bridgeWriteConflict("来源画布基线在下发后已变化，改名未执行；请重新读取后再改名", "AGENT_BRIDGE_BASE_MISMATCH");
    }
  }
  return record;
}

/**
 * 扫描持久桥接操作账本里的非终态记录（进程重启/换窗口后内存等待已丢失）。
 * 只读账本，不改状态；由运行时统一转 reconcileRequired 并写制作 gap，交给主 Agent 核对，不重放。
 * activeOpIds 用于接管场景：当前进程仍在等待结果的调用不能误标待核对。
 */
export async function scanPendingBridgeOperations(cwd: string, options: { sessionFile?: string; activeOpIds?: ReadonlySet<string> } = {}) {
  let entries: string[];
  try {
    entries = (await readdir(operationsDirectory(cwd))) as unknown as string[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const pending: BridgeOperationRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const opId = entry.slice(0, -".json".length);
    if (options.activeOpIds?.has(opId)) continue;
    let record: BridgeOperationRecord | undefined;
    try {
      record = await readBridgeOperation(cwd, opId);
    } catch (error) {
      // ACT: 损坏账本不得当作“没有记录”放行：返回合成待核对记录，由调用方上报并停止重放。
      if (!isBridgeLedgerCorruptError(error)) throw error;
      console.warn("[agent] 桥接操作账本损坏，按待核对上报：", opId);
      pending.push(corruptLedgerRecord(opId));
      continue;
    }
    if (!record || record.status === "completed" || record.status === "notExecuted") continue;
    // ACT: 有归属时只处理本会话；历史记录缺 sessionFile 时也视为待核对（不能静默丢弃）。
    if (options.sessionFile && record.sessionFile && record.sessionFile !== options.sessionFile) continue;
    pending.push(record);
  }
  return pending;
}

/** 兼容旧调用：标记遗留 pending 为待核对（不重放）；已完成的回执不覆盖。 */
export async function abandonBridgeOperation(cwd: string, opId: string, reason: string) {
  const record = await readBridgeOperation(cwd, opId);
  return markBridgeOperationReconcileRequired(cwd, opId, reason, { executorGeneration: record?.executorGeneration });
}

/**
 * 工作区根目录画布文件集合摘要。画布新建/改名/删除会改变该摘要；
 * 仅在补充对账提示时使用，不能单独证明某条命令执行过或没执行。
 */
export async function readWorkspaceCanvasState(cwd: string) {
  try {
    const entries = await readdir(cwd, { withFileTypes: true });
    const names = entries.filter(entry => entry.isFile() && /\.json$/i.test(entry.name)).map(entry => entry.name).sort();
    return createHash("sha256").update(names.join("\0")).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** 导演导出作业的持久摘要状态；与插件侧作业状态同一套词汇，终态不回退。 */
export type DirectorJobStatus = "queued" | "running" | "ready" | "failed" | "reconcileRequired";

const directorJobTerminalStatuses: ReadonlySet<DirectorJobStatus> = new Set(["ready", "failed", "reconcileRequired"]);

export function isTerminalDirectorJobStatus(status: DirectorJobStatus) {
  return directorJobTerminalStatuses.has(status);
}

/** 成片产物摘要：最终相对路径、内容散列与可核对帧信息；不包含凭据或内部执行身份。 */
export type DirectorJobArtifact = {
  path: string;
  sha256: string;
  frameCount: number;
  codec?: string;
  width?: number;
  height?: number;
};

/** 导演长任务在服务端的绑定：jobId 绑定会话、工作区、节点、opId、授权与人工代次，重放不得换绑。 */
export type DirectorJobBinding = {
  version: 1;
  jobId: string;
  /** 受信首次工具调用 ID；持久后作为逻辑请求身份，同一请求重派沿用，换意图才换新号。 */
  requestId?: string;
  nodeId: string;
  sessionFile: string;
  opId: string;
  action: string;
  ownerEpoch: number;
  capabilities: string[];
  canvasPath?: string;
  /** 载荷散列：同一 jobId 只能对应同一份导出请求，换 planId 等载荷变化一律拒绝。 */
  payloadHash?: string;
  /** 导出路径：实时录制没有可恢复的帧序列，重挂时只能核对原产物；逐帧才按检查点续跑。 */
  mode?: "frames" | "realtime";
  /** ACT: 受信执行端受理导出后冻结的总帧、模型散列与画幅；登记后禁止改数，编码路由据此逐帧核对。 */
  expectedFrames?: number;
  modelHash?: string;
  aspect?: string;
  /** 宿主签发的短时凭据：编码路由必须原样携带，绑定会话/节点/动作/代次/有效期。 */
  credential?: string;
  /** 签发时授予的桥接执行端代次；接管撤销后旧代次作业不可继续编码。 */
  executorGeneration?: number;
  /** 持久摘要：签发只记受理，编码成功后记录最终路径、哈希与状态。 */
  status: DirectorJobStatus;
  seq: number;
  progress: number;
  artifact?: DirectorJobArtifact;
  error?: string;
  createdAt: string;
  updatedAt?: string;
  expiresAt: string;
  /** 最近一次人工确认后重签的时间；旧票不会静默续期。 */
  reauthorizedAt?: string;
  reauthorizationCount?: number;
};

type DirectorJobLedger = { version: 1; jobs: Record<string, DirectorJobBinding> };

const directorJobsPath = (cwd: string) => join(cwd, ".agent/bridge/directorJobs.json");
const directorJobTtlMs = 30 * 60 * 1000;

function normalizeDirectorJob(jobId: string, raw: unknown): DirectorJobBinding {
  const value = raw as Partial<DirectorJobBinding>;
  const status = typeof value.status === "string" && (directorJobTerminalStatuses.has(value.status as DirectorJobStatus) || value.status === "queued" || value.status === "running")
    ? value.status as DirectorJobStatus
    : (value.artifact ? "ready" : "queued");
  const seq = Number.isSafeInteger(value.seq) && (value.seq as number) >= 0 ? value.seq as number : 0;
  return {
    ...value,
    jobId: typeof value.jobId === "string" && value.jobId ? value.jobId : jobId,
    status,
    seq,
    progress: typeof value.progress === "number" && Number.isFinite(value.progress) ? Math.min(100, Math.max(0, value.progress)) : (status === "ready" ? 100 : 0),
    ...(value.updatedAt === undefined && typeof value.createdAt === "string" ? { updatedAt: value.createdAt } : {}),
  } as DirectorJobBinding;
}

async function readDirectorJobLedger(cwd: string): Promise<DirectorJobLedger> {
  let text: string;
  try {
    text = await readFile(directorJobsPath(cwd), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, jobs: {} };
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return corruptLedger();
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return corruptLedger();
  const value = raw as { version?: unknown; jobs?: unknown };
  if (value.version !== 1 || !value.jobs || typeof value.jobs !== "object" || Array.isArray(value.jobs)) return corruptLedger();
  const jobs: Record<string, DirectorJobBinding> = {};
  for (const [jobId, job] of Object.entries(value.jobs as Record<string, unknown>)) {
    if (!job || typeof job !== "object" || Array.isArray(job)) return corruptLedger();
    jobs[jobId] = normalizeDirectorJob(jobId, job);
  }
  return { version: 1, jobs };
}

/** 调度前签发或复用导演作业绑定；同一 jobId 的归属/载荷变化一律拒绝。 */
export async function registerDirectorJob(cwd: string, input: {
  jobId: string;
  nodeId: string;
  sessionFile: string;
  opId: string;
  action: string;
  ownerEpoch?: number;
  capabilities?: readonly string[];
  canvasPath?: string;
  payloadHash?: string;
  credential?: string;
  executorGeneration?: number;
  /** 可选：预置已冻结的帧单，仅用于迁移/历史登记；正常链路由受信回执经 bindDirectorExportIntent 写入。 */
  expectedFrames?: number;
  modelHash?: string;
  aspect?: string;
  ttlMs?: number;
}): Promise<DirectorJobBinding> {
  if (!opIdPattern.test(input.jobId)) throw Object.assign(new Error("导演作业标识无效"), { status: 400 });
  if (!opIdPattern.test(input.opId)) throw Object.assign(new Error("导演作业的操作标识无效"), { status: 400 });
  const path = directorJobsPath(cwd);
  const previous = locks.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const ledger = await readDirectorJobLedger(cwd);
    const existing = ledger.jobs[input.jobId];
    const at = new Date();
    if (existing) {
      const same = existing.nodeId === input.nodeId && existing.sessionFile === input.sessionFile
        && existing.opId === input.opId && existing.action === input.action
        && existing.ownerEpoch === (input.ownerEpoch ?? existing.ownerEpoch)
        && (input.payloadHash === undefined || existing.payloadHash === input.payloadHash)
        && (input.canvasPath === undefined || existing.canvasPath === undefined || existing.canvasPath === input.canvasPath);
      if (!same) throw Object.assign(new Error("同一 jobId 的归属、动作、人工代次或载荷发生了变化，已拒绝"), { status: 409, code: "DIRECTOR_JOB_ID_CONFLICT" });
      return existing;
    }
    const binding: DirectorJobBinding = {
      version: 1,
      jobId: input.jobId,
      nodeId: input.nodeId,
      sessionFile: input.sessionFile,
      opId: input.opId,
      action: input.action,
      ownerEpoch: input.ownerEpoch ?? 0,
      capabilities: [...(input.capabilities ?? [])],
      ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
      ...(input.payloadHash ? { payloadHash: input.payloadHash } : {}),
      // ACT: 凭据由宿主在登记时签发；同一作业复用同一凭据，编码路由凭它核对账本。
      credential: input.credential ?? crypto.randomUUID(),
      ...(input.executorGeneration !== undefined ? { executorGeneration: input.executorGeneration } : {}),
      ...(input.expectedFrames !== undefined ? { expectedFrames: input.expectedFrames } : {}),
      ...(input.modelHash ? { modelHash: input.modelHash } : {}),
      ...(input.aspect ? { aspect: input.aspect } : {}),
      // ACT: 签发只记受理；最终路径、哈希与状态只在编码成功后原子写入。
      status: "queued",
      seq: 1,
      progress: 0,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + (input.ttlMs ?? directorJobTtlMs)).toISOString(),
    };
    ledger.jobs[input.jobId] = binding;
    await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
    await writeAtomic(path, JSON.stringify(ledger, null, 2), { mode: 0o600 });
    return binding;
  });
  const guard = next.catch(() => undefined);
  locks.set(path, guard);
  try { return await next; }
  finally { if (locks.get(path) === guard) locks.delete(path); }
}

/**
 * 导演导出作业标识：受信首次工具调用 ID（requestId）是逻辑请求身份，同一请求重派沿用同一作业；
 * 新工具调用/新意图取得新 requestId 与新的作业标识。缺 requestId 的旧键只保留给历史作业读取，
 * 新作业改用操作身份（opId）派生，避免同节点同载荷的新意图与历史旧键撞号。
 */
export function directorExportJobId(input: { sessionFile: string; canvasPath?: string; nodeId: string; action: string; requestId?: string }) {
  const keyParts = input.requestId
    ? ["request", input.sessionFile, normalizePath(input.canvasPath) ?? "", input.action, input.requestId]
    : [input.sessionFile, normalizePath(input.canvasPath) ?? "", input.nodeId, input.action];
  const digest = createHash("sha256").update(stableStringify(keyParts)).digest("hex").slice(0, 32);
  return `dj_${digest}`;
}

/** 无 requestId 的旧兼容作业标识：按操作身份区分同一节点/画布上的不同新意图。 */
function legacyDirectorExportJobId(input: { sessionFile: string; canvasPath?: string; nodeId: string; action: string; opId: string }) {
  const keyParts = ["legacy-op", input.sessionFile, normalizePath(input.canvasPath) ?? "", input.nodeId, input.action, input.opId];
  const digest = createHash("sha256").update(stableStringify(keyParts)).digest("hex").slice(0, 32);
  return `dj_${digest}`;
}

/** 从导出请求参数判定渲染路径；缺省或非法值按默认逐帧处理，与插件默认一致。 */
export function directorExportMode(nodeArgs: unknown): "frames" | "realtime" {
  const mode = nodeArgs && typeof nodeArgs === "object" && !Array.isArray(nodeArgs)
    ? (nodeArgs as { mode?: unknown }).mode
    : undefined;
  return mode === "realtime" ? "realtime" : "frames";
}

function normalizeDirectorRequestId(value: unknown) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 256 ? createHash("sha256").update(trimmed).digest("hex") : trimmed;
}

function directorJobExpired(binding: DirectorJobBinding, now: number) {
  const expiresAt = Date.parse(binding.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt <= now;
}

function directorJobConflict(message: string) {
  return Object.assign(new Error(message), { status: 409, code: "DIRECTOR_JOB_ID_CONFLICT" });
}

function directorJobReauthRequired(message: string) {
  return Object.assign(new Error(message), { status: 409, code: "DIRECTOR_JOB_REAUTH_REQUIRED" });
}

function directorJobGenerationStale(message: string) {
  return Object.assign(new Error(message), { status: 409, code: "DIRECTOR_JOB_GENERATION_STALE" });
}

async function directorJobOwnerEpochsChanged(cwd: string, binding: DirectorJobBinding) {
  if (!binding.canvasPath) return false;
  const [canvasEpoch, nodeEpoch] = await Promise.all([
    readOwnerEpoch(cwd, { canvasPath: binding.canvasPath }),
    readOwnerEpoch(cwd, { canvasPath: binding.canvasPath, objectId: binding.nodeId }),
  ]);
  return Math.max(canvasEpoch, nodeEpoch) > binding.ownerEpoch;
}

function resignDirectorJob(existing: DirectorJobBinding, input: {
  opId: string;
  requestId?: string;
  ownerEpoch?: number;
  capabilities?: readonly string[];
  executorGeneration?: number;
  payloadHash: string;
  mode: "frames" | "realtime";
}, at: Date): DirectorJobBinding {
  return {
    ...existing,
    opId: input.opId,
    mode: input.mode,
    ...(input.requestId && existing.requestId === undefined ? { requestId: input.requestId } : {}),
    ...(input.ownerEpoch !== undefined ? { ownerEpoch: input.ownerEpoch } : {}),
    capabilities: [...(input.capabilities ?? existing.capabilities)],
    ...(input.executorGeneration !== undefined ? { executorGeneration: input.executorGeneration } : {}),
    ...(existing.payloadHash === undefined ? { payloadHash: input.payloadHash } : {}),
    credential: crypto.randomUUID(),
    status: "queued",
    seq: existing.seq + 1,
    progress: 0,
    artifact: undefined,
    error: undefined,
    updatedAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + directorJobTtlMs).toISOString(),
    reauthorizedAt: at.toISOString(),
    reauthorizationCount: (existing.reauthorizationCount ?? 0) + 1,
  };
}

/**
 * 在授权 node:exportVideo 派发前签发或复用作业：同一逻辑请求（同 requestId 且同载荷）复用原 jobId/凭据，
 * 载荷、节点、会话或人工代次变化时拒绝；过期票先停在重新授权，只有人工确认（reauthorize）且快照一致才重签新票。
 * 未授权由调用方在进入本函数前复核。
 */
export async function ensureDirectorExportJob(cwd: string, input: {
  nodeId: string;
  sessionFile: string;
  opId: string;
  ownerEpoch?: number;
  capabilities?: readonly string[];
  canvasPath?: string;
  executorGeneration?: number;
  nodeArgs: unknown;
  requestId?: string;
  /** 人工重新确认：只有调用方拿到用户明确确认后才能置真，传输重试/自动重派不得设置。 */
  reauthorize?: boolean;
}): Promise<DirectorJobBinding> {
  if (!input.sessionFile) throw Object.assign(new Error("导演导出缺少会话归属，本次没有执行"), { status: 403, code: "DIRECTOR_JOB_SESSION_MISSING" });
  if (!input.opId) throw Object.assign(new Error("导演导出缺少操作身份，本次没有签发作业"), { status: 400, code: "DIRECTOR_EXPORT_JOB_INVALID" });
  const requestId = normalizeDirectorRequestId(input.requestId);
  const requestedJobId = requestId
    ? directorExportJobId({ sessionFile: input.sessionFile, canvasPath: input.canvasPath, nodeId: input.nodeId, action: "exportVideo", requestId })
    : undefined;
  const payloadHash = createHash("sha256").update(stableStringify({ nodeId: input.nodeId, nodeArgs: input.nodeArgs ?? null })).digest("hex");
  const mode = directorExportMode(input.nodeArgs);
  const path = directorJobsPath(cwd);
  const previous = locks.get(path) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const ledger = await readDirectorJobLedger(cwd);
    // ACT: 无 requestId 的旧兼容调用先按操作身份认已有作业（含升级前的旧键历史作业），找不到才签发按 opId 区分的新键；
    // 不再用会话/画布/节点/动作的旧键匹配新意图，避免同节点第二个无 ID 导出撞到旧作业。
    const legacyExisting = requestedJobId ? undefined : Object.values(ledger.jobs).find(job => job.action === "exportVideo"
      && job.requestId === undefined
      && job.opId === input.opId
      && job.sessionFile === input.sessionFile
      && job.nodeId === input.nodeId
      && (input.canvasPath === undefined || job.canvasPath === undefined || normalizePath(job.canvasPath) === normalizePath(input.canvasPath)));
    const jobId = requestedJobId ?? legacyExisting?.jobId ?? legacyDirectorExportJobId({
      sessionFile: input.sessionFile,
      ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
      nodeId: input.nodeId,
      action: "exportVideo",
      opId: input.opId,
    });
    const existing = ledger.jobs[jobId];
    const at = new Date();
    if (existing) {
      const same = existing.nodeId === input.nodeId && existing.sessionFile === input.sessionFile
        && existing.action === "exportVideo"
        && existing.ownerEpoch === (input.ownerEpoch ?? existing.ownerEpoch)
        && (existing.mode === undefined || existing.mode === mode)
        && (existing.payloadHash === undefined || existing.payloadHash === payloadHash)
        && (input.canvasPath === undefined || existing.canvasPath === undefined || existing.canvasPath === input.canvasPath);
      if (!same) throw directorJobConflict("同一导出作业的载荷、归属或人工代次发生了变化，已拒绝；换载荷重放不会复用原作业");
      const now = at.getTime();
      const staleGeneration = input.executorGeneration !== undefined && existing.executorGeneration !== undefined
        && input.executorGeneration < existing.executorGeneration;
      if (staleGeneration) throw directorJobGenerationStale("执行代次已过期，本次没有复用或重签旧作业；请重新发起导出");
      const expired = directorJobExpired(existing, now);
      // ACT: 重派同一请求先查原作业状态：已开始编码或已完成时只读回旧状态，不换绑 opId、不推进 seq、不换凭据。
      if (!expired && (existing.status === "running" || existing.status === "ready")) return existing;
      let executorReplaced = false;
      if (!expired && existing.status === "queued") {
        try {
          const record = await readBridgeOperation(cwd, existing.opId);
          if (record?.status === "reconcileRequired") executorReplaced = true;
        } catch (error) {
          if (isBridgeLedgerCorruptError(error)) executorReplaced = true;
          else throw error;
        }
      }
      if (expired || executorReplaced || existing.status === "reconcileRequired" || existing.status === "failed") {
        // ACT: 过期、待核对或执行端被替换：旧执行代次不能借重签拿到新凭据，必须由新代次带人工重新确认再换票。
        if (existing.executorGeneration !== undefined && (input.executorGeneration === undefined || input.executorGeneration <= existing.executorGeneration)) {
          throw directorJobGenerationStale("旧执行代次不能借重签拿到新凭据；请由新的执行端重新确认");
        }
        if (!input.reauthorize) {
          throw directorJobReauthRequired(expired ? "导演导出凭据已过期，本次没有继续执行；请重新授权后再导出" : "导演作业需重新确认后才能重签；请重新授权后再导出");
        }
        if (await directorJobOwnerEpochsChanged(cwd, existing)) throw directorJobConflict("目标已被人工接管，旧凭据不能按旧快照重签；请重新发起导出");
        const resigned = resignDirectorJob(existing, {
          opId: input.opId,
          ...(requestId ? { requestId } : {}),
          ...(input.ownerEpoch !== undefined ? { ownerEpoch: input.ownerEpoch } : {}),
          ...(input.capabilities ? { capabilities: input.capabilities } : {}),
          ...(input.executorGeneration !== undefined ? { executorGeneration: input.executorGeneration } : {}),
          payloadHash,
          mode,
        }, at);
        ledger.jobs[jobId] = resigned;
        await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
        await writeAtomic(path, JSON.stringify(ledger, null, 2), { mode: 0o600 });
        return resigned;
      }
      // ACT: 受理态重派复用 jobId 与凭据，只把作业绑到最新一次派发的 opId/代次，供编码路由核对当前执行端。
      const changed = existing.opId !== input.opId
        || (input.executorGeneration !== undefined && existing.executorGeneration !== input.executorGeneration)
        || (input.capabilities !== undefined && input.capabilities.join(",") !== existing.capabilities.join(","))
        || (requestId !== undefined && existing.requestId === undefined)
        || (existing.payloadHash === undefined)
        || (existing.mode === undefined);
      const refreshed: DirectorJobBinding = {
        ...existing,
        opId: input.opId,
        mode,
        ...(requestId && existing.requestId === undefined ? { requestId } : {}),
        ...(input.ownerEpoch !== undefined ? { ownerEpoch: input.ownerEpoch } : {}),
        capabilities: [...(input.capabilities ?? existing.capabilities)],
        ...(input.executorGeneration !== undefined ? { executorGeneration: input.executorGeneration } : {}),
        ...(existing.payloadHash === undefined ? { payloadHash } : {}),
        ...(changed ? { seq: existing.seq + 1, updatedAt: at.toISOString() } : {}),
      };
      if (changed) {
        ledger.jobs[jobId] = refreshed;
        await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
        await writeAtomic(path, JSON.stringify(ledger, null, 2), { mode: 0o600 });
      }
      return refreshed;
    }
    const binding: DirectorJobBinding = {
      version: 1,
      jobId,
      ...(requestId ? { requestId } : {}),
      nodeId: input.nodeId,
      sessionFile: input.sessionFile,
      opId: input.opId,
      action: "exportVideo",
      ownerEpoch: input.ownerEpoch ?? 0,
      capabilities: [...(input.capabilities ?? [])],
      ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
      payloadHash,
      mode,
      credential: crypto.randomUUID(),
      ...(input.executorGeneration !== undefined ? { executorGeneration: input.executorGeneration } : {}),
      // ACT: 签发只记受理；最终路径、哈希与状态只在编码成功后原子写入。
      status: "queued",
      seq: 1,
      progress: 0,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + directorJobTtlMs).toISOString(),
    };
    ledger.jobs[jobId] = binding;
    await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
    await writeAtomic(path, JSON.stringify(ledger, null, 2), { mode: 0o600 });
    return binding;
  });
  const guard = next.catch(() => undefined);
  locks.set(path, guard);
  try { return await next; }
  finally { if (locks.get(path) === guard) locks.delete(path); }
}

/** 受信执行端受理导出后回传的冻结字段；登记后同一个导出作业不得改数。 */
export type DirectorExportIntentInput = {
  /** 已受理导出作业的标识；调用方已知 jobId 时可直接定位。 */
  jobId?: string;
  /** 逻辑请求身份：与 sessionFile/canvasPath 一起定位已受理的导出作业。 */
  requestId?: string;
  /** 当前派发操作身份；桥已持有 opId 时可直接定位作业。 */
  opId?: string;
  sessionFile?: string;
  canvasPath?: string;
  executorGeneration?: number;
  /** 受信执行端回报的方案时长（秒）；expectedFrames 按 ceil(duration*30) 计算。 */
  durationSeconds?: number;
  /** 受信执行端回报的预期总帧；与 durationSeconds 同时给出时必须一致。 */
  expectedFrames?: number;
  modelHash: string;
  aspect: string;
};

function directorExportIntentInvalid(message: string) {
  return Object.assign(new Error(message), { status: 400, code: "DIRECTOR_EXPORT_INTENT_INVALID" });
}

function directorExportIntentConflict(message: string) {
  return Object.assign(new Error(message), { status: 409, code: "DIRECTOR_EXPORT_INTENT_CONFLICT" });
}

/**
 * 在受信执行端接受导出时，把总帧数、模型散列与画幅绑定到已受理的导出意图。
 * ACT: expectedFrames 按 ceil(duration*30) 计算并限定 1–9000；同一作业首次登记后禁止改数，
 * 重复回执只有完全同值才幂等返回；旧执行代次不能为未登记作业补写。
 */
export async function bindDirectorExportIntent(cwd: string, input: DirectorExportIntentInput): Promise<DirectorJobBinding> {
  let expectedFrames: number;
  if (input.durationSeconds !== undefined) {
    if (typeof input.durationSeconds !== "number" || !Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0) {
      throw directorExportIntentInvalid("导出方案时长无效，本次没有登记总帧");
    }
    expectedFrames = Math.ceil(input.durationSeconds * 30);
    if (input.expectedFrames !== undefined && input.expectedFrames !== expectedFrames) {
      throw directorExportIntentInvalid("执行端回报的预期总帧与方案时长不一致，本次没有登记");
    }
  } else if (input.expectedFrames !== undefined) {
    if (typeof input.expectedFrames !== "number" || !Number.isFinite(input.expectedFrames)) {
      throw directorExportIntentInvalid("导出总帧无效，本次没有登记");
    }
    expectedFrames = input.expectedFrames;
  } else {
    throw directorExportIntentInvalid("缺少导出总帧或方案时长，本次没有登记");
  }
  if (!Number.isSafeInteger(expectedFrames) || expectedFrames < 1 || expectedFrames > 9000) {
    throw directorExportIntentInvalid("导出总帧必须在 1 至 9000 之间（30fps，最长 300 秒），本次没有登记");
  }
  const modelHash = typeof input.modelHash === "string" ? input.modelHash.trim() : "";
  if (!modelHash || modelHash.length > 256) throw directorExportIntentInvalid("导出模型散列无效，本次没有登记");
  const aspect = typeof input.aspect === "string" ? input.aspect.trim() : "";
  if (!aspect || aspect.length > 32) throw directorExportIntentInvalid("导出画幅无效，本次没有登记");

  return withPathLock(directorJobsPath(cwd), async () => {
    const ledger = await readDirectorJobLedger(cwd);
    let jobId: string | undefined;
    if (input.jobId) {
      jobId = input.jobId;
    } else if (input.requestId && input.sessionFile) {
      const requestId = normalizeDirectorRequestId(input.requestId);
      if (!requestId) throw directorExportIntentInvalid("导出请求身份无效，本次没有登记");
      jobId = directorExportJobId({
        sessionFile: input.sessionFile,
        nodeId: "",
        action: "exportVideo",
        requestId,
        ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
      });
    } else if (input.opId) {
      const candidates = Object.values(ledger.jobs)
        .filter(job => job.action === "exportVideo" && job.opId === input.opId)
        .sort((left, right) => (right.updatedAt ?? right.createdAt).localeCompare(left.updatedAt ?? left.createdAt));
      if (candidates.length > 1) throw directorExportIntentConflict("操作身份对应多个导出作业，无法确定要绑定哪一个");
      jobId = candidates[0]?.jobId;
    } else {
      throw directorExportIntentInvalid("缺少导出作业定位信息，本次没有登记");
    }
    if (!jobId) throw Object.assign(new Error("导演导出作业不存在，无法登记总帧"), { status: 404, code: "DIRECTOR_JOB_NOT_FOUND" });
    const existing = ledger.jobs[jobId];
    if (!existing || existing.action !== "exportVideo") {
      throw Object.assign(new Error("导演导出作业不存在，无法登记总帧"), { status: 404, code: "DIRECTOR_JOB_NOT_FOUND" });
    }
    if (input.sessionFile !== undefined && existing.sessionFile !== input.sessionFile) {
      throw directorExportIntentConflict("导出作业不属于该会话，本次没有登记");
    }
    if (input.canvasPath !== undefined && existing.canvasPath !== undefined && normalizePath(existing.canvasPath) !== normalizePath(input.canvasPath)) {
      throw directorExportIntentConflict("导出作业的目标画布已变化，本次没有登记");
    }
    const locked = existing.expectedFrames !== undefined || existing.modelHash !== undefined || existing.aspect !== undefined;
    if (locked) {
      if (existing.expectedFrames !== expectedFrames || existing.modelHash !== modelHash || existing.aspect !== aspect) {
        throw directorExportIntentConflict("该导出请求已登记总帧、模型散列与画幅，登记后禁止改数；请重新发起导出");
      }
      // ACT: 重放回执只读回已锁定意图，不推进 seq、不改写账本。
      return existing;
    }
    if (input.executorGeneration !== undefined && existing.executorGeneration !== undefined && existing.executorGeneration !== input.executorGeneration) {
      throw directorJobGenerationStale("执行代次已过期，不能为旧代次补写导出意图；请重新发起导出");
    }
    if (existing.status !== "queued" && existing.status !== "running") {
      throw directorExportIntentConflict("导出作业已结束，不能再登记总帧、模型散列或画幅");
    }
    const at = new Date();
    const updated: DirectorJobBinding = {
      ...existing,
      expectedFrames,
      modelHash,
      aspect,
      seq: existing.seq + 1,
      updatedAt: at.toISOString(),
    };
    ledger.jobs[jobId] = updated;
    await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
    await writeAtomic(directorJobsPath(cwd), JSON.stringify(ledger, null, 2), { mode: 0o600 });
    return updated;
  });
}

// ---------------------------------------------------------------------------
// 导出作业的取消/发布互斥
// ---------------------------------------------------------------------------

// ACT: 同一导出作业的取消持久化与最终发布共用一把作业锁；锁内才比较状态与发布前授权，
// 避免 HTTP 中止与最终 rename 交错时一方看到旧状态。
const directorJobLocks = new Map<string, Promise<void>>();

/** 取得同一导出作业的互斥锁；返回值必须调用（可重复调用）以释放。 */
export async function acquireDirectorJobLock(cwd: string, jobId: string): Promise<() => void> {
  const key = `${directorJobsPath(cwd)}\u0000job\u0000${jobId}`;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  const previous = directorJobLocks.get(key) ?? Promise.resolve();
  const tail = previous.then(() => gate);
  directorJobLocks.set(key, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    if (directorJobLocks.get(key) === tail) directorJobLocks.delete(key);
  };
}

/** 在作业锁内执行一段临界区；用于取消持久化与由调用方直接持有的短临界区。 */
export async function withDirectorJobLock<T>(cwd: string, jobId: string, task: () => Promise<T> | T): Promise<T> {
  const release = await acquireDirectorJobLock(cwd, jobId);
  try {
    return await task();
  } finally {
    release();
  }
}

/**
 * 请求断连/取消的持久化：与发布共用作业锁。
 * ACT: 已 ready 的作业保留原成片散列与 ready 终态，不被迟到的取消覆盖；运行中/排队中的作业因编码器可能仍在跑，
 * 转入 reconcileRequired 待核对，后续发布在锁内被拒绝。
 */
export async function persistDirectorJobCancellation(cwd: string, input: { jobId: string; reason?: string }): Promise<{ applied: boolean; job: DirectorJobBinding }> {
  return withDirectorJobLock(cwd, input.jobId, async () => {
    const ledger = await readDirectorJobLedger(cwd);
    const existing = ledger.jobs[input.jobId];
    if (!existing) throw Object.assign(new Error("导演作业不存在，无法持久化取消"), { status: 404, code: "DIRECTOR_JOB_NOT_FOUND" });
    if (isTerminalDirectorJobStatus(existing.status)) return { applied: false, job: existing };
    const updated: DirectorJobBinding = {
      ...existing,
      status: "reconcileRequired",
      error: input.reason ?? "编码请求中止或取消，编码器是否仍在运行未知，结果待核对",
      seq: existing.seq + 1,
      updatedAt: new Date().toISOString(),
    };
    ledger.jobs[input.jobId] = updated;
    await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
    await writeAtomic(directorJobsPath(cwd), JSON.stringify(ledger, null, 2), { mode: 0o600 });
    return { applied: true, job: updated };
  });
}

export type DirectorJobPublishClaim =
  | { allowed: true; job: DirectorJobBinding; release: () => void }
  | { allowed: false; job?: DirectorJobBinding; reason: "notFound" | "notPublishable" | "replay" | "seqMismatch" };

/**
 * 发布临界区入口：在最终 rename 前取得与取消共用的作业锁，锁内复核终态/序号并执行发布前授权。
 * ACT: 允许发布时锁保持到成片 ready 落账后再释放；取消先取得锁时此处返回 notPublishable，调用方不得 rename。
 */
export async function claimDirectorJobPublish(cwd: string, input: {
  jobId: string;
  expectedSeq?: number;
  authorize?: () => Promise<void> | void;
}): Promise<DirectorJobPublishClaim> {
  const release = await acquireDirectorJobLock(cwd, input.jobId);
  let keepLock = false;
  try {
    const ledger = await readDirectorJobLedger(cwd);
    const existing = ledger.jobs[input.jobId];
    if (!existing) return { allowed: false, reason: "notFound" };
    if (existing.status === "ready") return { allowed: false, job: existing, reason: "replay" };
    if (existing.status !== "queued" && existing.status !== "running") {
      return { allowed: false, job: existing, reason: "notPublishable" };
    }
    if (input.expectedSeq !== undefined && existing.seq !== input.expectedSeq) {
      return { allowed: false, job: existing, reason: "seqMismatch" };
    }
    await input.authorize?.();
    keepLock = true;
    return { allowed: true, job: existing, release };
  } finally {
    if (!keepLock) release();
  }
}

/** 发布成功落账：调用方须在持有 claimDirectorJobPublish 锁期间调用，释放锁前把 ready 与原成片散列原子写入。 */
export async function completeDirectorJobPublish(cwd: string, input: {
  jobId: string;
  expectedSeq?: number;
  artifact: DirectorJobArtifact;
}): Promise<{ applied: boolean; job: DirectorJobBinding }> {
  // ACT: 重放或已取消/待核对作业不得被再次写入 ready；只在运行中/排队中落账原成片散列。
  const current = await readDirectorJobBindingById(cwd, input.jobId);
  if (!current) throw Object.assign(new Error("导演作业不存在，无法记录发布结果"), { status: 404, code: "DIRECTOR_JOB_NOT_FOUND" });
  if (current.status === "ready") return { applied: false, job: current };
  if (current.status !== "queued" && current.status !== "running") return { applied: false, job: current };
  return updateDirectorJob(cwd, {
    jobId: input.jobId,
    ...(input.expectedSeq !== undefined ? { expectedSeq: input.expectedSeq } : {}),
    status: "ready",
    progress: 100,
    artifact: input.artifact,
  });
}

/** 编码路由核对：在已签发并仍在有效期内的作业里按 jobId 读取绑定（过期按不存在处理）。 */
export async function readDirectorJobCredential(cwd: string, input: { jobId: string; nodeId: string; sessionFile: string; credential: string }) {
  const binding = await readDirectorJobBindingById(cwd, input.jobId);
  if (!binding) return undefined;
  if (binding.action !== "exportVideo" || binding.nodeId !== input.nodeId || binding.sessionFile !== input.sessionFile) return undefined;
  if (!binding.credential || binding.credential !== input.credential) return undefined;
  return binding;
}

/** 服务端内部按 jobId 查绑定（不经会话过滤）：路由已按工作区授权，只用于核对节点归属。 */
export async function readDirectorJobBindingById(cwd: string, jobId: string): Promise<DirectorJobBinding | undefined> {
  const ledger = await readDirectorJobLedger(cwd);
  const binding = ledger.jobs[jobId];
  if (!binding) return undefined;
  if (new Date(binding.expiresAt).getTime() <= Date.now()) return undefined;
  return binding;
}

/** 按 jobId 查询绑定：跨会话与过期绑定都按不可见处理，调用方不得据旧绑定重放。 */
export async function readDirectorJobBinding(cwd: string, jobId: string, sessionFile: string): Promise<DirectorJobBinding | undefined> {
  const ledger = await readDirectorJobLedger(cwd);
  const binding = ledger.jobs[jobId];
  if (!binding || binding.sessionFile !== sessionFile) return undefined;
  if (new Date(binding.expiresAt).getTime() <= Date.now()) return undefined;
  return binding;
}

/**
 * 编码路由开始前把受理态作业转为编码中；已编码中或已终止的作业只读返回当前摘要，
 * 不因重复请求再次推进 seq，供调用方判断是继续编码还是只读旧状态。
 */
export async function beginDirectorJobEncoding(cwd: string, jobId: string): Promise<{ started: boolean; job: DirectorJobBinding }> {
  return withPathLock(directorJobsPath(cwd), async () => {
    const ledger = await readDirectorJobLedger(cwd);
    const existing = ledger.jobs[jobId];
    if (!existing) throw Object.assign(new Error("导演作业不存在，无法开始编码"), { status: 404, code: "DIRECTOR_JOB_NOT_FOUND" });
    if (existing.status !== "queued") return { started: false, job: existing };
    const updated: DirectorJobBinding = {
      ...existing,
      status: "running",
      seq: existing.seq + 1,
      progress: 0,
      error: undefined,
      updatedAt: new Date().toISOString(),
    };
    ledger.jobs[jobId] = updated;
    await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
    await writeAtomic(directorJobsPath(cwd), JSON.stringify(ledger, null, 2), { mode: 0o600 });
    return { started: true, job: updated };
  });
}

/**
 * 原子更新导演作业摘要：seq 只增不减，迟到的旧 seq 一律丢弃；终态不回退（除非显式 reset）。
 * expectedSeq 用于提交前复核：期间若被接管/复核更新，本次写入不生效。
 */
export async function updateDirectorJob(cwd: string, input: {
  jobId: string;
  status?: DirectorJobStatus;
  seq?: number;
  expectedSeq?: number;
  progress?: number;
  artifact?: DirectorJobArtifact;
  error?: string;
  reset?: boolean;
}): Promise<{ applied: boolean; job: DirectorJobBinding }> {
  return withPathLock(directorJobsPath(cwd), async () => {
    const ledger = await readDirectorJobLedger(cwd);
    const existing = ledger.jobs[input.jobId];
    if (!existing) throw Object.assign(new Error("导演作业不存在，无法更新持久摘要"), { status: 404, code: "DIRECTOR_JOB_NOT_FOUND" });
    if (input.expectedSeq !== undefined && existing.seq !== input.expectedSeq) return { applied: false, job: existing };
    const nextSeq = input.seq ?? existing.seq + 1;
    if (nextSeq <= existing.seq) return { applied: false, job: existing };
    if (!input.reset && input.status !== undefined && input.status !== existing.status && isTerminalDirectorJobStatus(existing.status)) {
      return { applied: false, job: existing };
    }
    const updated: DirectorJobBinding = {
      ...existing,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.progress !== undefined ? { progress: Math.min(100, Math.max(0, input.progress)) } : {}),
      ...(input.artifact !== undefined ? { artifact: input.artifact } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      seq: nextSeq,
      updatedAt: new Date().toISOString(),
    };
    ledger.jobs[input.jobId] = updated;
    await mkdir(join(cwd, ".agent/bridge"), { recursive: true });
    await writeAtomic(directorJobsPath(cwd), JSON.stringify(ledger, null, 2), { mode: 0o600 });
    return { applied: true, job: updated };
  });
}
