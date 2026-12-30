import { z } from "zod";
import { createHash } from "node:crypto";
import { formatToolArgumentIssues, type CanvasContext, type GeneratedMedia, type MediaAdapter, type MediaGenerationOutcome, type MediaModel, type MediaPromptEnhancementReceipt, type MediaReference, type QuestionContext, type ToolDefinition, type ToolFiles, type ToolPlugin, type VideoReference } from "@easyvideogen/tools-scaffold/runtime";
import {
  checkShotCameraConsistency, compileImagePlan, compileShotPrompt, dialectCapabilities, dialectOfModel, finalPromptBody, finalPromptMarker,
  formatFirstFrameStatic, hashShotPlan, hashShotPrompt, imagePlanContentDifferences, imagePlanFromShotIr, mediaModeMatches, mergePromptSections, promptMaterialIdentity, shotPromptSource, shotPromptSourceVersion,
  validateImagePlan, validateShotIr,
  type ImagePlan, type ShotCameraEvidence, type ShotIr, type ShotRef,
} from "@easyvideogen/node-shared/shot";
import { agentGenerationArgumentIssues, agentImageGenerationSchema, agentVideoGenerationSchema, listMediaModelsSchema, type MediaGenerationRequest } from "./runtime";
import { readVideoContinuation, readVideoFramePlan, mergeVideoFramePlan, validateVideoFrameRequest, videoContinuationFrameProblems, type VideoContinuation, type VideoFramePlan } from "@easyvideogen/node-shared/videoSettings";
import { storyboardShotIdFromIncomingEdges, videoConsumedSources, videoVersionShotId } from "@easyvideogen/node-shared/shotAttribution";
import { withCanvasReadSnapshot } from "@easyvideogen/node-shared/canvasReadSnapshot";

// ACT: 单条和批量共用同一套准备链路：解析真实模型 → 按 purpose 校验内容合同 → 读取上游 A9 正文 →
// 形成最终 Prompt → 记录真实提交快照。任何调用方都不得再按原始 args 重建“实际提交参数”。
type GenerationContext = {
  canvas?: CanvasContext;
  files?: ToolFiles;
  models: MediaModel[];
  signal?: AbortSignal;
  question?: QuestionContext;
  toolCallId?: string;
  /** 一次批量准备期间共享同一份角色锚点快照；active 切换后的下一次请求重新读取。 */
  characterAnchors?: Promise<CharacterAnchor[]>;
};

type ModelRequest = MediaGenerationRequest & { providerId: string; modelId: string };
type PlanRequest = MediaGenerationRequest & { shotPlan?: unknown; imagePlan?: unknown; upstreamText?: "auto" | "always" | "never"; targetNodeId?: string; acceptCameraWarnings?: boolean };
type SubjectAnchor = NonNullable<MediaGenerationRequest["subjectAnchors"]>[number] & {
  /** 该锚点来自有 versions 台账的角色节点（active 必须带数值 version）；旧版无台账锚点不写。 */
  versioned?: boolean;
};
type SubjectSlot = { subjectId: string; slot: number };
function canonicalContractJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalContractJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().flatMap(key => record[key] === undefined ? [] : [`${JSON.stringify(key)}:${canonicalContractJson(record[key])}`]).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function contentContractHash(value: unknown) {
  return createHash("sha256").update(canonicalContractJson(value)).digest("hex");
}

/**
 * ACT: 首帧静态内容合同 hash 的唯一计算入口：授权后的 ImagePlan + 实际提交 Prompt 一起纳入，
 * 图片版本落盘与视频继承校验共用，避免同一份计划因授权改写或补充正文被判成不同合同。
 */
export function imagePlanContentContractHash(plan: ImagePlan, prompt: string | undefined) {
  // ACT: 授权确认会写回 authorization/requestId/confirmed 等“确认状态”，它不是画面内容；
  // 两侧必须剔除这些字段后再比较，否则同一份计划只因确认过就会被判成不同合同。
  const product = plan.product;
  const stableProduct = product
    ? (() => {
      const { authorization: _authorization, referenceConfirmed: _referenceConfirmed, genericLookAccepted: _genericLookAccepted, ...rest } = product;
      return rest;
    })()
    : undefined;
  const stablePlan = stableProduct ? { ...plan, product: stableProduct } : plan;
  return contentContractHash({ imagePlan: stablePlan, prompt: prompt ?? "" });
}

/** 从 ShotIR 的 t=0 拍派生 ImagePlan 并计算同一口径的合同 hash。 */
export function firstFrameContentContractHash(plan: ShotIr, prompt: string | undefined): string | undefined {
  const derived = validateImagePlan(imagePlanFromShotIr(plan, 0));
  return derived.value ? imagePlanContentContractHash(derived.value, prompt) : undefined;
}

type SameSource = {
  sourceVersion: typeof shotPromptSourceVersion;
  shotPlanHash: string;
  promptHash: string;
  mode: string;
  providerId: string;
  modelId: string;
  hasStartFrame: boolean;
  hasLastFrame: boolean;
  /** 编译正文时实际使用的版本化 adapter；升级后旧正文必须重新编译。 */
  promptAdapter: string;
  promptAdapterRevision: number;
  /** subject 顺序对应的真实 reference_image 槽位与身份映射；变化后旧正文不得复用。 */
  subjectImageSlots: number[];
  subjectSlots: SubjectSlot[];
  /** 真实素材身份：首尾帧、图片/视频/音频路径与已知版本、referenceOrder 顺序；变化后旧正文不得复用。 */
  materialIdentity: string;
};
type PromptSignature = {
  mode: string;
  providerId: string;
  modelId: string;
  hasStartFrame: boolean;
  hasLastFrame: boolean;
  adapterPrompt: string;
  adapterRevision: number;
  subjectImageSlots: number[];
  subjectSlots: SubjectSlot[];
  materialIdentity: string;
};
type PromptSourceMeta = {
  hasStartFrame: boolean;
  hasLastFrame: boolean;
  promptAdapter: string;
  promptAdapterRevision: number;
  subjectImageSlots: number[];
  subjectSlots: SubjectSlot[];
  materialIdentity: string;
};
type PreparedGeneration = {
  request: ModelRequest;
  shotPlan?: ShotIr;
  imagePlan?: ImagePlan;
  /** 生成时实际使用的静态内容合同 hash（首帧继承时必须与本次 ShotIR 的 t=0 合同一致）。 */
  frameContentContractHash?: string;
  /** 仅用于工具后处理落点与版本血缘，不进入供应商请求。 */
  targetNodeId?: string;
  sameSource?: SameSource;
  /** 本次 Prompt 的真实编译条件；未复用上游同源正文时补进 details.request，作为版本 params 的血缘/审计元数据，不由 acceptVersion 恢复。 */
  promptSource?: PromptSourceMeta;
  /** 分镜文本连线补齐只能在最终授权和生成成功后执行，避免确认前修改画布。 */
  storyboardConnection?: { targetNodeId: string; storyboardNodeId: string };
  notices: string[];
};

type CharacterAnchor = {
  name: string;
  path: string;
  mimeType: string;
  nodeId: string;
  characterId?: string;
  view?: "front" | "side" | "back";
  /** character=有真实 characterId 与 active 版本；legacy=只有旧画布标签与输出图。 */
  source: "character" | "legacy";
  /** 当前 active 版本号；无版本台账的旧节点缺省。 */
  version?: number;
  /** 节点存在版本台账；有台账但缺数值版本号时不能按无版本旧节点放行。 */
  versioned?: boolean;
  versionAt?: number;
  /** 旧版无 characterId、同名锚点不止一个：身份不唯一，不能按路径或时间任选一个。 */
  ambiguousLegacy?: boolean;
  /** 角色文件中的完整身份约束；绑定后进入图片与视频最终正文。 */
  identityInstruction?: string;
};
// ACT: 同一轮批量请求可能连续生成多张关键帧；锚点快照挂在本次 GenerationContext 上，只共享一次。
// 不再使用按 CanvasContext 永久成功的 WeakMap：active 切换后的下一次单条请求必须重新读取。

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// ACT: 只有“确定没有可读文本来源”才允许 auto 回落 ShotIR；其他读取/结构错误必须原样抛出。
class UpstreamTextNotFound extends Error {
  readonly code = "UPSTREAM_TEXT_NOT_FOUND";
  constructor(message: string) {
    super(message);
    this.name = "UpstreamTextNotFound";
  }
}

// ACT: 标记只用于识别正式正文节点，标记本身不进入最终 Prompt；正式性由同源元数据校验决定。
function finalPromptSource(text: string) {
  const lines = shotPromptSource(text).split(/\r?\n/);
  return lines.some(line => line.trim() === finalPromptMarker) ? finalPromptBody(text) : undefined;
}

function referenceCount(request: MediaGenerationRequest) {
  return (request.images?.length ?? 0) + (request.videos?.length ?? 0) + (request.audios?.length ?? 0)
    + (request.firstFrame ? 1 : 0) + (request.lastFrame ? 1 : 0);
}

// ACT: 分辨率/尺寸/比例是供应商可读的档位文本，比较时与 mismatchPolicy 的 tokenEqual 一样
// 忽略首尾空格与大小写；提交值本身不改写。
function tokenEqual(left: string, right: string) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function sameTokenList(values: string[] | undefined, value: string) {
  return values?.some(item => tokenEqual(item, value)) ?? false;
}

// ACT: 图片 mode 只有 "text" 表示该模型不支持任何参考图；带参考图的请求不能落到这种模型。
function textOnlyImageModel(model: MediaModel) {
  const modes = Array.isArray(model.mode) ? model.mode : [];
  return modes.length > 0 && modes.every(mode => mode === "text");
}

function modelLimits(models: MediaModel[], mediaType: "image" | "video" | "audio", request: { providerId?: string; modelId?: string }) {
  const model = models.find(item => item.type === mediaType && item.providerId === request.providerId && item.modelId === request.modelId);
  if (!model) return {};
  const durations = (model.durationResolutionMap ?? []).flatMap(item => item.duration);
  const limits = model.referenceLimits;
  const maxReferences = limits ? [limits.image, limits.video, limits.audio].reduce<number>((total, value) => total + (value ?? 0), 0) : undefined;
  return {
    ...(durations.length ? { maxDurationSeconds: Math.max(...durations) } : {}),
    ...(maxReferences ? { maxReferences } : {}),
    model,
  };
}

// ACT: 生成前按真实能力描述拦截参考数、画幅、分辨率、时长与模式，不把错误留到供应商适配器。
function capabilityErrors(models: MediaModel[], mediaType: "image" | "video" | "audio", request: MediaGenerationRequest) {
  const errors: string[] = [];
  const model = models.find(item => item.type === mediaType && item.providerId === request.providerId && item.modelId === request.modelId);
  if (!model) return errors;
  const limits = model.referenceLimits;
  for (const [type, items, label] of [
    ["image", request.images, "参考图"],
    ["video", request.videos, "参考视频"],
    ["audio", request.audios, "参考音频"],
  ] as const) {
    const limit = limits?.[type];
    if (limit !== undefined && (items?.length ?? 0) > limit) errors.push(`${label}最多 ${limit} 个，当前提交 ${items?.length ?? 0} 个`);
  }
  const modes = Array.isArray(model.mode) ? model.mode : [];
  if (request.mode !== undefined && modes.length && !modes.some(mode => JSON.stringify(mode) === JSON.stringify(request.mode))) {
    errors.push(`模型 ${model.modelId} 不支持模式 ${JSON.stringify(request.mode)}`);
  }
  // ACT: mode×素材规则与手工视频节点共用 mediaModeMatches；引用数没超上限不代表组合合法。
  if (mediaType === "video" && request.mode !== undefined) {
    const counts = {
      image: (request.images?.length ?? 0) + (request.firstFrame ? 1 : 0) + (request.lastFrame ? 1 : 0),
      video: request.videos?.length ?? 0,
      audio: request.audios?.length ?? 0,
    };
    if (!mediaModeMatches(request.mode, counts)) {
      const hint = typeof request.mode === "string" && request.mode === "text" ? "text 模式必须零素材；用户要求参考素材时应改用参考模式，不能为适配 text 自动删除参考图"
        : request.mode === "singleImage" ? "singleImage 需要恰好 1 张首帧图"
        : request.mode === "startEndRequired" ? "startEndRequired 需要首尾 2 张图"
        : request.mode === "endFrameOptional" ? "endFrameOptional 需要 1–2 张图且首帧必需"
        : request.mode === "startFrameOptional" ? "startFrameOptional 需要 1–2 张图，单图是尾帧"
        : "参考模式需要至少一项素材且不超过模型声明的数量上限";
      errors.push(`模式 ${JSON.stringify(request.mode)} 与素材组合不匹配（图片 ${counts.image}、视频 ${counts.video}、音频 ${counts.audio}）：${hint}；请优先改用支持当前素材的 mode；如确需删减用户参考图，必须先由用户明确确认，系统不会自动删减`);
    }
  }
  if (mediaType === "video") {
    const durations = model.durationResolutionMap ?? [];
    const allowedDurations = [...new Set(durations.flatMap(item => item.duration))];
    if (request.duration !== undefined && allowedDurations.length && !allowedDurations.includes(request.duration)) {
      errors.push(`模型 ${model.modelId} 不支持 ${request.duration}s，可选：${allowedDurations.join("、")}`);
    }
    if (request.resolution) {
      const allowed = [...new Set(durations.filter(item => request.duration === undefined || item.duration.includes(request.duration)).flatMap(item => item.resolution))];
      if (allowed.length && !sameTokenList(allowed, request.resolution)) errors.push(`当前时长不支持分辨率 ${request.resolution}，可选：${allowed.join("、")}`);
    }
    if (request.ratio && model.ratios?.length && !sameTokenList(model.ratios, request.ratio)) errors.push(`模型不支持比例 ${request.ratio}，可选：${model.ratios.join("、")}`);
    if (request.generateAudio === true && model.audio === false) errors.push("当前模型固定生成无声视频，不支持原生音频；请关闭 generateAudio 或切换支持原生音频的模型");
  }
  if (mediaType === "image") {
    if (request.size && model.imageSizes?.length && !sameTokenList(model.imageSizes, request.size)) errors.push(`模型不支持尺寸 ${request.size}，可选：${model.imageSizes.join("、")}`);
    if (request.ratio && model.imageRatios?.length && !sameTokenList(model.imageRatios, request.ratio)) errors.push(`模型不支持比例 ${request.ratio}，可选：${model.imageRatios.join("、")}`);
    if (textOnlyImageModel(model) && referenceCount(request) > 0) errors.push(`模型 ${model.modelId} 当前只有文生图能力，无法接收本次参考图；请切换到支持参考图的图片模型，或由用户明确选择不使用参考图。系统不会自动移除参考图或降级为纯文本`);
  }
  return errors;
}

// ACT: 未声明音频不等于无声。能力未知时不猜、不写默认值，请求里直接省略，结果按实际音轨探测。
function normalizeGenerateAudio(models: MediaModel[], request: MediaGenerationRequest) {
  const model = models.find(item => item.type === "video" && item.providerId === request.providerId && item.modelId === request.modelId);
  if (!model || model.audio === undefined) {
    delete request.generateAudio;
    return;
  }
  if (model.audio === "optional") {
    request.generateAudio ??= true;
    return;
  }
  // ACT: 显式参数优先；只补未指定时的默认，让能力冲突继续由 capabilityErrors 拒绝，不静默改写用户选择。
  request.generateAudio ??= model.audio;
}

// ACT: 模型解析顺序与节点/服务端一致：用户显式 provider+model → modelId 唯一反查 → 媒体偏好/能力匹配。
// 这里只补齐 providerId，不替用户改模型；真正的“没有选择”由服务端能力匹配或报错处理。
async function resolveModel(media: { resolveRequest(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio"): Promise<ModelRequest> }, request: MediaGenerationRequest, mediaType: "image" | "video" | "audio", models: MediaModel[]) {
  if (request.providerId && request.modelId) return request as ModelRequest;
  if (request.modelId) {
    const providerIds = [...new Set(models.filter(model => model.type === mediaType && model.modelId === request.modelId).map(model => model.providerId))];
    if (providerIds.length === 1) return { ...request, providerId: providerIds[0] } as ModelRequest;
  }
  const resolved = await media.resolveRequest(request, mediaType);
  return { ...request, providerId: resolved.providerId, modelId: resolved.modelId };
}

// ACT: singleImage 的多图拒绝与首帧提升必须由单条、批量共用同一段逻辑，避免批量绕过。
// 其他首尾帧模式与手工节点使用同一套映射：图片按顺序成为首帧/尾帧，不能只提交成参考图。
function normalizeFrameMode(request: MediaGenerationRequest) {
  const mode = request.mode;
  if (mode !== "singleImage" && mode !== "startEndRequired" && mode !== "endFrameOptional" && mode !== "startFrameOptional") return;
  if (mode === "singleImage") {
    if (request.firstFrame && request.images?.length) {
      throw new Error("singleImage 只接受一张图：已提供 firstFrame 时不要再传 images；多参考请改用对应的 reference 模式");
    }
    if (!request.firstFrame && request.images?.length) {
      if (request.images.length > 1) throw new Error("singleImage 只接受一张图：请把关键帧放入 firstFrame，或改用支持多参考的模式");
      request.firstFrame = request.images[0];
      request.images = [];
      // ACT: 首图挪进 firstFrame 后，引用映射要跟着改；否则 {{ref N}} 仍指向已被移除的 image:0。
      if (Array.isArray(request.referenceOrder)) {
        request.referenceOrder = request.referenceOrder.map(reference => reference.type === "image"
          ? reference.index === 0 ? { type: "firstFrame" as const } : { type: "image" as const, index: reference.index - 1 }
          : reference);
      }
    }
    return;
  }
  if (request.firstFrame || request.lastFrame || !request.images?.length) return;
  const images = request.images;
  let firstFrame: (typeof images)[number] | undefined = images[0];
  let lastFrame: (typeof images)[number] | undefined = images[1];
  let consumed = Math.min(2, images.length);
  if (mode === "startFrameOptional" && images.length === 1) {
    // ACT: startFrameOptional 的单图是尾帧，不是首帧；只有两张图时第一张才是首帧。
    firstFrame = undefined;
    lastFrame = images[0];
    consumed = 1;
  }
  request.firstFrame = firstFrame;
  if (lastFrame) request.lastFrame = lastFrame;
  request.images = images.slice(consumed);
  if (Array.isArray(request.referenceOrder)) {
    request.referenceOrder = request.referenceOrder.map(reference => {
      if (reference.type !== "image") return reference;
      if (mode === "startFrameOptional" && images.length === 1) {
        return reference.index === 0 ? { type: "lastFrame" as const } : { type: "image" as const, index: reference.index - 1 };
      }
      if (reference.index === 0) return { type: "firstFrame" as const };
      if (reference.index === 1) return { type: "lastFrame" as const };
      return { type: "image" as const, index: reference.index - consumed };
    });
  }
}

/**
 * ACT: referenceOrder 是付费提交的引用映射；所有槽位必须在真实素材数组内存在，
 * 不能把人物身份绑到悬空图片槽位后依赖服务端兜底或静默忽略。
 */
function assertReferenceOrderMaterials(request: MediaGenerationRequest) {
  for (const [position, reference] of (request.referenceOrder ?? []).entries()) {
    if (reference.type === "image" && !request.images?.[reference.index]) {
      throw new Error(`referenceOrder[${position}].index 指向不存在的图片槽位 ${reference.index + 1}；不能继续提交`);
    }
    if (reference.type === "video" && !request.videos?.[reference.index]) {
      throw new Error(`referenceOrder[${position}].index 指向不存在的视频槽位 ${reference.index + 1}；不能继续提交`);
    }
    if (reference.type === "audio" && !request.audios?.[reference.index]) {
      throw new Error(`referenceOrder[${position}].index 指向不存在的音频槽位 ${reference.index + 1}；不能继续提交`);
    }
    if (reference.type === "firstFrame" && !request.firstFrame) {
      throw new Error(`referenceOrder[${position}].type 声明了首帧，但本次没有提供 firstFrame；不能继续提交`);
    }
    if (reference.type === "lastFrame" && !request.lastFrame) {
      throw new Error(`referenceOrder[${position}].type 声明了尾帧，但本次没有提供 lastFrame；不能继续提交`);
    }
  }
}

function characterNameFromLabel(label: string) {
  const match = /画面主体[：:]\s*([^（(\n|｜|]+)/.exec(label) ?? /^([^（(\n|｜|]{2,16})[｜|]?\s*角色/.exec(label);
  return match?.[1]?.trim();
}

function normalizedCharacterName(value: string) {
  return value.normalize("NFKC").replace(/\s+/g, "").trim().toLowerCase();
}

/** 真实素材路径的规范形式：统一分隔符、去掉 `.`/`..` 与重复斜杠，同一文件的不同写法得到同一个键。 */
function canonicalMaterialPath(path: string) {
  const segments: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments.join("/");
}

function sameWorkspacePath(left: string, right: string) {
  return canonicalMaterialPath(left) === canonicalMaterialPath(right);
}

function addSubjectAnchor(list: SubjectAnchor[], anchor: SubjectAnchor) {
  if (!anchor.subjectId || !anchor.path) return;
  const key = `${anchor.subjectId}\u0000${anchor.nodeId ?? ""}\u0000${anchor.version ?? ""}\u0000${canonicalMaterialPath(anchor.path)}`;
  if (list.some(item => `${item.subjectId}\u0000${item.nodeId ?? ""}\u0000${item.version ?? ""}\u0000${canonicalMaterialPath(item.path)}` === key)) return;
  list.push(anchor);
}

function subjectAnchorOfRef(subjectId: string, ref: StoryboardRefNode): SubjectAnchor {
  return {
    subjectId,
    ...(ref.characterId ? { characterId: ref.characterId } : {}),
    nodeId: ref.nodeId,
    ...(ref.version !== undefined ? { version: ref.version } : {}),
    ...(ref.versioned ? { versioned: true } : {}),
    path: ref.path,
    mimeType: ref.mimeType,
  };
}

/**
 * 分镜 characterRefs 实际绑定的角色锚点也属于本次身份母版来源。
 * 同一张图片被分镜指向不同角色，或同一主体被指向多个节点版本，都属于分镜自身冲突，必须在提交前拒绝。
 */
function recordStoryboardAnchorBindings(plan: { subject: readonly IdentitySubject[] }, refs: readonly StoryboardRefNode[], subjectAnchors: SubjectAnchor[]) {
  const declared = new Map<string, { subjectId: string; characterId: string; nodeId: string; version?: number }>();
  for (const ref of refs) {
    if (ref.role !== "character" || !ref.characterId) continue;
    let subjectId: string | undefined;
    try {
      subjectId = storyboardCharacterSubject(plan.subject, ref.label, ref.characterId).id;
    } catch {
      continue;
    }
    const key = canonicalMaterialPath(ref.path);
    const existing = declared.get(key);
    if (existing && (existing.subjectId !== subjectId || existing.characterId !== ref.characterId)) {
      throw new Error(`分镜 characterRefs 把同一张图片 ${ref.path} 同时指向不同角色（${existing.characterId} 与 ${ref.characterId}）；同一张图片不能作为两个人物身份，请让每个角色指向各自的角色锚点后再提交，本次没有提交付费任务`);
    }
    if (existing && (existing.nodeId !== ref.nodeId || existing.version !== ref.version)) {
      throw new Error(`分镜 characterRefs 把主体「${subjectId}」的图片 ${ref.path} 同时指向多个角色锚点节点（${existing.nodeId}${existing.version !== undefined ? ` v${existing.version}` : ""} 与 ${ref.nodeId}${ref.version !== undefined ? ` v${ref.version}` : ""}）；无法确定唯一来源，请让分镜 characterRefs 只指向一个锚点后再提交，本次没有提交付费任务`);
    }
    declared.set(key, { subjectId, characterId: ref.characterId, nodeId: ref.nodeId, ...(ref.version !== undefined ? { version: ref.version } : {}) });
    addSubjectAnchor(subjectAnchors, subjectAnchorOfRef(subjectId, ref));
  }
}

type AnchorHistoryVersion = { version?: number; state?: string; url: string; mimeType?: string };
type AnchorHistoryNode = { nodeId: string; label: string; characterId?: string; view?: "front" | "side" | "back"; versions: AnchorHistoryVersion[]; outputs: { url: string; mimeType?: string }[] };

/** 读取角色锚点节点的完整版本台账（含历史版本），用于核验显式 subjectId 引用的图片是不是旧版锚点。 */
async function readAnchorHistories(context: GenerationContext): Promise<AnchorHistoryNode[]> {
  if (!context.canvas) return [];
  const projections = await readNodeProjections(context, await allCanvasNodeIds(context), ["characterId", "versions", "view"]);
  const histories: AnchorHistoryNode[] = [];
  for (const [nodeId, node] of projections) {
    if (typeof node.type !== "string" || !node.type.endsWith("characterAnchorNode")) continue;
    const label = typeof node.label === "string" && node.label.trim() ? node.label.trim() : nodeId;
    const characterId = typeof node.data?.characterId === "string" && node.data.characterId.trim() ? node.data.characterId.trim() : undefined;
    const versions: AnchorHistoryVersion[] = [];
    for (const version of Array.isArray(node.data?.versions) ? node.data.versions : []) {
      const url = typeof version.media?.url === "string" ? version.media.url : "";
      if (!url) continue;
      versions.push({
        ...(typeof version.version === "number" ? { version: version.version } : {}),
        ...(typeof version.state === "string" ? { state: version.state } : {}),
        url,
        ...(typeof version.media?.mimeType === "string" && version.media.mimeType ? { mimeType: version.media.mimeType } : {}),
      });
    }
    const outputs: { url: string; mimeType?: string }[] = [];
    for (const output of Object.values(node.outputs ?? {})) {
      const value = output?.dataType === "IMAGE" ? output.value as { url?: unknown; mimeType?: unknown } | undefined : undefined;
      if (typeof value?.url === "string" && value.url) outputs.push({ url: value.url, ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}) });
    }
    const view = node.data?.view === "front" || node.data?.view === "side" || node.data?.view === "back" ? node.data.view : undefined;
    histories.push({ nodeId, label, ...(characterId ? { characterId } : {}), ...(view ? { view } : {}), versions, outputs });
  }
  return histories;
}

/**
 * 主体已有稳定身份（subject.id 或 attributes.characterId）且画布存在对应 characterId 锚点时，只认稳定锚点；
 * 没有稳定锚点证据时才回退到无 characterId 的旧锚点名称匹配，不能拿同名旧锚点稀释或覆盖稳定身份。
 */
function matchingAnchorHistories(histories: readonly AnchorHistoryNode[], subject: IdentitySubject) {
  const characterId = subject.attributes.find(attribute => attribute.key === "characterId")?.value?.trim();
  const stableIds = new Set([subject.id, ...(characterId ? [characterId] : [])]);
  const stable = histories.filter(history => history.characterId && stableIds.has(history.characterId));
  if (stable.length) return stable;
  const name = normalizedCharacterName(subject.name);
  return histories.filter(history => !history.characterId
    && normalizedCharacterName(characterNameFromLabel(history.label) ?? history.label) === name);
}

/** 没有 ShotIR 主体声明时，显式 subjectId 只认稳定 characterId；旧锚点无 characterId 时才按唯一名称。 */
function anchorHistoryDeclaresSubject(history: AnchorHistoryNode, subjectId: string) {
  if (history.characterId) return history.characterId === subjectId;
  const name = characterNameFromLabel(history.label) ?? history.label;
  return normalizedCharacterName(name) === normalizedCharacterName(subjectId);
}

/** 该锚点的当前 active 图片是否就是这张图；没有版本台账的旧锚点按当前输出图判断。 */
function anchorHistoryHasActiveImage(history: AnchorHistoryNode, path: string) {
  if (history.versions.length) {
    const active = history.versions.find(version => version.state === "active");
    return Boolean(active && sameWorkspacePath(active.url, path));
  }
  return history.outputs.some(output => sameWorkspacePath(output.url, path));
}

function numericAnchorVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function assertAnchorVersionUsable(name: string, nodeId: string, versions: readonly AnchorHistoryVersion[], active: AnchorHistoryVersion) {
  if (versions.length && !numericAnchorVersion(active.version)) {
    throw new Error(`角色锚点「${name}」的当前 active 版本缺少数值版本号（nodeId=${nodeId}）；无法证明当前人物版本，请在角色锚点重新采用/保存 active 版本后再生成；本次没有提交视频任务`);
  }
}

function assertCharacterAnchorVersion(anchor: CharacterAnchor) {
  if (anchor.versioned && !numericAnchorVersion(anchor.version)) {
    throw new Error(`角色锚点「${anchor.name}」的当前 active 版本缺少数值版本号（nodeId=${anchor.nodeId}）；无法证明当前人物版本，请在角色锚点重新采用/保存 active 版本后再生成；本次没有提交视频任务`);
  }
}

/**
 * 显式 referenceOrder.subjectId 指向的图片必须与当前 active 角色锚点核对：
 * 分镜 characterRefs 或本次已证明的角色锚点绑定已经给出节点/版本时直接使用该来源，同一图片也挂在其他锚点上不算歧义；
 * 其余情况按主体比对历史，只接受唯一当前 active 来源；旧版、无版本或无法证明的身份在付费提交前阻断。
 */
async function recordMatchingAnchorBindings(
  context: GenerationContext,
  plan: { subject: readonly IdentitySubject[] },
  request: MediaGenerationRequest,
  subjectAnchors: SubjectAnchor[],
) {
  if (!plan.subject.length || !request.referenceOrder?.length) return;
  const explicitRefs = request.referenceOrder.filter(reference => reference.type === "image" && reference.subjectId);
  if (!explicitRefs.length) return;
  const histories = await readAnchorHistories(context);
  for (const reference of explicitRefs) {
    if (reference.type !== "image" || !reference.subjectId) continue;
    const image = request.images?.[reference.index];
    if (!image?.path) continue;
    const subject = subjectByStableId(plan.subject, reference.subjectId);
    // ACT: 已登记来源（分镜 characterRefs 或自动绑定）优先；同图多锚点时只有本次请求自身给出多个不同节点版本才算冲突。
    const confirmed = subjectAnchors.filter(anchor => anchor.subjectId === subject.id
      && anchor.nodeId && sameWorkspacePath(anchor.path, image.path));
    if (confirmed.length) {
      const keys = new Set(confirmed.map(anchor => `${anchor.nodeId}\u0000${anchor.version ?? ""}`));
      if (keys.size > 1) {
        const sources = [...new Set(confirmed.map(anchor => `${anchor.nodeId}${typeof anchor.version === "number" ? ` v${anchor.version}` : ""}`))];
        throw new Error(`主体「${subject.name}」的图片 ${image.path} 同时被本次请求绑定到多个角色锚点来源（${sources.join("、")}）；无法确定唯一来源，请让分镜 characterRefs 只指向一个角色锚点后再提交，本次没有提交付费任务`);
      }
      continue;
    }
    const matching = matchingAnchorHistories(histories, subject).filter(item =>
      item.versions.some(version => sameWorkspacePath(version.url, image.path))
      || item.outputs.some(output => sameWorkspacePath(output.url, image.path)));
    const current = matching.filter(item => anchorHistoryHasActiveImage(item, image.path));
    if (current.length > 1) {
      // ACT: 没有分镜指认节点时，同一图片被多个当前 active 锚点持有属于缺唯一来源，不能替调用方任选一个。
      throw new Error(`人物「${subject.name}」显式引用的图片 ${image.path} 同时被多个角色锚点节点持有（${current.map(item => item.nodeId).join("、")}），本次没有分镜 characterRefs 指定唯一节点与版本；缺少唯一来源证据，请让分镜 characterRefs 明确指向要使用的角色锚点后再提交，本次没有提交付费任务`);
    }
    const history = current[0];
    if (!history) {
      if (matching.length) {
        const active = matching.flatMap(item => item.versions).find(version => version.state === "active");
        const activeLabel = active ? `${active.url}${typeof active.version === "number" ? ` v${active.version}` : ""}` : "无 active 版本";
        throw new Error(`人物「${subject.name}」显式引用的图片 ${image.path} 不是该角色锚点的当前 active 版本（当前 active 为 ${activeLabel}）；请改用当前 active 锚点的图片后再提交，本次没有提交付费任务`);
      }
      throw new Error(`人物「${subject.name}」显式引用的图片 ${image.path} 不属于该角色的当前 active 角色锚点，无法证明人物身份与版本；请使用该角色当前 active 锚点的图片后再提交，本次没有提交付费任务`);
    }
    if (!history.versions.length) {
      const output = history.outputs.find(item => sameWorkspacePath(item.url, image.path))!;
      addSubjectAnchor(subjectAnchors, {
        subjectId: subject.id,
        ...(history.characterId ? { characterId: history.characterId } : {}),
        nodeId: history.nodeId,
        path: image.path,
        mimeType: image.mimeType ?? output.mimeType ?? imageMimeType(image.path),
      });
      continue;
    }
    const active = history.versions.find(version => version.state === "active")!;
    assertAnchorVersionUsable(history.label, history.nodeId, history.versions, active);
    addSubjectAnchor(subjectAnchors, {
      subjectId: subject.id,
      ...(history.characterId ? { characterId: history.characterId } : {}),
      nodeId: history.nodeId,
      version: active.version!,
      versioned: true,
      path: image.path,
      mimeType: image.mimeType ?? active.mimeType ?? imageMimeType(image.path),
    });
  }
}

/** 把本次生成真正涉及的人物主体与当前 active 锚点快照写入内部请求，供制作记录和审查核对版本。 */
function attachSubjectEvidence(request: MediaGenerationRequest, plan: { subject?: readonly { id?: string }[] } | undefined, anchors: SubjectAnchor[]) {
  const subjectIds = new Set<string>();
  for (const subject of plan?.subject ?? []) if (typeof subject.id === "string" && subject.id.trim()) subjectIds.add(subject.id.trim());
  for (const reference of request.referenceOrder ?? []) {
    if (reference.type !== "text" && "subjectId" in reference && typeof reference.subjectId === "string" && reference.subjectId.trim()) subjectIds.add(reference.subjectId.trim());
  }
  // ACT: 即使确认无人物主体也显式写 []；缺失声明与“明确无主体”必须可区分，审查侧不能把旧记录缺字段当成无主体。
  request.subjectIds = [...subjectIds].sort();
  if (anchors.length) {
    request.subjectAnchors = [...anchors].sort((left, right) =>
      `${left.subjectId}\u0000${left.path}`.localeCompare(`${right.subjectId}\u0000${right.path}`));
  }
}

/**
 * ACT: 把本次绑定素材的节点身份写进真实提交快照。分镜人物/场景/道具与自动补入的角色锚点都来自
 * 具体节点版本；后续落点必须复用这份来源，不能等生成完成后再按同路径找第一个节点。
 */
function attachReferenceSources(
  request: MediaGenerationRequest,
  refs: readonly { nodeId: string; path: string; version?: number }[],
  anchors: readonly SubjectAnchor[],
) {
  const sources = new Map<string, { path: string; nodeId: string; handle: string; version?: number }>();
  const add = (path: string, nodeId: string, version?: number) => {
    if (!path || !nodeId) return;
    const normalized = canonicalMaterialPath(path);
    const key = `${normalized}\u0000${nodeId}\u0000${version ?? ""}`;
    if (!sources.has(key)) sources.set(key, { path: normalized, nodeId, handle: "image", ...(version !== undefined ? { version } : {}) });
  };
  for (const ref of refs) add(ref.path, ref.nodeId, ref.version);
  for (const anchor of anchors) if (anchor.nodeId) add(anchor.path, anchor.nodeId, anchor.version);
  if (sources.size) request.referenceSources = [...sources.values()];
}

/**
 * 通用 asset 没有 ShotIR 主体声明：显式 referenceOrder.subjectId 按该角色自己的当前 active 锚点核对；
 * 未声明 subjectId 的图片只要命中当前 active 角色锚点，也自动绑定唯一角色身份（node/version/characterId/subjectId）。
 * 同图多锚点、旧版/归档、无 characterId 的旧锚点或声明角色不符都在付费提交前精确拒绝；普通场景/道具图不命中锚点则不强制绑定。
 */
async function recordAssetSubjectAnchorBindings(
  context: GenerationContext,
  request: MediaGenerationRequest,
  subjectAnchors: SubjectAnchor[],
) {
  const images = request.images ?? [];
  const explicitRefs = (request.referenceOrder ?? []).filter(reference => reference.type === "image" && reference.subjectId);
  if (!images.length && !explicitRefs.length) return;
  const histories = await readAnchorHistories(context);
  const slotSubjects = new Map<number, string>();
  const pathSubjects = new Map<string, { subjectId: string; slot: number }>();
  const explicitIndexes = new Set<number>();
  const bindReferenceSubject = (index: number, subjectId: string) => {
    const existing = request.referenceOrder?.find(reference => reference.type === "image" && reference.index === index);
    if (!existing) {
      request.referenceOrder = [...(request.referenceOrder ?? []), { type: "image", index, subjectId }];
      return;
    }
    if (existing.type === "image" && existing.subjectId && existing.subjectId !== subjectId) {
      throw new Error(`参考图槽位 ${index + 1} 已绑定主体 ${existing.subjectId}，与角色锚点确认的 ${subjectId} 冲突；不会静默采用其中一份，本次没有提交付费任务`);
    }
    if (existing.type === "image" && existing.subjectId !== subjectId) {
      request.referenceOrder = request.referenceOrder!.map(reference =>
        reference.type === "image" && reference.index === index ? { ...reference, subjectId } : reference);
    }
  };
  const addBoundAnchor = (subjectId: string, history: AnchorHistoryNode, image: { path: string; mimeType: string }) => {
    if (!history.versions.length) {
      const output = history.outputs.find(item => sameWorkspacePath(item.url, image.path))!;
      addSubjectAnchor(subjectAnchors, {
        subjectId,
        ...(history.characterId ? { characterId: history.characterId } : {}),
        nodeId: history.nodeId,
        path: image.path,
        mimeType: image.mimeType ?? output.mimeType ?? imageMimeType(image.path),
      });
      return;
    }
    const active = history.versions.find(version => version.state === "active")!;
    assertAnchorVersionUsable(history.label, history.nodeId, history.versions, active);
    addSubjectAnchor(subjectAnchors, {
      subjectId,
      ...(history.characterId ? { characterId: history.characterId } : {}),
      nodeId: history.nodeId,
      version: active.version!,
      versioned: true,
      path: image.path,
      mimeType: image.mimeType ?? active.mimeType ?? imageMimeType(image.path),
    });
  };
  const reserveSlot = (index: number, subjectId: string, path: string) => {
    const slot = index + 1;
    const sameSlot = slotSubjects.get(index);
    if (sameSlot && sameSlot !== subjectId) {
      throw new Error(`参考图槽位 ${slot} 同时绑定主体 ${sameSlot} 与 ${subjectId}；同一张图片不能冒充两个人物身份，本次没有提交付费任务`);
    }
    const pathKey = canonicalMaterialPath(path);
    const pathOwner = pathSubjects.get(pathKey);
    if (pathOwner && pathOwner.subjectId !== subjectId) {
      throw new Error(`参考图槽位 ${pathOwner.slot} 与槽位 ${slot} 同时绑定主体 ${pathOwner.subjectId} 与 ${subjectId}：两个槽位指向同一张图片 ${path}；同一张图片不能冒充两个人物身份，本次没有提交付费任务`);
    }
    slotSubjects.set(index, subjectId);
    pathSubjects.set(pathKey, { subjectId, slot });
  };
  for (const reference of explicitRefs) {
    if (reference.type !== "image" || !reference.subjectId) continue;
    const image = images[reference.index];
    if (!image?.path) continue;
    explicitIndexes.add(reference.index);
    const subjectId = reference.subjectId;
    reserveSlot(reference.index, subjectId, image.path);
    // ACT: 只在该角色自己的锚点里找这张图，不能按路径命中的其他角色锚点（或普通素材图）冒充声明角色。
    const declared = histories.filter(history => anchorHistoryDeclaresSubject(history, subjectId));
    const matching = declared.filter(history => history.versions.some(version => sameWorkspacePath(version.url, image.path))
      || history.outputs.some(output => sameWorkspacePath(output.url, image.path)));
    const current = matching.filter(history => anchorHistoryHasActiveImage(history, image.path));
    if (current.length > 1) {
      throw new Error(`人物「${subjectId}」显式引用的图片 ${image.path} 同时被多个角色锚点节点持有（${current.map(item => item.nodeId).join("、")}）；缺少唯一来源证据，请使用该角色唯一的当前 active 锚点图片后再提交，本次没有提交付费任务`);
    }
    const history = current[0];
    if (history) {
      addBoundAnchor(subjectId, history, image);
      continue;
    }
    if (matching.length) {
      const active = matching.flatMap(item => item.versions).find(version => version.state === "active");
      const activeLabel = active ? `${active.url}${typeof active.version === "number" ? ` v${active.version}` : ""}` : "无 active 版本";
      throw new Error(`人物「${subjectId}」显式引用的图片 ${image.path} 不是该角色锚点的当前 active 版本（当前 active 为 ${activeLabel}）；请改用当前 active 锚点的图片后再提交，本次没有提交付费任务`);
    }
    if (declared.length) {
      const labels = declared.map(item => {
        const active = item.versions.find(version => version.state === "active");
        return `${item.label}（${item.nodeId}）当前 active=${active?.url ?? "无"}${active && typeof active.version === "number" ? ` v${active.version}` : ""}`;
      }).join("；");
      throw new Error(`人物「${subjectId}」显式引用的图片 ${image.path} 不是当前 active 角色锚点（${labels}）；请改用该角色当前 active 锚点的图片后再提交，本次没有提交付费任务`);
    }
    throw new Error(`referenceOrder 声明了主体「${subjectId}」，但图片 ${image.path} 不属于该角色的任何角色锚点版本，无法证明人物身份与版本；请改用该角色当前 active 锚点的图片，并确认 subjectId 填写的是该角色的稳定 ID，本次没有提交付费任务`);
  }
  // ACT: 未写 subjectId 的图片若恰好是当前 active 角色锚点图，仍必须带上角色身份；只能唯一确认时才自动绑定。
  for (const [index, image] of images.entries()) {
    if (explicitIndexes.has(index) || !image?.path) continue;
    const matching = histories.filter(history => history.versions.some(version => sameWorkspacePath(version.url, image.path))
      || history.outputs.some(output => sameWorkspacePath(output.url, image.path)));
    if (!matching.length) continue;
    const current = matching.filter(history => anchorHistoryHasActiveImage(history, image.path));
    if (!current.length) {
      const active = matching.flatMap(item => item.versions).find(version => version.state === "active");
      const activeLabel = active ? `${active.url}${typeof active.version === "number" ? ` v${active.version}` : ""}` : "无 active 版本";
      throw new Error(`图片 ${image.path} 是角色锚点的旧版或非当前 active 版本（当前 active 为 ${activeLabel}）；不能作为当前人物身份提交，请改用该角色当前 active 锚点图片并在 referenceOrder 对应槽位写 subjectId 指定，本次没有提交付费任务`);
    }
    if (current.length > 1) {
      throw new Error(`图片 ${image.path} 同时被多个当前 active 角色锚点节点持有（${current.map(item => item.nodeId).join("、")}）；无法唯一确认人物身份，请在 referenceOrder 对应槽位写 subjectId 指定要使用的稳定角色，本次没有提交付费任务`);
    }
    const history = current[0]!;
    if (!history.characterId) {
      throw new Error(`图片 ${image.path} 来自没有 characterId 的旧版角色锚点「${history.label}」（${history.nodeId}）；无法证明人物身份，请改用带稳定 characterId 的当前 active 角色锚点并在 referenceOrder 对应槽位写 subjectId，本次没有提交付费任务`);
    }
    reserveSlot(index, history.characterId, image.path);
    addBoundAnchor(history.characterId, history, image);
    bindReferenceSubject(index, history.characterId);
  }
}

type IdentitySubject = { id: string; name: string; attributes: { key: string; value: string }[] };

/**
 * 显式 subjectId 只认稳定身份（ShotIR subject.id 或 characterId 属性）；显示名不构成身份证据，
 * 命中多个主体时也不能取第一个。任何不能唯一证明的情况都在提交前报错。
 */
function subjectByStableId(subjects: readonly IdentitySubject[], subjectId: string) {
  const matches = subjects.filter(subject => subject.id === subjectId
    || subject.attributes.some(attribute => attribute.key === "characterId" && attribute.value.trim() === subjectId));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`referenceOrder 的 subjectId「${subjectId}」同时命中多个镜头主体（${matches.map(subject => `${subject.id}／${subject.name}`).join("、")}）；无法确定对应哪一位，存在参考图身份冲突，请改用唯一的 subject.id`);
  }
  if (subjects.some(subject => subject.name === subjectId || normalizedCharacterName(subject.name) === normalizedCharacterName(subjectId))) {
    throw new Error(`referenceOrder 的 subjectId「${subjectId}」只与角色显示名相同，不能证明人物身份，存在参考图身份冲突；请使用稳定的 subject.id 或 characterId，不能按显示名猜`);
  }
  throw new Error(`referenceOrder 的 subjectId ${subjectId} 不在镜头主体列表中；不能把角色槽位绑到未登记主体`);
}

