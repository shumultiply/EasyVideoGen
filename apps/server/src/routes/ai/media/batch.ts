import { Router } from "express";
import { z } from "zod";
import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { mkdir, readFile, readdir, writeAtomic } from "@easyvideogen/file";
import { imageGenerationSchema, videoGenerationSchema } from "@easyvideogen/tool-media-generation/runtime";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { getAgentRunControlByRun, getAgentRunControlBySession, hasPendingAgentInput, isAgentRunControlActive, isAutoAuthorizationCurrent, productionReconcileBlockedError, type AgentRunControl } from "@/agent/runtime/control";
import { assertBridgeExecutorCurrent, readBridgeOperation } from "@/agent/runtime/bridgeOps";
import { resolveWorkspaceTargetGenerationNode } from "@/agent/tools/generationTarget";
import { translateMessage, validationOptions } from "@/lib/i18n";
import { referenceMediaValidationMessage, validateReferenceMedia } from "@/utils/media/validateReferenceMedia";
import { stableStringify } from "@/utils/media/modelOverrides";
import { assertSlotRegenerationAllowed, linkCachedMediaCandidate, mediaAssetSlot, mediaRequestContentVersion, mediaRequestFrameRole, mediaRequestReferences, mediaRequestSubjectIds, readProductionIdentity, reacquireProductionCapacity, reserveProductionCapacity, resolveProductionCapacity } from "@/agent/runtime/productionState";
import type { GeneratedMedia, MediaGenerationRequest } from "@easyvideogen/tools-scaffold/runtime";
import { readVideoContinuation, videoContinuationFrameProblems, type VideoContinuation } from "@easyvideogen/node-shared/videoSettings";
import { storyboardShotIdFromIncomingEdges, videoVersionShotId, type ShotAttributionEdge } from "@easyvideogen/node-shared/shotAttribution";
import type { BudgetEstimate } from "@/utils/media/budget";
import { decideMediaTaskSubmission, findCachedMediaTaskResult, mediaTaskBarrierError, type MediaTaskBatchReplayRows, type MediaTaskBatchRowResult, type MediaTaskIdentity } from "@/utils/media/tasks";

const mediaTypes = ["image", "video"] as const;

type NodeQualityGuardControl = { branchId?: string; goal?: string; canvasId?: string; preferenceRevision?: number };

/** 节点入口与 Agent 直连共用槽身份和 10 轮上限守卫；不在生成前注入经验正文。 */
/**
 * ACT: 槽身份只由分支与请求决定。抽成纯函数后，只读重放探测可用 opId 冻结的分支复算与首次提交完全一致的槽，
 * 不需要活动 control；活动 control 存在时由 applyNodeQualityGuards 复用同一入口。
 */
export function resolveNodeMediaSlotGuard(input: {
  sessionFile?: string;
  control?: NodeQualityGuardControl;
  mediaType: (typeof mediaTypes)[number];
  resolved: Record<string, unknown> & { providerId?: string; modelId?: string; prompt?: unknown; shotId?: unknown; purpose?: unknown; targetNodeId?: unknown; qualitySlotKey?: unknown };
}): { checked: boolean; slot?: string; reason?: string } {
  const { sessionFile, control, mediaType, resolved } = input;
  if (!sessionFile || !control) {
    return { checked: false, reason: sessionFile ? "未找到运行中的会话 control，未做 10 轮上限守卫" : "请求未带 sessionFile，无法定位会话，未做 10 轮上限守卫" };
  }
  const request = resolved as unknown as MediaGenerationRequest;
  const shotId = typeof resolved.shotId === "string" ? resolved.shotId : undefined;
  const targetNodeId = typeof resolved.targetNodeId === "string" ? resolved.targetNodeId : undefined;
  const purpose = typeof resolved.purpose === "string" ? resolved.purpose : undefined;
  return {
    checked: true,
    slot: mediaAssetSlot({
      branchId: control.branchId,
      shotId,
      targetNodeId,
      purpose,
      mediaType,
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      references: mediaRequestReferences(request),
      subjectIds: mediaRequestSubjectIds(request),
      frameRole: mediaRequestFrameRole(request),
      ...(typeof resolved.qualitySlotKey === "string" && resolved.qualitySlotKey.trim() ? { assetKey: resolved.qualitySlotKey.trim() } : {}),
    }),
  };
}

export async function applyNodeQualityGuards(input: {
  cwd: string;
  sessionFile?: string;
  control?: NodeQualityGuardControl;
  mediaType: (typeof mediaTypes)[number];
  resolved: Record<string, unknown> & { providerId?: string; modelId?: string; prompt?: unknown; shotId?: unknown; purpose?: unknown; targetNodeId?: unknown; qualitySlotKey?: unknown };
  /** ACT: 只读重放检查必须早于槽 10 轮上限守卫；探测阶段先只解析策略/槽身份，不因极晚重放抛 AGENT_SLOT_CAP_REACHED。 */
  assertSlot?: boolean;
}) {
  const { cwd, sessionFile, control, mediaType, resolved } = input;
  const slotGuard = resolveNodeMediaSlotGuard({ sessionFile, control, mediaType, resolved });
  if (slotGuard.slot && sessionFile && control && input.assertSlot !== false) {
    await assertSlotRegenerationAllowed(cwd, sessionFile, {
      slot: slotGuard.slot,
      scope: { ...(control.goal ? { goal: control.goal } : {}), ...(control.canvasId ? { canvasId: control.canvasId } : {}), ...(control.branchId ? { branchId: control.branchId } : {}), ...(control.preferenceRevision !== undefined ? { preferenceVersion: control.preferenceRevision } : {}) },
    });
  }
  return { slotGuard };
}

function budgetError(status: number, code: string, message: string, estimateId: string, estimate: BudgetEstimate) {
  return Object.assign(new Error(message), {
    status, code,
    data: { code, blocked: true, estimateId, reason: code === "MEDIA_BUDGET_BLOCKED" ? (estimate.overProjectCount ? "projectLimit" : "shotLimit") : code === "MEDIA_BUDGET_CONFIRM_PENDING" ? "confirmationPending" : code === "MEDIA_BUDGET_CONFIRM_REQUIRED" ? "confirmationRequired" : code === "MEDIA_BUDGET_CANCELLED" ? "confirmationRejected" : "estimateStale", totalQuantity: estimate.totalQuantity, estimate },
  });
}

/** Agent 发起的节点生成请求归属：来源会话、run 与宿主登记的操作/任务身份。 */
export type NodeEntryAttribution = {
  control: AgentRunControl;
  sessionFile: string;
  runId: string;
  opId?: string;
  taskId?: string;
  /** ACT: 发起该节点生成的桥接执行代次；提交与发供应商前都要复核它仍是当前执行端。 */
  executorGeneration: number;
};

function entryAttributionError(status: number, code: string, message: string, data: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { status, code, data: { code, blocked: true, ...data } });
}

/**
 * ACT: 节点生成入口的归属判定（手动节点与 Agent 节点分流）：
 * - 没有任何归属字段：用户手动无会话节点，保持原有确认/提交路径；
 * - 带了归属字段：必须按 originSessionFile/sessionFile 找到仍活动的 control，且 runId 必须是该 control 的权威 run；
 *   缺会话、缺 runId、control 已注销或 run 不一致都直接拒绝，不能退回手动付款路径。
 * 供应商提交前后各调用一次，保证两处判定完全一致。函数不访问网络，便于无服务端链路时直接核对。
 */
export function resolveNodeEntryAttribution(cwd: string, input: {
  sessionFile?: string; originSessionFile?: string; runId?: string; opId?: string; taskId?: string; executorGeneration?: number;
}): NodeEntryAttribution | undefined {
  if (!input.sessionFile && !input.originSessionFile && !input.runId && !input.opId && !input.taskId) return undefined;
  // ACT: Agent 发起的节点生成必须带桥执行代次；缺代次不能退回“只认 control/run”，否则接管后旧窗口仍能建单。
  if (!input.opId || typeof input.executorGeneration !== "number" || !Number.isSafeInteger(input.executorGeneration) || input.executorGeneration < 1) {
    throw entryAttributionError(403, "MEDIA_ENTRY_ATTRIBUTION_REQUIRED", "该节点生成请求缺少桥接操作身份或执行代次，无法核对执行端，已拒绝；请刷新页面后重试", {
      sessionFile: input.sessionFile ?? input.originSessionFile,
      ...(input.runId ? { runId: input.runId } : {}),
    });
  }
  // sessionFile 是媒体任务归属，originSessionFile 是实际发起会话；子 Agent 场景两者可不同但必须属于同一活动控制。
  const sessionFile = input.sessionFile ?? input.originSessionFile;
  if (!sessionFile) {
    throw entryAttributionError(403, "MEDIA_ENTRY_ATTRIBUTION_REQUIRED", "该节点生成请求缺少来源会话，无法核对 Agent 归属，已拒绝；不能按手动付款处理");
  }
  if (!input.runId) {
    throw entryAttributionError(403, "MEDIA_ENTRY_ATTRIBUTION_REQUIRED", "该节点生成请求缺少 runId，无法核对 Agent 归属，已拒绝；不能按手动付款处理", { sessionFile });
  }
  const control = getAgentRunControlBySession(resolve(cwd, ".agent/sessions", sessionFile));
  if (!control) {
    throw entryAttributionError(403, "MEDIA_ENTRY_ATTRIBUTION_REQUIRED", "该会话没有已登记的活动 Agent 控制（已结束、已停止或从未启动），节点生成请求已拒绝；不能按手动付款处理", { sessionFile, runId: input.runId });
  }
  if (input.originSessionFile && getAgentRunControlBySession(resolve(cwd, ".agent/sessions", input.originSessionFile)) !== control) {
    throw entryAttributionError(409, "MEDIA_ENTRY_ATTRIBUTION_CONFLICT", "节点生成请求的来源会话与任务归属会话不属于同一活动控制，已拒绝", { sessionFile, originSessionFile: input.originSessionFile });
  }
  // ACT: 双重条件：sessionFile 与 runId 必须指向同一份仍在活动注册表里的 control；
  // 会话注销、控制换代或 run 不匹配时旧请求不得继续提交付费任务。
  if (getAgentRunControlByRun(input.runId) !== control || !isAgentRunControlActive(control)) {
    throw entryAttributionError(409, "MEDIA_ENTRY_ATTRIBUTION_STALE", "节点生成请求所属 run 已失效或已被新的活动控制替换，已拒绝", { sessionFile, runId: input.runId, activeRunId: control.runId });
  }
  return {
    control, sessionFile, runId: input.runId,
    opId: input.opId,
    executorGeneration: input.executorGeneration,
    ...(input.taskId ? { taskId: input.taskId } : {}),
  };
}

