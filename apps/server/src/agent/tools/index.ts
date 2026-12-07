import { t } from "@/lib/i18n";
import { listMediaModels, resolveMediaRequestWithFallback, contextIrEnabled, enhanceContextIr } from "@/utils/media/generation";
import { submitMediaTask, waitForMediaTask } from "@/utils/media/tasks";
import { validateReferenceMedia } from "@/utils/media/validateReferenceMedia";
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
import type { CanvasContext, QuestionAnswer, QuestionContext, TimelineContext, ToolContext, ToolFiles, MediaGenerationRequest, GeneratedMedia, MediaGenerationBlocked, MediaBatchResult, MediaBatchItemResult, MediaPromptEnhancementReceipt } from "@easyvideogen/tools-scaffold/runtime";
import { asrRequestSchema } from "@easyvideogen/tools-scaffold/runtime";
import conf from "@/utils/conf";
import { isWithin, resolveWorkspacePath, writeWorkspaceFile, renameWorkspaceFile, removeWorkspaceFile, lockWorkspaceFiles, protectWorkspaceRoot } from "@/utils/workspace/files";
import { listTools, loadTool, validateToolConfig } from "@/utils/plugins/tools";
import { createSkillContext } from "@/agent/skills";
import { createAssetContext } from "@/agent/assets";
import { readDocument } from "@/utils/documents";
import { createMcpAgentTools } from "@/utils/mcp/servers";
import { createTimelineTools } from "./timeline";
import { placeExistingMedia, reserveGenerationNode } from "@/agent/runtime/canvasPlacement";
import { getMediaToolCallId, getMediaToolRunId, getMediaToolControl, estimateMediaBudget, getMediaBudgetDecision, decideMediaBudget, claimMediaBudgetPrompt, releaseMediaBudgetPrompt, clearMediaBudgetDecision, withMediaBudgetLock, isMediaBudgetEstimateCurrent, isMediaBudgetApproved, isMediaToolUnattended, isMediaAutoAuthorizationCurrent, hasPendingMediaInput, type BudgetDecision, type BudgetLineInput } from "@/utils/media/budget";
import type { AgentRunControl } from "@/agent/runtime/control";
import { stableStringify } from "@/utils/media/modelOverrides";
import { createHash } from "node:crypto";
import { z } from "zod";
import { checkShotCameraConsistency, shotIrSchema, validateShotIr } from "@easyvideogen/node-shared/shot";

const unavailableToolsBySet = new WeakMap<readonly ToolDefinition[], string[]>();
let latestUnavailableTools: string[] = [];

export function getUnavailableAgentTools(tools?: readonly ToolDefinition[]) {
  return [...(tools ? unavailableToolsBySet.get(tools) ?? [] : latestUnavailableTools)];
}

type ContextIrState = {
  enabled: boolean;
  status?: "succeeded" | "failed";
  usage?: Record<string, unknown>;
  error?: string;
};

type PreparedMediaGeneration = {
  resolved: MediaGenerationRequest & { providerId: string; modelId: string };
  adjustments: Awaited<ReturnType<typeof validateReferenceMedia>>["adjustments"];
  line: BudgetLineInput;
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
    `时长：${request.duration ?? "未指定"} 秒`,
    `分辨率：${request.resolution ?? "未指定"}`,
    ...(request.ratio ? [`比例：${request.ratio}`] : []),
    ...(request.generateAudio !== undefined ? [`生成音频：${request.generateAudio ? "是" : "否"}`] : []),
    ...mediaReferenceLines(request),
  ].join("\n");
}

function promptConfirmation(estimate: Awaited<ReturnType<typeof estimateMediaBudget>>, prepared: readonly PreparedMediaGeneration[]) {
  const narrative = prepared.filter(item => item.resolved.purpose === "narrativeShot");
  const details = prepared.map((item, index) => `${prepared.length > 1 ? `第 ${index + 1} 条：` : ""}${mediaRequestDetail(item.resolved)}`).join("\n\n");
  return {
    ...(narrative.length ? { question: narrative.length === 1
      ? narrative[0]!.resolved.prompt
      : narrative.map(item => `【第 ${prepared.indexOf(item) + 1} 条最终 Prompt】\n${item.resolved.prompt}`).join("\n\n") } : {}),
    details,
    narrativeCount: narrative.length,
    total: estimate.totalQuantity,
  };
}