function storyboardCharacterSubject(subjects: readonly IdentitySubject[], label: string, characterId: string) {
  try {
    return subjectByStableId(subjects, characterId);
  } catch {
    throw new Error(`无法证明分镜人物节点「${label}」（characterId=${characterId}）对应镜头主体；请在 ShotIR/ImagePlan 中写入同一 characterId，不能按名称或数组下标猜 Subject`);
  }
}

/**
 * ACT: referenceOrder 的 subjectId 先归一为稳定 subject.id（显示 characterId 与 subject.id 证明同一人时不再误报冲突），
 * 再检查主体唯一槽位、槽位唯一主体与同一真实素材文件唯一主体；单条与批量共用同一条链路。
 */
function canonicalizeReferenceSubjects(subjects: readonly IdentitySubject[], request: MediaGenerationRequest) {
  const order = request.referenceOrder;
  if (!order?.length) return;
  const images = request.images ?? [];
  const subjectSlots = new Map<string, { slot: number; path: string }>();
  const slotSubjects = new Map<number, string>();
  const pathSubjects = new Map<string, { subjectId: string; slot: number }>();
  const normalized = order.map(reference => {
    if (reference.type !== "image" || !reference.subjectId) return reference;
    const subject = subjectByStableId(subjects, reference.subjectId);
    const image = images[reference.index];
    if (!image) throw new Error(`referenceOrder 的 subjectId ${reference.subjectId} 指向不存在的图片槽位 ${reference.index + 1}；不能把角色身份绑到空槽位`);
    const slot = reference.index + 1;
    const canonicalPath = canonicalMaterialPath(image.path);
    const sameSlot = slotSubjects.get(reference.index);
    if (sameSlot && sameSlot !== subject.id) {
      throw new Error(`参考图槽位 ${slot} 同时绑定主体 ${sameSlot} 与 ${subject.id}；同一张图片不能冒充两个人物身份`);
    }
    const existingSlot = subjectSlots.get(subject.id);
    if (existingSlot && (existingSlot.slot !== slot || canonicalMaterialPath(existingSlot.path) !== canonicalPath)) {
      throw new Error(`主体 ${subject.id} 同时绑定了多张参考图；同一角色槽位只能有一张身份母版`);
    }
    const pathOwner = pathSubjects.get(canonicalPath);
    if (pathOwner && pathOwner.subjectId !== subject.id) {
      throw new Error(`参考图槽位 ${pathOwner.slot} 与槽位 ${slot} 同时绑定主体 ${pathOwner.subjectId} 与 ${subject.id}：两个槽位指向同一个真实素材文件 ${image.path}；同一张图片不能冒充两个人物身份`);
    }
    subjectSlots.set(subject.id, { slot, path: image.path });
    slotSubjects.set(reference.index, subject.id);
    pathSubjects.set(canonicalPath, { subjectId: subject.id, slot });
    return subject.id === reference.subjectId ? reference : { ...reference, subjectId: subject.id };
  });
  request.referenceOrder = normalized;
}

function characterViewRank(view: string | undefined) {
  return view === "front" ? 0 : view === "side" ? 1 : view === "back" ? 2 : 3;
}

/** 角色身份参考只认正面图；未声明视图的旧节点按正面处理。 */
function isFrontCharacterView(view: unknown) {
  return view !== "side" && view !== "back";
}

/**
 * 同一个角色只允许一张正面身份参考图。
 * 侧面、背面视图，或同一角色的多张锚点图，都会让生图模型把同一人画成多个人。
 */
async function assertSingleFrontCharacterReferences(context: GenerationContext, images: readonly MediaReference[] | undefined) {
  if (!images?.length || !context.canvas) return;
  const histories = await readAnchorHistories(context);
  const seen = new Map<string, string>();
  for (const image of images) {
    if (/(?:^|\/)assets\/characters\/[^/]+\/(?:side|back)(?:[-_.][^/]*)?$/.test(canonicalMaterialPath(image.path))) {
      throw new Error(`角色参考图 ${image.path} 是侧面或背面视图；同一个角色只传一张已采用的正面图，不要给同一个人传多角度图。请先生成并采用正面图后再生成；本次没有提交付费任务`);
    }
    const matches = histories.filter(history =>
      history.versions.some(version => sameWorkspacePath(version.url, image.path))
      || history.outputs.some(output => sameWorkspacePath(output.url, image.path)));
    if (!matches.length) continue;
    const nonFront = matches.find(history => !isFrontCharacterView(history.view));
    if (nonFront) {
      throw new Error(`角色「${nonFront.label}」的参考图 ${image.path} 是侧面或背面视图；同一个角色只传一张已采用的正面图，不要给同一个人传多角度图。请先生成并采用正面图后再生成；本次没有提交付费任务`);
    }
    const history = matches[0]!;
    const key = history.characterId ? `character:${history.characterId}` : `legacy:${normalizedCharacterName(characterNameFromLabel(history.label) ?? history.label)}`;
    const previous = seen.get(key);
    if (previous && !sameWorkspacePath(previous, image.path)) {
      throw new Error(`角色「${history.label}」同时传入了多张身份参考图；同一个角色只传一张已采用的正面图，不要给同一个人传多角度图。本次没有提交付费任务`);
    }
    seen.set(key, image.path);
  }
}

/**
 * 读取画布上无分镜归属（没有 shotId）的角色锚点图。
 * ACT: 新角色锚点以 data.characterId + active 版本为准；旧资产只在没有 characterId 时读取标签与输出图。
 * 同一角色只绑定一张正面 active 版本；侧面、背面视图不作为身份母版。
 */
function characterIdentityInstruction(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const character = value as {
    name?: unknown;
    anchor?: { faceShape?: unknown; features?: unknown; marks?: unknown; colors?: unknown; skin?: unknown; hair?: unknown };
  };
  const anchor = character.anchor && typeof character.anchor === "object" ? character.anchor : {};
  const text = (field: unknown) => typeof field === "string" && field.trim() ? field.trim() : undefined;
  const parts: string[] = [];
  const faceShape = text(anchor.faceShape);
  const features = text(anchor.features);
  const marks = text(anchor.marks);
  const colors = Array.isArray(anchor.colors) ? anchor.colors.filter((item): item is string => typeof item === "string" && Boolean(item.trim())) : [];
  const skin = text(anchor.skin);
  const hair = text(anchor.hair);
  if (faceShape) parts.push(`脸型：${faceShape}`);
  if (features) parts.push(`五官：${features}`);
  if (marks) parts.push(`疤痣：${marks}`);
  if (colors.length) parts.push(`肤色色值：${colors.join("、")}`);
  if (skin) parts.push(`肤质：${skin}`);
  if (hair) parts.push(`发型：${hair}`);
  const lines: string[] = [];
  const name = text(character.name);
  if (parts.length) {
    lines.push(`角色「${name ?? "未命名"}」身份锚点：${parts.join("；")}。`);
    lines.push("以上特征必须保持完全一致；不要描述服装、饰品等易变外观，服装由场景与分镜决定。");
  }
  return lines.length ? lines.join("\n") : undefined;
}

async function readCharacterAnchors(context: GenerationContext): Promise<CharacterAnchor[]> {
  const canvas = context.canvas;
  if (!canvas) return [];
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await canvas.call({
      name: "findCanvasNodes",
      args: { limit: 100, ...(cursor ? { cursor } : {}) },
    }, context.signal) as { nodes?: { id?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    for (const node of page.nodes ?? []) if (typeof node.id === "string" && node.id) ids.push(node.id);
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);

  const stable: CharacterAnchor[] = [];
  const legacy: CharacterAnchor[] = [];
  const characterInfos = new Map<string, { name?: string; identityInstruction?: string }>();
  for (let offset = 0; offset < ids.length; offset += 20) {
    const chunk = ids.slice(offset, offset + 20);
    const resultNodes: {
      id?: unknown;
      type?: unknown;
      label?: unknown;
      outputs?: Record<string, { dataType?: unknown; value?: unknown }>;
      data?: {
        provenance?: { shotId?: unknown };
        easyvideogenStoryboard?: { shotId?: unknown };
        characterId?: unknown;
        view?: unknown;
        versions?: { version?: unknown; state?: unknown; createdAt?: unknown; media?: { url?: unknown; mimeType?: unknown } }[];
      };
    }[] = [];
    let cursor: string | undefined;
    do {
      const result = await canvas.call({
        name: "getCanvasNodes",
        args: {
          nodeIds: chunk,
          fields: ["type", "label", "outputs", "data"],
          dataKeys: ["provenance", "easyvideogenStoryboard", "characterId", "view", "versions"],
          ...(cursor ? { cursor } : {}),
        },
      }, context.signal) as { nodes?: typeof resultNodes; hasMore?: boolean; nextCursor?: string | null };
      resultNodes.push(...(result.nodes ?? []));
      cursor = result.hasMore && result.nextCursor ? result.nextCursor : undefined;
    } while (cursor);
    for (const node of resultNodes) {
      if (typeof node.id !== "string" || typeof node.label !== "string") continue;
      // ACT: 角色身份母版只认角色锚点节点；普通生成母版、场景、道具图即使同图或同名也不能当成人物锚点。
      if (typeof node.type !== "string" || !node.type.endsWith("characterAnchorNode")) continue;
      const shotId = node.data?.provenance?.shotId ?? node.data?.easyvideogenStoryboard?.shotId;
      if (typeof shotId === "string" && shotId.trim()) continue;
      const characterId = typeof node.data?.characterId === "string" && node.data.characterId.trim() ? node.data.characterId.trim() : undefined;
      if (characterId) {
        const active = node.data?.versions?.find(version => version.state === "active");
        const activeUrl = active?.media?.url;
        // ACT: characterId 存在但没有 active 版本表示母版尚未被采用，不能拿旧输出图冒充 active 锚点。
        if (typeof activeUrl !== "string" || !activeUrl) continue;
        if (!characterInfos.has(characterId)) {
          let info: { name?: string; identityInstruction?: string } = {};
          if (context.files) {
            try {
              const character = JSON.parse((await context.files.readFile(`assets/characters/${characterId}/character.json`)).toString("utf8")) as { name?: unknown };
              if (typeof character.name === "string" && character.name.trim()) info = { ...info, name: character.name.trim(), identityInstruction: characterIdentityInstruction(character) };
            } catch {
              // ACT: 角色文件不可读时不能按标签猜身份；跳过该锚点，让关键帧在提交前报缺锚点。
            }
          }
          characterInfos.set(characterId, info);
        }
        const { name, identityInstruction } = characterInfos.get(characterId) ?? {};
        if (!name) continue;
        const versionAt = typeof active?.createdAt === "string" ? Date.parse(active.createdAt) : undefined;
        stable.push({
          name,
          nodeId: node.id,
          path: activeUrl,
          mimeType: typeof active?.media?.mimeType === "string" ? active.media.mimeType : imageMimeType(activeUrl),
          characterId,
          ...(identityInstruction ? { identityInstruction } : {}),
          ...(node.data?.view === "front" || node.data?.view === "side" || node.data?.view === "back" ? { view: node.data.view } : {}),
          source: "character",
          ...(typeof active?.version === "number" ? { version: active.version } : {}),
          versioned: true,
          ...(versionAt !== undefined && Number.isFinite(versionAt) ? { versionAt } : {}),
        });
        continue;
      }
      const name = characterNameFromLabel(node.label);
      if (!name) continue;
      const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
      const active = versions.find(version => version.state === "active");
      const activeUrl = typeof active?.media?.url === "string" && active.media.url ? active.media.url : undefined;
      // ACT: 有版本台账但没有有效 active 版本时，旧 outputs 只是历史产物，不能当当前人物锚点。
      if (versions.length && !activeUrl) continue;
      let path = activeUrl;
      let mimeType = activeUrl ? (typeof active?.media?.mimeType === "string" && active.media.mimeType ? active.media.mimeType : imageMimeType(activeUrl)) : undefined;
      if (!path) {
        const image = Object.values(node.outputs ?? {}).find(output => output?.dataType === "IMAGE"
          && output.value && typeof output.value === "object"
          && typeof (output.value as { url?: unknown }).url === "string"
          && (output.value as { url: string }).url);
        if (!image) continue;
        const value = image.value as { url: string; mimeType?: unknown };
        path = value.url;
        mimeType = typeof value.mimeType === "string" ? value.mimeType : imageMimeType(value.url);
      }
      const versionAt = typeof active?.createdAt === "string" ? Date.parse(active.createdAt) : undefined;
      if (!isFrontCharacterView(node.data?.view)) continue;
      legacy.push({
        name,
        nodeId: node.id,
        path,
        mimeType: mimeType!,
        source: "legacy",
        ...(typeof active?.version === "number" ? { version: active.version } : {}),
        ...(versions.length ? { versioned: true } : {}),
        ...(versionAt !== undefined && Number.isFinite(versionAt) ? { versionAt } : {}),
      });
    }
  }
  const byCharacter = new Map<string, CharacterAnchor>();
  for (const anchor of stable
    .filter(anchor => isFrontCharacterView(anchor.view))
    .sort((left, right) => characterViewRank(left.view) - characterViewRank(right.view) || (right.versionAt ?? 0) - (left.versionAt ?? 0))) {
    if (anchor.characterId && !byCharacter.has(anchor.characterId)) byCharacter.set(anchor.characterId, anchor);
  }
  // ACT: 旧版无 characterId 的锚点只按名称分组记录冲突，不按路径或时间挑一个“最像”的；
  // 同名多个时标记为歧义，绑定阶段必须要求用户补稳定身份。
  const legacyByName = new Map<string, CharacterAnchor[]>();
  for (const anchor of legacy) {
    const key = normalizedCharacterName(anchor.name);
    legacyByName.set(key, [...(legacyByName.get(key) ?? []), anchor]);
  }
  const uniqueLegacy = [...legacyByName.values()].flatMap(group => group.length === 1 ? group : [{ ...group[0]!, ambiguousLegacy: true }]);
  return [...byCharacter.values(), ...uniqueLegacy];
}

function characterAnchors(context: GenerationContext) {
  context.characterAnchors ??= readCharacterAnchors(context);
  return context.characterAnchors;
}

/**
 * subject.id 也可以直接写角色 ID；一旦它能解析到真实角色，就不得再用 attributes.characterId 指向另一个角色。
 * id 只是业务主体 ID 时与 attributes.characterId 并存仍合法，不能按字符串不等直接拒绝。
 */
async function assertSubjectIdentityConsistent(context: GenerationContext, subjects: readonly IdentitySubject[]) {
  const conflicts = subjects.flatMap((subject, index) => {
    const characterId = subject.attributes.find(attribute => attribute.key === "characterId")?.value?.trim();
    return characterId && characterId !== subject.id ? [{ index, subject, characterId }] : [];
  });
  if (!conflicts.length) return;
  const anchors = await characterAnchors(context).catch(() => []);
  for (const { index, subject, characterId } of conflicts) {
    if (!anchors.some(anchor => anchor.characterId === subject.id)) {
      const registered = await context.files?.access(`assets/characters/${subject.id}/character.json`).then(() => true, () => false) ?? false;
      if (!registered) continue;
    }
    throw new Error(`subject.${index}（${subject.name}）的 id=${subject.id} 与 attributes.characterId=${characterId} 指向不同角色；请只保留一种身份写法：要么把 subject.id 写成该角色 ID 并移除 characterId 属性，要么把 subject.id 改为业务主体 ID、只在 attributes 写 { key: "characterId", value: "${characterId}" }`);
  }
}

async function identityInstructionsForAnchors(context: GenerationContext, anchors: readonly SubjectAnchor[]) {
  if (!anchors.length) return "";
  const all = await characterAnchors(context).catch(() => []);
  const keys = new Set(anchors.flatMap(anchor => [anchor.characterId, anchor.subjectId, anchor.nodeId].filter((value): value is string => Boolean(value?.trim()))));
  const texts = all.flatMap(anchor => {
    if (!anchor.identityInstruction) return [];
    if ([anchor.characterId, anchor.nodeId].some(value => value && keys.has(value))) return [anchor.identityInstruction];
    return [];
  });
  return [...new Set(texts)].join("\n");
}

type StoryboardPayload = {
  shotId?: string;
  shotNumber?: number;
  sceneRef?: string;
  characterRefs: string[];
  propRefs: string[];
};

type StoryboardVersion = {
  version?: unknown;
  state?: unknown;
  media?: { url?: unknown; mimeType?: unknown };
  provenance?: { shotId?: unknown; inputs?: unknown; continuation?: unknown };
  params?: { shotId?: unknown; frameContentContractHash?: unknown; [key: string]: unknown };
  lineage?: { shotId?: unknown; derivedFrom?: { nodeId?: unknown; version?: unknown }[] };
};

type StoryboardProjection = {
  id?: unknown;
  type?: unknown;
  label?: unknown;
  outputs?: Record<string, { dataType?: unknown; value?: unknown }>;
  data?: {
    easyvideogenStoryboard?: unknown;
    textSnapshot?: unknown;
    textPath?: unknown;
    characterId?: unknown;
    view?: unknown;
    materialCategory?: unknown;
    versions?: StoryboardVersion[];
    lineage?: { shotId?: unknown; derivedFrom?: { nodeId?: unknown }[] };
    provenance?: { shotId?: unknown; inputs?: unknown; continuation?: unknown };
  };
  truncated?: { path?: string[]; reason?: string; nextOffset?: number }[];
};

type StoryboardRefNode = {
  nodeId: string;
  role: "scene" | "character" | "prop";
  label: string;
  path: string;
  mimeType: string;
  /** 帧继承核验时按 ShotIR 主体补齐的稳定 id；分镜引用由 characterId 映射。 */
  subjectId?: string;
  /** 当前 active 版本的版本号；无版本台账的旧节点缺省。 */
  version?: number;
  /** 节点存在版本台账；有台账但缺数值版本号时不能按无版本旧节点放行。 */
  versioned?: boolean;
  characterId?: string;
  /** 节点自身持久化的 materialCategory；旧节点缺省表示类别未知，不按名称猜。 */
  materialCategory?: "scene" | "prop";
};

type StoryboardSubject = { id: string; name: string; attributes: { key: string; value: string }[] };

function storyboardList(value: unknown) {
  return Array.isArray(value)
    ? [...new Set(value.flatMap(item => typeof item === "string" && item.trim() ? [item.trim()] : []))]
    : [];
}

function storyboardPayloadOf(value: unknown): StoryboardPayload | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const shotId = typeof raw.shotId === "string" && raw.shotId.trim() ? raw.shotId.trim() : undefined;
  const shotNumber = typeof raw.shotNumber === "number" && Number.isInteger(raw.shotNumber) && raw.shotNumber > 0 ? raw.shotNumber : undefined;
  const sceneRef = typeof raw.sceneRef === "string" && raw.sceneRef.trim() ? raw.sceneRef.trim() : undefined;
  const characterRefs = storyboardList(raw.characterRefs);
  const propRefs = storyboardList(raw.propRefs);
  if (!shotId && shotNumber === undefined && !sceneRef && !characterRefs.length && !propRefs.length) return undefined;
  return {
    ...(shotId ? { shotId } : {}),
    ...(shotNumber !== undefined ? { shotNumber } : {}),
    ...(sceneRef ? { sceneRef } : {}),
    characterRefs,
    propRefs,
  };
}

