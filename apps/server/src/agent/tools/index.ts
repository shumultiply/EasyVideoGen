import { t } from "@/lib/i18n";
import { listMediaModels, resolveMediaRequestWithFallback, contextIrEnabled, enhanceContextIr } from "@/utils/media/generation";
import { assertMediaTasksSubmittable, claimMediaTaskCompletions, confirmMediaTaskClaims, decideMediaTaskSubmission, findCachedMediaTaskResult, getMediaTask, getMediaTaskBatch, getMediaTaskCompletionVersion, markMediaTaskPendingForTool, mediaTaskBarrierError, readCompletedMediaTaskBatch, releaseMediaTaskClaims, prepareMediaTaskBatch, submitMediaTask, submitMediaTaskBatch, waitForMediaTask, type MediaTaskBatchRowResult, type MediaTaskBatchSubmitOptions, type MediaTaskIdentity } from "@/utils/media/tasks";
import { referenceMediaValidationMessage, validateReferenceMedia } from "@/utils/media/validateReferenceMedia";
import { videoCapabilityProfile, videoDurationsForResolution } from "@/utils/media/mismatchPolicy";
import { qualityAssetId } from "@/utils/media/quality";
import { createWorkspaceFfmpeg, executeWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { createBrowserContext } from "@/utils/browser";
import { createSandboxContext } from "@easyvideogen/tool-sandbox/host";
import { importImage } from "@/utils/workspace/chatImages";
import { basename, dirname, join, relative, resolve } from "node:path";
import { access, constants, copyFile, createReadStream, mkdir, readFile, readdir, stat, withFileAccess } from "@easyvideogen/file";
import {
  defineTool, createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createLsToolDefinition,
  detectSupportedImageMimeTypeFromFile, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { CanvasContext, QuestionAnswer, QuestionContext, TimelineContext, ToolContext, ToolFiles, MediaGenerationRequest, GeneratedMedia, MediaGenerationBlocked, MediaGenerationOutcome, MediaBatchResult, MediaBatchItemResult, MediaPromptEnhancementReceipt } from "@easyvideogen/tools-scaffold/runtime";
import { asrRequestSchema, installToolArgumentPreparation } from "@easyvideogen/tools-scaffold/runtime";
import { withCanvasReadSnapshot } from "@easyvideogen/node-shared/canvasReadSnapshot";
import conf from "@/utils/conf";
import { isWithin, resolveWorkspacePath, writeWorkspaceFile, renameWorkspaceFile, removeWorkspaceFile, lockWorkspaceFiles, protectWorkspaceRoot } from "@/utils/workspace/files";
import { listTools, loadTool, validateToolConfig } from "@/utils/plugins/tools";
import { createSkillContext } from "@/agent/skills";
import { createAssetContext } from "@/agent/assets";
import { readDocument } from "@/utils/documents";
import { createMcpAgentTools } from "@/utils/mcp/servers";
import { createTimelineTools } from "./timeline";
import { resolveGenerationTarget, type GenerationTargetRequest } from "./generationTarget";
import { placeExistingMedia, reserveGenerationNode } from "@/agent/runtime/canvasPlacement";
import { assertSlotRegenerationAllowed, beginMediaOperation, bindMediaOperationTask, completeMediaOperation, linkCachedMediaCandidate, mediaAssetSlot, readProductionState, mediaRequestContentVersion, mediaRequestFrameRole, mediaRequestHash, mediaRequestReferences, mediaRequestSubjectIds, mediaSlotAnchorKey, readProductionIdentity, reacquireProductionCapacity, recordMediaTaskSettlement, reserveProductionCapacity, resolveProductionCapacity } from "@/agent/runtime/productionState";
import { getMediaToolCallId, getMediaToolRunId, getMediaToolControl, estimateMediaBudget, getMediaBudgetDecision, decideMediaBudget, claimMediaBudgetPrompt, releaseMediaBudgetPrompt, clearMediaBudgetDecision, withMediaBudgetLock, isMediaBudgetEstimateCurrent, isMediaBudgetApproved, isMediaToolUnattended, isMediaAutoAuthorizationCurrent, hasPendingMediaInput, judgeMediaBudgetGate, checkMediaSubmissionEligibility, type BudgetDecision, type BudgetLineInput } from "@/utils/media/budget";
import { type AgentRunControl } from "@/agent/runtime/control";
import { filterToolsByGrant, guardToolsByGrant, type AgentTaskGrant } from "@/agent/runtime/authorization";
import { currentDelegationContext } from "@/agent/runtime/delegationBudget";
import { stableStringify } from "@/utils/media/modelOverrides";
import { fileContentHash } from "@/utils/media/contentHash";
import { createHash } from "node:crypto";
import { z } from "zod";
import { checkShotCameraConsistency, shotIrSchema, validateShotIr } from "@easyvideogen/node-shared/shot";
import { normalizeVideoSettings, resolveShotFramePlan, validateVideoFrameRequest, VIDEO_FRAME_LABELS, lockedTargetDurationSeconds, videoTargetDurationMatches, type VideoSettings } from "@easyvideogen/node-shared/videoSettings";
import type { VideoWorkflowRequirement } from "@/agent/runtime/effectiveRequirement";
import { assertVideoWorkflowDependencies } from "./videoWorkflow";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";

const unavailableToolsBySet = new WeakMap<readonly ToolDefinition[], string[]>();
let latestUnavailableTools: string[] = [];

// ACT: 恢复入口判定本轮不得自动继续时，付费/导出工具在真正执行前统一硬拦；只读仍可用。
const paidOrIrreversibleToolNames = new Set(["generateImage", "generateVideo", "generateMediaBatch", "exportTimeline", "ffmpeg", "videoComposer"]);

function assertProductionRecoveryAllowsPaid(toolName: string, control = getMediaToolControl()) {
  if (control?.productionReconcileRequired) {
    // ACT: 刷新/接管时有节点函数已下发却无法确认是否已执行（可能已产生付费订单）。继续提交会与在途订单
    // 重复扣费；本轮硬拦，必须由用户核对任务中心/制作记录后发新消息再生成。
    throw Object.assign(new Error("本轮有操作已下发但无法确认执行结果，本次付费/导出已阻止；请先核对任务中心与制作记录中是否已有订单，不要重复生成，确认后再由用户重新发起。"), {
      code: "AGENT_PRODUCTION_RECONCILE_REQUIRED",
      data: { reason: control.productionReconcileRequired, tool: toolName },
    });
  }
  if (!control?.productionRecoveryBlocked) return;
  throw Object.assign(new Error("本轮制作恢复未通过，本次付费/导出已阻止；重试不会解除。请先按界面提示核对制作记录，或由用户明确继续后再试。"), {
    code: "AGENT_PRODUCTION_RECOVERY_BLOCKED",
    data: { reason: control.productionRecoveryBlocked, tool: toolName },
  });
}

export function getUnavailableAgentTools(tools?: readonly ToolDefinition[]) {
  return [...(tools ? unavailableToolsBySet.get(tools) ?? [] : latestUnavailableTools)];
}

type ContextIrState = {
  enabled: boolean;
  status?: "succeeded" | "failed";
  usage?: Record<string, unknown>;
  error?: string;
};

export type PreparedMediaGeneration = {
  resolved: MediaGenerationRequest & { providerId: string; modelId: string };
  adjustments: Awaited<ReturnType<typeof validateReferenceMedia>>["adjustments"];
  line: BudgetLineInput;
  /** 原需求 Prompt；resolved.prompt 是实际提交给供应商的版本（可能被 ContextIR 修订）。 */
  requestedPrompt: string;
  force?: boolean;
  /** 能力层收敛前的原始 ratio；只用于 ContextIR 识别 adaptive/非法值，不进入供应商请求。 */
  sourceRatio?: string;
  contextIr?: ContextIrState;
};

function mediaReferenceLines(request: MediaGenerationRequest) {
  const lines: string[] = [];
  const order = request.referenceOrder ?? [];
  const covered = {
    image: new Set<number>(),
    video: new Set<number>(),
    audio: new Set<number>(),
    firstFrame: false,
    lastFrame: false,
  };
  for (const [index, reference] of order.entries()) {
    if (reference.type === "text") {
      lines.push(`参考 ${index + 1}：文本引用`);
      continue;
    }
    if (reference.type === "firstFrame" || reference.type === "lastFrame") {
      covered[reference.type] = true;
      lines.push(`参考 ${index + 1}：${reference.type === "firstFrame" ? "首帧" : "尾帧"} ${request[reference.type]?.path ?? "未提交"}`);
      continue;
    }
    if (!("index" in reference)) continue;
    covered[reference.type].add(reference.index);
    const items = reference.type === "image" ? request.images : reference.type === "video" ? request.videos : request.audios;
    const label = reference.type === "image" ? "图片" : reference.type === "video" ? "视频" : "音频";
    lines.push(`参考 ${index + 1}：${label} ${items?.[reference.index]?.path ?? "未提交"}${reference.subjectId ? `（角色 ${reference.subjectId}）` : ""}`);
  }
  // ACT: 确认卡必须列出全部真实提交的参考；referenceOrder 可能只登记了部分素材，不能因此隐藏其余引用。
  if (request.firstFrame && !covered.firstFrame) lines.push(`首帧（未登记 referenceOrder）：${request.firstFrame.path}`);
  if (request.lastFrame && !covered.lastFrame) lines.push(`尾帧（未登记 referenceOrder）：${request.lastFrame.path}`);
  for (const [index, image] of (request.images ?? []).entries()) {
    if (!covered.image.has(index)) lines.push(`图片 ${index + 1}（未登记 referenceOrder）：${image.path}`);
  }
  for (const [index, video] of (request.videos ?? []).entries()) {
    if (!covered.video.has(index)) lines.push(`视频 ${index + 1}（未登记 referenceOrder）：${video.path}`);
  }
  for (const [index, audio] of (request.audios ?? []).entries()) {
    if (!covered.audio.has(index)) lines.push(`音频 ${index + 1}（未登记 referenceOrder）：${audio.path}`);
  }
  return lines;
}

function mediaRequestDetail(request: MediaGenerationRequest & { providerId: string; modelId: string }) {
  return [
    ...(request.shotId ? [`镜头：${request.shotId}`] : []),
    `供应商/模型：${request.providerId}/${request.modelId}`,
    `本次 mode：${JSON.stringify(request.mode ?? "text")}`,
    ...(request.framePlan ? [`首尾帧：${VIDEO_FRAME_LABELS[request.framePlan.strategy]}（${request.framePlan.source === "manual" ? "手动选择" : "AI 判断"}）`, `判断理由：${request.framePlan.reason}`, ...(request.framePlan.newImageCount !== undefined ? [`本片段计划新增关键帧图片：${request.framePlan.newImageCount} 张`] : []), ...(request.framePlan.continuationFromShotId ? [`首帧续接上一段尾帧：${request.framePlan.continuationFromShotId}`] : [])] : []),
    `时长：${request.duration ?? "未指定"} 秒`,
    `分辨率：${request.resolution ?? "未指定"}`,
    ...(request.ratio ? [`比例：${request.ratio}`] : []),
    ...(request.generateAudio !== undefined ? [`生成音频：${request.generateAudio ? "是" : "否"}`] : []),
    ...mediaReferenceLines(request),
  ].join("\n\n");
}

const mediaAdjustmentLabels: Record<string, string> = {
  duration: "时长",
  resolution: "分辨率",
  ratio: "比例",
  size: "尺寸",
  generateAudio: "生成音频",
  negativePrompt: "负面提示词",
};

function mediaAdjustmentText(value: unknown) {
  if (value === null || value === undefined) return "未指定";
  if (typeof value === "boolean") return value ? "是" : "否";
  return String(value);
}

/** 用户确认的请求值、服务端能力收敛后的实际提交值必须同屏可见，不能只展示最终值。 */
function mediaAdjustmentLines(adjustments: PreparedMediaGeneration["adjustments"]) {
  return adjustments.map(item => {
    const label = mediaAdjustmentLabels[item.field] ?? item.field;
    return `参数调整：${label}：请求 ${mediaAdjustmentText(item.from)} → 实际 ${mediaAdjustmentText(item.to)}${item.message ? `（${item.message}）` : ""}`;
  });
}

function adjustmentReceipt(adjustments: PreparedMediaGeneration["adjustments"]) {
  return adjustments.length ? { adjustments } : {};
}

function promptConfirmation(estimate: Awaited<ReturnType<typeof estimateMediaBudget>>, prepared: readonly PreparedMediaGeneration[]) {
  const narrative = prepared.filter(item => item.resolved.purpose === "narrativeShot");
  const details = prepared.map((item, index) => [
    `${prepared.length > 1 ? `第 ${index + 1} 条：` : ""}${mediaRequestDetail(item.resolved)}`,
    ...mediaAdjustmentLines(item.adjustments),
  ].join("\n\n")).join("\n\n");
  return {
    ...(narrative.length ? { question: narrative.length === 1
      ? narrative[0]!.resolved.prompt
      : narrative.map(item => `【第 ${prepared.indexOf(item) + 1} 条最终 Prompt】\n${item.resolved.prompt}`).join("\n\n") } : {}),
    details,
    narrativeCount: narrative.length,
    total: estimate.totalQuantity,
  };
}


export type MediaGenerationInput = GenerationTargetRequest & { force?: boolean };

function takeForce(request: MediaGenerationInput) {
  const { force, ...rest } = request;
  return { force: force === true ? true : undefined, request: rest as GenerationTargetRequest };
}

function sameVideoToken(left: string | undefined, right: string | undefined) {
  return !!left && !!right && left.trim().toLowerCase() === right.trim().toLowerCase();
}

function lockedVideoFields(videoSettings: VideoSettings | undefined) {
  return {
    ratio: videoSettings && videoSettings.ratio !== "auto" ? videoSettings.ratio : undefined,
    resolution: videoSettings && videoSettings.resolution !== "auto" ? videoSettings.resolution : undefined,
  };
}

/** 用户显式锁定的比例/分辨率不得被后续能力归一化改写；无法保留时在提交前阻断并说明下一步。 */
function lockedVideoFieldMismatch(videoSettings: VideoSettings | undefined, normalized: MediaGenerationRequest): string | undefined {
  const locked = lockedVideoFields(videoSettings);
  if (locked.ratio && !sameVideoToken(normalized.ratio, locked.ratio)) {
    return `本次创作已锁定比例 ${locked.ratio}，但当前视频模型${normalized.ratio ? `只能使用比例 ${normalized.ratio}` : "未保留该比例"}；请切换支持该比例的模型，或把视频设置的比例改为自动。本次没有提交付费任务。`;
  }
  if (locked.resolution && !sameVideoToken(normalized.resolution, locked.resolution)) {
    const duration = normalized.duration !== undefined ? `在 ${normalized.duration} 秒时` : "在当前时长";
    const actual = normalized.resolution ? `只支持分辨率 ${normalized.resolution}` : "没有可用的分辨率";
    return `本次创作已锁定分辨率 ${locked.resolution}，但当前视频模型${duration}${actual}，无法按锁定值提交；请调整该镜头时长或视频设置分辨率，或切换模型。本次没有提交付费任务。`;
  }
  return undefined;
}

export { resolveGenerationTarget };

export async function prepareMediaGeneration(cwd: string, mediaType: "image" | "video", request: MediaGenerationInput): Promise<PreparedMediaGeneration> {
  const { force, request: original } = takeForce(request);
  const control = getMediaToolControl();
  const runId = getMediaToolRunId();
  const videoSettings = control?.videoSettings;
  const locked = lockedVideoFields(videoSettings);
  // ACT: 无人值守视频只在用户和节点都没有指定分辨率时补 768P；比例由媒体工具已有的无人值守优先级决定。
  // ACT: 用户已锁定的分辨率不参与无人值守默认值；锁定能否满足由提交前校验和下方归一化复核共同保证。
  const generationRequest = isMediaToolUnattended()
    ? {
      ...original,
      // ACT: 自动授权只在本次 run 内有效；把 run 标识纳入参数哈希，新 run 不会命中上一轮的预算决定。
      ...(runId ? { unattendedRunId: runId } : {}),
      ...(control ? { unattendedControlRevision: control.controlRevision } : {}),
      ...(mediaType === "video" && original.resolution === undefined && !locked.resolution ? { resolution: "768P" } : {}),
    }
    : original;
  const sourceRatio = typeof generationRequest.ratio === "string" ? generationRequest.ratio : undefined;
  const validation = await validateReferenceMedia(cwd, mediaType, generationRequest);
  if (validation.issues.length) {
    throw Object.assign(new Error(referenceMediaValidationMessage(validation.issues)), { issues: validation.issues });
  }
  // ACT: 提交前复核能力归一化结果：锁定值即使在更早的校验后被 clamp/禁用，也必须在这里阻断，不能静默降档。
  const lockMismatch = lockedVideoFieldMismatch(videoSettings, validation.request);
  if (lockMismatch) throw new Error(lockMismatch);
  const resolved = await resolveMediaRequestWithFallback({
    ...generationRequest,
    ...validation.request,
    ...(validation.adjustments.length ? { capabilityAdjustments: validation.adjustments } : {}),
  }, mediaType);
  return {
    resolved,
    adjustments: validation.adjustments,
    requestedPrompt: typeof original.prompt === "string" ? original.prompt : "",
    line: {
      shotId: typeof resolved.shotId === "string" && resolved.shotId.trim() ? resolved.shotId.trim() : null,
      providerId: resolved.providerId ?? "",
      modelId: resolved.modelId ?? "",
      mediaType,
      quantity: 1,
      parameterHash: createHash("sha256").update(stableStringify(resolved)).digest("hex"),
    },
    ...(force ? { force: true } : {}),
    ...(sourceRatio !== undefined ? { sourceRatio } : {}),
  };
}

function numericTargetRatio(value: unknown) {
  if (typeof value !== "string") return undefined;
  const ratio = value.trim();
  if (!/^\d{1,4}:\d{1,4}$/.test(ratio)) return undefined;
  return ratio.split(":").every(part => Number(part) > 0) ? ratio : undefined;
}

/** 归一化成最简比例，1280:720 与 16:9 不构成冲突。 */
function normalizedTargetRatio(value: unknown) {
  const ratio = numericTargetRatio(value);
  if (!ratio) return undefined;
  const [width, height] = ratio.split(":").map(Number) as [number, number];
  const gcd = (left: number, right: number): number => right ? gcd(right, left % right) : left;
  const divisor = gcd(width, height) || 1;
  return `${width / divisor}:${height / divisor}`;
}

/**
 * ACT: 只在实际成功产出视频后记录本轮目标比例，避免准备过但取消/失败的请求决定导出。
 * 每个任务携带自己准备时的 unattendedControlRevision；旧控制代次的晚到结果不得清空或污染新代次的比例状态。
 * 新用户输入后的当前代次首次成功生成重算本轮比例；同一控制代次内多比例成功产出记录冲突，不能取最后一个。
 */
function recordRunVideoTargetRatio(mediaType: "image" | "video", results: { ratio: unknown; controlRevision: unknown }[]) {
  const control = getMediaToolControl();
  if (!control?.unattended || mediaType !== "video") return;
  const currentRevision = control.controlRevision;
  const current = results.filter(result => result.controlRevision === currentRevision);
  if (!current.length) return;
  const values = [...new Set(current.map(result => normalizedTargetRatio(result.ratio)).filter((value): value is string => !!value))];
  if (!values.length) return;
  if (control.targetRatioResetPending) {
    control.videoRatios.clear();
    control.targetRatio = undefined;
    control.targetRatioConflict = undefined;
    control.targetRatioResetPending = false;
  }
  for (const value of values) control.videoRatios.add(value);
  if (control.videoRatios.size > 1) {
    control.targetRatio = undefined;
    control.targetRatioConflict = `本轮无人值守视频出现多个比例：${[...control.videoRatios].join("、")}`;
    return;
  }
  control.targetRatio = [...control.videoRatios][0];
  control.targetRatioConflict = undefined;
}

/** 单条与批量共用的严格授权判断：必须明确确认、未跳过、原确认值；auto 只能由无人值守服务端产生。 */
function strictConfirmation(answer: QuestionAnswer) {
  return answer.confirmed === true
    && answer.skipped !== true
    && answer.resolution?.answered === true
    && (answer.resolution.by === "user" || answer.resolution.by === "auto")
    && answer.resolution.level === "confirm"
    && answer.resolution.value === "confirm";
}

function contextIrReceipt(state: ContextIrState | undefined): MediaPromptEnhancementReceipt | undefined {
  if (!state?.status) return undefined;
  return {
    status: state.status,
    ...(state.usage ? { usage: state.usage } : {}),
    ...(state.status === "failed" && state.error ? { warning: state.error } : {}),
  };
}

// ACT: 第二次确认前固定 promptLocked 并重算 parameterHash；预算审批行、任务快照和 submitMediaTask 必须使用
// 同一份锁定后的 resolved，否则审批哈希与提交行不一致。锁定只阻止供应商再次改写，不写入供应商 HTTP body。
function lockNarrativePrompt(prepared: PreparedMediaGeneration) {
  prepared.resolved = { ...prepared.resolved, promptLocked: true };
  prepared.line = {
    ...prepared.line,
    parameterHash: createHash("sha256").update(stableStringify(prepared.resolved)).digest("hex"),
  };
}

function contextIrNote(prepared: readonly PreparedMediaGeneration[]) {
  const targets = prepared.filter(item => item.contextIr?.status);
  if (!targets.length) return "";
  const succeeded = targets.filter(item => item.contextIr!.status === "succeeded");
  const failed = targets.filter(item => item.contextIr!.status === "failed");
  return [
    succeeded.length
      ? `ContextIR 已执行 ${targets.length} 条（成功 ${succeeded.length} 条，失败回落 ${failed.length} 条），成功调用单独按 token 计费；即使本次取消视频生成，已发生的费用也不能撤销。`
      : `ContextIR 已完成 ${targets.length} 条调用，但均未返回增强正文；是否已产生费用以供应商后台为准。`,
    ...succeeded.map(item => `第 ${prepared.indexOf(item) + 1} 条 usage：${item.contextIr!.usage ? JSON.stringify(item.contextIr!.usage) : "供应商未返回"}`),
    ...failed.map(item => `第 ${prepared.indexOf(item) + 1} 条 ContextIR 确定失败：${item.contextIr!.error ?? "原因未提供"}`),
  ].join("\n\n");
}

/** 第一次确认：只针对启用 ContextIR 的剧情镜头，整批只弹一次；不写入任何预算批准记录。 */
async function authorizeContextIr(
  prepared: readonly PreparedMediaGeneration[],
  estimate: Awaited<ReturnType<typeof estimateMediaBudget>>,
  signal?: AbortSignal,
  question?: QuestionContext,
  sendWarning?: (message: string, blockId: string) => void,
): Promise<MediaGenerationBlocked | undefined> {
  const targets = prepared.filter(item => item.contextIr?.enabled);
  if (!targets.length) return undefined;
  const requestId = `contextIr:${estimate.estimateId}`;
  let reason: "timeout" | "unavailable" | "cancelled" | "unattended" | undefined;
  let approved = false;
  if (!question) reason = "unavailable";
  else {
    try {
      const answer = await question.ask(getMediaToolCallId() ?? requestId, {
        title: `ContextIR 预处理授权：${targets.length} 条剧情镜头`,
        question: `ContextIR 是 MiniMax-H3 视频生成前的独立提示词编译步骤，单独按 token 计费，不是视频生成任务。本批将处理 ${targets.length} 条剧情镜头。即使之后取消视频生成，已经发生的 ContextIR 费用也不能撤销。是否授权调用 ContextIR？`,
        level: "confirm",
        requestId,
        // ACT: ContextIR 是独立计费的预处理；无人值守下按“自主决策并留痕”显式允许自动授权，
        // 其他未显式声明的 confirm 卡仍不会被自动确认。
        unattendedAllowed: true,
        impact: [
          "本次授权只覆盖 ContextIR 预处理，不构成视频生成授权；ContextIR 完成后还会展示其实际返回的增强正文（确定失败时为原正文并附警告），并由你再次确认是否生成视频。",
          "ContextIR 单独按 token 计费，实际 usage 与费用以供应商返回和后台账单为准，本机不估算 token 数或费用。",
          ...targets.map(item => `镜头 ${item.resolved.shotId ?? "未命名"}；${item.resolved.providerId}/${item.resolved.modelId}；原始 parameterHash ${item.line.parameterHash ?? "无"}`).sort(),
        ].join("\n"),
      }, signal);
      reason = answer.reason;
      // ACT: 提问桥只对显式 requestId 做完成记录去重。命中已完成的批准记录说明这是重放，
      // 本次没有可证明的增强结果，不能再调用一次可能计费的 ContextIR，按状态不明阻止并提示核对。
      if (answer.code === "ASK_USER_ALREADY_RESOLVED" && strictConfirmation(answer)) {
        sendWarning?.(`ContextIR 授权命中已完成记录（requestId=${requestId}），但本次没有可证明的增强结果；为避免重复计费，不再调用 ContextIR，也不会创建视频任务。请先前往供应商后台核对上次是否已执行。estimateId=${estimate.estimateId}。`, requestId);
        return { blocked: true, estimateId: estimate.estimateId, reason: "contextIrUnknown", totalQuantity: estimate.totalQuantity };
      }
      if (answer.code === "ASK_USER_ALREADY_PENDING") {
        sendWarning?.(`ContextIR 授权正在另一处等待回答（requestId=${requestId}）；本次不会重复弹卡、调用 ContextIR 或创建视频任务。estimateId=${estimate.estimateId}。`, requestId);
        return { blocked: true, estimateId: estimate.estimateId, reason: "contextIrRejected", totalQuantity: estimate.totalQuantity };
      }
      // ACT: ContextIR 是独立计费步骤。无人值守下按“自主决策并留痕”放行当前 run 的 auto 授权，
// 但必须是本 run/本控制代次产生的 auto 回答；已关闭/换代后的旧授权仍然拒绝。
      const autoCurrent = answer.resolution?.by === "auto"
        && (question?.isAutoAnswerCurrent?.(answer.resolution) ?? true);
      approved = strictConfirmation(answer) && (answer.resolution?.by === "user" || (autoCurrent && question?.unattended === true));
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      // ACT: 提问契约错误必须让模型看到并修正，不能静默降级成“界面不可用”。
      if (typeof (error as { code?: unknown }).code === "string" && (error as { code: string }).code.startsWith("ASK_USER_")) throw error;
      reason = "unavailable";
    }
  }
  if (approved) return undefined;
  sendWarning?.(`ContextIR 授权未通过（${reason ?? "用户拒绝"}），未调用 ContextIR，也未创建视频任务。estimateId=${estimate.estimateId}。`, requestId);
  return { blocked: true, estimateId: estimate.estimateId, reason: "contextIrRejected", totalQuantity: estimate.totalQuantity };
}

/** 顺序执行 ContextIR：成功写回增强正文；确定失败带警告回落；状态不明立即阻止整批，不重试也不提交视频。 */
async function applyContextIr(
  cwd: string,
  prepared: readonly PreparedMediaGeneration[],
  estimate: Awaited<ReturnType<typeof estimateMediaBudget>>,
  signal?: AbortSignal,
  sendWarning?: (message: string, blockId: string) => void,
): Promise<MediaGenerationBlocked | undefined> {
  const targets = prepared.filter(item => item.contextIr?.enabled);
  for (const [index, item] of targets.entries()) {
    signal?.throwIfAborted();
    // ACT: ContextIR 每条都是独立计费调用。发起前用与真正提交供应商相同的判定复核
    // 新输入/无人值守关闭/根 run 注销；已撤销的授权不得因为批内循环继续调用。
    try {
      submissionAuthorizationGuard(prepared.map(entry => entry.resolved))();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      sendWarning?.(`ContextIR 授权已失效，未继续调用（${detail}）；本批不会提交视频，也不会自动重试。estimateId=${estimate.estimateId}。`, `contextIr:${estimate.estimateId}`);
      return { blocked: true, estimateId: estimate.estimateId, reason: "contextIrAuthorizationRevoked", totalQuantity: estimate.totalQuantity };
    }
    const outcome = await enhanceContextIr(cwd, item.resolved, item.sourceRatio, signal);
    if (outcome.status === "succeeded") {
      item.resolved = { ...item.resolved, prompt: outcome.prompt };
      item.contextIr = { enabled: true, status: "succeeded", ...(outcome.usage ? { usage: outcome.usage } : {}) };
      continue;
    }
    if (outcome.status === "failed") {
      item.contextIr = { enabled: true, status: "failed", error: outcome.error };
      continue;
    }
    if (outcome.status === "disabled") {
      item.contextIr = { enabled: true, status: "failed", error: "当前供应商未提供 ContextIR 预处理" };
      continue;
    }
    item.contextIr = { enabled: true, status: "failed", error: outcome.error };
    // ACT: 当前条及之前已提交的 ContextIR 都可能已产生 token 费用；保留这个数量口径，不假设当前条未创建。
    const submittedCount = index + 1;
    sendWarning?.(`ContextIR 状态不明：${outcome.error}${outcome.taskId ? `（供应商任务 ${outcome.taskId}）` : ""}。本次不会提交视频，也不会自动重试或再次提交 ContextIR；本批已提交的 ${submittedCount} 条均可能产生 token 费用，请先前往供应商后台核对。estimateId=${estimate.estimateId}。`, `contextIr:${estimate.estimateId}`);
    return { blocked: true, estimateId: estimate.estimateId, reason: "contextIrUnknown", totalQuantity: estimate.totalQuantity };
  }
  return undefined;
}

/** 单条或批量在视频提交前判断哪些剧情镜头需要 ContextIR；逐条按实际媒体内容与 ratio 预检。 */
async function markContextIrTargets(cwd: string, mediaType: "image" | "video", prepared: PreparedMediaGeneration[], signal?: AbortSignal) {
  if (mediaType !== "video") return;
  for (const item of prepared) {
    if (item.resolved.purpose !== "narrativeShot") continue;
    // ACT: 不能按 provider/model 缓存 enabled 结果；同批不同条目的 T2VA/I2VA/R2VA 与 ratio 预检必须逐条执行。
    item.contextIr = { enabled: await contextIrEnabled(cwd, item.resolved, item.sourceRatio, signal) };
  }
}

/** 单条与批量共用的确认流程；返回 blocked 表示整批不得提交。narrativeShot 的最终 Prompt 必须在同一张卡中完整展示。 */
async function confirmMediaBudget(cwd: string, estimate: Awaited<ReturnType<typeof estimateMediaBudget>>, signal?: AbortSignal, question?: QuestionContext, sendWarning?: (message: string, blockId: string) => void, prepared: readonly PreparedMediaGeneration[] = [], contextIrSummary = ""): Promise<{ decision?: ReturnType<typeof decideMediaBudget>; blocked?: MediaGenerationBlocked }> {
  // ACT: 与节点 /batch 共用同一预算门：block 策略下项目或单镜超限都硬阻止（无人值守也不放行）；confirm 策略才进入有效授权记账或确认卡。
  const unattended = isMediaToolUnattended();
  const budgetGate = judgeMediaBudgetGate(estimate, { unattended });
  if (budgetGate.action === "blocked") {
    decideMediaBudget(cwd, { estimateId: estimate.estimateId, action: "cancel", approvedShotIds: [], decidedAt: new Date().toISOString(), by: "policy" }, estimate.lines, estimate.policy);
    clearMediaBudgetDecision(cwd, estimate.estimateId);
    releaseMediaBudgetPrompt(cwd, estimate.estimateId);
    const limitLabel = budgetGate.reason === "projectLimit" ? "项目条数上限" : `镜头条数上限（${estimate.overShotIds.join("、")}）`;
    if (contextIrSummary) sendWarning?.(`本批因${limitLabel}被阻止，未提交视频。\n${contextIrSummary}`, `mediaBudget:${estimate.estimateId}`);
    return { blocked: { blocked: true, estimateId: estimate.estimateId, reason: budgetGate.reason, totalQuantity: estimate.totalQuantity } };
  }
  let decision = getMediaBudgetDecision(cwd, estimate.estimateId);
  if (autoDecisionRevoked(decision)) {
    // ACT: 旧 auto 批准属于已关闭或已换代的无人值守；清掉记录，不提交、也不改写成用户拒绝。
    clearMediaBudgetDecision(cwd, estimate.estimateId);
    releaseMediaBudgetPrompt(cwd, estimate.estimateId);
    return { blocked: hasPendingMediaInput()
      ? pendingInputBlock(estimate.estimateId, estimate.totalQuantity)
      : unattendedCancelledBlock(estimate.estimateId, estimate.totalQuantity) };
  }
  if (!decision) {
    let reason: "timeout" | "unavailable" | "cancelled" | "unattended" | undefined;
    let approved = false;
    let answeredBy: "user" | "auto" | undefined;
    let supplement: string | undefined;
    let autoBinding: { unattendedRunId?: string; unattendedControlRevision?: number } | undefined;
    // ACT: 自动回答的授权代次必须在提问前固定；关闭无人值守或中途换代后不能把回答当成当前授权。
    // ACT: 控制读取本身保留（后续提问仍复用同一控制）；未使用的代次快照不再绑定。
    getMediaToolControl();
    if (!claimMediaBudgetPrompt(cwd, estimate.estimateId)) {
      return { blocked: { blocked: true, estimateId: estimate.estimateId, reason: "confirmationPending", totalQuantity: estimate.totalQuantity } };
    }
    const confirmation = promptConfirmation(estimate, prepared);
    const budgetQuestion = `供应商未提供报价，按条数与用量控制。项目累计：已生成 ${estimate.committedQuantity} 次、状态不明占用 ${estimate.unknownQuantity} 次、在途取消占用 ${estimate.canceledQuantity} 次；项目上限 ${estimate.policy.projectGenerationLimit ?? "未设置"}。本批明细：${estimate.lines.map(item => `${item.shotId ?? "unassigned"} / ${item.modelId} / ${item.mediaType} / ${item.quantity} 次`).join("；")}。${estimate.overShotIds.length ? `超限镜头：${estimate.overShotIds.map(shotId => `${shotId} 累计 ${estimate.shotCounts[shotId] ?? 0} 次`).join("、")}。` : ""}供应商未提供报价，实际扣费请以供应商后台为准。请确认是否继续。`;
    const budgetImpact = `本次 ${estimate.totalQuantity} 次；视频 ${estimate.byMediaType.video}、图片 ${estimate.byMediaType.image}、音频 ${estimate.byMediaType.audio}。项目累计已生成 ${estimate.committedQuantity} 次、状态不明占用 ${estimate.unknownQuantity} 次、在途取消占用 ${estimate.canceledQuantity} 次、上限 ${estimate.policy.projectGenerationLimit ?? "未设置"}。${estimate.overShotIds.length ? `单镜超限：${estimate.overShotIds.map(shotId => `${shotId} 累计 ${estimate.shotCounts[shotId] ?? 0} 次`).join("、")}。` : ""}供应商未提供报价，实际扣费请以供应商后台为准。`;
    const contextIrEnhanced = prepared.some(item => item.contextIr?.status === "succeeded");
    // ACT: 不再声称确认卡与供应商 HTTP body 逐字一致；ContextIR 已启用时展示其实际返回并锁定的增强正文。
    const promptNote = confirmation.narrativeCount
      ? `以上剧情镜头正文是本次最终锁定的提交正文${contextIrEnhanced ? "，ContextIR 成功返回的条目使用其实际增强正文" : "，本次未使用 ContextIR 增强正文"}；确认后视频提交前不再进行语义改写，仅保留必要的 {{ref N}} 到供应商引用标记的确定性转换，供应商 HTTP 请求中的引用写法可能与卡片显示不同。确认后才创建视频生成计费任务。`
      : "";
    try {
      if (!question) reason = "unavailable";
      else {
        const answer = await question.ask(getMediaToolCallId() ?? `mediaBudget:${estimate.estimateId}`, {
          title: confirmation.narrativeCount
            ? `确认最终 Prompt${contextIrSummary ? "（ContextIR 已执行）" : ""}：${confirmation.narrativeCount} 条 / 本次 ${estimate.totalQuantity} 次`
            : `本批生成 ${estimate.totalQuantity} 次（视频 ${estimate.byMediaType.video} / 图片 ${estimate.byMediaType.image} / 音频 ${estimate.byMediaType.audio}）`,
          question: confirmation.question ?? budgetQuestion,
          level: "confirm", requestId: estimate.estimateId,
          // ACT: 超限是否放行由预算策略决定（block 已在预算门硬阻止）；confirm 策略下的超限卡在运行中切到
          // 无人值守时也必须交还主 Agent，不能靠自动代答把创作/默认选择当付费许可；未超限才允许自动确认。
          unattendedAllowed: !(estimate.overProjectCount || estimate.overShotIds.length > 0),
          // ACT: 最终 Prompt 确认卡保留始终可见的补充入口；ContextIR 授权等其他 confirm 卡不开启。
          ...(confirmation.narrativeCount ? { freeText: true } : {}),
          impact: [budgetImpact, confirmation.details, promptNote, contextIrSummary].filter(Boolean).join("\n\n"),
        }, signal);
        // ACT: 普通入口弹出的超限确认卡在切到无人值守后只能交还主 Agent，不能按交还决定自动放行。
        if (answer.delegatedToAgent === true && (estimate.overProjectCount || estimate.overShotIds.length > 0)) {
          releaseMediaBudgetPrompt(cwd, estimate.estimateId);
          return { blocked: {
            blocked: true, estimateId: estimate.estimateId,
            reason: estimate.overProjectCount ? "projectLimit" : "shotLimit",
            totalQuantity: estimate.totalQuantity,
            hint: "本次生成已达到项目或单镜条数上限；无人值守没有把交还决定当作确认，未提交任何付费任务。请按预算策略核对后再决定下一步。",
          } };
        }
        reason = answer.reason;
        supplement = answer.supplement;
        approved = strictConfirmation(answer);
        answeredBy = answer.resolution?.by === "auto" ? "auto" : answer.resolution?.by === "user" ? "user" : undefined;
        autoBinding = answeredBy === "auto" ? answer.resolution : undefined;
      }
    } catch (error) {
      if (signal?.aborted) {
        releaseMediaBudgetPrompt(cwd, estimate.estimateId);
        throw signal.reason;
      }
      // ACT: 提问契约错误（漏选项、confirm 带 options 等）必须让模型看到并修正，不能静默降级成“界面不可用”。
      if (typeof (error as { code?: unknown }).code === "string" && (error as { code: string }).code.startsWith("ASK_USER_")) throw error;
      reason = "unavailable";
    }
    // ACT: 自动回答返回后立即复核；用户在提问期间关闭无人值守或控制代次变化时，不写入任何 auto 批准。
    if (answeredBy === "auto" && !(autoBinding && isMediaAutoAuthorizationCurrent(autoBinding))) {
      releaseMediaBudgetPrompt(cwd, estimate.estimateId);
      return { blocked: hasPendingMediaInput()
        ? pendingInputBlock(estimate.estimateId, estimate.totalQuantity)
        : unattendedCancelledBlock(estimate.estimateId, estimate.totalQuantity) };
    }
    decision = decideMediaBudget(cwd, {
      estimateId: estimate.estimateId,
      action: approved ? "proceed" : "cancel",
      approvedShotIds: approved ? [...new Set(estimate.lines.map(item => item.shotId))] : [],
      decidedAt: new Date().toISOString(),
      by: approved ? (answeredBy === "auto" ? "auto" : "user") : "policy",
      // ACT: auto 批准必须绑定产生它的 run 与控制代次，不能只存 by:"auto" 供后续任意复用。
      ...(approved && answeredBy === "auto" && autoBinding
        ? { unattendedRunId: autoBinding.unattendedRunId, unattendedControlRevision: autoBinding.unattendedControlRevision }
        : {}),
    }, estimate.lines, estimate.policy);
    releaseMediaBudgetPrompt(cwd, estimate.estimateId);
    if (!approved) clearMediaBudgetDecision(cwd, estimate.estimateId);
    if (!approved) {
      if (supplement) {
        // ACT: 补充不是授权：本批按取消处理，把意见原样交给模型修改 Prompt 后再走一次确认。
        // ContextIR 可能已在最终确认前执行并计费；有 summary 时提示和返回结果都必须保留这笔费用口径。
        sendWarning?.(`最终 Prompt 已按用户补充意见退回，本批未创建媒体生成任务，未新增本次媒体生成费用${contextIrSummary ? "；此前已执行的 ContextIR 仍可能已计费" : ""}。estimateId=${estimate.estimateId}，共 ${estimate.totalQuantity} 次。${contextIrSummary ? `\n${contextIrSummary}` : ""}`, `mediaBudget:${estimate.estimateId}`);
        return { blocked: {
          blocked: true, estimateId: estimate.estimateId, reason: "supplementRequested", totalQuantity: estimate.totalQuantity,
          supplement,
          hint: `用户要求先修改最终 Prompt；本批未创建媒体生成任务，不会新增本次媒体生成费用${contextIrSummary ? "，但此前已执行的 ContextIR 仍可能已计费" : ""}。请按 supplement 中的意见修改 Prompt 后重新调用生成，并再次等待用户确认。`,
        } };
      }
      sendWarning?.(`${confirmation.narrativeCount ? "最终 Prompt 确认" : "预算确认"}未通过（${reason ?? "用户拒绝"}），已取消本批生成。estimateId=${estimate.estimateId}，共 ${estimate.totalQuantity} 次。${contextIrSummary ? `\n${contextIrSummary}` : ""}`, `mediaBudget:${estimate.estimateId}`);
    }
  }
  return { decision };
}

function estimateStaleError(estimateId: string, estimate: Awaited<ReturnType<typeof estimateMediaBudget>>) {
  return Object.assign(new Error("本批参数、策略或已发生条数已变化，请重新确认"), {
    status: 409, code: "MEDIA_BUDGET_ESTIMATE_STALE",
    data: {
      code: "MEDIA_BUDGET_ESTIMATE_STALE", blocked: true, estimateId,
      reason: "estimateStale", totalQuantity: estimate.totalQuantity, estimate,
    },
  });
}

type MediaTaskSubmission = ReturnType<typeof submitMediaTask>;
type SubmittedBatchItem = { index: number; id: string; cacheHit?: boolean; result?: GeneratedMedia[]; capacity?: GenerationCapacity };
type PendingMediaWait = { pending: true; taskId: string };

function cachedSubmissionMedia(submission: MediaTaskSubmission) {
  return "cacheHit" in submission && submission.cacheHit
    ? submission.result.map(asset => ({ ...asset, cacheHit: true }))
    : undefined;
}

/**
 * 工具等待任务结果：拿到终态后把该任务的持久回执标记为已消费，避免服务端离线消费者再回灌一次。
 * 等待失败也要标记（错误已由本次工具结果返回），否则任务失败会被当成“未接回”重复通知。
 */
async function settleSubmission(cwd: string, sessionFile: string | undefined, submission: MediaTaskSubmission, signal?: AbortSignal) {
  // ACT: 结算只按任务 id 取终态；工作区与会话参数保留以维持调用形状。
  void cwd;
  void sessionFile;
  try {
    return cachedSubmissionMedia(submission) ?? await waitForMediaTask(submission.id, signal);
  } catch (error) {
    // ACT: 失败终态的持久回执交给服务端统一消费者写制作 gap 后确认消费；工具路径不抢锁，
    // 避免“工具确认了但制作记录没写”的缺口，重复通知仍按任务+结算版本去重。
    throw error;
  }
}

/** 本次预留命中的精确制作身份；任务行/操作/结算都沿用这一组 ID。 */
type GenerationIdentity = { productionId?: string; rootProductionId?: string; branchId?: string };

/**
 * 任务行落稳定业务身份。
 * ACT: 制作身份只来自本次容量预留命中的精确记录（或按会话画布+分支解析），禁止读 activeProductionId；
 * activeProductionId 只服务 UI 默认展示。
 */
async function generationTaskIdentity(cwd: string, sessionFile: string | undefined, opId: string | undefined, control = getMediaToolControl(), request?: MediaGenerationRequest, identity?: GenerationIdentity): Promise<MediaTaskIdentity> {
  const productionFile = productionSessionFileFor(sessionFile);
  const resolved: GenerationIdentity | undefined = identity
    ?? (productionFile ? await readProductionIdentity(cwd, productionFile).catch(() => undefined) : undefined);
  const branchId = resolved?.branchId ?? control?.branchId;
  return {
    ...(opId ? { opId } : {}),
    ...(resolved?.productionId ? { productionId: resolved.productionId } : {}),
    ...(resolved?.rootProductionId ? { rootProductionId: resolved.rootProductionId } : {}),
    ...(branchId ? { branchId } : {}),
    ...(control?.runId ? { runId: control.runId } : {}),
    ...(typeof control?.controlRevision === "number" ? { controlRevision: control.controlRevision } : {}),
    ...(typeof request?.qualitySlotKey === "string" && request.qualitySlotKey.trim() ? { slot: request.qualitySlotKey.trim() } : {}),
    authorization: {
      source: "tool",
      ...(control?.runId ? { runId: control.runId } : {}),
      ...(typeof control?.controlRevision === "number" ? { controlRevision: control.controlRevision } : {}),
      unattended: control?.unattended === true,
    },
  };
}

/**
 * ACT: 生产状态归属文件必须用根会话，而不是临时子会话自己的 sessionFile。
 * 临时子 Agent 以父 control 运行（control.sessionPath 是根会话），子/成员各自的 sessionFile 只用于任务行通知路由；
 * 只有确实没有根归属（无 control、无真实委派根）时才回退到子会话。workspace:/a2a: 伪根不是可落盘会话文件，同样回退。
 */
function productionSessionFileFor(sessionFile: string | undefined) {
  const control = getMediaToolControl();
  const controlSession = control?.sessionPath ? basename(control.sessionPath) : undefined;
  if (controlSession && controlSession !== sessionFile) return controlSession;
  const root = currentDelegationContext()?.rootSessionFile?.trim();
  if (root && !root.startsWith("workspace:") && !root.startsWith("a2a:")) {
    const rootFile = basename(root);
    if (rootFile !== sessionFile) return rootFile;
  }
  return sessionFile;
}

/**
 * ACT: 一次素材生成尝试的容量预留身份；预留、制作操作与任务建单共用同一 opId。
 * ACT: 业务 opId 由宿主按“一次工具调用 + 行号”签发：同一次调用的传输重试（同一 toolCallId）复用同一 ID，
 * 用户明确发起的同参数新工具调用取得新 ID；内容 hash 只用于缓存/幂等屏障，不再参与业务身份。
 */
type GenerationCapacity = { opId: string; slot: string; productionId?: string; rootProductionId?: string; branchId?: string; contentVersion?: string; cacheHit?: boolean };

export function generationCapacityOpId(sessionFile: string, mediaType: "image" | "video", slot: string, request: MediaGenerationRequest & { providerId?: string; modelId?: string }, targetNodeId: string | undefined, lineIndex: number) {
  const callId = getMediaToolCallId()?.trim();
  if (callId) {
    return createHash("sha256").update(stableStringify({
      callId, kind: "media", origin: "tool", mediaType, line: lineIndex,
    })).digest("hex").slice(0, 24);
  }
  // ACT: 没有宿主调用 id 的直调路径（脚本/旧入口）退回原派生口径，仍用行号区分同一批内的同内容行。
  return createHash("sha256").update(stableStringify({
    sessionFile, kind: "media", origin: "tool", mediaType, slot, requestHash: mediaRequestHash(request), targetNodeId: targetNodeId ?? "", line: lineIndex,
  })).digest("hex").slice(0, 24);
}

/**
 * ACT: 发出前按候选数原子预留内容版本与尝试名额（每行 1 个候选）；
 * 最后名额按同一制作状态锁裁决，409 直接抛出中止，调用方零提交。
 */
async function reserveGenerationCapacity(
  cwd: string, sessionFile: string | undefined, mediaType: "image" | "video",
  prepared: PreparedMediaGeneration[], targetNodeId: string | undefined,
  /** ACT: 不变量——每行 contentVersion 已由调用方用 mediaRequestContentVersion 计算一次并显式传入；
   *  本函数不得重算——缓存查询、预留、operation、SQLite 行必须使用同一个值。 */
  contentVersions: readonly (string | undefined)[],
  /** ACT: 批量入口的逐行稳定 opId（按完整原始行预先派生）；缺省按本次 prepared 行号派生。 */
  opIds?: readonly (string | undefined)[],
): Promise<GenerationCapacity[]> {
  const productionFile = productionSessionFileFor(sessionFile);
  if (!productionFile || !prepared.length) return [];
  const control = getMediaToolControl();
  const scope = { goal: control?.goal, canvasId: control?.canvasId, branchId: control?.branchId };
  const reserved: GenerationCapacity[] = [];
  try {
    for (const [lineIndex, item] of prepared.entries()) {
      const slot = mediaGenerationSlot({ control, request: item.resolved, mediaType, targetNodeId });
      const opId = opIds?.[lineIndex] ?? generationCapacityOpId(productionFile, mediaType, slot, item.resolved, targetNodeId, lineIndex);
      // ACT: 不变量——只使用调用方传入的同一 contentVersion，不在预留内部重算；force 行调用方传 undefined。
      const contentVersion = contentVersions[lineIndex];
      const result = await reserveProductionCapacity(cwd, productionFile, {
        opId, kind: "media", candidates: 1, slot,
        ...(contentVersion ? { contentVersion } : {}),
        ...(control?.branchId ? { branchId: control.branchId } : {}),
        scope,
      });
      reserved.push({
        opId, slot, contentVersion, cacheHit: result.cacheHit,
        productionId: result.productionId, rootProductionId: result.rootProductionId,
        ...(result.branchId ? { branchId: result.branchId } : {}),
      });
    }
    return reserved;
  } catch (error) {
    // ACT: 批量逐行预留必须整批原子；第 N 行 409 时把前 N-1 行按“明确未执行”释放，
    // 不能把一次被拒的批量提交永久记成 N-1 次已尝试/已占内容名额。
    for (const capacity of reserved) {
      await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted").catch(() => {});
    }
    throw error;
  }
}

/** ACT: 终态结算预留——新内容登记为版本、缓存命中复用、无产物只占尝试、状态不明保留两类占额。 */
async function resolveGenerationCapacity(
  cwd: string, sessionFile: string | undefined, capacity: GenerationCapacity | undefined,
  outcome: "content" | "cacheHit" | "noArtifact" | "notExecuted" | "unknown", paths?: string[],
) {
  const productionFile = productionSessionFileFor(sessionFile);
  if (!productionFile || !capacity) return;
  const contentHashes: string[] = [];
  if (outcome === "content") {
    for (const path of paths ?? []) {
      const hash = await fileContentHash(resolve(cwd, path)).catch(() => undefined);
      if (hash) contentHashes.push(hash);
    }
  }
  await resolveProductionCapacity(cwd, productionFile, {
    opId: capacity.opId,
    outcome: outcome === "content" && !contentHashes.length ? "noArtifact" : outcome,
    ...(contentHashes.length ? { contentHashes } : {}),
    reason: `generation:${outcome}`,
  }).catch(error => console.warn("[agent] 结算生成预留失败：", error));
}

/**
 * ACT: 不变量——同一行的 contentVersion 只计算一次，并贯穿
 * “缓存查询 → 容量预留 → operation → SQLite 任务行 → 终态回执”；提交前必须用同一算法复核。
 * 引用素材在准入与提交之间被替换时（A→B）必须拒绝提交，不能用准入时的 hash 登记新内容；
 * 调用方负责释放本批预留，由用户/宿主重新走完整准入。
 */
async function assertContentVersionUnchanged(cwd: string, mediaType: "image" | "video", rows: { resolved: MediaGenerationRequest; contentVersion?: string }[]) {
  const changed: { index: number; expected: string; actual: string | undefined }[] = [];
  for (const [index, row] of rows.entries()) {
    if (!row.contentVersion) continue;
    const actual = await mediaRequestContentVersion(cwd, mediaType, row.resolved);
    if (actual !== row.contentVersion) changed.push({ index, expected: row.contentVersion, actual });
  }
  if (!changed.length) return;
  throw Object.assign(new Error(`内容版本在准入后发生变化（第 ${changed.map(item => item.index + 1).join("、")} 行引用素材内容已改变）；本次没有提交任何付费生成，已释放本批预留，请重新发起生成`), {
    status: 409,
    code: "AGENT_MEDIA_CONTENT_VERSION_CHANGED",
    data: { changed },
  });
}

/** 等待已预留提交的终态并按真实产物/缓存/任务状态结算预留。 */
async function settleReservedSubmission(
  cwd: string, sessionFile: string | undefined, submission: MediaTaskSubmission,
  capacity: GenerationCapacity | undefined, signal?: AbortSignal, waitMs?: number,
) {
  if (!capacity) return settleSubmission(cwd, sessionFile, submission, signal);
  try {
    const waiting = settleSubmission(cwd, sessionFile, submission, signal);
    const media = waitMs === undefined ? await waiting : await waitWithinBudget(waiting, waitMs);
    if (media === mediaWaitTimeout) {
      markMediaTaskPendingForTool(submission.id);
      return { pending: true, taskId: submission.id } as PendingMediaWait;
    }
    if ("cacheHit" in submission && submission.cacheHit) await resolveGenerationCapacity(cwd, sessionFile, capacity, "cacheHit");
    else await resolveGenerationCapacity(cwd, sessionFile, capacity, "content", media.flatMap(item => typeof item?.path === "string" ? [item.path] : []));
    return media;
  } catch (error) {
    // ACT: 只有明确终态失败/取消才释放内容预留（尝试仍占用）；任务还在途/状态不明按 unknown 保留两类占额。
    let task: ReturnType<typeof getMediaTask> | null = null;
    try { task = getMediaTask(submission.id) ?? null; } catch { task = null; }
    if (task?.status === "succeeded" && task.result?.length) {
      await resolveGenerationCapacity(cwd, sessionFile, capacity, "content", task.result.flatMap(item => typeof item?.path === "string" ? [item.path] : []));
    } else if (task?.status === "failed" && task.failureType === "modelUnavailable" && task.submittedAt === undefined && !task.providerJobId) {
      // ACT: 同批止损本地拦下的行从未发往供应商（无提交时刻/句柄），按明确未执行释放内容与尝试名额；
      // 已发出后被模型不可用拒绝的那一行仍按无产物占一次尝试。
      await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
    } else if (task?.status === "failed" || task?.status === "canceled") {
      await resolveGenerationCapacity(cwd, sessionFile, capacity, "noArtifact");
    } else {
      await resolveGenerationCapacity(cwd, sessionFile, capacity, "unknown");
    }
    throw error;
  }
}

/** 提交前登记操作身份。ACT: 写盘失败必须在提交前抛出，由调用方释放容量预留，不能只 warning 后继续付费提交。 */
async function beginGenerationOperation(
  cwd: string, sessionFile: string | undefined, mediaType: "image" | "video", prepared: PreparedMediaGeneration,
  targetNodeId: string | undefined, sendWarning?: (message: string, blockId: string) => void,
  capacity?: GenerationCapacity,
) {
  const productionFile = productionSessionFileFor(sessionFile);
  if (!productionFile) return undefined;
  const control = getMediaToolControl();
  const resolvedTargetNodeId = targetNodeId
    ?? (typeof (prepared.resolved as unknown as { targetNodeId?: unknown }).targetNodeId === "string"
      ? (prepared.resolved as unknown as { targetNodeId: string }).targetNodeId : undefined);
  try {
    return await beginMediaOperation(cwd, productionFile, {
      mediaType,
      origin: "tool",
      request: prepared.resolved,
      requestedPrompt: prepared.requestedPrompt,
      ...(capacity ? { opId: capacity.opId } : {}),
      ...(resolvedTargetNodeId ? { targetNodeId: resolvedTargetNodeId } : {}),
      slot: capacity?.slot ?? mediaGenerationSlot({ control, request: prepared.resolved, mediaType, targetNodeId: resolvedTargetNodeId }),
      ...(prepared.resolved.shotId ? { shotId: prepared.resolved.shotId } : {}),
      ...(prepared.resolved.purpose ? { purpose: prepared.resolved.purpose } : {}),
      // ACT: 操作登记锁定本次预留命中的精确制作记录（productionId/root/branch 同源），不再按活动制作落点。
      scope: {
        goal: control?.goal, canvasId: control?.canvasId, branchId: capacity?.branchId ?? control?.branchId,
        ...(capacity?.productionId ? { productionId: capacity.productionId } : {}),
        ...(capacity?.rootProductionId ? { rootProductionId: capacity.rootProductionId } : {}),
        ...(control?.preferenceRevision !== undefined ? { preferenceVersion: control.preferenceRevision } : {}),
      },
    });
  } catch (error) {
    sendWarning?.(`制作记录写入失败（操作登记）：${error instanceof Error ? error.message : String(error)}；本次没有提交任何付费生成。`, "production:operation-write");
    throw Object.assign(new Error(`制作记录写入失败（操作登记）：${error instanceof Error ? error.message : String(error)}。本次没有提交任何付费生成；请检查工作区 .agent/production 的读写权限后重试。`), {
      code: "AGENT_PRODUCTION_OPERATION_WRITE_FAILED",
    });
  }
}

/** ACT: 任务已建单后补齐 opId→taskId 关联；写失败抛出，保留预留（订单可能已在途），由任务终态回执结算。 */
async function bindGenerationOperation(cwd: string, sessionFile: string | undefined, opId: string | undefined, taskId: string) {
  const productionFile = productionSessionFileFor(sessionFile);
  if (!productionFile || !opId) return;
  try {
    // ACT: 按 opId 找到原 operation 才绑定；找不到保留订单待核对，不改投当前活动制作。
    const bound = await bindMediaOperationTask(cwd, productionFile, opId, taskId);
    if (!bound) {
      throw Object.assign(new Error(`任务 ${taskId} 找不到原操作 ${opId}，订单保留待核对（未改投当前活动制作）`), {
        code: "AGENT_PRODUCTION_OPERATION_UNBOUND",
      });
    }
  } catch (error) {
    // ACT: 保留明确的“待核对”code，不被通用写失败码覆盖。
    if ((error as { code?: unknown } | null)?.code === "AGENT_PRODUCTION_OPERATION_UNBOUND") throw error;
    throw Object.assign(new Error(`制作记录写入失败（任务关联 ${taskId}）：${error instanceof Error ? error.message : String(error)}。任务已建单但无法与制作记录关联，需按任务中心核对。`), {
      code: "AGENT_PRODUCTION_OPERATION_WRITE_FAILED",
    });
  }
}

async function markGenerationOperationFailed(cwd: string, sessionFile: string | undefined, opId: string | undefined, error: unknown) {
  const productionFile = productionSessionFileFor(sessionFile);
  if (!productionFile || !opId) return;
  try { await completeMediaOperation(cwd, productionFile, opId, "failed", { error: error instanceof Error ? error.message : String(error) }); }
  catch (failure) { console.warn("[agent] 标记制作操作失败时写入失败：", failure); }
}

/** ACT: Agent 工具批次 id 必须在同一次工具调用的传输重试间稳定，否则重放无法命中批次账本；
 *  没有宿主调用 id 的直调路径退回“请求内容 + 逐行 force”的稳定派生。 */
function toolMediaBatchId(mediaType: "image" | "video", sessionFile: string | undefined, prepared: PreparedMediaGeneration[], options: { force?: boolean; perRowForce: (boolean | undefined)[] }) {
  const callId = getMediaToolCallId()?.trim();
  const seed = callId
    ? { kind: "toolMediaBatch", callId, mediaType }
    : { kind: "toolMediaBatch", sessionFile: sessionFile ?? null, mediaType, force: options.force === true, perRowForce: options.perRowForce, requests: prepared.map(item => stableStringify(item.resolved)) };
  const hex = createHash("sha256").update(stableStringify(seed)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * ACT: 批次重放时从制作预留还原逐行容量身份，交给调用方按原任务终态结算。
 * 只还原已登记预留的精确身份，不新占名额、不重建任务；预留缺失（旧账本/非制作行）保持 undefined。
 */
async function replayBatchCapacity(cwd: string, sessionFile: string | undefined, preparedBatch: { batch: { rowOpIds: (string | undefined)[]; results: MediaTaskBatchRowResult[] } }) {
  const productionFile = productionSessionFileFor(sessionFile);
  const capacityByIndex = new Map<number, GenerationCapacity>();
  if (!productionFile) return capacityByIndex;
  const state = await readProductionState(cwd, productionFile).catch(() => undefined);
  if (!state) return capacityByIndex;
  for (const row of preparedBatch.batch.results) {
    if (row.outcome !== "created" || !row.taskId) continue;
    const opId = preparedBatch.batch.rowOpIds[row.index];
    if (!opId) continue;
    const record = state.productions.find(item => item.reservations?.[opId] || item.operations?.[opId]);
    const reservation = record?.reservations?.[opId];
    if (!record || !reservation) continue;
    capacityByIndex.set(row.index, {
      opId, slot: reservation.slot ?? "", contentVersion: reservation.contentVersion,
      productionId: record.productionId, rootProductionId: record.rootProductionId ?? record.productionId,
      ...(record.branchId ? { branchId: record.branchId } : {}),
    });
  }
  return capacityByIndex;
}

type ToolBatchOptions = { origin: "tool"; sessionFile?: string; perRowForce: (boolean | undefined)[]; batchId?: string; force?: boolean; beforeSubmit?: () => void };

/**
 * ACT: Agent 工具批次的稳定身份只在这里构造一次；预算前只读重放探测与预算后登记/提交共用同一份，
 * 不允许两套批次指纹/opId/内容版本口径。
 */
async function buildToolBatchContext(cwd: string, sessionFile: string | undefined, mediaType: "image" | "video", prepared: PreparedMediaGeneration[], options: ToolBatchOptions) {
  const productionFile = productionSessionFileFor(sessionFile);
  const control = getMediaToolControl();
  // ACT: 批次指纹只含登记时已确定、可重放复现的身份；制作 ID 是提交时预留的派生身份，不进指纹。
  // 任务行仍使用逐行预留命中的精确身份（perRowIdentity）。
  const taskIdentity = await generationTaskIdentity(cwd, sessionFile, undefined);
  const { productionId: _identityProductionId, rootProductionId: _identityRootProductionId, ...fingerprintIdentity } = taskIdentity;
  // ACT: 不变量——逐行内容版本只算一次，贯穿批次指纹→缓存查询→预留→operation→SQLite→回执。
  const contentVersions: (string | undefined)[] = new Array(prepared.length).fill(undefined);
  for (const [index, item] of prepared.entries()) {
    if (item.force) continue;
    contentVersions[index] = await mediaRequestContentVersion(cwd, mediaType, item.resolved);
  }
  const batchId = options.batchId ?? toolMediaBatchId(mediaType, sessionFile, prepared, options);
  // ACT: 逐行稳定 opId 按完整原始行派生；容量预留、制作操作、任务行与批次指纹共用同一组值。
  const allOpIds = productionFile
    ? prepared.map((item, index) => generationCapacityOpId(productionFile, mediaType, mediaGenerationSlot({ control, request: item.resolved, mediaType, targetNodeId: undefined }), item.resolved, undefined, index))
    : undefined;
  const batchOptions: MediaTaskBatchSubmitOptions = {
    ...options,
    batchId,
    perRowForce: prepared.map((_, index) => options.perRowForce[index] ?? options.force),
    ...(allOpIds ? { perRowOpIds: allOpIds } : {}),
    perRowContentVersion: contentVersions,
    perRowFingerprintIdentity: prepared.map(item => ({
      ...(typeof item.resolved.qualitySlotKey === "string" && item.resolved.qualitySlotKey.trim() ? { slot: item.resolved.qualitySlotKey.trim() } : {}),
      ...(control?.branchId ? { branchId: control.branchId } : {}),
    })),
    identity: fingerprintIdentity,
  };
  return { batchId, batchOptions, contentVersions, allOpIds, productionFile, taskIdentity };
}

/**
 * ACT: 预算估算/确认之前的只读重放检查。
 * 只有无账本或半批次返回 undefined（确实需要新提交）；已提交按原行返回、blocked/failed 抛原错误、
 * 同 ID 改参数/归属/顺序/force 抛 409；均不触发预算确认、不新建任务、不新增预留。
 */
async function readToolBatchReplay(cwd: string, sessionFile: string | undefined, mediaType: "image" | "video", prepared: PreparedMediaGeneration[], options: ToolBatchOptions) {
  // ACT: 上下文构建必须调用（结果用于批次指纹）；本函数只用 batchOptions 查重放。
  const { batchOptions } = await buildToolBatchContext(cwd, sessionFile, mediaType, prepared, options);
  const replayed = readCompletedMediaTaskBatch(cwd, mediaType, prepared.map(item => item.resolved), batchOptions);
  if (!replayed) return undefined;
  const capacity: (GenerationCapacity | undefined)[] = new Array(prepared.length).fill(undefined);
  const ledger = getMediaTaskBatch(cwd, replayed.batchId);
  if (ledger) {
    const restored = await replayBatchCapacity(cwd, sessionFile, { batch: { rowOpIds: ledger.rowOpIds, results: ledger.results } });
    for (const [index, item] of restored) capacity[index] = item;
  }
  return { batchId: replayed.batchId, submissions: replayed.submissions, capacity, blockedIndexes: replayed.blockedIndexes };
}

/**
 * 批量：与节点 /batch 共用同一批次账本入口（prepareMediaTaskBatch + submitMediaTaskBatch）：
 * 完整原始行（含缓存命中行）先按顺序/归属/逐行 force/参数登记指纹，再逐行复用/缓存/新建；
 * 缓存行作为该批次一行保留原 task id + cacheHit，不建新单也不扣额；同批重放返回原行，同 ID 改行 409。
 */
export async function submitBatchWithOperations(
  cwd: string, sessionFile: string | undefined, mediaType: "image" | "video", prepared: PreparedMediaGeneration[],
  options: ToolBatchOptions,
  sendWarning?: (message: string, blockId: string) => void,
) {
  const { batchOptions, contentVersions, allOpIds, productionFile, taskIdentity } = await buildToolBatchContext(cwd, sessionFile, mediaType, prepared, options);
  // 1) 完整原始行先登记/比较批次账本；缓存命中与否都参与指纹，重放/改行在决定缓存之前返回原行或 409。
  const preparedBatch = prepareMediaTaskBatch(cwd, mediaType, prepared.map(item => item.resolved), batchOptions);
  const priorRows = new Map(preparedBatch.batch.results.map(row => [row.index, row]));
  const rowSubmission = (row: MediaTaskBatchRowResult) => row.outcome === "cacheHit"
    ? { id: row.taskId!, cacheHit: true as const, result: getMediaTask(row.taskId!)?.result ?? [] }
    : { id: row.taskId! };
  const submissions: ReturnType<typeof submitMediaTaskBatch>["submissions"] = new Array(prepared.length);
  const capacityByIndex: (GenerationCapacity | undefined)[] = new Array(prepared.length).fill(undefined);
  for (const index of prepared.keys()) {
    const row = priorRows.get(index);
    if (row?.taskId) submissions[index] = rowSubmission(row);
  }
  // 同批重放：账本已完成时按原行 ID 返回（缓存行带 cacheHit），零新任务、零预留、零制作操作。
  if (preparedBatch.batch.status === "submitted") {
    const blockedSet = new Set(preparedBatch.batch.results.filter(row => row.outcome === "blocked").map(row => row.index));
    for (const index of prepared.keys()) {
      if (!blockedSet.has(index) && !submissions[index]?.id) {
        throw Object.assign(new Error(`批次 ${preparedBatch.batchId} 第 ${index + 1} 行没有已登记任务，不能返回成功；请到任务中心核对批次账本`), {
          status: 409, code: "MEDIA_TASK_BATCH_ROW_MISSING", data: { code: "MEDIA_TASK_BATCH_ROW_MISSING", batchId: preparedBatch.batchId, index },
        });
      }
    }
    const restored = await replayBatchCapacity(cwd, sessionFile, preparedBatch);
    for (const [index, capacity] of restored) capacityByIndex[index] = capacity;
    const blocked = new Map(preparedBatch.batch.results
      .filter(row => row.outcome === "blocked")
      .map(row => [row.index, row.reason ?? "该行未提交"] as const));
    return {
      batchId: preparedBatch.batchId, submissions, capacity: capacityByIndex,
      blockedIndexes: [...blocked.keys()], blocked,
    };
  }
  // 2) 批次身份登记后逐行决定缓存；缓存行作为该批次一行保留原 task id + cacheHit，不建新单、不扣额。
  const cachedRows = new Map<number, { id: string; result: GeneratedMedia[] }>();
  for (const [index, item] of prepared.entries()) {
    if (submissions[index] || item.force) continue;
    const cached = findCachedMediaTaskResult(cwd, mediaType, item.resolved, contentVersions[index]);
    if (cached) cachedRows.set(index, cached);
  }
  const barrierRows = new Map<number, { code?: string; reason: string }>();
  for (const [index, item] of prepared.entries()) {
    if (submissions[index] || cachedRows.has(index)) continue;
    const decision = decideMediaTaskSubmission(cwd, mediaType, item.resolved, {
      force: item.force,
      ...(contentVersions[index] ? { contentVersion: contentVersions[index] } : {}),
      identity: taskIdentity,
    });
    if (decision.kind === "barrier") barrierRows.set(index, { code: decision.code, reason: mediaTaskBarrierError(decision).message });
  }
  const pendingIndices = prepared.flatMap((_, index) => submissions[index] || cachedRows.has(index) || barrierRows.has(index) ? [] : [index]);
  const pending = pendingIndices.map(index => prepared[index]!);
  // 3) 只为要新建的行预留容量；缓存/已建单行不预留、不扣额。
  // ACT: 整批逐行按 1 个候选预留；任一行名额不足直接抛出，整批零提交。
  const reservedCapacity = pending.length
    ? await reserveGenerationCapacity(cwd, sessionFile, mediaType, pending, undefined, pendingIndices.map(index => contentVersions[index]), allOpIds ? pendingIndices.map(index => allOpIds[index]) : undefined)
    : [];
  // ACT: 预留判为 cacheHit 时提交前必须用同一 contentVersion 复核 SQLite 真实产物；
  // 缓存失效/产物缺失时重新取得真实额度（不得以 0 尝试额度生成），缓存仍有效则退回缓存行。
  const submitIndices: number[] = [];
  try {
    for (const [index, item] of reservedCapacity.entries()) {
      const originalIndex = pendingIndices[index]!;
      if (item.cacheHit) {
        const rechecked = pending[index]!.force ? null : findCachedMediaTaskResult(cwd, mediaType, pending[index]!.resolved, item.contentVersion);
        if (rechecked) {
          cachedRows.set(originalIndex, rechecked);
          await resolveGenerationCapacity(cwd, sessionFile, item, "cacheHit");
          continue;
        }
        // ACT: 重新取额失败时释放本批预留；成功则用返回的精确身份继续提交。
        const reacquired = await reacquireProductionCapacity(cwd, productionFile!, { opId: item.opId, reason: "batch:cacheRevalidatedMissing" });
        Object.assign(item, {
          cacheHit: false,
          productionId: reacquired.productionId,
          rootProductionId: reacquired.rootProductionId,
          branchId: reacquired.branchId,
        });
      }
      submitIndices.push(index);
    }
  } catch (error) {
    // ACT: 核对循环失败必须释放本批所有未提交预留，避免缓存失效场景整批泄漏占额。
    for (const item of reservedCapacity) await resolveGenerationCapacity(cwd, sessionFile, item, "notExecuted");
    throw error;
  }
  const activeIndices = submitIndices.map(index => pendingIndices[index]!);
  const activePending = submitIndices.map(index => pending[index]!);
  const activeCapacity = submitIndices.map(index => reservedCapacity[index]!);
  const capacityByOriginalIndex = new Map<number, GenerationCapacity>();
  activeIndices.forEach((originalIndex, subsetIndex) => capacityByOriginalIndex.set(originalIndex, activeCapacity[subsetIndex]!));
  // ACT: 不变量——预留后、登记 operation/建单前复核引用内容仍对应同一 contentVersion；
  // 不一致说明准入与提交之间引用素材被替换，禁止用旧 hash 登记新内容：释放本批预留并拒绝。
  try {
    await assertContentVersionUnchanged(cwd, mediaType, activePending.map((item, index) => ({
      resolved: item.resolved,
      contentVersion: contentVersions[activeIndices[index]!],
    })));
  } catch (error) {
    for (const item of activeCapacity) await resolveGenerationCapacity(cwd, sessionFile, item, "notExecuted");
    throw error;
  }
  const operationIds: (string | undefined)[] = [];
  try {
    for (const [index, item] of activePending.entries()) operationIds.push(await beginGenerationOperation(cwd, sessionFile, mediaType, item, undefined, sendWarning, activeCapacity[index]));
  } catch (error) {
    // ACT: 操作登记写失败在提交前中止，整批按明确未执行释放容量预留，零提交。
    for (const item of activeCapacity) await resolveGenerationCapacity(cwd, sessionFile, item, "notExecuted");
    throw error;
  }
  // 4) 完整原始行一次提交：缓存/已建单行作为批次确定结果，其余行在账本身份下建单。
  const perRowCached = new Array<{ id: string; result: GeneratedMedia[] } | undefined>(prepared.length);
  for (const [index, cached] of cachedRows) perRowCached[index] = cached;
  const perRowBlocked = prepared.map((_, index) => barrierRows.get(index));
  const perRowIdentity = prepared.map((item, index) => {
    const capacity = capacityByOriginalIndex.get(index);
    return {
      ...(typeof item.resolved.qualitySlotKey === "string" && item.resolved.qualitySlotKey.trim() ? { slot: item.resolved.qualitySlotKey.trim() } : {}),
      ...(capacity?.productionId ? { productionId: capacity.productionId } : {}),
      ...(capacity?.rootProductionId ? { rootProductionId: capacity.rootProductionId } : {}),
      ...(capacity?.branchId ? { branchId: capacity.branchId } : {}),
    };
  });
  let batch: ReturnType<typeof submitMediaTaskBatch>;
  try {
    batch = submitMediaTaskBatch(cwd, mediaType, prepared.map(item => item.resolved), {
      ...batchOptions,
      perRowIdentity,
      ...(perRowCached.some(Boolean) ? { perRowCached } : {}),
      ...(perRowBlocked.some(Boolean) ? { perRowBlocked } : {}),
    });
  } catch (error) {
    // ACT: 半批失败按 SQLite 已建行与行身份逐笔结算：已建出的订单保留归属与占额，交给终态回执结算；
    // 只有确实没建出任务行的行才按“明确未执行”释放。整批释放会在订单已发出/已计费时抹掉尝试与内容占额。
    const partial = (error ?? {}) as { mediaTaskBatchId?: unknown; mediaTaskBatchResults?: unknown };
    const partialResults = Array.isArray(partial.mediaTaskBatchResults)
      ? partial.mediaTaskBatchResults.filter((row): row is MediaTaskBatchRowResult => Boolean(row) && typeof row === "object" && typeof (row as { index?: unknown }).index === "number")
      : [];
    const createdByIndex = new Map<number, string>();
    for (const row of partialResults) {
      if (typeof row.taskId === "string" && row.taskId) createdByIndex.set(row.index, row.taskId);
    }
    for (const [subsetIndex, originalIndex] of activeIndices.entries()) {
      const item = activeCapacity[subsetIndex]!;
      const taskId = createdByIndex.get(originalIndex);
      if (taskId) {
        await bindGenerationOperation(cwd, sessionFile, operationIds[subsetIndex], taskId).catch(bindError => {
          console.warn("[agent] 半批失败后补齐任务关联失败，保留预留交给终态回执结算：", bindError);
        });
        continue;
      }
      await markGenerationOperationFailed(cwd, sessionFile, operationIds[subsetIndex], error);
      await resolveGenerationCapacity(cwd, sessionFile, item, "notExecuted");
    }
    throw error;
  }
  // ACT: 建单后补齐任务关联失败时任务已在途，保留预留交给终态回执结算；只标记失败并抛出。
  try {
    for (const [subsetIndex, originalIndex] of activeIndices.entries()) {
      await bindGenerationOperation(cwd, sessionFile, operationIds[subsetIndex], batch.submissions[originalIndex]!.id);
    }
  } catch (error) {
    for (const operationId of operationIds) await markGenerationOperationFailed(cwd, sessionFile, operationId, error);
    throw error;
  }
  // 5) 结果按完整原始行对齐：缓存/已建单行来自批次账本，新建行来自本次提交；容量只挂真实预留行。
  const blockedIndexes = new Set<number>([...barrierRows.keys(), ...batch.blockedIndexes]);
  for (const index of prepared.keys()) {
    if (blockedIndexes.has(index)) continue;
    const submission = batch.submissions[index];
    if (!submission?.id) {
      throw Object.assign(new Error(`批次 ${batch.batchId} 第 ${index + 1} 行没有任务 id，本次不能返回成功；请到任务中心核对批次账本`), {
        status: 500, code: "MEDIA_TASK_BATCH_ROW_MISSING", data: { code: "MEDIA_TASK_BATCH_ROW_MISSING", batchId: batch.batchId, index },
      });
    }
    submissions[index] = submission;
  }
  activeIndices.forEach((originalIndex, subsetIndex) => { capacityByIndex[originalIndex] = activeCapacity[subsetIndex]; });
  const blocked = new Map((getMediaTaskBatch(cwd, batch.batchId)?.results ?? [])
    .filter(row => row.outcome === "blocked")
    .map(row => [row.index, row.reason ?? "该行未提交"] as const));
  return { batchId: batch.batchId, submissions, capacity: capacityByIndex, blockedIndexes: [...blockedIndexes], blocked };
}

// ACT: 旧策略的工具调用如果在用户新输入之后才走到提交点，必须退回给主 Agent 重新评估；
// 不提交供应商任务，也不伪造已提交结果。
function pendingInputBlock(estimateId: string, totalQuantity: number): MediaGenerationBlocked {
  return {
    blocked: true, estimateId, reason: "newInputPending", totalQuantity,
    hint: "检测到尚未处理的最新用户输入，本批没有提交任何媒体生成任务。请先读取并评估最新输入，确认分镜、Prompt、参考素材、画幅或模型参数是否需要调整，再重新确认并调用。",
  };
}

/** ACT: 自动授权只属于产生它的 run 与控制代次；关闭无人值守后按明确阻断返回，不冒充用户拒绝。 */
function autoDecisionRevoked(decision: BudgetDecision | undefined) {
  return decision?.by === "auto" && !isMediaAutoAuthorizationCurrent(decision);
}

function unattendedCancelledBlock(estimateId: string, totalQuantity: number): MediaGenerationBlocked {
  return {
    blocked: true, estimateId, reason: "unattendedCancelled", totalQuantity,
    hint: "用户在提交前关闭了无人值守，旧自动授权已作废；本批没有调用供应商，也没有创建 pending/running/unknown 付费任务。这不是用户拒绝生成；请回到人工确认模式，重新确认后再提交。",
  };
}

/**
 * ACT: 任务真正出队发往供应商前（并发槽/429 退避之后）再次复核实时授权与新输入。
 * 排队等待期间用户可能关闭无人值守或插话；只在建队列前检查会让已排队任务继续开单。
 */
function submissionAuthorizationGuard(requests: readonly MediaGenerationRequest[]) {
  return async () => {
    const control = getMediaToolControl();
    if (!control) return;
    if (hasPendingMediaInput()) {
      throw Object.assign(new Error("检测到尚未处理的最新用户输入，已排队任务未发往供应商"), { code: "MEDIA_TASK_AUTHORIZATION_REVOKED" });
    }
    for (const request of requests) {
      if (request.unattendedRunId !== undefined && !isMediaAutoAuthorizationCurrent(request)) {
        throw Object.assign(new Error("无人值守授权已关闭/换代，已排队任务未发往供应商"), { code: "MEDIA_TASK_AUTHORIZATION_REVOKED" });
      }
      if (request.productAuthorizationRunId !== undefined && !isMediaAutoAuthorizationCurrent({
        unattendedRunId: request.productAuthorizationRunId,
        unattendedControlRevision: request.productAuthorizationControlRevision,
      })) {
        throw Object.assign(new Error("产品参考自动授权已关闭/换代，已排队任务未发往供应商"), { code: "MEDIA_TASK_AUTHORIZATION_REVOKED" });
      }
    }
  };
}

/**
 * ACT: 无人值守工具调用在无预算确认的直提路径上，提交前仍需复核 run 与控制代次。
 * 产品参考等 auto 合同已经形成时，关闭无人值守后不得继续付费提交；人工确认路径由 decision.by 决定。
 */
function unattendedRequestRevoked(request: Pick<MediaGenerationRequest, "unattendedRunId" | "unattendedControlRevision">) {
  return request.unattendedRunId !== undefined && !isMediaAutoAuthorizationCurrent(request);
}

/**
 * ACT: 产品参考 auto 选择在最终提交前仍须属于当前无人值守 run/控制代次。
 * 即使预算已由用户重新确认，关闭/重开无人值守或收到新输入后也不得复用旧参考选择。
 */
function productAuthorizationRevoked(request: Pick<MediaGenerationRequest, "productAuthorizationRunId" | "productAuthorizationControlRevision">) {
  return request.productAuthorizationRunId !== undefined && !isMediaAutoAuthorizationCurrent({
    unattendedRunId: request.productAuthorizationRunId,
    unattendedControlRevision: request.productAuthorizationControlRevision,
  });
}

function productAuthorizationBlock(estimateId: string, totalQuantity: number): MediaGenerationBlocked {
  return {
    blocked: true, estimateId, reason: "productAuthorizationStale", totalQuantity,
    hint: "产品参考的自动选择来自已关闭或已换代的无人值守 run，已作废；本批没有调用供应商，也没有创建 pending/running/unknown 付费任务。这不是用户拒绝生成；请重新确认产品外观（使用参考图或接受通用示意外观）后再提交。",
  };
}

/** 同一 shot 的首帧图/视频/多产出/分支必须各自成槽；槽身份由服务端统一计算，主 Agent 不能自选。 */
function mediaGenerationIdentity(input: {
  control: AgentRunControl | undefined;
  request: MediaGenerationRequest & { providerId?: string; modelId?: string };
  mediaType: "image" | "video";
  outputIndex?: number;
  targetNodeId?: string;
}) {
  return {
    branchId: input.control?.branchId,
    shotId: input.request.shotId,
    targetNodeId: input.targetNodeId ?? (typeof (input.request as unknown as { targetNodeId?: unknown }).targetNodeId === "string" ? (input.request as unknown as { targetNodeId: string }).targetNodeId : undefined),
    purpose: input.request.purpose,
    mediaType: input.mediaType,
    outputIndex: input.outputIndex,
    providerId: input.request.providerId,
    modelId: input.request.modelId,
    references: mediaRequestReferences(input.request),
    subjectIds: mediaRequestSubjectIds(input.request),
    assetId: input.request.assetId,
    characterId: input.request.characterId,
    view: input.request.view,
    frameRole: mediaRequestFrameRole(input.request),
    ...(input.request.qualitySlotKey ? { assetKey: input.request.qualitySlotKey } : {}),
  };
}

function mediaGenerationSlot(input: Parameters<typeof mediaGenerationIdentity>[0]) {
  return mediaAssetSlot(mediaGenerationIdentity(input));
}

function assertStableAssetIdentity(request: MediaGenerationRequest, mediaType: "image" | "video", targetNodeId: string | undefined) {
  if (request.shotId?.trim() || targetNodeId?.trim()) return;
  if (request.purpose === "characterMaster") {
    if (!request.characterId?.trim()) {
      throw new Error("没有镜头或目标节点的角色母版必须提供 characterId，否则不同角色会共享同一版本槽；本次没有提交付费任务");
    }
    if (request.view === undefined) request.view = "front";
    if (request.view !== "front") {
      throw new Error("角色母版只生成单人正面图；请使用 view=front，不要生成侧面或背面视图；本次没有提交付费任务");
    }
    return;
  }
  if (!request.assetId?.trim()) {
    throw new Error(`没有镜头或目标节点的${mediaType === "image" ? "图片" : "视频"}素材必须提供稳定 assetId；不能用 Prompt 或路径代替素材身份，本次没有提交付费任务`);
  }
}

/**
 * 提交前把稳定槽锚写进请求快照（不含 Prompt 正文与产物路径）：
 * 无 shotId/targetNodeId 的受支持入口（characterMaster/asset）重生成必须落在同一槽。
 */
function prepareGenerationSlotIdentity(control: AgentRunControl | undefined, request: MediaGenerationRequest & { providerId?: string; modelId?: string }, mediaType: "image" | "video", targetNodeId: string | undefined) {
  assertStableAssetIdentity(request, mediaType, targetNodeId);
  if (request.qualitySlotKey) return;
  request.qualitySlotKey = mediaSlotAnchorKey({
    branchId: control?.branchId,
    shotId: request.shotId,
    targetNodeId: targetNodeId ?? (typeof (request as unknown as { targetNodeId?: unknown }).targetNodeId === "string" ? (request as unknown as { targetNodeId: string }).targetNodeId : undefined),
    purpose: request.purpose,
    mediaType,
    providerId: request.providerId,
    modelId: request.modelId,
    references: mediaRequestReferences(request),
    subjectIds: mediaRequestSubjectIds(request),
    assetId: request.assetId,
    characterId: request.characterId,
    view: request.view,
    frameRole: mediaRequestFrameRole(request),
  });
}

/**
 * 达到 10 轮上限并已选中最佳候选的槽，不再自动重生成（避免继续付费、也避免绕过正式选中的最佳版本）。
 * ACT: 模型可自行传 force，因此 force 不能绕过上限；只有用户明确的新制作要求才能另走人工路径。
 */
async function assertGenerationSlotOpen(cwd: string, sessionFile: string | undefined, input: {
  control: AgentRunControl | undefined;
  request: MediaGenerationRequest & { providerId?: string; modelId?: string };
  mediaType: "image" | "video";
  targetNodeId?: string;
}) {
  const productionFile = productionSessionFileFor(sessionFile);
  if (!productionFile) return;
  const slot = mediaGenerationSlot({
    control: input.control,
    request: input.request,
    mediaType: input.mediaType,
    targetNodeId: input.targetNodeId,
  });
  await assertSlotRegenerationAllowed(cwd, productionFile, {
    slot,
    scope: { goal: input.control?.goal, canvasId: input.control?.canvasId, branchId: input.control?.branchId, ...(input.control?.preferenceRevision !== undefined ? { preferenceVersion: input.control.preferenceRevision } : {}) },
  });
}

/** 真实制作结算：认领完成回执、登记候选并返回实际产物；不再构造质检正文。 */
async function settleGeneratedMedia(
  cwd: string, mediaType: "image" | "video", media: GeneratedMedia[],
  taskId: string, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void,
) {
  const control = getMediaToolControl();
  // ACT: 成功产物统一走终态回执结算（claim → 写制作记录 → confirm），不再直接 registerProductionAsset；
  // 制作记录写成功后才更新内存槽位并确认消费，写失败只回退认领，交给服务端回执补登记候选。
  let settledAssets: Awaited<ReturnType<typeof recordMediaTaskSettlement>>["assets"] = [];
  if (sessionFile && taskId) {
    const claim = claimMediaTaskCompletions(cwd, { sessionFile, consumer: "agentTool", taskIds: [taskId] });
    const completion = claim.completions.find(item => item.taskId === taskId);
    const settlementVersion = completion?.settlementVersion ?? getMediaTaskCompletionVersion(taskId) ?? 1;
    try {
      // ACT: 制作结算写根会话记录；任务行仍按子会话路由回执。
      const settlement = await recordMediaTaskSettlement(cwd, productionSessionFileFor(sessionFile)!, {
        taskId, workspace: cwd, mediaType, status: "succeeded", origin: "tool",
        result: media, resultPaths: media.map(asset => asset.path), settlementVersion,
      });
      settledAssets = settlement.assets;
      if (claim.completions.length) confirmMediaTaskClaims(cwd, claim.token, [taskId]);
    } catch (error) {
      if (claim.completions.length) releaseMediaTaskClaims(cwd, claim.token, [taskId]);
      sendWarning?.(`制作记录写入失败（候选素材）：${error instanceof Error ? error.message : String(error)}；本次生成结果仍可用，但重启后可能无法恢复待质检状态。`, "production:asset-write");
    }
  }
  // ACT: 槽位映射以制作记录实际登记的候选为准，未登记（无会话/写失败）的产物不冒充待质检候选。
  for (const asset of settledAssets) {
    // 素材独立审查已关闭：登记即通过采用的候选不计入待质检。
    if (asset.status !== "pendingQuality") continue;
    const assetId = qualityAssetId(asset.path);
    control?.qualityPending.add(assetId);
    control?.qualitySlots.set(asset.slot, assetId);
    control?.qualityAssetSlots.set(assetId, asset.slot);
    if (asset.taskId) control?.qualityTaskIds.set(assetId, asset.taskId);
  }
  void mediaType;
  return {
    taskId,
    assets: media.map(asset => {
      const settled = settledAssets.find(item => item.path === asset.path);
      return { ...asset, ...(settled?.slot ? { slot: settled.slot } : {}) };
    }),
  };
}

/**
 * ACT: 提交前的缓存预检（服务端 contentVersion + SQLite 真实成功结果 + 产物文件存在）。
 * 命中直接返回原产物：零新任务行、零供应商调用、零额度；force 明确要求重生成，不参与缓存。
 */
async function cachedMediaGeneration(cwd: string, mediaType: "image" | "video", prepared: PreparedMediaGeneration, contentVersion: string | undefined) {
  if (prepared.force) return undefined;
  const cached = findCachedMediaTaskResult(cwd, mediaType, prepared.resolved, contentVersion);
  return cached ? { contentVersion, ...cached } : undefined;
}

/**
 * ACT: 缓存命中时在当前制作记录里幂等关联候选/质量证据（不新建任务行、不扣生成额度）；
 * 无精确制作归属（手动画布节点/无会话归属）时跳过，不猜测归属。
 */
async function attachCachedCandidates(cwd: string, sessionFile: string | undefined, mediaType: "image" | "video", cached: { id: string; result: GeneratedMedia[] }, request: MediaGenerationRequest) {
  // ACT: 候选关联只按产物与制作归属；媒体类型参数保留以维持调用形状。
  void mediaType;
  const linked: { path: string; slot?: string }[] = [];
  const productionFile = productionSessionFileFor(sessionFile);
  if (!productionFile) return linked;
  const identity = await readProductionIdentity(cwd, productionFile).catch(() => undefined);
  if (!identity) return linked;
  for (const asset of cached.result) {
    if (typeof asset?.path !== "string" || !asset.path) continue;
    const registered = await linkCachedMediaCandidate(cwd, productionFile, {
      productionId: identity.productionId,
      ...(identity.branchId ? { branchId: identity.branchId } : {}),
      path: asset.path,
      mediaType: asset.mediaType,
      origin: "tool",
      taskId: cached.id,
      request,
    }).catch(error => { console.warn("[agent] 缓存命中候选关联失败（不影响本次返回）：", error); return undefined; });
    if (registered) linked.push({ path: registered.asset.path, ...(registered.asset.slot ? { slot: registered.asset.slot } : {}) });
  }
  return linked;
}

async function generateWithPersistentTask(cwd: string, mediaType: "image" | "video", request: MediaGenerationInput, signal?: AbortSignal, question?: QuestionContext, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void, canvas?: CanvasContext): Promise<MediaGenerationOutcome> {
  // ACT: 目标节点必须在任何预算估算/供应商提交前确定，最终落点复用同一 nodeId；自动写回的目标同步写进请求快照。
  const { targetNodeId, request: targetedRequest } = await resolveGenerationTarget(canvas, mediaType, request, signal, cwd);
  const reservationOwner = getMediaToolCallId();
  if (targetNodeId && canvas && reservationOwner && !reserveGenerationNode(canvas.id, targetNodeId, reservationOwner)) {
    throw new Error(`生成节点 ${targetNodeId} 已被另一个运行中的任务预留，不能同时复用；本次没有提交付费任务，请等待对方落点完成`);
  }
  const prepared = await prepareMediaGeneration(cwd, mediaType, targetedRequest);
  // ACT: 提交前把稳定槽锚写进请求快照；无 shot 的 characterMaster/asset 重生成才能落在同一槽。
  prepareGenerationSlotIdentity(getMediaToolControl(), prepared.resolved, mediaType, targetNodeId);
  // ACT: 到达 10 轮上限并已正式选中最佳的槽不再自动重生成；在提交前（计费前）拦下，避免继续烧钱。
  await assertGenerationSlotOpen(cwd, sessionFile, { control: getMediaToolControl(), request: prepared.resolved, mediaType, targetNodeId });
  // ACT: 剧情镜头必须让用户看到最终 Prompt 再计费；条数未超限也不能绕过这两张确认卡。
  const requiresPromptConfirmation = prepared.resolved.purpose === "narrativeShot";
  await markContextIrTargets(cwd, mediaType, [prepared], signal);
  const gate = await withMediaBudgetLock(cwd, async () => {
    // ACT: 重新估算必须在锁内，批量并行的 N 个工具调用才能看到彼此刚建的在途任务行。
    const estimate = await estimateMediaBudget(cwd, [prepared.line]);
    if (!requiresPromptConfirmation && !estimate.overProjectCount && !estimate.overShotIds.length) {
      if (hasPendingMediaInput()) return { estimate, pendingInput: true };
      if (unattendedRequestRevoked(prepared.resolved) || productAuthorizationRevoked(prepared.resolved)) return { estimate, autoRevoked: true };
      // ACT: 不变量——本行 contentVersion 只计算一次，后续缓存查询/预留/operation/SQLite/回执全部复用。
      const contentVersion = prepared.force ? undefined : await mediaRequestContentVersion(cwd, mediaType, prepared.resolved);
      // ACT: 先查已知缓存；命中直接返回原产物（零新任务行/零供应商/零额度），未命中才预留。
      const prechecked = await cachedMediaGeneration(cwd, mediaType, prepared, contentVersion);
      if (prechecked) return { estimate, cached: prechecked };
      // ACT: 名额不足在这里抛 409，直接中止且零提交；预留与下面的操作/建单共用同一 opId。
      const capacity = (await reserveGenerationCapacity(cwd, sessionFile, mediaType, [prepared], targetNodeId, [contentVersion]))[0];
      // ACT: 预留判为 cacheHit 时，提交前必须用同一 contentVersion 复核 SQLite 真实产物；
      // 缓存失效/产物缺失时重新取得真实额度（不得以 0 尝试额度生成）。
      if (capacity?.cacheHit) {
        const rechecked = findCachedMediaTaskResult(cwd, mediaType, prepared.resolved, capacity.contentVersion);
        if (rechecked) {
          await resolveGenerationCapacity(cwd, sessionFile, capacity, "cacheHit");
          return { estimate, cached: rechecked };
        }
        // ACT: 缓存失效必须重新取得真实额度；失败时释放本次未提交预留（不泄漏占额），
        // 成功后用 reacquire 返回的精确身份继续 begin/任务行。
        let reacquired;
        try {
          reacquired = await reacquireProductionCapacity(cwd, productionSessionFileFor(sessionFile)!, { opId: capacity.opId, reason: "cacheRevalidatedMissing" });
        } catch (error) {
          await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
          throw error;
        }
        Object.assign(capacity, {
          cacheHit: false,
          productionId: reacquired.productionId,
          rootProductionId: reacquired.rootProductionId,
          branchId: reacquired.branchId,
        });
      }
      // ACT: 不变量——提交前复核引用内容仍对应同一 contentVersion；变化则释放预留并拒绝，不登记新内容。
      try {
        await assertContentVersionUnchanged(cwd, mediaType, [{ resolved: prepared.resolved, contentVersion }]);
      } catch (error) {
        await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
        throw error;
      }
      // ACT: 操作登记写失败必须在付费提交前中止并按明确未执行释放预留，不能 warning 后继续。
      let operationId: string | undefined;
      try {
        operationId = await beginGenerationOperation(cwd, sessionFile, mediaType, prepared, targetNodeId, sendWarning, capacity);
      } catch (error) {
        await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
        throw error;
      }
      let submission;
      try {
        submission = submitMediaTask(cwd, mediaType, prepared.resolved, {
          origin: "tool", sessionFile, ...(prepared.force ? { force: true } : {}),
          identity: await generationTaskIdentity(cwd, sessionFile, operationId, undefined, prepared.resolved, capacity),
          ...(contentVersion ? { contentVersion } : {}),
          beforeSubmit: submissionAuthorizationGuard([prepared.resolved]),
        });
      } catch (error) {
        await markGenerationOperationFailed(cwd, sessionFile, operationId, error);
        // 建任务前失败（参数/授权/屏障/重复冲突）属明确未执行：同时释放尝试与内容预留。
        await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
        throw error;
      }
      // ACT: 建单后任务关联失败时任务已在途，保留预留交给终态回执结算，只把错误抛给宿主。
      await bindGenerationOperation(cwd, sessionFile, operationId, submission.id);
      return { estimate, submission, capacity };
    }
    return { estimate };
  });
  if ("pendingInput" in gate) return pendingInputBlock(gate.estimate.estimateId, gate.estimate.totalQuantity);
  if ("autoRevoked" in gate) return unattendedCancelledBlock(gate.estimate.estimateId, gate.estimate.totalQuantity);
  // ACT: 已知缓存命中直接返回原产物，不进入操作/建单/结算链路。
  if ("cached" in gate && gate.cached) {
    await attachCachedCandidates(cwd, sessionFile, mediaType, gate.cached, prepared.resolved);
    return {
      taskId: gate.cached.id,
      status: "succeeded" as const,
      assets: gate.cached.result.map(asset => ({ ...asset, cacheHit: true })),
      request: prepared.resolved,
      ...adjustmentReceipt(prepared.adjustments),
      cacheHit: true,
    };
  }
  if (gate.submission) {
    const contextIr = contextIrReceipt(prepared.contextIr);
    const media = await settleReservedSubmission(cwd, sessionFile, gate.submission, gate.capacity, signal, mediaType === "image" ? imageForegroundWaitMs : undefined);
    if ("pending" in media) return { taskId: media.taskId, status: "running" as const, pending: true as const, request: prepared.resolved, ...adjustmentReceipt(prepared.adjustments), ...(contextIr ? { contextIr } : {}) };
    recordRunVideoTargetRatio(mediaType, media.length ? [{ ratio: prepared.resolved.ratio, controlRevision: prepared.resolved.unattendedControlRevision }] : []);
    const settled = await settleGeneratedMedia(cwd, mediaType, media, gate.submission.id, sessionFile, sendWarning);
    return {
      ...settled, status: "succeeded" as const, request: prepared.resolved,
      ...adjustmentReceipt(prepared.adjustments),
      ...(contextIr ? { contextIr } : {}),
    };
  }
  let pendingEstimate = gate.estimate;
  let contextIrSummary = "";
  if (requiresPromptConfirmation) {
    // ACT: 项目/单镜超限时先走预算门，不能先花掉独立的 ContextIR 费用；无人值守超限也必须先被同一道门挡住。
    if (pendingEstimate.overProjectCount || pendingEstimate.overShotIds.length) {
      const gated = await confirmMediaBudget(cwd, pendingEstimate, signal, question, sendWarning, [prepared]);
      if (gated.blocked) return gated.blocked;
      // ACT: 超限确认被拒绝/skipped 时不能继续执行 ContextIR（它会先按 token 计费）；提前门必须直接返回。
      if (gated.decision && gated.decision.action !== "proceed") {
        return { blocked: true, estimateId: pendingEstimate.estimateId, reason: "confirmationRejected", totalQuantity: pendingEstimate.totalQuantity };
      }
    }
    // ACT: ContextIR 是独立计费的供应商调用；同参数已发出但未对账时先挡下，避免先花 token 费再被屏障拒绝。
    assertMediaTasksSubmittable(cwd, mediaType, [prepared.resolved], {
      force: prepared.force,
      identity: await generationTaskIdentity(cwd, sessionFile, undefined, undefined, prepared.resolved),
    });
    const authorizationBlocked = await authorizeContextIr([prepared], pendingEstimate, signal, question, sendWarning);
    if (authorizationBlocked) return authorizationBlocked;
    const enhancementBlocked = await applyContextIr(cwd, [prepared], pendingEstimate, signal, sendWarning);
    if (enhancementBlocked) return enhancementBlocked;
    // ACT: 第二次确认前锁定正文并重算哈希；确认卡、预算行、任务快照和提交请求使用同一份 resolved。
    lockNarrativePrompt(prepared);
    pendingEstimate = await estimateMediaBudget(cwd, [prepared.line]);
    contextIrSummary = contextIrNote([prepared]);
  }
  // ACT: 授权必须绑定真实引用内容。确认前先记下内容版本，确认返回后重算比对；
  // 否则用户确认期间被替换的参考图会以“新内容”通过旧批准（授权后再算只会和自身比较）。
  const authorizedContentVersion = await mediaRequestContentVersion(cwd, mediaType, prepared.resolved);
  const confirmation = await confirmMediaBudget(cwd, pendingEstimate, signal, question, sendWarning, [prepared], contextIrSummary);
  if (confirmation.blocked) return confirmation.blocked;
  const decision = confirmation.decision!;
  // ACT: 最终 Prompt 确认之后先看新输入，再复核 auto 授权；关闭无人值守后不得继续付费提交。
  if (hasPendingMediaInput()) return pendingInputBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
  if (autoDecisionRevoked(decision)) {
    clearMediaBudgetDecision(cwd, pendingEstimate.estimateId);
    return unattendedCancelledBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
  }
  if (decision.action !== "proceed" || !isMediaBudgetApproved(cwd, pendingEstimate.estimateId, prepared.line, pendingEstimate.policy)) {
    return { blocked: true, estimateId: pendingEstimate.estimateId, reason: decision.action === "cancel" ? "confirmationRejected" : "shotNotApproved", totalQuantity: pendingEstimate.totalQuantity };
  }
  // ACT: 用户确认在锁外进行，放行后重新取锁并重算；确认期间账本或参数已变化时旧批准作废，
  // 必须重新走确认，口径与 generate.ts 的「当前或上一时间窗」一致。
  const outcome = await withMediaBudgetLock(cwd, async () => {
    const current = await estimateMediaBudget(cwd, [prepared.line]);
    if (current.estimateId !== pendingEstimate.estimateId
      && !(await isMediaBudgetEstimateCurrent(cwd, pendingEstimate.estimateId, current.lines))) {
      throw estimateStaleError(pendingEstimate.estimateId, current);
    }
    // ACT: 锁内重算会 await 读文件；重新取得锁之后、submitMediaTask 之前再复核一次。
    if (hasPendingMediaInput()) return { pendingInput: true as const };
    if (autoDecisionRevoked(decision)) return { autoRevoked: true as const };
    if (productAuthorizationRevoked(prepared.resolved)) return { productAuthorizationStale: true as const };
    // ACT: 不变量——本行 contentVersion 只计算一次，贯穿缓存/预留/operation/SQLite/回执。
    const currentContentVersion = await mediaRequestContentVersion(cwd, mediaType, prepared.resolved);
    if (authorizedContentVersion !== undefined && currentContentVersion !== authorizedContentVersion) {
      throw Object.assign(new Error("确认期间参考素材内容已变化，旧确认已失效；请重新确认后再生成，本次没有提交付费任务"), { code: "AGENT_MEDIA_CONTENT_VERSION_CHANGED", status: 409 });
    }
    const contentVersion = prepared.force ? undefined : currentContentVersion;
    // ACT: 先查已知缓存；命中直接返回原产物（零新任务行/零供应商/零额度），未命中才预留。
    const prechecked = await cachedMediaGeneration(cwd, mediaType, prepared, contentVersion);
    if (prechecked) return { cached: prechecked };
    // ACT: 名额不足直接抛 409，零提交；预留、操作与建单共用同一 opId。
    const capacity = (await reserveGenerationCapacity(cwd, sessionFile, mediaType, [prepared], targetNodeId, [contentVersion]))[0];
    // ACT: 预留判为 cacheHit 时提交前复核 SQLite 真实产物；失效则重新取额。
    if (capacity?.cacheHit) {
      const rechecked = findCachedMediaTaskResult(cwd, mediaType, prepared.resolved, capacity.contentVersion);
      if (rechecked) {
        await resolveGenerationCapacity(cwd, sessionFile, capacity, "cacheHit");
        return { cached: rechecked };
      }
      // ACT: 重新取额失败释放本次预留；成功后使用 reacquire 精确身份。
      let reacquired;
      try {
        reacquired = await reacquireProductionCapacity(cwd, productionSessionFileFor(sessionFile)!, { opId: capacity.opId, reason: "cacheRevalidatedMissing" });
      } catch (error) {
        await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
        throw error;
      }
      Object.assign(capacity, {
        cacheHit: false,
        productionId: reacquired.productionId,
        rootProductionId: reacquired.rootProductionId,
        branchId: reacquired.branchId,
      });
    }
    // ACT: 不变量——提交前复核引用内容仍对应同一 contentVersion；变化则释放预留并拒绝。
    try {
      await assertContentVersionUnchanged(cwd, mediaType, [{ resolved: prepared.resolved, contentVersion }]);
    } catch (error) {
      await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
      throw error;
    }
    // ACT: 操作登记写失败必须在付费提交前中止并按明确未执行释放预留。
    let operationId: string | undefined;
    try {
      operationId = await beginGenerationOperation(cwd, sessionFile, mediaType, prepared, targetNodeId, sendWarning, capacity);
    } catch (error) {
      await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
      throw error;
    }
    let submission;
    try {
      submission = submitMediaTask(cwd, mediaType, prepared.resolved, {
        origin: "tool", sessionFile, ...(prepared.force ? { force: true } : {}),
        identity: await generationTaskIdentity(cwd, sessionFile, operationId, undefined, prepared.resolved, capacity),
        ...(contentVersion ? { contentVersion } : {}),
        beforeSubmit: submissionAuthorizationGuard([prepared.resolved]),
      });
    } catch (error) {
      await markGenerationOperationFailed(cwd, sessionFile, operationId, error);
      await resolveGenerationCapacity(cwd, sessionFile, capacity, "notExecuted");
      throw error;
    }
    // ACT: 建单后任务关联失败时任务已在途，保留预留交给终态回执结算。
    await bindGenerationOperation(cwd, sessionFile, operationId, submission.id);
    return { submission, capacity };
  });
  if ("pendingInput" in outcome) return pendingInputBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
  if ("cached" in outcome && outcome.cached) {
    await attachCachedCandidates(cwd, sessionFile, mediaType, outcome.cached, prepared.resolved);
    return {
      taskId: outcome.cached.id,
      status: "succeeded" as const,
      assets: outcome.cached.result.map(asset => ({ ...asset, cacheHit: true })),
      request: prepared.resolved,
      ...adjustmentReceipt(prepared.adjustments),
      cacheHit: true,
    };
  }
  if ("autoRevoked" in outcome) {
    clearMediaBudgetDecision(cwd, pendingEstimate.estimateId);
    return unattendedCancelledBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
  }
  if ("productAuthorizationStale" in outcome) {
    clearMediaBudgetDecision(cwd, pendingEstimate.estimateId);
    return productAuthorizationBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
  }
  const submission = outcome.submission;
  const contextIr = contextIrReceipt(prepared.contextIr);
  const media = await settleReservedSubmission(cwd, sessionFile, submission, outcome.capacity, signal, mediaType === "image" ? imageForegroundWaitMs : undefined);
  if ("pending" in media) return { taskId: media.taskId, status: "running" as const, pending: true as const, request: prepared.resolved, ...adjustmentReceipt(prepared.adjustments), ...(contextIr ? { contextIr } : {}) };
  recordRunVideoTargetRatio(mediaType, media.length ? [{ ratio: prepared.resolved.ratio, controlRevision: prepared.resolved.unattendedControlRevision }] : []);
  const settled = await settleGeneratedMedia(cwd, mediaType, media, submission.id, sessionFile, sendWarning);
  return {
    ...settled, status: "succeeded" as const, request: prepared.resolved,
    ...adjustmentReceipt(prepared.adjustments),
    ...(contextIr ? { contextIr } : {}),
  };
}

/** Agent 批量工具：整批一次估算与确认，逐条提交并以 index 对回原始请求。 */
async function generateBatchWithPersistentTask(cwd: string, mediaType: "image" | "video", requests: MediaGenerationInput[], signal?: AbortSignal, question?: QuestionContext, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void, canvas?: CanvasContext): Promise<MediaBatchResult> {
  const prepared: PreparedMediaGeneration[] = [];
  const preparedTargets: (string | undefined)[] = [];
  const usedTargets = new Set<string>();
  for (const request of requests) {
    // ACT: 批量同样在付费提交前逐条解析目标节点；同一目标不能被两个请求同时占用。
    const { targetNodeId, request: targetedRequest } = await resolveGenerationTarget(canvas, mediaType, request, signal, cwd);
    if (targetNodeId) {
      if (usedTargets.has(targetNodeId)) {
        throw new Error(`批量中的多条请求同时指向生成节点 ${targetNodeId}；同一节点不能承载两个产物，本次没有提交任何付费任务`);
      }
      const reservationOwner = getMediaToolCallId();
      if (canvas && reservationOwner && !reserveGenerationNode(canvas.id, targetNodeId, reservationOwner)) {
        throw new Error(`生成节点 ${targetNodeId} 已被另一个运行中的任务预留，不能同时复用；本次没有提交任何付费任务`);
      }
      usedTargets.add(targetNodeId);
    }
    prepared.push(await prepareMediaGeneration(cwd, mediaType, targetedRequest));
    preparedTargets.push(targetNodeId);
  }
  for (const [index, item] of prepared.entries()) prepareGenerationSlotIdentity(getMediaToolControl(), item.resolved, mediaType, preparedTargets[index]);
  // ACT: 同一批次重放先查媒体账本，已提交/已拦截在预算估算与确认之前返回，不触发新的预算确认。
  // 只有无账本或半批次才继续进入预算门；缓存行按原行 ID + cacheHit 返回，blocked/failed 保留原错误。
  const replayed = await readToolBatchReplay(cwd, sessionFile, mediaType, prepared, {
    origin: "tool", sessionFile, perRowForce: prepared.map(item => item.force),
  });
  if (replayed) {
    const replayedSubmitted: SubmittedBatchItem[] = replayed.submissions.flatMap((submission, index) => submission ? [{
      index, id: submission.id,
      capacity: replayed.capacity[index],
      ...("cacheHit" in submission ? { cacheHit: true, result: submission.result } : {}),
    }] : []);
    const blocked = new Map((getMediaTaskBatch(cwd, replayed.batchId)?.results ?? []).filter(row => row.outcome === "blocked").map(row => [row.index, row.reason ?? "该行未提交"] as const));
    return settleBatchResults(cwd, sessionFile, mediaType, prepared, replayedSubmitted, signal, sendWarning, blocked);
  }
  // ACT: 预算估算/确认只统计将真正新建的行；缓存/复用行先判定，0 个新行时完全跳过预算门。
  const newPrepared: PreparedMediaGeneration[] = [];
  for (const item of prepared) {
    if (item.force) { newPrepared.push(item); continue; }
    const contentVersion = await mediaRequestContentVersion(cwd, mediaType, item.resolved);
    if (findCachedMediaTaskResult(cwd, mediaType, item.resolved, contentVersion)) continue;
    newPrepared.push(item);
  }
  // 局部订单屏障只限制对应行；把它们排除在 Prompt/ContextIR、预算和槽上限检查之外，稍后由批次逐行返回 blocked。
  // ACT: 按真实制作/分支身份判定：同制作同镜头 unknown 改 Prompt/模型/force 仍挡，其他制作与行不受影响。
  const taskIdentity = await generationTaskIdentity(cwd, sessionFile, undefined);
  for (let index = newPrepared.length - 1; index >= 0; index -= 1) {
    const item = newPrepared[index]!;
    const decision = decideMediaTaskSubmission(cwd, mediaType, item.resolved, { force: item.force, identity: taskIdentity });
    if (decision.kind === "barrier") newPrepared.splice(index, 1);
  }
  if (!newPrepared.length) {
    // 全缓存：账本仍需登记（缓存行是一行确定结果），但不进入预算估算/确认，也不触发任何新订单。
    const batch = await submitBatchWithOperations(cwd, sessionFile, mediaType, prepared, {
      origin: "tool", sessionFile, perRowForce: prepared.map(item => item.force),
      beforeSubmit: submissionAuthorizationGuard(prepared.map(item => item.resolved)),
    }, sendWarning);
    return settleBatchResults(cwd, sessionFile, mediaType, prepared, batch.submissions.flatMap((submission, index) => submission ? [{
      index, id: submission.id,
      capacity: batch.capacity[index],
      ...("cacheHit" in submission ? { cacheHit: true, result: submission.result } : {}),
    }] : []), signal, sendWarning, batch.blocked);
  }
  // ACT: 重放/纯缓存命中先于槽 10 轮上限守卫——只对真正要新建的行做上限/质量检查，
  // 极晚重放与已封顶槽的缓存命中都返回原结果；新生成的上限不允许被放宽。
  const newRowSet = new Set(newPrepared);
  for (const [index, item] of prepared.entries()) {
    if (!newRowSet.has(item)) continue;
    await assertGenerationSlotOpen(cwd, sessionFile, { control: getMediaToolControl(), request: item.resolved, mediaType, targetNodeId: preparedTargets[index] });
  }
  await markContextIrTargets(cwd, mediaType, newPrepared, signal);
  let lines = newPrepared.map(item => item.line);
  // ACT: 批内含剧情镜头时整批都要先展示最终 Prompt；逐条提交仍使用各自已确认的同一份正文。
  const requiresPromptConfirmation = newPrepared.some(item => item.resolved.purpose === "narrativeShot");
  const gate = await withMediaBudgetLock(cwd, async () => {
    const estimate = await estimateMediaBudget(cwd, lines);
    if (!requiresPromptConfirmation && !estimate.overProjectCount && !estimate.overShotIds.length) {
      if (hasPendingMediaInput()) return { estimate, pendingInput: true };
      if (newPrepared.some(item => unattendedRequestRevoked(item.resolved) || productAuthorizationRevoked(item.resolved))) return { estimate, autoRevoked: true };
      // ACT: 批量入口逐行处理局部屏障；无屏障的行正常提交，被挡行留在批次账本的结果里。
      const batch = await submitBatchWithOperations(cwd, sessionFile, mediaType, prepared, {
        origin: "tool", sessionFile, perRowForce: prepared.map(item => item.force),
        beforeSubmit: submissionAuthorizationGuard(prepared.map(item => item.resolved)),
      }, sendWarning);
      return { estimate, submissions: batch.submissions, capacity: batch.capacity, blocked: batch.blocked ?? new Map<number, string>() };
    }
    return { estimate };
  });
  if ("pendingInput" in gate) return pendingInputBlock(gate.estimate.estimateId, gate.estimate.totalQuantity);
  if ("autoRevoked" in gate) return unattendedCancelledBlock(gate.estimate.estimateId, gate.estimate.totalQuantity);
  let pendingEstimate = gate.estimate;
  let contextIrSummary = "";
  let blockedReasons = new Map<number, string>(gate.blocked ?? []);
  let submitted: SubmittedBatchItem[] | undefined = gate.submissions?.flatMap((submission, index) => submission ? [{
    index, id: submission.id,
    capacity: gate.capacity?.[index],
    ...("cacheHit" in submission ? { cacheHit: true, result: submission.result } : {}),
  }] : []);
  if (!submitted && requiresPromptConfirmation) {
    // ACT: 项目/单镜超限时先走预算门，不能先花掉独立的 ContextIR 费用；无人值守超限也必须先被同一道门挡住。
    if (pendingEstimate.overProjectCount || pendingEstimate.overShotIds.length) {
      const gated = await confirmMediaBudget(cwd, pendingEstimate, signal, question, sendWarning, newPrepared);
      if (gated.blocked) return gated.blocked;
      // ACT: 超限确认被拒绝/skipped 时不能继续执行 ContextIR（它会先按 token 计费）；提前门必须直接返回。
      if (gated.decision && gated.decision.action !== "proceed") {
        return { blocked: true, estimateId: pendingEstimate.estimateId, reason: "confirmationRejected", totalQuantity: pendingEstimate.totalQuantity };
      }
    }
    // ACT: ContextIR 是独立计费的供应商调用；局部屏障会在批次提交结果中按行 blocked，不阻断无关行。
    const authorizationBlocked = await authorizeContextIr(newPrepared, pendingEstimate, signal, question, sendWarning);
    if (authorizationBlocked) return authorizationBlocked;
    const enhancementBlocked = await applyContextIr(cwd, newPrepared, pendingEstimate, signal, sendWarning);
    if (enhancementBlocked) return enhancementBlocked;
    for (const item of newPrepared) {
      if (item.resolved.purpose === "narrativeShot") lockNarrativePrompt(item);
    }
    lines = newPrepared.map(item => item.line);
    pendingEstimate = await estimateMediaBudget(cwd, lines);
    contextIrSummary = contextIrNote(prepared);
  }
  if (!submitted) {
    // ACT: 批量确认也要把每一条的引用内容版本绑定到批准；确认期间换图后不得沿用旧批准提交。
    const authorizedContentVersions = await Promise.all(newPrepared.map(item => mediaRequestContentVersion(cwd, mediaType, item.resolved)));
    const confirmation = await confirmMediaBudget(cwd, pendingEstimate, signal, question, sendWarning, newPrepared, contextIrSummary);
    if (confirmation.blocked) return confirmation.blocked;
    const decision = confirmation.decision!;
    // ACT: 最终 Prompt 确认之后先看新输入，再复核 auto 授权；关闭无人值守后整批都不得提交。
    if (hasPendingMediaInput()) return pendingInputBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
    if (autoDecisionRevoked(decision)) {
      clearMediaBudgetDecision(cwd, pendingEstimate.estimateId);
      return unattendedCancelledBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
    }
    if (decision.action !== "proceed") {
      return { blocked: true, estimateId: pendingEstimate.estimateId, reason: "confirmationRejected", totalQuantity: pendingEstimate.totalQuantity };
    }
    const outcome = await withMediaBudgetLock(cwd, async () => {
      const current = await estimateMediaBudget(cwd, lines);
      if (current.estimateId !== pendingEstimate.estimateId
        && !(await isMediaBudgetEstimateCurrent(cwd, pendingEstimate.estimateId, current.lines))) {
        throw estimateStaleError(pendingEstimate.estimateId, current);
      }
      // ACT: 锁内重算会 await 读文件；重新取得锁之后、任一 submitMediaTask 之前再复核一次。
      if (hasPendingMediaInput()) return { pendingInput: true as const };
      if (autoDecisionRevoked(decision)) return { autoRevoked: true as const };
      if (newPrepared.some(item => productAuthorizationRevoked(item.resolved))) return { productAuthorizationStale: true as const };
      const currentContentVersions = await Promise.all(newPrepared.map(item => mediaRequestContentVersion(cwd, mediaType, item.resolved)));
      if (currentContentVersions.some((value, index) => value !== authorizedContentVersions[index])) {
        throw Object.assign(new Error("确认期间参考素材内容已变化，旧确认已失效；请重新确认后再生成，本次没有提交付费任务"), { code: "AGENT_MEDIA_CONTENT_VERSION_CHANGED", status: 409 });
      }
      const approved = newPrepared.map(item => isMediaBudgetApproved(cwd, pendingEstimate.estimateId, item.line, current.policy));
      // ACT: 整批一次确认；任一条不再满足批准条件时整批不提交，避免旧授权或参数变化制造半批。
      if (approved.some(value => !value)) return { notApproved: true as const };
      // ACT: 与预检共用同一份逐行决定；任一行屏障时 submitMediaTaskBatch 在创建任何新任务之前整批抛出。
      const batch = await submitBatchWithOperations(cwd, sessionFile, mediaType, prepared, {
        origin: "tool", sessionFile, perRowForce: prepared.map(item => item.force),
        beforeSubmit: submissionAuthorizationGuard(prepared.map(item => item.resolved)),
      }, sendWarning);
      return {
        submitted: batch.submissions.flatMap((submission, index) => submission ? [{
          index, id: submission.id,
          capacity: batch.capacity[index],
          ...("cacheHit" in submission ? { cacheHit: true, result: submission.result } : {}),
        }] : []),
        blocked: batch.blocked ?? new Map<number, string>(),
      };
    });
    if ("pendingInput" in outcome) return pendingInputBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
    if ("autoRevoked" in outcome) {
      clearMediaBudgetDecision(cwd, pendingEstimate.estimateId);
      return unattendedCancelledBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
    }
    if ("productAuthorizationStale" in outcome) {
      clearMediaBudgetDecision(cwd, pendingEstimate.estimateId);
      return productAuthorizationBlock(pendingEstimate.estimateId, pendingEstimate.totalQuantity);
    }
    if ("notApproved" in outcome) {
      return { blocked: true, estimateId: pendingEstimate.estimateId, reason: "shotNotApproved", totalQuantity: pendingEstimate.totalQuantity };
    }
    submitted = outcome.submitted;
    blockedReasons = outcome.blocked ?? new Map();
  }
  return settleBatchResults(cwd, sessionFile, mediaType, prepared, submitted, signal, sendWarning, blockedReasons);
}

// ACT: 单行卡在供应商侧时不能拖住整批：超预算先回 pending，订单仍按原句柄在后台结算。
const mediaWaitTimeout: unique symbol = Symbol("mediaWaitTimeout");
const imageForegroundWaitMs = 150_000;

function mediaBatchWaitBudget(mediaType: "image" | "video") {
  const configured = Number(process.env.EASYVIDEOGEN_MEDIA_BATCH_WAIT_MS);
  const fallback = mediaType === "video" ? 15 * 60_000 : 150_000;
  const budget = Number.isFinite(configured) && configured > 0 ? configured : fallback;
  return Math.min(30 * 60_000, Math.max(60_000, budget));
}

function waitWithinBudget<T>(promise: Promise<T>, budget: number): Promise<T | typeof mediaWaitTimeout> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(mediaWaitTimeout), budget);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    ).catch(() => {});
  });
}

