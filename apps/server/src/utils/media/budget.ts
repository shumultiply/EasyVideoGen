import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "@easyvideogen/file";
import { join, resolve } from "node:path";
import { getEasyVideoGenDatabase } from "@/utils/database";
import { getMediaTaskBudgetCounts } from "@/utils/media/tasks";
import { stableStringify } from "@/utils/media/modelOverrides";
import { getAgentRunControlBySession, hasPendingAgentInput, isAutoAuthorizationCurrent, type AgentRunControl } from "@/agent/runtime/control";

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
  // ACT: committedQuantity 已含在途 pending/running（由 getMediaTaskBudgetCounts 按状态聚合），批量逐条提交时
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

/** 预算门只回答「记账后放行 / 需要确认 / 策略硬阻止」；成本、授权与提交资格分开判断。 */
export type MediaBudgetGate =
  | { action: "proceed"; by: "user" | "auto" }
  | { action: "confirm" }
  | { action: "blocked"; reason: "projectLimit" | "shotLimit" };

export function isMediaBudgetOverLimit(estimate: Pick<BudgetEstimate, "overProjectCount" | "overShotIds">) {
  return estimate.overProjectCount || estimate.overShotIds.length > 0;
}

/** 策略为 block 时，项目总量或单镜超限都属于硬阻止；confirm 策略只允许普通入口进入用户确认。 */
export function isMediaBudgetPolicyBlocked(estimate: Pick<BudgetEstimate, "overProjectCount" | "overShotIds" | "policy">) {
  return isMediaBudgetOverLimit(estimate) && estimate.policy.onCountExceed === "block";
}

/**
 * ACT: Agent 直连与节点入口共用这一个预算门。
 * 达到项目条数或任一单镜上限都属于真实硬限制：策略 block 与无人值守都直接阻断；
 * confirm 策略只给普通入口返回用户确认，不把创作/无人值守决策当付费许可。
 */
export function judgeMediaBudgetGate(estimate: BudgetEstimate, mode: { unattended: boolean }): MediaBudgetGate {
  if (!isMediaBudgetOverLimit(estimate)) return { action: "proceed", by: "user" };
  if (isMediaBudgetPolicyBlocked(estimate) || mode.unattended) {
    return { action: "blocked", reason: estimate.overProjectCount ? "projectLimit" : "shotLimit" };
  }
  return { action: "confirm" };
}

/** 普通自动授权记账决定；绑定当前 run/控制代次，提交前仍要复核授权有效。超限批次不再走这里自动放行。 */
export function recordAutoMediaBudgetDecision(workspace: string, estimate: BudgetEstimate, control: AgentRunControl): BudgetDecision {
  const existing = getMediaBudgetDecision(workspace, estimate.estimateId);
  // ACT: 旧的用户取消/拒绝不能冒充本次无人值守放行；先清掉再写本次 auto 决定。
  if (existing && existing.action !== "proceed") clearMediaBudgetDecision(workspace, estimate.estimateId);
  return decideMediaBudget(workspace, {
    estimateId: estimate.estimateId,
    action: "proceed",
    approvedShotIds: [...new Set(estimate.lines.map(line => line.shotId))],
    decidedAt: new Date().toISOString(),
    by: "auto",
    unattendedRunId: control.runId,
    unattendedControlRevision: control.controlRevision,
  }, estimate.lines, estimate.policy);
}

/** 节点入口按 sessionFile 找回同一份权威 control；拿不到时按普通确认处理。 */
export function resolveMediaEntryControl(cwd: string, sessionFile?: string) {
  if (!sessionFile) return undefined;
  return getAgentRunControlBySession(resolve(cwd, ".agent/sessions", sessionFile));
}

export type MediaSubmissionEligibilityViolation = {
  status: 409;
  code: "MEDIA_TASK_PENDING_INPUT" | "MEDIA_TASK_AUTHORIZATION_REVOKED";
  message: string;
};

/** 提交资格（与预算记账分离）：未处理新输入、自动授权失效必须在任何供应商提交前挡下。 */
export function checkMediaSubmissionEligibility(input: {
  control?: AgentRunControl;
  /** 无人值守/自动动作才要求输入已处理；普通手动节点仍走确认卡。 */
  automatic: boolean;
  authorization?: { unattendedRunId?: string; unattendedControlRevision?: number };
}): MediaSubmissionEligibilityViolation | undefined {
  if (input.control && input.automatic && hasPendingAgentInput(input.control)) {
    return { status: 409, code: "MEDIA_TASK_PENDING_INPUT", message: "检测到尚未处理的新用户输入，本次自动提交已挡下；请先读取新输入再决定是否继续" };
  }
  if (input.authorization && !isAutoAuthorizationCurrent(input.control, input.authorization)) {
    return { status: 409, code: "MEDIA_TASK_AUTHORIZATION_REVOKED", message: "本次自动授权来自已关闭或已换代的无人值守 run，已作废；没有提交任何付费任务" };
  }
  return undefined;
}