const storyboardTextPattern = /###\s*结构化数据\s*```json\s*([\s\S]*?)```/i;

// ACT: 旧分镜只有正文结构化 JSON；恢复 shotId 与引用时必须校验 JSON，损坏就明确报错，不能猜。
function storyboardPayloadFromText(nodeId: string, text: string) {
  const match = storyboardTextPattern.exec(text);
  if (!match) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    throw new Error(`分镜节点 ${nodeId} 的正文结构化 JSON 损坏，无法恢复 shotId 与素材引用；请用 storyboardUpsert 重新写入`);
  }
  const payload = storyboardPayloadOf(parsed);
  if (!payload) throw new Error(`分镜节点 ${nodeId} 的正文结构化 JSON 没有 shotId 或 sceneRef/characterRefs/propRefs；无法恢复素材引用`);
  return payload;
}

function storyboardTextOf(node: StoryboardProjection) {
  const outputs = node.outputs ?? {};
  const key = Object.keys(outputs).find(name => outputs[name]?.dataType === "STRING")
    ?? (Object.hasOwn(outputs, "text") ? "text" : undefined);
  if (key) {
    const output = outputs[key];
    // ACT: 节点挂载前 output 可能还是空串；此时 textSnapshot 才是待落盘的正文。
    if (output?.dataType === "STRING" && typeof output.value === "string" && (output.value || typeof node.data?.textSnapshot !== "string")) {
      return { text: output.value, key };
    }
  }
  return typeof node.data?.textSnapshot === "string" ? { text: node.data.textSnapshot } : undefined;
}

async function readStoryboardText(context: GenerationContext, nodeId: string, node: StoryboardProjection) {
  const initial = storyboardTextOf(node);
  let text = initial?.text;
  let next = initial?.key
    ? node.truncated?.find(item => item.reason === "text" && item.path?.join(".") === ["outputs", initial.key, "value"].join("."))?.nextOffset
    : undefined;
  while (next !== undefined) {
    const page = await context.canvas!.call({
      name: "getCanvasNodes",
      args: { nodeIds: [nodeId], path: ["outputs", initial!.key!, "value"], textOffset: next, textLimit: 4000 },
    }, context.signal) as { nodes?: { value?: unknown; truncated?: { reason?: string; nextOffset?: number }[] }[] };
    const chunk = page.nodes?.[0]?.value;
    if (typeof chunk !== "string") throw new Error(`分镜节点 ${nodeId} 的正文无法完整读取`);
    text = (text ?? "") + chunk;
    next = page.nodes?.[0]?.truncated?.find(item => item.reason === "text")?.nextOffset;
  }
  if ((text === undefined || !text) && typeof node.data?.textPath === "string" && node.data.textPath) {
    if (!context.files) throw new Error(`分镜节点 ${nodeId} 的正文文件 ${node.data.textPath} 需要工作区才能读取`);
    try {
      text = (await context.files.readFile(node.data.textPath)).toString("utf8");
    } catch (error) {
      throw new Error(`分镜节点 ${nodeId} 的正文文件 ${node.data.textPath} 读取失败：${errorMessage(error)}`);
    }
  }
  return text;
}

async function readNodeProjections(context: GenerationContext, ids: string[], dataKeys: string[]) {
  const projections = new Map<string, StoryboardProjection>();
  for (let offset = 0; offset < ids.length; offset += 20) {
    const chunk = ids.slice(offset, offset + 20);
    let cursor: string | undefined;
    do {
      const result = await context.canvas!.call({
        name: "getCanvasNodes",
        args: { nodeIds: chunk, fields: ["type", "label", "outputs", "data"], dataKeys, textLimit: 4000, ...(cursor ? { cursor } : {}) },
      }, context.signal) as { nodes?: StoryboardProjection[]; hasMore?: boolean; nextCursor?: string | null };
      for (const node of result.nodes ?? []) {
        if (typeof node.id === "string" && node.id) projections.set(node.id, node);
      }
      cursor = result.hasMore && typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
    } while (cursor);
  }
  return projections;
}