/** 批量工具逐行等待终态；超时只返回 pending，订单继续按原句柄查询。 */
async function settleBatchResults(
  cwd: string, sessionFile: string | undefined, mediaType: "image" | "video", prepared: PreparedMediaGeneration[],
  submitted: SubmittedBatchItem[], signal?: AbortSignal, sendWarning?: (message: string, blockId: string) => void,
  blocked?: ReadonlyMap<number, string>,
): Promise<MediaBatchResult> {
  const waitBudget = mediaBatchWaitBudget(mediaType);
  const results = await Promise.all(prepared.map(async (item, index): Promise<MediaBatchItemResult> => {
    const contextIr = contextIrReceipt(item.contextIr);
    const task = submitted!.find(entry => entry.index === index);
    if (!task) return { index, error: blocked?.get(index) ?? "预算确认未通过，本条未提交", request: item.resolved, ...adjustmentReceipt(item.adjustments), ...(contextIr ? { contextIr } : {}) };
    try {
      if (task.cacheHit && task.result) {
        await attachCachedCandidates(cwd, sessionFile, mediaType, { id: task.id, result: task.result }, item.resolved);
        // 缓存命中复用已有内容：不新增内容版本，只保留已发生的尝试占额。
        await resolveGenerationCapacity(cwd, sessionFile, task.capacity, "cacheHit");
        return {
          index, taskId: task.id, status: "succeeded", assets: task.result.map(asset => ({ ...asset, cacheHit: true })),
          request: item.resolved, ...adjustmentReceipt(item.adjustments), cacheHit: true, ...(contextIr ? { contextIr } : {}),
        };
      }
      const media = await settleReservedSubmission(cwd, sessionFile, { id: task.id }, task.capacity, signal, waitBudget);
      // ACT: 超预算不代表失败；订单继续由任务中心按原句柄查询，绝不在这里取消或重提。
      if ("pending" in media) return { index, taskId: task.id, status: "running", pending: true, request: item.resolved, ...adjustmentReceipt(item.adjustments), ...(contextIr ? { contextIr } : {}) };
      const settled = await settleGeneratedMedia(cwd, mediaType, media, task.id, sessionFile, sendWarning);
      return {
        index, ...settled, status: "succeeded", request: item.resolved, ...adjustmentReceipt(item.adjustments),
        ...(contextIr ? { contextIr } : {}),
      };
    } catch (error) {
      return { index, error: error instanceof Error ? error.message : String(error), request: item.resolved, ...adjustmentReceipt(item.adjustments), ...(contextIr ? { contextIr } : {}) };
    }
  }));
  recordRunVideoTargetRatio(mediaType, results.flatMap(result => "assets" in result && result.assets?.length
    ? [{ ratio: result.request?.ratio, controlRevision: result.request?.unattendedControlRevision }]
    : []));
  return { results };
}

