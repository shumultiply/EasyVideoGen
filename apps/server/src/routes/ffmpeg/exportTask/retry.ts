import { Router } from "express";
import { z } from "zod";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { validationOptions } from "@/lib/i18n";
import { preflightTimelineExport, startTimelineExportRun } from "@/routes/ffmpeg/execute";
import { readTimelineExportContract } from "@/utils/media/timelineExport";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";
import { fileContentHash } from "@/utils/media/contentHash";
import { probeVideo } from "@/utils/media/probe";
import { beginExportOperation, completeExportOperation, findProductionExportOwner, recordExportVersion, recordProductionGap, reserveProductionCapacity, resolveProductionCapacity } from "@/agent/runtime/productionState";

const bodySchema = z.object({
  directory: z.string().min(1).max(4096),
  taskId: z.uuid(),
  /** ACT: 用户已确认“用最新版重新导出”，不再按失败任务记录的旧时间轴版本重试。 */
  useLatest: z.boolean().optional(),
}).strict();

/**
 * ACT: 重试预检的版本前置。默认沿用失败任务记录的旧版本；用户选“用最新版”时改用点击时读到的当前版本，
 * 预检期间又被改动同样按 EXPORT_TIMELINE_CHANGED 拒绝（零任务），但新任务合同只记录本次实际使用的版本。
 */
export function resolveRetryExpectedRevision(input: { previousRevision?: string; currentRevision: string; useLatest: boolean }): string | undefined {
  if (!input.useLatest) return input.previousRevision ?? (input.currentRevision || undefined);
  return input.currentRevision || input.previousRevision || undefined;
}