type MediaGenerationInput = MediaGenerationRequest & { force?: boolean };

function takeForce(request: MediaGenerationInput) {
  const { force, ...rest } = request;
  return { force: force === true ? true : undefined, request: rest as MediaGenerationRequest };
}

type GenerationNodeScan = {
  id?: unknown;
  type?: unknown;
  data?: {
    lineage?: { shotId?: unknown };
    provenance?: { shotId?: unknown };
    versions?: { state?: unknown; media?: { url?: unknown } }[];
    outputs?: Record<string, { dataType?: unknown; value?: unknown }>;
  };
};

function generationNodeShotIds(node: GenerationNodeScan) {
  const values = [node.data?.lineage?.shotId, node.data?.provenance?.shotId]
    .filter((value): value is string => typeof value === "string" && !!value.trim())
    .map(value => value.trim());
  return [...new Set(values)];
}

function generationNodeShotId(node: GenerationNodeScan) {
  const values = generationNodeShotIds(node);
  return values.length === 1 ? values[0] : undefined;
}

/** 只有真正没有产物版本、也没有媒体输出的生成节点才算“空节点”，已有输出绝不删除或覆盖。 */
function generationNodeHasOutput(node: GenerationNodeScan) {
  if (Array.isArray(node.data?.versions) && node.data.versions.length) return true;
  return Object.values(node.data?.outputs ?? {}).some(output => output?.value !== undefined && output?.value !== null);
}