type StoryboardMaterialPayload = { sceneRef?: unknown; characterRefs?: unknown; propRefs?: unknown };

function storyboardMaterialPayload(node: { data?: Record<string, unknown>; outputs?: Record<string, { dataType?: unknown; value?: unknown }> }): StoryboardMaterialPayload | undefined {
  const stored = node.data?.easyvideogenStoryboard;
  if (stored && typeof stored === "object" && !Array.isArray(stored)) return stored as StoryboardMaterialPayload;
  const text = typeof node.data?.textSnapshot === "string"
    ? node.data.textSnapshot
    : Object.values(node.outputs ?? {}).find(output => output?.dataType === "STRING" && typeof output.value === "string")?.value;
  if (typeof text !== "string") return undefined;
  const json = text.match(/###\s*结构化数据\s*```json\s*([\s\S]*?)```/i)?.[1];
  if (!json) return undefined;
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as StoryboardMaterialPayload : undefined;
  } catch { return undefined; }
}

/**
 * ACT: 旧图片节点缺 materialCategory 时，仅当分镜引用唯一指向“场景”或“道具”才补标；
 * 混合引用、人物引用和已有标注都留待人工确认，不覆盖人工标签。
 */
export async function inferLegacyMaterialCategories(canvas: CanvasContext, signal?: AbortSignal): Promise<Map<string, "scene" | "prop">> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await canvas.call({ name: "findCanvasNodes", args: { limit: 100, ...(cursor ? { cursor } : {}) } }, signal) as { nodes?: { id?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    for (const node of page.nodes ?? []) if (typeof node.id === "string" && node.id) ids.push(node.id);
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);
  type ScanNode = { id?: string; type?: unknown; data?: Record<string, unknown>; outputs?: Record<string, { dataType?: unknown; value?: unknown }> };
  const all: ScanNode[] = [];
  for (let offset = 0; offset < ids.length; offset += 20) {
    let cursor: string | undefined;
    do {
      const page = await canvas.call({
        name: "getCanvasNodes",
        args: { nodeIds: ids.slice(offset, offset + 20), fields: ["type", "data", "outputs"], dataKeys: ["easyvideogenStoryboard", "textSnapshot", "materialCategory", "versions", "outputs"], ...(cursor ? { cursor } : {}) },
      }, signal) as { nodes?: ScanNode[]; hasMore?: boolean; nextCursor?: string | null };
      all.push(...(page.nodes ?? []));
      cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor);
  }
  const imageNodes = new Set<string>();
  const references = new Map<string, Set<"scene" | "prop" | "other">>();
  const addReference = (value: unknown, category: "scene" | "prop" | "other") => {
    if (typeof value !== "string" || !value.trim()) return;
    const key = value.trim();
    const refs = references.get(key) ?? new Set();
    refs.add(category);
    references.set(key, refs);
  };
  for (const node of all) {
    if (typeof node.id !== "string" || !node.id) continue;
    const type = typeof node.type === "string" ? node.type : "";
    if (type.endsWith("imageNode") || type.endsWith("imageGenerationNode")) {
      // 已有标注不可改，包括人工道具/场景标签。
      if (node.data?.materialCategory === undefined || node.data?.materialCategory === null) imageNodes.add(node.id);
    }
    const payload = storyboardMaterialPayload(node);
    if (!payload) continue;
    addReference(payload.sceneRef, "scene");
    for (const id of Array.isArray(payload.propRefs) ? payload.propRefs : []) addReference(id, "prop");
    for (const id of Array.isArray(payload.characterRefs) ? payload.characterRefs : []) addReference(id, "other");
  }
  const inferred = new Map<string, "scene" | "prop">();
  for (const nodeId of imageNodes) {
    const refs = references.get(nodeId);
    if (!refs || refs.size !== 1) continue;
    const [category] = [...refs];
    if (category === "scene" || category === "prop") inferred.set(nodeId, category);
  }
  return inferred;
}

