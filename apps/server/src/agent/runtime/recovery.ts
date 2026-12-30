import { basename, isAbsolute, join, resolve } from "node:path";
import { lstat, readFile } from "@easyvideogen/file";
import { z } from "zod";
import { describeNodeError } from "@easyvideogen/node-shared/nodeErrorAdvice";
import { deterministicMediaFailureKind, mediaDeterministicFailureAdvice } from "@/agent/runtime/mediaRecovery";
import {
  beginProductionStepRecovery, claimProductionExecution, clearProductionRecoveryBlock, deliveryStatusOf, inspectProductionState, isPreferenceConflictReason, isProductionExecutionHeldLive, migrateProductionStateIfNeeded,
  productionStepEvidenceReconcilePrefix, productionStepStaleLimit, readProductionRecoveryBlock, recordProductionRecoveryBlock, recordProductionStepEvidence, refreshProductionRootState, releaseProductionExecution, restoreProductionState,
  readProductionCounters, readProductionSubmissionLimit, resumeProductionExecutorSteps, updateProductionState, workspaceMediaAssetPath,
} from "@/agent/runtime/productionState";
import type {
  ProductionCheckpoint, ProductionClaimToken, ProductionProgress, ProductionRecord, ProductionRecoveryBlock, ProductionRestoreResult, ProductionRootState,
  ProductionState, ProductionStateInspection, ProductionStep, ProductionStepEvidenceUpdate, ProductionStopFlag,
} from "@/agent/runtime/productionState";
import { readBridgeOperation } from "@/agent/runtime/bridgeOps";
import type { BridgeOperationRecord } from "@/agent/runtime/bridgeOps";
import { createAgentRunControl, productionRecordGoal, readUnattendedPreference } from "@/agent/runtime/control";
import type { AgentRunGoal } from "@/agent/runtime/control";
import { isWithin } from "@/utils/workspace/files";

// ---------------------------------------------------------------------------
// 唯一恢复入口、执行端分流与宿主校验
// ---------------------------------------------------------------------------

export type ProductionRecoveryStatus =
  | "noProduction"
  | "delivered"
  | "stopped"
  | "preferenceOff"
  | "preferenceMismatch"
  | "blocked"
  | "heldByActiveRun"
  | "waitingExecutor"
  | "reconcileRequired"
  | "resumable";

export type ProductionRecoveryStepView = {
  stepId: string;
  kind: string;
  status: string;
  taskId?: string;
  opId?: string;
  reason?: string;
};

export type ProductionRecoveryInput = {
  trigger: "start" | "attach";
  /** 新激活的根运行身份；start 未提供时生成一次性身份，绝不复用旧 runId。 */
  runId?: string;
  productionId?: string;
  goal?: AgentRunGoal;
  canvasId?: string;
  branchId?: string;
  model?: ProductionCheckpoint["model"];
  rootSessionId?: string;
  /** 系统/启动/attach 恢复必须为 true；recoveryOnly 永远不构成解除用户停止的新意图。 */
  recoveryOnly?: boolean;
  /** 用户显式继续意图（新消息）：仅 start 且 recoveryOnly!==true 时才可解除用户停止。 */
  userContinue?: boolean;
  /** 校验时捕获的继续身份；与 userContinue 一起用于 claim 时核对停止未被期间新写入的停止替换。 */
  continuation?: ProductionClaimToken;
  leaseMs?: number;
  /** 调用方已在同一入口前完成 restoreProductionState（填充运行期质量表）；避免重复对账写。 */
  restoreAlreadyDone?: boolean;
  /**
   * ACT: 调用方已知的浏览器执行端在线状态。启动续跑（零浏览器）传 false，
   * 避免把“检查点还没标记不可用”误判成执行端在线；未传时按检查点持久标记推断。
   */
  executorAvailable?: boolean;
};

export type ProductionRecoveryOutcome = {
  status: ProductionRecoveryStatus;
  trigger: "start" | "attach";
  /** 本次是否仅为系统恢复；true 时绝不能被宿主当成用户继续。 */
  recoveryOnly: boolean;
  /** 本调用是否持有需在根 run 结束时按 runId 释放的执行权；非驻留结果会在返回前释放。 */
  executionHeld: boolean;
  /** 是否允许运行时继续自动执行（恢复步骤）；false 表示不得下发新订单。 */
  autoContinue: boolean;
  productionId?: string;
  runId?: string;
  rootState?: ProductionRootState;
  reason?: string;
  /** ACT: 结构化阻断原因（与 status 分开）；恢复成功/条件消失后清除持久记录。 */
  block?: ProductionRecoveryBlock;
  /** 本次看到/保留的停止标记快照；调用方延后执行继续时据此做原子比较。 */
  stop?: ProductionStopFlag;
  steps: ProductionRecoveryStepView[];
  resumedExecutorSteps?: string[];
  suspendedSteps?: string[];
  gaps?: string[];
};

/** ACT: 四入口共用的恢复视图；不以 started/running 判定恢复成功。 */
export type ProductionRecoveryView = {
  /** 本次调用是否新启动了续跑 run。 */
  runStarted: boolean;
  /** 未完成步骤（含 pending/running/waitingExecutor/reconcileRequired/suspended/failed）。 */
  stepPending: number;
  stepDone: number;
  /** 该制作已产生的供应商订单数（制作记录 pendingTasks/operations，未真正发出的登记不计）。 */
  externalOrders: number;
};

export type ProductionRecoveryProjection = {
  productionId?: string;
  steps: ProductionRecoveryStepView[];
  externalOrders: number;
};

export function createScratchControl(cwd: string, sessionFile: string, input: ProductionRecoveryInput, record: ProductionRecord) {
  // ACT: 恢复对账只借 control 的记录容器，不注册、不授权；旧授权不会因为恢复而复活。
  const control = createAgentRunControl({
    runId: input.runId ?? crypto.randomUUID(),
    sessionId: sessionFile,
    sessionPath: join(cwd, ".agent/sessions", sessionFile),
    canvasId: input.canvasId ?? record.canvasId ?? "",
    goal: input.goal ?? productionRecordGoal(record) ?? "chat",
    unattended: false,
  });
  // ACT: 对账对象必须带原制作的画布/分支身份，不能落回当前 active 制作或主分支作用域。
  const branchId = input.branchId ?? record.branchId;
  if (branchId) control.branchId = branchId;
  return control;
}

function isRecordDelivered(record: ProductionRecord) {
  // ACT: 旧 completed 没有 final/交付证据时不算已交付，避免旧项目被误判完成而无法接续。
  if (record.status === "archived") return true;
  const final = record.final;
  if (!final) return false;
  return final.pass || final.capped === true || final.deliveryStatus === "passed"
    || final.deliveryStatus === "deliveredWithGaps" || final.deliveryStatus === "delivered"
    || final.deliveryStatus === "cannotDeliverPlayable";
}

