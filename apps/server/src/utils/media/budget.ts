import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "@easyvideogen/file";
import { join } from "node:path";
import { getEasyVideoGenDatabase } from "@/utils/database";
import { getMediaTaskBudgetCounts } from "@/utils/media/tasks";
import { stableStringify } from "@/utils/media/modelOverrides";
import { hasPendingAgentInput, isAutoAuthorizationCurrent, type AgentRunControl } from "@/agent/runtime/control";

const mediaToolCall = new AsyncLocalStorage<string>();
// ACT: 存控制引用而不是布尔快照；每次判断都读取运行中的实时状态。
const mediaRunContext = new AsyncLocalStorage<{ control?: AgentRunControl; runId?: string }>();

export function runWithMediaToolCall<T>(toolCallId: string, operation: () => T, options?: { control?: AgentRunControl; runId?: string }): T {
  // ACT: 授权身份必须绑定父控制的权威 runId；子 Agent 自己的 runId 只用于事件/停止/归属，
  // 否则子 run 与共享父 control.runId 永远不相等，自动授权会被误判为已撤销。
  const authorizationRunId = options?.control?.runId ?? options?.runId;
  return mediaToolCall.run(toolCallId, () => mediaRunContext.run({ control: options?.control, runId: authorizationRunId }, operation));
}

export function getMediaToolCallId() {
  return mediaToolCall.getStore();
}

/** 当前媒体工具调用是否属于无人值守 run；用户运行中关闭后立即返回 false。 */
export function isMediaToolUnattended() {
  return mediaRunContext.getStore()?.control?.unattended === true;
}

/** 当前媒体工具调用所属 run 的控制引用，供提交前重新读取 inputRevision。 */
export function getMediaToolControl() {
  return mediaRunContext.getStore()?.control;
}

/** 是否存在主 Agent 尚未处理的新输入；付费媒体提交前必须检查。 */
export function hasPendingMediaInput() {
  return hasPendingAgentInput(getMediaToolControl());
}

/** 无人值守 run 的稳定标识；用于阻止新 run 复用上一轮的自动授权。 */
export function getMediaToolRunId() {
  return mediaRunContext.getStore()?.runId;
}

/**
 * ACT: by:"auto" 的授权只在同一 run、同一 controlRevision 且无人值守仍开启时有效。
 * 关闭无人值守、重新开启或 run 变化后，旧自动批准不得再提交付费任务。
 */
export function isMediaAutoAuthorizationCurrent(binding: { unattendedRunId?: string; unattendedControlRevision?: number }) {
  return isAutoAuthorizationCurrent(getMediaToolControl(), binding);
}

const budgetLocks = new Map<string, Promise<unknown>>();

/** 估算时间窗：同一窗口内重算得到同一 estimateId，跨窗口自动失效。 */
const budgetEstimateWindowMs = 15 * 60 * 1000;
/** 决定与认领记录的存活时间；过期后既可重新弹窗，也不能再用于提交。 */
const mediaBudgetRecordTtlMs = 30 * 60 * 1000;

function estimateNonce(now = Date.now()) {
  return Math.floor(now / budgetEstimateWindowMs);
}

function budgetEstimateId(
  workspace: string,
  lines: BudgetEstimate["lines"],
  policy: BudgetPolicy,
  counts: { committedQuantity: number; unknownQuantity: number; canceledQuantity: number; byShot: { shotId: string; quantity: number }[] },
  nonce: number,
) {
  // ACT: 用「已占用总量 + 按镜条数」而不是 committed/unknown 分桶，避免在途任务转 unknown 时无谓失效。
  const occupiedQuantity = counts.committedQuantity + counts.unknownQuantity + counts.canceledQuantity;
  const shotCounts = [...counts.byShot].sort((left, right) => left.shotId.localeCompare(right.shotId));
  return createHash("sha256").update(stableStringify({
    projectId: workspace,
    lines,
    policy,
    occupiedQuantity,
    shotCounts,
    nonce,
  })).digest("hex");
}

function budgetRecordExpired(createdAt: number) {
  return Date.now() - createdAt > mediaBudgetRecordTtlMs;
}

