import { z } from "zod";
import type { CanvasContext, GeneratedMedia, MediaAdapter, MediaGenerationOutcome, MediaModel, MediaPromptEnhancementReceipt, MediaReference, QuestionContext, ToolDefinition, ToolFiles, ToolPlugin, VideoReference } from "@easyvideogen/tools-scaffold/runtime";
import {
  checkShotCameraConsistency, compileImagePlan, compileShotPrompt, dialectCapabilities, dialectOfModel, finalPromptBody, finalPromptMarker,
  formatFirstFrameStatic, hashShotPlan, hashShotPrompt, imagePlanFromShotIr, mediaModeMatches, mergePromptSections, shotPromptSource, shotPromptSourceVersion,
  validateImagePlan, validateShotIr,
  type ImagePlan, type ShotCameraEvidence, type ShotIr, type ShotRef,
} from "@easyvideogen/node-shared/shot";
import { agentImageGenerationSchema, agentVideoGenerationSchema, listMediaModelsSchema, type MediaGenerationRequest } from "./runtime";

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
type SubjectSlot = { subjectId: string; slot: number };
type SameSource = {
  sourceVersion: typeof shotPromptSourceVersion;
  shotPlanHash: string;
  promptHash: string;
  mode: string;
  providerId: string;
  modelId: string;
  hasStartFrame: boolean;
  /** 编译正文时实际使用的版本化 adapter；升级后旧正文必须重新编译。 */
  promptAdapter: string;
  promptAdapterRevision: number;
  /** subject 顺序对应的真实 reference_image 槽位与身份映射；变化后旧正文不得复用。 */
  subjectImageSlots: number[];
  subjectSlots: SubjectSlot[];
};
type PromptSignature = {
  mode: string;
  providerId: string;
  modelId: string;
  hasStartFrame: boolean;
  adapterPrompt: string;
  adapterRevision: number;
  subjectImageSlots: number[];
  subjectSlots: SubjectSlot[];
};
type PromptSourceMeta = {
  hasStartFrame: boolean;
  promptAdapter: string;
  promptAdapterRevision: number;
  subjectImageSlots: number[];
  subjectSlots: SubjectSlot[];
};
type PreparedGeneration = {
  request: ModelRequest;
  shotPlan?: ShotIr;
  imagePlan?: ImagePlan;
  /** 仅用于工具后处理落点与版本血缘，不进入供应商请求。 */
  targetNodeId?: string;
  sameSource?: SameSource;
  /** 本次 Prompt 的真实编译条件；未复用上游同源正文时补进 details.request，作为版本 params 的血缘/审计元数据，不由 acceptVersion 恢复。 */
  promptSource?: PromptSourceMeta;
  notices: string[];
};

type CharacterAnchor = {
  name: string;
  path: string;
  mimeType: string;
  nodeId: string;
  characterId?: string;
  view?: string;
  /** character=有真实 characterId 与 active 版本；legacy=只有旧画布标签与输出图。 */
  source: "character" | "legacy";
  versionAt?: number;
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
      const hint = typeof request.mode === "string" && request.mode === "text" ? "text 模式必须零素材"
        : request.mode === "singleImage" ? "singleImage 需要恰好 1 张首帧图"
        : request.mode === "startEndRequired" ? "startEndRequired 需要首尾 2 张图"
        : request.mode === "endFrameOptional" ? "endFrameOptional 需要 1–2 张图且首帧必需"
        : request.mode === "startFrameOptional" ? "startFrameOptional 需要 1–2 张图，单图是尾帧"
        : "参考模式需要至少一项素材且不超过模型声明的数量上限";
      errors.push(`模式 ${JSON.stringify(request.mode)} 与素材组合不匹配（图片 ${counts.image}、视频 ${counts.video}、音频 ${counts.audio}）：${hint}；请调整模式或引用素材`);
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
    if (request.generateAudio === true && model.audio === false) errors.push("模型不支持原生音频，请关闭 generateAudio");
  }
  if (mediaType === "image") {
    if (request.size && model.imageSizes?.length && !sameTokenList(model.imageSizes, request.size)) errors.push(`模型不支持尺寸 ${request.size}，可选：${model.imageSizes.join("、")}`);
    if (request.ratio && model.imageRatios?.length && !sameTokenList(model.imageRatios, request.ratio)) errors.push(`模型不支持比例 ${request.ratio}，可选：${model.imageRatios.join("、")}`);
    if (textOnlyImageModel(model) && referenceCount(request) > 0) errors.push(`模型 ${model.modelId} 只有文生图模式，不能使用参考图；请移除参考图或改用支持参考的图片模型`);
  }
  return errors;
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

