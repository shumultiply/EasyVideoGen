import { createHash } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { readFile } from "@easyvideogen/file";
import {
  beginDirectorJobEncoding,
  claimDirectorJobPublish,
  completeDirectorJobPublish,
  persistDirectorJobCancellation,
  readBridgeOperation,
  readDirectorJobBindingById,
  readDirectorJobCredential,
  readOwnerEpoch,
  updateDirectorJob,
  type DirectorJobArtifact,
  type DirectorJobBinding,
} from "@/agent/runtime/bridgeOps";
import { pendingCanvasCallIds } from "@/agent/bridge/canvas";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import { encodeDirectorFrameSequence, type DirectorFrameEncodeResult } from "@/utils/media/directorFrames";
import u from "@/utils";

// ACT: 只接受宿主已签发且携带短时凭据的作业；路径与身份由服务端按账本核对，不接受请求者自报身份。
const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  nodeId: z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/),
  jobId: z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/),
  sessionFile: z.string().min(1).max(4096),
  credential: z.string().min(1).max(256),
  frameCount: z.number().int().min(1).max(9000),
});

// 这些错误发生在真正编码之前：作业已明确失败，不存在未确认的成片；其余错误一律按待核对处理。
const preEffectFailureCodes = new Set([
  "DIRECTOR_FRAMES_MISSING",
  "DIRECTOR_FRAME_PATH_INVALID",
  "DIRECTOR_FRAME_COUNT_INVALID",
  "DIRECTOR_FRAME_FPS_INVALID",
  "DIRECTOR_FFMPEG_UNAVAILABLE",
  "DIRECTOR_FFPROBE_UNAVAILABLE",
  "DIRECTOR_FRAME_ENCODE_BUSY",
]);

function forbidden(res: { status(code: number): { json(body: unknown): unknown } }, message: string) {
  res.status(403).json(error(message, { code: "DIRECTOR_JOB_FORBIDDEN" }, 403));
}

function forbiddenError(message: string) {
  return Object.assign(new Error(message), { status: 403, code: "DIRECTOR_JOB_FORBIDDEN" });
}

function isDirectorForbidden(error: unknown) {
  return (error as { code?: unknown } | undefined)?.code === "DIRECTOR_JOB_FORBIDDEN";
}

function encodeResultFromArtifact(artifact: DirectorJobArtifact) {
  return {
    path: artifact.path,
    frameCount: artifact.frameCount,
    codec: artifact.codec ?? "",
    ...(artifact.width ? { width: artifact.width } : {}),
    ...(artifact.height ? { height: artifact.height } : {}),
    sha256: artifact.sha256,
  } satisfies DirectorFrameEncodeResult & { sha256: string };
}

/**
 * 抽取会话、凭据、执行代次与画布/对象接管代次核验：编码前与最终改名前的提交临界区共用同一判定，
 * 长编码期间发生的人工接管或执行端撤销会在发布前被再次拦下。
 */
async function verifyDirectorFrameAuthorization(cwd: string, input: {
  nodeId: string;
  jobId: string;
  sessionFile: string;
  credential: string;
}): Promise<DirectorJobBinding> {
  const binding = await readDirectorJobCredential(cwd, input);
  if (!binding || !binding.canvasPath) throw forbiddenError("导演作业未授权、已过期或不属于当前会话/节点");
  // ACT: 宿主签发凭据时冻结人工接管代次；画布或节点对象之后被接管时，旧作业不得继续编码或发布。
  const canvasPath = binding.canvasPath;
  const [canvasEpoch, nodeEpoch] = await Promise.all([
    readOwnerEpoch(cwd, { canvasPath }),
    readOwnerEpoch(cwd, { canvasPath, objectId: binding.nodeId }),
  ]);
  if (canvasEpoch > binding.ownerEpoch || nodeEpoch > binding.ownerEpoch) {
    throw forbiddenError("目标已被人工接管，本次编码没有执行；请重新提交导出");
  }
  // ACT: 复核桥接账本里的执行端代次与状态：接管撤销（待核对/未执行）或代次已变的旧作业不得继续写帧或发布。
  if (binding.executorGeneration !== undefined) {
    const record = await readBridgeOperation(cwd, binding.opId);
    if (!record
      || (record.status !== "dispatched" && record.status !== "completed")
      || record.executorGeneration !== binding.executorGeneration) {
      throw forbiddenError("导演作业的执行端代次已失效或作业已撤销，本次编码没有执行；请重新提交导出");
    }
  }
  return binding;
}