export default Router().post("/", validateFields(bodySchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, taskId, useLatest = false } = bodySchema.parse(req.body, validationOptions());
  const workspace = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 重试读取当前时间轴快照重新导出；先挡掉已在运行的导出，实际进度与错误由任务表回读。
  if (u.exportTasks.getActiveExportTask(workspace)) {
    throw Object.assign(new Error("该工作区已有导出任务正在运行"), { status: 409, code: "EXPORT_BUSY" });
  }
  // ACT: 重试必须使用用户点击的那条任务；缺 taskId 时不猜同工作区最近失败任务，避免重试到另一张画布。
  const failed = u.exportTasks.getExportTask(taskId, workspace);
  if (!failed || failed.status !== "failed") {
    throw Object.assign(new Error("找不到可重试的失败导出任务，请刷新任务列表后重试"), { status: 404, code: "EXPORT_TASK_NOT_FOUND" });
  }
  // ACT: 只认失败任务保存的完整导出合同；旧任务缺少合同、画布归属或交付合同，都拒绝重试。
  const contract = readTimelineExportContract(failed.result?.contract);
  if (!contract?.canvasPath) {
    throw Object.assign(new Error("上次导出缺少画布归属或完整合同，无法安全重试；请回到时间轴面板重新导出"), { status: 400, code: "EXPORT_CONTRACT_MISSING" });
  }
  if (contract.agentExport === true && !contract.delivery) {
    throw Object.assign(new Error("上次 Agent 导出没有保存交付合同，无法重试；请重新核验 shot、声音和字幕后导出"), { status: 400, code: "EXPORT_DELIVERY_CONTRACT_MISSING" });
  }
  // ACT: 旧任务没有记录批准过哪些缺失片段；不能沿用 allowMissing 全量放行，
  // 强制回到缺失确认，避免重试顺带跳过后来新增的缺失片段。
  const safeContract = contract.allowMissing && !contract.approvedMissingAssets?.length
    ? { ...contract, allowMissing: false }
    : contract;
  // ACT: 默认按失败任务记录的同一时间轴版本重试；版本已变时在预留名额、登记制作操作之前直接拒绝，本次零副作用。
  // 用户确认用最新版时不再受旧版本约束，但预检仍绑定点击时读到的当前版本，期间再变化就零任务拒绝；新合同不继承旧 revision。
  const { expectedTimelineRevision: previousRevision, ...baseContract } = safeContract;
  const currentRevision = await readTimelineSnapshot(workspace, contract.canvasPath).then(snapshot => snapshot.revision).catch(() => "");
  if (!useLatest && previousRevision && previousRevision !== currentRevision) {
    throw Object.assign(new Error("时间轴在导出后已变化，本次没有重试；如需按最新时间轴导出，请选择用最新版重新导出"), {
      status: 409,
      code: "EXPORT_TIMELINE_CHANGED",
      data: { code: "EXPORT_TIMELINE_CHANGED", expectedRevision: previousRevision, currentRevision },
    });
  }
  // ACT: 旧任务没有记录时间轴版本时用当前版本补上，预检读快照时会再校验一次，避免重试期间被改写。
  const retryExpectedRevision = resolveRetryExpectedRevision({ previousRevision, currentRevision, useLatest });
  // ACT: 导出重试与 Agent 导出一致受内容/尝试上限约束；每次真实重试生成新的 exportTaskId，
  // 预留 opId 必须按该任务派生（不能固定用原失败 taskId，否则第二次重试命中已有预留、绕过尝试上限）。
  const owner = await findProductionExportOwner(workspace, taskId);
  // ACT: 已收尾制作的重试不能落到无归属的新导出；要新成片必须重新导出/新建制作。
  if (owner?.closed) {
    throw Object.assign(new Error("该导出任务属于已收尾的制作，不能直接重试；如需新成片请回到时间轴重新导出或新建制作"), {
      status: 409,
      code: "AGENT_EXPORT_PRODUCTION_CLOSED",
      data: { productionId: owner.productionId, taskId },
    });
  }
  const productionSession = owner && !owner.closed ? owner.sessionFile : undefined;
  // ACT: 优先用原制作的画布归属；旧记录没有 canvasPath 时回退失败任务合同里的画布。
  const ownerCanvasPath = owner?.canvasPath ?? contract.canvasPath;
  const exportTaskId = crypto.randomUUID();
  const capacity: { sessionFile: string; opId: string; productionId?: string; branchId?: string; canvasId?: string; canvasPath: string } | undefined = productionSession ? {
    sessionFile: productionSession,
    opId: createHash("sha256").update(`exportRetry\u0000${taskId}\u0000${exportTaskId}`).digest("hex").slice(0, 24),
    ...(owner?.productionId ? { productionId: owner.productionId } : {}),
    ...(owner?.branchId ? { branchId: owner.branchId } : {}),
    ...(owner?.canvasId ? { canvasId: owner.canvasId } : {}),
    canvasPath: ownerCanvasPath,
  } : undefined;
  // ACT: 重试按原制作/画布精确归属，不能靠“同会话最近记录”猜；scope.productionId 找不到时不新建。
  const scope = capacity ? {
    ...(capacity.productionId ? { productionId: capacity.productionId } : {}),
    ...(capacity.branchId ? { branchId: capacity.branchId } : {}),
    ...(capacity.canvasId ? { canvasId: capacity.canvasId } : {}),
    canvasPath: capacity.canvasPath,
  } : undefined;
  if (capacity) {
    await reserveProductionCapacity(workspace, capacity.sessionFile, {
      opId: capacity.opId, kind: "export", candidates: 1,
      ...(capacity.branchId ? { branchId: capacity.branchId } : {}),
      scope,
    });
  }
  // ACT: 重试成功也必须回写制作记录（操作身份 + 导出版本 + 待审入队），
  // 否则任务中心重试的成片永远不进自动验收，重启也无法按新 exportTaskId 对账。
  const delivery = (safeContract as { delivery?: unknown }).delivery;
  // ACT: 制作操作身份记录本次预检实际绑定的版本（按旧版本重试时就是旧版本），与导出任务合同保持一致。
  const sourceRevision = retryExpectedRevision || currentRevision;
  let operationId: string | undefined;
  try {
    operationId = capacity ? await beginExportOperation(workspace, capacity.sessionFile, {
      canvasPath: contract.canvasPath,
      timelineRevision: sourceRevision,
      ...(typeof safeContract.targetRatio === "string" ? { targetRatio: safeContract.targetRatio } : {}),
      delivery,
      origin: "api",
      exportTaskId,
      opId: capacity.opId,
      ...(capacity.branchId ? { branchId: capacity.branchId } : {}),
      scope,
    }) : undefined;
  } catch (error) {
    // ACT: 操作身份写失败说明制作记录不可写，必须停止本次导出并按“明确未执行”释放预留，
    // 不能 warn 后继续导出，否则会产生没有制作归属的成片。
    if (capacity) {
      await resolveProductionCapacity(workspace, capacity.sessionFile, { opId: capacity.opId, outcome: "notExecuted", reason: "exportRetry:notExecuted" })
        .catch(releaseError => console.warn("[导出任务] 释放重试预留失败：", releaseError));
    }
    throw error;
  }
  let run: Awaited<ReturnType<typeof preflightTimelineExport>>;
  try {
    // ACT: 重试与 Agent 导出共用 preflight；必须先完成最终计划与唯一一次交付核验，再登记任务并返回 started。
    run = await preflightTimelineExport(workspace, {
      ...baseContract,
      ...(retryExpectedRevision ? { expectedTimelineRevision: retryExpectedRevision } : {}),
      exportTaskId,
    });
  } catch (error) {
    // ACT: 预检失败时若任务已登记说明尝试已发生（保留尝试），否则属明确未执行；两类都释放内容预留。
    if (capacity) {
      let attempted = false;
      try { attempted = Boolean(u.exportTasks.getExportTask(exportTaskId, workspace)); } catch { attempted = false; }
      if (operationId) {
        await completeExportOperation(workspace, capacity.sessionFile, operationId, "failed", {
          exportTaskId,
          error: error instanceof Error ? error.message : String(error),
        }).catch(resolveError => console.warn("[导出任务] 写入重试失败结果失败：", resolveError));
        await recordProductionGap(workspace, capacity.sessionFile, {
          reason: "exportFailed",
          slot: contract.canvasPath,
          ...(capacity.productionId ? { productionId: capacity.productionId } : {}),
          detail: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
        }, scope).catch(resolveError => console.warn("[导出任务] 写入重试失败 gap 失败：", resolveError));
      }
      await resolveProductionCapacity(workspace, capacity.sessionFile, {
        opId: capacity.opId,
        outcome: attempted ? "noArtifact" : "notExecuted",
        reason: `exportRetry:${attempted ? "noArtifact" : "notExecuted"}`,
      }).catch(resolveError => console.warn("[导出任务] 结算重试预留失败：", resolveError));
    }
    throw error;
  }
  void startTimelineExportRun(run).then(async completed => {
    if (!capacity) return;
    const hash = await fileContentHash(resolve(workspace, completed.outputPath)).catch(() => undefined);
    let probe: Awaited<ReturnType<typeof probeVideo>> | undefined;
    try { probe = await probeVideo(isAbsolute(completed.outputPath) ? completed.outputPath : join(workspace, completed.outputPath), AbortSignal.timeout(15000)); }
    catch { probe = undefined; }
    await completeExportOperation(workspace, capacity.sessionFile, operationId ?? "", "succeeded", {
      exportTaskId: completed.exportTaskId,
      outputPath: completed.outputPath,
      timelineRevision: completed.timelineRevision,
    }).catch(error => console.warn("[导出任务] 写入重试导出结果失败：", error));
    try {
      await recordExportVersion(workspace, capacity.sessionFile, {
        outputPath: completed.outputPath,
        timelineRevision: completed.timelineRevision,
        timelineCanvasPath: contract.canvasPath,
        ...(capacity.branchId ? { branchId: capacity.branchId } : {}),
        ...(completed.targetRatio ? { targetRatio: completed.targetRatio } : {}),
        ...(probe?.valid && probe.width && probe.height ? { width: probe.width, height: probe.height } : {}),
        ...(typeof completed.durationSeconds === "number" ? { durationSeconds: completed.durationSeconds } : {}),
        ...(typeof completed.hasAudio === "boolean" ? { hasAudio: completed.hasAudio } : {}),
        ...(completed.decodeVerified === true ? { decodeVerified: true } : {}),
        ...(completed.rangeStartTicks !== undefined ? { rangeStartTicks: completed.rangeStartTicks } : {}),
        ...(completed.rangeEndTicks !== undefined ? { rangeEndTicks: completed.rangeEndTicks } : {}),
        delivery,
        exportTaskId: completed.exportTaskId,
        ...(completed.warnings?.length ? { warnings: completed.warnings } : {}),
        ...(typeof completed.assetPath !== "undefined" ? { assetPath: completed.assetPath } : {}),
        scope,
      });
    } catch (error) {
      // ACT: 成片已生成但没有导出版本就没有自动验收入队；不能保持“成功”静默过去，
      // 必须把任务改成可追溯的失败并写 gap，避免用户以为这份成片已进入验收。
      const reason = error instanceof Error ? error.message : String(error);
      await recordProductionGap(workspace, capacity.sessionFile, {
        reason: "exportWritebackFailed",
        slot: contract.canvasPath,
        taskId: completed.exportTaskId,
        ...(capacity.productionId ? { productionId: capacity.productionId } : {}),
        detail: `导出任务 ${completed.exportTaskId} 已生成 ${completed.outputPath}，但制作记录写入失败，未进入自动验收：${reason}`.slice(0, 1000),
      }, scope).catch(gapError => console.warn("[导出任务] 写入重试回写失败 gap 失败：", gapError));
      u.exportTasks.updateExportTask(completed.exportTaskId, {
        status: "failed",
        error: "成片已生成，但制作记录写入失败，未进入自动验收；请先在任务中心核对这条任务，不要直接重新导出",
        // ACT: 成片路径与失败原因留在任务结果里，重启后仍能按 exportTaskId / 成片文件对账。
        result: { writeback: { recorded: false, outputPath: completed.outputPath, reason: reason.slice(0, 500) } },
      });
      console.warn("[导出任务] 写入重试导出版本失败：", error);
    }
    // ACT: 导出成功后按真实文件 hash 结算预留：新内容转为内容版本；hash 读不到时仍按已发生尝试结算名额。
    await resolveProductionCapacity(workspace, capacity.sessionFile, {
      opId: capacity.opId, outcome: "content",
      ...(hash ? { contentHashes: [hash] } : {}),
      reason: "exportRetry:content",
    }).catch(error => console.warn("[导出任务] 结算重试预留失败：", error));
  }).catch(async error => {
    if (capacity) {
      await completeExportOperation(workspace, capacity.sessionFile, operationId ?? "", "failed", {
        exportTaskId,
        error: error instanceof Error ? error.message : String(error),
      }).catch(resolveError => console.warn("[导出任务] 写入重试失败结果失败：", resolveError));
      await recordProductionGap(workspace, capacity.sessionFile, {
        reason: "exportFailed",
        slot: contract.canvasPath,
        ...(capacity.productionId ? { productionId: capacity.productionId } : {}),
        detail: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
      }, scope).catch(resolveError => console.warn("[导出任务] 写入重试失败 gap 失败：", resolveError));
      await resolveProductionCapacity(workspace, capacity.sessionFile, { opId: capacity.opId, outcome: "noArtifact", reason: "exportRetry:failed" })
        .catch(resolveError => console.warn("[导出任务] 结算重试预留失败：", resolveError));
    }
    console.warn("[导出任务] 重试失败：", error);
  });
  res.json(success({ started: true }));
});