function characterNameFromLabel(label: string) {
  const match = /画面主体[：:]\s*([^（(\n|｜|]+)/.exec(label) ?? /^([^（(\n|｜|]{2,16})[｜|]?\s*角色/.exec(label);
  return match?.[1]?.trim();
}

function normalizedCharacterName(value: string) {
  return value.normalize("NFKC").replace(/\s+/g, "").trim().toLowerCase();
}

function sameWorkspacePath(left: string, right: string) {
  return left.replace(/^\//, "") === right.replace(/^\//, "");
}

function characterViewRank(view: string | undefined) {
  return view === "front" ? 0 : view === "side" ? 1 : view === "back" ? 2 : 3;
}

/**
 * 读取画布上无分镜归属（没有 shotId）的角色锚点图。
 * ACT: 新角色锚点以 data.characterId + active 版本为准；旧资产只在没有 characterId 时读取标签与输出图。
 * 同一角色多个视图节点时优先正面 active 版本，保证每个角色只绑定一个身份母版。
 */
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
  const characterNames = new Map<string, string | undefined>();
  for (let offset = 0; offset < ids.length; offset += 20) {
    const chunk = ids.slice(offset, offset + 20);
    const result = await canvas.call({
      name: "getCanvasNodes",
      args: {
        nodeIds: chunk,
        fields: ["label", "outputs", "data"],
        dataKeys: ["provenance", "easyvideogenStoryboard", "characterId", "view", "versions"],
      },
    }, context.signal) as { nodes?: {
      id?: unknown;
      label?: unknown;
      outputs?: Record<string, { dataType?: unknown; value?: unknown }>;
      data?: {
        provenance?: { shotId?: unknown };
        easyvideogenStoryboard?: { shotId?: unknown };
        characterId?: unknown;
        view?: unknown;
        versions?: { state?: unknown; createdAt?: unknown; media?: { url?: unknown; mimeType?: unknown } }[];
      };
    }[] };
    for (const node of result.nodes ?? []) {
      if (typeof node.id !== "string" || typeof node.label !== "string") continue;
      const shotId = node.data?.provenance?.shotId ?? node.data?.easyvideogenStoryboard?.shotId;
      if (typeof shotId === "string" && shotId.trim()) continue;
      const characterId = typeof node.data?.characterId === "string" && node.data.characterId.trim() ? node.data.characterId.trim() : undefined;
      if (characterId) {
        const active = node.data?.versions?.find(version => version.state === "active");
        const activeUrl = active?.media?.url;
        // ACT: characterId 存在但没有 active 版本表示母版尚未被采用，不能拿旧输出图冒充 active 锚点。
        if (typeof activeUrl !== "string" || !activeUrl) continue;
        if (!characterNames.has(characterId)) {
          let name: string | undefined;
          if (context.files) {
            try {
              const character = JSON.parse((await context.files.readFile(`assets/characters/${characterId}/character.json`)).toString("utf8")) as { name?: unknown };
              if (typeof character.name === "string" && character.name.trim()) name = character.name.trim();
            } catch {
              // ACT: 角色文件不可读时不能按标签猜身份；跳过该锚点，让关键帧在提交前报缺锚点。
            }
          }
          characterNames.set(characterId, name);
        }
        const name = characterNames.get(characterId);
        if (!name) continue;
        const versionAt = typeof active?.createdAt === "string" ? Date.parse(active.createdAt) : undefined;
        stable.push({
          name,
          nodeId: node.id,
          path: activeUrl,
          mimeType: typeof active?.media?.mimeType === "string" ? active.media.mimeType : imageMimeType(activeUrl),
          characterId,
          ...(typeof node.data?.view === "string" ? { view: node.data.view } : {}),
          source: "character",
          ...(versionAt !== undefined && Number.isFinite(versionAt) ? { versionAt } : {}),
        });
        continue;
      }
      const name = characterNameFromLabel(node.label);
      if (!name) continue;
      const image = Object.values(node.outputs ?? {}).find(output => output?.dataType === "IMAGE"
        && output.value && typeof output.value === "object"
        && typeof (output.value as { url?: unknown }).url === "string"
        && (output.value as { url: string }).url);
      if (!image) continue;
      const value = image.value as { url: string; mimeType?: unknown };
      const active = node.data?.versions?.find(version => version.state === "active");
      const versionAt = typeof active?.createdAt === "string" ? Date.parse(active.createdAt) : undefined;
      legacy.push({
        name,
        nodeId: node.id,
        path: value.url,
        mimeType: typeof value.mimeType === "string" ? value.mimeType : imageMimeType(value.url),
        source: "legacy",
        ...(versionAt !== undefined && Number.isFinite(versionAt) ? { versionAt } : {}),
      });
    }
  }
  const byCharacter = new Map<string, CharacterAnchor>();
  for (const anchor of stable.sort((left, right) => characterViewRank(left.view) - characterViewRank(right.view) || (right.versionAt ?? 0) - (left.versionAt ?? 0))) {
    if (anchor.characterId && !byCharacter.has(anchor.characterId)) byCharacter.set(anchor.characterId, anchor);
  }
  // ACT: 同一角色可能有多个旧候选；优先 assets/characters 下的正式三视图，其次版本更新的锚点。
  const byLegacyName = new Map<string, CharacterAnchor>();
  for (const anchor of legacy.sort((left, right) => {
    const leftScore = (left.path.startsWith("assets/characters/") ? 2 : 0) + (left.versionAt ?? 0) / 1e13;
    const rightScore = (right.path.startsWith("assets/characters/") ? 2 : 0) + (right.versionAt ?? 0) / 1e13;
    return rightScore - leftScore;
  })) {
    const key = normalizedCharacterName(anchor.name);
    if (!byLegacyName.has(key)) byLegacyName.set(key, anchor);
  }
  return [...byCharacter.values(), ...byLegacyName.values()];
}

function characterAnchors(context: GenerationContext) {
  context.characterAnchors ??= readCharacterAnchors(context);
  return context.characterAnchors;
}

type StoryboardPayload = {
  shotId?: string;
  sceneRef?: string;
  characterRefs: string[];
  propRefs: string[];
};

type StoryboardVersion = {
  version?: unknown;
  state?: unknown;
  media?: { url?: unknown; mimeType?: unknown };
  provenance?: { shotId?: unknown; inputs?: unknown };
  params?: { shotId?: unknown };
  lineage?: { shotId?: unknown; derivedFrom?: { nodeId?: unknown }[] };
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
    materialCategory?: unknown;
    versions?: StoryboardVersion[];
    lineage?: { shotId?: unknown; derivedFrom?: { nodeId?: unknown }[] };
    provenance?: { shotId?: unknown; inputs?: unknown };
  };
  truncated?: { path?: string[]; reason?: string; nextOffset?: number }[];
};

type StoryboardRefNode = {
  nodeId: string;
  role: "scene" | "character" | "prop";
  label: string;
  path: string;
  mimeType: string;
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
  const sceneRef = typeof raw.sceneRef === "string" && raw.sceneRef.trim() ? raw.sceneRef.trim() : undefined;
  const characterRefs = storyboardList(raw.characterRefs);
  const propRefs = storyboardList(raw.propRefs);
  if (!shotId && !sceneRef && !characterRefs.length && !propRefs.length) return undefined;
  return {
    ...(shotId ? { shotId } : {}),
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
    const result = await context.canvas!.call({
      name: "getCanvasNodes",
      args: { nodeIds: chunk, fields: ["type", "label", "outputs", "data"], dataKeys, textLimit: 4000 },
    }, context.signal) as { nodes?: StoryboardProjection[] };
    for (const node of result.nodes ?? []) {
      if (typeof node.id === "string" && node.id) projections.set(node.id, node);
    }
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
  const active = node.data?.versions?.find(version => version.state === "active");
  if (typeof active?.media?.url === "string" && active.media.url) {
    return { path: active.media.url, mimeType: typeof active.media.mimeType === "string" && active.media.mimeType ? active.media.mimeType : imageMimeType(active.media.url) };
  }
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
  const projections = await readNodeProjections(context, ids, ["characterId", "versions", "materialCategory"]);
  const missing = ids.filter(id => !projections.has(id));
  if (missing.length) throw new Error(`分镜引用的节点不存在：${missing.join("、")}；请先修复分镜 sceneRef/characterRefs/propRefs`);
  const refs: StoryboardRefNode[] = [];
  const skipped: string[] = [];
  const add = (role: StoryboardRefNode["role"], nodeId: string) => {
    const node = projections.get(nodeId)!;
    const label = typeof node.label === "string" && node.label.trim() ? node.label.trim() : nodeId;
    if (role === "character" && !(typeof node.type === "string" && node.type.endsWith("characterAnchorNode"))) {
      throw new Error(`分镜人物节点「${label}」不是角色锚点（characterAnchorNode）；人物身份只认角色锚点 + 稳定 characterId，请改用角色锚点后重试`);
    }
    const image = storyboardNodeImage(node);
    if (!image) {
      if (role === "character") {
        throw new Error(`分镜人物节点「${label}」没有当前 active 图片，无法证明人物身份；请先在角色锚点采用图片，或从分镜中移除该引用`);
      }
      skipped.push(`「${label}」`);
      return;
    }
    const characterId = role === "character" && typeof node.data?.characterId === "string" && node.data.characterId.trim()
      ? node.data.characterId.trim() : undefined;
    const materialCategory = role !== "character" && (node.data?.materialCategory === "scene" || node.data?.materialCategory === "prop")
      ? node.data.materialCategory : undefined;
    refs.push({ nodeId, role, label, path: image.path, mimeType: image.mimeType, ...(characterId ? { characterId } : {}), ...(materialCategory ? { materialCategory } : {}) });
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
        if (!characters.some(ref => ref.characterId === characterId)) problems.push(`人物 characterId=${characterId} 缺少对应的 characterRefs`);
      }
    }
  }
  // ACT: 场景/道具引用必须由节点自身 stabil 字段证明类别；旧节点缺字段时无人值守阻断、普通模式明确 warning。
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
  if (unknownRefs.length && context.question?.unattended) {
    throw new Error(`无人值守未完成：分镜引用的${unknownRefs.map(ref => `「${ref.label}」（${ref.role === "scene" ? "场景" : "道具"}）`).join("、")}没有 materialCategory，无法证明素材类别；请先在素材对应面板重新确认，本次没有创建任何付费媒体任务`);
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
  if (!refs.length) return undefined;
  const rawMode = request.mode as unknown;
  const singleImage = rawMode === "singleImage" || (Array.isArray(rawMode) && rawMode.includes("singleImage"));
  if (singleImage) {
    // ACT: singleImage 归一化后只能有 1 张 firstFrame、images=[]。分镜引用仅用于校验首帧来源，
    // 不能再追加到供应商请求；需要多参考时必须改用支持 reference 的模式，不能伪加参数。
    for (const ref of refs) {
      if (ref.role !== "character") continue;
      if (!ref.characterId) {
        throw new Error(`分镜人物节点「${ref.label}」没有 characterId，无法证明人物身份；请使用角色锚点重新绑定，不得按名称或数组下标猜 Subject`);
      }
      const matched = subjects.filter(subject => subject.id === ref.characterId
        || subject.attributes.some(attribute => attribute.key === "characterId" && attribute.value.trim() === ref.characterId));
      if (matched.length !== 1) {
        throw new Error(`无法证明分镜人物节点「${ref.label}」（characterId=${ref.characterId}）对应镜头主体；请在 ShotIR/ImagePlan 中写入同一 characterId，不能按名称或数组下标猜 Subject`);
      }
    }
    notices.push(`singleImage 下分镜引用仅用于校验首帧来源，未追加为供应商参考图（${refs.map(ref => ref.label).join("、")}）；需要多参考请改用模型支持的 reference 模式`);
    return {
      images: request.images ?? [], referenceOrder: request.referenceOrder ?? [],
      references: refs, referenceNodeIds: refs.map(ref => ref.nodeId), validationOnly: true, shotId: found.payload.shotId,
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
      const matched = subjects.filter(subject => subject.id === ref.characterId
        || subject.attributes.some(attribute => attribute.key === "characterId" && attribute.value.trim() === ref.characterId));
      if (matched.length !== 1) {
        throw new Error(`无法证明分镜人物节点「${ref.label}」（characterId=${ref.characterId}）对应镜头主体；请在 ShotIR/ImagePlan 中写入同一 characterId，不能按名称或数组下标猜 Subject`);
      }
      subjectId = matched[0]!.id;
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
    referenceOrder = request.referenceOrder.map(reference => {
      if (reference.type !== "image") return reference;
      if (!images[reference.index]) throw new Error(`referenceOrder 指向不存在的图片槽位 ${reference.index + 1}；不能继续提交`);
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
    referenceOrder = images.map((_, index) => ({ type: "image" as const, index, ...(subjectByIndex.get(index) ? { subjectId: subjectByIndex.get(index)! } : {}) }));
  }
  notices.push(`已按分镜确认绑定使用素材：${descriptions.join("；")}`);
  return { images, referenceOrder, references: refs, referenceNodeIds: refs.map(ref => ref.nodeId), validationOnly: false, shotId: found.payload.shotId };
}

type FrameSourceCandidate = {
  nodeId: string;
  label: string;
  version?: number;
  active: boolean;
  inherited: Set<string>;
  shotId?: string;
  proven: boolean;
  problem?: string;
};

function projectionNodeIds(value: unknown) {
  return Array.isArray(value) ? value.flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const nodeId = (item as { nodeId?: unknown }).nodeId;
    return typeof nodeId === "string" && nodeId ? [nodeId] : [];
  }) : [];
}

// ACT: 版本级来源只认版本自身记录；节点当前 provenance/lineage 属于当前 active 节点状态，
// 不能给历史版本背书，也不能把节点当前 lineage 多出的来源算进任何版本。
function versionShotIdOf(version: StoryboardVersion) {
  const values = [version.provenance?.shotId, version.params?.shotId, version.lineage?.shotId]
    .flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []);
  const unique = [...new Set(values)];
  return { shotId: unique.length === 1 ? unique[0] : undefined, conflict: unique.length > 1 };
}

function inheritedOfVersion(version: StoryboardVersion) {
  return [...projectionNodeIds(version.provenance?.inputs), ...projectionNodeIds(version.lineage?.derivedFrom)];
}

function inheritedOfNode(node: StoryboardProjection) {
  return [...projectionNodeIds(node.data?.provenance?.inputs), ...projectionNodeIds(node.data?.lineage?.derivedFrom)];
}

function nodeShotEvidence(node: StoryboardProjection) {
  const values = [node.data?.provenance?.shotId, node.data?.lineage?.shotId]
    .flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []);
  const unique = [...new Set(values)];
  return { shotId: unique.length === 1 ? unique[0] : undefined, conflict: unique.length > 1 };
}