const framePlanWaitMs = 15_000;
const framePlanSeededWaitMs = 1_000;
const framePlanReceiptGraceMs = 1_000;
const framePlanSettledGraceMs = 250;
const framePlanPollMs = 25;

function directorFramePlanReady(binding: DirectorJobBinding) {
  return binding.expectedFrames !== undefined && binding.modelHash !== undefined && binding.aspect !== undefined;
}

/**
 * 冻结帧单由受信回执结算写入账本；插件受理后立即启动渲染，编码请求可能早于回执结算到达。
 * ACT: 缺失帧单时，仅在回执尚未结算（操作仍 dispatched 且执行代次匹配）时等待绑定完成；
 * 当前进程确有等待中的 canvas 调用时按真实回执窗口等待，已结算仍缺、缺执行代次或操作不存在的历史作业
 * 只给极短宽限，之后一律按缺帧单拒绝，不再放行旧作业。
 */
async function awaitDirectorFramePlan(cwd: string, binding: DirectorJobBinding): Promise<void> {
  if (directorFramePlanReady(binding) || binding.executorGeneration === undefined) return;
  const initial = await readBridgeOperation(cwd, binding.opId).catch(() => undefined);
  const dispatched = initial?.status === "dispatched" && initial.executorGeneration === binding.executorGeneration;
  const settled = initial?.status === "completed" && initial.executorGeneration === binding.executorGeneration;
  if (!dispatched && !settled) return;
  const started = Date.now();
  // ACT: 同进程里仍有等待回执的 canvas 调用才可能是真实在途回执；离线种子/遗留 dispatched 记录不长时间挂起请求。
  const pendingReceipt = dispatched && pendingCanvasCallIds().includes(binding.opId);
  let deadline = started + (dispatched ? (pendingReceipt ? framePlanWaitMs : framePlanSeededWaitMs) : framePlanReceiptGraceMs);
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, framePlanPollMs));
    const latest = await readDirectorJobBindingById(cwd, binding.jobId);
    if (latest) {
      if (directorFramePlanReady(latest)) return;
      // ACT: 作业已进入终态（待核对/失败/完成）后不会再登记帧单，提前结束等待按缺帧单拒绝。
      if (latest.status === "reconcileRequired" || latest.status === "failed" || latest.status === "ready") return;
    }
    if (dispatched) {
      const record = await readBridgeOperation(cwd, binding.opId).catch(() => undefined);
      // ACT: 回执结算先改账本状态、再写帧单；等待中的 canvas 调用尚未摘除时继续等帧单落账，摘除后才限时。
      if ((!record || record.status !== "dispatched") && !pendingCanvasCallIds().includes(binding.opId)) {
        deadline = Math.min(deadline, Date.now() + framePlanSettledGraceMs);
      }
    }
  }
}