function normalizeBudgetLines(inputLines: BudgetLineInput[]): BudgetEstimate["lines"] {
  if (!Array.isArray(inputLines) || !inputLines.length || inputLines.length > 500) invalid("lines 必须包含 1–500 条");
  return inputLines.map(line => {
    if (!line || (line.shotId !== null && (typeof line.shotId !== "string" || !line.shotId.trim()))
      || typeof line.providerId !== "string" || !line.providerId.trim()
      || typeof line.modelId !== "string" || !line.modelId.trim()
      || !["image", "video", "audio"].includes(line.mediaType)
      || (line.parameterHash !== undefined && !/^[a-f0-9]{64}$/.test(line.parameterHash))
      || !isLimit(line.quantity) || line.quantity < 1 || line.quantity > 10000) invalid("媒体预算明细无效");
    return {
      shotId: line.shotId === null ? null : line.shotId.trim(), providerId: line.providerId.trim(),
      modelId: line.modelId.trim(), mediaType: line.mediaType, quantity: line.quantity,
      ...(line.parameterHash ? { parameterHash: line.parameterHash } : {}),
      unitPrice: null, estimated: null, priceSource: "unknown" as const,
    };
  });
}

/**
 * 条数门的「估算 → 建任务行」临界区，按工作区串行。
 *
 * ACT: 与导出互斥锁同一口径（单进程内有效，多进程部署不共享）；临界区只包住同步建行与
 * 每次生成前的估算，不包住 askUser 或供应商轮询，避免一个待确认批次堵死整个工作区。
 */
export function withMediaBudgetLock<T>(workspace: string, operation: () => Promise<T> | T): Promise<T> {
  const previous = budgetLocks.get(workspace) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  const guard = next.catch(() => undefined);
  budgetLocks.set(workspace, guard);
  void guard.then(() => {
    if (budgetLocks.get(workspace) === guard) budgetLocks.delete(workspace);
  });
  return next;
}

export type BudgetLineInput = {
  shotId: string | null;
  providerId: string;
  modelId: string;
  mediaType: "image" | "video" | "audio";
  quantity: number;
  parameterHash?: string;
};

export type BudgetPolicy = {
  currency: null;
  projectGenerationLimit?: number;
  perShotGenerationLimit?: number;
  projectLimit?: null;
  perShotLimit?: null;
  onCountExceed: "block" | "confirm";
};

export type BudgetDecision = {
  estimateId: string;
  action: "proceed" | "cancel";
  approvedShotIds: (string | null)[];
  decidedAt: string;
  by: "user" | "auto" | "policy";
  /** ACT: auto 授权产生时的 run 与控制代次；执行/提交前必须与实时 control 完全一致。 */
  unattendedRunId?: string;
  unattendedControlRevision?: number;
};

type SavedBudgetDecision = BudgetDecision & { approvedLines: BudgetLineInput[]; policy: BudgetPolicy };

export type BudgetEstimate = {
  estimateId: string;
  currency: null;
  lines: (BudgetLineInput & { unitPrice: null; estimated: null; priceSource: "unknown" })[];
  estimatedTotal: null;
  totalQuantity: number;
  byMediaType: { image: number; video: number; audio: number };
  committedQuantity: number;
  unknownQuantity: number;
  /** ACT: 提交给供应商后才被取消的条数；供应商可能仍计费，单列并计入项目占用。 */
  canceledQuantity: number;
  overProjectCount: boolean;
  overShotIds: string[];
  shotCounts: Record<string, number>;
  unknownPriceShotIds: (string | null)[];
  committedTotal: null;
  unknownCommittedTotal: null;
  projectLimit?: null;
  requestedAt: string;
  policy: BudgetPolicy;
};

function invalid(message: string): never {
  throw Object.assign(new Error(message), { status: 400 });
}

function isLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function readBudgetPolicy(workspace: string): Promise<BudgetPolicy> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(workspace, "budget.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // ACT: 缺少项目预算文件表示不设限；全局默认策略尚未配置。
      return { currency: null, projectLimit: null, perShotLimit: null, onCountExceed: "confirm" };
    }
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid("budget.json 必须是策略对象");
  const value = parsed as Record<string, unknown>;
  if (value.projectGenerationLimit !== undefined && !isLimit(value.projectGenerationLimit)) invalid("projectGenerationLimit 必须是非负安全整数");
  if (value.perShotGenerationLimit !== undefined && !isLimit(value.perShotGenerationLimit)) invalid("perShotGenerationLimit 必须是非负安全整数");
  if (value.onCountExceed !== undefined && value.onCountExceed !== "block" && value.onCountExceed !== "confirm") invalid("onCountExceed 只允许 block 或 confirm");
  return {
    currency: null,
    ...(value.projectGenerationLimit !== undefined ? { projectGenerationLimit: value.projectGenerationLimit as number } : {}),
    ...(value.perShotGenerationLimit !== undefined ? { perShotGenerationLimit: value.perShotGenerationLimit as number } : {}),
    projectLimit: null,
    perShotLimit: null,
    onCountExceed: value.onCountExceed === "block" ? "block" : "confirm",
  };
}