/**
 * ACT: 把旧图补标结果并入画布读取投影，生成前的素材类别校验看到同一类别；
 * 只在节点详情确实带 data 时注入，不修改画布真实节点数据。
 */
export function materialCategoryAwareCanvas(canvas: CanvasContext): CanvasContext {
  let pending: Promise<Map<string, "scene" | "prop">> | undefined;
  const categories = () => pending ??= inferLegacyMaterialCategories(canvas).catch(() => new Map());
  return {
    ...canvas,
    async call(request, signal) {
      const result = await canvas.call(request, signal);
      if (request.name !== "getCanvasNodes" || !result || typeof result !== "object" || Array.isArray(result)) return result;
      const nodes = (result as { nodes?: unknown }).nodes;
      if (!Array.isArray(nodes)) return result;
      const inferred = await categories();
      if (!inferred.size) return result;
      let changed = false;
      const next = nodes.map(node => {
        if (!node || typeof node !== "object") return node;
        const record = node as { id?: unknown; data?: unknown };
        if (typeof record.id !== "string") return node;
        const category = inferred.get(record.id);
        if (!category) return node;
        if (!record.data || typeof record.data !== "object" || Array.isArray(record.data)) return node;
        const data = record.data as Record<string, unknown>;
        if (data.materialCategory !== undefined) return node;
        changed = true;
        return { ...record, data: { ...data, materialCategory: category } };
      });
      return changed ? { ...(result as Record<string, unknown>), nodes: next } : result;
    },
  };
}