async function allCanvasNodeIds(context: GenerationContext) {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await context.canvas!.call({
      name: "findCanvasNodes",
      args: { limit: 100, ...(cursor ? { cursor } : {}) },
    }, context.signal) as { nodes?: { id?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    for (const node of page.nodes ?? []) if (typeof node.id === "string" && node.id) ids.push(node.id);
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);
  return ids;
}

async function readStoryboardPayloads(context: GenerationContext, ids: string[]) {
  if (!ids.length) return [];
  const projections = await readNodeProjections(context, ids, ["easyvideogenStoryboard", "textSnapshot", "textPath"]);
  const payloads: { nodeId: string; payload: StoryboardPayload }[] = [];
  for (const [nodeId, node] of projections) {
    let payload = storyboardPayloadOf(node.data?.easyvideogenStoryboard);
    // ACT: 旧分镜没有 data.easyvideogenStoryboard 或缺少 shotId 时，先按正文结构化 JSON 恢复；
    // 已有引用只补 shotId，不能用正文反向覆盖已经写入的 data。
    if (!payload || !payload.shotId) {
      const text = await readStoryboardText(context, nodeId, node);
      if (text !== undefined) {
        const recovered = storyboardPayloadFromText(nodeId, text);
        if (recovered) {
          if (payload) {
            if (!payload.shotId && recovered.shotId) payload = { ...payload, shotId: recovered.shotId };
          } else {
            payload = recovered;
          }
        }
      }
    }
    if (payload) payloads.push({ nodeId, payload });
  }
  return payloads;
}

async function incomingNodeIds(context: GenerationContext, nodeIds: string[]) {
  if (!nodeIds.length) return [];
  const page = await context.canvas!.call({
    name: "getCanvasEdges",
    args: { nodeIds, direction: "incoming", limit: 200 },
  }, context.signal) as { edges?: { source?: unknown; kind?: unknown }[] };
  // ACT: derived 只表达血缘，不参与分镜/参考输入收集；缺省 kind 视为 flow。
  return [...new Set((page.edges ?? []).flatMap(edge => edge.kind !== "derived" && typeof edge.source === "string" && edge.source ? [edge.source] : []))];
}

type StoryboardCandidate = { nodeId: string; payload: StoryboardPayload };

function multipleStoryboardError(candidates: StoryboardCandidate[]) {
  return new Error(`当前生成关联了多个分镜节点（${candidates.map(item => item.nodeId).join("、")}），无法确定使用哪一份素材绑定；请只保留一个分镜文本节点或明确 shotId`);
}

function duplicateShotError(shotId: string, candidates: StoryboardCandidate[]) {
  return new Error(`当前生成请求 shotId=${shotId}，但画布上有多个匹配该 shotId 的分镜节点（${candidates.map(item => item.nodeId).join("、")}），无法确定使用哪一份素材绑定；请只保留一个`);
}

function shotMismatchError(shotId: string, nearby: StoryboardCandidate[]) {
  const related = nearby.map(item => `${item.payload.shotId ?? "无法证明 shotId"}（节点 ${item.nodeId}）`).join("、");
  return new Error(related
    ? `当前生成请求 shotId=${shotId}，但目标节点关联的分镜是 ${related}；画布上也没有唯一匹配 shotId=${shotId} 的分镜，不会使用其他镜头的素材。请修正分镜连线或传入正确的 shotId`
    : `当前生成请求 shotId=${shotId}，但画布上未找到唯一匹配该 shotId 的分镜节点；不会使用其他镜头的素材，也不会继续提交生成`);
}

/**
 * 定位当前镜头对应的分镜节点：优先目标节点入边（精确），并向上再看一层（正式提示词节点常夹在中间）；
 * 没有匹配时才按 shotId 扫描画布。request.shotId 明确存在时只允许使用完全相同的 shotId，
 * 绝不会回退到其它镜头；多个同 shotId 候选或找不到唯一匹配都直接报错。
 */
async function readStoryboardPayload(context: GenerationContext, request: PlanRequest) {
  if (!context.canvas) return undefined;
  const nearby: StoryboardCandidate[] = [];
  if (request.targetNodeId) {
    const directIds = await incomingNodeIds(context, [request.targetNodeId]);
    nearby.push(...await readStoryboardPayloads(context, directIds));
    if (!nearby.length) {
      // ACT: 正式提示词节点可能夹在分镜与目标节点之间；只向上多走一层，避免全图递归。
      nearby.push(...await readStoryboardPayloads(context, await incomingNodeIds(context, directIds)));
    }
  }
  const shotId = request.shotId?.trim();
  if (!shotId) {
    if (!nearby.length) return undefined;
    if (nearby.length > 1) throw multipleStoryboardError(nearby);
    return nearby[0];
  }
  const nearbyMatched = nearby.filter(item => item.payload.shotId === shotId);
  if (nearbyMatched.length > 1) throw duplicateShotError(shotId, nearbyMatched);
  if (nearbyMatched.length === 1) return nearbyMatched[0];
  // ACT: 入边与第二层没有匹配时，才按 shotId 扫描画布；绝不把其它 shotId 的 payload 当候选。
  const scanned = await readStoryboardPayloads(context, await allCanvasNodeIds(context));
  const matched = [...new Map([...nearby, ...scanned].map(item => [item.nodeId, item])).values()]
    .filter(item => item.payload.shotId === shotId);
  if (matched.length > 1) throw duplicateShotError(shotId, matched);
  if (matched.length === 1) return matched[0];
  throw shotMismatchError(shotId, nearby);
}

function storyboardNodeImage(node: StoryboardProjection) {
  const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
  const active = versions.find(version => version.state === "active");
  if (typeof active?.media?.url === "string" && active.media.url) {
    return { path: active.media.url, mimeType: typeof active.media.mimeType === "string" && active.media.mimeType ? active.media.mimeType : imageMimeType(active.media.url), version: typeof active.version === "number" ? active.version : undefined };
  }
  // ACT: 有版本台账但没有有效 active 版本时，旧 outputs 只是历史产物，不得当成当前素材。
  if (versions.length) return undefined;
  for (const output of Object.values(node.outputs ?? {})) {
    if (output?.dataType !== "IMAGE" || !output.value || typeof output.value !== "object") continue;
    const value = output.value as { url?: unknown; mimeType?: unknown };
    if (typeof value.url === "string" && value.url) {
      return { path: value.url, mimeType: typeof value.mimeType === "string" && value.mimeType ? value.mimeType : imageMimeType(value.url) };
    }
  }
  return undefined;
}

async function readStoryboardRefNodes(context: GenerationContext, payload: StoryboardPayload) {
  const ids = [...new Set([
    ...(payload.sceneRef ? [payload.sceneRef] : []),
    ...payload.characterRefs,
    ...payload.propRefs,
  ])];
  const projections = await readNodeProjections(context, ids, ["characterId", "versions", "materialCategory", "view"]);
  const missing = ids.filter(id => !projections.has(id));
  if (missing.length) throw new Error(`分镜引用的节点不存在：${missing.join("、")}；请先修复分镜 sceneRef/characterRefs/propRefs`);
  const refs: StoryboardRefNode[] = [];
  const skipped: string[] = [];
  const add = (role: StoryboardRefNode["role"], nodeId: string) => {
    const node = projections.get(nodeId)!;
    const label = typeof node.label === "string" && node.label.trim() ? node.label.trim() : nodeId;
    const existingRef = refs.find(ref => ref.nodeId === nodeId);
    if (existingRef && existingRef.role !== role) {
      throw new Error(`节点「${label}」同时被绑定为${existingRef.role === "character" ? "人物" : existingRef.role === "scene" ? "场景" : "道具"}与${role === "character" ? "人物" : role === "scene" ? "场景" : "道具"}，无法证明它究竟是哪类素材；请修正分镜引用，让同一节点只承担一种素材类别后再提交`);
    }
    if (role === "character" && !(typeof node.type === "string" && node.type.endsWith("characterAnchorNode"))) {
      throw new Error(`分镜人物节点「${label}」不是角色锚点（characterAnchorNode）；人物身份只认角色锚点 + 稳定 characterId，请改用角色锚点后重试`);
    }
    if (role !== "character" && typeof node.type === "string" && node.type.endsWith("characterAnchorNode")) {
      throw new Error(`分镜${role === "scene" ? "场景" : "道具"}引用「${label}」指向角色锚点，不能把人物身份母版当作${role === "scene" ? "场景" : "道具"}素材；请改用已确认类别的素材节点`);
    }
    const image = storyboardNodeImage(node);
    if (!image) {
      if (role === "character") {
        throw new Error(`分镜人物节点「${label}」没有当前 active 图片，无法证明人物身份；请先在角色锚点采用图片，或让分镜 characterRefs 指向已有当前 active 图片的角色锚点`);
      }
      skipped.push(`「${label}」`);
      return;
    }
    if (role === "character" && !isFrontCharacterView(node.data?.view)) {
      throw new Error(`分镜人物节点「${label}」当前是侧面或背面视图；同一个角色只传一张已采用的正面图，不要给同一个人传多角度图。请改用正面图后再生成；本次没有提交付费任务`);
    }
    if (role === "character" && Array.isArray(node.data?.versions) && node.data.versions.length > 0 && !numericAnchorVersion(image.version)) {
      throw new Error(`分镜人物节点「${label}」的当前 active 版本缺少数值版本号；无法证明当前人物版本，请在角色锚点重新采用/保存 active 版本后再生成；本次没有提交视频任务`);
    }
    const characterId = role === "character" && typeof node.data?.characterId === "string" && node.data.characterId.trim()
      ? node.data.characterId.trim() : undefined;
    const materialCategory = role !== "character" && (node.data?.materialCategory === "scene" || node.data?.materialCategory === "prop")
      ? node.data.materialCategory : undefined;
    const versioned = Array.isArray(node.data?.versions) && node.data.versions.length > 0;
    if (characterId && refs.some(ref => ref.role === "character" && ref.characterId === characterId && !sameWorkspacePath(ref.path, image.path))) {
      throw new Error(`分镜人物「${label}」同时引用了同一角色的多张图；同一个角色只传一张已采用的正面图，不要给同一个人传多角度图。本次没有提交付费任务`);
    }
    refs.push({ nodeId, role, label, path: image.path, mimeType: image.mimeType, ...(image.version !== undefined ? { version: image.version } : {}), ...(versioned ? { versioned: true } : {}), ...(characterId ? { characterId } : {}), ...(materialCategory ? { materialCategory } : {}) });
  };
  if (payload.sceneRef) add("scene", payload.sceneRef);
  for (const nodeId of payload.characterRefs) add("character", nodeId);
  for (const nodeId of payload.propRefs) add("prop", nodeId);
  return { refs, skipped };
}

type StoryboardBindingContract = {
  subjects: StoryboardSubject[];
  props?: { name: string }[];
  environment?: { place: string };
};

/**
 * ACT: 场景/道具身份只认持久化字段 data.materialCategory，不由显示名承担语义；
 * 旧节点没有该字段时不猜类别，由用户在素材对应面板重新确认或通过真实分镜引用恢复。
 */
function elementCategoryOf(node: { type?: unknown; data?: { materialCategory?: unknown } }): "character" | "scene" | "prop" | undefined {
  if (typeof node.type === "string" && node.type.endsWith("characterAnchorNode")) return "character";
  if (typeof node.type !== "string" || (!node.type.endsWith("imageNode") && !node.type.endsWith("imageGenerationNode"))) return undefined;
  const category = node.data?.materialCategory;
  return category === "scene" || category === "prop" ? category : undefined;
}

async function scanElementCategories(context: GenerationContext) {
  const categories = new Set<"character" | "scene" | "prop">();
  const unknownImages: { nodeId: string; label: string }[] = [];
  const projections = await readNodeProjections(context, await allCanvasNodeIds(context), ["materialCategory"]);
  for (const [nodeId, node] of projections) {
    const category = elementCategoryOf(node);
    if (category) {
      categories.add(category);
      continue;
    }
    // ACT: 旧节点/Agent 新建节点可能没有 materialCategory；“未知”既不能当场景/道具，也不能当成“不存在”。
    if (typeof node.type === "string" && (node.type.endsWith("imageNode") || node.type.endsWith("imageGenerationNode"))) {
      unknownImages.push({ nodeId, label: typeof node.label === "string" && node.label.trim() ? node.label.trim() : nodeId });
    }
  }
  return { categories, unknownImages };
}

/**
 * ACT: 付费提交前的确定性素材门禁。
 * 人物只认 ShotIR/ImagePlan 的稳定 subject/characterId，必须出现在 characterRefs 且节点带同一 characterId；
 * 场景/道具只在画布确实已有对应元素节点、且本次合同需要该类别时要求至少一条真实引用。
 * 纯文本/空场景镜头没有元素节点时不强制图片引用，避免误伤 asset 与合法空镜。
 */
async function assertStoryboardReferenceBindings(
  context: GenerationContext,
  payload: StoryboardPayload,
  refs: StoryboardRefNode[],
  contract: StoryboardBindingContract,
  notices: string[],
) {
  const shotId = payload.shotId ?? "未命名镜头";
  const problems: string[] = [];
  const warnings: string[] = [];
  if (contract.subjects.length) {
    const characters = refs.filter(ref => ref.role === "character");
    if (!characters.length) {
      problems.push(`人物（镜头主体：${contract.subjects.map(subject => subject.name).join("、")}）缺少 characterRefs`);
    } else {
      const byCharacterId = new Map<string, Set<string>>();
      for (const ref of characters) {
        if (!ref.characterId) continue;
        const nodes = byCharacterId.get(ref.characterId) ?? new Set<string>();
        nodes.add(`${ref.nodeId}\u0000${ref.path}`);
        byCharacterId.set(ref.characterId, nodes);
      }
      for (const [characterId, nodes] of byCharacterId) {
        if (nodes.size > 1) {
          throw new Error(`镜头 ${shotId} 的人物引用冲突：characterId=${characterId} 同时对应多个不同主体/图片（${[...nodes].map(item => item.split("\u0000")[0]).join("、")}）；不会按名称或数组下标猜，请先修正分镜 characterRefs`);
        }
      }
      const requiredIds = contract.subjects.flatMap(subject => {
        const value = subject.attributes.find(attribute => attribute.key === "characterId")?.value?.trim();
        return value ? [value] : [];
      });
      for (const characterId of [...new Set(requiredIds)]) {
        if (characters.some(ref => ref.characterId === characterId)) continue;
        const missingIdentity = characters.filter(ref => !ref.characterId).map(ref => `「${ref.label}」（${ref.nodeId}）`);
        problems.push(missingIdentity.length
          ? `人物 characterId=${characterId} 缺少带同一 characterId 的 characterRefs（现有角色引用 ${missingIdentity.join("、")} 没有 characterId，无法证明身份）`
          : `人物 characterId=${characterId} 缺少对应的 characterRefs`);
      }
    }
  }
  // ACT: 场景/道具引用必须由节点自身 stabil 字段证明类别；旧节点缺字段时在所有模式都阻断，
  // 不能以“警告后继续”把未知类别素材交给模型，也不能按显示名猜类别。
  for (const ref of refs) {
    if (ref.role === "character") continue;
    const expected = ref.role === "scene" ? "scene" : "prop";
    if (ref.materialCategory && ref.materialCategory !== expected) {
      problems.push(`${ref.role === "scene" ? "场景" : "道具"}「${ref.label}」节点的 materialCategory=${ref.materialCategory} 与分镜 ${ref.role} 引用不一致`);
    } else if (!ref.materialCategory) {
      warnings.push(`${ref.role === "scene" ? "场景" : "道具"}引用「${ref.label}」（${ref.nodeId}）没有 materialCategory，无法证明类别；请先在素材对应面板重新确认`);
    }
  }
  const needsScene = !!contract.environment && !payload.sceneRef;
  const needsProp = !!contract.props?.length && !payload.propRefs.length;
  const unknownRefs = refs.filter(ref => ref.role !== "character" && !ref.materialCategory);
  if (unknownRefs.length) {
    throw new Error(`分镜引用的${unknownRefs.map(ref => `「${ref.label}」（${ref.role === "scene" ? "场景" : "道具"}）`).join("、")}没有 materialCategory，无法证明素材类别；请先在素材对应面板重新确认，本次没有创建任何付费媒体任务`);
  }
  if ((needsScene || needsProp) && context.canvas) {
    const established = await scanElementCategories(context);
    if (needsScene && established.categories.has("scene")) problems.push(`场景（${contract.environment!.place}）缺少 sceneRef（画布已有场景元素节点）`);
    if (needsProp && established.categories.has("prop")) problems.push(`道具（${contract.props!.map(prop => prop.name).join("、")}）缺少 propRefs（画布已有道具元素节点）`);
    // ACT: 不能把“类别未知”当成“不存在”；合同需要场景/道具而画布还有旧图片节点时，必须让用户重新确认。
    if ((needsScene || needsProp) && established.unknownImages.length) {
      const missingKinds = [needsScene ? "场景" : "", needsProp ? "道具" : ""].filter(Boolean).join("、");
      const detail = `镜头 ${shotId} 缺少${missingKinds}引用，同时画布存在 ${established.unknownImages.length} 个无法确认类别的图片节点（${established.unknownImages.map(item => `「${item.label}」/${item.nodeId}`).join("、")}），不能证明其中没有${missingKinds}节点，也不能把“未知”当作“不存在”`;
      if (context.question?.unattended) {
        throw new Error(`无人值守未完成：${detail}；请先在素材对应面板重新确认这些节点的类别（scene/prop），本次没有创建任何付费媒体任务`);
      }
      warnings.push(`${detail}；请在素材对应面板重新确认类别后再提交`);
    } else if (established.unknownImages.length && (established.categories.has("scene") || established.categories.has("prop"))) {
      warnings.push(`画布存在 ${established.unknownImages.length} 个无法确认类别的旧图片节点（${established.unknownImages.map(item => item.nodeId).join("、")}）；已按已知类别节点检查，未知类别不会被当作已绑定`);
    }
  }
  if (problems.length) {
    throw new Error(`镜头 ${shotId} 的素材引用不完整：${problems.join("；")}。请先用 storyboardUpsert 写入对应引用（人物必须使用稳定 characterId），再提交；本次没有创建任何付费媒体任务。`);
  }
  for (const warning of warnings) notices.push(`警告：${warning}`);
}

/** 首尾帧模式只接受帧字段，分镜引用必须由帧本身继承，不能再作为普通参考图追加。 */
function frameConstrainedVideoMode(mode: unknown) {
  return typeof mode === "string" && (mode === "singleImage" || mode === "startEndRequired" || mode === "endFrameOptional" || mode === "startFrameOptional");
}

/**
 * ACT: mode 省略时，只有“本次只有首帧/尾帧、没有其它普通素材”才按首尾帧语义绑定；
 * 显式数组参考模式或同时带普通图片/视频/音频的任务仍由完整素材推导模式，不能提前当成单图模式。
 */
function frameBindingMode(request: MediaGenerationRequest) {
  if (frameConstrainedVideoMode(request.mode)) return true;
  return request.mode === undefined
    && !!(request.firstFrame || request.lastFrame)
    && !(request.images?.length || request.videos?.length || request.audios?.length);
}

/**
 * 把分镜里已确认的人物/场景/道具节点当前 active 图片转成真实提交素材。
 * 人物身份只认 characterId 与 ShotIR/ImagePlan subject 的稳定映射；无法证明时直接报错，不按名称或下标猜。
 */
async function applyStoryboardReferences(context: GenerationContext, request: PlanRequest, subjects: StoryboardSubject[], notices: string[], contract?: Omit<StoryboardBindingContract, "subjects">) {
  if (!context.canvas) return undefined;
  const found = await readStoryboardPayload(context, request);
  if (!found) return undefined;
  const { refs, skipped } = await readStoryboardRefNodes(context, found.payload);
  await assertStoryboardReferenceBindings(context, found.payload, refs, { subjects, ...contract }, notices);
  if (skipped.length) {
    // ACT: 分镜已经写了引用但节点没有 active 图片，属于必需素材缺失；无论是否无人值守都不能带着未绑定素材付费提交。
    throw new Error(`${context.question?.unattended ? "无人值守未完成：" : ""}分镜引用的${skipped.join("、")}尚未绑定图片，不能提交受影响镜头的付费生成；请先完成素材对应或从分镜中移除引用`);
  }
  if (!refs.length) return { references: [], referenceNodeIds: [], storyboardNodeId: found.nodeId, validationOnly: false, shotId: found.payload.shotId };
  if (frameBindingMode(request)) {
    // ACT: 首尾帧模式只接受 firstFrame/lastFrame，分镜引用仅用于校验帧来源，不能再追加为普通参考图。
    // 多参考必须改用支持 reference 的模式；帧本身没有继承的必要素材时由后续来源校验阻断。
    for (const ref of refs) {
      if (ref.role !== "character") continue;
      if (!ref.characterId) {
        throw new Error(`分镜人物节点「${ref.label}」没有 characterId，无法证明人物身份；请使用角色锚点重新绑定，不得按名称或数组下标猜 Subject`);
      }
      storyboardCharacterSubject(subjects, ref.label, ref.characterId);
    }
    notices.push(`首尾帧模式下分镜引用仅用于校验帧来源，未追加为供应商参考图（${refs.map(ref => ref.label).join("、")}）；需要多参考请改用模型支持的 reference 模式`);
    return {
      images: request.images ?? [], referenceOrder: request.referenceOrder ?? [],
      references: refs, referenceNodeIds: refs.map(ref => ref.nodeId), storyboardNodeId: found.nodeId,
      validationOnly: true, shotId: found.payload.shotId,
    };
  }
  const images = [...(request.images ?? [])];
  const explicitSubjects = new Map<string, string>();
  const subjectByIndex = new Map<number, string>();
  for (const reference of request.referenceOrder ?? []) {
    if (reference.type !== "image" || !reference.subjectId) continue;
    const image = images[reference.index];
    if (!image) throw new Error(`referenceOrder 的 subjectId ${reference.subjectId} 指向的图片不存在；不能把角色身份绑到空槽位`);
    explicitSubjects.set(reference.subjectId, image.path);
    subjectByIndex.set(reference.index, reference.subjectId);
  }
  const descriptions: string[] = [];
  for (const ref of refs) {
    let subjectId: string | undefined;
    if (ref.role === "character") {
      if (!ref.characterId) {
        throw new Error(`分镜人物节点「${ref.label}」没有 characterId，无法证明人物身份；请使用角色锚点重新绑定，不得按名称或数组下标猜 Subject`);
      }
      subjectId = storyboardCharacterSubject(subjects, ref.label, ref.characterId).id;
      const explicitPath = explicitSubjects.get(subjectId);
      if (explicitPath && !sameWorkspacePath(explicitPath, ref.path)) {
        throw new Error(`素材绑定冲突：镜头主体 ${subjectId} 的显式 referenceOrder 指向 ${explicitPath}，分镜人物节点「${ref.label}」绑定的是 ${ref.path}；不会静默采用其中一份`);
      }
    }
    let index = images.findIndex(image => sameWorkspacePath(image.path, ref.path));
    if (index < 0) {
      index = images.length;
      images.push({ path: ref.path, mimeType: ref.mimeType });
    }
    if (subjectId) {
      const existing = subjectByIndex.get(index);
      if (existing && existing !== subjectId) {
        throw new Error(`参考图槽位 ${index + 1} 同时绑定主体 ${existing} 与 ${subjectId}；同一张图片不能冒充两个人物身份`);
      }
      subjectByIndex.set(index, subjectId);
    }
    descriptions.push(`${ref.role === "character" ? "人物" : ref.role === "scene" ? "场景" : "道具"}「${ref.label}」→参考图${index + 1}（${ref.path}）`);
  }
  // ACT: 已有 referenceOrder 时保持它的图片/文本/首尾帧顺序，只补 subjectId 与新增图片；
  // 不重排调用方显式顺序，避免 {{ref N}} 语义漂移。
  let referenceOrder: VideoReference[];
  if (request.referenceOrder?.length) {
    referenceOrder = request.referenceOrder.map((reference, position) => {
      if (reference.type !== "image") return reference;
      if (!images[reference.index]) throw new Error(`referenceOrder[${position}].index 指向不存在的图片槽位 ${reference.index + 1}；不能继续提交`);
      const subjectId = subjectByIndex.get(reference.index);
      if (reference.subjectId && subjectId && reference.subjectId !== subjectId) {
        throw new Error(`referenceOrder 槽位 ${reference.index + 1} 已绑定主体 ${reference.subjectId}，与分镜确认的 ${subjectId} 冲突；不会静默采用其中一份`);
      }
      return subjectId && reference.subjectId !== subjectId ? { ...reference, subjectId } : reference;
    });
    for (const [index] of images.entries()) {
      if (referenceOrder.some(reference => reference.type === "image" && reference.index === index)) continue;
      const subjectId = subjectByIndex.get(index);
      referenceOrder.push({ type: "image", index, ...(subjectId ? { subjectId } : {}) });
    }
  } else {
    referenceOrder = automaticReferenceOrder({ images, videos: request.videos, audios: request.audios, firstFrame: request.firstFrame, lastFrame: request.lastFrame }, subjectByIndex);
  }
  notices.push(`已按分镜确认绑定使用素材：${descriptions.join("；")}`);
  return { images, referenceOrder, references: refs, referenceNodeIds: refs.map(ref => ref.nodeId), storyboardNodeId: found.nodeId, validationOnly: false, shotId: found.payload.shotId };
}

/**
 * 目标生成节点可能是先创建的空节点。分镜绑定已经证明了唯一的文本来源后，
 * 在最终授权通过并成功生成后补齐 flow 入边；准备期间或确认前不得修改画布。
 */
async function ensureStoryboardTextConnection(context: GenerationContext, targetNodeId: string | undefined, storyboardNodeId: string | undefined) {
  if (!context.canvas || !targetNodeId || !storyboardNodeId || targetNodeId === storyboardNodeId) return;
  const result = await context.canvas.call({
    name: "getCanvasEdges",
    args: { nodeIds: [targetNodeId], direction: "incoming", limit: 200 },
  }, context.signal) as { edges?: { source?: unknown; targetHandle?: unknown; kind?: unknown }[] };
  const alreadyConnected = (result.edges ?? []).some(edge => edge.kind !== "derived"
    && edge.targetHandle === "in" && edge.source === storyboardNodeId);
  if (alreadyConnected) return;
  await context.canvas.call({
    name: "connectNodes",
    args: { connections: [{ source: storyboardNodeId, sourceHandle: "text", target: targetNodeId, targetHandle: "in" }] },
  }, context.signal);
}

async function applyStoryboardTextConnections(context: GenerationContext, prepared: readonly PreparedGeneration[], notices: string[]) {
  const seen = new Set<string>();
  for (const item of prepared) {
    const connection = item.storyboardConnection;
    if (!connection) continue;
    const key = `${connection.storyboardNodeId}\u0000${connection.targetNodeId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await ensureStoryboardTextConnection(context, connection.targetNodeId, connection.storyboardNodeId);
    } catch (error) {
      // ACT: 媒体已经生成，连线补齐失败只提示，不能把已付费结果当成失败或触发重复提交。
      notices.push(`分镜正文连线补齐失败：${errorMessage(error)}；媒体已生成，画布连线未写入，请核对目标节点上游文本后重新连接`);
    }
  }
}

type FrameCheckOptions = {
  shotId?: string;
  references?: readonly StoryboardRefNode[];
  expectedFrameImagePlan?: ImagePlan;
  allowContinuation?: boolean;
  continuationFromShotId?: string;
};

type FrameInheritedSource = { nodeId: string; version?: number };

function frameVersionInheritedSources(version: StoryboardVersion): FrameInheritedSource[] {
  const sources: FrameInheritedSource[] = [];
  const collect = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const source = item as { nodeId?: unknown; version?: unknown };
      if (typeof source.nodeId !== "string" || !source.nodeId) continue;
      sources.push({ nodeId: source.nodeId, ...(typeof source.version === "number" ? { version: source.version } : {}) });
    }
  };
  collect(version.provenance?.inputs);
  collect(version.lineage?.derivedFrom);
  return sources;
}

/** 生成时保存的 referenceSources 同样是来源证据：provenance 缺失或被裁剪时仍可据此核对分镜素材节点与版本。 */
function frameVersionReferenceSources(version: StoryboardVersion): FrameInheritedSource[] {
  const raw = (version.params as { referenceSources?: unknown } | undefined)?.referenceSources;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const source = item as { nodeId?: unknown; version?: unknown };
    if (typeof source.nodeId !== "string" || !source.nodeId) return [];
    return [{ nodeId: source.nodeId, ...(typeof source.version === "number" ? { version: source.version } : {}) }];
  });
}

function frameVersionShotIds(version: StoryboardVersion) {
  return [...new Set([version.provenance?.shotId, version.params?.shotId, version.lineage?.shotId]
    .flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []))];
}

function frameVersionDuration(version: StoryboardVersion) {
  const params = version.params as Record<string, unknown> | undefined;
  const value = typeof params?.durationSeconds === "number" ? params.durationSeconds : params?.sourceDurationSeconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

async function frameFileHash(context: GenerationContext, path: string) {
  if (!context.files) return undefined;
  try {
    return createHash("sha256").update(await context.files.readFile(path, true)).digest("hex");
  } catch {
    return undefined;
  }
}

/** 来源视频版本缺镜头记录时，按共用规则从节点记录、消费来源与入边分镜推断；读不到就不推断。 */
async function inferVideoVersionShotId(context: GenerationContext, nodeId: string, versions: StoryboardVersion[], version: StoryboardVersion) {
  const readNode = async (id: string, knownVersions?: StoryboardVersion[]) => {
    const result = await context.canvas!.call({
      name: "getCanvasNodes",
      args: { nodeIds: [id], fields: ["type", "data"], dataKeys: ["lineage", "provenance", "easyvideogenStoryboard", "mode", "referenceOrder"] },
    }, context.signal) as { nodes?: { type?: unknown; data?: Record<string, unknown> }[] };
    const node = result.nodes?.[0];
    if (!node) return undefined;
    return { id, type: node.type, data: { ...node.data, versions: knownVersions ?? (await readCanvasVersions(context, id)).versions } };
  };
  try {
    const videoNode = await readNode(nodeId, versions);
    if (!videoNode) return undefined;
    const nodes = new Map<string, NonNullable<typeof videoNode>>([[nodeId, videoNode]]);
    for (const source of videoConsumedSources(videoNode, version)) {
      if (nodes.has(source.nodeId)) continue;
      const sourceNode = await readNode(source.nodeId);
      if (sourceNode) nodes.set(source.nodeId, sourceNode);
    }
    const edges: { source?: unknown; target?: unknown }[] = [];
    const pending = [nodeId];
    const visited = new Set<string>();
    for (let depth = 0; depth < 3 && pending.length; depth++) {
      const current = pending.splice(0, pending.length);
      for (const id of current) {
        if (visited.has(id)) continue;
        visited.add(id);
        let cursor: string | undefined;
        do {
          const page = await context.canvas!.call({
            name: "getCanvasEdges",
            args: { nodeIds: [id], direction: "incoming", limit: 200, ...(cursor ? { cursor } : {}) },
          }, context.signal) as { edges?: { source?: unknown; target?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
          for (const edge of page.edges ?? []) {
            edges.push({ source: edge.source, target: typeof edge.target === "string" ? edge.target : id });
            if (typeof edge.source !== "string") continue;
            if (!nodes.has(edge.source)) {
              const sourceNode = await readNode(edge.source);
              if (sourceNode) nodes.set(edge.source, sourceNode);
            }
            const sourceNode = nodes.get(edge.source);
            if (typeof sourceNode?.type === "string" && sourceNode.type.endsWith("textNode")) pending.push(edge.source);
          }
          cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
        } while (cursor);
      }
    }
    return videoVersionShotId(videoNode, version, id => nodes.get(id), storyboardShotIdFromIncomingEdges(nodeId, edges, id => nodes.get(id)));
  } catch (error) {
    if (context.signal?.aborted) throw error;
    return undefined;
  }
}

async function continuationFrameProblems(
  context: GenerationContext,
  continuation: VideoContinuation,
  path: string,
  shotId: string | undefined,
  declaredFromShotId: string | undefined,
  inheritedSources: readonly FrameInheritedSource[],
  projections: Map<string, StoryboardProjection>,
) {
  const sourceNode = projections.get(continuation.fromVideoNodeId);
  const sourceVersions = (await readCanvasVersions(context, continuation.fromVideoNodeId)).versions;
  const sourceVersion = sourceVersions.find(version => typeof version.version === "number" && version.version === continuation.fromVideoVersion);
  const sourceShotIds = sourceVersion ? frameVersionShotIds(sourceVersion) : [];
  if (sourceVersion && !sourceShotIds.length) {
    const inferred = await inferVideoVersionShotId(context, continuation.fromVideoNodeId, sourceVersions, sourceVersion);
    if (inferred) sourceShotIds.push(inferred);
  }
  const duration = sourceVersion ? frameVersionDuration(sourceVersion) : undefined;
  const shotNumbers = (shot: string) => [...new Set([...projections.values()].flatMap(node => {
    const payload = node.data?.easyvideogenStoryboard as { shotId?: unknown; shotNumber?: unknown } | undefined;
    return payload && payload.shotId === shot && typeof payload.shotNumber === "number" ? [payload.shotNumber] : [];
  }))];
  const currentNumbers = shotId ? shotNumbers(shotId) : [];
  const previousNumbers = shotNumbers(continuation.fromShotId);
  const actualHash = await frameFileHash(context, path);
  return videoContinuationFrameProblems({
    continuation,
    ...(declaredFromShotId !== undefined ? { declaredFromShotId } : {}),
    ...(shotId !== undefined ? { currentShotId: shotId } : {}),
    inheritedSources: inheritedSources.flatMap(source => source.version === undefined ? [] : [{ nodeId: source.nodeId, version: source.version }]),
    ...(typeof sourceNode?.type === "string" ? { sourceNodeType: sourceNode.type } : {}),
    ...(sourceVersion ? {
      sourceVersion: {
        ...(typeof sourceVersion.state === "string" ? { state: sourceVersion.state } : {}),
        shotIds: sourceShotIds,
        ...(typeof sourceVersion.media?.mimeType === "string" ? { mimeType: sourceVersion.media.mimeType } : {}),
        ...(typeof sourceVersion.media?.url === "string" ? { mediaUrl: sourceVersion.media.url } : {}),
        ...(duration !== undefined ? { durationSeconds: duration } : {}),
      },
    } : {}),
    currentShotNumbers: currentNumbers,
    previousShotNumbers: previousNumbers,
    ...(actualHash ? { actualSha256: actualHash } : {}),
  });
}

/**
 * ACT: 首帧/尾帧先确认来自当前画布的当前输出，再轻量核对是否过期（素材版本、镜头、内容合同）。
 * 续接首帧仍须证明取自上一镜已采用视频的最后一帧。
 */
type CanvasVersionsRead = {
  versions: StoryboardVersion[];
  incomplete: boolean;
  promptTruncated: boolean;
  truncated: { path?: unknown; reason?: string }[];
};

/**
 * ACT: versions 的 provenance.inputs 嵌套超过了通用投影的深度上限，必须从 data.versions 路径读取重置深度；
 * 读取被截断时按不完整处理，由调用方跳过过期核对，不能把读不到当成过期。
 */
async function readCanvasVersions(context: GenerationContext, nodeId: string): Promise<CanvasVersionsRead> {
  const result = await context.canvas!.call({
    name: "getCanvasNodes",
    args: { nodeIds: [nodeId], path: ["data", "versions"], textLimit: 4000, valueLimit: 30 },
  }, context.signal) as { nodes?: { value?: unknown; truncated?: { path?: unknown }[] }[] };
  const node = result.nodes?.[0];
  const truncated = Array.isArray(node?.truncated) ? node.truncated : [];
  let incomplete = false;
  let promptTruncated = false;
  for (const item of truncated) {
    const path = Array.isArray(item?.path) ? item.path.map(String).join(".") : "";
    const suffix = path.replace(/^data\.versions\.?/, "");
    if (!suffix) { incomplete = true; continue; }
    if (/(?:^|\.)prompt(?:\.|$)/.test(suffix)) { promptTruncated = true; continue; }
    // ACT: imagePlan 被投影截断时不能当作“合同损坏”；标记不完整，交给调用方按证据不完整处理。
    if (/(?:^|\.)(?:provenance|inputs|lineage|derivedFrom|shotId|frameContentContractHash|durationSeconds|sourceDurationSeconds|imagePlan)(?:\.|$)/.test(suffix)) incomplete = true;
  }
  return { versions: Array.isArray(node?.value) ? node.value as StoryboardVersion[] : [], incomplete, promptTruncated, truncated };
}

/** 版本 params 或其中的 shotPlan 被投影截断时，排在后面的合同字段可能根本没读到。 */
function versionContractFieldsCutOff(truncated: readonly { path?: unknown }[], versionIndex: number) {
  const prefix = `${versionIndex}.params`;
  return truncated.some(item => {
    const path = Array.isArray(item?.path) ? item.path.map(String).join(".") : "";
    const suffix = path.replace(/^data\.versions\.?/, "");
    return suffix === prefix || suffix.startsWith(`${prefix}.shotPlan`);
  });
}

function canvasPathMissing(error: unknown) {
  return error instanceof Error && error.message.includes("不存在路径");
}

async function readCanvasPath(context: GenerationContext, nodeId: string, path: string[]) {
  try {
    const result = await context.canvas!.call({
      name: "getCanvasNodes",
      args: { nodeIds: [nodeId], path, textLimit: 4000, valueLimit: 100 },
    }, context.signal) as { nodes?: { value?: unknown; truncated?: { reason?: string }[] }[] };
    const node = result.nodes?.[0];
    return { value: node?.value, truncated: Array.isArray(node?.truncated) ? node.truncated : [] };
  } catch (error) {
    if (canvasPathMissing(error)) return { value: undefined, truncated: [] };
    throw error;
  }
}

async function readCanvasText(context: GenerationContext, nodeId: string, path: string[]) {
  let text = "";
  let offset = 0;
  for (;;) {
    const result = await context.canvas!.call({
      name: "getCanvasNodes",
      args: { nodeIds: [nodeId], path, textOffset: offset, textLimit: 4000 },
    }, context.signal) as { nodes?: { value?: unknown; truncated?: { reason?: string; nextOffset?: number }[] }[] };
    const node = result.nodes?.[0];
    if (typeof node?.value !== "string") return undefined;
    text += node.value;
    const next = node.truncated?.find(item => item.reason === "text")?.nextOffset;
    if (typeof next !== "number" || next <= offset) return text;
    offset = next;
  }
}

/**
 * ACT: 首帧/尾帧先确认来自当前画布的当前输出，再轻量核对是否过期（素材版本、镜头、内容合同）。
 * 续接首帧仍须证明取自上一镜已采用视频的最后一帧。
 */
async function assertFrameFromCanvas(
  context: GenerationContext,
  frame: { path: string; label: string },
  notices: string[],
  options: FrameCheckOptions = {},
) {
  if (!frame.path) return;
  if (!context.canvas) throw new Error(`${frame.label}来源无法确认：当前对话没有连接画布；请打开画布后重试，本次没有提交视频任务`);
  const projections = await readNodeProjections(context, await allCanvasNodeIds(context), ["label", "easyvideogenStoryboard"]);
  const matches = [...projections].filter(([, node]) => Object.values(node.outputs ?? {}).some(output => {
    const url = (output?.value as { url?: unknown } | undefined)?.url;
    return typeof url === "string" && sameWorkspacePath(url, frame.path);
  }));
  if (!matches.length) {
    throw new Error(`${frame.label} ${frame.path} 不是当前画布上任何节点的图片输出；请从画布选择一个图片节点作为${frame.label}后重试，本次没有提交视频任务`);
  }
  // ACT: 同一图片可能被多个节点持有。不能取第一个匹配节点就报过期；逐个核对候选节点的真实版本，
  // 有任一节点仍保有与当前镜头一致的有效版本即可使用，全部不通过才报告第一份失败原因。
  let firstFailure: unknown;
  let firstUnverified: string[] | undefined;
  for (const [nodeId, node] of matches) {
    const candidateNotices: string[] = [];
    try {
      const outcome = await verifyFrameNode(nodeId, node, candidateNotices);
      if (outcome === "verified") {
        notices.push(...candidateNotices);
        return;
      }
      firstUnverified ??= candidateNotices;
    } catch (error) {
      firstFailure ??= error;
    }
  }
  if (firstFailure) throw firstFailure;
  if (firstUnverified) {
    notices.push(...firstUnverified);
    return;
  }
  throw new Error(`${frame.label} ${frame.path} 无法确认来自当前画布的有效版本；请重新选择${frame.label}，本次没有提交视频任务`);

  async function verifyFrameNode(nodeId: string, node: StoryboardProjection, candidateNotices: string[]): Promise<"verified" | "unverified"> {
    const nodeLabel = typeof node.label === "string" && node.label.trim() ? node.label.trim() : nodeId;
    candidateNotices.push(`${frame.label} ${frame.path} 来自当前画布节点「${nodeLabel}」`);

    const versionsRead = await readCanvasVersions(context, nodeId);
    if (versionsRead.incomplete) {
      candidateNotices.push(`${frame.label} ${frame.path} 的版本记录读取不完整，跳过过期核对；以当前画布输出为准`);
      return "unverified";
    }
    const active = versionsRead.versions.find(version => version.state === "active");
    if (!active) return "unverified";
    // ACT: 节点输出路径可能还停在旧图；当前 active 版本指向别的文件时，不能用旧路径继续核验成当前首帧。
    const activeMediaUrl = typeof active.media?.url === "string" && active.media.url ? active.media.url : undefined;
    if (activeMediaUrl && !sameWorkspacePath(activeMediaUrl, frame.path)) {
      throw new Error(`${frame.label} ${frame.path} 不是节点「${nodeLabel}」当前 active 版本的图片输出（当前 active 为 ${activeMediaUrl}）；请改用与该节点当前输出一致的${frame.label}，本次没有提交视频任务`);
    }

    const storedContentHash = typeof active.params?.contentHash === "string" ? active.params.contentHash.trim() : undefined;
    if (storedContentHash) {
      const actualHash = await frameFileHash(context, frame.path);
      if (!actualHash) {
        throw new Error(`${frame.label} ${frame.path} 的文件无法读取，无法确认仍是生成时的内容；请改用画布上可读取的当前有效${frame.label}，本次没有提交视频任务`);
      }
      if (actualHash !== storedContentHash) {
        throw new Error(`${frame.label} ${frame.path} 的文件内容与生成时记录不一致（可能被同路径替换）；请改用未被替换的当前有效${frame.label}，本次没有提交视频任务`);
      }
    }

    const shotIds = frameVersionShotIds(active);
    if (shotIds.length > 1) {
      throw new Error(`${frame.label} ${frame.path} 自带的镜头记录互相矛盾，无法确认是否属于当前镜头；请改用镜头记录一致的当前有效${frame.label}，本次没有提交视频任务`);
    }
    const candidateShotId = shotIds[0];
    const shotId = options.shotId;
    if (shotId && candidateShotId && candidateShotId !== shotId) {
      throw new Error(`${frame.label} ${frame.path} 属于镜头 ${candidateShotId}，不是本次镜头 ${shotId}；请改用属于本次镜头的当前有效${frame.label}，本次没有提交视频任务`);
    }

    const inherited = frameVersionInheritedSources(active);
    const continuation = readVideoContinuation(active.provenance?.continuation);
    if (continuation) {
      if (options.allowContinuation !== true) {
        throw new Error(`${frame.label} ${frame.path} 声明了续接来源，但只有首帧可以使用续接来源；本次没有提交视频任务`);
      }
      const problems = await continuationFrameProblems(
        context, continuation, frame.path, shotId, options.continuationFromShotId, inherited, projections,
      );
      if (problems.length) {
        throw new Error(`${frame.label} ${frame.path} 的续接来源无法核验：${problems.join("；")}；请改用同一分镜上一段已采用视频的当前 active 尾帧作为续接首帧，本次没有提交视频任务`);
      }
      candidateNotices.push(`${frame.label} ${frame.path} 已确认取自镜头 ${continuation.fromShotId} 的已采用视频 v${continuation.fromVideoVersion} 最后一帧`);
      return "verified";
    }
    if (options.allowContinuation === true && options.continuationFromShotId) {
      throw new Error(`${frame.label} ${frame.path} 的 framePlan 声明从镜头 ${options.continuationFromShotId} 的尾帧续接，但该首帧没有续接来源记录；本次没有提交视频任务`);
    }

    const referenceEvidence = [...inherited, ...frameVersionReferenceSources(active)];
    const missingRefs = (options.references ?? []).filter(ref =>
      !referenceEvidence.some(source => source.nodeId === ref.nodeId
        && (ref.version === undefined || source.version === ref.version)));
    if (missingRefs.length) {
      const describe = (ref: StoryboardRefNode) => ref.role === "character" ? `人物「${ref.label}」` : ref.role === "scene" ? `场景「${ref.label}」` : `道具「${ref.label}」`;
      throw new Error(`${frame.label} ${frame.path} 已过期：生成记录没有使用本次分镜确认的当前素材版本（${missingRefs.map(describe).join("、")}）；请改用按当前分镜素材版本生成的当前 active ${frame.label}，或让分镜重新指向生成该帧时的素材版本，本次没有提交视频任务`);
    }

    if (options.expectedFrameImagePlan) {
      const activeIndex = versionsRead.versions.indexOf(active);
      const contractCutOff = versionContractFieldsCutOff(versionsRead.truncated, activeIndex);
      let prompt = typeof active.params?.prompt === "string" ? active.params.prompt : undefined;
      if (prompt && versionsRead.promptTruncated) {
        prompt = await readCanvasText(context, nodeId, ["data", "versions", String(activeIndex), "params", "prompt"]) ?? prompt;
      } else if (!prompt && contractCutOff) {
        // ACT: 投影在 shotPlan 处用尽访问额度时，params.prompt 可能没进入结果；按路径补读，不能把没读到当成没保存。
        try {
          prompt = await readCanvasText(context, nodeId, ["data", "versions", String(activeIndex), "params", "prompt"]);
        } catch (error) {
          if (!canvasPathMissing(error)) throw error;
        }
      }
      let stored = typeof active.params?.frameContentContractHash === "string" ? active.params.frameContentContractHash.trim() : undefined;
      if (!stored && contractCutOff) {
        const hashRead = await readCanvasPath(context, nodeId, ["data", "versions", String(activeIndex), "params", "frameContentContractHash"]);
        stored = typeof hashRead.value === "string" ? hashRead.value.trim() : undefined;
      }
      if (!prompt || !stored) {
        throw new Error(`${frame.label} ${frame.path} 缺少生成时的提示词或内容合同记录，无法确认与当前镜头一致；请改用保留生成时提示词与内容合同记录的当前 active ${frame.label}，本次没有提交视频任务`);
      }
      let storedImagePlan = active.params?.imagePlan;
      if (storedImagePlan === undefined && contractCutOff) {
        const planRead = await readCanvasPath(context, nodeId, ["data", "versions", String(activeIndex), "params", "imagePlan"]);
        if (planRead.truncated.length) {
          candidateNotices.push(`${frame.label} ${frame.path} 的版本记录读取不完整，跳过过期核对；以当前画布输出为准`);
          return "unverified";
        }
        storedImagePlan = planRead.value;
      }
      // ACT: 优先使用生成时真实保存的 ImagePlan 做静态内容比较，而不是要求独立编写的计划逐字节相同。
      // 旧版本没有保存计划时才按原合同 hash 精确核对。
      const storedPlan = storedImagePlan === undefined
        ? undefined
        : validateImagePlan(storedImagePlan).value;
      if (storedImagePlan !== undefined && !storedPlan) {
        throw new Error(`${frame.label} ${frame.path} 的生成时画面合同记录损坏，无法确认与当前镜头一致；请改用生成时画面合同记录完整的当前 active ${frame.label}，本次没有提交视频任务`);
      }
      if (storedPlan && imagePlanContentContractHash(storedPlan, prompt) !== stored) {
        throw new Error(`${frame.label} ${frame.path} 的生成时画面合同与记录不一致，不能作为当前镜头的有效首帧；请改用生成记录自洽的当前 active ${frame.label}，本次没有提交视频任务`);
      }
      const differences = storedPlan
        ? imagePlanContentDifferences(storedPlan, options.expectedFrameImagePlan)
        : imagePlanContentContractHash(options.expectedFrameImagePlan, prompt) === stored
          ? []
          : ["画面内容"];
      if (differences.length) {
        throw new Error(`${frame.label} ${frame.path} 的画面内容与当前镜头不一致（差异字段：${differences.join("、")}）；请把视频计划的静态画面改回与首帧一致，或改用与当前镜头静态内容一致的当前 active ${frame.label}；本次没有提交视频任务`);
      }
    }
    candidateNotices.push(`${frame.label} ${frame.path} 通过来源与版本检查`);
    return "verified";
  }
}

type CharacterReferenceBinding = {
  images: MediaReference[] | undefined;
  referenceOrder: VideoReference[];
  identityInstruction: string;
  unmatched: string[];
  /** 本次实际绑定的 active 角色锚点（真实 characterId/nodeId/version/path）。 */
  subjectAnchors: SubjectAnchor[];
};

function imageReferenceOrder(images: MediaReference[] | undefined): VideoReference[] {
  return (images ?? []).map((_, index) => ({ type: "image" as const, index }));
}

/** 调用方未提供 referenceOrder 时的自动映射：图片、视频、音频按各自数组下标覆盖，末尾追加实际提交的首/尾帧。 */
function automaticReferenceOrder(
  request: Pick<MediaGenerationRequest, "images" | "videos" | "audios" | "firstFrame" | "lastFrame">,
  subjectByIndex?: ReadonlyMap<number, string>,
): VideoReference[] {
  return [
    ...(request.images ?? []).map((_, index) => ({
      type: "image" as const, index,
      ...(subjectByIndex?.get(index) ? { subjectId: subjectByIndex.get(index)! } : {}),
    })),
    ...(request.videos ?? []).map((_, index) => ({ type: "video" as const, index })),
    ...(request.audios ?? []).map((_, index) => ({ type: "audio" as const, index })),
    ...(request.firstFrame ? [{ type: "firstFrame" as const }] : []),
    ...(request.lastFrame ? [{ type: "lastFrame" as const }] : []),
  ];
}

function ensureAutomaticReferenceOrder(request: MediaGenerationRequest) {
  if (request.referenceOrder?.length) {
    // ACT: 显式顺序已有编号不能重排；只把实际提交却漏登记的首/尾帧补到末尾。
    const missing: VideoReference[] = [
      ...(request.firstFrame && !request.referenceOrder.some(reference => reference.type === "firstFrame") ? [{ type: "firstFrame" as const }] : []),
      ...(request.lastFrame && !request.referenceOrder.some(reference => reference.type === "lastFrame") ? [{ type: "lastFrame" as const }] : []),
    ];
    if (missing.length) request.referenceOrder = [...request.referenceOrder, ...missing];
    return;
  }
  const order = automaticReferenceOrder(request);
  if (order.length) request.referenceOrder = order;
  else delete request.referenceOrder;
}

/**
 * 角色参考的唯一准备入口：显式 images 与自动补入共用同一条绑定路径。
 * 返回真实图片顺序、{{ref N}} 顺序和身份锁定正文；同一 active 锚点只能服务一个主体。
 */
async function bindCharacterReferences(
  context: GenerationContext,
  plan: { subject: ImagePlan["subject"] },
  requestImages: MediaReference[] | undefined,
  notices: string[],
): Promise<CharacterReferenceBinding> {
  const images = [...(requestImages ?? [])];
  const unmatched = plan.subject.map(subject => subject.name);
  if (!plan.subject.length) return { images: requestImages, referenceOrder: imageReferenceOrder(requestImages), identityInstruction: "", unmatched, subjectAnchors: [] };
  if (!context.canvas || !context.files) throw new Error("人物关键帧需要读取 active 角色锚点，但当前对话没有连接画布或工作区；请打开画布后再生成");
  const anchors = await characterAnchors(context);
  const used = new Set<string>();
  const boundIndexes = new Set<number>();
  const bound: { subjectId: string; name: string; path: string; index: number; anchor: CharacterAnchor }[] = [];
  for (const subject of plan.subject) {
    const characterId = subject.attributes.find(attribute => attribute.key === "characterId")?.value?.trim();
    const available = anchors.filter(anchor => !used.has(anchor.characterId ? `character:${anchor.characterId}` : `legacy:${anchor.path}`));
    // ACT: 新角色锚点只认稳定 characterId 或 subject.id；只有旧画布 legacy 锚点允许按唯一名称兜底。
    let anchor = (characterId ? available.find(item => item.characterId === characterId) : undefined)
      ?? available.find(item => item.characterId && item.characterId === subject.id);
    if (!anchor) {
      // ACT: 旧版无 characterId 的同名锚点不按名称、路径或时间任选一个；存在多个同名或镜头内有同名主体时直接要求稳定身份。
      const sameNameAnchors = anchors.filter(item => item.source === "legacy" && normalizedCharacterName(item.name) === normalizedCharacterName(subject.name));
      if (sameNameAnchors.some(item => item.ambiguousLegacy) || sameNameAnchors.length > 1) {
        throw new Error(`无法唯一确定人物「${subject.name}」的旧版角色锚点：存在多个没有 characterId 的同名锚点，不能按名称、路径或时间猜；请为角色锚点设置 characterId 并采用对应 active 版本后重试`);
      }
      const legacy = sameNameAnchors.find(item => !used.has(`legacy:${item.path}`));
      if (legacy) {
        const sameNameSubjects = plan.subject.filter(item => normalizedCharacterName(item.name) === normalizedCharacterName(subject.name)).length;
        if (sameNameSubjects > 1) {
          throw new Error(`无法唯一确定人物「${subject.name}」的旧版角色锚点：镜头里有多个同名主体，且该锚点没有 characterId；请使用稳定 characterId 绑定，不能按名称猜身份`);
        }
        anchor = legacy;
      }
    }
    if (!anchor) continue;
    assertCharacterAnchorVersion(anchor);
    try {
      await context.files.access(anchor.path);
    } catch {
      notices.push(`角色锚点 ${anchor.name} 的文件 ${anchor.path} 不存在，未加入参考`);
      continue;
    }
    used.add(anchor.characterId ? `character:${anchor.characterId}` : `legacy:${anchor.path}`);
    let index = images.findIndex(image => sameWorkspacePath(image.path, anchor.path));
    // ACT: 同一图片槽位只能属于一个主体；两个主体的锚点指向同一张图时不能都算已绑定。
    if (index >= 0 && boundIndexes.has(index)) continue;
    if (index < 0) {
      index = images.length;
      images.push({ path: anchor.path, mimeType: anchor.mimeType });
    }
    boundIndexes.add(index);
    bound.push({ subjectId: subject.id, name: subject.name, path: anchor.path, index, anchor });
    const position = unmatched.indexOf(subject.name);
    if (position >= 0) unmatched.splice(position, 1);
  }
  if (!bound.length) return { images: requestImages, referenceOrder: imageReferenceOrder(requestImages), identityInstruction: "", unmatched, subjectAnchors: [] };
  notices.push(`${requestImages?.length ? "已在显式参考中" : "已按主体顺序"}绑定 active 角色锚点：${bound.map(item => `${item.name}→参考图${item.index + 1}（${item.path}）`).join("；")}`);
  // ACT: 每个锚点图片槽位带上主体身份，视频的 <Subject N> 与确认卡必须复用同一份映射。
  const subjectByIndex = new Map(bound.map(item => [item.index, item.subjectId]));
  const identityDetails = [...new Set(bound.flatMap(item => item.anchor.identityInstruction ? [item.anchor.identityInstruction] : []))];
  const identityLock = `参考图身份锁定：${bound.map(item => `参考图${item.index + 1}是${item.name}的同一张已采用正面角色母版`).join("；")}。脸型、五官、发际线、发型、年龄感与人物身份必须与对应参考图一致，不得重新设计人物；服装、妆发、配饰、仪态与场景按本次镜头落实，不照抄正面母版的棚拍造型，也不复制参考图背景、姿势或构图。每个角色在画面中只出现一次，不要同一人物重复出现、并排多个人物、角色设定板或多视图拼贴。`;
  return {
    images,
    referenceOrder: images.map((_, index) => ({ type: "image" as const, index, ...(subjectByIndex.has(index) ? { subjectId: subjectByIndex.get(index)! } : {}) })),
    unmatched,
    subjectAnchors: bound.map(item => ({
      subjectId: item.subjectId,
      ...(item.anchor.characterId ? { characterId: item.anchor.characterId } : {}),
      nodeId: item.anchor.nodeId,
      ...(item.anchor.version !== undefined ? { version: item.anchor.version } : {}),
      ...(item.anchor.versioned ? { versioned: true } : {}),
      path: item.anchor.path,
      mimeType: item.anchor.mimeType,
    })),
    identityInstruction: [identityLock, ...identityDetails].join("\n"),
  };
}

// ACT: 首帧沿用关键帧时，关键帧提示词也是实际会提交的镜头证据；节点资产路径按 assets/<nodeId>/ 定位。
async function readFirstFramePrompt(canvas: CanvasContext | undefined, path: string | undefined, signal?: AbortSignal) {
  if (!canvas || !path) return undefined;
  const nodeId = /^assets\/([a-zA-Z0-9-]+)\//.exec(path)?.[1];
  if (!nodeId) return undefined;
  try {
    const result = await canvas.call({
      name: "getCanvasNodes",
      args: { nodeIds: [nodeId], fields: ["data"], dataKeys: ["prompt"] },
    }, signal) as { nodes?: { data?: { prompt?: unknown } }[] };
    const prompt = result.nodes?.[0]?.data?.prompt;
    return typeof prompt === "string" && prompt.trim() ? prompt : undefined;
  } catch {
    return undefined;
  }
}

type TextSource = { nodeId: string; handle: string };
type SameSourceMeta = {
  sourceVersion?: unknown; shotPlanHash?: unknown; promptHash?: unknown;
  promptMode?: unknown; promptProviderId?: unknown; promptModelId?: unknown; promptHasStartFrame?: unknown;
  promptHasLastFrame?: unknown; promptMaterialIdentity?: unknown;
  promptAdapter?: unknown; promptAdapterRevision?: unknown;
  promptSubjectImageSlots?: unknown; promptSubjectSlots?: unknown;
};
type TextEntry = {
  number: number; nodeId: string; text: string; shotId?: string;
  subjectImageSlots?: number[];
  subjectSlots?: SubjectSlot[];
} & SameSourceMeta;
type NodeProjection = {
  id?: string;
  outputs?: Record<string, { dataType?: string; value?: unknown }>;
  data?: { textSnapshot?: unknown; textPath?: unknown; referenceOrder?: unknown; easyvideogenStoryboard?: { shotId?: unknown } } & SameSourceMeta;
  truncated?: { path?: string[]; reason?: string; nextOffset?: number }[];
};

function storedSlotNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => typeof item === "number" && Number.isSafeInteger(item) && item > 0 ? [item] : []);
}

function storedSubjectSlots(value: unknown): SubjectSlot[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const subjectId = (item as { subjectId?: unknown }).subjectId;
    const slot = (item as { slot?: unknown }).slot;
    return typeof subjectId === "string" && subjectId.trim() && typeof slot === "number" && Number.isSafeInteger(slot) && slot > 0
      ? [{ subjectId: subjectId.trim(), slot }]
      : [];
  });
}

// ACT: 注入编号必须与节点侧 refList 同序：收集全部 targetHandle=in 的 flow 入边（含媒体引用）后再编号，
// 只对其中可读出文本的入边注入正文，保证同一段文本在工具路径与节点路径得到相同编号。
async function incomingSources(canvas: CanvasContext, targetNodeId: string, signal?: AbortSignal) {
  const sources: TextSource[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await canvas.call({
      name: "getCanvasEdges",
      args: { nodeIds: [targetNodeId], direction: "incoming", cursor, limit: 200 },
    }, signal) as { edges?: { source?: unknown; sourceHandle?: unknown; targetHandle?: unknown; kind?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    for (const edge of page.edges ?? []) {
      // ACT: derived 只表达血缘，不进入生成输入；缺省 kind 视为 flow。
      if (edge.kind === "derived" || edge.targetHandle !== "in" || typeof edge.source !== "string" || !edge.source) continue;
      const handle = typeof edge.sourceHandle === "string" ? edge.sourceHandle : "";
      const key = `${edge.source}\u0000${handle}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push({ nodeId: edge.source, handle });
    }
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);
  if (!sources.length) throw new UpstreamTextNotFound(`节点 ${targetNodeId} 没有 targetHandle=in 的入边，无法读取上游正文；请先接好文本节点，或移除 targetNodeId 使用旧行为`);
  return sources;
}