// ── 单次意图的供应商费用锁：按镜头 + 请求号幂等占用，明确未下单才释放，状态未知转核对 ──

export type MediaBudgetIntentStatus = "reserved" | "submitted" | "released" | "reconcileRequired";

export type MediaBudgetIntent = {
  reservationId: string;
  shotId: string;
  requestId: string;
  estimateCap: number;
  status: MediaBudgetIntentStatus;
  manualApprovalId: string;
  occupied: number;
  createdAt: number;
};

export type ReserveMediaBudgetIntentInput = {
  workspace: string;
  shotId: string;
  requestId: string;
  /** 本次意图的估算上限；占用预算时按上限冻结。 */
  estimateCap: number;
  /** 人工批准记录；缺失或未批准时不占用、不发送。 */
  manualApproval?: { approved: boolean; approvalId: string } | null;
  /** 预算总额上限（含已在途占用）；缺省不设限。 */
  budgetLimit?: number;
  now?: () => number;
};

export type ReserveMediaBudgetIntentResult =
  | { status: "reserved"; reservation: MediaBudgetIntent; duplicate: false; sent: 1 }
  | { status: "duplicate"; reservation: MediaBudgetIntent; duplicate: true; sent: 0 }
  | { status: "rejected"; code: "MEDIA_BUDGET_APPROVAL_REQUIRED" | "MEDIA_BUDGET_INVALID" | "MEDIA_BUDGET_EXCEEDED"; message: string; sent: 0 };

type WorkspaceBudgetIntents = { reservations: Map<string, MediaBudgetIntent>; byRequest: Map<string, string>; occupiedByShot: Map<string, number>; occupiedTotal: number };

const budgetIntentStores = new Map<string, WorkspaceBudgetIntents>();

function budgetIntentStore(workspace: string) {
  let store = budgetIntentStores.get(workspace);
  if (!store) {
    store = { reservations: new Map(), byRequest: new Map(), occupiedByShot: new Map(), occupiedTotal: 0 };
    budgetIntentStores.set(workspace, store);
  }
  return store;
}

/** 测试/进程内清理：清空某个工作区的意图预算锁。 */
export function resetMediaBudgetIntents(workspace?: string) {
  if (workspace === undefined) budgetIntentStores.clear();
  else budgetIntentStores.delete(workspace);
}

function recalcOccupancy(store: WorkspaceBudgetIntents) {
  store.occupiedTotal = 0;
  store.occupiedByShot.clear();
  for (const intent of store.reservations.values()) {
    if (intent.occupied <= 0) continue;
    store.occupiedTotal += intent.occupied;
    store.occupiedByShot.set(intent.shotId, (store.occupiedByShot.get(intent.shotId) ?? 0) + intent.occupied);
  }
}

/**
 * 占用一次供应商费用意图：同镜头同请求号并发两次只占一次；超预算或缺少人工批准时 0 发送。
 * ACT: 幂等键是 shotId + requestId，占用按估算上限冻结；只有明确未下单才释放，未知转核对且不自动重发。
 */