/**
 * ACT: 整剧本视频设置提交前统一落一次：逐镜把 auto 帧策略解析为模型支持的策略并校验首尾帧，
 * 同时按实际 provider/model/duration 组合执行项目比例/分辨率锁定；任一不满足都在付费前拒绝。
 * 未锁定的参数仍交给后续能力归一化自动补默认或 clamp。
 */
export async function applyVideoSettingsRequest(videoSettings: VideoSettings | undefined, request: MediaGenerationRequest, workflow?: VideoWorkflowRequirement): Promise<MediaGenerationRequest> {
  // ACT: 默认流程不再依赖可选设置；未保存设置时也按默认策略执行，用户最新明确文字要求可覆盖策略。
  const effectiveSettings = normalizeVideoSettings(videoSettings);
  // ACT: 通用素材视频不是剧情片段，不受剧情/产品片段的默认首帧策略约束；显式文字要求和真实帧引用仍可决定其模式。
  const effectivePolicy = workflow?.framePolicy ?? (request.purpose === "asset" ? undefined : effectiveSettings.framePolicy);
  const resolved = await resolveMediaRequestWithFallback(request, "video");
  const models = await listMediaModels();
  const model = models.find(item => item.type === "video" && item.providerId === resolved.providerId && item.modelId === resolved.modelId);
  if (!model) throw new Error(`找不到视频模型 ${resolved.providerId}/${resolved.modelId} 的能力表，无法验证本次视频设置；请切换模型或修改设置。`);
  const framePlan = resolveShotFramePlan(effectivePolicy, {
    mode: request.mode ?? resolved.mode,
    images: request.images ?? resolved.images,
    firstFrame: request.firstFrame ?? resolved.firstFrame,
    lastFrame: request.lastFrame ?? resolved.lastFrame,
    framePlan: request.framePlan,
  }, Array.isArray(model.mode) ? model.mode : []);
  const nextRequest: MediaGenerationRequest = { ...request, framePlan };
  validateVideoFrameRequest(nextRequest, effectivePolicy);
  const capability = videoCapabilityProfile(model, request.duration ?? resolved.duration);
  // ACT: targetDuration 是成片总时长，不是单段时长；单段只硬校验不超过成片目标，成片总时长在导出提交前按时间轴校验。
  const targetSeconds = lockedTargetDurationSeconds(effectiveSettings);
  const requestedSeconds = capability.duration ?? request.duration ?? resolved.duration;
  if (targetSeconds !== undefined && typeof requestedSeconds === "number" && requestedSeconds > targetSeconds) {
    throw new Error(`本次创作的目标成片总时长为 ${targetSeconds} 秒，但当前视频请求为 ${requestedSeconds} 秒，单段已超过成片目标；请缩短该镜头时长，或把视频设置改为自动时长。本次没有提交付费任务。`);
  }
  if (effectiveSettings.ratio !== "auto") {
    if (request.ratio && !sameVideoToken(request.ratio, effectiveSettings.ratio)) {
      throw new Error(`本次创作已锁定比例 ${effectiveSettings.ratio}，生成请求不能使用 ${request.ratio}；请按锁定的比例重新提交，或先修改视频设置。`);
    }
    if (capability.disabled.has("ratio")) {
      throw new Error(`当前视频模型不支持比例参数，无法满足已锁定的比例 ${effectiveSettings.ratio}；请把视频设置的比例改为自动，或切换支持比例的模型。`);
    }
    if (!capability.ratios.some(value => sameVideoToken(value, effectiveSettings.ratio))) {
      throw new Error(`当前视频模型不支持比例 ${effectiveSettings.ratio}，请切换模型或修改设置。`);
    }
  }
  if (effectiveSettings.resolution !== "auto") {
    if (request.resolution && !sameVideoToken(request.resolution, effectiveSettings.resolution)) {
      throw new Error(`本次创作已锁定分辨率 ${effectiveSettings.resolution}，生成请求不能使用 ${request.resolution}；请按锁定的分辨率重新提交，或先修改视频设置。`);
    }
    if (capability.disabled.has("resolution")) {
      throw new Error(`当前视频模型不支持分辨率参数，无法满足已锁定的分辨率 ${effectiveSettings.resolution}；请把视频设置的分辨率改为自动，或切换支持分辨率的模型。`);
    }
    if (!capability.allowedResolutions.length) {
      throw new Error(`当前视频模型未声明可用分辨率，不支持分辨率 ${effectiveSettings.resolution} 的锁定；请切换模型或修改设置。`);
    }
    if (!capability.allowedResolutions.some(value => sameVideoToken(value, effectiveSettings.resolution))) {
      throw new Error(`当前视频模型不支持分辨率 ${effectiveSettings.resolution}，请切换模型或修改设置。`);
    }
    if (!capability.resolutionCandidates.some(value => sameVideoToken(value, effectiveSettings.resolution)) && capability.duration !== undefined) {
      const available = capability.resolutionCandidates.join("、") || capability.allowedResolutions.join("、");
      const supportingDurations = videoDurationsForResolution(model, effectiveSettings.resolution);
      const durationHint = supportingDurations.length ? `请把该镜头时长改为 ${supportingDurations.join(" 或 ")} 秒、` : "";
      throw new Error(`本次创作已锁定分辨率 ${effectiveSettings.resolution}，但当前视频模型在 ${capability.duration} 秒时只支持分辨率 ${available}；${durationHint}把视频设置分辨率改为 ${available}，或切换模型。本次没有提交付费任务。`);
    }
  }
  return {
    ...resolved,
    ...(effectiveSettings.ratio !== "auto" ? { ratio: effectiveSettings.ratio } : {}),
    ...(effectiveSettings.resolution !== "auto" ? { resolution: effectiveSettings.resolution } : {}),
    ...(framePlan ? { framePlan } : {}),
  };
}