async function scanGenerationNodes(canvas: CanvasContext, mediaType: "image" | "video", signal?: AbortSignal) {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await canvas.call({ name: "findCanvasNodes", args: { limit: 100, ...(cursor ? { cursor } : {}) } }, signal) as { nodes?: { id?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    for (const node of page.nodes ?? []) if (typeof node.id === "string" && node.id) ids.push(node.id);
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);
  const nodes: GenerationNodeScan[] = [];
  const expected = `remote-${mediaType}GenerationNode`;
  for (let offset = 0; offset < ids.length; offset += 20) {
    const result = await canvas.call({
      name: "getCanvasNodes",
      args: { nodeIds: ids.slice(offset, offset + 20), fields: ["type", "data"], dataKeys: ["lineage", "provenance", "versions", "outputs"] },
    }, signal) as { nodes?: GenerationNodeScan[] };
    for (const node of result.nodes ?? []) {
      if (typeof node.type !== "string" || (node.type !== expected && node.type !== `${mediaType}GenerationNode`)) continue;
      if (typeof node.id === "string" && node.id) nodes.push(node);
    }
  }
  return nodes;
}

/**
 * ACT: 付费提交前解析唯一目标生成节点，并让最终落点复用同一 nodeId。
 * - 显式 targetNodeId：必须存在、类型正确；有 shotId 时不得指向别的镜头。
 * - 未传时：只复用当前 shotId 唯一对应的空生成节点；0 个才新建，多个必须报错，不任选。
 */
async function resolveTargetGenerationNode(canvas: CanvasContext | undefined, mediaType: "image" | "video", request: MediaGenerationRequest, signal?: AbortSignal) {
  const requestedTarget = (request as MediaGenerationRequest & { targetNodeId?: unknown }).targetNodeId;
  const requestTarget = typeof requestedTarget === "string" && requestedTarget.trim() ? requestedTarget.trim() : undefined;
  const shotId = typeof request.shotId === "string" && request.shotId.trim() ? request.shotId.trim() : undefined;
  if (!canvas) return requestTarget;
  if (requestTarget) {
    const node = (await scanGenerationNodes(canvas, mediaType, signal)).find(item => item.id === requestTarget);
    if (!node) throw new Error(`targetNodeId ${requestTarget} 不存在或不是 ${mediaType} 生成节点；本次没有提交付费任务，请修正目标节点后重试`);
    const nodeShots = generationNodeShotIds(node);
    if (shotId && nodeShots.some(value => value !== shotId)) {
      throw new Error(`targetNodeId ${requestTarget} 已属于镜头 ${nodeShots.join("、")}，与本次镜头 ${shotId} 不一致；本次没有提交付费任务`);
    }
    if (nodeShots.length > 1) {
      throw new Error(`targetNodeId ${requestTarget} 的 lineage/provenance 同时指向多个 shotId（${nodeShots.join("、")}），无法证明唯一归属；本次没有提交付费任务`);
    }
    return requestTarget;
  }
  if (!shotId) return undefined;
  const nodes = await scanGenerationNodes(canvas, mediaType, signal);
  const conflicting = nodes.filter(node => !generationNodeHasOutput(node)
    && generationNodeShotIds(node).length > 1 && generationNodeShotIds(node).includes(shotId));
  if (conflicting.length) {
    throw new Error(`镜头 ${shotId} 对应的空生成节点存在 shotId 冲突：${conflicting.map(node => `${String(node.id)}（${generationNodeShotIds(node).join("、")}）`).join("；")}；无法唯一确定归属，本次没有提交付费任务`);
  }
  const candidates = nodes.filter(node => generationNodeShotId(node) === shotId && !generationNodeHasOutput(node));
  if (candidates.length > 1) {
    throw new Error(`镜头 ${shotId} 对应 ${candidates.length} 个空 ${mediaType} 生成节点（${candidates.map(node => node.id).join("、")}）；无法唯一确定目标，本次没有提交付费任务，请先删除多余空节点或显式传 targetNodeId`);
  }
  const candidateId = candidates[0]?.id;
  return typeof candidateId === "string" && candidateId ? candidateId : undefined;
}

async function prepareMediaGeneration(cwd: string, mediaType: "image" | "video", request: MediaGenerationInput): Promise<PreparedMediaGeneration> {
  const { force, request: original } = takeForce(request);
  const control = getMediaToolControl();
  const runId = getMediaToolRunId();
  // ACT: 无人值守视频只在用户和节点都没有指定分辨率时补 768P；比例由媒体工具已有的无人值守优先级决定。
  const generationRequest = isMediaToolUnattended()
    ? {
      ...original,
      // ACT: 自动授权只在本次 run 内有效；把 run 标识纳入参数哈希，新 run 不会命中上一轮的预算决定。
      ...(runId ? { unattendedRunId: runId } : {}),
      ...(control ? { unattendedControlRevision: control.controlRevision } : {}),
      ...(mediaType === "video" && original.resolution === undefined ? { resolution: "768P" } : {}),
    }
    : original;
  const sourceRatio = typeof generationRequest.ratio === "string" ? generationRequest.ratio : undefined;
  const validation = await validateReferenceMedia(cwd, mediaType, generationRequest);
  if (validation.issues.length) {
    throw Object.assign(new Error(`参考媒体不符合目标模型要求：${validation.issues.map(issue => issue.message).join("；")}`), { issues: validation.issues });
  }
  const resolved = await resolveMediaRequestWithFallback({
    ...generationRequest,
    ...validation.request,
    ...(validation.adjustments.length ? { capabilityAdjustments: validation.adjustments } : {}),
  }, mediaType);
  return {
    resolved,
    adjustments: validation.adjustments,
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
  ].join("\n");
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
      // ACT: ContextIR 是独立计费步骤，不允许无人值守 auto 自动放行；只有真实用户确认才调用。
      approved = strictConfirmation(answer) && answer.resolution?.by === "user";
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
  if (estimate.overProjectCount && estimate.policy.onCountExceed === "block") {
    decideMediaBudget(cwd, { estimateId: estimate.estimateId, action: "cancel", approvedShotIds: [], decidedAt: new Date().toISOString(), by: "policy" }, estimate.lines, estimate.policy);
    clearMediaBudgetDecision(cwd, estimate.estimateId);
    releaseMediaBudgetPrompt(cwd, estimate.estimateId);
    if (contextIrSummary) sendWarning?.(`本批因项目条数上限被阻止，未提交视频。\n${contextIrSummary}`, `mediaBudget:${estimate.estimateId}`);
    return { blocked: { blocked: true, estimateId: estimate.estimateId, reason: "projectLimit", totalQuantity: estimate.totalQuantity } };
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
    // ACT: 自动回答的授权代次必须在提问前固定；关闭无人值守或中途换代后不能把回答当成当前授权。
    const autoAuthControl = getMediaToolControl();
    const autoAuthRevision = autoAuthControl?.controlRevision;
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
          // ACT: 只有常规最终 Prompt/预算确认在无人值守模式可自动放行；ContextIR 和项目中硬上限仍走独立门。
          unattendedAllowed: !estimate.overProjectCount && !estimate.overShotIds.length,
          // ACT: 最终 Prompt 确认卡保留始终可见的补充入口；ContextIR 授权等其他 confirm 卡不开启。
          ...(confirmation.narrativeCount ? { freeText: true } : {}),
          impact: [budgetImpact, confirmation.details, promptNote, contextIrSummary].filter(Boolean).join("\n\n"),
        }, signal);
        reason = answer.reason;
        supplement = answer.supplement;
        approved = strictConfirmation(answer);
        answeredBy = answer.resolution?.by === "auto" ? "auto" : answer.resolution?.by === "user" ? "user" : undefined;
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
    if (answeredBy === "auto" && !(autoAuthControl
      && isMediaAutoAuthorizationCurrent({ unattendedRunId: autoAuthControl.runId, unattendedControlRevision: autoAuthRevision }))) {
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
      ...(approved && answeredBy === "auto" && autoAuthControl
        ? { unattendedRunId: autoAuthControl.runId, unattendedControlRevision: autoAuthRevision }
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
type SubmittedBatchItem = { index: number; id: string; cacheHit?: boolean; result?: GeneratedMedia[] };

function cachedSubmissionMedia(submission: MediaTaskSubmission) {
  return "cacheHit" in submission && submission.cacheHit
    ? submission.result.map(asset => ({ ...asset, cacheHit: true }))
    : undefined;
}

function settleSubmission(submission: MediaTaskSubmission, signal?: AbortSignal) {
  return cachedSubmissionMedia(submission) ?? waitForMediaTask(submission.id, signal);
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

async function generateWithPersistentTask(cwd: string, mediaType: "image" | "video", request: MediaGenerationInput, signal?: AbortSignal, question?: QuestionContext, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void, canvas?: CanvasContext): Promise<{ media: GeneratedMedia[]; request: MediaGenerationRequest & { providerId: string; modelId: string }; contextIr?: MediaPromptEnhancementReceipt } | MediaGenerationBlocked> {
  // ACT: 目标节点必须在任何预算估算/供应商提交前确定，最终落点复用同一 nodeId。
  const targetNodeId = await resolveTargetGenerationNode(canvas, mediaType, request, signal);
  const reservationOwner = getMediaToolCallId();
  if (targetNodeId && canvas && reservationOwner && !reserveGenerationNode(canvas.id, targetNodeId, reservationOwner)) {
    throw new Error(`生成节点 ${targetNodeId} 已被另一个运行中的任务预留，不能同时复用；本次没有提交付费任务，请等待对方落点完成`);
  }
  const prepared = await prepareMediaGeneration(cwd, mediaType, { ...request, ...(targetNodeId ? { targetNodeId } : {}) });
  // ACT: 剧情镜头必须让用户看到最终 Prompt 再计费；条数未超限也不能绕过这两张确认卡。
  const requiresPromptConfirmation = prepared.resolved.purpose === "narrativeShot";
  await markContextIrTargets(cwd, mediaType, [prepared], signal);
  const gate = await withMediaBudgetLock(cwd, async () => {
    // ACT: 重新估算必须在锁内，批量并行的 N 个工具调用才能看到彼此刚建的在途任务行。
    const estimate = await estimateMediaBudget(cwd, [prepared.line]);
    if (!requiresPromptConfirmation && !estimate.overProjectCount && !estimate.overShotIds.length) {
      if (hasPendingMediaInput()) return { estimate, pendingInput: true };
      if (unattendedRequestRevoked(prepared.resolved) || productAuthorizationRevoked(prepared.resolved)) return { estimate, autoRevoked: true };
      return { estimate, submission: submitMediaTask(cwd, mediaType, prepared.resolved, { origin: "tool", sessionFile, ...(prepared.force ? { force: true } : {}) }) };
    }
    return { estimate };
  });
  if ("pendingInput" in gate) return pendingInputBlock(gate.estimate.estimateId, gate.estimate.totalQuantity);
  if ("autoRevoked" in gate) return unattendedCancelledBlock(gate.estimate.estimateId, gate.estimate.totalQuantity);
  if (gate.submission) {
    const contextIr = contextIrReceipt(prepared.contextIr);
    const media = await settleSubmission(gate.submission, signal);
    recordRunVideoTargetRatio(mediaType, media.length ? [{ ratio: prepared.resolved.ratio, controlRevision: prepared.resolved.unattendedControlRevision }] : []);
    return { media, request: prepared.resolved, ...(contextIr ? { contextIr } : {}) };
  }
  let pendingEstimate = gate.estimate;
  let contextIrSummary = "";
  if (requiresPromptConfirmation) {
    // ACT: 项目上限硬阻止时先返回，不能先花掉一次独立的 ContextIR 费用。
    if (pendingEstimate.overProjectCount && pendingEstimate.policy.onCountExceed === "block") {
      const blocked = await confirmMediaBudget(cwd, pendingEstimate, signal, question, sendWarning, [prepared]);
      if (blocked.blocked) return blocked.blocked;
    }
    const authorizationBlocked = await authorizeContextIr([prepared], pendingEstimate, signal, question, sendWarning);
    if (authorizationBlocked) return authorizationBlocked;
    const enhancementBlocked = await applyContextIr(cwd, [prepared], pendingEstimate, signal, sendWarning);
    if (enhancementBlocked) return enhancementBlocked;
    // ACT: 第二次确认前锁定正文并重算哈希；确认卡、预算行、任务快照和提交请求使用同一份 resolved。
    lockNarrativePrompt(prepared);
    pendingEstimate = await estimateMediaBudget(cwd, [prepared.line]);
    contextIrSummary = contextIrNote([prepared]);
  }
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
    return { submission: submitMediaTask(cwd, mediaType, prepared.resolved, { origin: "tool", sessionFile, ...(prepared.force ? { force: true } : {}) }) };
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
  const submission = outcome.submission;
  const contextIr = contextIrReceipt(prepared.contextIr);
  const media = await settleSubmission(submission, signal);
  recordRunVideoTargetRatio(mediaType, media.length ? [{ ratio: prepared.resolved.ratio, controlRevision: prepared.resolved.unattendedControlRevision }] : []);
  return { media, request: prepared.resolved, ...(contextIr ? { contextIr } : {}) };
}

/** Agent 批量工具：整批一次估算与确认，逐条提交并以 index 对回原始请求。 */
async function generateBatchWithPersistentTask(cwd: string, mediaType: "image" | "video", requests: MediaGenerationInput[], signal?: AbortSignal, question?: QuestionContext, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void, canvas?: CanvasContext): Promise<MediaBatchResult> {
  const prepared: PreparedMediaGeneration[] = [];
  const usedTargets = new Set<string>();
  for (const request of requests) {
    // ACT: 批量同样在付费提交前逐条解析目标节点；同一目标不能被两个请求同时占用。
    const targetNodeId = await resolveTargetGenerationNode(canvas, mediaType, request, signal);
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
    prepared.push(await prepareMediaGeneration(cwd, mediaType, { ...request, ...(targetNodeId ? { targetNodeId } : {}) }));
  }
  await markContextIrTargets(cwd, mediaType, prepared, signal);
  let lines = prepared.map(item => item.line);
  // ACT: 批内含剧情镜头时整批都要先展示最终 Prompt；逐条提交仍使用各自已确认的同一份正文。
  const requiresPromptConfirmation = prepared.some(item => item.resolved.purpose === "narrativeShot");
  const gate = await withMediaBudgetLock(cwd, async () => {
    const estimate = await estimateMediaBudget(cwd, lines);
    if (!requiresPromptConfirmation && !estimate.overProjectCount && !estimate.overShotIds.length) {
      if (hasPendingMediaInput()) return { estimate, pendingInput: true };
      if (prepared.some(item => unattendedRequestRevoked(item.resolved) || productAuthorizationRevoked(item.resolved))) return { estimate, autoRevoked: true };
      return { estimate, submissions: prepared.map(item => submitMediaTask(cwd, mediaType, item.resolved, { origin: "tool", sessionFile, ...(item.force ? { force: true } : {}) })) };
    }
    return { estimate };
  });
  if ("pendingInput" in gate) return pendingInputBlock(gate.estimate.estimateId, gate.estimate.totalQuantity);
  if ("autoRevoked" in gate) return unattendedCancelledBlock(gate.estimate.estimateId, gate.estimate.totalQuantity);
  let pendingEstimate = gate.estimate;
  let contextIrSummary = "";
  let submitted: SubmittedBatchItem[] | undefined = gate.submissions?.map((submission, index) => ({
    index, id: submission.id,
    ...("cacheHit" in submission ? { cacheHit: true, result: submission.result } : {}),
  }));
  if (!submitted && requiresPromptConfirmation) {
    // ACT: 项目上限硬阻止时先返回，不能先花掉独立的 ContextIR 费用。
    if (pendingEstimate.overProjectCount && pendingEstimate.policy.onCountExceed === "block") {
      const blocked = await confirmMediaBudget(cwd, pendingEstimate, signal, question, sendWarning, prepared);
      if (blocked.blocked) return blocked.blocked;
    }
    const authorizationBlocked = await authorizeContextIr(prepared, pendingEstimate, signal, question, sendWarning);
    if (authorizationBlocked) return authorizationBlocked;
    const enhancementBlocked = await applyContextIr(cwd, prepared, pendingEstimate, signal, sendWarning);
    if (enhancementBlocked) return enhancementBlocked;
    for (const item of prepared) {
      if (item.resolved.purpose === "narrativeShot") lockNarrativePrompt(item);
    }
    lines = prepared.map(item => item.line);
    pendingEstimate = await estimateMediaBudget(cwd, lines);
    contextIrSummary = contextIrNote(prepared);
  }
  if (!submitted) {
    const confirmation = await confirmMediaBudget(cwd, pendingEstimate, signal, question, sendWarning, prepared, contextIrSummary);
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
      if (prepared.some(item => productAuthorizationRevoked(item.resolved))) return { productAuthorizationStale: true as const };
      const approved = prepared.map(item => isMediaBudgetApproved(cwd, pendingEstimate.estimateId, item.line, current.policy));
      // ACT: 整批一次确认；任一条不再满足批准条件时整批不提交，避免旧授权或参数变化制造半批。
      if (approved.some(value => !value)) return { notApproved: true as const };
      return {
        submitted: prepared.map((item, index) => {
          const submission = submitMediaTask(cwd, mediaType, item.resolved, { origin: "tool", sessionFile, ...(item.force ? { force: true } : {}) });
          return {
            index, id: submission.id,
            ...("cacheHit" in submission ? { cacheHit: true, result: submission.result } : {}),
          };
        }),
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
  }
  const results = await Promise.all(prepared.map(async (item, index): Promise<MediaBatchItemResult> => {
    const contextIr = contextIrReceipt(item.contextIr);
    const task = submitted!.find(entry => entry.index === index);
    if (!task) return { index, error: "预算确认未通过，本条未提交", request: item.resolved, ...(contextIr ? { contextIr } : {}) };
    try {
      return { index, media: task.cacheHit && task.result ? task.result.map(asset => ({ ...asset, cacheHit: true })) : await waitForMediaTask(task.id, signal), request: item.resolved, ...(contextIr ? { contextIr } : {}) };
    } catch (error) {
      return { index, error: error instanceof Error ? error.message : String(error), request: item.resolved, ...(contextIr ? { contextIr } : {}) };
    }
  }));
  recordRunVideoTargetRatio(mediaType, results.flatMap(result => result.media?.length
    ? [{ ratio: result.request?.ratio, controlRevision: result.request?.unattendedControlRevision }]
    : []));
  return { results };
}

export function createAgentToolContext(cwd: string, config: Record<string, unknown> = {}, canvas?: CanvasContext, question?: QuestionContext, workspaceAvailable = true, timeline?: TimelineContext, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void): ToolContext {
  const skillsDirectory = join(dirname(conf.path), "skills");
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
    cwd, config, files, resolvePath, writeFile: files.writeFile, canvas, timeline, question,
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
      generateImage: (request, signal) => generateWithPersistentTask(cwd, "image", request, signal, question, sessionFile, sendWarning, canvas),
      generateVideo: (request, signal) => generateWithPersistentTask(cwd, "video", request, signal, question, sessionFile, sendWarning, canvas),
      generateBatch: (mediaType: "image" | "video", requests: MediaGenerationRequest[], signal?: AbortSignal) => generateBatchWithPersistentTask(cwd, mediaType, requests, signal, question, sessionFile, sendWarning, canvas),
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

export async function createAgentTools(cwd: string, canvas?: CanvasContext, question?: QuestionContext, includeMcp = true, timeline?: TimelineContext, sessionFile?: string, sendWarning?: (message: string, blockId: string) => void, control?: AgentRunControl): Promise<ToolDefinition[]> {
  const tools: ToolDefinition[] = [];
  const unavailableTools: string[] = [];
  const names = new Set<string>();
  const context = createAgentToolContext(cwd, {}, canvas, question, true, timeline, sessionFile, sendWarning);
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
        tools.push({
          ...tool,
          promptGuidelines: [
            ...(metadata.prompt ? [metadata.prompt] : []),
            ...(tool.promptGuidelines ?? []),
          ],
        });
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
  for (const tool of createTimelineTools(cwd, timeline, control)) {
    if (!tool.name || typeof tool.execute !== "function") throw new Error(t`时间轴工具返回了无效的工具`);
    if (names.has(tool.name)) throw new Error(t`工具名称重复：${tool.name}`);
    names.add(tool.name);
    // ACT: 无人值守本轮已确定视频目标比例时，仅补充缺失的 targetRatio；显式 targetRatio 不覆盖。
    // 多镜头成功产物比例冲突时阻断导出，不能替用户任选一个比例。
    if (tool.name === "exportTimeline" && control) {
      const execute = tool.execute;
      tool.execute = ((toolCallId, params, signal, onUpdate, context) => {
        const hasExplicit = !!params && typeof params === "object" && Object.hasOwn(params, "targetRatio") && (params as { targetRatio?: unknown }).targetRatio !== undefined;
        // ACT: 比例冲突时只有明确的最终导出比例能继续（允许等比补边）；否则要求新建任务或先明确改比例再生成。
        if (control.unattended && control.targetRatioConflict && !hasExplicit) {
          throw Object.assign(new Error(`无人值守导出已阻止：${control.targetRatioConflict}；请显式提交最终 targetRatio（允许等比补边），或新建任务后重做，不能取最后一个生成比例继续导出。`), { code: "AGENT_UNATTENDED_TARGET_RATIO_CONFLICT" });
        }
        // ACT: 新输入后旧比例目标已失效；在拿到当前代次成功生成前只认显式 targetRatio，不能回填旧值。
        const targetRatio = control.unattended && !hasExplicit && !control.targetRatioResetPending ? control.targetRatio : undefined;
        return execute(
          toolCallId,
          targetRatio ? { ...(params as Record<string, unknown>), targetRatio } as typeof params : params,
          signal,
          onUpdate,
          context,
        );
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
      description: "把已经生成在工作区里的图片、视频或音频登记到当前画布，不调用供应商、不重新生成、不产生费用。只用于产物已经在磁盘上、但画布没有对应节点（落点失败、会话中断、手工生成）的情况。画布已有同一文件输出时跳过并返回原节点，不会重复建节点。",
      promptSnippet: "产物已生成但画布缺节点时补落点，不重新生成",
      promptGuidelines: [
        "看到工具结果或用户指出文件已在工作区、画布却没有对应节点时，先补落点，禁止因此重新生成。",
        "补落点前确认路径属于当前工作区；返回 skipped 表示画布已有该文件节点，直接使用原节点。",
        "补落点只登记节点与血缘，不补写缺失的模型参数、不恢复生成合同；需要重生成时另走生成工具。",
      ],
      parameters: z.toJSONSchema(z.strictObject({
        files: z.array(z.strictObject({
          path: z.string().trim().min(1).max(1024).describe("工作区相对路径，如 assets/generated/xxx.png"),
          prompt: z.string().trim().max(100000).optional().describe("该产物生成时的提示词或说明；只写入血缘，不启动生成"),
          label: z.string().trim().min(1).max(200).optional().describe("画布节点显示名；缺省用提示词摘要或文件名"),
          shotId: z.string().trim().min(1).max(128).optional().describe("该产物对应的镜头 ID；已知时填写以保持血缘"),
        })).min(1).max(50),
      }), { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        const input = params as { files: { path: string; prompt?: string; label?: string; shotId?: string }[] };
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
      description: "按 ShotIR 的公开 Zod schema 校验结构化镜头计划：结构与枚举、出手/持物/持有人/接触主体引用、接触手是否空闲、节拍数量与最短时长、对白语速、计划时长与实际请求时长；传入 providerId/modelId/referenceCount 时还会按真实模型校验时长与参考数上限。可选 prompt/首帧提示词会一并做高置信镜头冲突检查。它不做视觉验收，不检查画面里实际有几支笔或手，不校验跨拍状态机，也不校验一拍内动作链密度。error 必须修正；warning 要在生成前先处理或明确接受，不能把 0 error 说成完整画面物理验收。",
      promptSnippet: "提交生成前校验镜头计划的结构与可判定物理冲突",
      promptGuidelines: [
        "narrativeShot/productShot 的 generateVideo 与生成批次视频条目在提交前先调用 shotPlanCheck，把 error 修到 0；提交入口会重新校验同一份计划。purpose=asset 的通用视频不需要 ShotIR，不调用本工具，也不得伪造已通过本门禁。",
        "plan 直接按公开 schema 填写，字段必须完整：version、subject、props、environment、action、shotSize、cameraAngle、cameraMove、optics、lighting、colorGrade、microDetail、timeline（含 durationSeconds 与 beats）、audio、consistencyAnchors。先读 schema 再填，不要靠试错猜结构。",
        "hands 的值写 free 或 props 里的道具 id；有身体接触时接触双方的手必须登记状态且空闲。timeline.durationSeconds 必须等于实际 request.duration；节拍数量超出预算时拆段，不要压缩每拍硬塞。",
        "把准备提交的 prompt 和首帧提示词一并传给 shotPlanCheck，高置信镜头冲突会在生成前作为 error 返回；低置信站位提示是 warning，不能当成已通过视觉验收。",
        "人群只在剧本、用户设定或明确设计提案要求时写，不因场所是公共场所就强制加人。",
        "校验结果只在工具返回里；向用户汇报时说明通过了哪些结构与物理检查，未看图的项写“未核验”。",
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
  return tools;
}