export default Router().post("/", validateFields(inputSchema.shape), async (req, res, next) => {
  let finished = false;
  let releasePublish: (() => void) | undefined;
  try {
    const { directory, nodeId, jobId, sessionFile, credential, frameCount } = req.body as z.infer<typeof inputSchema>;
    const cwd = await u.workspace.resolveWorkspace(req, directory);
    // ACT: HTTP 中止不能证明编码器已停止；请求断连时按同一作业锁持久化取消/待核对，
    // 若发布已先取得锁并完成则保留 ready 与原成片散列，不被迟到的断连覆盖。
    const persistDisconnect = () => {
      if (finished || res.writableEnded) return;
      void persistDirectorJobCancellation(cwd, { jobId, reason: "编码请求断连，编码器是否仍在运行未知，结果待核对" })
        .catch(error => console.warn("[agent] 持久化导演编码取消失败：", error));
    };
    req.once("aborted", persistDisconnect);
    res.once("close", persistDisconnect);
    const authorization = { nodeId, jobId, sessionFile, credential };
    let binding: DirectorJobBinding;
    try {
      binding = await verifyDirectorFrameAuthorization(cwd, authorization);
    } catch (authError) {
      if (isDirectorForbidden(authError)) {
        forbidden(res, (authError as Error).message);
        return;
      }
      throw authError;
    }
    // ACT: 冻结帧单来自受信导出账本而不是请求体；expectedFrames/modelHash/aspect 必须齐全且总帧一致才允许编码。
    // 缺帧单时先按账本等待在途回执绑定，回执已结算仍缺或历史旧作业一律拒绝，不得跳过核对进入编码/发布。
    if (!directorFramePlanReady(binding)) {
      await awaitDirectorFramePlan(cwd, binding);
      binding = await verifyDirectorFrameAuthorization(cwd, authorization);
    }
    if (!directorFramePlanReady(binding)) {
      const incomplete = binding.expectedFrames === undefined && (binding.modelHash !== undefined || binding.aspect !== undefined);
      res.status(409).json(error(
        incomplete
          ? "该导出作业的冻结帧单不完整（缺 expectedFrames），本次没有启动编码；请重新发起导出"
          : "该导出作业缺少冻结帧单（expectedFrames/modelHash/aspect），本次没有启动编码；请重新发起导出",
        { code: "DIRECTOR_FRAME_PLAN_NOT_READY" },
        409,
      ));
      return;
    }
    if (frameCount !== binding.expectedFrames) {
      res.status(409).json(error(`请求帧数 ${frameCount} 与冻结帧单 ${binding.expectedFrames} 不一致，本次没有启动编码`, {
        code: "DIRECTOR_FRAME_COUNT_MISMATCH", expectedFrames: binding.expectedFrames, frameCount,
      }, 409));
      return;
    }

    // ACT: 签发只记受理；开始编码才转为编码中。重复或终止请求只读当前摘要，不重新开跑。
    const begin = await beginDirectorJobEncoding(cwd, jobId);
    if (begin.job.sessionFile !== sessionFile || begin.job.nodeId !== nodeId || begin.job.action !== "exportVideo") {
      throw forbiddenError("导演作业与当前会话/节点不匹配");
    }
    if (begin.job.status === "running" && !begin.started) {
      // ACT: 编码中的重复请求只读回当前摘要，不重复编码、不改作业绑定或凭据。
      res.status(200).json(success({
        jobId,
        nodeId,
        canvasPath: begin.job.canvasPath ?? null,
        status: "running",
        seq: begin.job.seq,
        progress: begin.job.progress,
        artifact: null,
        readOnly: true,
      }));
      return;
    }
    if (begin.job.status === "ready") {
      if (!begin.job.artifact) {
        res.status(409).json(error("导演作业已标记完成但缺少产物摘要，结果待核对", { code: "DIRECTOR_JOB_RECONCILE_REQUIRED" }, 409));
        return;
      }
      res.status(200).json(success(encodeResultFromArtifact(begin.job.artifact)));
      return;
    }
    if (begin.job.status === "reconcileRequired" || begin.job.status === "failed") {
      res.status(409).json(error("导演作业已终止或待核对，需重新授权后再导出", { code: "DIRECTOR_JOB_REAUTH_REQUIRED" }, 409));
      return;
    }
    const expectedSeq = begin.job.seq;

    let result: DirectorFrameEncodeResult;
    try {
      result = await encodeDirectorFrameSequence(cwd, {
        nodeId,
        jobId,
        frameCount,
        // ACT: 最终改名前的提交临界区再核一次；取消与发布共用作业锁，取消先到或代次/接管失效时拒绝 rename。
        authorizePublish: async () => {
          const claim = await claimDirectorJobPublish(cwd, {
            jobId,
            expectedSeq,
            authorize: async () => {
              const fresh = await verifyDirectorFrameAuthorization(cwd, authorization);
              // ACT: 发布前再核对冻结帧单，编码期间账本被改动或帧单丢失时不得把成片发布为 ready。
              if (!directorFramePlanReady(fresh) || fresh.expectedFrames !== frameCount) {
                throw forbiddenError("导演作业的冻结帧单不完整或与本次编码不一致，本次没有发布成片；请重新发起导出");
              }
            },
          });
          if (!claim.allowed) {
            const message = claim.reason === "replay"
              ? "导演作业已完成发布，本次没有重复发布"
              : claim.reason === "seqMismatch"
              ? "导演作业状态已被更新，本次编码结果未发布"
              : "导演作业已取消或状态已变化，本次没有发布成片";
            throw forbiddenError(message);
          }
          releasePublish = claim.release;
        },
      });
    } catch (encodeError) {
      if (isDirectorForbidden(encodeError)) {
        // ACT: 发布前复核拒绝说明结果未确认（可能已有临时成片），按待核对落账而不是失败或完成。
        await updateDirectorJob(cwd, { jobId, expectedSeq, status: "reconcileRequired", error: "发布前复核未通过，结果待核对" }).catch(() => {});
        forbidden(res, (encodeError as Error).message);
        return;
      }
      const failureCode = (encodeError as { code?: unknown } | undefined)?.code;
      const preEffect = typeof failureCode === "string" && preEffectFailureCodes.has(failureCode);
      await updateDirectorJob(cwd, {
        jobId,
        expectedSeq,
        status: preEffect ? "failed" : "reconcileRequired",
        error: (encodeError instanceof Error ? encodeError.message : String(encodeError)).slice(0, 2000),
      }).catch(() => {});
      throw encodeError;
    }

    // ACT: 编码成功后原子记录最终路径、内容散列、状态与 seq；摘要写失败不得冒充 ready。
    let artifact: DirectorJobArtifact;
    try {
      const resolved = await u.workspaceFile.resolveWorkspacePath(cwd, result.path);
      const sha256 = createHash("sha256").update(await readFile(resolved.path)).digest("hex");
      artifact = {
        path: result.path,
        sha256,
        frameCount: result.frameCount,
        ...(result.codec ? { codec: result.codec } : {}),
        ...(result.width ? { width: result.width } : {}),
        ...(result.height ? { height: result.height } : {}),
      };
    } catch (artifactError) {
      await updateDirectorJob(cwd, { jobId, expectedSeq, status: "reconcileRequired", error: "成片已生成但摘要回读失败，结果待核对" }).catch(() => {});
      throw Object.assign(new Error("成片已编码但产物摘要回读失败，结果待核对"), { status: 500, code: "DIRECTOR_JOB_SUMMARY_WRITE_FAILED", cause: artifactError });
    }
    let completed;
    try {
      // ACT: 仍在发布作业锁内写 ready 与成片原散列；释放后迟到的取消只会看到 ready 并保持原状。
      completed = await completeDirectorJobPublish(cwd, { jobId, expectedSeq, artifact });
    } catch (summaryError) {
      await updateDirectorJob(cwd, { jobId, status: "reconcileRequired", error: "成片已生成但作业摘要落盘失败，结果待核对" }).catch(() => {});
      throw Object.assign(new Error("成片已编码但作业摘要落盘失败，结果待核对"), { status: 500, code: "DIRECTOR_JOB_SUMMARY_WRITE_FAILED", cause: summaryError });
    }
    if (!completed.applied) {
      const latest = completed.job;
      if (latest.status === "ready" && latest.artifact?.path === artifact.path && latest.artifact.sha256 === artifact.sha256) {
        res.status(200).json(success({ ...result, sha256: artifact.sha256, status: "ready", seq: latest.seq }));
        return;
      }
      await updateDirectorJob(cwd, { jobId, status: "reconcileRequired", error: "成片发布前作业已被更新或接管，结果待核对" }).catch(() => {});
      res.status(409).json(error("导演作业状态已被更新或接管，本次编码结果未记为完成", { code: "DIRECTOR_JOB_RECONCILE_REQUIRED" }, 409));
      return;
    }
    res.status(200).json(success({ ...result, sha256: artifact.sha256, status: "ready", seq: completed.job.seq }));
  } catch (requestError) {
    next(requestError);
  } finally {
    finished = true;
    releasePublish?.();
  }
});