/**
 * 导出前统一解析视频设置：明确锁定的比例优先；无人值守只补缺失的 targetRatio，不覆盖用户选择。
 * 显式传入与锁定比例冲突时在提交前拒绝，避免成片比例与用户设置不一致。
 */
export function resolveExportTargetRatio(input: {
  params: unknown;
  videoSettings?: VideoSettings;
  control?: Pick<AgentRunControl, "unattended" | "targetRatioConflict" | "targetRatio" | "targetRatioResetPending">;
}): { params: unknown; targetRatio?: string } {
  const params = input.params;
  const hasExplicit = !!params && typeof params === "object" && Object.hasOwn(params, "targetRatio")
    && (params as { targetRatio?: unknown }).targetRatio !== undefined;
  const explicitRatio = hasExplicit && typeof (params as { targetRatio?: unknown }).targetRatio === "string"
    ? (params as { targetRatio: string }).targetRatio.trim() : undefined;
  const lockedRatio = input.videoSettings?.ratio && input.videoSettings.ratio !== "auto" ? input.videoSettings.ratio : undefined;
  if (lockedRatio && hasExplicit && explicitRatio !== lockedRatio) {
    throw new Error(`本次创作已锁定比例 ${lockedRatio}，导出不能使用 ${explicitRatio ?? JSON.stringify((params as { targetRatio?: unknown }).targetRatio)}；请修改导出参数或先修改视频设置。`);
  }
  // ACT: 比例冲突时只有明确的最终导出比例能继续（允许等比补边）；否则要求新建任务或先明确改比例再生成。
  if (input.control?.unattended && input.control.targetRatioConflict && !hasExplicit) {
    throw Object.assign(new Error(`无人值守导出已阻止：${input.control.targetRatioConflict}；请显式提交最终 targetRatio（允许等比补边），或新建任务后重做，不能取最后一个生成比例继续导出。`), { code: "AGENT_UNATTENDED_TARGET_RATIO_CONFLICT" });
  }
  // ACT: 新输入后旧比例目标已失效；在拿到当前代次成功生成前只认显式 targetRatio，不能回填旧值。
  const targetRatio = lockedRatio
    ?? (input.control?.unattended && !hasExplicit && !input.control.targetRatioResetPending ? input.control.targetRatio : undefined);
  if (!targetRatio) return { params };
  return {
    params: { ...(params && typeof params === "object" ? params as Record<string, unknown> : {}), targetRatio } as typeof params,
    targetRatio,
  };
}