async function readNodeProjection(canvas: CanvasContext, nodeId: string, signal?: AbortSignal) {
  const result = await canvas.call({
    name: "getCanvasNodes",
    args: { nodeIds: [nodeId], fields: ["outputs", "data"], dataKeys: ["textSnapshot", "textPath", "easyvideogenStoryboard", "sourceVersion", "shotPlanHash", "promptHash", "promptMode", "promptProviderId", "promptModelId", "promptHasStartFrame", "promptHasLastFrame", "promptMaterialIdentity", "promptAdapter", "promptAdapterRevision", "promptSubjectImageSlots", "promptSubjectSlots"], textLimit: 4000 },
  }, signal) as { nodes?: NodeProjection[] };
  const node = result.nodes?.[0];
  if (!node) throw new Error(`未找到目标节点的上游节点 ${nodeId}`);
  return node;
}

function referenceKey(nodeId: string, handle: string) {
  return encodeURIComponent(JSON.stringify([nodeId, handle]));
}

async function readReferenceOrder(canvas: CanvasContext, targetNodeId: string, signal?: AbortSignal) {
  const result = await canvas.call({
    name: "getCanvasNodes",
    args: { nodeIds: [targetNodeId], fields: ["data"], dataKeys: ["referenceOrder"] },
  }, signal) as { nodes?: { data?: { referenceOrder?: unknown } }[] };
  const value = result.nodes?.[0]?.data?.referenceOrder;
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// ACT: 与节点侧 refList 同序：先按 referenceOrder 排序，未登记的入边保留原顺序，媒体和文本共用编号。
function orderIncomingSources(sources: TextSource[], referenceOrder: Record<string, unknown>) {
  const recorded = referenceOrder.in;
  const order = Array.isArray(recorded) ? recorded.filter((key): key is string => typeof key === "string") : [];
  const positions = new Map(order.map((key, index) => [key, index]));
  return sources
    .map((source, index) => ({ source, index, key: referenceKey(source.nodeId, source.handle) }))
    .sort((left, right) => (positions.get(left.key) ?? order.length) - (positions.get(right.key) ?? order.length) || left.index - right.index)
    .map(({ source }) => source);
}

async function readTextOutput(canvas: CanvasContext, node: NodeProjection, handle: string, signal?: AbortSignal) {
  const outputs = node.outputs ?? {};
  const key = handle && Object.hasOwn(outputs, handle)
    ? handle
    : Object.entries(outputs).find(([, output]) => output?.dataType === "STRING")?.[0];
  if (!key) return undefined;
  const output = outputs[key];
  if (output?.dataType !== "STRING" || typeof output.value !== "string") return undefined;
  let text = output.value;
  const path = ["outputs", key, "value"];
  let next = node.truncated?.find(item => item.reason === "text" && item.path?.join(".") === path.join("."))?.nextOffset;
  while (next !== undefined && node.id) {
    const page = await canvas.call({
      name: "getCanvasNodes",
      args: { nodeIds: [node.id], path, textOffset: next, textLimit: 4000 },
    }, signal) as { nodes?: { value?: unknown; truncated?: { reason?: string; nextOffset?: number }[] }[] };
    const chunk = page.nodes?.[0]?.value;
    if (typeof chunk !== "string") throw new Error(`上游文本节点 ${node.id} 的正文输出无法完整读取`);
    text += chunk;
    next = page.nodes?.[0]?.truncated?.find(item => item.reason === "text")?.nextOffset;
  }
  return text;
}

async function collectInjectedText(canvas: CanvasContext | undefined, files: ToolFiles | undefined, targetNodeId: string, signal?: AbortSignal) {
  if (!canvas) throw new Error("当前对话未连接画布，无法读取 targetNodeId 的上游文本");
  const sources = await incomingSources(canvas, targetNodeId, signal);
  const ordered = orderIncomingSources(sources, await readReferenceOrder(canvas, targetNodeId, signal));
  const texts: TextEntry[] = [];
  for (const [index, source] of ordered.entries()) {
    const node = await readNodeProjection(canvas, source.nodeId, signal);
    const outputText = await readTextOutput(canvas, node, source.handle, signal);
    const snapshot = typeof node.data?.textSnapshot === "string" ? node.data.textSnapshot : undefined;
    const textPath = typeof node.data?.textPath === "string" && node.data.textPath ? node.data.textPath : undefined;
    if (outputText === undefined && snapshot === undefined && textPath === undefined) {
      // ACT: 带同源元数据的节点必须能读出正文；不能因为没有输出就当作“没有可读文本”静默回落 ShotIR。
      if (node.data?.sourceVersion !== undefined || node.data?.shotPlanHash !== undefined || node.data?.promptHash !== undefined) {
        throw new Error(`上游同源文本节点 ${source.nodeId} 没有可读正文；请重新编译正式提示词或修复文本，不能回落 ShotIR`);
      }
      continue;
    }
    let text = outputText?.trim() ? outputText : snapshot?.trim() ? snapshot : undefined;
    if (text === undefined && textPath) {
      if (!files) throw new Error(`当前对话没有工作区，无法读取上游文本文件 ${textPath}`);
      try {
        text = (await files.readFile(textPath)).toString("utf8");
      } catch (error) {
        throw new Error(`上游文本节点 ${source.nodeId} 的正文文件 ${textPath} 读取失败：${errorMessage(error)}`);
      }
    }
    // ACT: 入边是文本节点但正文为空属于上游配置错误，不能当作“没有可读文本”静默回落 ShotIR。
    if (!text?.trim()) throw new Error(`上游文本节点 ${source.nodeId} 的正文为空；请先写入文本或断开该连线后再生成`);
    const storedShotId = node.data?.easyvideogenStoryboard?.shotId;
    const embeddedShotId = text.match(/### 结构化数据\s*```json\s*([\s\S]*?)```/i)?.[1];
    let shotId = typeof storedShotId === "string" ? storedShotId : undefined;
    if (!shotId && embeddedShotId) {
      try {
        const value = (JSON.parse(embeddedShotId) as { shotId?: unknown }).shotId;
        if (typeof value === "string") shotId = value;
      } catch { /* older or manually edited storyboard text */ }
    }
    texts.push({
      number: index + 1,
      nodeId: source.nodeId,
      text: text.trim(),
      ...(shotId?.trim() ? { shotId: shotId.trim() } : {}),
      ...(node.data?.sourceVersion !== undefined ? { sourceVersion: node.data.sourceVersion } : {}),
      ...(typeof node.data?.shotPlanHash === "string" ? { shotPlanHash: node.data.shotPlanHash } : {}),
      ...(typeof node.data?.promptHash === "string" ? { promptHash: node.data.promptHash } : {}),
      ...(typeof node.data?.promptMode === "string" ? { promptMode: node.data.promptMode } : {}),
      ...(typeof node.data?.promptProviderId === "string" ? { promptProviderId: node.data.promptProviderId } : {}),
      ...(typeof node.data?.promptModelId === "string" ? { promptModelId: node.data.promptModelId } : {}),
      ...(typeof node.data?.promptHasStartFrame === "boolean" ? { promptHasStartFrame: node.data.promptHasStartFrame } : {}),
      ...(typeof node.data?.promptHasLastFrame === "boolean" ? { promptHasLastFrame: node.data.promptHasLastFrame } : {}),
      ...(typeof node.data?.promptMaterialIdentity === "string" ? { promptMaterialIdentity: node.data.promptMaterialIdentity } : {}),
      ...(typeof node.data?.promptAdapter === "string" ? { promptAdapter: node.data.promptAdapter } : {}),
      ...(typeof node.data?.promptAdapterRevision === "number" ? { promptAdapterRevision: node.data.promptAdapterRevision } : {}),
      ...(Array.isArray(node.data?.promptSubjectImageSlots) ? { subjectImageSlots: storedSlotNumbers(node.data.promptSubjectImageSlots) } : {}),
      ...(Array.isArray(node.data?.promptSubjectSlots) ? { subjectSlots: storedSubjectSlots(node.data.promptSubjectSlots) } : {}),
    });
  }
  if (!texts.length) throw new UpstreamTextNotFound(`节点 ${targetNodeId} 的入边没有可读文本输出，无法取得 A9 正文`);
  return { texts };
}

// ACT: 同一节点可能通过多条入边读到同一正文，按节点合并；同一节点出现不同正文说明连线或节点配置冲突，不能猜。
function groupTextsByNode(texts: TextEntry[]) {
  const byNode = new Map<string, TextEntry>();
  for (const text of texts) {
    const existing = byNode.get(text.nodeId);
    if (!existing) {
      byNode.set(text.nodeId, text);
      continue;
    }
    if (existing.text !== text.text) {
      throw new Error(`上游文本节点 ${text.nodeId} 通过多条入边提供了不同正文；无法确定使用哪一份，请先移除重复或冲突的连线`);
    }
  }
  return [...byNode.values()];
}

function modeKey(mode: MediaGenerationRequest["mode"]) {
  return JSON.stringify(mode ?? "text");
}

function materialPathKey(path: string) {
  return path.replace(/^\/+/, "");
}

/** 真实素材身份：首尾帧、图片/视频/音频的完整路径与已知版本，以及 referenceOrder 顺序。 */
function materialIdentityOf(request: PlanRequest, versions: ReadonlyMap<string, number>) {
  // ACT: 与 A9 编译器写 promptMaterialIdentity 共用同一规范化函数，保证两边逐字节一致。
  return promptMaterialIdentity({
    hasStartFrame: Boolean(request.firstFrame),
    hasLastFrame: Boolean(request.lastFrame),
    firstFrame: request.firstFrame,
    lastFrame: request.lastFrame,
    images: request.images ?? [],
    videos: request.videos ?? [],
    audios: request.audios ?? [],
    referenceOrder: request.referenceOrder ?? [],
    versions,
  });
}

async function materialVersionsOf(context: GenerationContext, references: readonly StoryboardRefNode[] | undefined) {
  const versions = new Map<string, number>();
  for (const anchor of context.characterAnchors ? await context.characterAnchors : []) {
    if (typeof anchor.version === "number") versions.set(materialPathKey(anchor.path), anchor.version);
  }
  for (const ref of references ?? []) {
    if (typeof ref.version === "number") versions.set(materialPathKey(ref.path), ref.version);
  }
  return versions;
}

type BodyBindingEntry = { number?: number; label?: string; name?: string };

// ACT: 正文里的 Reference binding 必须与当前提交的素材路径、顺序一致；解析不到条目时由后续标记校验兜底。
function bodyBindingEntries(body: string): BodyBindingEntry[] | undefined {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex(line => /^Reference binding\s*:/i.test(line.trim()));
  if (start < 0) return undefined;
  const entries: BodyBindingEntry[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line.startsWith("- ")) break;
    const content = line.slice(2).trim();
    const number = /\{\{ref (\d+)\}\}/.exec(content);
    const label = /(首帧|尾帧|图片|视频|音频)参考/.exec(content);
    const name = /（([^）]+)）/.exec(content) ?? /\(([^)]+)\)/.exec(content);
    entries.push({
      ...(number ? { number: Number(number[1]) } : {}),
      ...(label ? { label: label[1] } : {}),
      ...(name ? { name: name[1] } : {}),
    });
  }
  return entries;
}

function bodyBindingLabel(ref: ShotRef) {
  return ref.kind === "image" ? ref.role === "firstFrame" ? "首帧" : ref.role === "lastFrame" ? "尾帧" : "图片"
    : ref.kind === "video" ? "视频" : "音频";
}

function bodyBindingName(ref: ShotRef) {
  return "path" in ref ? ref.path.split(/[\\/]/).pop() : undefined;
}

/**
 * ACT: 旧同源正文可能带着旧素材（例如旧版 v1 路径/顺序/尾帧）。正文若能与当前素材身份对不上，
 * 必须拒绝或重建，不能直接沿用旧 Reference binding / 旧槽位声明。
 */
function bodyMaterialReferenceProblem(body: string, request: PlanRequest, signature: PromptSignature): string | undefined {
  const materialRefs = referencePromptRefs(request)
    .map((ref, index) => ({ ref, number: index + 1 }))
    .filter(item => item.ref.kind !== "text");
  const binding = bodyBindingEntries(body);
  if (binding) {
    if (binding.length !== materialRefs.length) return `正文引用的素材数量（${binding.length}）与当前提交（${materialRefs.length}）不一致`;
    for (const [index, got] of binding.entries()) {
      const expected = materialRefs[index]!;
      const expectedLabel = bodyBindingLabel(expected.ref);
      // ACT: 方言自己生成的 Reference binding 把首尾帧也写成「图片参考」；角色标签允许这两种等价写法。
      const expectedLabels = expected.ref.kind === "image" && expected.ref.role ? new Set([expectedLabel, "图片"]) : new Set([expectedLabel]);
      const expectedName = bodyBindingName(expected.ref);
      if (got.label && !expectedLabels.has(got.label)) return `正文第 ${index + 1} 条素材引用为「${got.label}」，当前为「${expectedLabel}」`;
      if (got.name && /[\\/]/.test(got.name) && "path" in expected.ref && materialPathKey(got.name) !== materialPathKey(expected.ref.path)) {
        return `正文引用的素材路径 ${got.name} 与当前素材 ${expected.ref.path} 不一致`;
      }
      const gotName = got.name?.split(/[\\/]/).pop();
      if (gotName !== expectedName) return `正文引用的素材 ${got.name ?? "未注明"} 与当前素材 ${expectedName ?? "未注明"} 不一致`;
      if (got.number !== undefined && got.number !== expected.number) return `正文引用编号 {{ref ${got.number}}} 与当前顺序 {{ref ${expected.number}}} 不一致`;
    }
  }
  return promptSlotReferenceProblem(body, request, signature.subjectImageSlots);
}

/**
 * ACT: 字面量槽位只按本次真实提交的素材判定：<Subject N> 必须指向 referenceOrder 里声明了 subjectId 的
 * 角色参考图槽位，场景/产品/首尾帧/视频/音频不能占角色槽位；<Picture N>/<Video N>/<Audio N> 与 {{ref N}}
 * 也必须指向真实存在的素材槽位。上游同源校验与最终正文校验共用这一套规则。
 */
function promptSlotReferenceProblem(body: string, request: PlanRequest, subjectImageSlots: readonly number[]) {
  const materialRefs = referencePromptRefs(request).filter(ref => ref.kind !== "text");
  const validReferenceNumbers = new Set(materialRefs.map((_, index) => index + 1));
  for (const match of body.matchAll(/\{\{ref (\d+)\}\}/g)) {
    const number = Number(match[1]);
    if (!validReferenceNumbers.has(number)) return `正文使用了不存在的引用标记 {{ref ${number}}}`;
  }
  const referenceOrder = request.referenceOrder ?? [];
  const pictureSlots = new Set(referenceOrder.flatMap(reference => reference.type === "image" ? [reference.index + 1] : []));
  for (const match of body.matchAll(/<Picture (\d+)>/g)) {
    const number = Number(match[1]);
    // ACT: minimax H3 的首帧独立字段固定写成 <Picture 1>，没有普通图片槽位时也必须允许。
    if (number === 1 && request.firstFrame) continue;
    if (!pictureSlots.has(number)) return `正文声明了不存在的图片槽位 <Picture ${number}>`;
  }
  const videoSlots = new Set(referenceOrder.flatMap(reference => reference.type === "video" ? [reference.index + 1] : []));
  for (const match of body.matchAll(/<Video (\d+)>/g)) {
    const number = Number(match[1]);
    if (!videoSlots.has(number)) return `正文声明了不存在的视频槽位 <Video ${number}>`;
  }
  const audioSlots = new Set(referenceOrder.flatMap(reference => reference.type === "audio" ? [reference.index + 1] : []));
  for (const match of body.matchAll(/<Audio (\d+)>/g)) {
    const number = Number(match[1]);
    if (!audioSlots.has(number)) return `正文声明了不存在的音频槽位 <Audio ${number}>`;
  }
  const subjectSlots = new Set([
    ...subjectImageSlots,
    ...referenceOrder.flatMap(reference => reference.type === "image" && reference.subjectId ? [reference.index + 1] : []),
  ]);
  for (const match of body.matchAll(/<Subject (\d+)>/g)) {
    const number = Number(match[1]);
    if (!subjectSlots.has(number)) return `正文声明了不在当前角色槽位中的 <Subject ${number}>（场景/产品/首尾帧/视频/音频槽位不能冒充角色）`;
  }
  return undefined;
}

// ACT: 最终合并/编译后的正文（含 submission.prompt 补充）必须再按真实提交素材校验一次字面量槽位；
// 上游正文通过校验不代表合并后的最终 Prompt 仍合法。
function assertFinalPromptSlots(body: string, request: PlanRequest, subjectImageSlots: readonly number[]) {
  const problem = promptSlotReferenceProblem(body, request, subjectImageSlots);
  if (problem) throw new Error(`最终 Prompt 槽位校验失败：${problem}；本次没有创建任何付费媒体任务`);
}

// ACT: 同源签名必须绑定实际提交的 mode/providerId/modelId、首帧条件、adapter 与角色图片槽位；缺任意一项或与本次不一致都视为失效，绝不把旧正文当同源提交。
function sameSourceMeta(entry: TextEntry, signature: PromptSignature): SameSource | undefined {
  if (entry.sourceVersion !== shotPromptSourceVersion) return undefined;
  if (typeof entry.shotPlanHash !== "string" || !entry.shotPlanHash.trim()) return undefined;
  if (typeof entry.promptHash !== "string" || !entry.promptHash.trim()) return undefined;
  if (typeof entry.promptMode !== "string" || entry.promptMode !== signature.mode) return undefined;
  if (entry.promptProviderId !== signature.providerId || entry.promptModelId !== signature.modelId) return undefined;
  if (entry.promptHasStartFrame !== signature.hasStartFrame) return undefined;
  // ACT: 尾帧条件与真实素材身份必须由 A9 编译器真实写入并完全一致；缺失这两个签名的旧正文不得当作同源复用。
  if (entry.promptHasLastFrame !== signature.hasLastFrame) return undefined;
  if (typeof entry.promptMaterialIdentity !== "string" || entry.promptMaterialIdentity !== signature.materialIdentity) return undefined;
  if (typeof entry.promptAdapter !== "string" || entry.promptAdapter !== signature.adapterPrompt) return undefined;
  if (entry.promptAdapterRevision !== signature.adapterRevision) return undefined;
  if (JSON.stringify(entry.subjectImageSlots ?? []) !== JSON.stringify(signature.subjectImageSlots)) return undefined;
  if (JSON.stringify(entry.subjectSlots ?? []) !== JSON.stringify(signature.subjectSlots)) return undefined;
  return {
    sourceVersion: shotPromptSourceVersion,
    shotPlanHash: entry.shotPlanHash,
    promptHash: entry.promptHash,
    mode: signature.mode,
    providerId: signature.providerId,
    modelId: signature.modelId,
    hasStartFrame: signature.hasStartFrame,
    hasLastFrame: signature.hasLastFrame,
    promptAdapter: signature.adapterPrompt,
    promptAdapterRevision: signature.adapterRevision,
    subjectImageSlots: signature.subjectImageSlots,
    subjectSlots: signature.subjectSlots,
    materialIdentity: signature.materialIdentity,
  };
}

function upstreamPromptStale(targetNodeId: string, reason: "missing" | "stale", message: string) {
  return Object.assign(new Error(`UPSTREAM_PROMPT_STALE：${message}。请先调用 node:compileShotPrompt 从本次同一份 ShotIR 编译，再重试生成；最终 Prompt 会在生成确认卡中完整展示，普通模式只有最终确认后才计费，无人值守按当前有效授权与服务端预算门禁放行；ContextIR 若已执行可能已单独计费`), {
    status: 409,
    code: "UPSTREAM_PROMPT_STALE",
    data: { code: "UPSTREAM_PROMPT_STALE", targetNodeId,
      reason },
  });
}

// ACT: 同源 hash 只证明正文编译来源，不是用户确认。auto 只在存在与本轮签名完全一致的同源正文时读取，
// 否则由 ShotIR 重新编译；always 必须存在同源正文。两种情况都还要经过最终 Prompt 的用户确认。
async function readAuthoritativeBody(context: GenerationContext, request: PlanRequest, plan: ShotIr, notices: string[], signature: PromptSignature) {
  const strategy = request.upstreamText ?? "auto";
  if (strategy === "never") return undefined;
  const targetNodeId = request.targetNodeId;
  if (!targetNodeId) {
    if (strategy === "always") throw new Error("always 需要 targetNodeId 才能读取上游正文；请传入 targetNodeId，或改用 auto/never");
    return undefined;
  }
  let injected: Awaited<ReturnType<typeof collectInjectedText>>;
  try {
    injected = await collectInjectedText(context.canvas, context.files, targetNodeId, context.signal);
  } catch (error) {
    if (!(error instanceof UpstreamTextNotFound)) throw error;
    if (strategy === "always") throw upstreamPromptStale(targetNodeId, "missing", `目标节点 ${targetNodeId} 没有可读 A9 正文（${errorMessage(error)}）`);
    notices.push(`目标节点 ${targetNodeId} 没有可读 A9 正文，最终 Prompt 由 ShotIR 编译`);
    return undefined;
  }
  const entries = groupTextsByNode(injected.texts);
  const shotPlanHash = await hashShotPlan(plan);
  const formal = entries.flatMap(entry => {
    const meta = sameSourceMeta(entry, signature);
    if (!meta) return [];
    const body = finalPromptSource(entry.text) ?? finalPromptBody(entry.text);
    return [{ entry, meta, body, materialProblem: bodyMaterialReferenceProblem(body, request, signature) }];
  });
  const consistent = formal.filter(item => !item.materialProblem);
  const materialStale = formal.filter(item => item.materialProblem);
  const matching = consistent.filter(item => item.meta.shotPlanHash === shotPlanHash);
  if (matching.length > 1) {
    throw new Error(`目标节点 ${targetNodeId} 有 ${matching.length} 个同源正式提示词节点（${matching.map(item => item.entry.nodeId).join("、")}）；请只保留一个，不能猜测使用哪个正文`);
  }
  let editedNodeId: string | undefined;
  if (matching.length === 1) {
    const selected = matching[0]!;
    const body = selected.body;
    if (!body.trim()) throw new Error(`正式提示词节点 ${selected.entry.nodeId} 没有可提交的 Prompt 正文；请重新编译正式提示词`);
    const marked = entries.filter(entry => finalPromptSource(entry.text) !== undefined);
    const otherMarked = marked.filter(entry => entry.nodeId !== selected.entry.nodeId);
    if (otherMarked.length) {
      throw new Error(`目标节点 ${targetNodeId} 有多个正式提示词候选（${[selected.entry.nodeId, ...otherMarked.map(item => item.nodeId)].join("、")}）；请只保留一个，不能猜测使用哪个正文`);
    }
    const promptHash = await hashShotPrompt(body);
    if (promptHash === selected.meta.promptHash) {
      notices.push(`已使用同源正式正文：${selected.entry.nodeId}；sourceVersion=${shotPromptSourceVersion}，shotPlanHash、mode、模型、首帧/尾帧条件、adapter、角色槽位与素材身份校验一致；最终 Prompt 仍须经过服务端确认门（普通模式用户确认，无人值守按有效授权与预算门禁）`);
      return {
        body,
        shotIds: selected.entry.shotId ? [selected.entry.shotId] : [],
        nodeId: selected.entry.nodeId,
        sameSource: {
          sourceVersion: shotPromptSourceVersion, shotPlanHash, promptHash, mode: signature.mode,
          providerId: signature.providerId, modelId: signature.modelId,
          hasStartFrame: signature.hasStartFrame, hasLastFrame: signature.hasLastFrame,
          promptAdapter: signature.adapterPrompt, promptAdapterRevision: signature.adapterRevision,
          subjectImageSlots: signature.subjectImageSlots, subjectSlots: signature.subjectSlots,
          materialIdentity: signature.materialIdentity,
        } satisfies SameSource,
      };
    }
    editedNodeId = selected.entry.nodeId;
  }
  if (strategy === "always") {
    const entry = entries[0];
    const materialProblem = materialStale[0]?.materialProblem;
    throw upstreamPromptStale(targetNodeId, "stale", editedNodeId
      ? `正式提示词节点 ${editedNodeId} 的正文已被手工修改，不再与编译哈希同源`
      : materialProblem
        ? `上游正文与当前提交素材不一致：${materialProblem}`
        : entry
          ? `上游文本节点 ${entry.nodeId} 的正文与本次 ShotIR、mode、模型、首帧/尾帧条件、adapter、角色槽位或素材身份不一致`
          : `目标节点 ${targetNodeId} 没有与本次签名一致的同源正式正文`);
  }
  if (entries.length > 1) {
    throw new Error(`目标节点 ${targetNodeId} 有 ${entries.length} 个可读上游文本节点（${entries.map(item => item.nodeId).join("、")}），但没有与本次 mode、providerId、modelId、ShotIR、adapter、角色槽位和素材身份完全一致的正文；不会猜测拼接，请先断开多余文本或重新编译正式提示词`);
  }
  const entry = entries[0];
  const materialProblem = materialStale[0]?.materialProblem;
  notices.push(editedNodeId
    ? `正式提示词节点 ${editedNodeId} 的正文已被修改，最终 Prompt 由 ShotIR 重新编译`
    : materialProblem
      ? `上游同源正文与当前提交素材不一致（${materialProblem}），最终 Prompt 由 ShotIR 重新编译`
      : entry
        ? `上游文本节点 ${entry.nodeId} 的正文与本次签名不一致，最终 Prompt 由 ShotIR 重新编译`
        : `目标节点 ${targetNodeId} 没有可用的同源正文，最终 Prompt 由 ShotIR 编译`);
  return undefined;
}

function referencePromptRefs(request: PlanRequest) {
  const refs: ShotRef[] = [];
  for (const reference of request.referenceOrder ?? []) {
    if (reference.type === "text") {
      refs.push({ kind: "text", text: "" });
    } else if (reference.type === "firstFrame") {
      if (request.firstFrame) refs.push({ kind: "image", path: request.firstFrame.path, mimeType: request.firstFrame.mimeType, role: "firstFrame" });
    } else if (reference.type === "lastFrame") {
      if (request.lastFrame) refs.push({ kind: "image", path: request.lastFrame.path, mimeType: request.lastFrame.mimeType, role: "lastFrame" });
    } else if (reference.type === "image") {
      const image = request.images?.[reference.index];
      if (image) refs.push({ kind: "image", path: image.path, mimeType: image.mimeType, slot: reference.index + 1, ...(reference.subjectId ? { subjectId: reference.subjectId } : {}) });
    } else if (reference.type === "video") {
      const video = request.videos?.[reference.index];
      if (video) refs.push({ kind: "video", path: video.path, mimeType: video.mimeType });
    } else if (reference.type === "audio") {
      const audio = request.audios?.[reference.index];
      if (audio) refs.push({ kind: "audio", path: audio.path, mimeType: audio.mimeType });
    }
  }
  return refs;
}

// ACT: 上游同源 A9 可能是在没有参考素材时编译的；正式提交带了 referenceOrder 时，
// 必须在正文里补真实的 Reference binding。标记方言只由版本化 adapter 决定：不支持参考标记的方言不得注入 {{ref N}}。
function ensureReferenceBinding(body: string, request: PlanRequest, adapter: MediaAdapter) {
  const dialect = dialectOfModel(request.providerId, request.modelId, request.mode, adapter);
  if (!dialect) throw new Error(`模型 ${request.providerId}/${request.modelId} 的 adapter.prompt=${adapter.prompt} 没有可用正文方言；已拒绝生成`);
  const markers = dialectCapabilities[dialect].referenceMarkers;
  if (markers === "none" && /\{\{ref \d+\}\}/.test(body)) {
    throw new Error(`模型 ${request.providerId}/${request.modelId} 的 adapter.prompt=${adapter.prompt} 不支持 {{ref N}}，当前正文含该标记；请重新编译并直接用文字描述参考素材`);
  }
  if (/^Reference binding\s*:/mi.test(body)) return body;
  const refs = referencePromptRefs(request)
    .map((ref, index) => ({ ref, number: index + 1 }))
    .filter(item => item.ref.kind !== "text");
  if (!refs.length) return body;
  const lines = refs.map(({ ref, number }) => {
    const label = ref.kind === "image"
      ? ref.role === "firstFrame" ? "首帧" : ref.role === "lastFrame" ? "尾帧" : "图片"
      : ref.kind === "video" ? "视频" : "音频";
    const name = "path" in ref ? ref.path.split(/[\\/]/).pop() : undefined;
    return markers === "none"
      ? `- ${label}参考${name ? `（${name}）` : ""}，用于本段主体、场景或道具的真实外观与身份。`
      : `- {{ref ${number}}}：${label}参考${name ? `（${name}）` : ""}，用于本段主体、场景或道具的真实外观与身份。`;
  });
  const block = `Reference binding:\n${lines.join("\n")}`;
  const immutable = body.match(/^Immutable locks\s*:/m);
  if (immutable?.index !== undefined) return `${body.slice(0, immutable.index)}${block}\n\n${body.slice(immutable.index)}`;
  return `${body}\n\n${block}`;
}

function compileVideoPrompt(plan: ShotIr, supplement: string, providerId: string, modelId: string, mode: MediaGenerationRequest["mode"], request: PlanRequest, adapter: MediaAdapter, subjectImageSlots?: number[]) {
  const dialect = dialectOfModel(providerId, modelId, mode, adapter);
  if (!dialect) throw new Error(`模型 ${providerId}/${modelId} 的 adapter.prompt=${adapter.prompt} 没有可用正文方言；已拒绝生成`);
  const compiled = compileShotPrompt({
    prompt: "",
    refs: referencePromptRefs(request),
    mode: mode ?? "text",
    hasStartFrame: !!request.firstFrame,
    dialect,
    ir: plan,
    ...(subjectImageSlots ? { subjectImageSlots } : {}),
  });
  const merged = mergePromptSections(compiled.prompt, supplement);
  return { prompt: merged.prompt, notices: [...compiled.warnings, ...compiled.issues.filter(issue => issue.severity !== "error").map(issue => issue.message)] };
}

/**
 * ACT: Seedance/Wan 等 numbered 方言正文只写「角色N：名字」，不体现角色对应哪张参考图。
 * 正式提交前把「角色名 → 图片N/图N」写入最终正文，槽位严格取自 referenceOrder.subjectId 的稳定映射；
 * 没有身份映射（无 subjectId）时不生成，不按人数或数组下标猜。
 */