/** ACT: 节点生成提交/发供应商前复核桥执行代次；接管会把已下发操作转待核对，旧窗口的提交必须被拒。 */
async function assertNodeEntryBridgeCurrent(cwd: string, attribution: NodeEntryAttribution, stage: "submit" | "beforeSupplier") {
  if (!attribution.opId) return;
  try {
    await assertBridgeExecutorCurrent(cwd, attribution.opId, attribution.executorGeneration);
  } catch (error) {
    throw entryAttributionRevoked(error, stage);
  }
}

/** 归属在提交/排队期间失效：统一按撤销处理，媒体任务队列据此撤回未发往供应商的任务。 */
function entryAttributionRevoked(cause: unknown, stage: "submit" | "beforeSupplier") {
  const causeCode = typeof (cause as { code?: unknown } | undefined)?.code === "string" ? (cause as { code: string }).code : undefined;
  return Object.assign(new Error(stage === "beforeSupplier" ? "节点生成归属在排队期间已失效，未发往供应商" : "节点生成归属已失效，未提交任何任务"), {
    // ACT: 桥接登记不存在属于准入失败（403），不是“已登记后失效”（409）；不能被当成可重试/降级手动。
    status: causeCode === "AGENT_BRIDGE_OP_UNKNOWN" ? 403 : 409,
    code: "MEDIA_TASK_AUTHORIZATION_REVOKED",
    data: {
      code: "MEDIA_TASK_AUTHORIZATION_REVOKED", blocked: true, stage,
      reason: typeof (cause as { code?: unknown } | undefined)?.code === "string" ? (cause as { code: string }).code : "attributionRevoked",
    },
  });
}

/** 排队期间授权失效的统一错误；任务队列按 MEDIA_TASK_AUTHORIZATION_REVOKED 撤回未提交行（零建单/零扣费）。 */
function nodeAuthorizationRevokedDuringQueue(reason: string, message: string) {
  return Object.assign(new Error(message), {
    status: 409,
    code: "MEDIA_TASK_AUTHORIZATION_REVOKED",
    data: { code: "MEDIA_TASK_AUTHORIZATION_REVOKED", blocked: true, stage: "beforeSupplier", reason },
  });
}

/**
 * ACT: 节点批次真正发往供应商前（出队拿到并发槽、429 退避重试前）复核归属与授权，与 Agent 工具
 * submissionAuthorizationGuard 同口径：活动 control/run 未换代、桥执行代次仍是当前、没有未评估的新输入；
 * 批次若是在无人值守下自动授权（冻结节批 authorization.unattended），无人值守开关与控制代次必须仍然有效。
 * 排队等待期间任何一项失效都按未执行撤回：不建单、不发供应商、零扣费，预留由任务终态回执按未执行释放。
 */
async function assertNodeEntrySubmissionCurrent(cwd: string, attribution: NodeEntryAttribution, frozen: FrozenNodeRegistration) {
  if (getAgentRunControlByRun(attribution.runId) !== attribution.control || !isAgentRunControlActive(attribution.control)) {
    throw entryAttributionRevoked(undefined, "beforeSupplier");
  }
  await assertNodeEntryBridgeCurrent(cwd, attribution, "beforeSupplier");
  if (hasPendingAgentInput(attribution.control)) {
    throw nodeAuthorizationRevokedDuringQueue("pendingInput", "检测到尚未处理的最新用户输入，已排队的节点生成任务未发往供应商");
  }
  // ACT: 冻结时不是无人值守自动授权（用户确认路径）的批次不受开关代次影响；新输入已在上方按同一口径挡下。
  if (frozen.authorization?.unattended === true && !isAutoAuthorizationCurrent(attribution.control, {
    unattendedRunId: frozen.runId,
    unattendedControlRevision: frozen.controlRevision,
  })) {
    throw nodeAuthorizationRevokedDuringQueue("unattendedRevoked", "无人值守自动授权已关闭/换代，已排队的节点生成任务未发往供应商");
  }
}

/** ACT: Agent 节点媒体身份以 opId 登记为准的冻结快照（会话/run/canvasPath/制作/分支/授权）。 */
type FrozenNodeRegistration = {
  version: 1;
  opId: string;
  sessionFile: string;
  runId: string;
  canvasPath?: string;
  branchId?: string;
  productionId?: string;
  rootProductionId?: string;
  controlRevision?: number;
  authorization?: Record<string, unknown>;
  frozenAt: string;
};

const frozenRegistrationDir = (cwd: string) => join(cwd, ".agent/mediaOps");
const frozenRegistrationPath = (cwd: string, opId: string) => join(frozenRegistrationDir(cwd), `${opId}.json`);

/**
 * ACT: 按 opId 冻结 Agent 节点生成身份，禁止静默使用提交时的当前活动状态：
 * - 桥接账本必须存在（派发时登记的 session/run/canvasPath），不存在直接 403，不能降级成手动付款；
 * - 首次受理把制作/分支/授权快照写入冻结记录，后续同 opId 一律复用同一份；
 * - productionId/branchId 只来自登记快照，请求体自报身份一律不采信。
 */