function formatDurationSeconds(seconds: number) {
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(2).replace(/\.?0+$/, "");
}

/**
 * 读取待导出时间轴（含入出点范围）的成片时长（秒）。
 * 面板打开目标画布时读取与导出相同的草稿；无界面或面板不可用时读已保存快照，读不到返回 undefined。
 */
export async function readExportDurationSeconds(input: {
  cwd: string;
  timeline?: TimelineContext;
  params: unknown;
  signal?: AbortSignal;
}): Promise<number | undefined> {
  const params = input.params && typeof input.params === "object" ? input.params as Record<string, unknown> : {};
  const requestedPath = typeof params.canvasPath === "string" && params.canvasPath.trim() ? params.canvasPath.trim() : "";
  const panelPath = input.timeline?.canvasPath ?? "";
  const usePanel = !!panelPath && (!requestedPath || normalizeCanvasPath(requestedPath) === normalizeCanvasPath(panelPath));
  type TimelineValue = { timebase?: unknown; duration?: { ticks?: unknown; timebase?: unknown }; tracks?: unknown[] };
  let value: TimelineValue | undefined;
  if (usePanel) {
    try {
      const state = await input.timeline!.call({ name: "getTimelineState", args: {} }, input.signal) as { timeline?: unknown } | undefined;
      if (state?.timeline && typeof state.timeline === "object") value = state.timeline as TimelineValue;
    } catch (error) {
      if (input.signal?.aborted) throw error;
      // 面板不可用时按同一画布的已保存快照校验；导出工具自身仍会确认当前版本。
    }
  }
  if (!value) {
    const canvasPath = requestedPath || panelPath;
    if (!canvasPath) return undefined;
    const snapshot = await readTimelineSnapshot(input.cwd, canvasPath).catch(() => undefined);
    if (!snapshot) return undefined;
    value = snapshot.timeline as unknown as TimelineValue;
  }
  let totalTicks = typeof value.duration?.ticks === "number" ? value.duration.ticks : undefined;
  if (totalTicks === undefined && Array.isArray(value.tracks)) {
    // 快照未带派生 duration 时按全部片段末端重算（与时间轴派生规则一致）。
    let maxTicks = 0;
    for (const track of value.tracks) {
      const clips = track && typeof track === "object" ? (track as { clips?: unknown }).clips : undefined;
      if (!Array.isArray(clips)) continue;
      for (const clip of clips) {
        if (!clip || typeof clip !== "object") continue;
        const start = (clip as { start?: { ticks?: unknown } }).start?.ticks;
        const duration = (clip as { duration?: { ticks?: unknown } }).duration?.ticks;
        if (typeof start === "number" && typeof duration === "number") maxTicks = Math.max(maxTicks, start + duration);
      }
    }
    totalTicks = maxTicks;
  }
  const timebase = typeof value.timebase === "number" && value.timebase > 0
    ? value.timebase : typeof value.duration?.timebase === "number" && value.duration.timebase > 0 ? value.duration.timebase : undefined;
  if (totalTicks === undefined || timebase === undefined) return undefined;
  const rangeStart = typeof params.rangeStartTicks === "number" ? params.rangeStartTicks : 0;
  const rangeEnd = typeof params.rangeEndTicks === "number" ? params.rangeEndTicks : totalTicks;
  return Math.max(0, rangeEnd - rangeStart) / timebase;
}

/** 导出提交前按锁定的目标成片时长校验时间轴（含入出点范围）；无法确定时长时同样阻断，不静默放行。 */
export async function assertExportTargetDuration(input: {
  cwd: string;
  timeline?: TimelineContext;
  params: unknown;
  videoSettings?: VideoSettings;
  signal?: AbortSignal;
}): Promise<void> {
  const targetSeconds = lockedTargetDurationSeconds(input.videoSettings);
  if (targetSeconds === undefined) return;
  const plannedSeconds = await readExportDurationSeconds(input);
  if (plannedSeconds === undefined) {
    throw Object.assign(new Error(`本次创作设定了目标成片总时长 ${targetSeconds} 秒，但无法读取待导出的时间轴时长，未执行导出；请先读取并保存时间轴后重试，或把视频设置改为自动时长。`), {
      code: "AGENT_TARGET_DURATION_UNVERIFIABLE",
    });
  }
  if (videoTargetDurationMatches(targetSeconds, plannedSeconds)) return;
  throw Object.assign(new Error(`本次创作的目标成片总时长为 ${targetSeconds} 秒，但待导出时间轴为 ${formatDurationSeconds(plannedSeconds)} 秒；请调整片段时长或入出点范围，使成片时长达到 ${targetSeconds} 秒后重新导出，或把视频设置改为自动时长。本次没有导出。`), {
    code: "AGENT_TARGET_DURATION_MISMATCH",
    data: { code: "AGENT_TARGET_DURATION_MISMATCH", targetSeconds, plannedSeconds },
  });
}

/** 导出成功后复核成片实际时长；与目标不符时明确阻断交付并说明下一步。 */
export function assertExportedTargetDuration(videoSettings: VideoSettings | undefined, details: unknown): void {
  const targetSeconds = lockedTargetDurationSeconds(videoSettings);
  if (targetSeconds === undefined || !details || typeof details !== "object") return;
  const actualSeconds = (details as { durationSeconds?: unknown }).durationSeconds;
  if (typeof actualSeconds !== "number" || videoTargetDurationMatches(targetSeconds, actualSeconds)) return;
  throw Object.assign(new Error(`导出已完成，但成片实际时长 ${formatDurationSeconds(actualSeconds)} 秒与目标成片总时长 ${targetSeconds} 秒不符；本次成片不作为达标成片，请调整时间轴后重新导出，或把视频设置改为自动时长。`), {
    code: "AGENT_TARGET_DURATION_MISMATCH",
    data: { code: "AGENT_TARGET_DURATION_MISMATCH", targetSeconds, actualSeconds, stage: "afterExport" },
  });
}