function ensureSubjectIdentityMapping(body: string, plan: ShotIr, request: PlanRequest, adapter: MediaAdapter) {
  const dialect = dialectOfModel(request.providerId, request.modelId, request.mode, adapter);
  if (!dialect || dialectCapabilities[dialect].referenceMarkers !== "numbered") return body;
  const label = dialect.startsWith("wan") ? "图" : "图片";
  const mappings = (request.referenceOrder ?? []).flatMap(reference => {
    if (reference.type !== "image" || !reference.subjectId) return [];
    const subject = plan.subject.find(item => item.id === reference.subjectId);
    return subject ? [{ subject, slot: reference.index + 1 }] : [];
  });
  if (!mappings.length) return body;
  const mapping = `角色参考身份映射：${mappings.map(item => `${label}${item.slot} 是${item.subject.name}（subjectId=${item.subject.id}）`).join("；")}。每个角色只对应自己编号的参考图片，不得交换或合并人物身份。`;
  return `${body}\n\n${mapping}`;
}

function videoAdapterOf(context: GenerationContext, request: { providerId?: string; modelId?: string }) {
  const model = context.models.find(item => item.type === "video" && item.providerId === request.providerId && item.modelId === request.modelId);
  if (!model) throw new Error(`未找到视频模型 ${request.providerId}/${request.modelId} 的能力描述；不能提交计费任务`);
  if (!model.adapter) throw new Error(`视频模型 ${request.providerId}/${request.modelId} 未登记版本化 adapter，已在计费前拒绝；请更新供应商适配文件`);
  return model.adapter;
}

function subjectIndexForAnchor(plan: ShotIr, anchor: CharacterAnchor) {
  // ACT: 旧版无 characterId 锚点只按唯一名称对应；同名多主体或锚点本身同名歧义时返回 -1，不取第一个。
  if (anchor.source === "legacy" && anchor.ambiguousLegacy) return -1;
  const matches = plan.subject.flatMap((subject, index) => {
    const characterId = subject.attributes.find(attribute => attribute.key === "characterId")?.value?.trim();
    return (characterId && anchor.characterId === characterId)
      || (anchor.characterId && anchor.characterId === subject.id)
      || (anchor.source === "legacy" && normalizedCharacterName(subject.name) === normalizedCharacterName(anchor.name))
      ? [index] : [];
  });
  return matches.length === 1 ? matches[0]! : -1;
}

/**
 * 全参考模式的 <Subject N> 绑定：只认角色真实 reference_image 槽位。
 * 显式 referenceOrder.subjectId 优先；没有显式绑定时按 active 角色锚点路径精确匹配。
 * 不按图片数量或数组位置回退身份；有身份证据但对应关系不唯一时直接报错，
 * 没有任何身份证据时不生成 <Subject N>。每个 subject 与每个 request.images 槽位都必须唯一。
 */
async function bindSubjectImageSlots(context: GenerationContext, plan: ShotIr, request: PlanRequest, adapter: MediaAdapter, notices: string[]) {
  if (adapter.prompt !== "minimaxH3Base" || !Array.isArray(request.mode) || !plan.subject.length || !request.images?.length) return undefined;
  const slots: (number | undefined)[] = Array.from({ length: plan.subject.length }, () => undefined);
  let identityEvidence = plan.subject.some(subject => subject.attributes.some(attribute => attribute.key === "characterId" && attribute.value.trim()));
  const pathOwner = new Map<string, string>();
  for (const reference of request.referenceOrder ?? []) {
    if (reference.type !== "image" || !reference.subjectId) continue;
    const subject = subjectByStableId(plan.subject, reference.subjectId);
    const subjectIndex = plan.subject.findIndex(item => item.id === subject.id);
    const image = request.images[reference.index];
    if (!image) throw new Error(`referenceOrder 的 subjectId ${reference.subjectId} 指向的图片不存在`);
    if (slots[subjectIndex] !== undefined) throw new Error(`主体 ${reference.subjectId} 同时绑定了多张参考图；同一角色槽位只能有一张身份母版`);
    const slot = reference.index + 1;
    const canonicalPath = canonicalMaterialPath(image.path);
    const owner = pathOwner.get(canonicalPath);
    if (owner && owner !== subject.id) throw new Error(`参考图槽位 ${slot} 同时绑定主体 ${owner} 与 ${subject.id}：两个槽位指向同一个真实素材文件 ${image.path}；同一张图片不能冒充两个人物身份`);
    pathOwner.set(canonicalPath, subject.id);
    slots[subjectIndex] = slot;
    identityEvidence = true;
  }
  if (slots.some(slot => slot === undefined) && context.canvas && context.files) {
    const anchors = await characterAnchors(context);
    const used = new Set<string>();
    for (const [subjectIndex, subject] of plan.subject.entries()) {
      if (slots[subjectIndex] !== undefined) continue;
      const anchor = anchors.find(item => !used.has(item.characterId ? `character:${item.characterId}` : `legacy:${item.path}`)
        && subjectIndexForAnchor(plan, item) === subjectIndex);
      if (!anchor) continue;
      assertCharacterAnchorVersion(anchor);
      used.add(anchor.characterId ? `character:${anchor.characterId}` : `legacy:${anchor.path}`);
      const imageIndex = request.images.findIndex(image => sameWorkspacePath(image.path, anchor.path));
      if (imageIndex >= 0) {
        const canonicalPath = canonicalMaterialPath(request.images[imageIndex]!.path);
        const owner = pathOwner.get(canonicalPath);
        if (owner && owner !== subject.id) continue;
        pathOwner.set(canonicalPath, subject.id);
        slots[subjectIndex] = imageIndex + 1;
        identityEvidence = true;
        notices.push(`角色 ${subject.name} 绑定参考图${imageIndex + 1}（${anchor.path}）`);
      }
    }
  }
  const unresolved = slots.flatMap((slot, index) => slot === undefined ? [plan.subject[index]!.name] : []);
  if (unresolved.length) {
    if (identityEvidence) {
      throw new Error(`无法证明参考图与角色身份的对应关系：${unresolved.join("、")}。请在 referenceOrder 中为角色图片声明 subjectId，或由用户明确选择哪些参考图不参与人物身份；不得按数组下标猜 <Subject N>，也不会自动删除参考图`);
    }
    // ACT: 没有任何角色身份证据时不生成 <Subject N>，更不能因为“单角色单图”就把场景/产品图当人物身份母版。
    return [];
  }
  const bound = slots as number[];
  // ACT: 绑定只保证“一个 subject 一张图”还不够，同一个 request.images 槽位也只能属于一个 subject。
  // 显式 subjectId、active/legacy 锚点和单图回退都可能落到同一槽位；必须在确认与计费前报错，
  // 不能等到写回 referenceOrder 时由 Map 后写覆盖先写，让两个 Subject 指向同一张身份母版。
  const slotOwner = new Map<number, number>();
  for (const [index, slot] of bound.entries()) {
    const owner = slotOwner.get(slot);
    if (owner !== undefined) throw new Error(`主体 ${plan.subject[owner]!.name} 与 ${plan.subject[index]!.name} 绑定了同一张参考图 ${slot}；同一个图片槽位最多属于一个主体，不能后写覆盖先写`);
    slotOwner.set(slot, index);
    const canonicalPath = canonicalMaterialPath(request.images[slot - 1]!.path);
    const pathSubject = pathOwner.get(canonicalPath);
    if (pathSubject && pathSubject !== plan.subject[index]!.id) {
      throw new Error(`参考图槽位 ${slot} 同时绑定主体 ${pathSubject} 与 ${plan.subject[index]!.id}：两个槽位指向同一个真实素材文件 ${request.images[slot - 1]!.path}；同一张图片不能冒充两个人物身份`);
    }
  }
  // ACT: 自动绑定的角色槽位也要写回 referenceOrder；最终 Prompt 的引用标记与确认卡必须使用同一份身份映射。
  if (request.referenceOrder?.length) {
    const subjectBySlot = new Map(bound.map((slot, index) => [slot, plan.subject[index]!.id]));
    request.referenceOrder = request.referenceOrder.map(reference => {
      if (reference.type !== "image" || reference.subjectId) return reference;
      const subjectId = subjectBySlot.get(reference.index + 1);
      return subjectId ? { ...reference, subjectId } : reference;
    });
  }
  return bound;
}

type TargetVideoDefaults = {
  providerId?: string;
  modelId?: string;
  mode?: MediaGenerationRequest["mode"];
  duration?: number;
  resolution?: string;
  ratio?: string;
  generateAudio?: boolean;
  framePlan?: VideoFramePlan;
  framePlanPending?: boolean;
};

function parseStoredMode(value: unknown): MediaGenerationRequest["mode"] | undefined {
  if (Array.isArray(value)) return value as MediaGenerationRequest["mode"];
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed === "string") return parsed as MediaGenerationRequest["mode"];
    if (Array.isArray(parsed)) return parsed as MediaGenerationRequest["mode"];
  } catch {
    // ACT: node:getConfig 返回的是解析后的模式名（singleImage/text…），不是 JSON 字符串；不能因此丢模式。
    if (value.trim()) return value as MediaGenerationRequest["mode"];
  }
  return undefined;
}