async function resolveFrozenNodeRegistration(cwd: string, attribution: NodeEntryAttribution): Promise<FrozenNodeRegistration> {
  const opId = attribution.opId;
  if (!opId) throw entryAttributionError(403, "MEDIA_ENTRY_ATTRIBUTION_REQUIRED", "节点生成请求缺少已登记的操作身份，已拒绝；不能按手动付款处理");
  const bridge = await readBridgeOperation(cwd, opId);
  if (!bridge || bridge.kind !== "canvas") {
    throw entryAttributionError(403, "MEDIA_ENTRY_ATTRIBUTION_REQUIRED", "该节点生成请求没有已登记的桥接操作（可能已结束/被接管），已拒绝；不能按手动付款处理", { opId });
  }
  const registeredSessions = [bridge.sessionFile, bridge.rootSessionFile].filter((value): value is string => !!value);
  if (registeredSessions.length && !registeredSessions.includes(attribution.sessionFile)) {
    throw entryAttributionError(409, "MEDIA_ENTRY_ATTRIBUTION_CONFLICT", "节点生成请求的会话与桥接登记的会话不一致，已拒绝", { opId, sessionFile: attribution.sessionFile });
  }
  if (bridge.runId && bridge.runId !== attribution.runId) {
    throw entryAttributionError(409, "MEDIA_ENTRY_ATTRIBUTION_CONFLICT", "节点生成请求的 runId 与桥接登记的 runId 不一致，已拒绝", { opId, runId: attribution.runId });
  }
  const file = frozenRegistrationPath(cwd, opId);
  let existing: FrozenNodeRegistration | undefined;
  try {
    existing = JSON.parse(await readFile(file, "utf8")) as FrozenNodeRegistration;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing) {
    if (existing.sessionFile !== attribution.sessionFile || existing.runId !== attribution.runId) {
      throw entryAttributionError(409, "MEDIA_ENTRY_ATTRIBUTION_CONFLICT", "同一 opId 的登记会话/运行身份已变化，已拒绝", { opId });
    }
    return existing;
  }
  const control = attribution.control;
  const productionSession = basename(control.sessionPath);
  // 首次受理即冻结：canvases 取桥接派发记录，制作/分支取当时制作记录的精确身份（尚未创建时留空，任务行仍用预留命中身份）。
  const identity = await readProductionIdentity(cwd, productionSession, {
    ...(control.canvasId ? { canvasId: control.canvasId } : {}),
    ...(control.branchId ? { branchId: control.branchId } : {}),
  }).catch(() => undefined);
  const frozen: FrozenNodeRegistration = {
    version: 1,
    opId,
    sessionFile: attribution.sessionFile,
    runId: attribution.runId,
    ...(bridge.canvasPath ? { canvasPath: bridge.canvasPath } : {}),
    ...(control.branchId ? { branchId: control.branchId } : {}),
    ...(identity?.productionId ? { productionId: identity.productionId } : {}),
    ...(identity?.rootProductionId ? { rootProductionId: identity.rootProductionId } : {}),
    ...(identity?.branchId && !control.branchId ? { branchId: identity.branchId } : {}),
    controlRevision: control.controlRevision,
    authorization: {
      source: "node",
      ...(control.runId ? { runId: control.runId } : {}),
      ...(typeof control.controlRevision === "number" ? { controlRevision: control.controlRevision } : {}),
      unattended: control.unattended === true,
    },
    frozenAt: new Date().toISOString(),
  };
  await mkdir(frozenRegistrationDir(cwd), { recursive: true });
  try {
    await writeAtomic(file, JSON.stringify(frozen, null, 2), { exclusive: true, mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      return JSON.parse(await readFile(file, "utf8")) as FrozenNodeRegistration;
    } catch {
      return frozen;
    }
  }
  return frozen;
}

/**
 * ACT: 只读重放专用的冻结登记读取：不要求活动 control，只证明这个 opId 是完整归属校验通过、已登记的节点生成操作。
 * 无桥接账本 / 无冻结记录 / 会话或 run 不匹配时返回 undefined，调用方必须继续走归属活动性校验，
 * 不能借重放绕过归属门（尤其是无登记 opId 或换会话/换 run 的 Agent 请求）。
 */
async function readReplayFrozenNodeRegistration(cwd: string, input: { opId: string; sessionFile: string; runId: string }): Promise<FrozenNodeRegistration | undefined> {
  const bridge = await readBridgeOperation(cwd, input.opId);
  if (!bridge || bridge.kind !== "canvas") return undefined;
  const registeredSessions = [bridge.sessionFile, bridge.rootSessionFile].filter((value): value is string => !!value);
  if (registeredSessions.length && !registeredSessions.includes(input.sessionFile)) return undefined;
  if (bridge.runId && bridge.runId !== input.runId) return undefined;
  let existing: FrozenNodeRegistration | undefined;
  try {
    existing = JSON.parse(await readFile(frozenRegistrationPath(cwd, input.opId), "utf8")) as FrozenNodeRegistration;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  if (!existing || existing.opId !== input.opId || existing.sessionFile !== input.sessionFile || existing.runId !== input.runId) return undefined;
  // 冻结时没写授权快照的记录无法证明同一批次身份，不进入重放；继续走归属门，由活动 control 判定。
  if (!existing.authorization) return undefined;
  return existing;
}

/** ACT: Agent 节点批次的冻结身份只取 opId 登记快照；重放探测与首次提交共用同一份，活动状态变化不改同一批次指纹。 */
function frozenNodeBatchIdentity(frozen: FrozenNodeRegistration): MediaTaskIdentity {
  return {
    ...(frozen.branchId ? { branchId: frozen.branchId } : {}),
    ...(frozen.runId ? { runId: frozen.runId } : {}),
    ...(typeof frozen.controlRevision === "number" ? { controlRevision: frozen.controlRevision } : {}),
    ...(frozen.authorization ? { authorization: frozen.authorization } : {}),
  };
}

type ManualCanvasFrameNode = {
  id?: unknown;
  type?: unknown;
  outputs?: Record<string, { value?: { url?: unknown } }>;
  data?: {
    outputs?: Record<string, { value?: { url?: unknown } }>;
    easyvideogenStoryboard?: { shotId?: unknown; shotNumber?: unknown };
    versions?: {
      version?: unknown;
      state?: unknown;
      media?: { url?: unknown; mimeType?: unknown };
      provenance?: { shotId?: unknown; inputs?: ManualCanvasFrameSource[]; continuation?: unknown };
      params?: { shotId?: unknown; durationSeconds?: unknown; sourceDurationSeconds?: unknown };
      lineage?: { shotId?: unknown; derivedFrom?: ManualCanvasFrameSource[] };
    }[];
    provenance?: { shotId?: unknown; inputs?: ManualCanvasFrameSource[]; continuation?: unknown };
    lineage?: { shotId?: unknown; derivedFrom?: ManualCanvasFrameSource[] };
  };
};

type ManualCanvasFrameSource = { nodeId?: unknown; version?: unknown; url?: unknown; kind?: unknown };

function manualFramePath(value: unknown) {
  return typeof value === "string" ? value.replaceAll("\\", "/").replace(/^\.?\//, "") : undefined;
}

function manualFrameSources(sources: ManualCanvasFrameSource[] | undefined): ManualCanvasFrameSource[] {
  return Array.isArray(sources) ? sources.filter(source => source && typeof source === "object") : [];
}

export function manualFrameEvidence(node: ManualCanvasFrameNode, path: string) {
  const data = node.data;
  const versions = Array.isArray(data?.versions) ? data.versions : [];
  const outputs = { ...(node.outputs ?? {}), ...(data?.outputs ?? {}) };
  const outputMatch = Object.values(outputs).some(output => manualFramePath(output?.value?.url) === path);
  const matchedVersions = versions.filter(version => manualFramePath(version.media?.url) === path);
  if (matchedVersions.length) {
    const shotIds = matchedVersions.flatMap(version => [version.provenance?.shotId, version.params?.shotId, version.lineage?.shotId])
      .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
      .map(value => value.trim());
    const unique = [...new Set(shotIds)];
    const sources = matchedVersions.flatMap(version => [
      ...manualFrameSources(version.provenance?.inputs),
      ...manualFrameSources(version.lineage?.derivedFrom),
    ]);
    const continuation = matchedVersions.map(version => readVideoContinuation(version.provenance?.continuation)).find((item): item is VideoContinuation => Boolean(item));
    return { proven: unique.length === 1, ...(unique.length === 1 ? { shotId: unique[0] } : {}), sources, ...(continuation ? { continuation } : {}) };
  }
  // 有版本台账却没有匹配该路径的版本：不能用节点当前 outputs 冒充某个历史版本。
  if (versions.length) return outputMatch ? { proven: false, sources: [] } : undefined;
  if (!outputMatch) return undefined;
  const shotIds = [data?.provenance?.shotId, data?.lineage?.shotId]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(value => value.trim());
  const unique = [...new Set(shotIds)];
  const sources = [...manualFrameSources(data?.provenance?.inputs), ...manualFrameSources(data?.lineage?.derivedFrom)];
  const continuation = readVideoContinuation(data?.provenance?.continuation);
  return { proven: unique.length === 1, ...(unique.length === 1 ? { shotId: unique[0] } : {}), sources, ...(continuation ? { continuation } : {}) };
}

/** 手工首帧的来源节点必须仍是当前 active 版本；旧人物锚点/被替换素材不能继续作为首帧依据。 */
function manualFrameSourceProblem(source: ManualCanvasFrameSource, nodes: readonly ManualCanvasFrameNode[]) {
  if (source.kind === "text") return undefined;
  const nodeId = typeof source.nodeId === "string" && source.nodeId ? source.nodeId : undefined;
  if (!nodeId) return undefined;
  const node = nodes.find(item => item.id === nodeId);
  if (!node) return `来源节点 ${nodeId} 已不在当前画布`;
  const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
  const active = versions.find(version => version.state === "active");
  const activeVersion = typeof active?.version === "number" ? active.version : undefined;
  const activeUrl = manualFramePath(active?.media?.url)
    ?? manualFramePath(Object.values({ ...(node.outputs ?? {}), ...(node.data?.outputs ?? {}) })[0]?.value?.url);
  if (versions.length && !activeUrl) return `来源节点 ${nodeId} 没有当前 active 版本`;
  if (typeof source.version === "number" && activeVersion !== undefined && source.version !== activeVersion) {
    return `来源节点 ${nodeId} 仍指向 v${source.version}，当前 active 为 v${activeVersion}`;
  }
  const sourceUrl = manualFramePath(source.url);
  if (sourceUrl && activeUrl && sourceUrl !== activeUrl) return `来源节点 ${nodeId} 的素材已不是当前 active 版本`;
  return undefined;
}

/**
 * ACT: 手工输入框里可用的续接首帧必须来自紧邻上一镜的已采用视频，且文件内容与续接记录一致。
 * 连续性由帧的续接来源声明；这里只核对实现层可证明的顺序、版本与内容。
 */
async function manualContinuationProblems(
  cwd: string,
  framePath: string,
  continuation: VideoContinuation,
  currentShotId: string | undefined,
  nodes: readonly ManualCanvasFrameNode[],
  sources: readonly ManualCanvasFrameSource[],
  edges: readonly ShotAttributionEdge[],
  declaredFromShotId?: string,
) {
  const sourceNode = nodes.find(node => node.id === continuation.fromVideoNodeId);
  const sourceVersions = Array.isArray(sourceNode?.data?.versions) ? sourceNode!.data!.versions : [];
  const sourceVersion = sourceVersions.find(version => version.version === continuation.fromVideoVersion);
  const findNode = (nodeId: string) => nodes.find(node => node.id === nodeId);
  const sourceShotId = sourceVersion && sourceNode && typeof sourceNode.id === "string"
    ? videoVersionShotId(sourceNode, sourceVersion, findNode, storyboardShotIdFromIncomingEdges(sourceNode.id, edges, findNode))
    : undefined;
  const duration = sourceVersion
    ? typeof sourceVersion.params?.durationSeconds === "number" && Number.isFinite(sourceVersion.params.durationSeconds) && sourceVersion.params.durationSeconds > 0
      ? sourceVersion.params.durationSeconds
      : typeof sourceVersion.params?.sourceDurationSeconds === "number" && Number.isFinite(sourceVersion.params.sourceDurationSeconds) && sourceVersion.params.sourceDurationSeconds > 0
        ? sourceVersion.params.sourceDurationSeconds
        : undefined
    : undefined;
  const storyboardNumber = (shotId: string) => {
    const values = nodes.flatMap(node => node.data?.easyvideogenStoryboard?.shotId === shotId
      && typeof node.data.easyvideogenStoryboard.shotNumber === "number"
      ? [node.data.easyvideogenStoryboard.shotNumber] : []);
    return [...new Set(values)];
  };
  const currentNumbers = currentShotId ? storyboardNumber(currentShotId) : [];
  const previousNumbers = storyboardNumber(continuation.fromShotId);
  let actualHash: string | undefined;
  try {
    actualHash = createHash("sha256").update(await readFile(join(cwd, framePath))).digest("hex");
  } catch {}
  return videoContinuationFrameProblems({
    continuation,
    declaredFromShotId: declaredFromShotId ?? continuation.fromShotId,
    ...(currentShotId !== undefined ? { currentShotId } : {}),
    inheritedSources: sources.flatMap(source =>
      typeof source.nodeId === "string" && typeof source.version === "number"
        ? [{ nodeId: source.nodeId, version: source.version }]
        : []),
    ...(typeof sourceNode?.type === "string" ? { sourceNodeType: sourceNode.type } : {}),
    ...(sourceVersion ? {
      sourceVersion: {
        ...(typeof sourceVersion.state === "string" ? { state: sourceVersion.state } : {}),
        shotIds: sourceShotId ? [sourceShotId] : [],
        ...(typeof sourceVersion.media?.mimeType === "string" ? { mimeType: sourceVersion.media.mimeType } : {}),
        ...(manualFramePath(sourceVersion.media?.url) !== undefined ? { mediaUrl: manualFramePath(sourceVersion.media?.url) } : {}),
        ...(duration !== undefined ? { durationSeconds: duration } : {}),
      },
    } : {}),
    currentShotNumbers: currentNumbers,
    previousShotNumbers: previousNumbers,
    ...(actualHash ? { actualSha256: actualHash } : {}),
  });
}

/**
 * 手工画布节点不经过 Agent 插件，但首帧/尾帧仍必须来自真实画布节点版本；
 * 只扫描当前工作区的画布 JSON，不信任请求自报的来源或路径。
 */
export async function assertManualFrameSources(cwd: string, entries: { resolved: { shotId?: unknown; mode?: unknown; adapter?: unknown; images?: { path?: unknown }[]; firstFrame?: { path?: unknown }; lastFrame?: { path?: unknown }; framePlan?: { continuationFromShotId?: unknown } } }[]) {
  const frameModeOf = (value: unknown): string | undefined => {
    if (typeof value === "string") {
      if (["singleImage", "startEndRequired", "endFrameOptional", "startFrameOptional"].includes(value)) return value;
      try { return frameModeOf(JSON.parse(value)); } catch { return undefined; }
    }
    return undefined;
  };
  const rawRequested: { path?: string; label: string; shotId?: string }[] = entries.flatMap(entry => {
    const shotId = typeof entry.resolved.shotId === "string" && entry.resolved.shotId.trim() ? entry.resolved.shotId.trim() : undefined;
    const request: { path?: string; label: string; shotId?: string }[] = [
      ...(entry.resolved.firstFrame?.path ? [{ path: manualFramePath(entry.resolved.firstFrame.path), label: "首帧", shotId }] : []),
      ...(entry.resolved.lastFrame?.path ? [{ path: manualFramePath(entry.resolved.lastFrame.path), label: "尾帧", shotId }] : []),
    ];
    // ACT: 手工节点直接提交给适配器，MiniMax 等适配器会把帧模式下的 images[0] 当首帧、images[1] 当尾帧。
    // 不能只检查 firstFrame/lastFrame 而让 images 提交旧人物帧绕过来源校验。
    const mode = frameModeOf(entry.resolved.mode);
    const adapter = entry.resolved.adapter && typeof entry.resolved.adapter === "object" ? entry.resolved.adapter as { protocol?: unknown } : undefined;
    const protocol = typeof adapter?.protocol === "string" ? adapter.protocol : undefined;
    const images = Array.isArray(entry.resolved.images) ? entry.resolved.images : [];
    if ((mode || protocol === "minimax.v1") && images.length) {
      const addModeFrame = (image: { path?: unknown } | undefined, label: string) => {
        if (image?.path) request.push({ path: manualFramePath(image.path), label, shotId });
      };
      // MiniMax V1 适配器无论 mode 都会把 images[0] 作为 first_frame_image 提交；其余以帧模式为准。
      if (protocol === "minimax.v1" || mode === "singleImage" || mode === "endFrameOptional") addModeFrame(images[0], "首帧");
      if (mode === "startEndRequired") {
        addModeFrame(images[0], "首帧");
        addModeFrame(images[1], "尾帧");
      }
      if (mode === "startFrameOptional") addModeFrame(images[0], "尾帧");
    }
    return request;
  });
  const requested = rawRequested.filter((item): item is { path: string; label: string; shotId?: string } => typeof item.path === "string" && item.path.length > 0);
  if (!requested.length) return;
  const nodes: ManualCanvasFrameNode[] = [];
  const edges: ShotAttributionEdge[] = [];
  try {
    for (const entry of await readdir(cwd, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) continue;
      try {
        const parsed = JSON.parse(await readFile(join(cwd, entry.name), "utf8")) as { easyvideogenCanvas?: unknown; nodes?: unknown; edges?: unknown };
        if (parsed.easyvideogenCanvas === true && Array.isArray(parsed.nodes)) nodes.push(...parsed.nodes as ManualCanvasFrameNode[]);
        if (parsed.easyvideogenCanvas === true && Array.isArray(parsed.edges)) edges.push(...parsed.edges as ShotAttributionEdge[]);
      } catch {
        // 忽略不是画布/损坏的普通 JSON；来源无法证明时由下面的匹配失败阻断。
      }
    }
  } catch {
    nodes.length = 0;
    edges.length = 0;
  }
  for (const frame of requested) {
    const matches = nodes.flatMap(node => {
      const evidence = manualFrameEvidence(node, frame.path);
      return evidence ? [{ nodeId: typeof node.id === "string" ? node.id : "未知节点", ...evidence }] : [];
    });
    if (!matches.length) {
      throw Object.assign(new Error(`手工节点的${frame.label} ${frame.path} 没有可核验的画布节点或可信来源；请在该节点内用已确认的画布产物或当前人物锚点重新选择${frame.label}，本次没有提交任何付费任务`), {
        status: 400, code: "MANUAL_FRAME_SOURCE_UNVERIFIED", data: { code: "MANUAL_FRAME_SOURCE_UNVERIFIED", path: frame.path },
      });
    }
    // ACT: 同一路径可能同时被无关/旧锚点节点引用；只要有真实画布版本的来源证据，
    // 不能被无来源的辅助节点连带拒绝。但多个有来源候选的镜头不一致时仍然阻断。
    const provenMatches = matches.filter(match => match.proven);
    if (!provenMatches.length) {
      throw Object.assign(new Error(`手工节点的${frame.label} ${frame.path} 命中的版本没有可核验的来源证据，不能提交；请重新生成或改用有出处的${frame.label}，本次没有提交任何付费任务`), {
        status: 400, code: "MANUAL_FRAME_SOURCE_UNVERIFIED", data: { code: "MANUAL_FRAME_SOURCE_UNVERIFIED", path: frame.path },
      });
    }
    const shotIds = [...new Set(provenMatches.map(match => match.shotId).filter(Boolean))];
    if (shotIds.length > 1 || (frame.shotId && shotIds.length === 1 && shotIds[0] !== frame.shotId)) {
      throw Object.assign(new Error(`手工节点的${frame.label} ${frame.path} 来源镜头与当前镜头不一致或存在多个来源，不能证明继承关系；本次没有提交任何付费任务`), {
        status: 400, code: "MANUAL_FRAME_SOURCE_UNVERIFIED", data: { code: "MANUAL_FRAME_SOURCE_UNVERIFIED", path: frame.path },
      });
    }
    // ACT: 帧自身有来源证据还不够：它记录的来源节点必须仍是当前 active 版本，人物锚点换版后旧首帧必须失效。
    const sourceProblem = provenMatches.flatMap(match => match.sources ?? [])
      .map(source => manualFrameSourceProblem(source, nodes))
      .find((problem): problem is string => Boolean(problem));
    if (sourceProblem) {
      throw Object.assign(new Error(`手工节点的${frame.label} ${frame.path} 来源已失效：${sourceProblem}；请用当前素材重新生成${frame.label}，本次没有提交任何付费任务`), {
        status: 400, code: "MANUAL_FRAME_SOURCE_STALE", data: { code: "MANUAL_FRAME_SOURCE_STALE", path: frame.path },
      });
    }
    const continuationMatch = provenMatches.find(match => match.continuation);
    if (continuationMatch?.continuation) {
      if (frame.label !== "首帧") {
        throw Object.assign(new Error(`手工节点的${frame.label} ${frame.path} 声明了尾帧续接来源，但只有首帧可以使用续接来源；本次没有提交任何付费任务`), {
          status: 400, code: "MANUAL_FRAME_SOURCE_UNVERIFIED", data: { code: "MANUAL_FRAME_SOURCE_UNVERIFIED", path: frame.path },
        });
      }
      const declared = entries.find(entry => entry.resolved.firstFrame?.path && manualFramePath(entry.resolved.firstFrame.path) === frame.path)?.resolved.framePlan?.continuationFromShotId;
      const problems: string[] = await manualContinuationProblems(
        cwd, frame.path, continuationMatch.continuation,
        (typeof frame.shotId === "string" && frame.shotId) || continuationMatch.shotId, nodes,
        continuationMatch.sources ?? [],
        edges,
        typeof declared === "string" ? declared : undefined,
      );
      if (problems.length) {
        throw Object.assign(new Error(`手工节点的${frame.label} ${frame.path} 的续接来源无法核验：${problems.join("；")}；本次没有提交任何付费任务`), {
          status: 400, code: "MANUAL_FRAME_SOURCE_UNVERIFIED", data: { code: "MANUAL_FRAME_SOURCE_UNVERIFIED", path: frame.path },
        });
      }
    } else if (frame.label === "首帧") {
      const declared = entries.find(entry => entry.resolved.firstFrame?.path && manualFramePath(entry.resolved.firstFrame.path) === frame.path)?.resolved.framePlan?.continuationFromShotId;
      if (declared !== undefined) {
        throw Object.assign(new Error(`手工节点的首帧 ${frame.path} 的 framePlan 声明从镜头 ${String(declared)} 的尾帧续接，但该帧没有正式的续接来源记录；本次没有提交任何付费任务`), {
          status: 400, code: "MANUAL_FRAME_SOURCE_UNVERIFIED", data: { code: "MANUAL_FRAME_SOURCE_UNVERIFIED", path: frame.path },
        });
      }
    }
  }
}

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  mediaType: z.enum(mediaTypes),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
  /** ACT: Agent 发起的节点生成必须带来源会话与 run；originSessionFile 是发起会话，sessionFile 是媒体任务归属。 */
  originSessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
  runId: z.string().trim().min(1).max(256).optional(),
  opId: z.string().trim().min(1).max(256).optional(),
  taskId: z.string().trim().min(1).max(256).optional(),
  /** ACT: Agent 发起的节点生成带桥执行代次；手动节点无归属，仍按原确认路径。 */
  executorGeneration: z.number().int().min(1).optional(),
  force: z.boolean().optional(),
  estimateId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** 客户端可预先生成批次 id；节点停止/删节点拿不到 taskId 时用它撤回尚未发往供应商的排队任务。 */
  batchId: z.uuid().optional(),
  /** 节点提交时已知的画布路径；用于按当前画布校验 targetNodeId，缺省时只扫描工作区根目录画布。 */
  canvasPath: z.string().min(1).max(4096).optional(),
  requests: z.array(z.record(z.string(), z.json())).min(1).max(50),
}), async (req, res) => {
  const { directory, mediaType, sessionFile, originSessionFile, runId, opId, taskId, executorGeneration, force, estimateId, batchId, canvasPath, requests } = req.body as {
    directory: string;
    mediaType: (typeof mediaTypes)[number];
    sessionFile?: string;
    originSessionFile?: string;
    runId?: string;
    opId?: string;
    taskId?: string;
    executorGeneration?: number;
    force?: boolean;
    estimateId?: string;
    batchId?: string;
    canvasPath?: string;
    requests: Record<string, unknown>[];
  };
  const schema = mediaType === "image" ? imageGenerationSchema : videoGenerationSchema;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 只读重放必须早于归属活动性校验，但前置条件不变：先解析工作区、媒体类型与每一行请求，
  // 再用 opId 冻结的归属（会话/run/opId/内容版本/分支/授权）做完整批次指纹比对。
  // 因此 Agent run 结束后同一 batchId 的极晚重放仍能取回原 taskId；未命中的请求才做活动 control 与桥代次校验再新建。
  // ACT: 整批先逐条校验；任一条失败整批不提交，避免只生成一部分后客户端无法对齐。
  const parsed = requests.map((item, index) => {
    const result = schema.safeParse(item, validationOptions());
    if (!result.success) {
      throw Object.assign(new Error("参数错误"), {
        status: 400,
        data: result.error.issues.map(issue => ({ ...issue, path: [index, ...issue.path], message: translateMessage(issue.message) })),
      });
    }
    return result.data;
  });
  // ACT: 质量策略/槽身份先解析（不触发槽上限异常）；只读重放检查必须早于槽 10 轮上限守卫。
  // ACT: Agent 节点媒体身份只取 opId 登记值（session/run/canvasPath/branch/production），
  // 不取请求体，也不取提交时的当前活动状态；手动节点无归属，保持原行为。
  // ACT: 槽身份在知道冻结/活动分支后再复核；探测阶段没有 control 时只注入策略，不改变手动批次原有指纹。
  const entries = await Promise.all(parsed.map(async (item, index) => {
    // ACT: force 是提交选项而不是生成内容：先剥离再解析请求，避免同一内容因 force 不同而算出不同幂等键、绕过重复提交屏障。
    const { force: rowForce, ...generationInput } = item;
    const validation = await validateReferenceMedia(cwd, mediaType, generationInput);
    if (validation.issues.length) throw Object.assign(new Error(referenceMediaValidationMessage(validation.issues)), { status: 400, data: { issues: validation.issues } });
    const taskRequest = {
      ...generationInput,
      ...validation.request,
      ...(validation.adjustments.length ? { capabilityAdjustments: validation.adjustments } : {}),
    };
    const resolved = await u.mediaGeneration.resolveMediaRequestWithFallback(taskRequest, mediaType);
    // ACT: 节点入口也注入已验证规避策略并解析槽身份；槽上限守卫延后到重放检查之后执行。
    const guards = await applyNodeQualityGuards({ cwd, mediaType, resolved, assertSlot: false });
    return {
      index,
      resolved,
      guards,
      force: rowForce === true ? true : undefined,
      adjustments: validation.adjustments,
      line: {
        shotId: typeof resolved.shotId === "string" && resolved.shotId.trim() ? resolved.shotId.trim() : null,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        mediaType,
        quantity: 1,
        parameterHash: createHash("sha256").update(stableStringify(resolved)).digest("hex"),
      },
    };
  }));

  type NodeCapacity = { opId: string; index: number; slot?: string; productionId?: string; rootProductionId?: string; branchId?: string; contentVersion?: string; cacheHit?: boolean };
  // 逐行内容版本在一次提交内只算一次，贯穿批次指纹→缓存查询→预留→SQLite→回执；预算确认前后都复用同一份。
  const contentVersions = new Map<number, string | undefined>();
  for (const entry of entries) {
    const forced = force === true || entry.force === true;
    contentVersions.set(entry.index, forced ? undefined : await mediaRequestContentVersion(cwd, mediaType, entry.resolved));
  }
  const effectiveBatchId = batchId ?? crypto.randomUUID();
  // ACT: 归属会话/运行只用于构造批次身份；是否允许本次新建仍由后面的归属活动性校验决定。
  const attributionSessionFile = sessionFile ?? originSessionFile;
  const batchBase = opId
    ?? (batchId ? `batch:${batchId}` : createHash("sha256").update(stableStringify({
      sessionFile: attributionSessionFile, runId, requests: entries.map(entry => entry.resolved),
    })).digest("hex").slice(0, 24));
  const rowOpIdOf = (index: number) => createHash("sha256").update(`${batchBase}\u0000${index}`).digest("hex").slice(0, 24);
  // 批次身份与逐行身份的唯一构造入口：只读重放探测、预算前登记、预算后提交共用同一份选项。
  // scope 只在 Agent 归属请求上提供会话/冻结身份；手动无归属批次保持原有身份（不带 sessionFile/identity/逐行 opId）。
  const nodeBatchOptions = (list: typeof entries, scope: { sessionFile?: string; branchId?: string; identity?: MediaTaskIdentity } = {}) => ({
    origin: "node" as const,
    ...(scope.sessionFile ? { sessionFile: scope.sessionFile } : {}),
    force,
    batchId: effectiveBatchId,
    perRowForce: list.map(entry => entry.force),
    ...(scope.sessionFile ? { perRowOpIds: list.map(entry => rowOpIdOf(entry.index)) } : {}),
    perRowContentVersion: list.map(entry => contentVersions.get(entry.index)),
    perRowFingerprintIdentity: list.map(entry => ({
      ...(entry.guards.slotGuard.slot ? { slot: entry.guards.slotGuard.slot } : {}),
      ...(scope.branchId ? { branchId: scope.branchId } : {}),
    })),
    ...(scope.identity ? { identity: scope.identity } : {}),
  });
  const taskOfEntry = (entry: (typeof entries)[number], submission: { id: string; cacheHit?: true; result?: GeneratedMedia[] }) => ({
    index: entry.index,
    id: submission.id,
    ...(submission.cacheHit ? { cacheHit: true, ...(submission.result ? { result: submission.result } : {}) } : {}),
    ...(entry.adjustments.length ? { adjustments: entry.adjustments } : {}),
    request: entry.resolved,
  });
  const blockedOf = (list: typeof entries, blockedIndexes: ReadonlySet<number>, details?: ReadonlyMap<number, { code?: string; reason: string }>) => list
    .filter(entry => blockedIndexes.has(entry.index))
    .map(entry => ({
      index: entry.index, shotId: entry.line.shotId,
      ...(details?.get(entry.index)?.code ? { code: details.get(entry.index)!.code } : {}),
      ...(details?.get(entry.index)?.reason ? { reason: details.get(entry.index)!.reason } : {}),
    }));
  // 回传 index 让调用方把任务/被拦截行对回原始请求顺序；同一 shot 多行时不能只靠 shotId 区分。
  const tasksOf = (list: typeof entries, submissions: ReadonlyMap<number, { id: string; cacheHit?: true; result?: GeneratedMedia[] }>, blockedIndexes: ReadonlySet<number>) => list
    .filter(entry => !blockedIndexes.has(entry.index))
    .map(entry => {
      const submission = submissions.get(entry.index);
      if (!submission?.id) {
        throw Object.assign(new Error(`批次 ${effectiveBatchId} 第 ${entry.index + 1} 行没有任务 id，本次不能返回成功；请到任务中心核对批次账本`), {
          status: 500, code: "MEDIA_TASK_BATCH_ROW_MISSING", data: { code: "MEDIA_TASK_BATCH_ROW_MISSING", batchId: effectiveBatchId, index: entry.index },
        });
      }
      return taskOfEntry(entry, submission);
    });
  const replaySubmission = (row: { taskId?: string; outcome: string }) => row.outcome === "cacheHit"
    ? { id: row.taskId!, cacheHit: true as const, result: u.mediaTasks.getMediaTask(row.taskId!)?.result ?? [] }
    : { id: row.taskId! };
  const replayResult = (replayed: { batchId: string } & MediaTaskBatchReplayRows) => {
    const submissions = new Map<number, { id: string; cacheHit?: true; result?: GeneratedMedia[] }>();
    replayed.submissions.forEach((submission, index) => { if (submission?.id) submissions.set(index, submission); });
    const blockedIndexes = new Set(replayed.blockedIndexes);
    const ledger = u.mediaTasks.getMediaTaskBatch(cwd, replayed.batchId);
    const details = new Map((ledger?.results ?? []).filter(row => row.outcome === "blocked").map(row => [row.index, { ...(row.code ? { code: row.code } : {}), reason: row.reason ?? "该行未提交" }] as const));
    return { batchId: replayed.batchId, tasks: tasksOf(entries, submissions, blockedIndexes), blocked: blockedOf(entries, blockedIndexes, details) };
  };
  // ACT: 只读重放探测先于归属活动性校验。无桥接/冻结登记的 opId 一律不进入重放（必须继续走归属门），
  // 命中直接返回原行或原终态错误：零新任务、零供应商提交、不需要活动 control。改行/换归属按完整指纹返回 409。
  const replayFrozen = batchId && opId && attributionSessionFile && runId
    ? await readReplayFrozenNodeRegistration(cwd, { opId, sessionFile: attributionSessionFile, runId })
    : undefined;
  if (replayFrozen) {
    // ACT: 用 opId 冻结的分支复算与首次提交完全一致的槽身份，不依赖活动 control。
    const replayControl: NodeQualityGuardControl = { ...(replayFrozen.branchId ? { branchId: replayFrozen.branchId } : {}) };
    for (const entry of entries) {
      entry.guards.slotGuard = resolveNodeMediaSlotGuard({ sessionFile: attributionSessionFile, control: replayControl, mediaType, resolved: entry.resolved });
    }
    const replayed = u.mediaTasks.readCompletedMediaTaskBatch(cwd, mediaType, entries.map(entry => entry.resolved), nodeBatchOptions(entries, {
      sessionFile: attributionSessionFile,
      ...(replayFrozen.branchId ? { branchId: replayFrozen.branchId } : {}),
      identity: frozenNodeBatchIdentity(replayFrozen),
    }));
    if (replayed) return res.json(success(replayResult(replayed)));
  }
  // 重放未命中才做归属活动性校验：Agent 发起的请求拿不到活动 control 时直接拒绝，不能降级成手动付款路径。
  // 手动无会话节点不带任何归属字段，attribution 为 undefined，后续仍走原有确认/提交。
  const attribution = resolveNodeEntryAttribution(cwd, { sessionFile, originSessionFile, runId, opId, taskId, executorGeneration });
  // ACT: 节点入口（含 Agent 经 node:generateVideo 触发的节点生成）都必须核验首帧/尾帧来源，不能借归属字段绕过。
  if (mediaType === "video") await assertManualFrameSources(cwd, entries);
  // ACT: 节点入口不经过 Agent 插件，不能借同一接口夹带 Agent 的合同/身份字段绕过插件校验（含 Agent 经节点函数触发的生成）；
  // 需要这些字段时只能走已登记的工具生成路径。
  for (const [index, raw] of requests.entries()) {
    const forbidden = ["shotPlan", "imagePlan", "subjectAnchors", "subjectIds"].filter(key => Object.hasOwn(raw, key));
    if (Array.isArray(raw.referenceOrder) && raw.referenceOrder.some(ref => ref && typeof ref === "object" && Object.hasOwn(ref, "subjectId"))) forbidden.push("referenceOrder.subjectId");
    if (forbidden.length) {
      throw Object.assign(new Error(`节点入口第 ${index + 1} 条请求包含仅 Agent 工具生成可用的字段（${forbidden.join("、")}），已拒绝；请改用 Agent 生成工具并完成身份/来源校验`), {
        status: 400, code: "MANUAL_AGENT_FIELDS_FORBIDDEN", data: { code: "MANUAL_AGENT_FIELDS_FORBIDDEN", index, fields: forbidden },
      });
    }
  }
  const control = attribution?.control;
  // ACT: 额度/归属/闸门写根会话制作记录；任务行仍按 attribution.sessionFile 路由回执。
  const productionSessionFile = attribution ? basename(attribution.control.sessionPath) : undefined;
  // ACT: 受理时先按 opId 冻结媒体身份；没有桥接/制作登记就直接拒绝，不能静默使用当前活动状态或降级手动。
  const frozen = attribution ? await resolveFrozenNodeRegistration(cwd, attribution) : undefined;
  // ACT: 提交前先确认发起该生成的桥接操作仍是当前执行端（接管/撤销后旧窗口不得再建单）。
  if (attribution) await assertNodeEntryBridgeCurrent(cwd, attribution, "submit");
  const mediaControl = control && frozen ? ({ ...control, branchId: frozen.branchId } as AgentRunControl) : control;
  // ACT: 活动 control 下复核的槽身份必须与重放探测用冻结分支复算的结果一致；手动批次不生成槽身份。
  if (attribution) {
    for (const entry of entries) {
      entry.guards.slotGuard = resolveNodeMediaSlotGuard({ sessionFile: productionSessionFile ?? attribution.sessionFile, control: mediaControl, mediaType, resolved: entry.resolved });
    }
  }
  // ACT: 批次指纹只含登记时已确定、可重放复现的归属；productionId 等建单后才创建的派生身份不进指纹。
  // Agent 节点一律使用 opId 登记时冻结的 run/controlRevision/授权/分支，避免活动状态变化改变同一批次身份。
  const batchIdentity = attribution && control ? {
    ...(frozen?.branchId ? { branchId: frozen.branchId } : {}),
    ...(frozen?.runId ?? control.runId ? { runId: frozen?.runId ?? control.runId } : {}),
    ...(typeof (frozen?.controlRevision ?? control.controlRevision) === "number" ? { controlRevision: frozen?.controlRevision ?? control.controlRevision } : {}),
    authorization: frozen?.authorization ?? {
      source: "node",
      ...(control.runId ? { runId: control.runId } : {}),
      ...(typeof control.controlRevision === "number" ? { controlRevision: control.controlRevision } : {}),
      unattended: control.unattended === true,
    },
  } : undefined;
  const registeredNodeOptions = () => nodeBatchOptions(entries, attribution ? {
    sessionFile: attribution.sessionFile,
    ...(frozen?.branchId ? { branchId: frozen.branchId } : {}),
    ...(batchIdentity ? { identity: batchIdentity } : {}),
  } : {});
  // ACT: 只读重放检查在槽 10 轮上限守卫之前——极晚重放仍返回原行，不因当前槽已封顶改抛 AGENT_SLOT_CAP_REACHED。
  // 活动归属下仍保留一次探测：首次探测与这里之间并发完成的同批次请求在此复用原行，不会重复建单。
  const replayed = batchId
    ? u.mediaTasks.readCompletedMediaTaskBatch(cwd, mediaType, entries.map(entry => entry.resolved), registeredNodeOptions())
    : undefined;
  if (replayed) return res.json(success(replayResult(replayed)));
  // ACT: 只读重放命中时不重新校验目标（不新建付费任务）；新提交必须在预算门与供应商提交前校验显式写回节点。
  for (const item of parsed) {
    try {
      await resolveWorkspaceTargetGenerationNode(cwd, mediaType, item, canvasPath);
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 400, code: "GENERATION_TARGET_INVALID" });
    }
  }
  // ACT: 批次账本始终按完整原始行登记；预算未放行的行作为 blocked 结果留在账本里，不从指纹/行集合消失。
  const prepared = u.mediaTasks.prepareMediaTaskBatch(cwd, mediaType, entries.map(entry => entry.resolved), registeredNodeOptions());
  const priorRows = new Map(prepared.batch.results.map(row => [row.index, row]));
  const priorSubmissions = new Map<number, { id: string; cacheHit?: true; result?: GeneratedMedia[] }>();
  for (const entry of entries) {
    const row = priorRows.get(entry.index);
    if (row?.taskId) priorSubmissions.set(entry.index, replaySubmission(row));
  }
  // ACT: 预算估算/确认只统计将真正新建的行；缓存/已建单行先判定，0 新行时完全跳过预算门。
  const attachCachedCandidates = async (cached: { id: string; result: GeneratedMedia[] }, entry: (typeof entries)[number]) => {
    if (!attribution || !control || !productionSessionFile) return;
    const identity = frozen?.productionId
      ? { productionId: frozen.productionId, rootProductionId: frozen.rootProductionId, branchId: frozen.branchId }
      : await readProductionIdentity(cwd, productionSessionFile, {
        ...(control.canvasId ? { canvasId: control.canvasId } : {}),
        ...(frozen?.branchId ? { branchId: frozen.branchId } : {}),
      }).catch(() => undefined);
    if (!identity) return;
    for (const asset of cached.result) {
      if (typeof asset?.path !== "string" || !asset.path) continue;
      await linkCachedMediaCandidate(cwd, productionSessionFile, {
        productionId: identity.productionId,
        ...(identity.branchId ? { branchId: identity.branchId } : {}),
        path: asset.path,
        mediaType: asset.mediaType,
        origin: "node",
        taskId: cached.id,
        request: entry.resolved,
      }).catch(error => console.warn("[agent] 缓存命中候选关联失败（不影响本次返回）：", error));
    }
  };
  const cachedByIndex = new Map<number, { id: string; result: GeneratedMedia[] }>();
  for (const entry of entries) {
    if (priorSubmissions.has(entry.index)) continue;
    if (force === true || entry.force) continue;
    const cached = findCachedMediaTaskResult(cwd, mediaType, entry.resolved, contentVersions.get(entry.index));
    if (!cached) continue;
    cachedByIndex.set(entry.index, cached);
    await attachCachedCandidates(cached, entry);
  }
  // ACT: 逐行屏障按真实制作/分支身份判定：同制作同镜头 unknown 改 Prompt/模型/force 仍挡，其他制作/分支不挡；
  // 无归属的手动节点不提供 identity，保持原有同一目标/槽位范围挡。
  const barrierIdentity: MediaTaskIdentity | undefined = attribution && productionSessionFile
    ? (frozen?.productionId
      ? {
          productionId: frozen.productionId,
          ...(frozen.rootProductionId ? { rootProductionId: frozen.rootProductionId } : {}),
          ...(frozen.branchId ? { branchId: frozen.branchId } : {}),
        }
      : await readProductionIdentity(cwd, productionSessionFile, {
          ...(control?.canvasId ? { canvasId: control.canvasId } : {}),
          ...(frozen?.branchId ? { branchId: frozen.branchId } : {}),
        }).catch(() => undefined))
    : undefined;
  const barrierByIndex = new Map<number, { code?: string; reason: string }>();
  for (const entry of entries) {
    if (priorSubmissions.has(entry.index) || cachedByIndex.has(entry.index)) continue;
    const decision = decideMediaTaskSubmission(cwd, mediaType, entry.resolved, {
      force: force === true || entry.force === true,
      ...(contentVersions.get(entry.index) ? { contentVersion: contentVersions.get(entry.index) } : {}),
      ...(barrierIdentity ? { identity: barrierIdentity } : {}),
    });
    if (decision.kind === "barrier") barrierByIndex.set(entry.index, { code: decision.code, reason: mediaTaskBarrierError(decision).message });
  }
  const createRows = entries.filter(entry => !priorSubmissions.has(entry.index) && !cachedByIndex.has(entry.index) && !barrierByIndex.has(entry.index));
  // ACT: 只对真正要新建的行做槽 10 轮上限守卫；重放与纯缓存命中先返回原结果，不被上限门拦截。
  // 新生成的上限不因此放宽（createRows 仍逐行检查）。
  if (attribution && productionSessionFile && createRows.length) {
    for (const entry of createRows) {
      const slot = entry.guards.slotGuard.slot;
      if (!slot) continue;
      await assertSlotRegenerationAllowed(cwd, productionSessionFile, {
        slot,
        scope: {
          ...(mediaControl?.goal ? { goal: mediaControl.goal } : {}),
          ...(mediaControl?.canvasId ? { canvasId: mediaControl.canvasId } : {}),
          ...(frozen?.branchId ? { branchId: frozen.branchId } : {}),
          ...(control?.preferenceRevision !== undefined ? { preferenceVersion: control.preferenceRevision } : {}),
        },
      });
    }
  }

  // ACT: 只在 Agent 归属批次上接出队复核；手动无归属节点保持原有确认/提交路径。
  const nodeBeforeSubmit = attribution && frozen
    ? () => assertNodeEntrySubmissionCurrent(cwd, attribution, frozen)
    : undefined;
  const releaseNodeCapacity = async (capacities: ReadonlyMap<number, NodeCapacity>) => {
    if (!productionSessionFile) return;
    for (const item of capacities.values()) {
      await resolveProductionCapacity(cwd, productionSessionFile, { opId: item.opId, outcome: "notExecuted", reason: "nodeBatch:submitFailed" }).catch(() => {});
    }
  };
  /**
   * ACT: 提交阶段失败时按批次账本已落地的逐行结果结算，不能整批按“未执行”释放：
   * 已建单/已复用的行（有 taskId 且非明确失败）保留占额，交给既有任务的终态回执结算；
   * 缓存命中行按 cacheHit 结算；只有明确没建单的行才释放内容与尝试名额。
   * 整批释放会把已在途/已计费订单的占额提前归还，使同槽失败后仍能突破 10 版/10 次上限。
   */
  const settleNodeCapacityAfterSubmitFailure = async (capacities: ReadonlyMap<number, NodeCapacity>, error: unknown) => {
    if (!productionSessionFile || !capacities.size) return;
    const partial = error as { mediaTaskBatchResults?: unknown } | undefined;
    const results = Array.isArray(partial?.mediaTaskBatchResults) ? partial.mediaTaskBatchResults as MediaTaskBatchRowResult[] : [];
    const byIndex = new Map(results.map(row => [row.index, row]));
    for (const item of capacities.values()) {
      const row = byIndex.get(item.index);
      if (row?.taskId && row.outcome !== "failed") continue;
      const outcome = row?.outcome === "cacheHit" ? "cacheHit" : "notExecuted";
      await resolveProductionCapacity(cwd, productionSessionFile, {
        opId: item.opId,
        outcome,
        reason: outcome === "cacheHit" ? "nodeBatch:cacheHit" : "nodeBatch:submitFailed",
      }).catch(() => {});
    }
  };
  /**
   * ACT: 按完整原始行提交本批；approvedIndexes 之外的新建行按 blocked 结果写入账本。
   * 缓存/已建单行不建新单、不扣额，只在账本里落确定结果。
   */
  const commitRows = async (approvedIndexes: ReadonlySet<number>) => {
    const blockedByIndex = new Map<number, { code?: string; reason: string }>(barrierByIndex);
    for (const entry of createRows) {
      if (approvedIndexes.has(entry.index)) continue;
      blockedByIndex.set(entry.index, { code: "MEDIA_BUDGET_ROW_NOT_APPROVED", reason: "用户预算确认未放行本行；本次未新建订单" });
    }
    const submittingRows = createRows.filter(entry => approvedIndexes.has(entry.index));
    // ACT: 待核对闸门只拦“确定要新建付费订单”的路径。
    if (submittingRows.length) {
      const reconcileBlocked = productionReconcileBlockedError(control);
      if (reconcileBlocked) throw reconcileBlocked;
    }
    const capacityByIndex = new Map<number, NodeCapacity>();
    if (attribution && control && productionSessionFile && submittingRows.length) {
      const firstModel = submittingRows.find(entry => entry.resolved.providerId && entry.resolved.modelId)?.resolved;
      const scope = {
        goal: control.goal,
        ...(control.canvasId ? { canvasId: control.canvasId } : {}),
        ...(frozen?.branchId ? { branchId: frozen.branchId } : {}),
        ...(frozen?.canvasPath ? { canvasPath: frozen.canvasPath } : {}),
        ...(frozen?.productionId ? { productionId: frozen.productionId } : {}),
        ...(frozen?.rootProductionId ? { rootProductionId: frozen.rootProductionId } : {}),
        ...(control.preferenceRevision !== undefined ? { preferenceVersion: control.preferenceRevision } : {}),
        ...(firstModel?.providerId && firstModel.modelId ? { model: { providerId: firstModel.providerId, modelId: firstModel.modelId } } : {}),
      };
      for (const entry of submittingRows) {
        try {
          const rowOpId = rowOpIdOf(entry.index);
          const slot = entry.guards.slotGuard.slot;
          const contentVersion = contentVersions.get(entry.index);
          const reserved = await reserveProductionCapacity(cwd, productionSessionFile, {
            opId: rowOpId, kind: "media", candidates: 1,
            ...(slot ? { slot } : {}),
            ...(contentVersion ? { contentVersion } : {}),
            ...(frozen?.branchId ? { branchId: frozen.branchId } : {}),
            scope,
          });
          const capacity: NodeCapacity = {
            opId: rowOpId, index: entry.index, ...(slot ? { slot } : {}), contentVersion, cacheHit: reserved.cacheHit,
            productionId: reserved.productionId, rootProductionId: reserved.rootProductionId,
            ...(reserved.branchId ? { branchId: reserved.branchId } : {}),
          };
          if (reserved.cacheHit) {
            // ACT: 预留判为 cacheHit 时提交前必须用同一 contentVersion 复核 SQLite 真实产物；
            // 缓存失效/产物缺失时重新取得真实额度（不得以 0 尝试额度生成），并继续走真实提交。
            const rechecked = force === true || entry.force ? null : findCachedMediaTaskResult(cwd, mediaType, entry.resolved, contentVersion);
            if (rechecked) {
              cachedByIndex.set(entry.index, rechecked);
              await attachCachedCandidates(rechecked, entry);
              await resolveProductionCapacity(cwd, productionSessionFile, { opId: rowOpId, outcome: "cacheHit", reason: "nodeBatch:cacheHit" }).catch(error => console.warn("[agent] 结算缓存命中预留失败：", error));
              continue;
            }
            const reacquired = await reacquireProductionCapacity(cwd, productionSessionFile, { opId: rowOpId, reason: "nodeBatch:cacheRevalidatedMissing" });
            capacityByIndex.set(entry.index, {
              ...capacity, cacheHit: false, productionId: reacquired.productionId,
              rootProductionId: reacquired.rootProductionId, ...(reacquired.branchId ? { branchId: reacquired.branchId } : {}),
            });
            continue;
          }
          capacityByIndex.set(entry.index, capacity);
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === "AGENT_PRODUCTION_STEP_BLOCKED"
            && (error as { data?: { kind?: unknown } }).data?.kind === "media") {
            blockedByIndex.set(entry.index, { code: "AGENT_PRODUCTION_STEP_BLOCKED", reason: error instanceof Error ? error.message : String(error) });
            continue;
          }
          await releaseNodeCapacity(capacityByIndex);
          throw error;
        }
      }
    }
    // ACT: 预留后、建单前用同一算法复核引用素材内容；变化说明准入与提交之间引用被替换。
    const changedContentRows: number[] = [];
    const submittedRows = entries.filter(entry => capacityByIndex.has(entry.index));
    for (const entry of submittedRows) {
      const expected = contentVersions.get(entry.index);
      if (!expected) continue;
      const actual = await mediaRequestContentVersion(cwd, mediaType, entry.resolved);
      if (actual !== expected) changedContentRows.push(entry.index);
    }
    if (changedContentRows.length) {
      await releaseNodeCapacity(capacityByIndex);
      throw Object.assign(new Error(`内容版本在准入后发生变化（第 ${changedContentRows.map(index => index + 1).join("、")} 行引用素材内容已改变）；本次没有提交任何付费生成，已释放本批预留，请重新发起生成`), {
        status: 409, code: "AGENT_MEDIA_CONTENT_VERSION_CHANGED", data: { changedRows: changedContentRows },
      });
    }
    const perRowIdentity = entries.map(entry => {
      const capacity = capacityByIndex.get(entry.index);
      return {
        ...(entry.guards.slotGuard.slot ? { slot: entry.guards.slotGuard.slot } : {}),
        ...(capacity?.productionId ? { productionId: capacity.productionId } : {}),
        ...(capacity?.rootProductionId ? { rootProductionId: capacity.rootProductionId } : {}),
        ...(capacity?.branchId ? { branchId: capacity.branchId } : {}),
      };
    });
    const perRowCached = entries.map(entry => cachedByIndex.get(entry.index));
    const perRowBlocked = entries.map(entry => blockedByIndex.get(entry.index));
    let batch: Awaited<ReturnType<typeof u.mediaTasks.submitMediaTaskBatch>>;
    try {
      batch = u.mediaTasks.submitMediaTaskBatch(cwd, mediaType, entries.map(entry => entry.resolved), {
        ...registeredNodeOptions(),
        // ACT: 排队任务出队、真正调用供应商前复核归属/无人值守/新输入，失败按未执行撤回。
        ...(nodeBeforeSubmit ? { beforeSubmit: nodeBeforeSubmit } : {}),
        perRowIdentity,
        ...(perRowCached.some(Boolean) ? { perRowCached } : {}),
        ...(perRowBlocked.some(Boolean) ? { perRowBlocked } : {}),
      });
    } catch (error) {
      // ACT: 半批失败按行结果结算；已建单/已复用行不得整批释放占额。
      await settleNodeCapacityAfterSubmitFailure(capacityByIndex, error);
      throw error;
    }
    const batchRecord = u.mediaTasks.getMediaTaskBatch(cwd, batch.batchId);
    for (const row of batchRecord?.results ?? []) {
      if (row.outcome !== "blocked" || blockedByIndex.has(row.index)) continue;
      blockedByIndex.set(row.index, { ...(row.code ? { code: row.code } : {}), reason: row.reason ?? "该行未提交" });
    }
    // ACT: 缓存命中/复用行不新建任务，立即按零成本命中或“明确未执行”结算本行预留。
    if (productionSessionFile && capacityByIndex.size) {
      const outcomes = new Map((batchRecord?.results ?? []).map(row => [row.index, row.outcome]));
      for (const item of capacityByIndex.values()) {
        const outcome = outcomes.get(item.index);
        // ACT: created 与 reused（账本行已有 taskId）的占额都交给既有任务终态回执结算；
        // 复用在途订单时按“未执行”释放会提前归还该订单的内容/尝试占额。
        if (outcome === "created" || outcome === "reused") continue;
        const cacheHit = outcome === "cacheHit";
        await resolveProductionCapacity(cwd, productionSessionFile, {
          opId: item.opId, outcome: cacheHit ? "cacheHit" : "notExecuted",
          reason: cacheHit ? "nodeBatch:cacheHit" : "nodeBatch:reused",
        }).catch(error => console.warn("[agent] 结算节点批次预留失败：", error));
      }
    }
    const submissions = new Map<number, { id: string; cacheHit?: true; result?: GeneratedMedia[] }>(priorSubmissions);
    for (const [index, cached] of cachedByIndex) submissions.set(index, { id: cached.id, cacheHit: true, result: cached.result });
    entries.forEach((entry, index) => {
      if (submissions.has(entry.index) || blockedByIndex.has(entry.index)) return;
      const submission = batch.submissions[index];
      if (submission?.id) submissions.set(entry.index, submission);
    });
    const blockedIndexes = new Set(blockedByIndex.keys());
    return {
      batchId: batch.batchId,
      tasks: tasksOf(entries, submissions, blockedIndexes),
      blocked: blockedOf(entries, blockedIndexes, blockedByIndex),
      slotGuard: (createRows[0] ?? entries[0])?.guards.slotGuard ?? { checked: false, reason: "没有可提交的行" },
    };
  };

  // ACT: 0 个真正新建行（全缓存/全已建单）时完全跳过预算估算与确认，直接登记并返回缓存结果。
  if (!createRows.length) return res.json(success(await commitRows(new Set())));
  // ACT: 整批只估算与过门一次；同一 shot 的多行在 requestedByShot 汇总后才会触发单镜上限；只统计新建行。
  const outcome = await u.mediaBudget.withMediaBudgetLock(cwd, async () => {
    const createIndexes = new Set(createRows.map(entry => entry.index));
    const estimate = await u.mediaBudget.estimateMediaBudget(cwd, createRows.map(entry => entry.line));
    const stale = estimateId && estimateId !== estimate.estimateId
      && !(await u.mediaBudget.isMediaBudgetEstimateCurrent(cwd, estimateId, estimate.lines));
    if (stale) throw budgetError(409, "MEDIA_BUDGET_ESTIMATE_STALE", "本批参数、策略或已发生条数已变化，请重新估算", estimateId!, estimate);
    // ACT: 只有核对到活动 control 的 Agent 节点才走 auto 门；手动无会话节点保持原有普通确认，不替会话自动付费。
    const gate = u.mediaBudget.judgeMediaBudgetGate(estimate, { unattended: control?.unattended === true });
    // ACT: 自动动作在供应商提交前必须确认没有未处理的新输入；未超限的无人值守批次同样适用。
    if (control?.unattended) {
      const violation = u.mediaBudget.checkMediaSubmissionEligibility({ control, automatic: true });
      if (violation) throw Object.assign(new Error(violation.message), { status: violation.status, code: violation.code, data: { code: violation.code, blocked: true } });
    }
    if (gate.action === "proceed" && gate.by === "user") return await commitRows(createIndexes);
    let approved = createRows;
    if (gate.action === "blocked") {
      u.mediaBudget.releaseMediaBudgetPrompt(cwd, estimate.estimateId);
      throw budgetError(403, "MEDIA_BUDGET_BLOCKED", estimate.overProjectCount ? "项目生成条数已达到上限，本次未提交任何付费任务" : "镜头生成条数已达到上限，本次未提交任何付费任务", estimate.estimateId, estimate);
    }
    if (gate.action === "proceed" && gate.by === "auto") {
      // ACT: 记账估算之后、供应商提交之前复核资格；无人值守超限只记账，不弹确认卡。
      const violation = u.mediaBudget.checkMediaSubmissionEligibility({ control, automatic: true });
      if (violation) throw Object.assign(new Error(violation.message), { status: violation.status, code: violation.code, data: { code: violation.code, blocked: true } });
      const decision = u.mediaBudget.recordAutoMediaBudgetDecision(cwd, estimate, control!);
      if (decision.action !== "proceed") {
        throw budgetError(409, "MEDIA_BUDGET_CONFIRM_REQUIRED", "需要确认本次媒体生成条数", estimate.estimateId, estimate);
      }
      return await commitRows(createIndexes);
    }
    const activeEstimateId = estimateId ?? estimate.estimateId;
    const decision = u.mediaBudget.getMediaBudgetDecision(cwd, activeEstimateId);
    if (!decision) {
      if (!u.mediaBudget.claimMediaBudgetPrompt(cwd, activeEstimateId)) {
        throw budgetError(409, "MEDIA_BUDGET_CONFIRM_PENDING", "此预算估算已进入确认流程，当前不重复弹出确认", activeEstimateId, estimate);
      }
      throw budgetError(409, "MEDIA_BUDGET_CONFIRM_REQUIRED", "需要确认本次媒体生成条数", activeEstimateId, estimate);
    }
    if (decision.action !== "proceed") {
      u.mediaBudget.clearMediaBudgetDecision(cwd, activeEstimateId);
      u.mediaBudget.releaseMediaBudgetPrompt(cwd, activeEstimateId);
      throw budgetError(409, "MEDIA_BUDGET_CANCELLED", "本次预算确认已取消；如需重试，请调整参数或预算策略后重新估算", activeEstimateId, estimate);
    }
    if (decision.by === "auto") {
      // ACT: 路由层没有工具调用的 control 上下文；auto 决定必须显式对照当前 control 复核。
      const violation = u.mediaBudget.checkMediaSubmissionEligibility({ control, automatic: true, authorization: decision });
      if (violation) {
        // ACT: 旧 auto 授权已失效时退回普通确认流程，而不是直接报一个客户端无法处理的错误。
        u.mediaBudget.clearMediaBudgetDecision(cwd, activeEstimateId);
        u.mediaBudget.releaseMediaBudgetPrompt(cwd, activeEstimateId);
        if (!u.mediaBudget.claimMediaBudgetPrompt(cwd, activeEstimateId)) {
          throw budgetError(409, "MEDIA_BUDGET_CONFIRM_PENDING", "此预算估算已进入确认流程，当前不重复弹出确认", activeEstimateId, estimate);
        }
        throw budgetError(409, "MEDIA_BUDGET_CONFIRM_REQUIRED", "需要确认本次媒体生成条数", activeEstimateId, estimate);
      }
      approved = createRows;
    } else {
      // ACT: 未勾选的超限镜头不提交，其余已批准行照常放行。
      // ACT: 未批准行仍按原 index 写入批次账本 blocked 结果，重投完整请求可对回原行。
      approved = createRows.filter(entry => u.mediaBudget.isMediaBudgetApproved(cwd, activeEstimateId, entry.line, estimate.policy));
      if (!approved.length) throw budgetError(409, "MEDIA_BUDGET_CONFIRM_REQUIRED", "需要确认本次媒体生成条数", activeEstimateId, estimate);
    }
    return await commitRows(new Set(approved.map(entry => entry.index)));
  });
  res.json(success(outcome));
});