export function createAgentToolContext(cwd: string, config: Record<string, unknown> = {}, canvas?: CanvasContext, question?: QuestionContext, workspaceAvailable = true, timeline?: TimelineContext, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void, grant?: AgentTaskGrant, videoSettings?: VideoSettings, control?: AgentRunControl, videoWorkflow?: () => VideoWorkflowRequirement | undefined): ToolContext & { grant?: AgentTaskGrant } {
  // ACT: 运行中用户补充消息更新 videoSettings 后，后续工具调用必须读取实时控制，不沿用启动时快照。
  const currentVideoSettings = () => control?.videoSettings ?? videoSettings;
  const skillsDirectory = join(dirname(conf.path), "skills");
  // ACT: 旧图补标只在读取投影中生效，插件与生成前校验共用同一类别，不修改真实画布节点数据。
  const effectiveCanvas = canvas ? materialCategoryAwareCanvas(canvas) : canvas;
  const requireWorkspace = () => { if (!workspaceAvailable) throw new Error("此对话未提供工作目录，无法使用文件或媒体操作"); };
  const resolvePath = async (path: string, readOnly = false) => {
    requireWorkspace();
    const absolute = resolve(cwd, path);
    const root = readOnly && isWithin(skillsDirectory, absolute) ? skillsDirectory : cwd;
    return (await resolveWorkspacePath(root, relative(root, absolute), true)).path;
  };
  const withWritePaths = async (paths: string[], operation: (targets: string[]) => Promise<void>) => {
    const targets = await Promise.all(paths.map(path => resolvePath(path)));
    const release = lockWorkspaceFiles(targets);
    try { await operation(targets); }
    finally { release(); }
  };
  const files: ToolFiles = {
    importImage: url => { requireWorkspace(); return importImage(cwd, url); },
    readFile: async (path, readOnly = false, options) => {
      options?.signal?.throwIfAborted();
      const target = await resolvePath(path, readOnly);
      if (options?.maxBytes === undefined) return readFile(target, { signal: options?.signal });
      if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0) throw new Error("文件读取上限无效");
      const chunks: Buffer[] = [];
      let size = 0;
      // ACT: 多读一字节判断超限，避免 stat 后文件增长导致整个大文件进入内存。
      for await (const chunk of createReadStream(target, { end: options.maxBytes, signal: options.signal })) {
        const content = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += content.byteLength;
        if (size > options.maxBytes) throw Object.assign(new Error("文件超过读取大小上限"), { code: "EFBIG" });
        chunks.push(content);
      }
      return Buffer.concat(chunks, size);
    },
    access: async (path, readOnly = false) => access(await resolvePath(path, readOnly)),
    stat: async (path, readOnly = false) => stat(await resolvePath(path, readOnly)),
    readdir: async (path, readOnly = false, signal) => readdir(await resolvePath(path, readOnly), { signal }),
    detectImageMimeType: async (path, readOnly = false) => {
      const target = await resolvePath(path, readOnly);
      return withFileAccess([target], "read", () => detectSupportedImageMimeTypeFromFile(target));
    },
    writeFile: (path, content, exclusive = false) => withWritePaths([path], async ([target]) => {
      await writeWorkspaceFile(target, content, exclusive);
    }),
    mkdir: async (path, recursive = false) => {
      const target = await resolvePath(path);
      // ACT: 递归创建已有目录无需修改，锁父目录会与 Agent 自己持有的会话文件锁冲突。
      if (recursive && (await stat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }))?.isDirectory()) return;
      const release = lockWorkspaceFiles([target]);
      try { await mkdir(target, { recursive }); }
      finally { release(); }
    },
    rename: (path, target) => withWritePaths([path, target], async ([source, destination]) => {
      protectWorkspaceRoot(cwd, source);
      protectWorkspaceRoot(cwd, destination);
      await renameWorkspaceFile(source, resolve(dirname(destination), basename(resolve(cwd, target))));
    }),
    remove: (path, recursive = false) => withWritePaths([path], async ([target]) => {
      protectWorkspaceRoot(cwd, target);
      await removeWorkspaceFile(cwd, target, recursive);
    }),
    copyFile: (path, target, exclusive = false) => withWritePaths([path, target], async ([source, destination]) => {
      await copyFile(source, destination, exclusive ? constants.COPYFILE_EXCL : 0);
    }),
  };
  return {
    cwd, config, files, resolvePath, writeFile: files.writeFile, canvas: effectiveCanvas, timeline, question,
    // ACT: 团队私有插件得到的上下文带会话/根归属与任务 grant；插件自报能力只能申请，执行仍由宿主判定入口复核。
    ...(grant ? { grant } : {}),
    skills: workspaceAvailable ? createSkillContext(cwd) : undefined, assets: workspaceAvailable ? createAssetContext(cwd) : undefined,
    browser: createBrowserContext(cwd),
    sandbox: workspaceAvailable ? createSandboxContext({ files, resolvePath }) : undefined,
    asr: {
      async transcribe(path, options = {}) {
        requireWorkspace();
        options.signal?.throwIfAborted();
        if (!canvas) throw new Error("当前对话未连接画布，无法使用浏览器语音识别");
        const source = await resolvePath(path);
        const args = asrRequestSchema.parse({ path: relative(cwd, source).replaceAll("\\", "/"), lang: options.lang });
        options.signal?.throwIfAborted();
        const result = await canvas.call({ name: "transcribeAudio", args }, options.signal);
        if (typeof result !== "string") throw new Error("语音识别返回了无效的文本");
        return result;
      },
    },
    ffmpeg: signal => { requireWorkspace(); return createWorkspaceFfmpeg(cwd, signal); },
    executeFfmpeg: (request, emit, signal) => { requireWorkspace(); return executeWorkspaceFfmpeg(cwd, request, emit, signal); },
    media: workspaceAvailable ? {
      listModels: listMediaModels,
      resolveRequest: (request: MediaGenerationRequest, mediaType: "image" | "video") => resolveMediaRequestWithFallback(request, mediaType),
      generateImage: async (request, signal, options) => {
        const callCanvas = withCanvasReadSnapshot(canvas, options?.toolCallId);
        if ((request.purpose ?? "shotKeyframe") === "shotKeyframe") {
          const workflow = videoWorkflow?.();
          await assertVideoWorkflowDependencies({ canvas: callCanvas, requests: [request], workflow, subject: "frame", signal });
        }
        return generateWithPersistentTask(cwd, "image", request, signal, question, sessionFile, sendWarning, callCanvas);
      },
      generateVideo: async (request, signal, options) => {
        const callCanvas = withCanvasReadSnapshot(canvas, options?.toolCallId);
        const workflow = videoWorkflow?.();
        const effectiveRequest = await applyVideoSettingsRequest(currentVideoSettings(), request, workflow);
        await assertVideoWorkflowDependencies({ canvas: callCanvas, requests: [effectiveRequest], workflow, signal });
        return generateWithPersistentTask(cwd, "video", effectiveRequest, signal, question, sessionFile, sendWarning, callCanvas);
      },
      generateBatch: async (mediaType: "image" | "video", requests: MediaGenerationRequest[], signal?: AbortSignal, options?: { toolCallId?: string }) => {
        const callCanvas = withCanvasReadSnapshot(canvas, options?.toolCallId);
        const workflow = videoWorkflow?.();
        if (mediaType !== "video") {
          const shotKeyframes = requests.filter(request => (request.purpose ?? "shotKeyframe") === "shotKeyframe");
          await assertVideoWorkflowDependencies({ canvas: callCanvas, requests: shotKeyframes, workflow, subject: "frame", batch: true, signal });
          return generateBatchWithPersistentTask(cwd, "image", requests, signal, question, sessionFile, sendWarning, callCanvas);
        }
        const effectiveRequests = await Promise.all(requests.map(request => applyVideoSettingsRequest(currentVideoSettings(), request, workflow)));
        await assertVideoWorkflowDependencies({ canvas: callCanvas, requests: effectiveRequests, workflow, batch: true, signal });
        return generateBatchWithPersistentTask(cwd, "video", effectiveRequests, signal, question, sessionFile, sendWarning, callCanvas);
      },
    } : undefined,
    sdk: {
      defineTool, createWriteToolDefinition, createEditToolDefinition, createLsToolDefinition,
      createReadToolDefinition: (directory, options) => {
        const operations = options?.operations ?? {
          readFile: (path: string) => files.readFile(path, true),
          access: (path: string) => files.access(path, true),
          detectImageMimeType: (path: string) => files.detectImageMimeType(path, true),
        };
        const tool = createReadToolDefinition(directory, { ...options, operations: {
          ...operations,
          readFile: async path => readDocument(path, await operations.readFile(path)),
        } });
        return { ...tool, description: `${tool.description}\nHTML、Markdown、JSON、XML、配置和代码文件读取原文；Office、OpenDocument、RTF、EPUB、CSV、PDF 在本地解析为 Markdown。offset/limit 对应读取后的行。扫描 PDF 需要先做 OCR。` };
      },
      detectSupportedImageMimeTypeFromFile: path => files.detectImageMimeType(path, true),
    },
  };
}

export async function createAgentTools(cwd: string, canvas?: CanvasContext, question?: QuestionContext, includeMcp = true, timeline?: TimelineContext, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void, control?: AgentRunControl, grant?: AgentTaskGrant, videoSettings?: VideoSettings, runId?: string, videoWorkflow?: () => VideoWorkflowRequirement | undefined): Promise<ToolDefinition[]> {
  const tools: ToolDefinition[] = [];
  const unavailableTools: string[] = [];
  const names = new Set<string>();
  // ACT: 受限委派先按任务授权过滤暴露给模型的工具，再在执行入口用同一判定复核；根会话无 grant 时保持原有装配。
  const activeGrant = grant ?? currentDelegationContext()?.grant;
  const context = createAgentToolContext(cwd, {}, canvas, question, true, timeline, sessionFile, sendWarning, activeGrant, videoSettings, control, videoWorkflow);
  for (const item of await listTools()) {
    if (!item.enabled) continue;
    try {
      if (item.loadError) throw new Error(item.loadError);
      const { plugin, metadata } = await loadTool(item.name);
      const config = validateToolConfig(plugin, item.config);
      const definitions = await plugin.createTools({ ...context, config });
      for (const tool of definitions) {
        if (!tool.name || typeof tool.execute !== "function") throw new Error(t`${item.displayName} 返回了无效的工具`);
        if (names.has(tool.name)) {
          console.warn(`[Agent 工具] 跳过重复工具 ${tool.name}（${item.displayName}）`);
          continue;
        }
        names.add(tool.name);
        const definition: ToolDefinition = {
          ...tool,
          promptGuidelines: [
            ...(metadata.prompt ? [metadata.prompt] : []),
            ...(tool.promptGuidelines ?? []),
          ],
        };
        if (paidOrIrreversibleToolNames.has(tool.name)) {
          // ACT: 恢复阻断时付费工具在插件内部逻辑之前就失败，避免先估算/弹确认卡/花 ContextIR 费用。
          const execute = definition.execute;
          definition.execute = ((...args: Parameters<typeof execute>) => {
            assertProductionRecoveryAllowsPaid(tool.name);
            return execute(...args);
          }) as typeof definition.execute;
        }
        tools.push(definition);
      }
    } catch (error) {
      // ACT: 单个第三方工具损坏只降级该工具，保留主 Agent 和其他修复工具可用。
      unavailableTools.push(item.name);
      console.warn(`[Agent 工具] ${item.displayName} 加载失败，已跳过：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // ACT: 工具列表保持一致：storyboardUpsert 依赖画布读取/新增/节点函数，缺任一能力时不能保留它误导 Agent。
  const hasCanvasCapability = ["getCanvas", "addNode", "nodeTools"].every(name => names.has(name));
  if (!hasCanvasCapability && names.has("storyboardUpsert")) {
    for (let index = tools.length - 1; index >= 0; index--) if (tools[index]?.name === "storyboardUpsert") tools.splice(index, 1);
    names.delete("storyboardUpsert");
    unavailableTools.push("storyboard");
    console.warn("[Agent 工具] 画布能力不完整，已跳过 storyboardUpsert，避免引导 Agent 调用不存在的画布工具");
  }
  // ACT: 时间轴读取与导出只依赖磁盘快照，工作区有就装配；编辑类操作在面板未打开时明确报错。
  for (const tool of createTimelineTools(cwd, timeline, control, sessionFile, sendWarning, activeGrant)) {
    if (!tool.name || typeof tool.execute !== "function") throw new Error(t`时间轴工具返回了无效的工具`);
    if (names.has(tool.name)) throw new Error(t`工具名称重复：${tool.name}`);
    names.add(tool.name);
    // ACT: 用户明确选择的成片比例与目标总时长在导出时同样锁定；无人值守只补缺失的 targetRatio，不覆盖用户设置。
    // 多镜头成功产物比例冲突时阻断导出，不能替用户任选一个比例。
    if (tool.name === "exportTimeline" && (control || videoSettings)) {
      const execute = tool.execute;
      tool.execute = (async (toolCallId, params, signal, onUpdate, context) => {
        assertProductionRecoveryAllowsPaid(tool.name, control);
        const settings = control?.videoSettings ?? videoSettings;
        const resolved = resolveExportTargetRatio({ params, videoSettings: settings, ...(control ? { control } : {}) });
        await assertExportTargetDuration({ cwd, timeline, params: resolved.params, videoSettings: settings, signal });
        const result = await execute(toolCallId, resolved.params, signal, onUpdate, context);
        assertExportedTargetDuration(settings, result?.details);
        return result;
      }) as typeof tool.execute;
    }
    tools.push(tool);
  }
  // ACT: 产物的自动落点失败、会话中断或手工生成时，用已有文件补节点；
  // 复用画布落点同一套 applyResult/lineage，不启动任何生成。
  if (canvas && !names.has("placeExistingMedia")) {
    names.add("placeExistingMedia");
    tools.push({
      name: "placeExistingMedia",
      label: "补落已有媒体",
      description: "把已经生成在工作区里的图片、视频或音频登记到当前画布，不调用供应商、不重新生成、不产生费用。只用于产物已经在磁盘上、但画布没有对应节点（落点失败、会话中断、手工生成）的情况。画布已有同路径输出时先核对任务归属、当前版本与来源：只有唯一可确认属于本次任务或当前版本的节点才跳过并返回原节点（skipped）；多候选、来源不符或回读确认失败时返回 needsReview/failures，不猜节点、不重复建节点，也不会重新生成。",
      promptSnippet: "产物已生成但画布缺节点时补落点，不重新生成",
      promptGuidelines: [
        "看到工具结果或用户指出文件已在工作区、画布却没有对应节点时，先补落点，禁止因此重新生成。",
        "补落点前确认路径属于当前工作区；placed 是新登记成功的节点，skipped 只表示已有唯一可核对为本任务或当前版本的节点（直接使用原节点）；needsReview/failures 表示未跳过、未确认落点或回读失败，应按原因核对任务、版本与来源，不要重复补落点或重新生成。",
        "已知任务归属时传 taskId、已知镜头时传 shotId；同路径输出只有能证明属于本任务或当前版本时才会被跳过，无法证明时返回需核对而不是猜一个节点。",
        "补落点只登记节点与血缘，不补写缺失的模型参数、不恢复生成合同；需要重生成时另走生成工具。",
      ],
      parameters: z.toJSONSchema(z.strictObject({
        files: z.array(z.strictObject({
          path: z.string().trim().min(1).max(1024).describe("工作区相对路径，如 assets/generated/xxx.png"),
          prompt: z.string().trim().max(100000).optional().describe("该产物生成时的提示词或说明；只写入血缘，不启动生成"),
          label: z.string().trim().min(1).max(200).optional().describe("画布节点显示名；缺省用提示词摘要或文件名"),
          shotId: z.string().trim().min(1).max(128).optional().describe("该产物对应的镜头 ID；已知时填写以保持血缘"),
          taskId: z.string().trim().min(1).max(128).optional().describe("该产物所属的真实媒体任务 ID；已知时填写，用于核对同路径输出的任务归属与幂等判定；未提供且存在同路径输出时可能只能返回需核对"),
        })).min(1).max(50),
      }), { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        const input = params as { files: { path: string; prompt?: string; label?: string; shotId?: string; taskId?: string }[] };
        const files = await Promise.all(input.files.map(async file => {
          const absolute = await context.resolvePath(file.path, true);
          // ACT: 只读解析会额外放行技能目录；补落点只登记工作区产物，避免把技能附带图片带进画布。
          if (!isWithin(cwd, absolute)) throw new Error(`补落点只接受工作区内的文件：${file.path}`);
          // ACT: 先确认文件真实存在，避免把拼错或已删除的路径登记成空节点。
          await access(absolute).catch(() => {
            throw new Error(`媒体文件不存在，无法补落点：${file.path}`);
          });
          return { ...file, path: relative(cwd, absolute).replaceAll("\\", "/") };
        }));
        const result = await placeExistingMedia(canvas, files, signal);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
      },
    });
  }
  if (!names.has("shotPlanCheck")) {
    names.add("shotPlanCheck");
    tools.push({
      name: "shotPlanCheck",
      label: "镜头计划校验",
      description: "校验 ShotIR、模型能力、时长及可判定的物理冲突；不做视觉验收。",
      promptSnippet: "需要时显式校验镜头计划的结构、可判定物理冲突与创作经验提示。",
      promptGuidelines: [
        "只有需要显式校验或查看节拍密度等经验提示时才调用 shotPlanCheck；普通生成不要求先调用。",
        "字段按公开 ShotIR schema 填写；校验只覆盖结构与可判定冲突，不代表画面验收。",
      ],
      parameters: z.toJSONSchema(z.strictObject({
        plan: shotIrSchema,
        prompt: z.string().trim().max(100000).optional().describe("准备提交的创作补充/最终正文，用于镜头冲突检查"),
        firstFramePrompt: z.string().trim().max(100000).optional().describe("首帧提示词，用于检查首帧与 ShotIR 的镜头冲突"),
        duration: z.number().finite().positive().max(3600).optional().describe("实际 request.duration；提供时要求与 plan.timeline.durationSeconds 一致"),
        providerId: z.string().trim().min(1).max(96).optional().describe("本次已解析的供应商；与 modelId 同时提供时按真实能力校验时长与参考数"),
        modelId: z.string().trim().min(1).max(256).optional().describe("本次已解析的模型；与 providerId 同时提供时按真实能力校验时长与参考数"),
        referenceCount: z.number().int().nonnegative().max(256).optional().describe("本次实际挂载的参考媒体总数；与模型上限一起校验"),
      }), { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params) {
        const input = params as { plan: unknown; prompt?: string; firstFramePrompt?: string; duration?: number; providerId?: string; modelId?: string; referenceCount?: number };
        const modelIssues: { path: string; code: string; message: string; severity: "error" }[] = [];
        let maxDurationSeconds: number | undefined;
        let maxReferences: number | undefined;
        let allowedDurations: number[] = [];
        if (input.providerId && input.modelId) {
          let catalog: Awaited<ReturnType<typeof listMediaModels>> | undefined;
          try {
            catalog = await listMediaModels();
          } catch (error) {
            // ACT: 能力目录读不到时不能静默跳过模型校验；明确告知本次只完成了结构校验。
            modelIssues.push({
              path: "providerId/modelId", code: "model_catalog_unavailable", severity: "error",
              message: `媒体模型能力目录不可用：${error instanceof Error ? error.message : String(error)}；本次没有完成真实模型能力校验，不能按已通过处理`,
            });
          }
          if (catalog) {
            const model = catalog.find(item => item.providerId === input.providerId && item.modelId === input.modelId && item.type === "video");
            if (!model) {
              modelIssues.push({
                path: "providerId/modelId", code: "model_not_found", severity: "error",
                message: `能力目录中找不到视频模型 ${input.providerId}/${input.modelId}；请先用 listMediaModels 核对真实模型，不能按未知模型通过校验`,
              });
            } else {
              const durations = (model.durationResolutionMap ?? []).flatMap(item => item.duration);
              allowedDurations = [...new Set(durations)];
              if (durations.length) maxDurationSeconds = Math.max(...durations);
              const limits = model.referenceLimits;
              if (limits) maxReferences = [limits.image, limits.video, limits.audio].reduce<number>((total, value) => total + (value ?? 0), 0) || undefined;
            }
          }
        } else if (input.providerId || input.modelId) {
          modelIssues.push({
            path: "providerId/modelId", code: "model_pair_incomplete", severity: "error",
            message: "providerId 与 modelId 必须同时提供；只传其中一个无法校验真实模型能力，也不能猜测另一个",
          });
        }
        const validation = validateShotIr(input.plan, {
          ...(input.duration !== undefined ? { expectedDurationSeconds: input.duration } : {}),
          ...(maxDurationSeconds !== undefined ? { maxDurationSeconds } : {}),
          ...(input.referenceCount !== undefined ? { referenceCount: input.referenceCount } : {}),
          ...(maxReferences !== undefined ? { maxReferences } : {}),
          experienceHints: true,
        });
        const issues = [...modelIssues, ...validation.issues];
        if (validation.value && allowedDurations.length && !allowedDurations.includes(validation.value.timeline.durationSeconds)) {
          issues.push({
            path: "timeline.durationSeconds", code: "duration_not_supported",
            message: `计划时长 ${validation.value.timeline.durationSeconds}s 不在模型支持档位：${allowedDurations.join("、")}s`,
            severity: "error",
          });
        }
        const cameraIssues = validation.value ? checkShotCameraConsistency(validation.value, [
          ...(input.firstFramePrompt ? [{ source: "首帧提示词", text: input.firstFramePrompt }] : []),
          ...(input.prompt ? [{ source: "提交的 prompt", text: input.prompt }] : []),
        ]) : [];
        issues.push(...cameraIssues);
        // ACT: 节拍数量通过不代表创作负载合理。长时长单镜同时承载多个动作/状态变化时，只提示路线风险，
        // 不把它当 error 门禁；是否多镜由用户在本轮路线选择里明确决定。
        if (validation.value
          && validation.value.timeline.durationSeconds >= 8
          && (validation.value.timeline.beats.length >= 3 || validation.value.action.length >= 3)) {
          issues.push({
            path: "timeline",
            code: "single_shot_action_load",
            severity: "warning",
            message: `这条镜头 ${validation.value.timeline.durationSeconds}s 内排了 ${validation.value.timeline.beats.length} 拍、${validation.value.action.length} 个动作；产品特写、人物表演、屏幕变化或多个状态变化默认推荐多镜剪辑，单镜原则上只承担一个主要动作和一个主要状态变化。请确认当前是用户明确选择的单条路线，而不是因为模型支持长时长就默认一镜；如果改多镜，说明机位、生成次数和一致性风险。`,
          });
        }
        const result = {
          ok: !issues.some(issue => issue.severity === "error"),
          errors: issues.filter(issue => issue.severity === "error").length,
          warnings: issues.filter(issue => issue.severity === "warning").length,
          issues,
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
      },
    });
  }
  if (includeMcp) tools.push(...await createMcpAgentTools());
  unavailableToolsBySet.set(tools, unavailableTools);
  latestUnavailableTools = [...unavailableTools];
  if (!activeGrant) {
    for (let index = 0; index < tools.length; index += 1) tools[index] = installToolArgumentPreparation(tools[index]!);
    return tools;
  }
  const allowedTools = filterToolsByGrant(tools, activeGrant);
  // 过滤/包装后的数组也登记不可用工具，供系统提示说明缺少哪些能力。
  unavailableToolsBySet.set(allowedTools, unavailableTools);
  const guardedTools = guardToolsByGrant(allowedTools, activeGrant);
  unavailableToolsBySet.set(guardedTools, unavailableTools);
  for (let index = 0; index < guardedTools.length; index += 1) guardedTools[index] = installToolArgumentPreparation(guardedTools[index]!);
  return guardedTools;
}
