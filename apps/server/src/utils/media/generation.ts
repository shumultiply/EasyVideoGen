import { t, translateMessage } from "@/lib/i18n";
import { mkdir, readFile, realpath, rmdir, stat, unlink } from "@easyvideogen/file";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { mediaProviders, type Provider } from "@easyvideogen/providers";
import type { GeneratedMedia, MediaAdapter, MediaGenerationRequest, MediaModel, MediaPromptEnhancement, MediaReference } from "@easyvideogen/tools-scaffold/runtime";
import conf from "@/utils/conf";
import { getMediaProvider, getMediaProviderApiKey, listMediaProviders, loadMediaProviderSource } from "@/utils/media/provider";
import { referenceLimits, registerRequestPolicyFallbackHost } from "@/utils/media/requestPolicy";
import { isBuiltInMediaProvider } from "@/utils/media/builtinProviders";
import { lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { beginGeneration, getProviderPrice } from "@/utils/media/billing";
import { detectMimeType, imageHasAlpha, readPriceReference } from "@/utils/media/priceReference";
import { commitDownloadedAsset, discardDownloadedPart, downloadAssetToPart, readFileHeader } from "@/utils/media/download";
import { hasBlackFrame, workspaceFfmpeg } from "@/utils/media/blackFrame";
import { stripVideoAudio } from "@/utils/media/audioContract";
import { probeMedia } from "@/utils/media/probe";
import { acquireMediaSlot } from "@/utils/media/semaphore";
import { referenceMediaValidationMessage, validateReferenceMedia } from "@/utils/media/validateReferenceMedia";
import { adapterOfModel as registeredModelAdapter } from "@easyvideogen/node-shared/shot";

const maxMediaSize = 100 * 1024 * 1024;
const mediaExtensions: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "image/avif": "avif", "image/bmp": "bmp", "image/tiff": "tiff",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/ogg": "ogv",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/webm": "webm",
  "audio/flac": "flac", "audio/aac": "aac", "audio/mp4": "m4a", "audio/opus": "opus", "audio/pcm": "pcm",
};

function invalid(message: string): never {
  throw Object.assign(new Error(message), { status: 400 });
}

