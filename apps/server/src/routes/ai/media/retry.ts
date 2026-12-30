import { Router } from "express";
import { z } from "zod";
import { createHash } from "node:crypto";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { stableStringify } from "@/utils/media/modelOverrides";
import { locateProductionRecord, mediaAssetSlot, mediaRequestContentVersion, mediaRequestFrameRole, mediaRequestReferences, mediaRequestSubjectIds, readProductionState, reserveProductionCapacity, resolveProductionCapacity } from "@/agent/runtime/productionState";
import u from "@/utils";
import { productionReconcileBlockedError } from "@/agent/runtime/control";
import { findMediaTaskIdByOpId } from "@/utils/media/tasks";
import { resolveWorkspaceTargetGenerationNode } from "@/agent/tools/generationTarget";

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  id: z.uuid(),
  /** ACT: 一次明确人工点击的稳定请求键；前端随网络重试复用同一值，后端缺省时每次请求生成新的。 */
  requestKey: z.string().trim().min(1).max(128).optional(),
  /** ACT: 确认重试条数后回传的估算标识；与 /decide 同一确认语义，缺省时仍要求先确认。 */
  estimateId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}), async (req, res) => {
  const cwd = await u.workspace.resolveWorkspace(req, String(req.body.directory));
  const record = u.mediaTasks.getMediaTaskRecord(String(req.body.id), cwd);
  if (!record) throw Object.assign(new Error("任务不存在或不属于当前工作区"), { status: 404 });
  // ACT: 已发出但未对账的任务（unknown / 已提交供应商后被取消）供应商可能仍在执行并计费；
  // 重试不能直接再提交，必须走任务中心核对与认领，并给出明确 code 供客户端定位。
  if (record.unreconciled) {
    const code = record.status === "unknown" ? "MEDIA_TASK_UNKNOWN" : "MEDIA_TASK_UNRECONCILED";
    throw Object.assign(new Error(record.status === "unknown"
      ? "该任务状态不明，供应商侧可能已受理；请到任务中心「状态不明」核对供应商记录并认领产物，不要直接重试"
      : "该任务已提交给供应商后被取消，供应商可能仍在执行并计费；请先核对并认领产物，不能直接重试"), {
      status: 409,
      code,
      data: {
        code, taskId: String(req.body.id), ...(record.providerJobId ? { providerJobId: record.providerJobId } : {}),
        ...(record.submittedAt ? { submittedAt: record.submittedAt } : {}),
      },
    });
  }
  if (record.status !== "failed" && record.status !== "canceled") {
    throw Object.assign(new Error("只有失败或未提交即取消的任务可以重试"), { status: 409 });
  }
  if (!record.request) throw Object.assign(new Error("任务请求快照缺失，无法重试"), { status: 409 });
  const request = record.request;
  // ACT: 重试产出的任务也落服务端内容版本，供后续同内容请求按同一键复用缓存；
  // 但预留不传它（明确人工重试按新尝试计额，不享受同内容免额）。
  const retryContentVersion = await mediaRequestContentVersion(cwd, record.mediaType, request);
  // ACT: 显式 retry 同样是付费提交：原任务若绑定 auto 授权（无人值守或产品外观自动选择），
  // 出队与重投前必须按当前根控制统一复核开关、根身份、代次与未评估新输入；根注销/关闭后不得重投供应商。
  const control = u.mediaBudget.resolveMediaEntryControl(cwd, record.sessionFile);
  // ACT: 节点批次/工具路径的无人值守授权快照持久在任务身份的 authorization 列（请求快照里未必有）；
  // 重试是新的付费提交，必须按同一 runId/控制代次复核，否则关闭无人值守后仍可通过重试重投。
  const persistedAuthorization = record.authorization;
  const persistedRunId = typeof persistedAuthorization?.runId === "string" && persistedAuthorization.runId.trim()
    ? persistedAuthorization.runId
    : undefined;
  const persistedControlRevision = typeof persistedAuthorization?.controlRevision === "number" ? persistedAuthorization.controlRevision : undefined;
  const autoBinding = request.unattendedRunId !== undefined
    ? { unattendedRunId: request.unattendedRunId, unattendedControlRevision: request.unattendedControlRevision }
    : request.productAuthorizationRunId !== undefined
      ? { unattendedRunId: request.productAuthorizationRunId, unattendedControlRevision: request.productAuthorizationControlRevision }
      : persistedAuthorization?.unattended === true && persistedRunId
        ? { unattendedRunId: persistedRunId, unattendedControlRevision: persistedControlRevision }
        : undefined;
  const assertAutoSubmissionCurrent = (stage?: "beforeSupplier") => {
    if (!autoBinding) return;
    const current = u.mediaBudget.resolveMediaEntryControl(cwd, record.sessionFile);
    const violation = u.mediaBudget.checkMediaSubmissionEligibility({ control: current, automatic: true, authorization: autoBinding });
    if (!violation) return;
    throw Object.assign(new Error(violation.message), {
      status: violation.status,
      code: violation.code,
      data: { code: violation.code, taskId: String(req.body.id), blocked: true, ...(stage ? { stage } : {}) },
    });
  };
  // ACT: 入口先校验一次；排队/429 退避后真正发供应商前还要用同一判定再复核，关闭无人值守/根注销后不得重投。
  assertAutoSubmissionCurrent();
  const line = {
    shotId: typeof request.shotId === "string" && request.shotId.trim() ? request.shotId.trim() : null,
    providerId: request.providerId ?? "",
    modelId: request.modelId ?? "",
    mediaType: record.mediaType,
    quantity: 1,
    parameterHash: createHash("sha256").update(stableStringify(request)).digest("hex"),
  };
  // ACT: 每次明确人工重试生成新的业务 opId（taskId + humanRetryId）；同一网络重放按 requestKey 稳定映射回同一订单。
  // 原 taskId 只作 retryOfTaskId lineage 写入新任务行，不再参与 opId（原实现第二次点击会回放第一次订单）。
  const humanRetryId = typeof req.body.requestKey === "string" && req.body.requestKey.trim() ? req.body.requestKey.trim() : crypto.randomUUID();
  // ACT: 重试归属分三类：
  // - 有 productionId 且能跨文件定位根记录 → 精确沿用（含 canvasId，保证 unknown 归属闸门键与登记键同源）；
  // - 属于制作上下文（有 productionId/branchId/opId/runId，或原制作记录里有本 taskId 投影）但定位不到 → 409 待核对；
  // - 本就不属于任何制作（手动画布节点/无会话归属旧任务）→ 按 legacyUnattributed 允许重试：不投 activeProductionId、
  //   不占任何制作额度（不做 reserveProductionCapacity），只保留稳定 opId 用于同 requestKey 网络重放复用。
  const retryOpId = createHash("sha256").update(`retry\u0000${String(req.body.id)}\u0000${humanRetryId}`).digest("hex").slice(0, 24);
  // ACT: 同一 requestKey 的网络重放按稳定 opId 短路返回原订单；
  // 这是零新付费路径，不能被生产上下文/待核对闸门提前拦掉。
  const replayedTaskId = findMediaTaskIdByOpId(cwd, retryOpId);
  if (replayedTaskId) { res.json(success({ id: replayedTaskId })); return; }
  if (request.targetNodeId) {
    try {
      await resolveWorkspaceTargetGenerationNode(cwd, record.mediaType, request);
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 400, code: "GENERATION_TARGET_INVALID" });
    }
  }
  const located = record.productionId ? await locateProductionRecord(cwd, record.productionId, record.sessionFile) : undefined;
  const productionRecord = located?.record;
  if (record.productionId && !productionRecord) {
    throw Object.assign(new Error("原任务记录的制作归属已找不到（productionId 对应记录缺失），无法安全重试；订单保留待核对，请按原制作记录核对后再试"), {
      status: 409,
      code: "AGENT_PRODUCTION_IDENTITY_MISSING",
      data: { taskId: String(req.body.id), productionId: record.productionId },
    });
  }
  // 制作上下文线索：原任务行字段或原会话制作记录里对该 taskId 的 pending/operation 投影。
  let ownedElsewhere = false;
  if (!record.productionId && record.sessionFile) {
    const state = await readProductionState(cwd, record.sessionFile).catch(() => undefined);
    ownedElsewhere = Boolean(state?.productions.some(item =>
      item.pendingTasks[String(req.body.id)] || Object.values(item.operations).some(op => op.taskId === String(req.body.id))));
  }
  // 判定依据：只有 productionId/branchId/runId，或原制作记录里对本 taskId 的 pending/operation 投影（ownedElsewhere），
  // 才说明它“属于制作上下文但归属缺失”，必须待核对。
  // ACT: sessionFile 单独存在不算制作上下文——/api/ai/media/owner 会给手动画布任务补 sessionFile 归属绑定，
  // 但它没有任何制作记录/制作投影；这类任务必须走 legacy 重试（不 reserve、不投 activeProductionId）。
  // ACT: legacy 重试行会带 opId + retryOfTaskId，但没有任何制作投影；opId 不能单独构成制作上下文，
  // 否则手动画布任务第一次 legacy 重试成功建单后，该单再失败时第二次重试会被 409 卡死（只能重试一次）。
  // 断言/说明：手动画布任务连续两次重试 → 第一笔 retryOfTaskId=原id、无 productionId/branchId/runId/投影；
  // 第二笔 retryOfTaskId=第一笔id，仍无制作投影 → 继续按 legacy 处理（不 reserve、不占额度）。
  const chainedLegacyRetry = Boolean(record.retryOfTaskId) && !record.productionId && !record.branchId && !record.runId && !ownedElsewhere;
  const productionContext = Boolean(record.productionId || record.branchId || record.runId || ownedElsewhere || (record.opId && !chainedLegacyRetry));
  if (!record.productionId && productionContext) {
    throw Object.assign(new Error("原任务属于制作上下文但缺少精确 productionId，无法安全重试；订单保留待核对，请到任务中心补归属后再试"), {
      status: 409,
      code: "AGENT_PRODUCTION_IDENTITY_MISSING",
      data: { taskId: String(req.body.id), hints: { branchId: record.branchId ?? null, opId: record.opId ?? null, runId: record.runId ?? null, retryOfTaskId: record.retryOfTaskId ?? null, ownedByProduction: ownedElsewhere } },
    });
  }
  const retryProductionId = productionRecord?.productionId;
  const retryBranchId = productionRecord?.branchId ?? record.branchId;
  const retryRootProductionId = productionRecord?.rootProductionId ?? record.rootProductionId;
  // ACT: canvasId 从原制作记录恢复（必要时回退会话绑定主画布），使 unknownBranchOwnership 键与登记键同源。
  const retryCanvasId = productionRecord?.canvasId ?? control?.canvasId;
  const retryScope = retryProductionId ? {
    productionId: retryProductionId,
    ...(retryRootProductionId ? { rootProductionId: retryRootProductionId } : {}),
    ...(retryBranchId ? { branchId: retryBranchId } : {}),
    ...(retryCanvasId ? { canvasId: retryCanvasId } : {}),
  } : undefined;
  // ACT: 任务重试同样是受限付费入口：提交前按新 opId 原子预留内容/尝试名额；
  // 名额不足 409 且零提交，任务终态回执按同一 opId 结算预留。明确人工重试按新尝试计额，不享受同内容版本免额。
  const capacity: { opId: string; sessionFile?: string; slot?: string; productionId?: string; rootProductionId?: string; branchId?: string; canvasId?: string } = {
    opId: retryOpId,
    ...(located?.sessionFile ?? record.sessionFile ? { sessionFile: located?.sessionFile ?? record.sessionFile } : {}),
    ...(retryProductionId ? { productionId: retryProductionId } : {}),
    ...(retryRootProductionId ? { rootProductionId: retryRootProductionId } : {}),
    ...(retryBranchId ? { branchId: retryBranchId } : {}),
    ...(retryCanvasId ? { canvasId: retryCanvasId } : {}),
  };
  const shouldReserveProduction = Boolean(retryProductionId && retryScope && capacity.sessionFile);
  // ACT: 待核对闸门只在“确定要新建付费订单”前生效；重放/缓存路径已在上方先行返回。
  {
    const reconcileBlocked = productionReconcileBlockedError(control);
    if (reconcileBlocked) throw reconcileBlocked;
  }
  if (shouldReserveProduction) {
    const slot = mediaAssetSlot({
      // ACT: 槽归属用原制作记录的分支，不用当前 control 的当前分支。
      ...(retryBranchId ? { branchId: retryBranchId } : {}),
      shotId: typeof request.shotId === "string" ? request.shotId : undefined,
      targetNodeId: typeof (request as unknown as { targetNodeId?: unknown }).targetNodeId === "string" ? (request as unknown as { targetNodeId: string }).targetNodeId : undefined,
      purpose: typeof request.purpose === "string" ? request.purpose : undefined,
      mediaType: record.mediaType,
      providerId: request.providerId,
      modelId: request.modelId,
      references: mediaRequestReferences(request),
      subjectIds: mediaRequestSubjectIds(request),
      frameRole: mediaRequestFrameRole(request),
      ...(typeof request.qualitySlotKey === "string" && request.qualitySlotKey.trim() ? { assetKey: request.qualitySlotKey.trim() } : {}),
    });
    const reserved = await reserveProductionCapacity(cwd, capacity.sessionFile!, {
      opId: capacity.opId, kind: "media", candidates: 1, slot,
      ...(retryBranchId ? { branchId: retryBranchId } : {}),
      scope: retryScope,
    });
    capacity.slot = slot;
    // ACT: 使用预留返回的精确身份，不沿用可能不完整的任务行字段。
    capacity.productionId = reserved.productionId;
    capacity.rootProductionId = reserved.rootProductionId;
    if (reserved.branchId) capacity.branchId = reserved.branchId;
  }
  let submitted = false;
  try {
    // ACT: 重试同样过条数门；估算与建行同锁，避免任务中心与其他入口并发放行同一份余量。
    const gate = await u.mediaBudget.withMediaBudgetLock(cwd, async () => {
      // ACT: 真正建单前再复核同一待核对闸门，防止等待预算期间状态变化。
      const stillBlocked = productionReconcileBlockedError(control);
      if (stillBlocked) throw stillBlocked;
      const estimate = await u.mediaBudget.estimateMediaBudget(cwd, [line]);
      if (u.mediaBudget.isMediaBudgetOverLimit(estimate)) {
        if (!req.body.estimateId) return { estimate };
        // ACT: 与 decide 同一确认语义：估算未过期且这一行已被用户批准才放行，预算门本身不放宽。
        const current = estimate.estimateId === req.body.estimateId
          || await u.mediaBudget.isMediaBudgetEstimateCurrent(cwd, req.body.estimateId, [line]);
        if (!current) {
          throw Object.assign(new Error("预算策略或本次重试参数已变化，请重新确认"), {
            status: 409, code: "MEDIA_BUDGET_ESTIMATE_STALE",
            data: { code: "MEDIA_BUDGET_ESTIMATE_STALE", blocked: true, estimateId: req.body.estimateId, reason: "estimateStale", totalQuantity: 1, estimate },
          });
        }
        if (!u.mediaBudget.isMediaBudgetApproved(cwd, req.body.estimateId, line, estimate.policy)) return { estimate };
      }
      return {
        estimate,
        submission: u.mediaTasks.submitMediaTask(cwd, record.mediaType, request, {
          origin: record.origin,
          ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
          ...(autoBinding ? { beforeSubmit: () => assertAutoSubmissionCurrent("beforeSupplier") } : {}),
          ...(capacity ? {
            // ACT: 明确人工重试是新订单（force 跳过缓存），并落 retryOfTaskId lineage；
            // 归属沿用原任务 productionId/rootProductionId/branchId，不按当前 control 重派生。
            force: true,
            // ACT: 明确人工意图：同内容已在途也另建一单；同 requestKey 网络重放先按 opId 命中原单。
            explicitNewOrder: true,
            retryOfTaskId: String(req.body.id),
            ...(retryContentVersion ? { contentVersion: retryContentVersion } : {}),
            identity: {
              opId: capacity.opId,
              ...(capacity.slot ? { slot: capacity.slot } : {}),
              ...(capacity.productionId ? { productionId: capacity.productionId } : {}),
              ...(capacity.rootProductionId ? { rootProductionId: capacity.rootProductionId } : {}),
              ...(capacity.branchId ? { branchId: capacity.branchId } : {}),
              // ACT: 网络重放（同一 requestKey）必须稳定复用原订单；idempotencyKey 只绑定
              // “同一 taskId + 同一请求键”，不把当前 runId/控制代次放进身份比较（否则重启/换 run 后同键重放会 409）。
              // 执行者审计仍由持久授权快照（authorization）携带。
              // ACT: 把原任务的授权快照带到新任务身份，连续重试仍能按同一 runId/代次复核，不会在第二次重试丢失授权归属。
              ...(persistedAuthorization ? { authorization: persistedAuthorization } : {}),
            },
          } : {}),
        }),
      };
    });
    if (!gate.submission) {
      if (u.mediaBudget.isMediaBudgetPolicyBlocked(gate.estimate)) {
        throw Object.assign(new Error(gate.estimate.overProjectCount ? "项目生成条数超过上限，当前策略禁止放行" : "镜头生成条数超过上限，当前策略禁止放行"), {
          status: 403, code: "MEDIA_BUDGET_BLOCKED",
          data: { code: "MEDIA_BUDGET_BLOCKED", blocked: true, estimateId: gate.estimate.estimateId, reason: gate.estimate.overProjectCount ? "projectLimit" : "shotLimit", totalQuantity: 1, estimate: gate.estimate },
        });
      }
      throw Object.assign(new Error("重试需要确认本次生成条数"), {
        status: 409, code: "MEDIA_BUDGET_CONFIRM_REQUIRED",
        data: { code: "MEDIA_BUDGET_CONFIRM_REQUIRED", blocked: true, estimateId: gate.estimate.estimateId, reason: "confirmationRequired", totalQuantity: 1, estimate: gate.estimate },
      });
    }
    submitted = true;
    // ACT: 缓存命中复用已有内容：立即按零成本命中结算（不占尝试名额）。
    if (shouldReserveProduction && capacity.sessionFile && "cacheHit" in gate.submission && gate.submission.cacheHit) {
      await resolveProductionCapacity(cwd, capacity.sessionFile, { opId: capacity.opId, outcome: "cacheHit", reason: "retry:cacheHit" })
        .catch(error => console.warn("[agent] 结算重试缓存命中失败：", error));
    }
    res.json(success(gate.submission));
  } finally {
    // ACT: 未真正建单（预算拦截/提交异常）时按“明确未执行”释放两类占额；已建单交给终态回执结算。
    if (shouldReserveProduction && capacity.sessionFile && !submitted) {
      await resolveProductionCapacity(cwd, capacity.sessionFile, { opId: capacity.opId, outcome: "notExecuted", reason: "retry:notExecuted" }).catch(error => console.warn("[agent] 释放重试预留失败：", error));
    }
  }
});