let decisionsReadyFor: ReturnType<typeof getEasyVideoGenDatabase> | undefined;

function ensureDecisionTable() {
  const database = getEasyVideoGenDatabase();
  if (decisionsReadyFor === database) return;
  database.run(`CREATE TABLE IF NOT EXISTS mediaBudgetDecisions (
    estimateId TEXT PRIMARY KEY,
    workspace TEXT NOT NULL,
    decision TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  )`);
  database.run(`CREATE TABLE IF NOT EXISTS mediaBudgetPromptClaims (
    estimateId TEXT PRIMARY KEY,
    workspace TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  )`);
  decisionsReadyFor = database;
}

function sortLines(lines: BudgetEstimate["lines"]) {
  return [...lines].sort((left, right) => stableStringify(left).localeCompare(stableStringify(right)));
}

export async function estimateMediaBudget(workspace: string, inputLines: BudgetLineInput[]): Promise<BudgetEstimate> {
  const sortedLines = sortLines(normalizeBudgetLines(inputLines));
  const policy = await readBudgetPolicy(workspace);
  const counts = getMediaTaskBudgetCounts(workspace);
  // ACT: 已发生条数与时间窗共同参与 estimateId；旧 proceed 在新增任务或时间窗翻转后不再命中。
  const estimateId = budgetEstimateId(workspace, sortedLines, policy, counts, estimateNonce());
  // ACT: committedQuantity 已含在途 pending/running（tasks.ts:662-671 按状态聚合），批量逐条提交时
  // 后一条能看到前一条刚建的任务行；跨请求的并发由 withMediaBudgetLock 串行化，避免同一余量被重复放行。
  const existingByShot = new Map(counts.byShot.map(row => [row.shotId, row.quantity]));
  const requestedByShot = new Map<string, number>();
  for (const line of sortedLines) {
    if (line.shotId !== null) requestedByShot.set(line.shotId, (requestedByShot.get(line.shotId) ?? 0) + line.quantity);
  }
  const overShotIds = policy.perShotGenerationLimit === undefined ? [] : [...requestedByShot]
    .filter(([shotId, quantity]) => (existingByShot.get(shotId) ?? 0) + quantity > policy.perShotGenerationLimit!)
    .map(([shotId]) => shotId).sort();
  const shotCounts = Object.fromEntries([...requestedByShot].map(([shotId, quantity]) => [shotId, (existingByShot.get(shotId) ?? 0) + quantity]));
  const totalQuantity = sortedLines.reduce((total, line) => total + line.quantity, 0);
  const byMediaType = { image: 0, video: 0, audio: 0 };
  for (const line of sortedLines) byMediaType[line.mediaType] += line.quantity;
  const result: BudgetEstimate = {
    estimateId, currency: null, lines: sortedLines, estimatedTotal: null,
    totalQuantity, byMediaType, committedQuantity: counts.committedQuantity, unknownQuantity: counts.unknownQuantity, canceledQuantity: counts.canceledQuantity,
    overProjectCount: policy.projectGenerationLimit !== undefined
      && counts.committedQuantity + counts.unknownQuantity + counts.canceledQuantity + totalQuantity > policy.projectGenerationLimit,
    overShotIds, shotCounts, unknownPriceShotIds: [...new Set(sortedLines.map(line => line.shotId))],
    committedTotal: null, unknownCommittedTotal: null,
    ...(policy.projectGenerationLimit !== undefined ? { projectLimit: null } : {}),
    requestedAt: new Date().toISOString(), policy,
  };
  return result;
}

/**
 * 校验客户端回传的 estimateId 是否对应同一批参数与当前账本。
 *
 * ACT: 同时接受当前与上一时间窗，避免用户在窗口边界确认时被误判为参数变化；
 * 过期仍由 decisions/claims 的 TTL 兜底。
 */
export async function isMediaBudgetEstimateCurrent(workspace: string, estimateId: string, inputLines: BudgetLineInput[]) {
  let lines: BudgetEstimate["lines"];
  try {
    lines = sortLines(normalizeBudgetLines(inputLines));
  } catch {
    return false;
  }
  const policy = await readBudgetPolicy(workspace);
  const counts = getMediaTaskBudgetCounts(workspace);
  const nonce = estimateNonce();
  return estimateId === budgetEstimateId(workspace, lines, policy, counts, nonce)
    || estimateId === budgetEstimateId(workspace, lines, policy, counts, nonce - 1);
}