// ACT: 目标节点是本次流水线的真实配置源。Agent 未显式选择模型/模式时，必须继承节点当前值，
// 不能被已保存的媒体偏好覆盖；只有本轮明确传入 providerId/modelId/mode 时才以显式值为准。
async function readTargetVideoDefaults(context: GenerationContext, targetNodeId: string | undefined, signal?: AbortSignal): Promise<TargetVideoDefaults | undefined> {
  if (!targetNodeId || !context.canvas) return undefined;
  let malformedFramePlan = false;
  // ACT: 保存的 framePlan 解析失败时必须保留错误并阻断，不能当成未设置后让自动方案覆盖。
  const storedFramePlan = (value: unknown): VideoFramePlan | undefined => {
    if (value === undefined) return undefined;
    const plan = readVideoFramePlan(value);
    if (!plan) malformedFramePlan = true;
    return plan;
  };
  let defaults: TargetVideoDefaults | undefined;
  try {
    const result = await context.canvas.call({
      name: "nodeTools",
      args: { nodeId: targetNodeId, name: "node:getConfig", args: {} },
    }, signal) as { config?: Record<string, unknown> };
    const config = result?.config;
    if (config && typeof config === "object") {
      const mode = parseStoredMode(config.mode);
      const framePlan = storedFramePlan(config.framePlan);
      defaults = {
        ...(typeof config.providerId === "string" && config.providerId ? { providerId: config.providerId } : {}),
        ...(typeof config.modelId === "string" && config.modelId ? { modelId: config.modelId } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(typeof config.duration === "number" ? { duration: config.duration } : {}),
        ...(typeof config.resolution === "string" && config.resolution ? { resolution: config.resolution } : {}),
        ...(typeof config.ratio === "string" && config.ratio ? { ratio: config.ratio } : {}),
        ...(typeof config.generateAudio === "boolean" ? { generateAudio: config.generateAudio } : {}),
        ...(framePlan ? { framePlan } : {}),
        ...(config.framePlanPending === true ? { framePlanPending: true } : {}),
      };
    }
  } catch {
    // 目标节点可能尚未加载或不是视频生成节点；回退读取持久化 data，仍不阻断生成。
  }
  if (!defaults) {
    try {
      const result = await context.canvas.call({
        name: "getCanvasNodes",
        args: { nodeIds: [targetNodeId], fields: ["data"] },
      }, signal) as { nodes?: { data?: Record<string, unknown> }[] };
      const data = result.nodes?.[0]?.data;
      if (data) {
        let providerId: string | undefined;
        let modelId: string | undefined;
        if (typeof data.model === "string") {
          try {
            const parsed = JSON.parse(data.model) as unknown;
            if (Array.isArray(parsed) && parsed.length === 2 && parsed.every(item => typeof item === "string")) {
              [providerId, modelId] = parsed as [string, string];
            }
          } catch { /* older nodes may store provider/model in another shape */ }
        }
        const mode = parseStoredMode(data.mode);
        const framePlan = storedFramePlan(data.framePlan);
        defaults = {
          ...(providerId ? { providerId } : {}),
          ...(modelId ? { modelId } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(typeof data.duration === "number" ? { duration: data.duration } : {}),
          ...(typeof data.resolution === "string" && data.resolution ? { resolution: data.resolution } : {}),
          ...(typeof data.ratio === "string" && data.ratio ? { ratio: data.ratio } : {}),
          ...(typeof data.generateAudio === "boolean" ? { generateAudio: data.generateAudio } : {}),
          ...(framePlan ? { framePlan } : {}),
          ...(data.framePlanPending === true ? { framePlanPending: true } : {}),
        };
      }
    } catch {
      // 读取失败时按无配置处理。
    }
  }
  if (malformedFramePlan) {
    throw new Error("目标片段保存的首尾帧方案（framePlan）格式损坏，无法读取；请先重新保存有效的首尾帧方案，或重新选择策略后再生成视频；本次没有提交任务");
  }
  return defaults;
}

/**
 * 目标节点已用 setFirstFrame/连线绑定帧图片、本次请求却没有传任何帧或图片时，按节点入边顺序读取已绑定图片，
 * 交给 normalizeFrameMode 用与节点相同的规则映射成首帧/尾帧；显式传入的帧或图片始终优先。
 */
async function applyTargetBoundFrames(context: GenerationContext, input: PlanRequest) {
  if (!input.targetNodeId || !context.canvas) return undefined;
  if (input.firstFrame || input.lastFrame || input.images?.length) return undefined;
  if (typeof input.mode !== "string" || !["singleImage", "startEndRequired", "endFrameOptional", "startFrameOptional"].includes(input.mode)) return undefined;
  if (input.framePlan?.strategy === "none") return undefined;
  let sources: TextSource[];
  try {
    sources = await incomingSources(context.canvas, input.targetNodeId, context.signal);
  } catch (error) {
    if (error instanceof UpstreamTextNotFound) return undefined;
    throw error;
  }
  const ordered = orderIncomingSources(sources, await readReferenceOrder(context.canvas, input.targetNodeId, context.signal));
  const images: NonNullable<MediaGenerationRequest["images"]> = [];
  for (const source of ordered) {
    const result = await context.canvas.call({
      name: "getCanvasNodes",
      args: { nodeIds: [source.nodeId], fields: ["outputs"] },
    }, context.signal) as { nodes?: { outputs?: Record<string, { dataType?: unknown; value?: { url?: unknown; mimeType?: unknown } } | undefined> }[] };
    const output = result.nodes?.[0]?.outputs?.[source.handle];
    if (output?.dataType !== "IMAGE" || typeof output.value?.url !== "string" || !output.value.url) continue;
    images.push({ path: output.value.url, mimeType: typeof output.value.mimeType === "string" && output.value.mimeType ? output.value.mimeType : imageMimeType(output.value.url) });
  }
  // ACT: 与节点自身提交一致：帧模式只消费前一或两张图，多余连线不升级成参考图。
  const frames = images.slice(0, input.mode === "singleImage" ? 1 : 2);
  if (!frames.length) return undefined;
  input.images = frames;
  return `请求未传首尾帧，已读取目标节点 ${input.targetNodeId} 已绑定的帧图片（${frames.map(frame => frame.path).join("、")}），按节点模式 ${input.mode} 映射为首/尾帧`;
}

function applyTargetDefaults(input: PlanRequest, defaults: TargetVideoDefaults | undefined) {
  if (!defaults) return;
  if (defaults.framePlanPending) throw new Error("目标片段等待重新判断首尾帧方案，请先调用 node:setFramePlan 保存方案，再生成视频。");
  if (defaults.framePlan) input.framePlan = input.framePlan ? mergeVideoFramePlan(defaults.framePlan, input.framePlan) : defaults.framePlan;
  if (input.providerId === undefined && input.modelId === undefined && defaults.providerId && defaults.modelId) {
    input.providerId = defaults.providerId;
    input.modelId = defaults.modelId;
  }
  // ACT: 显式换到另一个 provider/model 时不再沿用目标节点的 mode，让 mode 按新模型能力重新推导。
  const sameModelAsTarget = input.providerId === defaults.providerId && input.modelId === defaults.modelId;
  const usesTargetModel = input.providerId === undefined && input.modelId === undefined;
  if (input.mode === undefined && defaults.mode !== undefined && (usesTargetModel || sameModelAsTarget)) input.mode = defaults.mode;
  if (input.duration === undefined && defaults.duration !== undefined) input.duration = defaults.duration;
  if (input.resolution === undefined && defaults.resolution !== undefined) input.resolution = defaults.resolution;
  if (input.ratio === undefined && defaults.ratio !== undefined) input.ratio = defaults.ratio;
  if (input.generateAudio === undefined && defaults.generateAudio !== undefined) input.generateAudio = defaults.generateAudio;
}


function requestMediaCounts(request: MediaGenerationRequest) {
  return {
    image: (request.images?.length ?? 0) + (request.firstFrame ? 1 : 0) + (request.lastFrame ? 1 : 0),
    video: request.videos?.length ?? 0,
    audio: request.audios?.length ?? 0,
  };
}

// ACT: 未传 mode 且带素材时不能静默交给供应商默认处理，否则首帧/参考图可能被忽略。
// 按目标模型的真实 mode 表唯一匹配；多个匹配必须让用户明确选择，而不是猜一个。
function frameSpecificModeMatches(mode: unknown, request: MediaGenerationRequest) {
  if (!frameConstrainedVideoMode(mode)) return false;
  if (request.images?.length || request.videos?.length || request.audios?.length) return false;
  if (mode === "singleImage") return !!request.firstFrame && !request.lastFrame;
  if (mode === "startEndRequired") return !!request.firstFrame && !!request.lastFrame;
  if (mode === "endFrameOptional") return !!request.firstFrame;
  if (mode === "startFrameOptional") return !!request.lastFrame;
  return false;
}

function deriveModeFromModel(request: MediaGenerationRequest, models: MediaModel[]) {
  if (request.mode !== undefined) return;
  const model = models.find(item => item.type === "video" && item.providerId === request.providerId && item.modelId === request.modelId);
  if (!model) return;
  const modes = Array.isArray(model.mode) ? model.mode : [];
  const counts = requestMediaCounts(request);
  const total = counts.image + counts.video + counts.audio;
  if (!total) {
    if (modes.includes("text")) request.mode = "text";
    return;
  }
  if (!modes.length) {
    throw new Error(`未指定生成模式，模型 ${model.modelId} 也没有声明可用模式；请显式设置 mode，不能把素材交给供应商静默忽略`);
  }
  const candidates = modes.filter(mode => mediaModeMatches(mode, counts));
  if (!candidates.length) {
    throw new Error(`未指定生成模式，模型 ${model.modelId} 没有匹配当前素材（图片 ${counts.image}、视频 ${counts.video}、音频 ${counts.audio}）的模式；请显式设置 mode 或调整素材，不能静默丢素材`);
  }
  // ACT: 已有首帧/尾帧且没有其它普通素材时，按真实帧语义选单图/首尾帧模式，不能被同样匹配数量的普通数组参考模式抢走。
  const frameCandidates = request.firstFrame || request.lastFrame
    ? candidates.filter(mode => frameSpecificModeMatches(mode, request))
    : [];
  if (frameCandidates.length === 1) {
    request.mode = frameCandidates[0] as MediaGenerationRequest["mode"];
    return;
  }
  if (frameCandidates.length > 1) {
    throw new Error(`未指定生成模式，模型 ${model.modelId} 有多个匹配当前首尾帧条件的模式（${frameCandidates.map(mode => JSON.stringify(mode)).join("、")}）；请显式选择，不能猜一个导致素材被忽略`);
  }
  if (candidates.length > 1) {
    throw new Error(`未指定生成模式，模型 ${model.modelId} 有多个匹配当前素材的模式（${candidates.map(mode => JSON.stringify(mode)).join("、")}）；请显式选择，不能猜一个导致素材被忽略`);
  }
  request.mode = candidates[0] as MediaGenerationRequest["mode"];
}

function validateCameraEvidence(plan: ShotIr, evidence: ShotCameraEvidence[], notices: string[]) {
  const issues = checkShotCameraConsistency(plan, evidence);
  // ACT: 高置信明确冲突在提交前阻断；低置信自由文本提示只提示，不因模型自填 acceptCameraWarnings 而改变门禁。
  const errors = issues.filter(issue => issue.severity === "error");
  if (errors.length) throw new Error(`镜头一致性校验失败：${errors.map(issue => issue.message).join("；")}`);
  notices.push(...issues.filter(issue => issue.severity === "warning").map(issue => issue.message));
}

function ratioValue(token: string) {
  const match = /^(\d{1,4}):(\d{1,4})$/.exec(token.trim());
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || !width || !height) return undefined;
  return width / height;
}

function reducedRatio(width: number, height: number) {
  const gcd = (left: number, right: number): number => right ? gcd(right, left % right) : left;
  const divisor = gcd(Math.round(width), Math.round(height)) || 1;
  return `${Math.round(width) / divisor}:${Math.round(height) / divisor}`;
}

async function imageDimensions(context: GenerationContext, path: string) {
  if (!context.files) throw new Error("无人值守比例推断需要读取输入图片，但当前没有工作区文件能力");
  let bytes: Buffer;
  try {
    bytes = await context.files.readFile(path, true);
  } catch (error) {
    throw new Error(`无人值守未完成：无法读取输入图片 ${path}（${errorMessage(error)}），不能从文件名或 MIME 猜比例`);
  }
  try {
    const metadata = await new Bun.Image(bytes).metadata();
    const width = Number(metadata.width);
    const height = Number(metadata.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new Error("缺少宽高");
    return { width, height, value: width / height, token: reducedRatio(width, height) };
  } catch (error) {
    throw new Error(`无人值守未完成：输入图片 ${path} 无法解析真实宽高（${errorMessage(error)}），不会按文件名或模型默认值猜比例`);
  }
}

function sameAspect(left: number, right: number) {
  return Math.abs(left - right) <= 0.005;
}

/**
 * 无人值守视频比例优先级：显式请求（含用户/目标节点）→ 首帧真实比例 → 唯一/一致输入图片真实比例 → 无图 9:16。
 * ACT: 多图比例不一致且没有首帧时无法证明主参考，直接未完成，不按数组下标或上传顺序猜。
 */
async function applyUnattendedVideoRatio(
  context: GenerationContext,
  submission: ModelRequest,
  notices: string[],
  /** ACT: 比例依据必须在自动补入角色正面图之前捕获，避免把角色正面图比例误当镜头画幅；模型解析仍发生在完整素材之后。 */
  materials?: { firstFrame?: MediaReference; images?: MediaReference[] },
) {
  if (!context.question?.unattended || submission.ratio) return;
  let basis: { label: string; value: number; token: string; width?: number; height?: number } | undefined;
  const basisFirstFrame = materials ? materials.firstFrame : submission.firstFrame;
  const basisImages = materials ? materials.images ?? [] : submission.images ?? [];
  if (basisFirstFrame?.path) {
    const image = await imageDimensions(context, basisFirstFrame.path);
    basis = { label: `首帧 ${image.width}×${image.height}`, value: image.value, token: image.token, width: image.width, height: image.height };
  } else {
    const images = basisImages.filter(image => typeof image?.path === "string" && image.path);
    const measured = [];
    for (const image of images) measured.push({ path: image.path, ...await imageDimensions(context, image.path) });
    const distinct = new Set(measured.map(image => image.token));
    if (distinct.size > 1) {
      throw new Error(`无人值守未完成：多张输入图片比例不一致（${measured.map(image => `${image.path} ${image.width}×${image.height}`).join("；")}），且没有唯一首帧或当前镜头关键帧可以证明主参考；不会按数组下标、上传顺序或文件名猜比例，也不提交本次视频`);
    }
    if (measured.length) {
      const image = measured[0]!;
      basis = { label: `输入图片 ${image.width}×${image.height}`, value: image.value, token: image.token, width: image.width, height: image.height };
    }
  }
  const targetValue = basis?.value ?? 9 / 16;
  const targetPortrait = targetValue < 0.995;
  const targetLandscape = targetValue > 1.005;
  const model = context.models.find(item => item.type === "video" && item.providerId === submission.providerId && item.modelId === submission.modelId);
  const declared = (model?.ratios ?? []).filter(token => ratioValue(token) !== undefined);
  if (!declared.length) {
    throw new Error(`无人值守未完成：目标模型 ${submission.providerId}/${submission.modelId} 未声明可核验的视频比例，无法证明支持${targetPortrait ? "竖屏" : targetLandscape ? "横屏" : "方屏"}；不会静默改成其它画幅`);
  }
  const candidates = declared.filter(token => {
    const value = ratioValue(token)!;
    if (targetPortrait) return value < 0.995;
    if (targetLandscape) return value > 1.005;
    return Math.abs(value - 1) <= 0.005;
  });
  if (!candidates.length) {
    throw new Error(`无人值守未完成：目标模型 ${submission.providerId}/${submission.modelId} 不支持与输入一致的${targetPortrait ? "竖屏" : targetLandscape ? "横屏" : "方屏"}比例（可选：${declared.join("、")}）；不会静默改画幅，也不会自动重新付费生成`);
  }
  const exact = candidates.find(token => sameAspect(ratioValue(token)!, targetValue));
  const chosen = exact ?? [...candidates].sort((left, right) => Math.abs(ratioValue(left)! - targetValue) - Math.abs(ratioValue(right)! - targetValue))[0]!;
  submission.ratio = chosen;
  const source = basis?.label ?? "无输入图片";
  const defaultValue = !basis && chosen !== "9:16" ? `；模型不支持 9:16，已选择数值最接近的竖屏比例 ${chosen}，未改横屏` : "";
  notices.push(`无人值守已自动选择视频比例 ${chosen}（请求比例 ${chosen}；依据：${source}${basis ? `，真实宽高比 ${basis.token}` : "，默认竖屏 9:16"}${defaultValue}）。供应商实际输出宽高与最终导出宽高分别核验，不以请求字段代替。`);
}

function matchingReferenceMode(request: MediaGenerationRequest, models: MediaModel[]) {
  const model = models.find(item => item.type === "video" && item.providerId === request.providerId && item.modelId === request.modelId);
  const counts = requestMediaCounts(request);
  const candidates = (Array.isArray(model?.mode) ? model.mode : [])
    .filter(mode => Array.isArray(mode) && mediaModeMatches(mode, counts)) as MediaGenerationRequest["mode"][];
  if (candidates.length > 1) {
    throw new Error(`模型 ${model?.modelId ?? request.modelId} 有多个匹配当前素材的参考模式（${candidates.map(mode => JSON.stringify(mode)).join("、")}）；请显式设置 mode，不能按自动绑定结果猜一个`);
  }
  return candidates[0];
}

function missingNarrativeReference(detail: string) {
  return new Error(`人物镜头缺少角色参考，无法证明身份：${detail}；本次没有创建任何付费媒体任务`);
}

/**
 * narrativeShot 人物镜头禁止零参考提交：
 * 没有显式 images/referenceOrder/分镜引用时按主体顺序绑定 active 角色锚点；既无显式参考也无可用锚点时直接阻断。
 * 显式参考、分镜引用与首尾帧模式优先保留，不用锚点覆盖调用方已经声明过的素材策略。
 */
async function bindNarrativeCharacterReferences(
  context: GenerationContext,
  plan: ShotIr,
  request: ModelRequest,
  storyboardReferenceCount: number,
  notices: string[],
  subjectAnchors: SubjectAnchor[] = [],
  options: { deferMode?: boolean } = {},
) {
  if (!plan.subject.length) return;
  // ACT: 只认显式 referenceOrder.subjectId 或 active 角色锚点；显式场景图/产品图没有身份依据时不得顶替人物参考。
  const explicitlyBound = new Set<string>();
  for (const reference of request.referenceOrder ?? []) {
    if (reference.type !== "image" || !reference.subjectId) continue;
    explicitlyBound.add(subjectByStableId(plan.subject, reference.subjectId).id);
  }
  const missing = plan.subject.filter(subject => !explicitlyBound.has(subject.id));
  const frameMode = frameConstrainedVideoMode(request.mode);
  // ACT: provider/model 尚未解析时，带首尾帧的请求先按帧模式候选处理，等模型能力确认后再决定；
  // 不能在看到模型前就把角色正面图塞进普通 images，导致首帧语义被改写。
  const pendingFrameMode = frameMode || (options.deferMode === true && frameBindingMode(request));
  if (pendingFrameMode) {
    if (!frameMode) return;
    // ACT: 首尾帧模式的身份由首帧/尾帧自身承担；不能把角色正面图自动塞进 images 再被归一化成首帧。
    if (referenceCount(request) === 0) throw missingNarrativeReference("当前首尾帧模式没有提供任何首帧/尾帧图片，无法证明人物身份；请先提供已继承当前角色锚点的首帧或在片段上选择支持参考图的模式");
    const selected = typeof request.mode === "string" ? request.mode : "";
    if (selected === "singleImage" && !request.firstFrame) throw new Error("singleImage 模式需要提供首帧，不能用角色正面图或普通参考图代替；本次没有提交视频任务");
    if (selected === "startEndRequired" && (!request.firstFrame || !request.lastFrame)) throw new Error("startEndRequired 模式需要同时提供首帧与尾帧；缺少任何一帧都会在提交前阻断，本次没有提交视频任务");
    if (selected === "endFrameOptional" && !request.firstFrame) throw new Error("endFrameOptional 模式必须提供首帧；尾帧可选，本次没有提交视频任务");
    if (selected === "startFrameOptional" && !request.lastFrame) throw new Error("startFrameOptional 模式必须提供尾帧；首帧可选，本次没有提交视频任务");
    if (storyboardReferenceCount === 0 && missing.length && context.question?.unattended) {
      throw missingNarrativeReference(`${missing.map(subject => subject.name).join("、")} 没有在 referenceOrder 中声明身份，首尾帧模式也不会自动追加角色参考图`);
    }
    return;
  }
  if (missing.length) {
    if (!context.canvas || !context.files) {
      throw missingNarrativeReference("需要读取 active 角色锚点，但当前对话没有连接画布或工作区；请打开画布并先按稳定 characterId 建立并采用对应角色正面图，或显式传 images/referenceOrder");
    }
    const bound = await bindCharacterReferences(context, { subject: missing }, request.images, notices);
    if (bound.unmatched.length) {
      throw missingNarrativeReference(`${bound.unmatched.join("、")} 没有可用的 active 角色锚点；请先按稳定 characterId 建立并采用对应角色正面图，或通过分镜/显式参考绑定角色图片（不按名称或路径猜）`);
    }
    if (!bound.images?.length) throw missingNarrativeReference("没有可用的 active 角色锚点图片");
    request.images = bound.images;
    request.referenceOrder = mergeCharacterReferenceOrders(request.referenceOrder, bound.referenceOrder, request.images, request.videos, request.audios);
    for (const anchor of bound.subjectAnchors) addSubjectAnchor(subjectAnchors, anchor);
  }
  if (referenceCount(request) === 0) {
    throw missingNarrativeReference("referenceOrder 或分镜引用没有指向任何实际图片/首帧素材，请补充显式参考图片");
  }
  // ACT: 只有未提供 mode 才自动选择参考模式；显式 mode=text 必须保留并由能力校验报模式与素材冲突。
  if (!options.deferMode && request.mode === undefined) {
    const referenceMode = matchingReferenceMode(request, context.models);
    if (!referenceMode) {
      throw new Error(`人物镜头无法绑定角色参考：目标模型 ${request.providerId}/${request.modelId} 没有匹配 ${request.images?.length ?? 0} 张参考图/参考视频的参考模式；请改用支持图片参考的视频模型或显式设置 mode；本次没有创建任何付费媒体任务`);
    }
    request.mode = referenceMode;
    notices.push(`已按完整素材自动改用参考模式 ${JSON.stringify(referenceMode)}`);
  }
}

/**
 * provider/model 延后到完整素材解析之后时，再按真实模型能力选择剧情镜头的模式。
 * 首尾帧条件优先保留帧语义；普通人物镜头只能选择覆盖全部参考素材的引用模式，不能把锚点偷换成首帧。
 */
function selectNarrativeModeAfterModel(context: GenerationContext, request: ModelRequest, notices: string[]) {
  if (request.mode === undefined && (request.firstFrame || request.lastFrame)) {
    deriveModeFromModel(request, context.models);
    normalizeFrameMode(request);
    if (frameConstrainedVideoMode(request.mode)) return;
  }
  // ACT: 显式 text 不是“未提供 mode”：保留用户选择，含素材时由 capabilityErrors 报冲突，不静默改写。
  if (request.mode === undefined) {
    const referenceMode = matchingReferenceMode(request, context.models);
    if (!referenceMode) {
      throw new Error(`人物镜头无法绑定角色参考：目标模型 ${request.providerId}/${request.modelId} 没有匹配 ${request.images?.length ?? 0} 张参考图/参考视频的参考模式；请改用支持图片参考的视频模型或显式设置 mode；本次没有创建任何付费媒体任务`);
    }
    request.mode = referenceMode;
    notices.push(`已按完整素材自动改用参考模式 ${JSON.stringify(referenceMode)}`);
  }
}

/**
 * 把新增角色锚点并入现有引用顺序：保留调用方/分镜的图片、视频、文本和首尾帧顺序，
 * 只补新图片槽位与缺失的 subjectId；同一槽位被声明给两个主体时直接阻断。
 */
function mergeCharacterReferenceOrders(
  existing: VideoReference[] | undefined,
  bound: VideoReference[],
  images: MediaReference[] | undefined,
  videos?: MediaReference[],
  audios?: MediaReference[],
): VideoReference[] {
  if (!existing?.length) {
    return [
      ...bound,
      ...(videos ?? []).map((_, index) => ({ type: "video" as const, index })),
      ...(audios ?? []).map((_, index) => ({ type: "audio" as const, index })),
    ];
  }
  const boundSubject = new Map<number, string>();
  for (const reference of bound) if (reference.type === "image" && reference.subjectId) boundSubject.set(reference.index, reference.subjectId);
  const merged: VideoReference[] = existing.map((reference, position) => {
    if (reference.type !== "image") return reference;
    if (!images?.[reference.index]) throw new Error(`referenceOrder[${position}].index 指向不存在的图片槽位 ${reference.index + 1}；不能继续提交`);
    const subjectId = boundSubject.get(reference.index);
    if (reference.subjectId && subjectId && reference.subjectId !== subjectId) {
      throw new Error(`参考图槽位 ${reference.index + 1} 已绑定主体 ${reference.subjectId}，与角色锚点确定的 ${subjectId} 冲突；不会静默采用其中一份`);
    }
    return subjectId && reference.subjectId !== subjectId ? { ...reference, subjectId } : reference;
  });
  for (const reference of bound) {
    if (reference.type !== "image") continue;
    if (merged.some(item => item.type === "image" && item.index === reference.index)) continue;
    merged.push(reference);
  }
  return merged;
}

/** 删除参考图后只重排图片槽位，其他引用保持原来的存在性校验，避免后续编号错位。 */
function remapImageReferenceOrder(order: VideoReference[] | undefined, oldToNew: ReadonlyMap<number, number>): VideoReference[] | undefined {
  if (!order) return order;
  return order.flatMap(reference => {
    if (reference.type !== "image") return [reference];
    const next = oldToNew.get(reference.index);
    return next === undefined ? [] : [{ ...reference, index: next }];
  });
}

/**
 * ACT: 首帧由一份 ShotIR 生成时会连同计划一起保存；视频生成省略 shotPlan 时直接复用那一份，
 * 避免让主 Agent 凭记忆重写第二份计划，也避免首帧与视频初始状态漂移。
 */
async function storedShotPlanForFrame(context: GenerationContext, framePath: string, requestedShotId?: string) {
  if (!context.canvas) return undefined;
  const projections = await readNodeProjections(context, await allCanvasNodeIds(context), ["versions"]);
  const matches = [...projections].filter(([, node]) => Object.values(node.outputs ?? {}).some(output => {
    const url = (output?.value as { url?: unknown } | undefined)?.url;
    return typeof url === "string" && sameWorkspacePath(url, framePath);
  }));
  if (!matches.length) return undefined;
  // ACT: 同一张首帧图可能同时挂在生成节点、角色锚点或副本上；逐节点核对当前 active 版本保存的计划，
  // 不因节点数量多于一个就放弃复用，也不能从已切到其他图片的 active 版本里借用旧计划。
  const plans: { nodeId: string; plan: ShotIr }[] = [];
  let shotMismatch = "";
  for (const [nodeId] of matches) {
    const versions = await readCanvasVersions(context, nodeId);
    if (versions.incomplete) continue;
    for (const version of versions.versions) {
      if (version.state !== "active") continue;
      const mediaUrl = typeof version.media?.url === "string" ? version.media.url : undefined;
      if (mediaUrl && !sameWorkspacePath(mediaUrl, framePath)) continue;
      const raw = (version.params as { shotPlan?: unknown } | undefined)?.shotPlan;
      if (raw === undefined) continue;
      const plan = validateShotIr(raw).value;
      if (!plan) continue;
      if (requestedShotId && plan.shotId && plan.shotId !== requestedShotId) {
        shotMismatch ||= `首帧 ${framePath} 保存的镜头计划属于 ${plan.shotId}，不是本次镜头 ${requestedShotId}；请改用对应镜头的首帧，或显式提交本次 shotPlan，本次没有提交视频任务`;
        continue;
      }
      plans.push({ nodeId, plan });
    }
  }
  if (!plans.length) {
    if (shotMismatch) throw new Error(shotMismatch);
    return undefined;
  }
  const unique = new Map<string, { nodeId: string; plan: ShotIr }>();
  for (const entry of plans) if (!unique.has(contentContractHash(entry.plan))) unique.set(contentContractHash(entry.plan), entry);
  if (unique.size > 1) {
    throw new Error(`首帧 ${framePath} 在多个画布节点上对应不同的 ShotIR 计划（${[...unique.values()].map(item => item.nodeId).join("、")}）；无法确定应复用哪一份，请显式提交本次 shotPlan，本次没有提交视频任务`);
  }
  const chosen = [...unique.values()][0]!;
  return { nodeId: chosen.nodeId, plan: chosen.plan };
}

async function prepareVideo(context: GenerationContext, input: PlanRequest, media: { resolveRequest(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio"): Promise<ModelRequest> }): Promise<PreparedGeneration> {
  const purpose = input.purpose ?? "narrativeShot";
  // ACT: 无人值守提问卡的默认比例只是预选，不能冒充用户明确比例；删除后继续走目标节点/真实参考图/9:16 的原优先级。
  const autoAnsweredRatio = input.ratio !== undefined && context.question?.isAutoChoiceValue?.(input.ratio) === true;
  if (autoAnsweredRatio) delete input.ratio;
  // ACT: 先继承目标节点的当前配置，再归一化单图模式；否则 singleImage 会在继承 mode 之前被跳过。
  const targetDefaults = await readTargetVideoDefaults(context, input.targetNodeId, context.signal);
  if (input.framePlan?.source === "manual" && targetDefaults?.framePlan?.source !== "manual") {
    throw new Error("未读取到目标片段保存的手动首尾帧方案；AI 规划请使用 source:auto，不能将自动选择标为手动覆盖。");
  }
  applyTargetDefaults(input, targetDefaults);
  const boundFrameNotice = await applyTargetBoundFrames(context, input);
  normalizeFrameMode(input);
  // ACT: 通用资产只走模型能力、参数与引用校验，不进入 ShotIR/A9/剧情镜头审阅。
  if (purpose === "asset") {
    const submission = { ...input, purpose } as PlanRequest & ModelRequest;
    delete submission.shotPlan;
    delete submission.imagePlan;
    delete submission.upstreamText;
    delete submission.targetNodeId;
    delete submission.acceptCameraWarnings;
    delete submission.subjectAnchors;
    delete submission.subjectIds;
    // ACT: 先归一化首尾帧字段再解析模型，让模型能力匹配看到真实首帧/尾帧；asset 同样不能无来源使用帧。
    normalizeFrameMode(submission);
    // ACT: 不带 referenceOrder 时自动映射必须覆盖 images/videos/audios 全部素材，不能只枚举图片。
    ensureAutomaticReferenceOrder(submission);
    await assertSingleFrontCharacterReferences(context, submission.images);
    const request = await resolveModel(media, submission, "video", context.models);
    Object.assign(submission, request);
    normalizeGenerateAudio(context.models, submission);
    deriveModeFromModel(submission, context.models);
    normalizeFrameMode(submission);
    assertReferenceOrderMaterials(submission);
    validateVideoFrameRequest(submission);
    videoAdapterOf(context, submission);
    const notices = ["通用视频 asset：只校验模型能力、参数和引用；未执行 ShotIR、A9 或剧情镜头校验"];
    if (boundFrameNotice) notices.push(boundFrameNotice);
    if (autoAnsweredRatio) notices.push("无人值守提问卡中的比例只是预选，不作为用户明确比例；已按目标节点、真实参考图或默认 9:16 重新确定。");
    // ACT: 首帧/尾帧只需来自当前画布节点输出。
    if (submission.firstFrame?.path) {
      await assertFrameFromCanvas(context, { path: submission.firstFrame.path, label: "首帧" }, notices);
    }
    if (submission.lastFrame?.path) {
      await assertFrameFromCanvas(context, { path: submission.lastFrame.path, label: "尾帧" }, notices);
    }
    // ACT: asset 显式 subjectId 也必须在提交前落到当前 active 角色锚点版本，不能先付费再被审查以缺证据拒绝。
    const assetSubjectAnchors: SubjectAnchor[] = [];
    await recordAssetSubjectAnchorBindings(context, submission, assetSubjectAnchors);
    await applyUnattendedVideoRatio(context, submission, notices);
    const capabilities = capabilityErrors(context.models, "video", submission);
    if (capabilities.length) throw new Error(`目标模型能力不足：${capabilities.join("；")}`);
    if (!submission.prompt.trim()) throw new Error("通用 asset 视频需要真实 prompt；ShotIR 不参与 asset 正文");
    // ACT: asset 视频同样带角色锚点身份特征；正文仍是用户/模型提供的创作内容，不进入 ShotIR/A9 校验。
    const assetIdentityInstruction = await identityInstructionsForAnchors(context, assetSubjectAnchors);
    if (assetIdentityInstruction) submission.prompt = `${assetIdentityInstruction}\n${submission.prompt}`;
    attachSubjectEvidence(submission, undefined, assetSubjectAnchors);
    attachReferenceSources(submission, [], assetSubjectAnchors);
    const targetNodeId = input.targetNodeId;
    delete input.shotPlan;
    delete input.upstreamText;
    delete input.targetNodeId;
    return {
      request: submission as ModelRequest,
      ...(targetNodeId ? { targetNodeId } : {}),
      notices,
    };
  }
  let reusedFramePlan = false;
  if (input.shotPlan === undefined && input.firstFrame?.path) {
    const stored = await storedShotPlanForFrame(context, input.firstFrame.path, input.shotId);
    if (stored) {
      input.shotPlan = stored.plan;
      if (!input.shotId && stored.plan.shotId) input.shotId = stored.plan.shotId;
      reusedFramePlan = true;
    }
  }
  if (input.shotPlan === undefined) throw new Error("视频生成缺少 ShotIR 计划：请提交 shotPlan；若首帧由同一镜头 ShotIR 生成，可省略并自动复用；通用 asset 必须显式传 purpose=asset；手动节点不经过此门禁，不得声称已通过");
  // ACT: 先校验 ShotIR 取得合法计划；时长缺省时用计划时长补齐后再解析模型，
  // 让偏好/能力匹配看到真实时长，而不是带着 undefined 去匹配或在解析后才纠正。
  const preliminary = validateShotIr(input.shotPlan);
  const preliminaryErrors = preliminary.issues.filter(issue => issue.severity === "error");
  if (preliminaryErrors.length || !preliminary.value) throw new Error(`镜头计划未通过物理校验：${preliminaryErrors.map(issue => issue.message).join("；") || "计划结构无效"}`);
  const plan = preliminary.value;
  await assertSubjectIdentityConsistent(context, plan.subject);
  if (input.duration === undefined) input.duration = plan.timeline.durationSeconds;
  // ACT: 先收集显式参考、分镜引用与当前 active 角色锚点，再解析模型；resolveRequest/modelFits 必须看到真实素材。
  const submission = { ...input, prompt: input.prompt, purpose } as PlanRequest & ModelRequest;
  delete submission.shotPlan;
  delete submission.imagePlan;
  delete submission.upstreamText;
  delete submission.targetNodeId;
  delete submission.acceptCameraWarnings;
  delete submission.subjectAnchors;
  delete submission.subjectIds;
  // ACT: 先归一化已明确设置的首尾帧模式；mode 推导必须等分镜引用和角色锚点全部解析完成后进行，
  // 否则会先把“尚未绑定人物”的镜头误判成纯文本模式，之后加入参考图又无法匹配。
  normalizeFrameMode(submission);
  // ACT: referenceOrder 的 subjectId 先归一为稳定 subject.id，并校验唯一槽位/唯一真实素材；单条与批量共用。
  canonicalizeReferenceSubjects(plan.subject, submission);
  const bindingFrameMode = frameBindingMode(submission);
  const subjectAnchors: SubjectAnchor[] = [];
  // ACT: 素材确认后直接读取分镜引用节点的当前图片；调用方不必再手工复制 images/referenceOrder。
  // 用归一化后的 submission 作为素材基线，避免把已转成首尾帧的图片又加回普通参考数组。
  const notices: string[] = [];
  if (boundFrameNotice) notices.push(boundFrameNotice);
  if (autoAnsweredRatio) notices.push("无人值守提问卡中的比例只是预选，不作为用户明确比例；已按目标节点、真实参考图或默认 9:16 重新确定。");
  if (reusedFramePlan) notices.push("已复用首帧生成时保存的同一份 ShotIR；未重写视频计划。");
  const storyboardBinding = await applyStoryboardReferences(context, {
    ...submission,
    ...(input.targetNodeId ? { targetNodeId: input.targetNodeId } : {}),
    ...(input.shotId ? { shotId: input.shotId } : {}),
  }, plan.subject, notices, {
    props: plan.props?.map(prop => ({ name: prop.name })),
    ...(plan.environment ? { environment: { place: plan.environment.place } } : {}),
  });
  if (storyboardBinding) {
    // ACT: singleImage 只做首帧来源校验；归一化后的 firstFrame/images=[] 不得被分镜引用重新撑成多图。
    // 分镜没有引用素材时保留调用方显式 images/referenceOrder，不能把空绑定当成“移除全部参考”。
    if (!storyboardBinding.validationOnly && storyboardBinding.images) {
      submission.images = storyboardBinding.images;
      submission.referenceOrder = storyboardBinding.referenceOrder;
    }
  }
  recordStoryboardAnchorBindings(plan, storyboardBinding?.references ?? [], subjectAnchors);
  // ACT: 无人值守比例依据必须在自动补入角色正面图之前捕获，避免把角色正面图比例误当镜头画幅；最终选比例仍需等模型解析完成。
  const ratioMaterials = {
    ...(submission.firstFrame ? { firstFrame: submission.firstFrame } : {}),
    images: [...(submission.images ?? [])],
  };
  // ACT: 角色锚点自动绑定早于模型解析：让 resolveRequest/modelFits 看到真实参考数量与主体。
  if (purpose === "narrativeShot" && plan.subject.length) {
    await bindNarrativeCharacterReferences(context, plan, submission, storyboardBinding?.references.length ?? 0, notices, subjectAnchors, { deferMode: true });
  }
  // ACT: 分镜绑定与角色锚点补入后再次归一/校验身份映射，防止后补槽位绕过唯一素材与唯一主体约束。
  canonicalizeReferenceSubjects(plan.subject, submission);
  // ACT: 调用方省略 referenceOrder 时，按 images/videos/audios 各自下标补齐映射；显式顺序保持不变。
  ensureAutomaticReferenceOrder(submission);
  await assertSingleFrontCharacterReferences(context, submission.images);
  await recordMatchingAnchorBindings(context, plan, submission, subjectAnchors);
  // ACT: 完整素材解析完成后再解析模型，modelFits 才能看到真实素材；随后按真实模型能力推导 mode。
  const resolved = await resolveModel(media, submission, "video", context.models);
  Object.assign(submission, resolved);
  normalizeGenerateAudio(context.models, submission);
  if (plan.subject.length) selectNarrativeModeAfterModel(context, submission, notices);
  deriveModeFromModel(submission, context.models);
  normalizeFrameMode(submission);
  assertReferenceOrderMaterials(submission);
  // ACT: 首帧/尾帧先确认来自当前画布输出，再核对素材版本、镜头与内容合同是否过期。
  if (submission.firstFrame?.path || submission.lastFrame?.path) {
    const expectedFirstFrameImagePlan = submission.firstFrame?.path
      ? validateImagePlan(imagePlanFromShotIr(plan, 0)).value
      : undefined;
    const requestedShotId = submission.shotId ?? storyboardBinding?.shotId;
    if (submission.firstFrame?.path) {
      await assertFrameFromCanvas(context, { path: submission.firstFrame.path, label: "首帧" }, notices, {
        ...(requestedShotId ? { shotId: requestedShotId } : {}),
        references: storyboardBinding?.references ?? [],
        ...(expectedFirstFrameImagePlan ? { expectedFrameImagePlan: expectedFirstFrameImagePlan } : {}),
        allowContinuation: true,
        ...(submission.framePlan?.continuationFromShotId ? { continuationFromShotId: submission.framePlan.continuationFromShotId } : {}),
      });
    }
    if (submission.lastFrame?.path) {
      await assertFrameFromCanvas(context, { path: submission.lastFrame.path, label: "尾帧" }, notices, {
        ...(requestedShotId ? { shotId: requestedShotId } : {}),
        references: (storyboardBinding?.references ?? []).filter(reference => reference.role === "character"),
      });
    }
  }
  // ACT: 先在解析模型前捕获比例依据，这里只做真实宽高比推断与模型能力选择（不把自动补入的角色正面图算进比例）。
  await applyUnattendedVideoRatio(context, submission, notices, ratioMaterials);
  // ACT: 把本次实际使用的人物主体与当前 active 锚点快照写入内部请求，供制作记录与验收核对版本；不传给供应商。
  attachSubjectEvidence(submission, plan, subjectAnchors);
  attachReferenceSources(submission, storyboardBinding?.references ?? [], subjectAnchors);
  // ACT: 解析出真实模型后再按模型上限、参考数与时长为同一份计划补一次能力校验。
  const validation = validateShotIr(plan, {
    expectedDurationSeconds: submission.duration,
    referenceCount: referenceCount(submission),
    ...modelLimits(context.models, "video", submission),
  });
  const errors = validation.issues.filter(issue => issue.severity === "error");
  if (errors.length) throw new Error(`镜头计划未通过物理校验：${errors.map(issue => issue.message).join("；")}`);
  notices.push(...validation.issues.filter(issue => issue.severity === "warning").map(issue => issue.message));
  const capabilities = capabilityErrors(context.models, "video", submission);
  if (capabilities.length) throw new Error(`目标模型能力不足：${capabilities.join("；")}`);
  validateVideoFrameRequest(submission);
  const adapter = videoAdapterOf(context, submission);
  const subjectImageSlots = await bindSubjectImageSlots(context, plan, submission, adapter, notices);
  canonicalizeReferenceSubjects(plan.subject, submission);
  const slotNumbers = subjectImageSlots ?? [];
  const subjectSlots = slotNumbers.flatMap((slot, index) => {
    const subject = plan.subject[index];
    return subject ? [{ subjectId: subject.id, slot }] : [];
  });
  const materialVersions = await materialVersionsOf(context, storyboardBinding?.references);
  const signature: PromptSignature = {
    mode: modeKey(submission.mode), providerId: submission.providerId, modelId: submission.modelId,
    hasStartFrame: !!submission.firstFrame, hasLastFrame: !!submission.lastFrame,
    adapterPrompt: adapter.prompt, adapterRevision: adapter.revision,
    subjectImageSlots: slotNumbers, subjectSlots,
    materialIdentity: materialIdentityOf(submission, materialVersions),
  };
  let upstream: Awaited<ReturnType<typeof readAuthoritativeBody>> | undefined;
  let prompt: string;
  if (purpose === "narrativeShot") {
    // ACT: 同源正文校验必须使用最终提交的真实素材快照（含分镜引用与自动绑定），不是尚未补素材的原始入参。
    const upstreamRequest: PlanRequest = {
      ...submission,
      ...(input.upstreamText !== undefined ? { upstreamText: input.upstreamText } : {}),
      ...(input.targetNodeId ? { targetNodeId: input.targetNodeId } : {}),
    };
    upstream = await readAuthoritativeBody(context, upstreamRequest, plan, notices, signature);
    if (upstream?.shotIds.length === 1 && !submission.shotId) {
      submission.shotId = upstream.shotIds[0];
      Object.assign(input, { shotId: submission.shotId });
    }
    const framePrompt = await readFirstFramePrompt(context.canvas, submission.firstFrame?.path, context.signal);
    validateCameraEvidence(plan, [
      ...(framePrompt ? [{ source: "首帧提示词", text: framePrompt }] : []),
      ...(upstream ? [{ source: "上游 A9 正文", text: upstream.body }] : []),
      ...(submission.prompt.trim() ? [{ source: "提交的 prompt", text: submission.prompt }] : []),
    ], notices);
    if (upstream) {
      // ACT: 已通过同源校验的 A9 正文优先，但正式提交的真实参考必须按当前 adapter 补进 Reference binding。
      const merged = mergePromptSections(ensureReferenceBinding(upstream.body, submission, adapter), submission.prompt);
      prompt = merged.prompt;
      if (merged.appended) notices.push("提交的 prompt 含 A9 正文之外的补充，已并入最终 Prompt；实际提交、节点保存与版本 params、血缘使用同一份最终 Prompt");
    } else {
      const compiled = compileVideoPrompt(plan, submission.prompt, submission.providerId, submission.modelId, submission.mode, submission, adapter, subjectImageSlots);
      prompt = ensureReferenceBinding(compiled.prompt, submission, adapter);
      notices.push(...compiled.notices, "未使用上游同源正文，最终 Prompt 由 ShotIR 编译");
    }
  } else {
    // ACT: 产品镜头仍使用 ShotIR 的产品内容合同，但不读取剧情 A9；仍执行中立的首帧与镜头一致性检查。
    const framePrompt = await readFirstFramePrompt(context.canvas, submission.firstFrame?.path, context.signal);
    validateCameraEvidence(plan, [
      ...(framePrompt ? [{ source: "首帧提示词", text: framePrompt }] : []),
      ...(submission.prompt.trim() ? [{ source: "提交的 prompt", text: submission.prompt }] : []),
    ], notices);
    const compiled = compileVideoPrompt(plan, submission.prompt, submission.providerId, submission.modelId, submission.mode, submission, adapter, subjectImageSlots);
    prompt = ensureReferenceBinding(compiled.prompt, submission, adapter);
    notices.push(...compiled.notices, "产品镜头按 ShotIR 编译；未读取上游 A9，不要求剧情冲突或人物对白");
  }
  const identityInstructions = await identityInstructionsForAnchors(context, subjectAnchors);
  if (identityInstructions) prompt = `${identityInstructions}\n${prompt}`;
  prompt = ensureSubjectIdentityMapping(prompt, plan, submission, adapter);
  assertFinalPromptSlots(prompt, submission, subjectImageSlots ?? []);
  submission.prompt = prompt;
  const targetNodeId = input.targetNodeId;
  const storyboardConnection = targetNodeId && storyboardBinding?.storyboardNodeId && targetNodeId !== storyboardBinding.storyboardNodeId
    ? { targetNodeId, storyboardNodeId: storyboardBinding.storyboardNodeId }
    : undefined;
  delete input.shotPlan;
  delete input.upstreamText;
  delete input.targetNodeId;
  return {
    request: submission as ModelRequest,
    shotPlan: plan,
    ...(targetNodeId ? { targetNodeId } : {}),
    ...(storyboardConnection ? { storyboardConnection } : {}),
    ...(upstream?.sameSource ? { sameSource: upstream.sameSource } : {}),
    promptSource: {
      hasStartFrame: signature.hasStartFrame,
      hasLastFrame: signature.hasLastFrame,
      promptAdapter: signature.adapterPrompt,
      promptAdapterRevision: signature.adapterRevision,
      subjectImageSlots: signature.subjectImageSlots,
      subjectSlots: signature.subjectSlots,
      materialIdentity: signature.materialIdentity,
    },
    notices,
  };
}

function imageMimeType(path: string) {
  const extension = path.split(".").pop()?.toLowerCase();
  return extension === "jpg" || extension === "jpeg" ? "image/jpeg"
    : extension === "webp" ? "image/webp"
    : extension === "gif" ? "image/gif"
    : extension === "avif" ? "image/avif"
    : "image/png";
}

// ACT: product.authorization 里的 requestId 必须能对上一次真实 askUser 回答。
// 已经回答过的 requestId 由提问桥缓存复用，不会重复弹卡；没有记录时会真的询问用户，不能凭模型自填布尔值放行。
type ImageAuthorization = {
  plan: ImagePlan;
  /** 产品参考选择来自 auto 时的 run/控制代次；最终付费提交前必须复核，user 选择不带。 */
  autoAuthorization?: { unattendedRunId: string; unattendedControlRevision: number };
};

async function confirmImageAuthorization(context: GenerationContext, plan: ImagePlan): Promise<ImageAuthorization> {
  const product = plan.product;
  if (!product) return { plan };
  const authorization = product.authorization;
  if (!authorization) throw new Error(`品牌产品「${product.name}」缺少用户授权记录；请先用 askUser 确认参考或通用示意外观，并把 requestId 与选择写入 product.authorization`);
  if (!context.question) throw new Error(`品牌产品「${product.name}」需要 askUser 确认外观授权；当前对话无法发起提问，不能凭布尔值继续生成`);
  const hasReference = !!product.referencePath;
  // ACT: 同一 requestId 不能先后用于两种问题形态（choice/confirm），否则提问桥会以
  // ASK_USER_REQUEST_MISMATCH 拒绝第二次询问。每类问题用独立 id，并把实际 id 写回合同。
  const referenceRequestId = `${authorization.requestId}-reference`;
  const genericRequestId = `${authorization.requestId}-generic`;
  const ask = hasReference ? {
    title: "产品参考确认",
    question: `品牌产品「${product.name}」准备使用参考图 ${product.referencePath}。请确认这张图是否作为唯一外观依据。`,
    options: [
      { value: "reference", label: "使用这张参考图（推荐）", description: "按参考图锁定机身轮廓、屏幕比例、接口和支架位置；参考图会提交给图片模型。" },
      { value: "generic", label: "不使用参考图，接受通用示意外观", description: "参考图不提交给模型；按通用外观生成，不虚构型号、参数或功能。" },
    ],
    level: "choice" as const,
    requestId: referenceRequestId,
    // ACT: 推荐项与文案分离；无人值守只认结构化 defaultValue，不解析中文 label 里的「推荐」。
    defaultValue: "reference",
    timeoutBehavior: "skip" as const,
  } : {
    title: "产品外观确认",
    question: `品牌产品「${product.name}」没有已确认参考图。是否接受按通用示意外观生成？`,
    level: "confirm" as const,
    requestId: genericRequestId,
    impact: "仅按通用示意外观生成，不虚构型号、参数或功能；不会使用未确认参考图。",
    // ACT: 产品无参考图时接受通用示意外观是内容/阶段决定，不是付费放行；
    // 无人值守由服务端按当前控制代次自动确认并留痕，普通模式仍走用户确认。
    unattendedAllowed: true,
  };
  const answer = await context.question.ask(context.toolCallId ?? `imagePlan:${ask.requestId}`, ask, context.signal);
  // ACT: 无人值守的 defaultValue 自动选择也算服务端确认；普通用户的 by=user 口径不变。
  const resolution = answer.resolution;
  if (!resolution || resolution.answered !== true || (resolution.by !== "user" && resolution.by !== "auto")) {
    throw new Error(`产品外观授权未获用户明确确认（${answer.reason ?? "未回答"}）；不得继续生成`);
  }
  // ACT: auto 选择必须仍属于产生它的 run 与控制代次；关闭/重开无人值守或收到新输入后，
  // 旧选择不得继续写入合同或作为参考图提交。真实人工回答不受这条撤销逻辑影响。
  if (resolution.by === "auto" && !context.question.isAutoAnswerCurrent?.(resolution)) {
    throw new Error("产品外观授权来自已失效的无人值守自动选择（无人值守已关闭、控制代次已变化或 run 已切换）；不会使用该参考图继续生成，请重新确认产品外观后再提交");
  }
  const autoAuthorization = resolution.by === "auto"
    && resolution.unattendedRunId !== undefined && resolution.unattendedControlRevision !== undefined
    ? { unattendedRunId: resolution.unattendedRunId, unattendedControlRevision: resolution.unattendedControlRevision }
    : undefined;
  if (hasReference) {
    const selected = resolution.value;
    if (selected !== "reference" && selected !== "generic") throw new Error(`用户回答「${answer.answer}」不是有效的参考图确认；请重新询问并分别使用 reference、generic 两个选项值`);
    // ACT: 以用户实际回答为准归一化合同；authorization.value 只是提交前的意向，不能被模型自填值覆盖真实选择。
    const accepted: "reference" | "generic" = selected === "reference" ? "reference" : "generic";
    const useReference = accepted === "reference";
    // ACT: generic 必须真正删除 referencePath 键，不能写 undefined；落点 params 用 z.json() 校验，
    // 残留的 undefined 键会让整条写回失败，也会让未确认参考图继续留在合同与快照里。
    const nextProduct = {
      ...product,
      referenceConfirmed: useReference,
      genericLookAccepted: !useReference,
      authorization: { requestId: accepted === "reference" ? referenceRequestId : genericRequestId, value: accepted },
    };
    if (!useReference) delete nextProduct.referencePath;
    return { plan: { ...plan, product: nextProduct }, ...(autoAuthorization ? { autoAuthorization } : {}) };
  }
  if (answer.confirmed === true || resolution.value === "generic") {
    // ACT: 没有参考图时只允许通用示意外观；授权值同样按真实回答归一化。
    return {
      plan: { ...plan, product: { ...product, referenceConfirmed: false, genericLookAccepted: true, authorization: { ...authorization, requestId: genericRequestId, value: "generic" } } },
      ...(autoAuthorization ? { autoAuthorization } : {}),
    };
  }
  throw new Error("用户未确认接受通用示意外观；不得继续生成");
}

/**
 * ACT: 产品外观 auto 授权在准备阶段已用提问桥状态核对一次；真正调用供应商前用同一状态再核对一次，
 * 避免准备与提交之间关闭无人值守、控制换代或收到新输入后仍按旧授权付费。force 只影响缓存，不能跳过这里。
 */
function assertProductAuthorizationCurrent(context: GenerationContext, requests: MediaGenerationRequest[]) {
  for (const request of requests) {
    if (request.productAuthorizationRunId === undefined) continue;
    const current = context.question?.isAutoAnswerCurrent?.({
      answered: true, by: "auto", level: "choice",
      unattendedRunId: request.productAuthorizationRunId,
      ...(request.productAuthorizationControlRevision !== undefined ? { unattendedControlRevision: request.productAuthorizationControlRevision } : {}),
    });
    if (current) continue;
    throw new Error("产品外观授权来自已失效的无人值守自动选择（无人值守已关闭、控制代次已变化或 run 已切换）；本次没有提交供应商请求，请重新确认产品外观后再生成");
  }
}

async function prepareImage(context: GenerationContext, input: PlanRequest, media: { resolveRequest(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio"): Promise<ModelRequest> }): Promise<PreparedGeneration> {
  const purpose = input.purpose ?? "shotKeyframe";
  delete input.subjectAnchors;
  delete input.subjectIds;
  // ACT: 角色母版的身份必须落在真实角色库：编造的 characterId 或伪造的 id 字段不能开槽/计费。
  if (purpose === "characterMaster") {
    const characterId = input.characterId?.trim();
    if (!characterId) throw new Error("角色母版必须提供真实 characterId");
    if (input.view === undefined) input.view = "front";
    if (!isFrontCharacterView(input.view)) throw new Error("角色母版只生成单人正面图；请使用 view=front，不要生成侧面或背面视图");
    if (!context.files) throw new Error("角色母版需要工作区角色库，请打开画布或工作区后重试");
    let profile: { id?: unknown; name?: unknown };
    try {
      profile = JSON.parse((await context.files.readFile(`assets/characters/${characterId}/character.json`)).toString("utf8")) as { id?: unknown; name?: unknown };
    } catch {
      throw new Error(`角色库中找不到 characterId=${characterId} 的角色；请先创建/采用该角色，不能用编造的 id 生成母版`);
    }
    if (typeof profile.id !== "string" || profile.id !== characterId) {
      throw new Error(`角色库文件与请求的 characterId=${characterId} 不一致；不能把不同角色共用一个 ID 来复用槽位`);
    }
    // ACT: 同一 characterId 在画布上对应多个不同角色名时，角色库文件无法区分是谁；付费前拒绝，避免互相覆盖。
    if (context.canvas) {
      const histories = await readAnchorHistories(context).catch(() => []);
      const labels = new Set(histories
        .filter(history => history.characterId === characterId)
        .map(history => normalizedCharacterName(characterNameFromLabel(history.label) ?? history.label)));
      if (labels.size > 1) {
        throw new Error(`角色母版的 characterId=${characterId} 在画布上同时对应多个不同角色（${[...labels].join("、")}）；禁止共用 ID 生成母版，请先修正角色锚点`);
      }
    }
  }
  // ACT: 只有关键帧强制走 ImagePlan；asset / characterMaster 使用普通 Prompt，不要求已采用的角色正面图。
  let imagePlanInput = input.imagePlan;
  let sourceShot: ShotIr | undefined;
  if (purpose === "shotKeyframe" && imagePlanInput === undefined && input.shotPlan !== undefined) {
    const shot = validateShotIr(input.shotPlan);
    const shotErrors = shot.issues.filter(issue => issue.severity === "error");
    if (shotErrors.length || !shot.value) throw new Error(`图片合同无法从 ShotIR 派生：${shotErrors.map(issue => issue.message).join("；") || "ShotIR 结构无效"}`);
    sourceShot = shot.value;
    imagePlanInput = imagePlanFromShotIr(shot.value, 0);
  }
  if (purpose === "shotKeyframe" && imagePlanInput === undefined) {
    throw new Error("shotKeyframe 缺少 ImagePlan 客观合同：主体、站位、手部、道具、接触、光向与产品参考必须先在合同中写清；也可传入 shotPlan 从 t=0 拍派生。通用资产或角色母版请显式传 purpose=asset/characterMaster");
  }
  let plan: ImagePlan | undefined;
  let notices: string[] = [];
  let requestedReference: string | undefined;
  let productAutoAuthorization: ImageAuthorization["autoAuthorization"];
  if (imagePlanInput !== undefined) {
    const validation = validateImagePlan(imagePlanInput);
    const errors = validation.issues.filter(issue => issue.severity === "error");
    if (errors.length || !validation.value) throw new Error(`图片合同未通过校验：${errors.map(issue => issue.message).join("；") || "合同结构无效"}`);
    await assertSubjectIdentityConsistent(context, validation.value.subject);
    // ACT: 产品外观授权必须由真实 askUser 回答复核；布尔值只作为展示，不作为放行依据。
    requestedReference = validation.value.product?.referencePath;
    const authorization = await confirmImageAuthorization(context, validation.value);
    plan = authorization.plan;
    productAutoAuthorization = authorization.autoAuthorization;
    notices = validation.issues.filter(issue => issue.severity === "warning").map(issue => issue.message);
  }
  // ACT: 只有用户明确选择 reference 时，产品参考图才进入提交素材；generic 选择或未确认时不得继续使用未确认参考图。
  // 用新数组而不是 push 调用方的 images，避免修改原始请求；模型能力也按真实参考数匹配。
  const productReference = plan?.product?.referencePath;
  let requestInput = input;
  if (productReference) {
    if (!context.files) throw new Error("当前对话没有工作区，无法读取产品参考图");
    await context.files.access(productReference).catch(() => {
      throw new Error(`产品参考图 ${productReference} 不存在；请先提供官方产品图或已有确认资产，不要凭空写外观`);
    });
    const images = [...(input.images ?? [])];
    if (!images.some(image => image.path === productReference)) {
      images.push({ path: productReference, mimeType: imageMimeType(productReference) });
      notices.push(`已将产品参考图 ${productReference} 加入提交素材`);
    }
    requestInput = { ...input, images };
  } else if (requestedReference && input.images?.some(image => image.path === requestedReference)) {
    const oldToNew = new Map<number, number>();
    const images = input.images.filter((image, index) => {
      if (image.path === requestedReference) return false;
      oldToNew.set(index, oldToNew.size);
      return true;
    });
    requestInput = {
      ...input,
      images,
      ...(input.referenceOrder ? { referenceOrder: remapImageReferenceOrder(input.referenceOrder, oldToNew) } : {}),
    };
    notices.push(`按用户选择移除未确认的产品参考图 ${requestedReference}`);
  }
  // ACT: 产品参考来自 auto 时把授权代次随请求带到最终提交点；关闭无人值守或换代后不得继续提交。
  if (productAutoAuthorization) {
    requestInput = {
      ...requestInput,
      productAuthorizationRunId: productAutoAuthorization.unattendedRunId,
      productAuthorizationControlRevision: productAutoAuthorization.unattendedControlRevision,
    };
  }
  // ACT: 分镜确认的场景/道具/人物引用先转成真实参考图；人物身份仍由后续 bindCharacterReferences 统一校验。
  const subjectAnchors: SubjectAnchor[] = [];
  let storyboardReferences: readonly StoryboardRefNode[] = [];
  if (purpose === "shotKeyframe" && plan) {
    // ACT: 图片关键帧与视频共用同一套身份归一/唯一素材校验；显式 characterId 与 subject.id 证明同一人时不误报冲突。
    requestInput = {
      ...requestInput,
      ...(requestInput.referenceOrder ? { referenceOrder: requestInput.referenceOrder.map(reference => ({ ...reference })) } : {}),
    };
    // ACT: referenceOrder 的槽位必须在真实素材内；先校验再归一身份，错误直接带数组下标。
    assertReferenceOrderMaterials(requestInput);
    // ACT: 空主体也必须校验 referenceOrder.subjectId，避免未知人物身份绕过绑定进入付费快照。
    canonicalizeReferenceSubjects(plan.subject, requestInput);
    const storyboardBinding = await applyStoryboardReferences(context, requestInput, plan.subject, notices, {
      props: plan.props?.map(prop => ({ name: prop.name })),
      ...(plan.environment ? { environment: { place: plan.environment.place } } : {}),
    });
    storyboardReferences = storyboardBinding?.references ?? [];
    if (storyboardBinding?.images) {
      requestInput = {
        ...requestInput,
        images: storyboardBinding.images,
        referenceOrder: storyboardBinding.referenceOrder ?? requestInput.referenceOrder,
      };
    }
    recordStoryboardAnchorBindings(plan, storyboardBinding?.references ?? [], subjectAnchors);
  }
  // ACT: 人物参考准备必须在 resolveModel 之前：显式 images 与自动补入共用同一绑定路径，
  // 绑定后的真实参考数才参与模型能力匹配。
  let characterInstruction = "";
  if (purpose === "shotKeyframe" && plan?.subject.length) {
    // ACT: referenceOrder.subjectId 已明确人物来源时不再按当前锚点自动补绑，避免同图多锚点被另一个节点覆盖；
    // 显式来源由 recordMatchingAnchorBindings 统一核验当前 active 版本，这里只给未声明来源的主体补锚点。
    const explicitlyBound = new Set<string>();
    for (const reference of requestInput.referenceOrder ?? []) {
      if (reference.type === "image" && reference.subjectId) explicitlyBound.add(subjectByStableId(plan.subject, reference.subjectId).id);
    }
    const bindingSubjects = plan.subject.filter(subject => !explicitlyBound.has(subject.id));
    if (bindingSubjects.length) {
      const bound = await bindCharacterReferences(context, { subject: bindingSubjects }, requestInput.images, notices);
      requestInput = {
        ...requestInput,
        images: bound.images,
        referenceOrder: mergeCharacterReferenceOrders(requestInput.referenceOrder, bound.referenceOrder, bound.images, requestInput.videos, requestInput.audios),
      };
      characterInstruction = bound.identityInstruction;
      for (const anchor of bound.subjectAnchors) addSubjectAnchor(subjectAnchors, anchor);
      if (bound.unmatched.length) throw new Error(`人物关键帧缺少 active 角色正面图锚点：${bound.unmatched.join("、")}。请先按稳定 characterId 建立并采用对应角色正面图；无人物画面请把物件登记在 props，不要放进 subject`);
    }
    if (!requestInput.images?.length) throw new Error("人物关键帧的 images 参考数组不能为空：请先建立并采用 active 角色正面图，再生成关键帧");
  }
  if (purpose === "shotKeyframe" && plan?.subject.length) {
    await recordMatchingAnchorBindings(context, plan, requestInput, subjectAnchors);
    const anchorIdentity = await identityInstructionsForAnchors(context, subjectAnchors);
    if (anchorIdentity && !characterInstruction.includes(anchorIdentity)) characterInstruction = [characterInstruction, anchorIdentity].filter(Boolean).join("\n");
  }
  ensureAutomaticReferenceOrder(requestInput);
  assertReferenceOrderMaterials(requestInput);
  if (purpose === "shotKeyframe" && plan) canonicalizeReferenceSubjects(plan.subject, requestInput);
  const assetSubjectAnchors: SubjectAnchor[] = [];
  if (purpose !== "shotKeyframe") {
    await recordAssetSubjectAnchorBindings(context, requestInput, assetSubjectAnchors);
  }
  await assertSingleFrontCharacterReferences(context, requestInput.images);
  const request = await resolveModel(media, requestInput, "image", context.models);
  const imageModel = context.models.find(model => model.type === "image" && model.providerId === request.providerId && model.modelId === request.modelId);
  if (purpose === "shotKeyframe" && plan?.subject.length) {
    if (imageModel && textOnlyImageModel(imageModel)) throw new Error("人物关键帧必须有角色正面图参考，但目标图片模型只支持文生图；请改用支持参考图的图片模型。参考图不会自动移除，也不会降级为纯文本；如用户明确接受无人物画面，需先修改镜头计划并由用户确认后再生成");
  }
  const submission = { ...request } as PlanRequest & ModelRequest;
  delete submission.imagePlan;
  delete submission.shotPlan;
  attachSubjectEvidence(submission, plan, [...subjectAnchors, ...assetSubjectAnchors]);
  attachReferenceSources(submission, storyboardReferences, [...subjectAnchors, ...assetSubjectAnchors]);
  const capabilities = capabilityErrors(context.models, "image", submission);
  if (capabilities.length) throw new Error(`目标模型能力不足：${capabilities.join("；")}`);
  // ACT: 从 ShotIR 派生首帧时，景别/机位/光学/光质/色温/调色/微细节与首拍姿态必须进入图片正文，
  // 不能让 ImagePlan 只保留主体和手部而丢掉首帧的镜头与光线。补充仍参与冲突校验。
  const supplement = sourceShot
    ? mergePromptSections(formatFirstFrameStatic(sourceShot), submission.prompt).prompt
    : submission.prompt;
  if (plan) submission.prompt = compileImagePlan(plan, supplement);
  else if (!supplement.trim()) throw new Error(`${purpose === "characterMaster" ? "角色母版" : "通用资产"}图片需要真实 prompt；ImagePlan 不参与普通资产正文`);
  if (purpose === "characterMaster") {
    const requestedSheet = submission.prompt.replace(/(不要|禁止|无)[^。\n]{0,40}(三视图|四视图|多视图拼贴|角色设定板|角色参考板)[^。\n]*/g, "");
    if (/三视图|四视图|角色设定板|角色参考板/.test(requestedSheet)) {
      throw new Error("角色母版只生成单人正面图；请去掉三视图或多角度参考板要求后再生成；本次没有提交付费任务");
    }
    submission.prompt = `${submission.prompt}\n画面中只有一个角色，角色正对镜头，单人正面全身。不要同一人物重复出现、并排多个人物、角色设定板或多视图拼贴。`;
  }
  // ACT: 自动/显式绑定角色锚点时同步写入身份；文字只补参考图无法表达的约束，不重新描述已被参考图锁定的五官。
  if (characterInstruction) submission.prompt = `${characterInstruction}\n${submission.prompt}`;
  const assetIdentityInstruction = await identityInstructionsForAnchors(context, assetSubjectAnchors);
  if (assetIdentityInstruction) submission.prompt = `${assetIdentityInstruction}\n${submission.prompt}`;
  // ACT: 用户选择 generic 后，正文里不能再把已拒绝的参考图写成“唯一外观依据”；
  // 删掉 referencePath/images 只关了提交字段，自由文本仍能让供应商把它捡回来。
  if (!productReference && requestedReference && submission.prompt.includes(requestedReference)) {
    throw new Error(`用户已选择不使用参考图，但提交的补充仍引用 ${requestedReference}；请按用户已确认的 generic 选择从补充正文删除该引用后再生成，或请用户重新确认使用参考图`);
  }
  delete input.imagePlan;
  delete input.shotPlan;
  return {
    request: submission,
    // ACT: 保存生成首帧时的完整 ShotIR，视频生成可原样复用同一份计划，不必让主 Agent 重新编写。
    ...(sourceShot ? { shotPlan: sourceShot } : {}),
    ...(plan ? { imagePlan: plan, frameContentContractHash: imagePlanContentContractHash(plan, submission.prompt) } : {}),
    notices,
  };
}

async function prepareRequest(context: GenerationContext, mediaType: "image" | "video" | "audio", input: PlanRequest, media: { resolveRequest(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio"): Promise<ModelRequest> }): Promise<PreparedGeneration> {
  if (mediaType === "video") return prepareVideo(context, input, media);
  if (mediaType === "image") return prepareImage(context, input, media);
  const request = await resolveModel(media, input, mediaType, context.models);
  return { request, notices: [] };
}

const configSchema = z.strictObject({
  allowImage: z.boolean().default(true),
  allowVideo: z.boolean().default(true),
});

// ACT: 音频生成能力已移除；老用户 settings 里仍存着 allowAudio，strictObject 会直接抛 unrecognized_keys，
// 导致整个媒体工具加载失败。只剥离这个已下线的历史字段，其余未知字段仍按严格模式报错。
const retiredConfigKeys = ["allowAudio"];
function withoutRetiredConfig(config: Record<string, unknown>) {
  if (!retiredConfigKeys.some(key => Object.hasOwn(config, key))) return config;
  return Object.fromEntries(Object.entries(config).filter(([key]) => !retiredConfigKeys.includes(key)));
}

// ACT: 批量参数错误同时给出从 1 开始的行号和该条内字段路径，模型一次就能定位到出错的请求。
function formatBatchArgumentIssues(issues: readonly z.core.$ZodIssue[], schema: unknown) {
  return formatToolArgumentIssues(issues, schema).split("\n").map(line => {
    const match = /^requests\[(\d+)\](?:\.|：|$)/.exec(line);
    if (!match) return line;
    const relative = line.slice(match[0].length).replaceAll(`requests[${match[1]}].`, "");
    return `第 ${Number(match[1]) + 1} 条请求：${relative}`;
  }).join("\n");
}

// ACT: 批量请求直接复用单条工具 schema，模型调用前可见同一份字段约束与枚举，不再只暴露空对象外壳。
const batchGenerationSchema = z.discriminatedUnion("mediaType", [
  z.strictObject({ mediaType: z.literal("image"), requests: z.array(agentImageGenerationSchema).min(1).max(50).describe("图片请求数组，每条字段与 generateImage 完全一致") }),
  z.strictObject({ mediaType: z.literal("video"), requests: z.array(agentVideoGenerationSchema).min(1).max(50).describe("视频请求数组，每条字段与 generateVideo 完全一致；逐条按 purpose 决定 asset 普通视频或 ShotIR 镜头") }),
]);
// 批量预检先用只校验外层与行数的信封，再逐行做完整字段＋跨字段校验，避免某行无效联合中止后漏报其他行或本行的跨字段错误。
const batchEnvelopeSchema = z.discriminatedUnion("mediaType", [
  z.strictObject({ mediaType: z.literal("image"), requests: z.array(z.unknown()).min(1).max(50) }),
  z.strictObject({ mediaType: z.literal("video"), requests: z.array(z.unknown()).min(1).max(50) }),
]);

// ACT: 媒体产物快照保留编译后的 Prompt、真实模型参数与合同；同源元数据只进入提交快照和版本血缘，
// 不写回工具参数，避免严格 schema 下次解析时把内部字段当成非法入参。
function snapshotRequest(prepared: PreparedGeneration) {
  return {
    ...prepared.request,
    ...(prepared.shotPlan ? { shotPlan: prepared.shotPlan } : {}),
    ...(prepared.imagePlan ? { imagePlan: prepared.imagePlan } : {}),
    ...(prepared.targetNodeId ? { targetNodeId: prepared.targetNodeId } : {}),
  };
}

// ACT: 版本血缘/审计：details.request 除了最终 Prompt 与模型参数，还保留本次编译条件；
// 没有复用上游正文时 sameSource 不存在，但首帧条件、adapter 与角色槽位仍要进版本记录。
// 这些字段只描述“该版本当时如何编译”，acceptVersion 只恢复媒体节点真实消费的配置，不据此恢复上游同源状态。
function promptSourceFields(prepared: PreparedGeneration): Partial<PromptSourceMeta> {
  const source = prepared.promptSource;
  if (!source) return {};
  return {
    hasStartFrame: source.hasStartFrame,
    hasLastFrame: source.hasLastFrame,
    promptAdapter: source.promptAdapter,
    promptAdapterRevision: source.promptAdapterRevision,
    subjectImageSlots: source.subjectImageSlots,
    subjectSlots: source.subjectSlots,
    materialIdentity: source.materialIdentity,
  };
}

export default {
  validateConfig: config => configSchema.parse(withoutRetiredConfig(config)),
  createTools({ media, canvas, files, config, question }) {
    if (!media) return [];
    const permissions = configSchema.parse(withoutRetiredConfig(config));
    const generationTools = ([
      { name: "generateImage", mediaType: "image", enabled: permissions.allowImage, label: "生成图片", parameters: agentImageGenerationSchema, description: "生成资产、角色母版或当前片段关键帧。关键帧使用 ImagePlan 或 ShotIR 的初始状态；资产与角色母版不强制剧情合同。" },
      { name: "generateVideo", mediaType: "video", enabled: permissions.allowVideo, label: "生成视频", parameters: agentVideoGenerationSchema, description: "按有效帧策略、ShotIR 和真实素材生成当前片段。" },
    ] as const).filter(operation => operation.enabled);
    if (!generationTools.length) return [];
    const listTool: ToolDefinition = {
      name: "listMediaModels",
      label: "查询媒体模型",
      description: "获取当前可用模型及真实能力（模式、比例、时长、分辨率、参考上限）。不能猜模型 ID；preferred=true 表示用户已保存偏好。",
      parameters: z.toJSONSchema(listMediaModelsSchema, { io: "input", target: "draft-07" }),
      async execute(_id, params, signal) {
        listMediaModelsSchema.parse(params);
        signal?.throwIfAborted();
        // ACT: 模型级表单 rules 只服务节点 UI，对 Agent 是重复大字段；返回能力目录时剔除，降低每轮上下文占用。
        const result = (await media.listModels())
          .filter(model => generationTools.some(operation => operation.mediaType === model.type))
          .map(({ rules: _rules, ...model }) => model);
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      },
    };
    const batchTool: ToolDefinition = {
      name: "generateMediaBatch",
      label: "批量生成媒体",
      description: "批量提交生成请求；每条字段与对应单条工具一致（含 shotPlan.optics.focalLengthMm 仅支持 14/24/35/50/85/135 等约束）。",
      promptSnippet: "互不依赖且已获用户同批确认的同类型媒体用 generateMediaBatch 提交，整批一次确认。",
      parameters: z.toJSONSchema(batchGenerationSchema, { io: "input", target: "draft-07" }),
      prepareArguments(args: unknown) {
        const raw = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : undefined;
        const outer = batchEnvelopeSchema.safeParse(args);
        const mediaType = raw?.mediaType === "image" || raw?.mediaType === "video" ? raw.mediaType : undefined;
        const rows = mediaType && Array.isArray(raw?.requests) ? raw.requests as unknown[] : undefined;
        if (!outer.success && !rows?.length) throw new Error(formatBatchArgumentIssues(outer.error.issues, batchTool.parameters));
        const rowIssues: z.core.$ZodIssue[] = [];
        if (mediaType && rows) {
          for (const [index, request] of rows.entries()) {
            if (index >= 50) break;
            for (const issue of agentGenerationArgumentIssues(mediaType, request)) {
              rowIssues.push({ ...issue, path: ["requests", index, ...(issue.path ?? [])] });
            }
          }
        }
        const messages: string[] = [];
        if (!outer.success) messages.push(formatToolArgumentIssues(outer.error.issues, batchTool.parameters));
        if (rowIssues.length) {
          const requestSchema = mediaType === "image" ? agentImageGenerationSchema : agentVideoGenerationSchema;
          const schema = z.toJSONSchema(z.object({
            mediaType: z.enum(["image", "video"]),
            requests: z.array(requestSchema),
          }), { io: "input", target: "draft-07" });
          messages.push(formatBatchArgumentIssues(rowIssues, schema));
        }
        if (messages.length) throw new Error(messages.join("\n"));
        return args as never;
      },
      executionMode: "sequential",
      async execute(_id, params, signal) {
        signal?.throwIfAborted();
        const parsed = batchGenerationSchema.parse(params);
        if (!generationTools.some(operation => operation.mediaType === parsed.mediaType)) throw new Error("当前配置不允许生成该类型媒体");
        const models = await media.listModels().catch((): MediaModel[] => []);
        const context: GenerationContext = { canvas: withCanvasReadSnapshot(canvas, _id), files, models, signal, question, toolCallId: _id };
        const prepared: PreparedGeneration[] = [];
        const batchNotices: string[] = [];
        for (const [index, item] of parsed.requests.entries()) {
          try {
            const validated = parsed.mediaType === "video"
              ? agentVideoGenerationSchema.parse(item)
              : agentImageGenerationSchema.parse(item);
            const result = await prepareRequest(context, parsed.mediaType, validated as PlanRequest, media);
            prepared.push(result);
            batchNotices.push(...result.notices.map(notice => `第 ${index + 1} 条：${notice}`));
          } catch (error) {
            throw new Error(`第 ${index + 1} 条请求：${errorMessage(error)}；本批未提交任何媒体任务`);
          }
        }
        const submissionRequests = prepared.map(item => ({
          ...item.request,
          ...(item.targetNodeId ? { targetNodeId: item.targetNodeId } : {}),
        }));
        // ACT: 供应商提交前复核产品外观 auto 授权；准备链路与最终提交点使用同一提问桥代次判定。
        assertProductAuthorizationCurrent(context, submissionRequests);
        const output = await media.generateBatch(parsed.mediaType, submissionRequests, signal, { toolCallId: _id });
        // ACT: 工具结果必须是合法 JSON；给模型的下一步指令放在结构化 hint 字段，不拼接自然语言。
        if (output.blocked) return { content: [{ type: "text", text: JSON.stringify(output) }], details: output };
        // ACT: 分镜正文连线只在最终授权通过并成功生成后补齐，确认前和批量准备期间不修改画布。
        const delivered = output.results.flatMap(result => {
          if ("error" in result && result.error) return [];
          // ACT: 只有已真实成功并带产物的行才补分镜正文连线；pending 行尚未结束，不得提前补连线或宣称成功。
          if (!("assets" in result) || !result.assets?.length) return [];
          const item = prepared[result.index];
          return item ? [item] : [];
        });
        await applyStoryboardTextConnections(context, delivered, batchNotices);
        // ACT: 批量落点/血缘只认服务端真实提交快照；Prompt 使用服务端最终返回（可能已由 ContextIR 增强并锁定），
        // 绝不用本次准备链路的原始正文覆盖，也不从原始 args.requests 重建。
        const results = output.results.map(result => {
          const plan = prepared[result.index];
          const sourceFields = plan?.sameSource ? { ...plan.sameSource } : plan ? promptSourceFields(plan) : {};
          const request = result.request
            ? {
              ...result.request,
              ...("taskId" in result && typeof result.taskId === "string" ? { taskId: result.taskId } : {}),
              ...(plan?.shotPlan ? { shotPlan: plan.shotPlan } : {}),
              ...(plan?.imagePlan ? { imagePlan: plan.imagePlan } : {}),
              ...(plan?.frameContentContractHash ? { frameContentContractHash: plan.frameContentContractHash } : {}),
              ...(plan?.targetNodeId ? { targetNodeId: plan.targetNodeId } : {}),
              ...sourceFields,
            }
            : plan ? { ...snapshotRequest(plan), ...("taskId" in result && typeof result.taskId === "string" ? { taskId: result.taskId } : {}), ...sourceFields } : undefined;
          return { ...result, ...(request ? { request } : {}) };
        });
        const facts = results.map(item => "assets" in item && item.assets?.length
          ? { index: item.index, taskId: item.taskId, status: "succeeded", assets: item.assets, ...(item.cacheHit ? { cacheHit: true } : {}), ...(item.adjustments?.length ? { adjustments: item.adjustments } : {}) }
          : "pending" in item
            ? { index: item.index, taskId: item.taskId, status: "running", pending: true, ...(item.adjustments?.length ? { adjustments: item.adjustments } : {}) }
            : { index: item.index, status: "failed", error: item.error, ...(item.adjustments?.length ? { adjustments: item.adjustments } : {}) });
        return {
          content: [{ type: "text", text: JSON.stringify({ results: facts, ...(batchNotices.length ? { notices: batchNotices } : {}) }) }],
          details: { ...output, results },
        };
      },
    };
    return [listTool, ...generationTools.map<ToolDefinition>(operation => ({
      name: operation.name,
      label: operation.label,
      description: `${operation.description}${operation.name === "generateVideo" ? "同一镜头生成或重生成时传入 shotId；写回目标与 newNode 规则以工具回执为准。" : ""}`,
      promptSnippet: "生成前查询模型能力，复用当前工作区素材；按有效视频流程和真实回执继续。",
      parameters: z.toJSONSchema(operation.parameters, { io: "input", target: "draft-07" }),
      prepareArguments(args: unknown) {
        const issues = agentGenerationArgumentIssues(operation.mediaType, args);
        if (issues.length) throw new Error(formatToolArgumentIssues(issues, z.toJSONSchema(operation.parameters, { io: "input", target: "draft-07" })));
        return args as never;
      },
      executionMode: "sequential",
      async execute(_id, params, signal) {
        signal?.throwIfAborted();
        const input = operation.parameters.parse(params) as PlanRequest;
        const models = await media.listModels().catch((): MediaModel[] => []);
        const context: GenerationContext = { canvas: withCanvasReadSnapshot(canvas, _id), files, models, signal, question, toolCallId: _id };
        const prepared = await prepareRequest(context, operation.mediaType as "image" | "video" | "audio", input, media);
        const snapshot = snapshotRequest(prepared);
        // ACT: call.args 与工具参数是同一对象；回写真实快照后，画布落点/版本血缘看到的就是实际提交内容。
        Object.assign(params as Record<string, unknown>, snapshot);
        // ACT: prepareVideo 会从供应商请求里删除内部 targetNodeId，但服务端任务/落点仍需同一目标；
        // 显式目标必须随提交再次传入（服务端仍会校验），自动解析则在服务端按 shotId 完成。
        const serverRequest = { ...prepared.request, ...(prepared.targetNodeId ? { targetNodeId: prepared.targetNodeId } : {}) };
        // ACT: 供应商提交前复核产品外观 auto 授权；force 不得绕过授权与用户拒绝。
        assertProductAuthorizationCurrent(context, [serverRequest]);
        const outcome: MediaGenerationOutcome = await media[operation.name](serverRequest, signal, { toolCallId: _id });
        // ACT: 工具结果必须是合法 JSON；给模型的下一步指令放在结构化 hint 字段，不拼接自然语言。
        if ("blocked" in outcome) return { content: [{ type: "text", text: JSON.stringify(outcome) }], details: outcome };
        if ("pending" in outcome) {
          const facts = { taskId: outcome.taskId, status: "running" as const, pending: true, ...(outcome.adjustments?.length ? { adjustments: outcome.adjustments } : {}) };
          const pendingRequest = outcome.request
            ? {
              ...outcome.request,
              ...(prepared.shotPlan ? { shotPlan: prepared.shotPlan } : {}),
              ...(prepared.imagePlan ? { imagePlan: prepared.imagePlan } : {}),
              ...(prepared.frameContentContractHash ? { frameContentContractHash: prepared.frameContentContractHash } : {}),
              ...(prepared.targetNodeId ? { targetNodeId: prepared.targetNodeId } : {}),
              ...(prepared.sameSource ?? promptSourceFields(prepared)),
            }
            : snapshotRequest(prepared);
          return {
            content: [{ type: "text", text: JSON.stringify(facts) }],
            details: { ...facts, request: { ...pendingRequest, taskId: outcome.taskId }, ...(outcome.contextIr ? { contextIr: outcome.contextIr } : {}) },
          };
        }
        // ACT: 分镜正文连线只在最终授权通过并成功生成后补齐，确认前与生成失败时不产生画布副作用。
        await applyStoryboardTextConnections(context, [prepared], prepared.notices);
        // ACT: 服务端可能按能力收敛参数、执行 ContextIR 并锁定正文；节点保存与版本血缘必须使用服务端返回的
        // 同一份最终 resolved，不能再用本次准备链路的原始 prompt 覆盖增强后的正文。
        const sourceFields: Partial<SameSource & PromptSourceMeta> = prepared.sameSource ?? promptSourceFields(prepared);
        const submitted = {
          ...outcome.request,
          ...(prepared.shotPlan ? { shotPlan: prepared.shotPlan } : {}),
          ...(prepared.imagePlan ? { imagePlan: prepared.imagePlan } : {}),
          ...(prepared.frameContentContractHash ? { frameContentContractHash: prepared.frameContentContractHash } : {}),
          ...(prepared.targetNodeId ? { targetNodeId: prepared.targetNodeId } : {}),
          ...sourceFields,
        };
        // ACT: 同源元数据与内部 promptLocked 保留在 details.request 供落点/版本使用，但不回写工具参数。
        // hasStartFrame、adapter、角色槽位与 promptLocked 不属于请求 schema，不能污染 call.args。
        const {
          sourceVersion: _sourceVersion, shotPlanHash: _shotPlanHash, promptHash: _promptHash, hasStartFrame: _hasStartFrame,
          hasLastFrame: _hasLastFrame, materialIdentity: _materialIdentity,
          promptAdapter: _promptAdapter, promptAdapterRevision: _promptAdapterRevision,
          subjectImageSlots: _subjectImageSlots, subjectSlots: _subjectSlots, promptLocked: _promptLocked,
          subjectAnchors: _subjectAnchors, subjectIds: _subjectIds, frameContentContractHash: _frameContentContractHash,
          referenceSources: _referenceSources, ...toolArgs
        } = submitted;
        delete (toolArgs as Record<string, unknown>).targetBaseline;
        Object.assign(params as Record<string, unknown>, toolArgs);
        const shotId = typeof submitted.shotId === "string" ? submitted.shotId : prepared.request.shotId;
        const taggedResult = outcome.assets.map(asset => ({ ...asset, ...(shotId ? { shotId } : {}) }));
        const facts = {
          taskId: outcome.taskId,
          status: "succeeded" as const,
          assets: taggedResult,
          ...(outcome.cacheHit ? { cacheHit: true } : {}),
          ...(outcome.adjustments?.length ? { adjustments: outcome.adjustments } : {}),
        };
        return {
          content: [{ type: "text", text: JSON.stringify({ ...facts, ...(prepared.notices.length ? { notices: prepared.notices } : {}) }) }],
          details: { ...facts, assets: taggedResult, request: { ...submitted, taskId: outcome.taskId }, ...(outcome.contextIr ? { contextIr: outcome.contextIr } : {}) },
        };
      },
    })), batchTool];
  },
} satisfies ToolPlugin;