/**
 * ACT: 首帧命中的具体版本必须保留下来，后续只能用该版本自己的 provenance/lineage/params.shotId 证明来源；
 * 节点当前 lineage/provenance 只属于当前 active 版本，不能给任何版本（含 active）补证据或合并继承来源。
 */
function firstFrameCandidates(projections: Map<string, StoryboardProjection>, path: string) {
  const candidates: FrameSourceCandidate[] = [];
  const seen = new Set<string>();
  for (const [nodeId, node] of projections) {
    const label = typeof node.label === "string" && node.label.trim() ? node.label.trim() : nodeId;
    const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
    const outputMatch = Object.values(node.outputs ?? {}).some(output => {
      const value = output?.value as { url?: unknown } | undefined;
      return typeof value?.url === "string" && sameWorkspacePath(value.url, path);
    });
    const matched = versions.filter(version => typeof version.media?.url === "string" && sameWorkspacePath(version.media.url, path));
    if (!matched.length) {
      // ACT: 没有匹配版本时才允许旧 outputs-only 节点用当前输出证据；有版本台账却匹配不上，不能退回节点证据。
      if (!outputMatch || versions.length) continue;
      // ACT: 旧画布可能只有 outputs 没有版本台账；输出属于节点当前产物，可用节点当前证据，但不能冒充某个历史版本。
      const evidence = nodeShotEvidence(node);
      const inherited = new Set(inheritedOfNode(node));
      const hasEvidence = !!node.data?.provenance || !!node.data?.lineage;
      candidates.push({
        nodeId, label, active: true, inherited,
        ...(evidence.shotId ? { shotId: evidence.shotId } : {}),
        proven: !evidence.conflict && hasEvidence,
        ...(evidence.conflict ? { problem: "节点 lineage/provenance 的 shotId 互相冲突" } : hasEvidence ? {} : { problem: "节点没有任何版本或来源证据" }),
      });
      continue;
    }
    for (const version of matched) {
      const versionNumber = typeof version.version === "number" ? version.version : undefined;
      const key = `${nodeId}\u0000${versionNumber ?? "unknown"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const isActive = version.state === "active";
      const versionShot = versionShotIdOf(version);
      const inherited = new Set(inheritedOfVersion(version));
      if (versionShot.conflict) {
        candidates.push({ nodeId, label, active: isActive, ...(versionNumber !== undefined ? { version: versionNumber } : {}), inherited, proven: false, problem: "该版本 provenance/params/lineage 的 shotId 互相冲突" });
      } else if (versionShot.shotId) {
        candidates.push({ nodeId, label, active: isActive, ...(versionNumber !== undefined ? { version: versionNumber } : {}), inherited, shotId: versionShot.shotId, proven: true });
      } else {
        candidates.push({
          nodeId, label, active: isActive, ...(versionNumber !== undefined ? { version: versionNumber } : {}), inherited, proven: false,
          problem: isActive
            ? "该 active 版本没有自身 provenance/params/lineage 的 shotId 证据，不能用节点当前 lineage/provenance 补证"
            : "该历史版本没有自身 provenance/shotId 证据，不能用节点当前 lineage/provenance 代替",
        });
      }
    }
  }
  return { candidates };
}

/**
 * ACT: singleImage 只提交首帧时，必须逐项核验首帧是否继承了本次分镜确认的全部必要素材。
 * 首帧节点可以是历史版本（不只 active）；只能使用被匹配版本自己的证据：
 * 找不到真实节点/版本、证据冲突或缺少必要素材时：
 * 无人值守阻断，普通模式明确 warning，不能静默放行。不得为“看起来有绑定”伪加多图参数。
 */
async function assertSingleImageFirstFrameInheritance(
  context: GenerationContext,
  request: PlanRequest,
  references: readonly StoryboardRefNode[],
  notices: string[],
  storyboardShotId?: string,
) {
  if (!context.canvas || !request.firstFrame?.path || !references.length) return;
  const path = request.firstFrame.path;
  const requestedShotId = request.shotId ?? storyboardShotId;
  const shotId = requestedShotId ?? "未命名镜头";
  const projections = await readNodeProjections(context, await allCanvasNodeIds(context), ["versions", "lineage", "provenance"]);
  const { candidates } = firstFrameCandidates(projections, path);
  const describe = (ref: StoryboardRefNode) => ref.role === "character"
    ? `人物「${ref.label}」（characterId=${ref.characterId ?? "缺失"}）`
    : ref.role === "scene" ? `场景「${ref.label}」` : `道具「${ref.label}」`;
  const describeCandidate = (candidate: FrameSourceCandidate) => `${candidate.nodeId}${candidate.version !== undefined ? ` v${candidate.version}` : "（无版本台账）"}${candidate.active ? "" : "（历史版本）"}`;
  if (!candidates.length) {
    const message = `首帧 ${path}（镜头 ${shotId}）没有可核验的画布节点或可信派生记录：找不到任何版本的媒体路径/输出等于该首帧，无法证明它继承了 ${references.map(describe).join("、")}`;
    if (context.question?.unattended) throw new Error(`${message}。无人值守不会提交视频，请先按同一分镜绑定生成首帧`);
    notices.push(`警告：${message}。本次仍按普通模式提交首帧视频；不能据此声称素材继承已核验`);
    return;
  }
  // ACT: 同一 path 命中多个节点/版本时，只有证据完全一致才勉强可用；任何差异都必须阻断，不能 .find() 取第一个。
  const signatures = new Set(candidates.map(candidate =>
    `${candidate.proven ? 1 : 0}\u0000${candidate.shotId ?? ""}\u0000${[...candidate.inherited].sort().join(",")}`));
  if (signatures.size > 1) {
    throw new Error(`首帧 ${path}（镜头 ${shotId}）同时命中多个来源证据不一致的节点/版本：${candidates.map(describeCandidate).join("、")}；无法证明该首帧来自哪一份，不能任选第一个，请先清理重复产物或改用唯一首帧`);
  }
  const candidate = candidates[0]!;
  const problems: string[] = [];
  if (!candidate.proven) problems.push(candidate.problem ?? "没有版本级来源证据");
  // ACT: 必须使用版本自己的 shotId；没有镜头合同或版本 shotId 不一致都不能声称同源。
  if (candidate.proven && requestedShotId) {
    if (!candidate.shotId) problems.push(`没有该版本的 shotId 证据，无法证明它属于镜头 ${shotId}`);
    else if (candidate.shotId !== requestedShotId) problems.push(`该版本自身镜头 ${candidate.shotId} 与本次镜头 ${shotId} 不一致`);
  } else if (candidate.proven && context.question?.unattended) {
    problems.push("缺少本次镜头 shotId，无人值守无法证明首帧与分镜同源");
  }
  const missing = references.filter(ref => !candidate.inherited.has(ref.nodeId));
  if (missing.length) problems.push(`没有继承本次分镜确认的必要素材：缺少 ${missing.map(describe).join("、")}（nodeId：${missing.map(ref => ref.nodeId).join("、")}）`);
  if (!problems.length) {
    notices.push(`首帧 ${path} 已按${candidate.active ? "当前 active 版本" : "历史版本"} ${describeCandidate(candidate)} 自己的来源证据（shotId=${candidate.shotId ?? "未登记"}）继承本次全部必要素材（${references.map(ref => ref.nodeId).join("、")}）`);
    return;
  }
  const message = `首帧 ${path}（${describeCandidate(candidate)}，镜头 ${shotId}）的来源无法核验：${problems.join("；")}`;
  if (context.question?.unattended) throw new Error(`${message}。无人值守不会提交视频，请按同一分镜绑定重新生成首帧或改用支持完整参考图的模式，本次没有提交视频任务`);
  notices.push(`警告：${message}。本次仍按普通模式提交首帧视频，但不能据此声称素材继承已核验`);
}

type CharacterReferenceBinding = {
  images: MediaReference[] | undefined;
  referenceOrder: VideoReference[];
  identityInstruction: string;
  unmatched: string[];
};

function imageReferenceOrder(images: MediaReference[] | undefined): VideoReference[] {
  return (images ?? []).map((_, index) => ({ type: "image" as const, index }));
}

/**
 * 角色参考的唯一准备入口：显式 images 与自动补入共用同一条绑定路径。
 * 返回真实图片顺序、{{ref N}} 顺序和身份锁定正文；同一 active 锚点只能服务一个主体。
 */
async function bindCharacterReferences(
  context: GenerationContext,
  plan: ImagePlan,
  requestImages: MediaReference[] | undefined,
  notices: string[],
): Promise<CharacterReferenceBinding> {
  const images = [...(requestImages ?? [])];
  const unmatched = plan.subject.map(subject => subject.name);
  if (!plan.subject.length) return { images: requestImages, referenceOrder: imageReferenceOrder(requestImages), identityInstruction: "", unmatched };
  if (!context.canvas || !context.files) throw new Error("人物关键帧需要读取 active 角色锚点，但当前对话没有连接画布或工作区；请打开画布后再生成");
  const anchors = await characterAnchors(context);
  const used = new Set<string>();
  const bound: { name: string; path: string; index: number }[] = [];
  for (const subject of plan.subject) {
    const characterId = subject.attributes.find(attribute => attribute.key === "characterId")?.value?.trim();
    const available = anchors.filter(anchor => !used.has(anchor.characterId ? `character:${anchor.characterId}` : `legacy:${anchor.path}`));
    // ACT: 新角色锚点只认稳定 characterId 或 subject.id；只有旧画布 legacy 锚点允许按唯一名称兜底。
    const anchor = (characterId ? available.find(item => item.characterId === characterId) : undefined)
      ?? available.find(item => item.characterId && item.characterId === subject.id)
      ?? available.find(item => item.source === "legacy" && normalizedCharacterName(item.name) === normalizedCharacterName(subject.name));
    if (!anchor) continue;
    try {
      await context.files.access(anchor.path);
    } catch {
      notices.push(`角色锚点 ${anchor.name} 的文件 ${anchor.path} 不存在，未加入参考`);
      continue;
    }
    used.add(anchor.characterId ? `character:${anchor.characterId}` : `legacy:${anchor.path}`);
    let index = images.findIndex(image => sameWorkspacePath(image.path, anchor.path));
    if (index < 0) {
      index = images.length;
      images.push({ path: anchor.path, mimeType: anchor.mimeType });
    }
    bound.push({ name: subject.name, path: anchor.path, index });
    const position = unmatched.indexOf(subject.name);
    if (position >= 0) unmatched.splice(position, 1);
  }
  if (!bound.length) return { images: requestImages, referenceOrder: imageReferenceOrder(requestImages), identityInstruction: "", unmatched };
  notices.push(`${requestImages?.length ? "已在显式参考中" : "已按主体顺序"}绑定 active 角色锚点：${bound.map(item => `${item.name}→参考图${item.index + 1}（${item.path}）`).join("；")}`);
  return {
    images,
    referenceOrder: imageReferenceOrder(images),
    unmatched,
    identityInstruction: `参考图身份锁定：${bound.map(item => `参考图${item.index + 1}是${item.name}的同一张 active 角色三视图身份母版`).join("；")}。脸型、五官、发际线、发型、年龄感与人物身份必须与对应参考图一致，不得重新设计人物；服装、妆发、配饰、仪态与场景按本次镜头落实，不照抄三视图的棚拍造型，也不复制参考图背景、姿势或构图。`,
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
// 只对其中可读出文本的入边注入正文；此前只收集文本入边，同一段文本在工具路径与节点路径会得到不同编号。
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
    args: { nodeIds: [nodeId], fields: ["outputs", "data"], dataKeys: ["textSnapshot", "textPath", "easyvideogenStoryboard", "sourceVersion", "shotPlanHash", "promptHash", "promptMode", "promptProviderId", "promptModelId", "promptHasStartFrame", "promptAdapter", "promptAdapterRevision", "promptSubjectImageSlots", "promptSubjectSlots"], textLimit: 4000 },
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

// ACT: 同源签名必须绑定实际提交的 mode/providerId/modelId、首帧条件、adapter 与角色图片槽位；缺任意一项或与本次不一致都视为失效，绝不把旧正文当同源提交。
function sameSourceMeta(entry: TextEntry, signature: PromptSignature): SameSource | undefined {
  if (entry.sourceVersion !== shotPromptSourceVersion) return undefined;
  if (typeof entry.shotPlanHash !== "string" || !entry.shotPlanHash.trim()) return undefined;
  if (typeof entry.promptHash !== "string" || !entry.promptHash.trim()) return undefined;
  if (typeof entry.promptMode !== "string" || entry.promptMode !== signature.mode) return undefined;
  if (entry.promptProviderId !== signature.providerId || entry.promptModelId !== signature.modelId) return undefined;
  if (entry.promptHasStartFrame !== signature.hasStartFrame) return undefined;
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
    promptAdapter: signature.adapterPrompt,
    promptAdapterRevision: signature.adapterRevision,
    subjectImageSlots: signature.subjectImageSlots,
    subjectSlots: signature.subjectSlots,
  };
}

function upstreamPromptStale(targetNodeId: string, reason: "missing" | "stale", message: string) {
  return Object.assign(new Error(`UPSTREAM_PROMPT_STALE：${message}。请先调用 node:compileShotPrompt 从本次同一份 ShotIR 编译，再重试生成；最终 Prompt 会在生成确认卡中完整展示，视频生成只有最终确认后才计费；ContextIR 若已执行可能已单独计费`), {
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
    return [{ entry, meta, body: finalPromptSource(entry.text) ?? finalPromptBody(entry.text) }];
  });
  const matching = formal.filter(item => item.meta.shotPlanHash === shotPlanHash);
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
      notices.push(`已使用同源正式正文：${selected.entry.nodeId}；sourceVersion=${shotPromptSourceVersion}，shotPlanHash、mode、模型、首帧条件、adapter 与角色槽位校验一致；最终 Prompt 仍由用户确认`);
      return {
        body,
        shotIds: selected.entry.shotId ? [selected.entry.shotId] : [],
        nodeId: selected.entry.nodeId,
        sameSource: {
          sourceVersion: shotPromptSourceVersion, shotPlanHash, promptHash, mode: signature.mode,
          providerId: signature.providerId, modelId: signature.modelId, hasStartFrame: signature.hasStartFrame,
          promptAdapter: signature.adapterPrompt, promptAdapterRevision: signature.adapterRevision,
          subjectImageSlots: signature.subjectImageSlots, subjectSlots: signature.subjectSlots,
        } satisfies SameSource,
      };
    }
    editedNodeId = selected.entry.nodeId;
  }
  if (strategy === "always") {
    const entry = entries[0];
    throw upstreamPromptStale(targetNodeId, "stale", editedNodeId
      ? `正式提示词节点 ${editedNodeId} 的正文已被手工修改，不再与编译哈希同源`
      : entry
        ? `上游文本节点 ${entry.nodeId} 的正文与本次 ShotIR、mode、模型、首帧条件、adapter 或角色槽位不一致`
        : `目标节点 ${targetNodeId} 没有与本次签名一致的同源正式正文`);
  }
  if (entries.length > 1) {
    throw new Error(`目标节点 ${targetNodeId} 有 ${entries.length} 个可读上游文本节点（${entries.map(item => item.nodeId).join("、")}），但没有与本次 mode、providerId、modelId、ShotIR、adapter 和角色槽位完全一致的正文；不会猜测拼接，请先断开多余文本或重新编译正式提示词`);
  }
  const entry = entries[0];
  notices.push(editedNodeId
    ? `正式提示词节点 ${editedNodeId} 的正文已被修改，最终 Prompt 由 ShotIR 重新编译`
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

function videoAdapterOf(context: GenerationContext, request: { providerId?: string; modelId?: string }) {
  const model = context.models.find(item => item.type === "video" && item.providerId === request.providerId && item.modelId === request.modelId);
  if (!model) throw new Error(`未找到视频模型 ${request.providerId}/${request.modelId} 的能力描述；不能提交计费任务`);
  if (!model.adapter) throw new Error(`视频模型 ${request.providerId}/${request.modelId} 未登记版本化 adapter，已在计费前拒绝；请更新供应商适配文件`);
  return model.adapter;
}

function subjectIndexForAnchor(plan: ShotIr, anchor: CharacterAnchor) {
  return plan.subject.findIndex(subject => {
    const characterId = subject.attributes.find(attribute => attribute.key === "characterId")?.value?.trim();
    return (characterId && anchor.characterId === characterId)
      || (anchor.characterId && anchor.characterId === subject.id)
      || (anchor.source === "legacy" && normalizedCharacterName(subject.name) === normalizedCharacterName(anchor.name));
  });
}

/**
 * 全参考模式的 <Subject N> 绑定：只认角色真实 reference_image 槽位。
 * 显式 referenceOrder.subjectId 优先；没有显式绑定时按 active 角色锚点路径精确匹配。
 * 单角色单图可安全回退到 1；有身份证据但混合图片无法证明对应关系时直接报错，
 * 没有任何身份证据时不生成 <Subject N>。每个 subject 与每个 request.images 槽位都必须唯一。
 */
async function bindSubjectImageSlots(context: GenerationContext, plan: ShotIr, request: PlanRequest, adapter: MediaAdapter, notices: string[]) {
  if (adapter.prompt !== "minimaxH3Base" || !Array.isArray(request.mode) || !plan.subject.length || !request.images?.length) return undefined;
  const slots: (number | undefined)[] = Array.from({ length: plan.subject.length }, () => undefined);
  let identityEvidence = plan.subject.some(subject => subject.attributes.some(attribute => attribute.key === "characterId" && attribute.value.trim()));
  for (const reference of request.referenceOrder ?? []) {
    if (reference.type !== "image" || !reference.subjectId) continue;
    const subjectIndex = plan.subject.findIndex(subject => subject.id === reference.subjectId || subject.name === reference.subjectId);
    if (subjectIndex < 0) throw new Error(`referenceOrder 的 subjectId ${reference.subjectId} 不在镜头主体列表中；不能把角色槽位绑到未登记主体`);
    if (!request.images[reference.index]) throw new Error(`referenceOrder 的 subjectId ${reference.subjectId} 指向的图片不存在`);
    if (slots[subjectIndex] !== undefined) throw new Error(`主体 ${reference.subjectId} 同时绑定了多张参考图；同一角色槽位只能有一张身份母版`);
    slots[subjectIndex] = reference.index + 1;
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
      used.add(anchor.characterId ? `character:${anchor.characterId}` : `legacy:${anchor.path}`);
      const imageIndex = request.images.findIndex(image => sameWorkspacePath(image.path, anchor.path));
      if (imageIndex >= 0) {
        slots[subjectIndex] = imageIndex + 1;
        identityEvidence = true;
        notices.push(`角色 ${subject.name} 绑定参考图${imageIndex + 1}（${anchor.path}）`);
      }
    }
  }
  const unresolved = slots.flatMap((slot, index) => slot === undefined ? [plan.subject[index]!.name] : []);
  if (unresolved.length) {
    if (plan.subject.length === 1 && request.images.length === 1) {
      slots[0] = 1;
      notices.push(`单角色单图按安全回退绑定 <Subject 1>：${plan.subject[0]!.name}`);
    } else if (identityEvidence) {
      throw new Error(`无法证明参考图与角色身份的对应关系：${unresolved.join("、")}。请在 referenceOrder 中为角色图片声明 subjectId，或移除无法归类的混合参考图；不得按数组下标猜 <Subject N>`);
    } else {
      // ACT: 没有任何角色身份证据时，场景/产品参考图不生成 <Subject N>，也不按数组下标猜人物。
      // 必须返回显式空绑定，让编译器不再用图片序号兜底，否则产品图会被误写成角色身份母版。
      return [];
    }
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
  try {
    const result = await context.canvas.call({
      name: "nodeTools",
      args: { nodeId: targetNodeId, name: "node:getConfig", args: {} },
    }, signal) as { config?: Record<string, unknown> };
    const config = result?.config;
    if (config && typeof config === "object") {
      const mode = parseStoredMode(config.mode);
      return {
        ...(typeof config.providerId === "string" && config.providerId ? { providerId: config.providerId } : {}),
        ...(typeof config.modelId === "string" && config.modelId ? { modelId: config.modelId } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(typeof config.duration === "number" ? { duration: config.duration } : {}),
        ...(typeof config.resolution === "string" && config.resolution ? { resolution: config.resolution } : {}),
        ...(typeof config.ratio === "string" && config.ratio ? { ratio: config.ratio } : {}),
        ...(typeof config.generateAudio === "boolean" ? { generateAudio: config.generateAudio } : {}),
      };
    }
  } catch {
    // 目标节点可能尚未加载或不是视频生成节点；回退读取持久化 data，仍不阻断生成。
  }
  try {
    const result = await context.canvas.call({
      name: "getCanvasNodes",
      args: { nodeIds: [targetNodeId], fields: ["data"] },
    }, signal) as { nodes?: { data?: Record<string, unknown> }[] };
    const data = result.nodes?.[0]?.data;
    if (!data) return undefined;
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
    return {
      ...(providerId ? { providerId } : {}),
      ...(modelId ? { modelId } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(typeof data.duration === "number" ? { duration: data.duration } : {}),
      ...(typeof data.resolution === "string" && data.resolution ? { resolution: data.resolution } : {}),
      ...(typeof data.ratio === "string" && data.ratio ? { ratio: data.ratio } : {}),
      ...(typeof data.generateAudio === "boolean" ? { generateAudio: data.generateAudio } : {}),
    };
  } catch {
    return undefined;
  }
}

function applyTargetDefaults(input: PlanRequest, defaults: TargetVideoDefaults | undefined) {
  if (!defaults) return;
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
async function applyUnattendedVideoRatio(context: GenerationContext, submission: ModelRequest, notices: string[]) {
  if (!context.question?.unattended || submission.ratio) return;
  let basis: { label: string; value: number; token: string; width?: number; height?: number } | undefined;
  if (submission.firstFrame?.path) {
    const image = await imageDimensions(context, submission.firstFrame.path);
    basis = { label: `首帧 ${image.width}×${image.height}`, value: image.value, token: image.token, width: image.width, height: image.height };
  } else {
    const images = (submission.images ?? []).filter(image => typeof image?.path === "string" && image.path);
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

async function prepareVideo(context: GenerationContext, input: PlanRequest, media: { resolveRequest(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio"): Promise<ModelRequest> }): Promise<PreparedGeneration> {
  const purpose = input.purpose ?? "narrativeShot";
  // ACT: 无人值守提问卡的默认比例只是预选，不能冒充用户明确比例；删除后继续走目标节点/真实参考图/9:16 的原优先级。
  const autoAnsweredRatio = input.ratio !== undefined && context.question?.isAutoChoiceValue?.(input.ratio) === true;
  if (autoAnsweredRatio) delete input.ratio;
  // ACT: 先继承目标节点的当前配置，再归一化单图模式；否则 singleImage 会在继承 mode 之前被跳过。
  applyTargetDefaults(input, await readTargetVideoDefaults(context, input.targetNodeId, context.signal));
  normalizeFrameMode(input);
  // ACT: 通用资产只走模型能力、参数与引用校验，不进入 ShotIR/A9/剧情镜头审阅。
  if (purpose === "asset") {
    const request = await resolveModel(media, input, "video", context.models);
    const submission = { ...request, purpose } as PlanRequest & ModelRequest;
    delete submission.shotPlan;
    delete submission.imagePlan;
    delete submission.upstreamText;
    delete submission.targetNodeId;
    delete submission.acceptCameraWarnings;
    deriveModeFromModel(submission, context.models);
    normalizeFrameMode(submission);
    videoAdapterOf(context, submission);
    const notices = ["通用视频 asset：只校验模型能力、参数和引用；未执行 ShotIR、A9 或剧情镜头校验"];
    if (autoAnsweredRatio) notices.push("无人值守提问卡中的比例只是预选，不作为用户明确比例；已按目标节点、真实参考图或默认 9:16 重新确定。");
    await applyUnattendedVideoRatio(context, submission, notices);
    const capabilities = capabilityErrors(context.models, "video", submission);
    if (capabilities.length) throw new Error(`目标模型能力不足：${capabilities.join("；")}`);
    if (!submission.prompt.trim()) throw new Error("通用 asset 视频需要真实 prompt；ShotIR 不参与 asset 正文");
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
  if (input.shotPlan === undefined) throw new Error("视频生成缺少 ShotIR 计划：请用 shotPlanCheck 的同一份计划提交 shotPlan；通用 asset 必须显式传 purpose=asset；手动节点不经过此门禁，不得声称已通过");
  // ACT: 先校验 ShotIR 取得合法计划；时长缺省时用计划时长补齐后再解析模型，
  // 让偏好/能力匹配看到真实时长，而不是带着 undefined 去匹配或在解析后才纠正。
  const preliminary = validateShotIr(input.shotPlan);
  const preliminaryErrors = preliminary.issues.filter(issue => issue.severity === "error");
  if (preliminaryErrors.length || !preliminary.value) throw new Error(`镜头计划未通过物理校验：${preliminaryErrors.map(issue => issue.message).join("；") || "计划结构无效"}`);
  const plan = preliminary.value;
  if (input.duration === undefined) input.duration = plan.timeline.durationSeconds;
  const request = await resolveModel(media, input, "video", context.models);
  const submission = { ...request, prompt: request.prompt, purpose } as PlanRequest & ModelRequest;
  delete submission.shotPlan;
  delete submission.imagePlan;
  delete submission.upstreamText;
  delete submission.targetNodeId;
  delete submission.acceptCameraWarnings;
  // ACT: mode 缺省时按真实模型能力唯一推导；推导后同样归一化首尾帧素材，避免静默丢图。
  deriveModeFromModel(submission, context.models);
  normalizeFrameMode(submission);
  // ACT: 素材确认后直接读取分镜引用节点的当前图片；调用方不必再手工复制 images/referenceOrder。
  // 用归一化后的 submission 作为素材基线，避免把已转成首尾帧的图片又加回普通参考数组。
  const notices: string[] = [];
  if (autoAnsweredRatio) notices.push("无人值守提问卡中的比例只是预选，不作为用户明确比例；已按目标节点、真实参考图或默认 9:16 重新确定。");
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
    if (!storyboardBinding.validationOnly) {
      submission.images = storyboardBinding.images;
      submission.referenceOrder = storyboardBinding.referenceOrder;
    }
    const rawMode = submission.mode as unknown;
    const modes: string[] = Array.isArray(rawMode) ? rawMode.filter((item): item is string => typeof item === "string") : typeof rawMode === "string" ? [rawMode] : [];
    if (modes.includes("singleImage")) await assertSingleImageFirstFrameInheritance(context, submission, storyboardBinding.references, notices, storyboardBinding.shotId);
  }
  // ACT: 只在无人值守且没有显式比例时自动推断；普通模式保持原有交互与默认值。
  await applyUnattendedVideoRatio(context, submission, notices);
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
  const adapter = videoAdapterOf(context, submission);
  const subjectImageSlots = await bindSubjectImageSlots(context, plan, submission, adapter, notices);
  const slotNumbers = subjectImageSlots ?? [];
  const subjectSlots = slotNumbers.flatMap((slot, index) => {
    const subject = plan.subject[index];
    return subject ? [{ subjectId: subject.id, slot }] : [];
  });
  const signature: PromptSignature = {
    mode: modeKey(submission.mode), providerId: submission.providerId, modelId: submission.modelId,
    hasStartFrame: !!submission.firstFrame, adapterPrompt: adapter.prompt, adapterRevision: adapter.revision,
    subjectImageSlots: slotNumbers, subjectSlots,
  };
  let upstream: Awaited<ReturnType<typeof readAuthoritativeBody>> | undefined;
  let prompt: string;
  if (purpose === "narrativeShot") {
    upstream = await readAuthoritativeBody(context, input, plan, notices, signature);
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
  submission.prompt = prompt;
  const targetNodeId = input.targetNodeId;
  delete input.shotPlan;
  delete input.upstreamText;
  delete input.targetNodeId;
  return {
    request: submission as ModelRequest,
    shotPlan: plan,
    ...(targetNodeId ? { targetNodeId } : {}),
    ...(upstream?.sameSource ? { sameSource: upstream.sameSource } : {}),
    promptSource: {
      hasStartFrame: signature.hasStartFrame,
      promptAdapter: signature.adapterPrompt,
      promptAdapterRevision: signature.adapterRevision,
      subjectImageSlots: signature.subjectImageSlots,
      subjectSlots: signature.subjectSlots,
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

async function prepareImage(context: GenerationContext, input: PlanRequest, media: { resolveRequest(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio"): Promise<ModelRequest> }): Promise<PreparedGeneration> {
  const purpose = input.purpose ?? "shotKeyframe";
  // ACT: 只有关键帧强制走 ImagePlan；asset / characterMaster 使用普通 Prompt，不要求 active 三视图。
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
    requestInput = { ...input, images: input.images.filter(image => image.path !== requestedReference) };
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
  if (purpose === "shotKeyframe" && plan) {
    const storyboardBinding = await applyStoryboardReferences(context, requestInput, plan.subject, notices, {
      props: plan.props?.map(prop => ({ name: prop.name })),
      ...(plan.environment ? { environment: { place: plan.environment.place } } : {}),
    });
    if (storyboardBinding) requestInput = { ...requestInput, images: storyboardBinding.images };
  }
  // ACT: 人物参考准备必须在 resolveModel 之前：显式 images 与自动补入共用同一绑定路径，
  // 绑定后的真实参考数才参与模型能力匹配。
  let characterInstruction = "";
  if (purpose === "shotKeyframe" && plan?.subject.length) {
    const bound = await bindCharacterReferences(context, plan, requestInput.images, notices);
    requestInput = { ...requestInput, images: bound.images };
    characterInstruction = bound.identityInstruction;
    if (bound.unmatched.length) throw new Error(`人物关键帧缺少 active 角色三视图锚点：${bound.unmatched.join("、")}。请先按稳定 characterId 建立并采用对应角色三视图；无人物画面请把物件登记在 props，不要放进 subject`);
    if (!bound.images?.length) throw new Error("人物关键帧的 images 参考数组不能为空：请先建立并采用 active 角色三视图，再生成关键帧");
  }
  const request = await resolveModel(media, requestInput, "image", context.models);
  const imageModel = context.models.find(model => model.type === "image" && model.providerId === request.providerId && model.modelId === request.modelId);
  if (purpose === "shotKeyframe" && plan?.subject.length) {
    if (imageModel && textOnlyImageModel(imageModel)) throw new Error("人物关键帧必须有角色三视图参考，但目标图片模型只支持文生图；请改用支持参考图的图片模型，或把该画面改为无人物资产");
  }
  const submission = { ...request } as PlanRequest & ModelRequest;
  delete submission.imagePlan;
  delete submission.shotPlan;
  const capabilities = capabilityErrors(context.models, "image", submission);
  if (capabilities.length) throw new Error(`目标模型能力不足：${capabilities.join("；")}`);
  // ACT: 从 ShotIR 派生首帧时，景别/机位/光学/光质/色温/调色/微细节与首拍姿态必须进入图片正文，
  // 不能让 ImagePlan 只保留主体和手部而丢掉首帧的镜头与光线。补充仍参与冲突校验。
  const supplement = sourceShot
    ? mergePromptSections(formatFirstFrameStatic(sourceShot), submission.prompt).prompt
    : submission.prompt;
  if (plan) submission.prompt = compileImagePlan(plan, supplement);
  else if (!supplement.trim()) throw new Error(`${purpose === "characterMaster" ? "角色母版" : "通用资产"}图片需要真实 prompt；ImagePlan 不参与普通资产正文`);
  // ACT: 自动/显式绑定角色锚点时同步写入身份；文字只补参考图无法表达的约束，不重新描述已被参考图锁定的五官。
  if (characterInstruction) submission.prompt = `${characterInstruction}\n${submission.prompt}`;
  // ACT: 用户选择 generic 后，正文里不能再把已拒绝的参考图写成“唯一外观依据”；
  // 删掉 referencePath/images 只关了提交字段，自由文本仍能让供应商把它捡回来。
  if (!productReference && requestedReference && submission.prompt.includes(requestedReference)) {
    throw new Error(`用户已选择不使用参考图，但提交的补充仍引用 ${requestedReference}；请删除该引用后再生成，或请用户重新确认使用参考图`);
  }
  delete input.imagePlan;
  delete input.shotPlan;
  return { request: submission, ...(plan ? { imagePlan: plan } : {}), notices };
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

// ACT: 批量 schema 按 mediaType 分支暴露真实的单条结构，不再让 requests 成为无字段的 record。
const batchGenerationSchema = z.discriminatedUnion("mediaType", [
  z.strictObject({ mediaType: z.literal("image"), requests: z.array(agentImageGenerationSchema).min(1).max(50).describe("图片请求数组，字段与 generateImage 完全一致") }),
  z.strictObject({ mediaType: z.literal("video"), requests: z.array(agentVideoGenerationSchema).min(1).max(50).describe("视频请求数组，字段与 generateVideo 完全一致；逐条按 purpose 决定 asset 普通视频或 ShotIR 镜头") }),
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
    promptAdapter: source.promptAdapter,
    promptAdapterRevision: source.promptAdapterRevision,
    subjectImageSlots: source.subjectImageSlots,
    subjectSlots: source.subjectSlots,
  };
}

function mediaResultText(assets: GeneratedMedia[], requestedRatio?: string) {
  return assets.map(asset => {
    const url = asset.path.replaceAll("\\", "/").split("/").map(encodeURIComponent).join("/");
    const preview = asset.mediaType === "image" ? `![生成图片](<${url}>)` : `[${asset.mediaType === "audio" ? "播放生成音频" : "查看生成视频"}](<${url}>)`;
    const width = (asset as { width?: unknown }).width;
    const height = (asset as { height?: unknown }).height;
    const size = typeof width === "number" && typeof height === "number"
      ? `（供应商实际 ${width}×${height}${requestedRatio ? `，请求比例 ${requestedRatio}` : ""}）`
      : requestedRatio ? `（请求比例 ${requestedRatio}；供应商未返回实际宽高）` : "";
    // ACT: 交付时长是时间轴回填（applySourceDuration）与授权核对的唯一依据；不输出的话 Agent 只能猜。
    const requested = (asset as { requestedDurationSeconds?: unknown }).requestedDurationSeconds;
    const delivered = (asset as { durationSeconds?: unknown }).durationSeconds;
    const timing = typeof delivered === "number" && delivered > 0
      ? `，实际时长 ${delivered.toFixed(2)} 秒${typeof requested === "number" && Math.abs(requested - delivered) >= 0.05 ? `（请求 ${requested} 秒）` : ""}`
      : typeof requested === "number" ? `，请求时长 ${requested} 秒（未探测到实际时长）` : "";
    return `${preview}\n工作区文件：${asset.path}${size}${timing}${asset.cacheHit ? "\n缓存命中：复用历史生成结果，未重新生成" : ""}${asset.warning ? `\n质量提示：${asset.warning}` : ""}`;
  }).join("\n\n");
}

function contextIrResultText(contextIr: MediaPromptEnhancementReceipt | undefined) {
  if (!contextIr) return "";
  const label = contextIr.status === "succeeded"
    ? "ContextIR：已执行，视频使用供应商实际返回的增强正文。"
    : `ContextIR：已执行但确定失败，视频按原正文继续（${contextIr.warning ?? "原因未提供"}）。`;
  return `\n${label}${contextIr.usage ? `供应商 usage：${JSON.stringify(contextIr.usage)}` : "供应商未返回 usage。"}`;
}

export default {
  validateConfig: config => configSchema.parse(withoutRetiredConfig(config)),
  createTools({ media, canvas, files, config, question }) {
    if (!media) return [];
    const permissions = configSchema.parse(withoutRetiredConfig(config));
    const generationTools = ([
      { name: "generateImage", mediaType: "image", enabled: permissions.allowImage, label: "生成图片", parameters: agentImageGenerationSchema, description: "生成图片。purpose=shotKeyframe（缺省）带 targetNodeId 时，会从分镜 sceneRef/characterRefs/propRefs 读取已确认的当前 active 图片并自动加入 images；不要重复抄一份图片列表，显式素材与分镜绑定冲突时会报错。purpose=asset 是普通图片/通用资产，purpose=characterMaster 是首次角色母版（允许无参考），两者用普通 prompt、不强制 active 三视图；purpose=shotKeyframe（缺省）是已有角色的剧情关键帧，必须提交 imagePlan 或由视频 shotPlan 从 t=0 拍派生，并按稳定 characterId 强制 active 角色锚点。shotKeyframe 提交前校验主体、手部/手道具接触、道具、站位与产品参考；品牌产品必须有真实 askUser 授权记录（product.authorization），未确认参考图不会作为唯一外观依据或提交给模型。合同编译为最终提示词，prompt 只写未进入合同的补充；补充与合同冲突时直接报错。生成后必须实际 read 图片并按合同复核，不能把 Zod 校验说成视觉验收。" },
      { name: "generateVideo", mediaType: "video", enabled: permissions.allowVideo, label: "生成视频", parameters: agentVideoGenerationSchema, description: "生成视频。带 targetNodeId 时会读取分镜 sceneRef/characterRefs/propRefs 节点的当前 active 图片，自动形成 images/referenceOrder/subjectId；不要手工复制图片列表，显式素材与分镜绑定冲突时会报错。purpose=asset 使用普通 Prompt，不要求 ShotIR/A9；purpose=productShot 使用 ShotIR 产品合同并执行中立的首帧与镜头一致性检查；purpose=narrativeShot（缺省）使用 ShotIR 剧情内容合同。narrativeShot 带 targetNodeId 时优先读取与本次签名完全一致的同源 A9 正文（sourceVersion=2，shotPlanHash、mode、providerId/modelId、首帧条件、adapter.prompt/revision、角色图片槽位与身份映射一致），否则由 ShotIR 重新编译；always 缺少同源正文返回 UPSTREAM_PROMPT_STALE。narrativeShot 必须经过最终确认：供应商启用 ContextIR 时先单独授权 ContextIR 的按 token 计费预处理，再展示 ContextIR 实际返回并锁定的增强正文；未启用时展示本次编译并锁定的正文。确认后视频提交前不再进行语义改写，仅保留必要的 {{ref N}} 到供应商引用标记的确定性转换，供应商 HTTP 请求中的引用写法可能与确认卡显示不同。只有最终视频生成确认通过后才创建视频计费任务；取消视频生成不退还已经发生的 ContextIR 费用。ContextIR 授权被拒绝或返回状态不明（blocked.reason=contextIrRejected/contextIrUnknown）时，不得自行重试、换入口重复提交或把状态不明当成失败；状态不明必须先让用户核对供应商后台，避免重复计费。使用 {{ref N}} 时通过 referenceOrder 指定素材；不支持参考标记的 adapter 不会注入该标记。角色 <Subject N> 只来自显式 subjectId 或可证明的 active 角色参考图。按模型能力设置模式、时长、分辨率和音频。" },
    ] as const).filter(operation => operation.enabled);
    if (!generationTools.length) return [];
    const listTool: ToolDefinition = {
      name: "listMediaModels",
      label: "查询媒体模型",
      description: "查询已允许生成的媒体模型，返回 providerId、modelId、类型、模式、比例、时长、分辨率、参考数上限或音色。调用前先查 listMediaModels，不能猜测模型 ID；preferred=true 表示用户已保存的媒体模型偏好。",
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
      description: "一次提交 1–50 条同类型媒体生成请求；整批只估算与过一次条数门；不启用 ContextIR 时只弹一次最终确认，启用时先弹一次 ContextIR 授权再弹一次最终确认，逐条返回产物或错误。同一批分镜或多张候选应优先用它。视频条目只用于已确认需要拆分的不同场景/时空片段或用户明确选择的多镜，不能把同一连续场景切碎凑镜头数。每条请求的字段与对应单条生成工具完全一致，并逐条按 purpose 选择普通 Prompt、ImagePlan 或 ShotIR 合同；asset/characterMaster 不强制合同，narrativeShot/productShot 必须带 shotPlan，shotKeyframe 必须带 imagePlan 或 shotPlan。批内含 narrativeShot 且供应商启用 ContextIR 时，整批只弹一次 ContextIR 授权卡，再弹一次展示实际增强正文的最终确认卡。用户最终批准后才提交视频；ContextIR 已执行时取消视频不退还其费用。ContextIR 授权被拒绝或返回状态不明（blocked.reason=contextIrRejected/contextIrUnknown）时，不得自行重试、换入口重复提交或把状态不明当成失败；状态不明必须先让用户核对供应商后台，避免重复计费。",
      promptSnippet: "同一批同类型媒体用 generateMediaBatch 提交，整批一次确认。",
      parameters: z.toJSONSchema(batchGenerationSchema, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        signal?.throwIfAborted();
        const parsed = batchGenerationSchema.parse(params);
        if (!generationTools.some(operation => operation.mediaType === parsed.mediaType)) throw new Error("当前配置不允许生成该类型媒体");
        const models = await media.listModels().catch((): MediaModel[] => []);
        const context: GenerationContext = { canvas, files, models, signal, question, toolCallId: _id };
        const prepared: PreparedGeneration[] = [];
        const batchNotices: string[] = [];
        for (const [index, item] of parsed.requests.entries()) {
          try {
            const result = await prepareRequest(context, parsed.mediaType, item as PlanRequest, media);
            prepared.push(result);
            batchNotices.push(...result.notices.map(notice => `第 ${index + 1} 条：${notice}`));
          } catch (error) {
            throw new Error(`第 ${index + 1} 条请求：${errorMessage(error)}`);
          }
        }
        const output = await media.generateBatch(parsed.mediaType, prepared.map(item => ({
          ...item.request,
          ...(item.targetNodeId ? { targetNodeId: item.targetNodeId } : {}),
        })), signal);
        // ACT: 工具结果必须是合法 JSON；给模型的下一步指令放在结构化 hint 字段，不拼接自然语言。
        if (output.blocked) return { content: [{ type: "text", text: JSON.stringify(output) }], details: output };
        // ACT: 批量落点/血缘只认服务端真实提交快照；Prompt 使用服务端最终返回（可能已由 ContextIR 增强并锁定），
        // 绝不用本次准备链路的原始正文覆盖，也不从原始 args.requests 重建。
        const results = output.results.map(result => {
          const plan = prepared[result.index];
          const sourceFields = plan?.sameSource ? { ...plan.sameSource } : plan ? promptSourceFields(plan) : {};
          const request = result.request
            ? { ...result.request, ...(plan?.shotPlan ? { shotPlan: plan.shotPlan } : {}), ...(plan?.imagePlan ? { imagePlan: plan.imagePlan } : {}), ...(plan?.targetNodeId ? { targetNodeId: plan.targetNodeId } : {}), ...sourceFields }
            : plan ? { ...snapshotRequest(plan), ...sourceFields } : undefined;
          return { ...result, ...(request ? { request } : {}) };
        });
        const text = results.map(item => {
          const contextIr = contextIrResultText(item.contextIr);
          if (item.error) return `第 ${item.index + 1} 条失败：${item.error}${contextIr}`;
          if (!item.media?.length) return `第 ${item.index + 1} 条：未返回产物${contextIr}`;
          return item.media.map(asset => `第 ${item.index + 1} 条：${mediaResultText([asset], item.request?.ratio)}`).join("\n") + contextIr;
        }).join("\n\n");
        const notice = batchNotices.length ? `\n\n提示：${batchNotices.join("；")}` : "";
        return { content: [{ type: "text", text: `${text}${notice}` }], details: { ...output, results } };
      },
    };
    return [listTool, ...generationTools.map<ToolDefinition>(operation => ({
      name: operation.name,
      label: operation.label,
      description: `${operation.description}同一镜头生成或重生成时传入 storyboardUpsert 返回的 shotId；流水线 targetNodeId 只有一个上游分镜时会自动继承。可选参数受模型能力约束，调用前先查 listMediaModels。providerId 和 modelId 必须来自 listMediaModels；带 targetNodeId 且两者都省略时，先继承目标节点当前的 providerId/modelId/mode，目标节点没有有效配置才使用用户偏好或能力匹配；不能默认取列表首项。引用素材的 path 及 outputDirectory 均为工作区相对路径；省略输出目录使用默认媒体目录。等待生成完成后返回已保存的文件路径，不返回 Base64。媒体生成有全局并发上限（settings.maxParallel，默认 2），超出的调用由服务端自动排队；不要为此自行串行或另写限流策略。`,
      promptSnippet: "生成媒体前先查询 listMediaModels，复用实际模型和工作区参考素材。",
      parameters: z.toJSONSchema(operation.parameters, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_id, params, signal) {
        signal?.throwIfAborted();
        const input = operation.parameters.parse(params) as PlanRequest;
        const models = await media.listModels().catch((): MediaModel[] => []);
        const context: GenerationContext = { canvas, files, models, signal, question, toolCallId: _id };
        const prepared = await prepareRequest(context, operation.mediaType as "image" | "video" | "audio", input, media);
        const snapshot = snapshotRequest(prepared);
        // ACT: call.args 与工具参数是同一对象；回写真实快照后，画布落点/版本血缘看到的就是实际提交内容。
        Object.assign(params as Record<string, unknown>, snapshot);
        // ACT: prepareVideo 会从供应商请求里删除内部 targetNodeId，但服务端任务/落点仍需同一目标；
        // 显式目标必须随提交再次传入（服务端仍会校验），自动解析则在服务端按 shotId 完成。
        const serverRequest = { ...prepared.request, ...(prepared.targetNodeId ? { targetNodeId: prepared.targetNodeId } : {}) };
        const outcome: MediaGenerationOutcome = await media[operation.name](serverRequest, signal);
        // ACT: 工具结果必须是合法 JSON；给模型的下一步指令放在结构化 hint 字段，不拼接自然语言。
        if ("blocked" in outcome) return { content: [{ type: "text", text: JSON.stringify(outcome) }], details: outcome };
        // ACT: 服务端可能按能力收敛参数、执行 ContextIR 并锁定正文；节点保存与版本血缘必须使用服务端返回的
        // 同一份最终 resolved，不能再用本次准备链路的原始 prompt 覆盖增强后的正文。
        const sourceFields: Partial<SameSource & PromptSourceMeta> = prepared.sameSource ?? promptSourceFields(prepared);
        const submitted = {
          ...outcome.request,
          ...(prepared.shotPlan ? { shotPlan: prepared.shotPlan } : {}),
          ...(prepared.imagePlan ? { imagePlan: prepared.imagePlan } : {}),
          ...(prepared.targetNodeId ? { targetNodeId: prepared.targetNodeId } : {}),
          ...sourceFields,
        };
        // ACT: 同源元数据与内部 promptLocked 保留在 details.request 供落点/版本使用，但不回写工具参数。
        // hasStartFrame、adapter、角色槽位与 promptLocked 不属于请求 schema，不能污染 call.args。
        const {
          sourceVersion: _sourceVersion, shotPlanHash: _shotPlanHash, promptHash: _promptHash, hasStartFrame: _hasStartFrame,
          promptAdapter: _promptAdapter, promptAdapterRevision: _promptAdapterRevision,
          subjectImageSlots: _subjectImageSlots, subjectSlots: _subjectSlots, promptLocked: _promptLocked, ...toolArgs
        } = submitted;
        Object.assign(params as Record<string, unknown>, toolArgs);
        const shotId = typeof submitted.shotId === "string" ? submitted.shotId : prepared.request.shotId;
        const taggedResult = outcome.media.map(asset => ({ ...asset, ...(shotId ? { shotId } : {}) }));
        const text = mediaResultText(taggedResult, submitted.ratio);
        const notice = prepared.notices.map(item => `\n\n提示：${item}`).join("");
        const shotNotice = shotId ? `\n\n镜头 shotId：${shotId}` : "";
        return { content: [{ type: "text", text: `${text}${shotNotice}${notice}${contextIrResultText(outcome.contextIr)}` }], details: { media: taggedResult, request: submitted, ...(outcome.contextIr ? { contextIr: outcome.contextIr } : {}) } };
      },
    })), batchTool];
  },
} satisfies ToolPlugin;