function getSavedMediaBudgetDecision(workspace: string, estimateId: string): SavedBudgetDecision | undefined {
  ensureDecisionTable();
  const row = getEasyVideoGenDatabase().query("SELECT decision, createdAt FROM mediaBudgetDecisions WHERE workspace = ? AND estimateId = ?")
    .get(workspace, estimateId) as { decision: string; createdAt: number } | null;
  if (!row) return undefined;
  if (budgetRecordExpired(row.createdAt)) {
    clearMediaBudgetDecision(workspace, estimateId);
    releaseMediaBudgetPrompt(workspace, estimateId);
    return undefined;
  }
  return JSON.parse(row.decision) as SavedBudgetDecision;
}

export function getMediaBudgetDecision(workspace: string, estimateId: string): BudgetDecision | undefined {
  const saved = getSavedMediaBudgetDecision(workspace, estimateId);
  if (!saved) return undefined;
  const { approvedLines: _approvedLines, policy: _policy, ...decision } = saved;
  return decision;
}

export function releaseMediaBudgetPrompt(workspace: string, estimateId: string) {
  ensureDecisionTable();
  getEasyVideoGenDatabase().run("DELETE FROM mediaBudgetPromptClaims WHERE workspace = ? AND estimateId = ?", [workspace, estimateId]);
}

export function clearMediaBudgetDecision(workspace: string, estimateId: string) {
  ensureDecisionTable();
  getEasyVideoGenDatabase().run("DELETE FROM mediaBudgetDecisions WHERE workspace = ? AND estimateId = ?", [workspace, estimateId]);
}

export function claimMediaBudgetPrompt(workspace: string, estimateId: string) {
  ensureDecisionTable();
  const database = getEasyVideoGenDatabase();
  // ACT: 认领记录带 TTL；超时未决策的认领自动释放，避免取消/中断后永久 409 CONFIRM_PENDING。
  database.run("DELETE FROM mediaBudgetPromptClaims WHERE workspace = ? AND createdAt < ?",
    [workspace, Date.now() - mediaBudgetRecordTtlMs]);
  return database.run("INSERT OR IGNORE INTO mediaBudgetPromptClaims (estimateId, workspace, createdAt) VALUES (?, ?, ?)",
    [estimateId, workspace, Date.now()]).changes > 0;
}

export function isMediaBudgetApproved(workspace: string, estimateId: string, line: BudgetLineInput, policy: BudgetPolicy) {
  const saved = getSavedMediaBudgetDecision(workspace, estimateId);
  // ACT: auto 批准只在产生它的无人值守 run/控制代次内有效；HTTP/节点入口没有该上下文，
  // 不能复用 Agent 自动写入的批准直接提交付费任务。
  if (saved?.by === "auto" && !isMediaAutoAuthorizationCurrent(saved)) return false;
  return saved?.action === "proceed"
    && saved.approvedShotIds.includes(line.shotId)
    && stableStringify(saved.policy) === stableStringify(policy)
    && saved.approvedLines.some(item => item.shotId === line.shotId && item.providerId === line.providerId
      && item.modelId === line.modelId && item.mediaType === line.mediaType
      && item.parameterHash === line.parameterHash);
}

export function decideMediaBudget(workspace: string, decision: BudgetDecision, approvedLines: BudgetLineInput[] = [], policy: BudgetPolicy = { currency: null, onCountExceed: "confirm" }): BudgetDecision {
  ensureDecisionTable();
  const database = getEasyVideoGenDatabase();
  const existing = database.query("SELECT decision FROM mediaBudgetDecisions WHERE workspace = ? AND estimateId = ?")
    .get(workspace, decision.estimateId) as { decision: string } | null;
  if (existing) {
    const saved = JSON.parse(existing.decision) as SavedBudgetDecision;
    // ACT: 失效的 auto 批准不能被复用；用户重新确认时删除旧记录并写入本次真实决定。
    if (saved.by === "auto" && !isMediaAutoAuthorizationCurrent(saved)) {
      clearMediaBudgetDecision(workspace, decision.estimateId);
    } else {
      const { approvedLines: _approvedLines, policy: _policy, ...publicDecision } = saved;
      return publicDecision;
    }
  }
  const saved: SavedBudgetDecision = { ...decision, approvedLines, policy };
  database.run("INSERT INTO mediaBudgetDecisions (estimateId, workspace, decision, createdAt) VALUES (?, ?, ?, ?)",
    [decision.estimateId, workspace, JSON.stringify(saved), Date.now()]);
  return decision;
}