// ACT: 媒体类型加时间戳前缀让文件名排序即时间排序，与节点上传命名一致。
function timestampName(mediaType: string, extension: string) {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}T${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${mediaType}${stamp}-${crypto.randomUUID()}.${extension}`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function imageOptions(value: unknown, pattern: RegExp) {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length <= 64 && item === item.trim() && pattern.test(item)))] : undefined;
}

function modelDefaults(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const duration = typeof record.duration === "number" && Number.isFinite(record.duration) && record.duration > 0 ? record.duration : undefined;
  const resolution = typeof record.resolution === "string" && record.resolution.trim() ? record.resolution.trim() : undefined;
  const ratio = typeof record.ratio === "string" && record.ratio.trim() ? record.ratio.trim() : undefined;
  return duration !== undefined || resolution !== undefined || ratio !== undefined ? { duration, resolution, ratio } : undefined;
}

function disabledParams(value: unknown) {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && !!item.trim()).map(item => item.trim()))] : undefined;
}

function mismatchPolicy(value: unknown) {
  return value === "clamp" || value === "error" ? value : undefined;
}

// ACT: adapter 是模型路由的唯一权威；形状不完整按未登记处理，不能靠供应商/模型字符串回退猜测。
function mediaAdapter(value: unknown): MediaAdapter | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const protocol = typeof record.protocol === "string" ? record.protocol.trim() : "";
  const prompt = typeof record.prompt === "string" ? record.prompt.trim() : "";
  const revision = typeof record.revision === "number" && Number.isInteger(record.revision) && record.revision > 0 ? record.revision : undefined;
  if (!protocol || !prompt || revision === undefined) return undefined;
  const skill = typeof record.skill === "string" && record.skill.trim() ? record.skill.trim() : undefined;
  return { protocol, prompt, revision, ...(skill ? { skill } : {}) };
}

// ACT: 只有声明 apiKey 规则的供应商才需要密钥；自建供应商可无密钥直接列出静态模型。
function requiresApiKey(rules: unknown) {
  return Array.isArray(rules) && rules.some(rule => !!rule && typeof rule === "object" && (rule as { field?: unknown }).field === "apiKey");
}

// ACT: 参考限额定义在 requestPolicy 叶模块，这里只保留原导出名，行为不变。
export { referenceLimits } from "@/utils/media/requestPolicy";

export async function listMediaModels(): Promise<MediaModel[]> {
  const installedProviders = await listMediaProviders();
  const preferences = record(conf.get("settings", {}).mediaModelPreference);
  return installedProviders.flatMap(provider => {
    if (requiresApiKey(provider.rules) && !getMediaProviderApiKey(provider.id)) return [];
    return provider.models.flatMap(model => {
      if (model.type !== "image" && model.type !== "video" && model.type !== "audio") return [];
      const builtIn = (mediaProviders as readonly Provider[]).find(item => item.id === provider.id)?.models.find(item => item.id === model.id);
      const preference = record(preferences[model.type]);
      return [{
        providerId: provider.id, providerLabel: provider.label, modelId: model.id, label: model.label, type: model.type,
        supportsPrice: "supportsPrice" in provider && provider.supportsPrice === true,
        rules: model.rules,
        preferred: preference.providerId === provider.id && preference.modelId === model.id,
        capabilitySource: model.capabilitySource === "user" || model.capabilitySource === "discovered" || model.capabilitySource === "static"
          ? model.capabilitySource : isBuiltInMediaProvider(provider.id) ? "static" : "user",
        capabilitiesUnknown: model.capabilitiesUnknown === true,
        ...(typeof model.discoveryHint === "string" ? { discoveryHint: model.discoveryHint } : {}),
        ...(mediaAdapter(model.adapter) ?? mediaAdapter(registeredModelAdapter(provider.id, model.id)) ? { adapter: mediaAdapter(model.adapter) ?? mediaAdapter(registeredModelAdapter(provider.id, model.id)) } : {}),
        mode: model.mode, durationResolutionMap: model.durationResolutionMap, audio: model.audio,
        ratios: imageOptions(Array.isArray(model.ratios) ? model.ratios
          : model.type === "image" && Array.isArray(model.imageRatios) ? model.imageRatios
          : builtIn?.ratios, /^(?:adaptive|[1-9]\d{0,3}:[1-9]\d{0,3})$/),
        referenceLimits: referenceLimits(model.mode) ?? model.referenceLimits,
        defaults: modelDefaults(model.defaults),
        disabledParams: disabledParams(model.disabledParams),
        mismatchPolicy: mismatchPolicy(model.mismatchPolicy),
        ...(model.type === "audio" ? { voices: model.voices } : {}),
        ...(model.type === "image" ? {
          imageSizes: imageOptions(Array.isArray(model.imageSizes) ? model.imageSizes : builtIn?.imageSizes, /^[^\u0000-\u001f\u007f]+$/),
          imageRatios: imageOptions(Array.isArray(model.imageRatios) ? model.imageRatios : builtIn?.imageRatios, /^[1-9]\d{0,3}:[1-9]\d{0,3}$/),
        } : {}),
      } as MediaModel];
    });
  });
}

export type DerivedReferenceEvidence = {
  path: string;
  sha256: string;
  mimeType: string;
  width: number;
  height: number;
  fileBytes: number;
  base64Bytes: number;
  sourceMimeType: string;
  sourceWidth: number;
  sourceHeight: number;
  sourceBytes: number;
  encoding: "original" | "jpeg" | "webp" | "png";
  reason: "efficient" | "reencode" | "sizeCap" | "http413";
};

export type ProviderRequestEvidence = {
  requests: number;
  requestBodyBytes: (number | null)[];
  responses: { status: number; bodyBytes?: number }[];
};

export type MediaGenerationEvidence = {
  references: DerivedReferenceEvidence[];
  request?: ProviderRequestEvidence;
};

type DerivedReferenceImage = {
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  encoding: DerivedReferenceEvidence["encoding"];
  reason: DerivedReferenceEvidence["reason"];
};

// ACT: 生成参考版优先原尺寸与高质量编码；10 MiB 只是单张灾难上限，仅明确 413 后才按级等比缩小。
const referenceImageCapBytes = 10 * 1024 * 1024;
const referenceImageQuality = 95;
const referenceImageShrinkEdges = [2048, 1536, 1024] as const;
const referenceImageShrinkTtlMs = 30 * 60 * 1000;
const referenceImageShrinkLevels = new Map<string, { level: number; at: number }>();
const referenceTranscodableMimes = new Set(["image/png", "image/bmp", "image/tiff", "image/avif"]);

function inlineBase64Bytes(fileBytes: number) {
  return Math.ceil(fileBytes / 3) * 4;
}

function fitReferenceImage(width: number, height: number, maxEdge: number) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// ACT: 413 缩图等级按工作区 + 供应商 + 模型隔离，避免 A 项目的 413 影响 B 项目的同一张原图。
function referenceShrinkScope(workspace: string, providerId: string | undefined, modelId: string | undefined) {
  return `${workspace}\u0000${providerId ?? ""}\u0000${modelId ?? ""}`;
}

function referenceShrinkKey(scope: string, sha256: string) {
  return `${scope}\u0000${sha256}`;
}

function referenceShrinkLevel(scope: string, sha256: string) {
  const key = referenceShrinkKey(scope, sha256);
  const entry = referenceImageShrinkLevels.get(key);
  if (!entry) return 0;
  if (Date.now() - entry.at > referenceImageShrinkTtlMs) {
    referenceImageShrinkLevels.delete(key);
    return 0;
  }
  return entry.level;
}

function rememberReferenceShrink(scope: string, hashes: readonly string[]) {
  const now = Date.now();
  for (const hash of hashes) {
    const key = referenceShrinkKey(scope, hash);
    const previous = referenceImageShrinkLevels.get(key);
    const level = Math.min((previous && now - previous.at <= referenceImageShrinkTtlMs ? previous.level : 0) + 1, referenceImageShrinkEdges.length);
    referenceImageShrinkLevels.delete(key);
    referenceImageShrinkLevels.set(key, { level, at: now });
  }
  while (referenceImageShrinkLevels.size > 256) referenceImageShrinkLevels.delete(referenceImageShrinkLevels.keys().next().value!);
}

function clearReferenceShrink(scope: string, hashes: readonly string[]) {
  for (const hash of hashes) referenceImageShrinkLevels.delete(referenceShrinkKey(scope, hash));
}

async function encodeReferenceImage(source: Uint8Array, format: "jpeg" | "webp" | "png", options: { maxEdge?: number; quality?: number; lossless?: boolean } = {}) {
  let image = new Bun.Image(source);
  if (options.maxEdge !== undefined) image = image.resize(options.maxEdge, options.maxEdge, { fit: "inside", withoutEnlargement: true });
  if (format === "jpeg") image = image.jpeg({ quality: options.quality ?? referenceImageQuality });
  else if (format === "webp") image = options.lossless ? image.webp({ lossless: true }) : image.webp({ quality: options.quality ?? referenceImageQuality });
  else image = image.png();
  return new Uint8Array(await image.buffer());
}

async function compressReferenceImage(
  source: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
  format: "jpeg" | "webp" | "png",
  reason: DerivedReferenceImage["reason"],
  signal: AbortSignal | undefined,
  options: { edge?: number; quality?: number } = {},
): Promise<DerivedReferenceImage> {
  const originalEdge = Math.max(sourceWidth, sourceHeight);
  let edge = Math.max(1, Math.min(originalEdge, options.edge ?? originalEdge));
  const firstQuality = options.quality ?? referenceImageQuality;
  const qualities = format === "png" ? [0] : firstQuality < referenceImageQuality ? [firstQuality] : [referenceImageQuality, 90, 85, 80];
  const fallbackQuality = format === "png" ? 0 : Math.min(firstQuality, 88);
  let last: DerivedReferenceImage | undefined;
  for (let round = 0; round < 9; round++) {
    for (const quality of round === 0 ? qualities : [fallbackQuality]) {
      signal?.throwIfAborted();
      const bytes = await encodeReferenceImage(source, format, { ...(edge < originalEdge ? { maxEdge: edge } : {}), ...(quality ? { quality } : {}) });
      const dims = edge < originalEdge ? fitReferenceImage(sourceWidth, sourceHeight, edge) : { width: sourceWidth, height: sourceHeight };
      const candidate: DerivedReferenceImage = { bytes, mimeType: `image/${format}`, width: dims.width, height: dims.height, sourceWidth, sourceHeight, encoding: format, reason };
      if (bytes.byteLength <= referenceImageCapBytes) return candidate;
      last = candidate;
    }
    if (edge <= 256 || round === 8) break;
    edge = Math.max(256, Math.floor(edge * 0.85));
  }
  return last!;
}

async function deriveReferenceImage(source: Uint8Array, sourceMimeType: string, level: number, signal?: AbortSignal): Promise<DerivedReferenceImage> {
  let metadata: { width: number; height: number } | undefined;
  try { metadata = await new Bun.Image(source).metadata(); }
  catch { metadata = undefined; }
  signal?.throwIfAborted();
  if (!metadata?.width || !metadata?.height) {
    return { bytes: source, mimeType: sourceMimeType, width: 0, height: 0, sourceWidth: 0, sourceHeight: 0, encoding: "original", reason: "efficient" };
  }
  const sourceWidth = metadata.width;
  const sourceHeight = metadata.height;
  const alpha = imageHasAlpha(source, sourceMimeType);
  const lowDetail = sourceMimeType === "image/png" && (source.byteLength * 8) / (sourceWidth * sourceHeight) < 4;
  const keep = (reason: DerivedReferenceImage["reason"]): DerivedReferenceImage => ({
    bytes: source, mimeType: sourceMimeType, width: sourceWidth, height: sourceHeight, sourceWidth, sourceHeight, encoding: "original", reason,
  });
  const reencoded = (bytes: Uint8Array, mimeType: string, encoding: DerivedReferenceImage["encoding"], reason: DerivedReferenceImage["reason"]): DerivedReferenceImage => ({
    bytes, mimeType, width: sourceWidth, height: sourceHeight, sourceWidth, sourceHeight, encoding, reason,
  });
  if (level > 0) {
    const longEdge = Math.max(sourceWidth, sourceHeight);
    const edge = Math.max(1, Math.min(referenceImageShrinkEdges[Math.min(level, referenceImageShrinkEdges.length) - 1]!, Math.floor(longEdge * 0.75 ** level)));
    const format = lowDetail ? "png" : alpha ? "webp" : "jpeg";
    return compressReferenceImage(source, sourceWidth, sourceHeight, format, "http413", signal, { edge, quality: 88 });
  }
  if (!referenceTranscodableMimes.has(sourceMimeType) && source.byteLength <= referenceImageCapBytes) return keep("efficient");
  if (lowDetail) {
    try {
      const lossless = await encodeReferenceImage(source, "webp", { lossless: true });
      signal?.throwIfAborted();
      if (lossless.byteLength <= referenceImageCapBytes && (source.byteLength > referenceImageCapBytes || lossless.byteLength < source.byteLength)) {
        return reencoded(lossless, "image/webp", "webp", "reencode");
      }
    } catch { signal?.throwIfAborted(); }
    if (source.byteLength <= referenceImageCapBytes) return keep("efficient");
    return compressReferenceImage(source, sourceWidth, sourceHeight, "png", "sizeCap", signal);
  }
  if (alpha) {
    const webp = await encodeReferenceImage(source, "webp", { quality: referenceImageQuality });
    signal?.throwIfAborted();
    if (webp.byteLength <= referenceImageCapBytes && (source.byteLength > referenceImageCapBytes || webp.byteLength < source.byteLength)) {
      return reencoded(webp, "image/webp", "webp", "reencode");
    }
    if (source.byteLength <= referenceImageCapBytes) return keep("efficient");
    return compressReferenceImage(source, sourceWidth, sourceHeight, "webp", "sizeCap", signal);
  }
  const jpeg = await encodeReferenceImage(source, "jpeg", { quality: referenceImageQuality });
  signal?.throwIfAborted();
  if (jpeg.byteLength <= referenceImageCapBytes && jpeg.byteLength < source.byteLength) return reencoded(jpeg, "image/jpeg", "jpeg", "reencode");
  if (source.byteLength <= referenceImageCapBytes) return keep("efficient");
  return compressReferenceImage(source, sourceWidth, sourceHeight, "jpeg", "sizeCap", signal);
}

async function readReferenceWithEvidence(
  cwd: string,
  reference: MediaReference,
  mediaType: string,
  signal: AbortSignal | undefined,
  evidence: DerivedReferenceEvidence[] | undefined,
  shrink: boolean,
  scope?: string,
): Promise<Extract<MediaInput, { type: "base64" }>> {
  signal?.throwIfAborted();
  const { path } = await resolveWorkspacePath(cwd, reference.path);
  const info = await stat(path);
  if (!info.isFile() || info.size > maxMediaSize) invalid("参考媒体须为不超过 100 MB 的文件");
  const bytes = await readFile(path, { signal });
  if (!bytes.length || bytes.length > maxMediaSize) invalid("参考媒体为空或超过 100 MB");
  const mimeType = detectMimeType(bytes, reference.mimeType);
  if (!mimeType.startsWith(`${mediaType}/`)) invalid(t`参考媒体类型须为 ${mediaType}`);
  if (mediaType !== "image") return { type: "base64", data: bytes.toString("base64"), mimeType, name: reference.path };
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const derived = await deriveReferenceImage(bytes, mimeType, shrink && scope ? referenceShrinkLevel(scope, sha256) : 0, signal);
  signal?.throwIfAborted();
  evidence?.push({
    path: reference.path, sha256, mimeType: derived.mimeType, width: derived.width, height: derived.height,
    fileBytes: derived.bytes.byteLength, base64Bytes: inlineBase64Bytes(derived.bytes.byteLength),
    sourceMimeType: mimeType, sourceWidth: derived.sourceWidth, sourceHeight: derived.sourceHeight, sourceBytes: bytes.byteLength,
    encoding: derived.encoding, reason: derived.reason,
  });
  return { type: "base64", data: Buffer.from(derived.bytes).toString("base64"), mimeType: derived.mimeType, name: reference.path };
}

/** 生成参考版：读原图后在请求内派生传输字节（内存中，不落盘、不登记素材）；原图路径与身份不变。 */
export async function readReference(cwd: string, reference: MediaReference, mediaType: string, signal?: AbortSignal): Promise<Extract<MediaInput, { type: "base64" }>> {
  return readReferenceWithEvidence(cwd, reference, mediaType, signal, undefined, false);
}

function generationReferenceReader(evidence: DerivedReferenceEvidence[], scope: string) {
  return (cwd: string, reference: MediaReference, mediaType: string, signal?: AbortSignal) =>
    readReferenceWithEvidence(cwd, reference, mediaType, signal, evidence, true, scope);
}

type PreparedAsset =
  | { kind: "bytes"; bytes: Uint8Array; mimeType: string }
  | { kind: "part"; partPath: string; bytes: number; mimeType: string };

function validateMedia(mediaType: "image" | "video", bytes: number, mimeType: string) {
  if (!bytes || bytes > maxMediaSize) qualityFailure("生成文件为空或超过 100 MB");
  if (!mimeType.startsWith(`${mediaType}/`) || !mediaExtensions[mimeType]) qualityFailure("生成结果不是支持的图片、视频或音频格式");
}

type ExpectedResolution = { width: number; height: number } | { shortEdge: number };

type GeneratedVideoContract = {
  durationSeconds?: number;
  requestedDurationSeconds?: number;
  sourceDurationSeconds?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  audioVerified?: boolean;
  sampleAspectRatio?: string;
  displayAspectRatio?: string;
  displayAspectRatioValue?: number;
  displayAspectRatioSource?: "stream" | "sar" | "unknown";
  aspectRatioConfirmed?: boolean;
  aspectRatioUnknownReason?: string;
  originalPath?: string;
  audioRemoval?: "ffmpeg-stream-copy";
  originalDurationSeconds?: number;
  originalAudioStreams?: Awaited<ReturnType<typeof probeMedia>>["audioStreams"];
};

function aspectRatioValue(value: string | undefined) {
  if (!value || value.trim().toLowerCase() === "adaptive") return undefined;
  const matched = /^(\d+)\s*:\s*(\d+)$/.exec(value.trim());
  if (!matched) return undefined;
  const numerator = Number(matched[1]);
  const denominator = Number(matched[2]);
  return numerator > 0 && denominator > 0 ? numerator / denominator : undefined;
}

function expectedResolution(resolution: string | undefined): ExpectedResolution | undefined {
  if (!resolution) return undefined;
  const dimensions = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.exec(resolution.trim());
  if (dimensions) return { width: Number(dimensions[1]), height: Number(dimensions[2]) };
  const tier = /^(\d+)\s*p$/i.exec(resolution.trim());
  if (tier) return { shortEdge: Number(tier[1]) };
  const cinemaTier = /^(2|4|8)\s*k$/i.exec(resolution.trim());
  if (cinemaTier) return { shortEdge: { 2: 1440, 4: 2160, 8: 4320 }[Number(cinemaTier[1]) as 2 | 4 | 8] };
  return undefined;
}

// ACT: 未声明 imageSizes 的图片模型不会把 WIDTHxHEIGHT 当成精确像素合同；旧节点残留尺寸只能记警告，不能把已生成成功的图判失败。
async function imagePixelSizeIsExactContract(request: MediaGenerationRequest) {
  const size = typeof request.size === "string" ? request.size.trim() : "";
  if (!size || !/^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.test(size)) return true;
  const providerId = typeof request.providerId === "string" ? request.providerId.trim() : "";
  const modelId = typeof request.modelId === "string" ? request.modelId.trim() : "";
  if (!providerId || !modelId) return true;
  try {
    const provider = await getMediaProvider(providerId);
    const model = provider.models.find(item => item.id === modelId && item.type === "image");
    return Array.isArray(model?.imageSizes) && model.imageSizes.length > 0;
  } catch {
    return true;
  }
}

function qualityFailure(message: string): never {
  throw Object.assign(new Error(message), { failureType: "quality" as const });
}

async function prepareAsset(
  asset: MediaAsset,
  mediaType: "image" | "video",
  partDirectory: string,
  checkpointKey: string,
  signal?: AbortSignal,
  refreshAsset?: () => Promise<{ url: string; headers?: Record<string, string> } | null>,
): Promise<PreparedAsset> {
  if (!asset || asset.mediaType !== mediaType) qualityFailure("供应商返回的媒体类型不正确");
  if (asset.type === "url") {
    if (!/^https?:\/\//i.test(asset.url)) qualityFailure("生成结果必须使用 HTTP 或 HTTPS 地址");
    const downloaded = await downloadAssetToPart({
      url: asset.url, partDirectory, checkpointKey, maxBytes: maxMediaSize, signal,
      ...(asset.downloadHeaders ? { headers: asset.downloadHeaders } : {}),
      ...(refreshAsset ? { refreshAsset } : {}),
    });
    try {
      // ACT: 下载响应为空不是“生成文件已损坏”的终态证据；保留原订单，下一次按原句柄重新查询和下载。
      if (downloaded.bytes === 0) {
        throw Object.assign(new Error("生成文件下载内容为空，保留原订单稍后重试"), { failureType: "networkError" as const });
      }
      const responseMimeType = downloaded.mimeType.split(";")[0].trim().toLowerCase();
      const fallback = responseMimeType && responseMimeType !== "application/octet-stream" ? downloaded.mimeType : asset.mimeType ?? "";
      const mimeType = detectMimeType(await readFileHeader(downloaded.partPath), fallback);
      validateMedia(mediaType, downloaded.bytes, mimeType);
      return { kind: "part", partPath: downloaded.partPath, bytes: downloaded.bytes, mimeType };
    } catch (error) {
      // 完整但不合法的产物体不留 .part，避免下次续传继续使用坏内容；共享下载只由发起者清理。
      await discardDownloadedPart(downloaded);
      throw error;
    }
  }
  let bytes: Uint8Array;
  let mimeType = asset.mimeType ?? "";
  if (asset.type === "base64") {
    const data = /^data:([^;,]+);base64,([\s\S]+)$/.exec(asset.data);
    const content = (data?.[2] ?? asset.data).replace(/\s/g, "");
    if (content.length > Math.ceil(maxMediaSize / 3) * 4 || !/^[a-zA-Z0-9+/]*={0,2}$/.test(content) || content.length % 4 === 1) qualityFailure("生成结果的 base64 内容无效或超过 100 MB");
    bytes = Buffer.from(content, "base64");
    mimeType = data?.[1] ?? mimeType;
  } else if (asset.type === "binary" && ArrayBuffer.isView(asset.data) && asset.data.BYTES_PER_ELEMENT === 1) {
    bytes = asset.data;
  } else { qualityFailure("供应商返回了无效的媒体结果"); }
  mimeType = detectMimeType(bytes, mimeType);
  validateMedia(mediaType, bytes.byteLength, mimeType);
  return { kind: "bytes", bytes, mimeType };
}

async function prepareRequest<T>(directory: string | undefined, mediaType: "image" | "video", request: MediaGenerationRequest & { modelId: string },
  read: (cwd: string, reference: MediaReference, type: string, signal?: AbortSignal) => Promise<T>, signal?: AbortSignal,
  options: { parallelReferences?: boolean } = {}) {
  // ACT: 图片与视频都保留引用映射；普通参考图不依赖 {{ref N}} 方言，只有实际使用专用标记时才检查支持。
  const referenceOrder = request.referenceOrder;
  if (referenceOrder) {
    const media = { image: request.images, video: request.videos, audio: request.audios };
    for (const [index, reference] of referenceOrder.entries()) {
      if (mediaType === "image" && reference.type !== "image") {
        invalid(`图片生成不支持 ${reference.type} 引用，请只保留 images 与图片引用顺序`);
      }
      const available = reference.type === "text" || ("index" in reference
        ? Number.isSafeInteger(reference.index) && reference.index >= 0 && !!media[reference.type]?.[reference.index]
        : !!request[reference.type]);
      if (!available) invalid(`参考 ${index + 1} 指向的素材不存在，请重新选择引用`);
    }
  }
  for (const match of request.prompt.matchAll(/\{\{ref (\d+)\}\}/g)) {
    if (!referenceOrder?.[Number(match[1]) - 1]) invalid(`引用标记 ${match[0]} 没有对应素材，请重新选择引用`);
  }
  const references = async (items: MediaReference[] | undefined, type: string) => {
    if (!items?.length) return items ? [] : undefined;
    if (!directory) invalid("参考媒体需要工作目录");
    // ACT: 报价元信息探测最多并行 4 项；提交读取完整媒体内容仍串行，避免大批素材并发占用内存/带宽。
    const result = new Array<T>(items.length);
    if (options.parallelReferences) {
      let nextIndex = 0;
      const worker = async () => {
        while (true) {
          signal?.throwIfAborted();
          const index = nextIndex++;
          if (index >= items.length) return;
          result[index] = await read(directory, items[index], type, signal);
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
    } else {
      for (const [index, item] of items.entries()) result[index] = await read(directory, item, type, signal);
    }
    return result;
  };
  const images = await references(request.images, "image");
  if (mediaType === "image") return {
    type: "image" as const, model: request.modelId, prompt: request.prompt, images, ratio: request.ratio, size: request.size, other: request.other, adapter: request.adapter,
    ...(referenceOrder ? { referenceOrder } : {}),
  };
  return {
    type: "video" as const, model: request.modelId, prompt: request.prompt, images, other: request.other, adapter: request.adapter,
    ...(request.promptLocked ? { promptLocked: true } : {}),
    ...(referenceOrder ? { referenceOrder } : {}),
    videos: await references(request.videos, "video"), audios: await references(request.audios, "audio"),
    firstFrame: (await references(request.firstFrame ? [request.firstFrame] : undefined, "image"))?.[0],
    lastFrame: (await references(request.lastFrame ? [request.lastFrame] : undefined, "image"))?.[0],
    ratio: request.ratio, resolution: request.resolution, duration: request.duration, generateAudio: request.generateAudio,
    ...(request.negativePrompt ? { negativePrompt: request.negativePrompt } : {}), mode: request.mode,
  };
}

function preferredRequest<T extends MediaGenerationRequest>(request: T, mediaType: "image" | "video"): T & { providerId: string; modelId: string } {
  if (request.providerId && request.modelId) return request as T & { providerId: string; modelId: string };
  // ACT: providerId 与 modelId 成对回落用户偏好；只指定其一会跨供应商错配，直接报明确错误。
  if (request.providerId || request.modelId) invalid(t`供应商与模型必须同时指定`);
  const selected = record(record(conf.get("settings", {}).mediaModelPreference)[mediaType]);
  const providerId = typeof selected.providerId === "string" ? selected.providerId : "";
  const modelId = typeof selected.modelId === "string" ? selected.modelId : "";
  if (!providerId || !modelId) invalid(t`未指定媒体模型，且未在媒体模型设置中配置默认${translateMessage({ image: "图片", video: "视频" }[mediaType])}模型`);
  return { ...request, providerId, modelId };
}

export function resolveMediaRequest<T extends MediaGenerationRequest>(request: T, mediaType: "image" | "video") {
  return preferredRequest(request, mediaType);
}

// ACT: 缺少显式模型或保存偏好时，只按真实能力筛选；恰好一个匹配才采用，多个或无匹配都要求选择，绝不取列表首项。
function tokenEqual(left: string, right: string) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function sameTokenList(values: string[] | undefined, value: string) {
  return values?.some(item => tokenEqual(item, value)) ?? false;
}

// ACT: 图片 mode 只有 "text" 表示不支持参考图；带参考图的请求不能匹配这种模型。
function textOnlyImageModel(model: MediaModel) {
  const modes = Array.isArray(model.mode) ? model.mode : [];
  return modes.length > 0 && modes.every(mode => mode === "text");
}

function requestReferenceCount(request: MediaGenerationRequest) {
  return (request.images?.length ?? 0) + (request.videos?.length ?? 0) + (request.audios?.length ?? 0)
    + (request.firstFrame ? 1 : 0) + (request.lastFrame ? 1 : 0);
}

function modelFits(model: MediaModel, request: MediaGenerationRequest, mediaType: "image" | "video") {
  if (model.type !== mediaType) return false;
  const limits = model.referenceLimits;
  for (const [type, items] of [["image", request.images], ["video", request.videos], ["audio", request.audios]] as const) {
    const limit = limits?.[type];
    if (limit !== undefined && (items?.length ?? 0) > limit) return false;
  }
  if (mediaType === "image" && textOnlyImageModel(model) && requestReferenceCount(request) > 0) return false;
  const modes = Array.isArray(model.mode) ? model.mode : [];
  if (request.mode !== undefined && modes.length && !modes.some(mode => JSON.stringify(mode) === JSON.stringify(request.mode))) return false;
  const durations = model.durationResolutionMap ?? [];
  const allowedDurations = [...new Set(durations.flatMap(item => item.duration))];
  if (request.duration !== undefined && allowedDurations.length && !allowedDurations.includes(request.duration)) return false;
  if (request.resolution) {
    const allowed = [...new Set(durations.filter(item => request.duration === undefined || item.duration.includes(request.duration)).flatMap(item => item.resolution))];
    if (allowed.length && !sameTokenList(allowed, request.resolution)) return false;
  }
  if (request.ratio) {
    const ratios = mediaType === "image" ? model.imageRatios ?? model.ratios : model.ratios;
    if (ratios?.length && !sameTokenList(ratios, request.ratio)) return false;
  }
  if (request.size && mediaType === "image" && model.imageSizes?.length && !sameTokenList(model.imageSizes, request.size)) return false;
  if (request.generateAudio === true && model.audio === false) return false;
  return true;
}

// ACT: 未登记 adapter 的模型在模型解析阶段就拒绝；不能回退 generic 后继续计费。
async function attachModelAdapter<T extends MediaGenerationRequest>(request: T & { providerId: string; modelId: string }, mediaType: "image" | "video") {
  // ACT: 版本化 adapter 只约束视频协议；图片仍由供应商适配文件处理参数，不强制登记正文方言。
  if (mediaType !== "video") return request;
  if (request.adapter) return request;
  const provider = await getMediaProvider(request.providerId);
  const model = provider.models.find(item => item.id === request.modelId && item.type === mediaType);
  if (!model) invalid("所选媒体模型不存在或类型不匹配，请重新选择");
  const adapter = mediaAdapter(model.adapter) ?? mediaAdapter(registeredModelAdapter(request.providerId, request.modelId));
  if (!adapter) {
    invalid(`模型 ${request.providerId}/${request.modelId} 未登记版本化 adapter，已拒绝提交；请更新供应商适配文件后再生成`);
  }
  return { ...request, adapter };
}

async function resolveMediaRequestWithFallbackImpl<T extends MediaGenerationRequest>(request: T, mediaType: "image" | "video") {
  if (request.providerId || request.modelId) return attachModelAdapter(resolveMediaRequest(request, mediaType), mediaType);
  const selected = record(record(conf.get("settings", {}).mediaModelPreference)[mediaType]);
  if (selected.providerId || selected.modelId) {
    const preferred = resolveMediaRequest(request, mediaType);
    // ACT: 保存偏好也只是偏好，必须与本次参考数、mode、时长、分辨率、比例同样经过能力匹配；
    // 不匹配时不能因为“设置里有偏好”就绕过 modelFits。
    const models = await listMediaModels();
    const model = models.find(item => item.type === mediaType && item.providerId === preferred.providerId && item.modelId === preferred.modelId);
    if (model && modelFits(model, preferred, mediaType)) return attachModelAdapter(preferred, mediaType);
  }
  const models = (await listMediaModels()).filter(model => modelFits(model, request, mediaType));
  if (models.length === 1) return attachModelAdapter({ ...request, providerId: models[0].providerId, modelId: models[0].modelId }, mediaType);
  const label = translateMessage({ image: "图片", video: "视频" }[mediaType]);
  if (!models.length) invalid(t`没有满足本次${label}需求的可用模型，请先选择模型或在媒体模型设置中配置默认${label}模型`);
  invalid(t`存在多个满足本次${label}需求的模型，请在方案中明确选择：${models.slice(0, 8).map(model => `${model.providerId}/${model.modelId}`).join("、")}${models.length > 8 ? " 等" : ""}`);
}

async function configuredProvider(request: { providerId: string; modelId: string }, mediaType: "image" | "video", signal?: AbortSignal, directory?: string) {
  const info = await getMediaProvider(request.providerId);
  if (!info.models.some(model => model.id === request.modelId && model.type === mediaType)) invalid("所选媒体模型不存在或类型不匹配，请重新选择");
  const configurations = record(conf.get("settings", {}).mediaProviderConfigs);
  return loadMediaProviderSource(info.source, record(configurations[info.id]), signal, undefined, directory);
}

function contextIrCheck(request: MediaGenerationRequest & { providerId: string; modelId: string }, sourceRatio?: string): VideoPromptEnhancementRequest {
  return {
    model: request.modelId,
    ...(request.ratio !== undefined ? { ratio: request.ratio } : {}),
    ...(sourceRatio !== undefined ? { sourceRatio } : {}),
    ...(request.promptLocked ? { promptLocked: true } : {}),
    hasFirstFrame: Boolean(request.firstFrame),
    hasLastFrame: Boolean(request.lastFrame),
    imageCount: request.images?.length ?? 0,
    videoCount: request.videos?.length ?? 0,
    audioCount: request.audios?.length ?? 0,
  };
}

/** 只读判断本次剧情镜头是否会启用独立计费的 ContextIR；启用时在同一宿主调用内完成比例合同预检，不发请求。 */
export async function contextIrEnabled(cwd: string, request: MediaGenerationRequest & { providerId: string; modelId: string }, sourceRatio?: string, signal?: AbortSignal) {
  if (request.purpose !== "narrativeShot" || request.promptLocked === true) return false;
  const provider = await configuredProvider(request, "video", signal, cwd);
  const enhancer = provider.videoPromptEnhancer;
  if (!enhancer) return false;
  const check = contextIrCheck(request, sourceRatio);
  if (!enhancer.enabled(check)) return false;
  // ACT: T2VA 缺少/adaptive/非法 ratio 在第一次付费授权卡之前抛出；I2VA/R2VA 不套用必填规则。
  enhancer.validate(check);
  return true;
}

/**
 * 执行一次 ContextIR 预处理并返回供应商真实结果。
 * ACT: 媒体准备在提交前完成；供应商只提交一次且不自动重试；创建前明确失败返回 failed，可能已受理的状态不明返回 unknown。
 */
export async function enhanceContextIr(cwd: string, request: MediaGenerationRequest & { providerId: string; modelId: string }, sourceRatio?: string, signal?: AbortSignal): Promise<MediaPromptEnhancement> {
  if (request.purpose !== "narrativeShot" || request.promptLocked === true) return { status: "disabled" };
  const directory = await realpath(cwd);
  const provider = await configuredProvider(request, "video", signal, directory);
  const enhancer = provider.videoPromptEnhancer;
  if (!enhancer) return { status: "disabled" };
  // ACT: 与第一次授权前复用同一个 provider 纯预检；必须在读取媒体和 enhancer.run 网络请求之前再执行一次。
  enhancer.validate(contextIrCheck(request, sourceRatio));
  const prepared = await prepareRequest(directory, "video", request, generationReferenceReader([], referenceShrinkScope(directory, request.providerId, request.modelId)), signal);
  const { type: _type, ...videoRequest } = prepared;
  try {
    const outcome = await enhancer.run(videoRequest as VideoRequest);
    if (outcome.status === "succeeded" && !outcome.prompt.trim()) return { status: "failed", error: "ContextIR 返回了空增强 Prompt" };
    return outcome;
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    // ACT: 合同预检错误必须在授权后保持原样，不能降级成“状态不明”让用户误以为供应商已受理。
    if (typeof (error as { code?: unknown }).code === "string" && (error as { code: string }).code === "CONTEXT_IR_CONTRACT") throw error;
    // ACT: 异常无法证明供应商未受理，按状态不明阻止本次视频提交，绝不在这里自动重试或重新提交。
    return { status: "unknown", error: `ContextIR 调用异常，状态不明：${error instanceof Error ? error.message : String(error)}` };
  }
}

async function preparePriceRequest(directory: string | undefined, mediaType: "image" | "video", request: MediaGenerationRequest & { modelId: string }, signal?: AbortSignal) {
  const prepared = await prepareRequest(directory, mediaType, request, readPriceReference, signal, { parallelReferences: true });
  if (prepared.type === "video") delete prepared.referenceOrder;
  return prepared;
}

export async function getMediaPrice(directory: string | undefined, mediaType: "image" | "video", request: MediaGenerationRequest, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(15000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const validation = await validateReferenceMedia(directory, mediaType, request, combined);
    if (validation.issues.length) {
      throw Object.assign(new Error(referenceMediaValidationMessage(validation.issues)), { status: 400, data: { issues: validation.issues } });
    }
    const { providerId, modelId } = validation.request;
    if (!providerId || !modelId) invalid("所选媒体模型不存在或类型不匹配，请重新选择");
    const priceRequest = { ...request, ...validation.request, providerId, modelId };
    const provider = await configuredProvider(priceRequest, mediaType, combined, directory);
    if (!provider.getPrice) return null;
    const prepared = await preparePriceRequest(directory, mediaType, priceRequest, combined);
    combined.throwIfAborted();
    return await getProviderPrice(provider, prepared, combined);
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new Error("读取参考媒体信息超时，请稍后重试");
    throw error;
  }
}

// ACT: 供应商可选返回句柄；这里按结构判断，避免把空数组或异常对象误认为句柄。
function jobHandle(value: MediaAsset[] | ProviderJobHandle): value is ProviderJobHandle {
  return !Array.isArray(value) && typeof value === "object" && value !== null
    && typeof (value as ProviderJobHandle).providerJobId === "string" && !!(value as ProviderJobHandle).providerJobId.trim();
}

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export type AssetDownloadOptions = {
  /** 稳定断点前缀（如 `job:<providerJobId>`）；缺省按 URL 记录断点。 */
  checkpointPrefix?: string;
  /** 签名 URL 过期时重新取该下标的产物；返回 null 表示无法换链。 */
  refreshAsset?: (index: number) => Promise<MediaAsset | null>;
};

// ACT: 逐个下载并校验产物；URL 产物先落 .parts 检查点再原子改名。任一步失败只回滚本次创建的正式文件，断点保留供续传。
async function writeGeneratedAssets(
  directory: string,
  outputDirectory: string,
  mediaType: "image" | "video",
  assets: MediaAsset[],
  request: MediaGenerationRequest,
  signal?: AbortSignal,
  options: AssetDownloadOptions = {},
) {
  const written: string[] = [];
  const result: GeneratedMedia[] = [];
  const output = await resolveWorkspacePath(directory, outputDirectory, true);
  const partDirectory = join(output.path, ".parts");
  const exactPixelSize = mediaType === "image" ? await imagePixelSizeIsExactContract(request) : true;
  try {
    for (const [index, asset] of assets.entries()) {
      signal?.throwIfAborted();
      // ACT: 默认按「媒体类型 + 序号 + URL」分键；仅按 URL 会让不同素材（甚至图片/视频）
      // 共享同一 .part，先提交者 rename 走后，后到者 commit 会 ENOENT。
      const checkpointKey = options.checkpointPrefix ? `${options.checkpointPrefix}:${index}` : asset.type === "url" ? `${mediaType}:${index}:${asset.url}` : "";
      const prepared = await prepareAsset(asset, mediaType, partDirectory, checkpointKey, signal,
        options.refreshAsset ? async () => {
          const next = await options.refreshAsset!(index);
          return next && next.type === "url" ? { url: next.url, ...(next.downloadHeaders ? { headers: next.downloadHeaders } : {}) } : null;
        } : undefined);
      signal?.throwIfAborted();
      const file = join(outputDirectory, timestampName(mediaType, mediaExtensions[prepared.mimeType]));
      await mkdir(output.path, { recursive: true });
      // 新产物文件此刻尚不存在（父目录已 mkdir），解析写路径必须允许缺失。
      const { path } = await resolveWorkspacePath(directory, file, true);
      const release = lockWorkspaceFiles([path]);
      try {
        signal?.throwIfAborted();
        if (prepared.kind === "part") await commitDownloadedAsset(prepared.partPath, path);
        else await writeWorkspaceFile(path, prepared.bytes, true);
        written.push(path);
        const relativePath = relative(directory, path).replace(/\\/g, "/");
        const warnings: string[] = [];
        let probe: Awaited<ReturnType<typeof probeMedia>> | undefined;
        let deliveredProbe: Awaited<ReturnType<typeof probeMedia>> | undefined;
        let imageWidth: number | undefined;
        let imageHeight: number | undefined;
        if (mediaType === "image") {
          // ACT: 请求 2K 不等于产物一定 2K；落盘后读取真实宽高，并把档位与实际尺寸的差值如实记录。
          try {
            const metadata = await new Bun.Image(path).metadata();
            if (!metadata.width || !metadata.height) qualityFailure("生成图片无法解析宽高");
            imageWidth = metadata.width;
            imageHeight = metadata.height;
            const expected = expectedResolution(request.size);
            if (expected && "width" in expected
              && (Math.abs(metadata.width - expected.width) > 2 || Math.abs(metadata.height - expected.height) > 2)) {
              if (exactPixelSize) qualityFailure(`生成图片尺寸为 ${metadata.width}x${metadata.height}，请求为 ${expected.width}x${expected.height}`);
              else warnings.push(`请求尺寸 ${request.size}，实际产物为 ${metadata.width}x${metadata.height}；当前模型未声明该像素尺寸，已按真实宽高记录`);
            }
            if (expected && "shortEdge" in expected && Math.abs(Math.min(metadata.width, metadata.height) - expected.shortEdge) > 2) {
              warnings.push(`请求尺寸档位 ${request.size}，实际产物为 ${metadata.width}x${metadata.height}；档位由供应商解释，已按真实宽高记录`);
            }
          } catch (error) {
            if (error && typeof error === "object" && (error as { failureType?: unknown }).failureType === "quality") throw error;
            qualityFailure("生成图片无法解析宽高，文件可能已损坏");
          }
        }
        if (mediaType !== "image") {
          probe = await probeMedia(path, mediaType);
          deliveredProbe = probe;
          if (probe.available && !probe.degraded) {
            // ACT: ffprobe 已执行但文件无法解析/缺流是技术失败；不能与“探测工具不可用”共用降级路径。
            if (!probe.hasStream) qualityFailure(probe.error ? `生成产物无法解析：${probe.error}` : `生成产物缺少${mediaType === "video" ? "视频" : "音频"}流`);
            if (!probe.duration) qualityFailure("生成产物时长无效");
            if (mediaType === "video" && (!probe.width || !probe.height)) qualityFailure("生成产物分辨率无效");
          } else {
            warnings.push(`媒体探测不可用（${probe.error ?? "未检测到可用的 ffprobe"}），已跳过规格验收，请人工确认`);
          }
        }
        let deliveredRelativePath = relativePath;
        let audioRemoved = false;
        const originalAudioStreams = probe?.audioStreams ?? [];
        const originalDuration = probe?.duration;
        if (mediaType === "video") {
          if (probe?.available && !probe.degraded) {
            // ACT: generateAudio=false 是交付合同，不是供应商提示；带音轨时必须无损移除并复探，不能只记录 warning。
            if (request.generateAudio === false && probe.audioStreams.length > 0) {
              let stripped: Awaited<ReturnType<typeof stripVideoAudio>>;
              try {
                stripped = await stripVideoAudio(directory, relativePath, signal);
              } catch (error) {
                qualityFailure(`生成产物带音轨，但无损移除失败：${error instanceof Error ? error.message : String(error)}`);
              }
              const processed = await probeMedia(stripped.absolutePath, "video");
              if (!processed.available || processed.degraded) {
                await unlink(stripped.absolutePath).catch(() => {});
                qualityFailure(`去音轨后无法探测产物：${processed.error ?? "ffprobe 不可用"}`);
              }
              if (!processed.hasStream) {
                await unlink(stripped.absolutePath).catch(() => {});
                qualityFailure("去音轨后缺少视频流");
              }
              if (processed.audioStreams.length) {
                await unlink(stripped.absolutePath).catch(() => {});
                qualityFailure("去音轨后仍检测到音频流");
              }
              if (!processed.duration) {
                await unlink(stripped.absolutePath).catch(() => {});
                qualityFailure("去音轨后时长无效");
              }
              if (!processed.width || !processed.height) {
                await unlink(stripped.absolutePath).catch(() => {});
                qualityFailure("去音轨后分辨率无效");
              }
              if (typeof processed.duration === "number" && typeof probe.duration === "number" && Math.abs(processed.duration - probe.duration) > 0.1) {
                await unlink(stripped.absolutePath).catch(() => {});
                qualityFailure(`去音轨后时长从 ${probe.duration.toFixed(3)}s 变为 ${processed.duration.toFixed(3)}s`);
              }
              if (processed.width !== probe.width || processed.height !== probe.height) {
                await unlink(stripped.absolutePath).catch(() => {});
                qualityFailure(`去音轨后分辨率从 ${probe.width}x${probe.height} 变为 ${processed.width}x${processed.height}`);
              }
              written.push(stripped.absolutePath);
              deliveredRelativePath = stripped.relativePath;
              deliveredProbe = processed;
              audioRemoved = true;
              const audioDescription = probe.audioStreams.map(item => [item.codec, item.channels ? `${item.channels}ch` : "", item.sampleRate ? `${item.sampleRate}Hz` : ""].filter(Boolean).join(" ")).join("、");
              warnings.push(`产物原带 ${probe.audioStreams.length} 条音频流${audioDescription ? `（${audioDescription}）` : ""}，已用 FFmpeg 无损移除；原文件保留：${relativePath}`);
            }
          } else if (request.generateAudio === false) {
            qualityFailure(`无法探测音轨，不能确认 generateAudio=false 的无音频产物（${probe?.error ?? "未检测到可用的 ffprobe"}）`);
          }
        }
        if (deliveredProbe?.available && !deliveredProbe.degraded) {
          const current = deliveredProbe;
          if (mediaType === "video") {
            const expected = expectedResolution(request.resolution);
            if (expected && "width" in expected
              && (Math.abs(current.width! - expected.width) > 2 || Math.abs(current.height! - expected.height) > 2)) {
              qualityFailure(`生成产物分辨率为 ${current.width}x${current.height}，请求为 ${expected.width}x${expected.height}`);
            }
            if (expected && "shortEdge" in expected && Math.abs(Math.min(current.width!, current.height!) - expected.shortEdge) > 2) {
              qualityFailure(`生成产物分辨率为 ${current.width}x${current.height}，请求档位为 ${request.resolution}`);
            }
            const requestedRatio = aspectRatioValue(request.ratio);
            if (current.displayAspectRatioValue !== undefined && requestedRatio !== undefined) {
              const delta = Math.abs(current.displayAspectRatioValue - requestedRatio) / requestedRatio;
              if (delta > 0.01) {
                // ACT: 供应商实际画幅与请求不一致时保留真实产物，不自动重新付费生成；由现有时间轴导出按节点比例等比补边。
                warnings.push(`供应商实际输出 DAR ${current.displayAspectRatio ?? current.displayAspectRatioValue}（${current.width}x${current.height}）与请求比例 ${request.ratio} 不一致；已保留真实产物，不自动重投，导出时按目标比例等比补边`);
              }
            }
            if (current.displayAspectRatioValue === undefined) {
              warnings.push(`ffprobe 未返回可用的 SAR/DAR，画幅比例未确认（实际 ${current.width}x${current.height}${request.ratio ? `，请求 ${request.ratio}` : ""}）`);
            }
            // ACT: generateAudio=true 同样是交付合同；缺音轨要留痕，不能把静音产物当成功交付。
            if (request.generateAudio === true && current.audioStreams.length === 0) {
              warnings.push("请求生成有声视频，但产物没有音轨；已保留产物，请人工确认或重新生成");
            }
          }
          if (request.duration && current.duration) {
            const delta = Math.abs(current.duration - request.duration);
            if (delta > Math.max(0.5, request.duration * 0.1)) {
              qualityFailure(`生成产物时长为 ${current.duration.toFixed(3)} 秒，请求时长为 ${request.duration} 秒`);
            }
            if (delta > 0.05) {
              warnings.push(`请求时长 ${request.duration}s，实际源时长 ${current.duration.toFixed(3)}s；已按真实时长记录，默认按完整源时长插轴`);
            }
          }
        }
        if (mediaType === "video") {
          // ACT: 黑帧只是内容质量提示，多帧联合判断且不再直接判失败，避免误杀黑场淡入/艺术暗场并触发重做。
          try {
            const ffmpeg = await workspaceFfmpeg(directory);
            const duration = deliveredProbe?.duration ?? request.duration;
            if (ffmpeg && duration) {
              const blackFrame = await hasBlackFrame(ffmpeg, directory, deliveredRelativePath, 0.1, signal, duration);
              if (blackFrame) warnings.push("黑帧抽检：首、中、尾多个采样帧均接近全黑，请人工确认（未自动重做）");
            }
          } catch (error) {
            signal?.throwIfAborted();
            console.warn("[媒体生成] 黑帧抽检失败，已跳过：", error instanceof Error ? error.message : String(error));
          }
        }
        const artifactSha256 = createHash("sha256").update(await readFile(join(directory, deliveredRelativePath))).digest("hex");
        const generatedMedia: GeneratedMedia & GeneratedVideoContract = {
          path: deliveredRelativePath, mimeType: prepared.mimeType, mediaType, sha256: artifactSha256,
          ...(deliveredProbe?.available && deliveredProbe.duration ? { durationSeconds: deliveredProbe.duration } : {}),
          ...(deliveredProbe?.available && deliveredProbe.width ? { width: deliveredProbe.width } : imageWidth ? { width: imageWidth } : {}),
          ...(deliveredProbe?.available && deliveredProbe.height ? { height: deliveredProbe.height } : imageHeight ? { height: imageHeight } : {}),
          ...(mediaType === "video" ? {
            // ACT: 请求时长与探测是否降级无关；ffprobe 不可用时仍要保留授权请求时长供时间轴核对。
            ...(request.duration ? { requestedDurationSeconds: request.duration } : {}),
            ...(deliveredProbe?.available && !deliveredProbe.degraded ? {
              hasAudio: deliveredProbe.audioStreams.length > 0,
              ...(typeof request.generateAudio === "boolean" ? {
                audioVerified: request.generateAudio
                  ? deliveredProbe.audioStreams.length > 0
                  : deliveredProbe.audioStreams.length === 0,
              } : {}),
              ...(deliveredProbe.duration ? { sourceDurationSeconds: deliveredProbe.duration } : {}),
              ...(deliveredProbe.sampleAspectRatio ? { sampleAspectRatio: deliveredProbe.sampleAspectRatio } : {}),
              ...(deliveredProbe.displayAspectRatio ? { displayAspectRatio: deliveredProbe.displayAspectRatio } : {}),
              ...(deliveredProbe.displayAspectRatioValue !== undefined ? { displayAspectRatioValue: deliveredProbe.displayAspectRatioValue } : {}),
              ...(deliveredProbe.displayAspectRatioSource ? { displayAspectRatioSource: deliveredProbe.displayAspectRatioSource } : {}),
              aspectRatioConfirmed: deliveredProbe.displayAspectRatioValue !== undefined,
              ...(deliveredProbe.aspectRatioUnknownReason ? { aspectRatioUnknownReason: deliveredProbe.aspectRatioUnknownReason } : {}),
              ...(audioRemoved ? {
                originalPath: relativePath,
                audioRemoval: "ffmpeg-stream-copy" as const,
                ...(originalDuration !== undefined ? { originalDurationSeconds: originalDuration } : {}),
                ...(originalAudioStreams.length ? { originalAudioStreams } : {}),
              } : {}),
            } : {}),
          } : {}),
          ...(warnings.length ? { warning: warnings.join("；") } : {}),
        };
        result.push(generatedMedia);
      } finally { release(); }
    }
    signal?.throwIfAborted();
    return result;
  } catch (err) {
    const isQualityFailure = !!err && typeof err === "object" && (err as { failureType?: unknown }).failureType === "quality";
    if (!isQualityFailure) {
      await Promise.all(written.map(path => unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; })));
    }
    throw err;
  } finally {
    // ACT: 只在检查点目录已空时移除；有未完成 .part 时保留目录，等待续传。
    await rmdir(partDirectory).catch(() => {});
  }
}

export type MediaGenerationStart =
  | { kind: "completed"; result: GeneratedMedia[]; evidence?: MediaGenerationEvidence }
  | { kind: "pending"; providerJobId: string; providerId: string; modelId: string; evidence?: MediaGenerationEvidence };

type ProviderRequestObserver = { requestEvidence?: () => ProviderRequestEvidence };

function providerRequestEvidence(provider: unknown): ProviderRequestEvidence | undefined {
  try {
    const value = (provider as ProviderRequestObserver | undefined)?.requestEvidence?.();
    if (value && typeof value.requests === "number" && Array.isArray(value.requestBodyBytes) && Array.isArray(value.responses)) return value;
  } catch { /* ACT: 证据观测失败不能影响生成结果。 */ }
  return undefined;
}

function mediaGenerationEvidence(references: DerivedReferenceEvidence[], provider: unknown): MediaGenerationEvidence | undefined {
  const request = providerRequestEvidence(provider);
  if (!references.length && !request) return undefined;
  return { references: references.map(item => ({ ...item })), ...(request ? { request } : {}) };
}

function referenceErrorStatus(error: unknown): number | undefined {
  const record = error && (typeof error === "object" || typeof error === "function") ? error as { status?: unknown; statusCode?: unknown } : undefined;
  for (const value of [record?.status, record?.statusCode]) {
    const status = Number(value);
    if (Number.isInteger(status) && status >= 400 && status < 600) return status;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const matched = /(?:^|[^A-Za-z0-9])HTTP\s*[:：]?\s*([45]\d\d)\b/i.exec(message);
  return matched ? Number(matched[1]) : undefined;
}

export type MediaJobPollResult =
  | { status: "pending" | "started"; error?: string }
  | { status: "attempt_failed"; error?: string; retryAfterMs?: number }
  | { status: "succeeded"; result: GeneratedMedia[] }
  | { status: "failed"; error: string };

/**
 * 提交一次生成。供应商返回句柄时不落盘、不轮询，由任务层独立轮询并支持进程重启后续查。
 * 返回的 providerId/modelId 是已按设置偏好解析后的实际值，任务层写入请求快照供重启恢复使用。
 */
export async function beginMediaGeneration(
  cwd: string,
  mediaType: "image" | "video",
  request: MediaGenerationRequest,
  signal?: AbortSignal,
): Promise<MediaGenerationStart> {
  // ACT: 供应商适配器可能在发出 HTTP 请求前就抛本地参数校验；把“是否真的发出过请求”带回任务层，
  // 任务层才能把未受理的失败记为 failed（可重试），而不是 unknown（要求对账、阻塞同槽重试）。
  let provider: Awaited<ReturnType<typeof configuredProvider>> | undefined;
  let referenceScope: string | undefined;
  const references: DerivedReferenceEvidence[] = [];
  try {
    signal?.throwIfAborted();
    if (!request.prompt.trim()) invalid("请输入生成提示词");
    const resolved = await resolveMediaRequestWithFallbackImpl(request, mediaType);
    // ACT: 直接调用方可能绕过模型解析；在创建供应商计费任务之前再确认一次 adapter。
    const submission = await attachModelAdapter(resolved, mediaType);
    const directory = await realpath(cwd);
    const outputDirectory = submission.outputDirectory ?? "assets/generated";
    await resolveWorkspacePath(directory, outputDirectory, true);
    provider = await configuredProvider(submission, mediaType, signal, directory);
    const generate = mediaType === "image" ? provider.generateImage : provider.generateVideo;
    if (typeof generate !== "function") invalid(t`此供应商不支持${translateMessage({ image: "图片", video: "视频" }[mediaType])}生成`);
    const rules = Array.isArray(provider.rules) ? provider.rules : [];
    if (rules.some(rule => rule.field === "apiKey") && (typeof provider.config.apiKey !== "string" || !provider.config.apiKey.trim())) invalid("请先在媒体模型设置中配置供应商 API Key");
    referenceScope = referenceShrinkScope(directory, submission.providerId, submission.modelId);
    const prepared = await prepareRequest(directory, mediaType, submission, generationReferenceReader(references, referenceScope), signal);
    signal?.throwIfAborted();
    const finish = beginGeneration(provider);
    try {
      signal?.throwIfAborted();
      const { type, ...parameters } = prepared;
      const assets = type === "image" ? await provider.generateImage!(parameters as ImageRequest) : await provider.generateVideo!(parameters as VideoRequest);
      const evidence = mediaGenerationEvidence(references, provider);
      if (referenceScope) clearReferenceShrink(referenceScope, references.map(item => item.sha256));
      if (jobHandle(assets)) {
        return { kind: "pending", providerJobId: assets.providerJobId.trim(), providerId: resolved.providerId, modelId: resolved.modelId, ...(evidence ? { evidence } : {}) };
      }
      if (!Array.isArray(assets) || !assets.length) invalid("供应商未返回生成结果");
      try {
        return { kind: "completed", result: await writeGeneratedAssets(directory, outputDirectory, mediaType, assets, resolved, signal), ...(evidence ? { evidence } : {}) };
      } catch (error) {
        // ACT: 供应商已返回结果后的下载/落盘失败属于产物阶段，不能进入创建拒绝分类器而被当成未受理。
        if (error && (typeof error === "object" || typeof error === "function")) {
          Object.assign(error as Record<string, unknown>, { mediaOutputStage: true });
        }
        throw error;
      }
    } finally { finish(); }
  } catch (error) {
    const evidence = mediaGenerationEvidence(references, provider);
    const status = referenceErrorStatus(error) ?? evidence?.request?.responses?.find(item => item.status >= 400)?.status;
    if (status === 413) {
      if (error && (typeof error === "object" || typeof error === "function")) {
        const record = error as { status?: unknown; message?: unknown };
        if (record.status === undefined) Object.assign(error, { status: 413 });
        if (references.length && referenceScope) {
          rememberReferenceShrink(referenceScope, references.map(item => item.sha256));
          const message = error instanceof Error ? error.message : typeof record.message === "string" ? record.message : "";
          if (message && !message.includes("可修正后重试")) {
            const next = `${message}；参考图请求体过大（HTTP 413），可修正后重试：同一原图下一次会自动改用更小的生成参考版，无需更换原图或重新登记素材`;
            if (error instanceof Error) error.message = next;
            else record.message = next;
          }
        }
      }
    }
    if (error && (typeof error === "object" || typeof error === "function")) {
      if (evidence) Object.assign(error as Record<string, unknown>, { evidence });
      const attempted = (provider as { submissionAttempts?: () => boolean } | undefined)?.submissionAttempts?.() === true;
      Object.assign(error as Record<string, unknown>, { mediaSubmissionAttempted: attempted });
    }
    throw error;
  }
}

const providerJobQueryTimeout = 20000;

/**
 * 查询一次供应商任务并把成功的产物落盘；transient 错误返回 attempt_failed，由调用方做有界重试。
 * 只使用查询上下文，不重新提交生成任务。
 */
export async function pollMediaJob(
  cwd: string,
  mediaType: "image" | "video",
  job: { providerId: string; modelId: string; providerJobId: string },
  request: MediaGenerationRequest,
  outputDirectory?: string,
  signal?: AbortSignal,
): Promise<MediaJobPollResult> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(providerJobQueryTimeout);
  const querySignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const provider = await configuredProvider(job, mediaType, querySignal);
  if (!provider.getJob) invalid("供应商返回了任务句柄但未实现 getJob，无法继续轮询");
  const status = await provider.getJob({ providerJobId: job.providerJobId, mediaType, model: job.modelId, ...(request.adapter ? { adapter: request.adapter } : {}) });
  if (status.status === "succeeded") {
    if (!Array.isArray(status.assets) || !status.assets.length) return { status: "attempt_failed", error: "供应商任务完成但未返回媒体结果" };
    const directory = await realpath(cwd);
    // ACT: 产物 URL 是签名短链，下载期间过期时重新 getJob 换新 URL；断点键按任务句柄保持稳定，换链后继续 Range。
    const refreshAsset = async (index: number) => {
      const timeout = AbortSignal.timeout(providerJobQueryTimeout);
      const fresh = await configuredProvider(job, mediaType, signal ? AbortSignal.any([signal, timeout]) : timeout);
      if (!fresh.getJob) return null;
      const latest = await fresh.getJob({ providerJobId: job.providerJobId, mediaType, model: job.modelId, ...(request.adapter ? { adapter: request.adapter } : {}) });
      if (latest.status !== "succeeded" || !Array.isArray(latest.assets)) return null;
      return latest.assets[index] ?? null;
    };
    return { status: "succeeded", result: await writeGeneratedAssets(directory, outputDirectory ?? "assets/generated", mediaType, status.assets, { ...request, providerId: job.providerId, modelId: job.modelId }, signal, {
      checkpointPrefix: `job:${job.providerJobId}`,
      refreshAsset,
    }) };
  }
  if (status.status === "failed") return { status: "failed", error: status.error?.trim() || "供应商任务失败" };
  // ACT: 适配器给的 Retry-After 必须原样带回宿主；丢掉就只能按默认 30s 退避，仍会被限流。
  if (status.status === "attempt_failed") {
    return { status: "attempt_failed", error: status.error, ...(status.retryAfterMs !== undefined ? { retryAfterMs: status.retryAfterMs } : {}) };
  }
  return { status: status.status, error: status.error };
}

const blockingJobTimeout = 20 * 60 * 1000;
const blockingJobInterval = 5000;

export async function generateMedia(
  cwd: string,
  mediaType: "image" | "video",
  request: MediaGenerationRequest,
  signal?: AbortSignal,
): Promise<GeneratedMedia[]> {
  // ACT: Agent/节点直连路径与任务路径共用同一进程内并发闸门；名额只覆盖启动阶段，轮询不占名额。
  const releaseSlot = await acquireMediaSlot(signal);
  let started: MediaGenerationStart;
  try {
    started = await beginMediaGeneration(cwd, mediaType, request, signal);
  } finally {
    releaseSlot();
  }
  if (started.kind === "completed") return started.result;
  // ACT: Agent/节点等旧调用方仍需阻塞拿到最终结果，进程内轮询到终态；任务接口走 tasks.ts 的独立轮询。
  const startedAt = Date.now();
  while (Date.now() - startedAt < blockingJobTimeout) {
    await wait(blockingJobInterval, signal);
    const polled = await pollMediaJob(cwd, mediaType, started, request, request.outputDirectory, signal);
    if (polled.status === "succeeded") return polled.result;
    if (polled.status === "failed") throw new Error(polled.error);
  }
  throw new Error("供应商任务轮询超时，请稍后重试");
}

// ACT: 回退解析实现在本文件，但对外经 requestPolicy 导出，避免 validateReferenceMedia 反向导入本模块。
registerRequestPolicyFallbackHost({
  resolveFallback: <T extends { providerId?: string; modelId?: string }>(request: T, mediaType: "image" | "video") =>
    resolveMediaRequestWithFallbackImpl(request as unknown as MediaGenerationRequest, mediaType) as unknown as Promise<T & { providerId: string; modelId: string }>,
});
export { resolveMediaRequestWithFallback } from "@/utils/media/requestPolicy";