function normalizeRecoveryCanvas(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed.replaceAll("\\", "/").replace(/^\.?\//, "") : undefined;
}

function selectRecoveryRecord(state: ProductionState, input: { productionId?: string; canvasId?: string; branchId?: string }) {
  if (input.productionId) return state.productions.find(record => record.productionId === input.productionId);
  const live = state.productions.filter(record => record.status !== "archived");
  const branchId = input.branchId?.trim();
  if (branchId) {
    return live
      .filter(record => record.branchId === branchId)
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
  }
  const canvasId = normalizeRecoveryCanvas(input.canvasId);
  if (canvasId) {
    const matched = live.filter(record =>
      normalizeRecoveryCanvas(record.canvasId) === canvasId || normalizeRecoveryCanvas(record.canvasPath) === canvasId);
    // ACT: 同一画布可同时有主稿与分支记录（分支记录沿用主画布 canvasId）；没有分支上下文时优先主稿，只有分支画布本身命中分支记录。
    return matched.find(record => !record.branchId?.trim())
      ?? matched.sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
  }
  const active = state.activeProductionId
    ? state.productions.find(record => record.productionId === state.activeProductionId && record.status !== "archived")
    : undefined;
  if (active) return active;
  return [...live].sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
}

/** ACT: 步骤唯一投影；四入口与首条消息路径都只能经这里生成步骤状态。 */
export function projectProductionRecoverySteps(record: ProductionRecord): ProductionRecoveryStepView[] {
  return Object.values(record.checkpoint?.steps ?? {})
    .sort((left, right) => left.stepId.localeCompare(right.stepId))
    .map(step => ({
      stepId: step.stepId,
      kind: step.kind,
      status: step.status,
      ...(step.taskId ? { taskId: step.taskId } : {}),
      ...(step.opId ? { opId: step.opId } : {}),
      ...(step.lastReason ? { reason: step.lastReason } : {}),
    }));
}

/**
 * ACT: 外部订单数取制作记录里最可靠的两处账本并去重：
 * - pendingTasks 只计非终态（failed/canceled 不计；unknown 必须计入，可能已产生供应商订单）；
 * - media operation 按 attemptConsumed!==false 或已成功/已提交计入；
 * - export operation 一律计入（导出路径从不推进 attemptConsumed，且导出任务本身已发出，不能因该标记漏计）。
 */
export function productionExternalOrders(record: ProductionRecord): number {
  const orders = new Set<string>();
  for (const task of Object.values(record.pendingTasks)) {
    if (task.status === "failed" || task.status === "canceled") continue;
    orders.add(`media:${task.taskId}`);
  }
  for (const operation of Object.values(record.operations)) {
    if (operation.kind === "export") {
      orders.add(`export:${operation.exportTaskId ?? operation.opId}`);
      continue;
    }
    if (operation.status !== "succeeded" && operation.status !== "submitted" && operation.attemptConsumed === false) continue;
    if (operation.taskId) orders.add(`media:${operation.taskId}`);
  }
  return orders.size;
}

export function buildProductionRecoveryView(input: { steps: ProductionRecoveryStepView[]; runStarted: boolean; externalOrders?: number }): ProductionRecoveryView {
  return {
    runStarted: input.runStarted,
    stepPending: input.steps.filter(step => step.status !== "done").length,
    stepDone: input.steps.filter(step => step.status === "done").length,
    externalOrders: input.externalOrders ?? 0,
  };
}

/** 从持久制作记录读取统一投影；记录损坏/不可读/没有制作时返回 undefined（调用方退回恢复结果里的步骤）。 */
export async function projectProductionRecoveryState(cwd: string, sessionFile: string, input: { productionId?: string } = {}): Promise<ProductionRecoveryProjection | undefined> {
  const inspected = await inspectSupportedProductionState(cwd, sessionFile);
  if (inspected.kind !== "ok" || !inspected.state) return undefined;
  const record = selectRecoveryRecord(inspected.state, input);
  if (!record) return undefined;
  return { productionId: record.productionId, steps: projectProductionRecoverySteps(record), externalOrders: productionExternalOrders(record) };
}

/**
 * ACT: 无可执行步骤时的统一根状态投影：等执行端/待对账/其余按阻断。
 * 只读预检（首窗启动）与 attach 接回后也用同一判定，避免把“只剩待对账”报成 resumable。
 */
function projectNonRunnableProductionStatus(record: ProductionRecord, steps: ProductionRecoveryStepView[]) {
  const runnable = steps.some(step => step.status === "pending" || step.status === "running");
  if (runnable) return undefined;
  const rootState = record.checkpoint?.rootState ?? "running";
  const status: ProductionRecoveryStatus = rootState === "waitingExecutor" ? "waitingExecutor"
    : rootState === "reconcileRequired" ? "reconcileRequired" : "blocked";
  const reason = status === "waitingExecutor" ? "所有可执行步骤都在等浏览器执行端接回"
    : status === "reconcileRequired" ? "只剩需要核对的订单/导出，核对不重投"
      : "没有可自动执行的步骤（已挂起或需人工处理）";
  // ACT: 空步骤或全部步骤完成不能单独证明还有剩余工作：只有存在在途任务，或可信成片目标尚未交付时才允许自动续跑。
  // 普通聊天、只有局部产物的已完成制作重启后不再拉起自动 run；有挂起/失败/待核对步骤时仍保持阻断。
  const trustedFinalVideo = productionRecordGoal(record) === "finalVideo";
  const hasOpenTask = Object.values(record.pendingTasks ?? {}).some(task => task.status === "pending" || task.status === "running");
  const hasRemainingWork = hasOpenTask || trustedFinalVideo;
  if (status === "blocked" && record.status === "active"
    && (record.gaps?.length ?? 0) === 0 && !isRecordDelivered(record)
    && steps.every(step => step.status === "done") && hasRemainingWork) return undefined;
  return {
    status, rootState, reason,
    ...(status === "reconcileRequired" ? { block: { kind: "reconcileRequired" as const, retryable: false, detail: reason } } : {}),
  };
}

const bridgeStepIdPrefix = "bridge:";

function bridgeStepOpId(step: ProductionStep): string | undefined {
  if (step.opId) return step.opId;
  return step.stepId.startsWith(bridgeStepIdPrefix) ? step.stepId.slice(bridgeStepIdPrefix.length) : undefined;
}

/** ACT: 重启后内存等待已丢失：按持久桥接账本判定 browserBound 步骤，只有 completed 见证才算 done。 */
async function bridgeStepEvidenceUpdate(cwd: string, step: ProductionStep): Promise<ProductionStepEvidenceUpdate | undefined> {
  const opId = bridgeStepOpId(step);
  const gapBase = { ...(step.slot ? { slot: step.slot } : {}), ...(step.taskId ? { taskId: step.taskId } : {}) };
  if (!opId) {
    return {
      stepId: step.stepId, status: "reconcileRequired",
      reason: "浏览器步骤缺少操作身份；重启后无法核对是否已执行，保持待核对",
      gap: { reason: "bridgeStepIdentityMissing", detail: `浏览器步骤 ${step.stepId} 缺少 opId，重启后无法确认执行结果`, ...gapBase },
    };
  }
  let ledger: BridgeOperationRecord | undefined;
  try {
    ledger = await readBridgeOperation(cwd, opId);
  } catch {
    return {
      stepId: step.stepId, status: "reconcileRequired",
      reason: `桥接操作账本损坏（${opId}）；重启后无法确认该浏览器步骤是否执行，保持待核对`,
      gap: { reason: "bridgeStepLedgerCorrupt", detail: `${opId}：账本损坏，重启后无法确认是否执行`, ...gapBase },
    };
  }
  if (!ledger) {
    return {
      stepId: step.stepId, status: "reconcileRequired",
      reason: `桥接账本没有该操作记录（${opId}）；重启后无法确认浏览器步骤是否执行，保持待核对`,
      gap: { reason: "bridgeStepLedgerMissing", detail: `${opId}：账本无记录，重启后无法确认是否执行`, ...gapBase },
    };
  }
  if (ledger.status === "completed") {
    return { stepId: step.stepId, status: "done", reason: "桥接账本已有完成见证" };
  }
  if (ledger.status === "notExecuted" || ledger.status === "pending") {
    // ACT: 从未下发/执行前拒绝不算完成，但也不能再作为可运行步骤反复造 run；标 failed 留 gap 供重试。
    return {
      stepId: step.stepId, status: "failed",
      reason: `浏览器步骤未执行（${opId}，账本状态 ${ledger.status}），可重新调度`,
      gap: { reason: "bridgeStepNotExecuted", detail: `${opId}：账本状态 ${ledger.status}，重启时未执行`, ...gapBase },
    };
  }
  return {
    stepId: step.stepId, status: "reconcileRequired",
    reason: `浏览器步骤已下发但无法确认执行结果（${opId}，账本状态 ${ledger.status}）；保持待核对，禁止自动重放`,
    gap: { reason: "bridgeStepDispatchedUnknown", detail: `${opId}：账本状态 ${ledger.status}，重启后无法确认是否执行`, ...gapBase },
  };
}

async function exportArtifactExists(cwd: string, outputPath: string) {
  const target = isAbsolute(outputPath) ? outputPath : join(cwd, outputPath);
  return lstat(target).then(info => info.isFile(), () => false);
}

/** ACT: done/reconcileRequired 的 finalReview、export 步骤必须仍有真实证据；返回证据判定的目标状态。 */
type RecordedStepEvidenceVerdict =
  | { status: "done" }
  | { status: "reconcileRequired"; reason: string; gap: { reason: string; detail?: string; slot?: string; taskId?: string } };

async function recordedStepEvidenceVerdict(cwd: string, record: ProductionRecord, step: ProductionStep): Promise<RecordedStepEvidenceVerdict> {
  if (step.kind === "finalReview") {
    const key = step.stepId.startsWith("finalReview:") ? step.stepId.slice("finalReview:".length) : step.stepId;
    const version = record.exports.find(item => String(item.version) === key);
    // ACT: 历史版本（已清理/已 stale）按同步的“关闭”语义处理，不能因历史证据失效阻塞当前制作；
    // 仍在场的版本必须仍有独立验收记录才算 done。
    if (!version || version.status === "stale" || version.review) return { status: "done" };
    return {
      status: "reconcileRequired",
      reason: `${productionStepEvidenceReconcilePrefix}：成片验收（版本 ${key}）缺少验收记录，不能仅凭检查点视为完成，保持待核对`,
      gap: { reason: "finalReviewEvidenceMissing", detail: `finalReview:${key}：仍在场版本缺少独立验收记录` },
    };
  }
  if (step.kind === "export") {
    const opId = step.opId ?? (step.stepId.startsWith("export:") ? step.stepId.slice("export:".length) : step.stepId);
    const operation = Object.values(record.operations).find(item => item.opId === opId);
    // ACT: 导出记录与操作路径按工作区相对路径归一化后比较，避免 ./、绝对路径或分隔符差异造成误判为“证据失效”。
    const outputPath = operation?.outputPath ? workspaceMediaAssetPath(cwd, operation.outputPath) : undefined;
    const version = outputPath ? record.exports.find(item => workspaceMediaAssetPath(cwd, item.outputPath) === outputPath) : undefined;
    // ACT: 被新版本取代/已清理的历史导出按同步关闭语义处理；仍在场的导出版本必须操作成功、版本在册且成片文件仍在。
    if (version && version.status === "stale") return { status: "done" };
    if (!version) {
      if (operation?.status === "succeeded") {
        return {
          status: "reconcileRequired",
          reason: `${productionStepEvidenceReconcilePrefix}：导出（${opId}）操作已成功但制作记录缺少对应导出版本，保持待核对`,
          gap: { reason: "exportEvidenceMissing", detail: `export:${opId}：缺少对应导出版本 ${operation.outputPath ?? ""}` },
        };
      }
      return { status: "done" };
    }
    const fileExists = outputPath ? await exportArtifactExists(cwd, outputPath) : false;
    if (!operation || operation.status !== "succeeded" || !fileExists) {
      const why = !operation || operation.status !== "succeeded" ? "缺少成功的导出操作" : "成片文件不存在";
      return {
        status: "reconcileRequired",
        reason: `${productionStepEvidenceReconcilePrefix}：导出（${opId}）${why}；保持待核对`,
        gap: { reason: "exportArtifactMissing", detail: `export:${opId}：${outputPath ?? operation?.outputPath ?? "未知路径"}${fileExists ? "" : " 文件不存在/操作失败"}` },
      };
    }
  }
  return { status: "done" };
}

/**
 * ACT: 恢复前复核步骤完成证据（浏览器桥/导出/成片验收），复核失败改 reconcileRequired/failed 并写 gap。
 * 返回是否有步骤状态被改写；只用于“检查点声称完成/可运行”的步骤，已有挂起/等待语义不覆盖。
 */
async function reconcileProductionStepEvidence(cwd: string, sessionFile: string, record: ProductionRecord): Promise<boolean> {
  const checkpoint = record.checkpoint;
  if (!checkpoint) return false;
  const updates: ProductionStepEvidenceUpdate[] = [];
  for (const step of Object.values(checkpoint.steps)) {
    const browserBound = step.kind === "bridge" || step.browserBound === true || step.stepId.startsWith(bridgeStepIdPrefix);
    if (browserBound) {
      // 已经是等执行端/待核对/挂起/失败的步骤由各自流程处理，不复核；只处理“可运行”和“声称完成”。
      if (step.status !== "pending" && step.status !== "done") continue;
      const update = await bridgeStepEvidenceUpdate(cwd, step);
      if (update && (update.status !== step.status || update.reason !== step.lastReason)) updates.push(update);
      continue;
    }
    // 只复核“声称完成”以及本复核曾标为待核对的步骤；证据恢复后允许回到 done，避免永久卡死。
    const recheck = step.status === "done"
      || (step.status === "reconcileRequired" && step.lastReason?.startsWith(productionStepEvidenceReconcilePrefix) === true);
    if (!recheck) continue;
    const verdict = await recordedStepEvidenceVerdict(cwd, record, step);
    if (verdict.status === step.status) continue;
    updates.push(verdict.status === "done"
      ? { stepId: step.stepId, status: "done", reason: "恢复复核证据已恢复，按证据重新视为完成" }
      : { stepId: step.stepId, status: "reconcileRequired", reason: verdict.reason, gap: verdict.gap });
  }
  if (!updates.length) return false;
  return recordProductionStepEvidence(cwd, sessionFile, record.productionId, updates).catch(error => {
    console.warn("[制作恢复] 写回步骤证据复核结果失败：", error);
    return false;
  });
}

const productionRecordSchema = z.object({
  productionId: z.string().min(1),
  targetKey: z.string(),
  sessionFile: z.string().min(1),
  status: z.enum(["active", "completed", "archived"]),
  startedAt: z.string(),
  updatedAt: z.string(),
  assets: z.record(z.string(), z.unknown()),
  operations: z.record(z.string(), z.unknown()),
  exports: z.array(z.object({
    version: z.number(),
    outputPath: z.string(),
    timelineRevision: z.string(),
    status: z.enum(["exported", "pendingAcceptance", "accepted", "rejected", "stale"]),
  }).passthrough()),
  pendingTasks: z.record(z.string(), z.unknown()),
  gaps: z.array(z.unknown()),
  checkpoint: z.object({
    version: z.literal(1),
    rootSessionFile: z.string().min(1),
    rootState: z.enum(["running", "waitingExecutor", "reconcileRequired", "interrupted", "userStopped", "delivered", "failed"]),
    steps: z.record(z.string(), z.object({
      stepId: z.string().min(1),
      kind: z.enum(["media", "review", "export", "finalReview", "timeline", "branch", "deliver", "bridge"]),
      status: z.enum(["pending", "running", "waitingExecutor", "reconcileRequired", "suspended", "done", "failed"]),
      staleCount: z.number().nonnegative(),
    }).passthrough()),
    counts: z.object({ recoveries: z.number().nonnegative(), noProgress: z.number().nonnegative() }).passthrough(),
  }).passthrough().optional(),
}).passthrough();

const productionStateV2Schema = z.object({
  version: z.literal(2),
  sessionFile: z.string().min(1),
  updatedAt: z.string(),
  productions: z.array(productionRecordSchema),
}).passthrough();

// ACT: 最早的状态文件没有 version；只有存在可识别 assets 映射时才按 v1 迁移，其他缺版本结构一律阻断。
const productionStateV1Schema = z.object({
  version: z.literal(1).optional(),
  assets: z.record(z.string(), z.unknown()),
}).passthrough();

function productionSchemaReason(error: z.ZodError) {
  const issue = error.issues[0];
  return issue ? `${issue.path.join(".") || "root"}：${issue.message}` : "制作记录结构无效";
}

/**
 * 当前 normalizeState 会兼容并丢弃部分旧字段；恢复/迁移前必须先对原始字节做严格版本与结构预检。
 * 只有 ENOENT 是未创建；其他读取错误、未知版本和非法制作项全部阻断，绝不进入空状态写入口。
 */
async function inspectSupportedProductionState(cwd: string, sessionFile: string): Promise<ProductionStateInspection> {
  // ACT: 用户体验——损坏/EACCES 的用户提示必须带制作记录路径，用户才知道去修哪个文件；路径只做展示，不参与身份校验。
  const stateRelativePath = `.agent/production/${basename(sessionFile)}.json`;
  let text: string;
  try {
    text = await readFile(join(cwd, stateRelativePath), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", reason: `读取制作记录失败（${stateRelativePath}）：${code ?? (error instanceof Error ? error.message : String(error))}` };
  }
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (error) { return { kind: "corrupt", reason: `制作记录损坏（${stateRelativePath}）：${error instanceof Error ? error.message : String(error)}` }; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kind: "corrupt", reason: `制作记录损坏（${stateRelativePath}）：根节点必须是对象` };
  const version = (raw as { version?: unknown }).version;
  if (version === 2) {
    const parsed = productionStateV2Schema.safeParse(raw);
    if (!parsed.success) return { kind: "corrupt", reason: productionSchemaReason(parsed.error) };
  } else if (version === 1 || version === undefined) {
    const parsed = productionStateV1Schema.safeParse(raw);
    if (!parsed.success) return { kind: "corrupt", reason: productionSchemaReason(parsed.error) };
  } else {
    return { kind: "corrupt", reason: `不支持的制作记录版本：${String(version)}` };
  }
  return inspectProductionState(cwd, sessionFile);
}

/**
 * 步骤“真实前进”指纹：只有内容版本/供应商状态/审查/导出/分支状态变化才会变化。
 * 相同指纹重复恢复才计无进展次数；等待外部事件时调用方不传指纹，不扣次数。
 */
export function productionStepProgressMark(record: ProductionRecord, stepId: string): string | undefined {
  const [kind, key] = stepId.split(":", 2);
  if (!key) return undefined;
  if (kind === "review") {
    const assets = Object.values(record.assets).filter(asset => asset.slot === key && asset.status !== "superseded");
    if (!assets.length) return `review:${key}:none`;
    return `review:${key}:${assets.map(asset => `${asset.path}@${asset.version}:${asset.contentHash ?? ""}:${asset.status}@${asset.qualityRounds}#${asset.review?.hash ?? ""}`).sort().join("|")}`;
  }
  if (kind === "media") {
    const pending = record.pendingTasks[key];
    // ACT: 健康在途任务只按原句柄等待/核对，不是一次可执行恢复，不累计无进展。
    if (pending && ["pending", "running", "submitted"].includes(pending.status)) return undefined;
    const assets = Object.values(record.assets).filter(asset => asset.taskId === key && asset.status !== "superseded");
    if (!pending && !assets.length) return undefined;
    return `media:${key}:${pending?.status ?? ""}:${assets.map(asset => `${asset.path}@${asset.version}:${asset.contentHash ?? ""}:${asset.status}`).sort().join("|")}`;
  }
  if (kind === "export") {
    const operation = Object.values(record.operations).find(item => item.opId === key);
    if (!operation) return undefined;
    // ACT: 导出已提交且仍在供应商/执行端处理时等待外部事件，不扣恢复次数。
    if (operation.status === "submitted") return undefined;
    return `export:${key}:${operation.status}:${operation.exportTaskId ?? ""}:${operation.outputPath ?? ""}:${operation.timelineRevision ?? ""}`;
  }
  if (kind === "bridge") return undefined;
  if (kind === "finalReview") {
    const version = record.exports.find(item => String(item.version) === key);
    if (!version) return undefined;
    return `finalReview:${key}:${version.status}:${version.fileHash ?? ""}:${version.timelineRevision}:${version.review?.reviewHash ?? ""}`;
  }
  return `production:${record.status}:${record.final?.rounds ?? 0}`;
}

/** 对账投影只补真实状态；同一步没有真实前进时，恢复前的挂起/等待/待核对状态必须保留。 */
async function preserveNonRunnableProductionSteps(cwd: string, sessionFile: string, before: ProductionRecord) {
  const preserved = Object.values(before.checkpoint?.steps ?? {}).filter(step =>
    step.status === "suspended" || step.status === "waitingExecutor" || step.status === "reconcileRequired");
  if (!preserved.length) return;
  await updateProductionState(cwd, sessionFile, state => {
    const current = state.productions.find(record => record.productionId === before.productionId);
    if (!current?.checkpoint) return;
    for (const previous of preserved) {
      const step = current.checkpoint.steps[previous.stepId];
      if (!step || (step.status !== "pending" && step.status !== "running")) continue;
      if (productionStepProgressMark(before, previous.stepId) !== productionStepProgressMark(current, previous.stepId)) continue;
      step.status = previous.status;
      step.lastReason = previous.lastReason;
      step.updatedAt = new Date().toISOString();
    }
    refreshProductionRootState(current);
  });
}

function preferenceRecoveryBlock(reason: string): ProductionRecoveryBlock {
  // ACT: 偏好记录损坏/结构不符属于偏好冲突，由用户显式“继续制作”越过自动恢复门；
  // 读取失败（权限/IO）属于可修复后重试的访问阻断，自动恢复与显式继续都不能越过。
  return isPreferenceConflictReason(reason)
    ? { kind: "preferenceConflict", retryable: true, detail: reason }
    : { kind: "eacces", retryable: true, detail: reason };
}

function inspectionRecoveryBlock(inspected: ProductionStateInspection): ProductionRecoveryBlock | undefined {
  // ACT: 损坏要人工修复记录后才可能继续，故 retryable=true（重试前必须修好文件）；
  // EACCES 修权限后可重试；缺插件由能力预检决定，这里不产生。
  if (inspected.kind === "corrupt") return { kind: "corrupt", retryable: true, detail: inspected.reason };
  if (inspected.kind === "unreadable") return { kind: "eacces", retryable: true, detail: inspected.reason };
  return undefined;
}

function preferenceMismatchBlock(detail: string): ProductionRecoveryBlock {
  // ACT: 版本不一致不允许自动恢复绕过；用户显式“继续制作”可越过并在取得执行权后推进版本。
  return { kind: "preferenceConflict", retryable: true, detail };
}

/**
 * 唯一恢复入口：启动与 attach 共用。
 * 顺序固定：检查停止与偏好 → 核对桥/媒体/导出/未评审版本（核对不发新订单）→ 竞争同一制作唯一执行权。
 * attach 不创建新 run，只把等待浏览器执行端的步骤接回；真正的继续由拿到执行权的根 run 执行。
 */
async function recoverProductionExecutionUnsafe(cwd: string, sessionFile: string, input: ProductionRecoveryInput): Promise<ProductionRecoveryOutcome> {
  const trigger = input.trigger;
  const recoveryOnly = trigger === "attach" || input.recoveryOnly === true;
  const userContinue = !recoveryOnly && input.userContinue === true;
  const base = {
    trigger, recoveryOnly, executionHeld: false, steps: [] as ProductionRecoveryStepView[], autoContinue: false,
  };
  const preference = await readUnattendedPreference(cwd, sessionFile);
  // ACT: 偏好记录损坏/结构不符属于 preferenceConflict，用户显式“继续制作”可越过；
  // 读取失败（权限/IO）仍按访问阻断处理，自动恢复与显式继续都不能越过。
  const preferenceConflictBlocked = preference.kind === "blocked" && isPreferenceConflictReason(preference.reason);
  if (preference.kind === "blocked" && !(userContinue && preferenceConflictBlocked)) {
    return { ...base, status: "blocked", reason: preference.reason, block: preferenceRecoveryBlock(preference.reason) };
  }
  const preferenceRecord = preference.kind === "ok" ? preference.record : undefined;
  let inspected = await inspectSupportedProductionState(cwd, sessionFile);
  if (inspected.kind === "missing") return { ...base, status: "noProduction" };
  if (inspected.kind === "corrupt") {
    // ACT: inspectSupportedProductionState 已带“制作记录损坏（路径）”前缀，避免重复。
    return { ...base, status: "blocked", reason: inspected.reason, block: inspectionRecoveryBlock(inspected) };
  }
  if (inspected.kind === "unreadable") return { ...base, status: "blocked", reason: inspected.reason, block: inspectionRecoveryBlock(inspected) };

  // 旧版只有在原始字节通过严格预检后才迁移；迁移写成功前不继续。
  if (inspected.legacy) {
    await migrateProductionStateIfNeeded(cwd, sessionFile);
    inspected = await inspectSupportedProductionState(cwd, sessionFile);
    if (inspected.kind !== "ok") {
      return {
        ...base, status: "blocked" as const,
        reason: inspected.kind === "missing" ? "制作迁移后记录不存在" : inspected.reason,
        ...(inspectionRecoveryBlock(inspected) ? { block: inspectionRecoveryBlock(inspected)! } : {}),
      };
    }
  }
  if (!inspected.state) return { ...base, status: "noProduction" };
  let record = selectRecoveryRecord(inspected.state, input);
  if (!record) return { ...base, status: "noProduction" };

  const gate = (current: ProductionRecord): ProductionRecoveryOutcome | undefined => {
    const steps = projectProductionRecoverySteps(current);
    if (isRecordDelivered(current)) return { ...base, status: "delivered", productionId: current.productionId };
    // ACT: recoveryOnly/attach 永不解除停止；只有非恢复的新用户继续意图可进入后续 claim 解除。
    if (current.checkpoint?.stop?.autoresume === false && !userContinue) {
      return { ...base, status: "stopped", productionId: current.productionId, rootState: current.checkpoint.rootState, steps, stop: { ...current.checkpoint.stop } };
    }
    // ACT: 自动模式偏好只约束“自动恢复”；用户点击“继续制作”构成新的人工授权，不再被旧偏好关闭挡住。
    if (!userContinue && preference.kind === "ok" && (!preferenceRecord || preferenceRecord.unattended !== true)) {
      return { ...base, status: "preferenceOff", productionId: current.productionId, rootState: current.checkpoint?.rootState, steps };
    }
    if (!userContinue && preference.kind === "ok" && preferenceRecord) {
      // ACT: 检查点缺偏好版本时明确按“无法证明一致”阻断，不做版本补写恢复。
      if (current.checkpoint?.preferenceVersion === undefined) {
        const detail = `检查点未记录偏好版本，无法证明与当前偏好版本 ${preferenceRecord.revision} 一致；不补写版本，不自动恢复`;
        return {
          ...base, status: "preferenceMismatch", productionId: current.productionId, rootState: current.checkpoint?.rootState, steps,
          reason: detail, block: preferenceMismatchBlock(detail),
        };
      }
      if (preferenceRevisionMismatch(current, preferenceRecord.revision)) {
        const detail = `检查点偏好版本 ${current.checkpoint?.preferenceVersion ?? "缺失"} 与当前偏好版本 ${preferenceRecord.revision} 不一致，不自动恢复`;
        return {
          ...base, status: "preferenceMismatch", productionId: current.productionId, rootState: current.checkpoint?.rootState, steps,
          reason: detail, block: preferenceMismatchBlock(detail),
        };
      }
    }
    return undefined;
  };
  const initialGate = gate(record);
  if (initialGate) return initialGate;

  // ACT: 重启后先复核“声称完成”和“可运行”的步骤证据（桥账本/导出文件/成片验收），
  // 复核失败改待核对并写 gap；否则 pending 的浏览器桥步骤会被 ensure 当成可运行步骤反复创建 run。
  // 只写步骤证据与 gap，不是重放/不发新订单；预检分支也走同一复核，保证首窗扫描看到的状态一致。
  if (await reconcileProductionStepEvidence(cwd, sessionFile, record)) {
    inspected = await inspectSupportedProductionState(cwd, sessionFile);
    if (inspected.kind !== "ok" || !inspected.state) {
      return {
        ...base, status: "blocked" as const,
        reason: inspected.kind === "corrupt" || inspected.kind === "unreadable" ? inspected.reason : "步骤证据复核后记录丢失",
        ...(inspected.kind !== "missing" && inspectionRecoveryBlock(inspected) ? { block: inspectionRecoveryBlock(inspected)! } : {}),
      };
    }
    const refreshed = selectRecoveryRecord(inspected.state, { ...input, productionId: record.productionId });
    if (!refreshed) return { ...base, status: "blocked", reason: "步骤证据复核后找不到原制作，已阻断继续执行" };
    record = refreshed;
    const refreshedGate = gate(record);
    if (refreshedGate) return refreshedGate;
  }

  // ACT: 启动预检除上面的证据复核外保持只读：不跑 restore/对账、不 claim 执行权，只按已落盘检查点判断能否续跑。
  // attach 仍需接回执行端步骤，走下面的 attach 分支；正式 run 用自己的 productionId 竞争一次执行权。
  if (recoveryOnly && trigger !== "attach") {
    const precheckSteps = projectProductionRecoverySteps(record);
    const nonRunnable = projectNonRunnableProductionStatus(record, precheckSteps);
    if (nonRunnable) {
      return {
        ...base, autoContinue: false, productionId: record.productionId, steps: precheckSteps,
        ...nonRunnable,
      };
    }
    return {
      ...base, status: "resumable" as const, autoContinue: false,
      productionId: record.productionId,
      rootState: record.checkpoint?.rootState ?? "running",
      steps: precheckSteps,
      reason: "recoveryOnly 预检只读，不构成自动执行授权；真正执行权由创建 run 的入口竞争",
    };
  }

  // 对账重放只接回已有证据，不发新订单；对账前快照用于防止投影覆盖步骤级挂起/等待状态。
  const beforeRestore = record;
  if (!input.restoreAlreadyDone) {
    // ACT: 显式指定制作时对账必须落在该制作记录上，不能改写到会话 active 制作。
    await restoreProductionState(cwd, sessionFile, createScratchControl(cwd, sessionFile, input, record), record.productionId);
    await preserveNonRunnableProductionSteps(cwd, sessionFile, beforeRestore);
  }
  inspected = await inspectSupportedProductionState(cwd, sessionFile);
  if (inspected.kind !== "ok" || !inspected.state) {
    return {
      ...base, status: "blocked" as const,
      reason: inspected.kind === "corrupt" || inspected.kind === "unreadable"
        ? inspected.reason
        : "制作恢复对账后记录丢失",
      ...(inspected.kind !== "missing" && inspectionRecoveryBlock(inspected) ? { block: inspectionRecoveryBlock(inspected)! } : {}),
    };
  }
  record = selectRecoveryRecord(inspected.state, { ...input, productionId: beforeRestore.productionId });
  if (!record) return { ...base, status: "blocked", reason: "制作恢复对账后找不到原制作，已阻断继续执行" };
  const restoredGate = gate(record);
  if (restoredGate) return restoredGate;
  const steps = projectProductionRecoverySteps(record);
  // ACT: 执行端可用性优先取调用方已知的真实浏览器在线状态；未传时以检查点持久标记为准
  // （all windows closed 时由运行时写 false），未标记不可用才视为窗口在线。
  const executorAvailable = input.executorAvailable ?? (record.checkpoint?.execution?.executorAvailable !== false);

  if (trigger === "attach") {
    const claim = record.checkpoint?.execution;
    // ACT: 只看 leaseExpiresAt 会把被 kill 的旧进程残留租约当成“有人在跑”，导致首窗 attach/resume
    // 卡在 heldByActiveRun 最长 15 分钟且不建 run。只有执行者真的活着（同进程实例或仍有活动 control）才算持有；
    // 跨进程残留租约按 resumable 处理，交给 enterProductionExecution→ensureProductionRun→claim 正常接管。
    const heldLive = isProductionExecutionHeldLive(sessionFile, claim);
    // ACT: attach 只接回执行端可用性，不创建根 run、不抢执行权，也绝不解除用户停止。
    const resumed = await resumeProductionExecutorSteps(cwd, sessionFile, { productionId: record.productionId });
    const afterAttach = await inspectSupportedProductionState(cwd, sessionFile);
    if (afterAttach.kind !== "ok" || !afterAttach.state) {
      return {
        ...base, status: "blocked", reason: "执行端接回后无法完整读取制作记录", steps,
        ...(afterAttach.kind !== "missing" && inspectionRecoveryBlock(afterAttach) ? { block: inspectionRecoveryBlock(afterAttach)! } : {}),
      };
    }
    const latestRecord = selectRecoveryRecord(afterAttach.state, { ...input, productionId: record.productionId });
    if (!latestRecord) return { ...base, status: "blocked", reason: "执行端接回后找不到原制作", steps };
    const latestSteps = projectProductionRecoverySteps(latestRecord);
    if (!heldLive) {
      // ACT: 接回执行端后若只剩待对账/等执行端的步骤，必须如实报 reconcileRequired（并持久化阻断），
      // 不能统一报 resumable 让调用方以为还能自动继续。
      const nonRunnable = projectNonRunnableProductionStatus(latestRecord, latestSteps);
      if (nonRunnable) {
        return {
          ...base, productionId: record.productionId, steps: latestSteps, resumedExecutorSteps: resumed.resumed,
          ...nonRunnable,
        };
      }
      return {
        ...base, status: "resumable", productionId: record.productionId, rootState: resumed.rootState,
        steps: latestSteps, resumedExecutorSteps: resumed.resumed,
        reason: "attach 仅完成 recoveryOnly 接回；后续 start 必须重新竞争执行权，且不构成用户继续",
      };
    }
    return {
      ...base, status: "heldByActiveRun", productionId: record.productionId, runId: claim?.runId,
      rootState: resumed.rootState, steps: latestSteps, resumedExecutorSteps: resumed.resumed,
      reason: "另一个根 run 持有本制作执行权：通过事件流跟随，不并发恢复",
    };
  }

  const runId = input.runId ?? crypto.randomUUID();
  // ACT: 调用方可在真正执行前补交用户继续意图，并携带它最初读到的停止快照；
  // 必须按该快照原子比较，不能拿此刻的记录反推授权，否则刚开始只读的新消息也会提前解除停止。
  const continuationStop = userContinue
    ? (input.continuation !== undefined ? input.continuation.stop : record.checkpoint?.stop)
    : undefined;
  const continuationToken = userContinue
    ? { productionId: record.productionId, ...(continuationStop ? { stop: { ...continuationStop } } : {}) }
    : undefined;
  // ACT: 自动恢复要求偏好记录可用；用户显式继续可越过偏好冲突，但不能把偏好读取失败当成正常偏好。
  if (!userContinue && (preference.kind !== "ok" || !preferenceRecord)) {
    return { ...base, status: "preferenceOff", productionId: record.productionId, steps, reason: "偏好记录在恢复期间变得不可用，已阻断继续执行" };
  }
  const preferenceVersion = preference.kind === "ok" ? preferenceRecord?.revision : undefined;
  const claim = await claimProductionExecution(cwd, sessionFile, {
    runId,
    productionId: record.productionId,
    // ACT: 显式继续制作的授权来自用户本次点击，不拿旧检查点偏好版本做自动恢复式一致性校验；
    // 自动恢复（userContinue=false）仍必须版本一致。
    // ACT: 版本始终随 claim 传入；自动恢复必须匹配，用户显式继续可越过并在取得执行权后推进版本。
    ...(preferenceVersion !== undefined ? { preferenceVersion } : {}),
    ...(input.rootSessionId ? { rootSessionId: input.rootSessionId } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.leaseMs !== undefined ? { leaseMs: input.leaseMs } : {}),
    ...(userContinue ? { userContinue: true } : {}),
    ...(continuationToken ? { continuation: continuationToken } : {}),
  });
  if (!claim.acquired) {
    const heldByOther = claim.reason === "heldByOtherRun";
    const preferenceConflict = claim.reason === "preferenceMismatch";
    const stopChanged = claim.reason === "stopChanged";
    const keptStop = claim.record?.checkpoint?.stop ?? record.checkpoint?.stop;
    return {
      ...base, productionId: record.productionId, steps,
      runId: claim.holder?.runId ?? claim.holderRunId,
      status: heldByOther ? "heldByActiveRun"
        : claim.reason === "stopped" || stopChanged ? "stopped"
          : claim.reason === "delivered" ? "delivered"
            : preferenceConflict ? "preferenceMismatch"
              : "noProduction",
      ...(heldByOther ? { reason: "同一制作已有根 run 持有执行权，不并发恢复" } : {}),
      ...(preferenceConflict ? { block: preferenceMismatchBlock("取得执行权时检查点偏好版本与当前偏好不一致，不自动恢复") } : {}),
      ...(stopChanged ? { reason: "校验后写入了新的停止或关闭自动模式，旧继续请求未生效；当前停止标记保持不变，请重新确认后再继续" } : {}),
      ...(keptStop ? { stop: { ...keptStop } } : {}),
    };
  }

  const claimed = claim.record;
  if (!claimed) {
    return { ...base, status: "blocked", productionId: record.productionId, steps, runId, reason: "取得制作执行权后找不到制作记录，已阻断继续执行" };
  }
  let holdExecution = false;
  try {
    const suspended: string[] = [];
    for (const step of Object.values(claimed.checkpoint?.steps ?? {})) {
      if (step.status !== "pending" && step.status !== "running") continue;
      // ACT: 步骤处置统一由 classifyProductionFailure 决定，不在这里另写内联判断：
      // 执行端断开转 waitingExecutor、连续无进展/截断挂起、订单状态不明转 reconcileRequired、其余有界重试。
      const disposition = classifyProductionFailure({
        ...(step.browserBound === true && !executorAvailable ? { executorDisconnected: true } : {}),
        consecutiveNoProgress: step.staleCount,
      });
      const mark = disposition.kind === "retryable" || disposition.kind === "suspended"
        ? productionStepProgressMark(claimed, step.stepId)
        : undefined;
      // ACT: 只有“等执行端/待对账”需要落 reason 供窗口与主 Agent 核对；可重试错误不写步骤原因，避免噪声。
      const statusReason = disposition.kind === "waitingExecutor" || disposition.kind === "reconcileRequired"
        ? disposition.reason : undefined;
      const recovery = await beginProductionStepRecovery(cwd, sessionFile, {
        productionId: claimed.productionId,
        stepId: step.stepId,
        kind: step.kind,
        ...(disposition.kind === "waitingExecutor" ? { status: "waitingExecutor" as const }
          : disposition.kind === "reconcileRequired" ? { status: "reconcileRequired" as const } : {}),
        ...(statusReason ? { reason: statusReason } : {}),
        ...(step.taskId ? { taskId: step.taskId } : {}),
        ...(step.opId ? { opId: step.opId } : {}),
        ...(step.slot ? { slot: step.slot } : {}),
        ...(step.browserBound !== undefined ? { browserBound: step.browserBound } : {}),
        ...(mark ? { mark } : {}),
      });
      if (recovery.suspended) suspended.push(step.stepId);
    }
    // ACT: start 分支在返回 resumable 前接回等待浏览器执行端的步骤；只有明确记录执行端不可用时不接回。
    if (executorAvailable) await resumeProductionExecutorSteps(cwd, sessionFile, { productionId: claimed.productionId });
    const latestState = await inspectSupportedProductionState(cwd, sessionFile);
    if (latestState.kind !== "ok" || !latestState.state) throw new Error("取得执行权后无法完整读取制作记录");
    const latest = selectRecoveryRecord(latestState.state, { ...input, productionId: claimed.productionId });
    if (!latest) throw new Error("取得执行权后找不到原制作");
    const latestSteps = projectProductionRecoverySteps(latest);
    const rootState = latest.checkpoint?.rootState;
    // ACT: 与只读预检/attach 共用同一“无可执行步骤”投影（waitingExecutor/reconcileRequired/blocked）。
    const nonRunnable = projectNonRunnableProductionStatus(latest, latestSteps);
    // ACT: 用户本轮已明确给出继续意图时，不能用“没有可自动执行的步骤”再挡住它；
    // 等执行端/待对账仍按原判定保留，其余由主 Agent 按真实状态决定。
    if (nonRunnable && !(userContinue && nonRunnable.status === "blocked")) {
      return {
        ...base, productionId: latest.productionId, runId, steps: latestSteps,
        ...(suspended.length ? { suspendedSteps: suspended } : {}),
        ...nonRunnable,
      };
    }
    // ACT: 每个可执行步骤必须有退出条件；没有 staleLimit 的步骤会无界重试，恢复前直接阻断并写明步骤。
    const lackingExitCondition = productionStepsLackingExitCondition(Object.values(latest.checkpoint?.steps ?? {}));
    if (lackingExitCondition.length) {
      return {
        ...base, status: "blocked", productionId: latest.productionId, runId, rootState, steps: latestSteps,
        ...(suspended.length ? { suspendedSteps: suspended } : {}),
        reason: `可执行步骤缺少退出条件（staleLimit<=0）：${lackingExitCondition.join("、")}；修复检查点前不自动恢复，避免无界重试`,
      };
    }
    holdExecution = true;
    return {
      ...base, status: "resumable", autoContinue: true, executionHeld: true,
      productionId: latest.productionId, runId, rootState: "running", steps: latestSteps,
      ...(suspended.length ? { suspendedSteps: suspended } : {}),
    };
  } finally {
    // ACT: waiting/reconcile/blocked/异常都不是驻留根；返回前释放执行权，失败则由外层转 blocked。
    if (!holdExecution) {
      await releaseProductionExecution(cwd, sessionFile, {
        runId, productionId: claimed.productionId, reason: "本次恢复不驻留根 run，释放制作执行权",
      }).catch((error: unknown) => {
        throw new Error(`释放非驻留制作执行权失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
}

/** 恢复结果统一 fail-closed：任何未预期异常都返回 blocked，调用方不得把异常当成可继续。 */
export async function recoverProductionExecution(cwd: string, sessionFile: string, input: ProductionRecoveryInput): Promise<ProductionRecoveryOutcome> {
  const recoveryOnly = input.trigger === "attach" || input.recoveryOnly === true;
  let outcome: ProductionRecoveryOutcome;
  try {
    outcome = await recoverProductionExecutionUnsafe(cwd, sessionFile, input);
  } catch (error) {
    outcome = {
      trigger: input.trigger,
      recoveryOnly,
      executionHeld: false,
      autoContinue: false,
      status: "blocked",
      ...(input.productionId ? { productionId: input.productionId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      steps: [],
      reason: `制作恢复失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  // ACT: 阻断原因跨重启持久化；恢复成功/条件消失后清除。
  // ACT: 缺插件无法由恢复入口自行复核，保留到创建 run 前的能力预检成功后清除，避免“插件仍缺失却清掉阻断”。
  await syncProductionRecoveryBlock(cwd, sessionFile, outcome).catch(error => {
    console.warn("[制作恢复] 持久化恢复阻断状态失败：", error instanceof Error ? error.message : error);
  });
  return outcome;
}

/** ACT: 恢复结果 → 持久阻断（有阻断写入，无阻断清除；缺插件保留给能力预检处理）。 */
async function syncProductionRecoveryBlock(cwd: string, sessionFile: string, outcome: ProductionRecoveryOutcome) {
  const productionId = outcome.productionId;
  if (outcome.block) {
    await recordProductionRecoveryBlock(cwd, sessionFile, outcome.block, productionId ? { productionId } : {});
    return;
  }
  if (outcome.status === "resumable" || outcome.status === "heldByActiveRun") {
    const existing = await readProductionRecoveryBlock(cwd, sessionFile, productionId ? { productionId } : {});
    // 缺插件只有在能力预检通过后才清除；其他可继续状态视为阻断条件已消失。
    if (existing?.kind === "missingPlugin") return;
    await clearProductionRecoveryBlock(cwd, sessionFile, productionId ? { productionId } : {});
    return;
  }
  if (outcome.status === "noProduction" || outcome.status === "stopped" || outcome.status === "preferenceOff"
    || outcome.status === "delivered" || outcome.status === "waitingExecutor") {
    const existing = await readProductionRecoveryBlock(cwd, sessionFile, productionId ? { productionId } : {});
    if (existing?.kind === "missingPlugin") return;
    await clearProductionRecoveryBlock(cwd, sessionFile, productionId ? { productionId } : {});
  }
}

function preferenceRevisionMismatch(record: ProductionRecord, preferenceRevision: number) {
  return record.checkpoint?.preferenceVersion !== preferenceRevision;
}

/** 恢复提示：只包含服务端事实与“旧授权不恢复/核对不重投”约束；不是用户新授权。 */
export function buildProductionRecoveryDirective(outcome: ProductionRecoveryOutcome): string {
  if (!outcome.autoContinue) return "";
  const lines = [
    "## 服务端制作恢复（检查点）",
    `制作 ${outcome.productionId ?? "未标记"}；根状态 ${outcome.rootState ?? "unknown"}；可恢复步骤 ${outcome.steps.filter(step => step.status === "pending" || step.status === "running").length} 个。`,
    "恢复约束：上一次 run 的授权与自动授权已失效，本次按新 run 重新准入；已有订单只按原 taskId/句柄核对，不重复下单；已交付/已完成的制作不恢复。",
  ];
  for (const step of outcome.steps) {
    lines.push(`- ${step.stepId}（${step.kind}）：${step.status}${step.reason ? `；${step.reason}` : ""}${step.taskId ? `；taskId ${step.taskId}` : ""}`);
  }
  if (outcome.suspendedSteps?.length) lines.push(`已挂起步骤（不自动重试）：${outcome.suspendedSteps.join("、")}`);
  return lines.slice(0, 20).join("\n");
}

/** SDK 重试耗尽 / length / 执行端断开 / 订单状态不明统一分流到步骤级处置。 */
export type ProductionFailureDisposition = {
  kind: "retryable" | "waitingExecutor" | "reconcileRequired" | "suspended";
  retryable: boolean;
  suspendStep: boolean;
  reason: string;
};

export function classifyProductionFailure(input: {
  stopReason?: string;
  error?: unknown;
  executorDisconnected?: boolean;
  sdkRetriesExhausted?: boolean;
  consecutiveNoProgress?: number;
}): ProductionFailureDisposition {
  const message = input.error === undefined ? "" : input.error instanceof Error ? input.error.message : String(input.error);
  if (input.executorDisconnected) {
    return { kind: "waitingExecutor", retryable: false, suspendStep: false, reason: "浏览器执行端断开：步骤进入等待接回，接回后再调度" };
  }
  if (input.consecutiveNoProgress !== undefined && input.consecutiveNoProgress >= productionStepStaleLimit) {
    return { kind: "suspended", retryable: false, suspendStep: true, reason: `同一可执行步骤连续 ${productionStepStaleLimit} 次恢复无进展` };
  }
  if (input.stopReason === "length") {
    return { kind: "suspended", retryable: true, suspendStep: true, reason: "输出长度达到上限被截断：本次不算真实前进，步骤挂起后由宿主缩小范围重试" };
  }
  // ACT: 与媒体硬停共用确定性失败口径：订单/提交状态不明进入待对账；参考图身份冲突与素材版本名额
  // 直接阻断自动续轮。只有真正的订单状态未知才进入待对账，`Unknown model/field` 继续走契约分类。
  const deterministic = message ? deterministicMediaFailureKind(message) : undefined;
  if (deterministic === "orderStatusUnknown") {
    return { kind: "reconcileRequired", retryable: false, suspendStep: false, reason: "订单状态不明：保留原身份对账，禁止自动重投" };
  }
  if (deterministic) {
    return { kind: "suspended", retryable: false, suspendStep: false, reason: `确定性错误，不再自动重试：${mediaDeterministicFailureAdvice[deterministic]}` };
  }
  // ACT: 与节点/界面共用同一错误分类：402/401/403、内容安全、额度与契约等确定性错误不自动重试；429 按退避可重试；
  // 先于 sdkRetriesExhausted 判断，避免 SDK 重试耗尽后把确定性错误重新归为可重试。
  // 不挂起步骤：失败已结束本轮，用户修正配置/额度后可直接发送新消息继续，避免步骤永久挂起阻塞同槽。
  const advice = message ? describeNodeError(message) : undefined;
  if (advice && !advice.retryable) {
    return { kind: "suspended", retryable: false, suspendStep: false, reason: `确定性错误，不再自动重试：${advice.hint}` };
  }
  if (input.sdkRetriesExhausted) {
    return { kind: "retryable", retryable: true, suspendStep: false, reason: "模型服务重试次数已用尽：按有界退避重试，不累计无进展次数" };
  }
  // ACT: 可重试原因也只投影可执行建议；原始错误留在技术详情/日志，不把内部 ID 或堆栈当作用户提示。
  return { kind: "retryable", retryable: true, suspendStep: false, reason: advice ? `可重试错误：${advice.hint}` : "可重试错误：按服务端退避策略处理，不要原样重复提交" };
}

/** 每个可执行步骤必须有退出条件（完成/挂起/等执行端/待对账/无进展上限）；替换全局 8/20 续轮前逐项校验。 */
export function productionStepsLackingExitCondition(steps: ProductionStep[]): string[] {
  return steps
    .filter(step => step.status === "pending" || step.status === "running")
    .filter(step => (step.staleLimit ?? productionStepStaleLimit) <= 0)
    .map(step => step.stepId);
}