export function reserveMediaBudgetIntent(input: ReserveMediaBudgetIntentInput): ReserveMediaBudgetIntentResult {
  const store = budgetIntentStore(input.workspace);
  const requestKey = `${input.shotId}\u0000${input.requestId}`;
  const existingId = store.byRequest.get(requestKey);
  if (existingId) {
    const existing = store.reservations.get(existingId);
    if (existing) return { status: "duplicate", reservation: existing, duplicate: true, sent: 0 };
  }
  if (!Number.isFinite(input.estimateCap) || input.estimateCap < 0) return { status: "rejected", code: "MEDIA_BUDGET_INVALID", message: "估算上限必须是非负有限数值，本次 0 发送", sent: 0 };
  if (!input.manualApproval || input.manualApproval.approved !== true || !input.manualApproval.approvalId) {
    return { status: "rejected", code: "MEDIA_BUDGET_APPROVAL_REQUIRED", message: "缺少人工批准记录，本次未占用预算且 0 发送", sent: 0 };
  }
  if (input.budgetLimit !== undefined) {
    const remaining = input.budgetLimit - store.occupiedTotal;
    if (input.estimateCap > remaining) {
      return { status: "rejected", code: "MEDIA_BUDGET_EXCEEDED", message: `本次估算上限 ${input.estimateCap} 超过剩余预算 ${Math.max(0, remaining)}，本次 0 发送`, sent: 0 };
    }
  }
  const now = (input.now ?? Date.now)();
  const intent: MediaBudgetIntent = {
    reservationId: `media-budget-intent-${crypto.randomUUID()}`,
    shotId: input.shotId,
    requestId: input.requestId,
    estimateCap: input.estimateCap,
    status: "reserved",
    manualApprovalId: input.manualApproval.approvalId,
    occupied: input.estimateCap,
    createdAt: now,
  };
  store.reservations.set(intent.reservationId, intent);
  store.byRequest.set(requestKey, intent.reservationId);
  store.occupiedTotal += intent.occupied;
  store.occupiedByShot.set(intent.shotId, (store.occupiedByShot.get(intent.shotId) ?? 0) + intent.occupied);
  return { status: "reserved", reservation: intent, duplicate: false, sent: 1 };
}

/** 结算意图：明确未下单才释放占用；已提交保持占用；超时/状态未知转核对（不自动重试）。 */
export function settleMediaBudgetIntent(input: { workspace: string; reservationId: string; outcome: "notSubmitted" | "submitted" | "unknown" }): { ok: boolean; status?: MediaBudgetIntentStatus; released: boolean; reconcileRequired: boolean; code?: string } {
  const store = budgetIntentStore(input.workspace);
  const intent = store.reservations.get(input.reservationId);
  if (!intent) return { ok: false, released: false, reconcileRequired: false, code: "MEDIA_BUDGET_INTENT_MISSING" };
  if (input.outcome === "notSubmitted") {
    // 只有明确未下单才释放占用；已提交/已核对的记录不能借此退回预算。
    if (intent.status === "reserved") {
      intent.status = "released";
      intent.occupied = 0;
      // 明确未下单：释放后同请求号可重新发起一次新的意图。
      store.byRequest.delete(`${intent.shotId}\u0000${intent.requestId}`);
      recalcOccupancy(store);
      return { ok: true, status: "released", released: true, reconcileRequired: false };
    }
    return { ok: false, status: intent.status, released: false, reconcileRequired: intent.status === "reconcileRequired", code: "MEDIA_BUDGET_INTENT_NOT_RELEASABLE" };
  }
  if (input.outcome === "submitted") {
    intent.status = "submitted";
    return { ok: true, status: "submitted", released: false, reconcileRequired: false };
  }
  // 超时/响应未知：保持占用并转核对，绝不自动重发或释放预算。
  intent.status = "reconcileRequired";
  return { ok: true, status: "reconcileRequired", released: false, reconcileRequired: true };
}

/** 状态未知（超时）的意图只能人工核对：自动重试发送 0 次，不重复扣费。 */
export function retryMediaBudgetIntent(input: { workspace: string; reservationId: string }): { sent: 0; status: MediaBudgetIntentStatus; code?: string; message: string } {
  const store = budgetIntentStore(input.workspace);
  const intent = store.reservations.get(input.reservationId);
  if (!intent) return { sent: 0, status: "reconcileRequired", code: "MEDIA_BUDGET_INTENT_MISSING", message: "找不到该费用意图，0 次自动重试" };
  if (intent.status === "reconcileRequired" || intent.status === "submitted") {
    return { sent: 0, status: intent.status, code: "MEDIA_BUDGET_RECONCILE_REQUIRED", message: "该意图状态未知/已提交，只允许人工核对，不自动重试、不重复扣费" };
  }
  return { sent: 0, status: intent.status, code: "MEDIA_BUDGET_RETRY_NOT_NEEDED", message: "该意图未处于待重试状态，自动重试 0 次" };
}

export function getMediaBudgetIntent(workspace: string, reservationId: string): MediaBudgetIntent | undefined {
  return budgetIntentStore(workspace).reservations.get(reservationId);
}

export function mediaBudgetIntentOccupancy(workspace: string, shotId?: string) {
  const store = budgetIntentStore(workspace);
  return { total: store.occupiedTotal, ...(shotId !== undefined ? { shot: store.occupiedByShot.get(shotId) ?? 0 } : {}) };
}
