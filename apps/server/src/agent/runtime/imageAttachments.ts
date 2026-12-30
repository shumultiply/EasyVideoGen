import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { formatDimensionNote, resizeImage, type ResizedImage } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, realpath, stat, writeAtomic } from "@easyvideogen/file";
import { createHash } from "node:crypto";
import { z } from "zod";
import { imageHasAlpha } from "@/utils/media/priceReference";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { t } from "@/lib/i18n";

/** 对话模型发送版的单张硬上限，按实际进入请求的 base64 字节计；只有宽高或字节超出时才重新编码。 */
const agentImageMaxBytes = 1024 * 1024;
const agentImageMaxEdge = 2000;

export type AgentImageReference = { id: string; path: string; sourcePath: string; mimeType: string; bytes: number; note?: string; businessPath?: string };
export type AgentImagePart = TextContent & { easyvideogenImage: AgentImageReference };

export function getOffloadedImageText(reference: AgentImageReference) {
  // ACT: 从业务文件读取的图片优先指向业务原路径，便于模型直接重读；历史附件回退到内容寻址路径。
  const location = reference.businessPath ?? reference.sourcePath;
  return `图片已移出本次模型上下文，附件保留在 ${location}；需要查看时可用 read 重新读取。`;
}

// ACT: 用户上传的参考图 ID 以 user: 开头（历史记录可能带 customEntryId 段，但仍保留该前缀）；
// 卸载优先级只按此约定判断，不猜测附件路径或文件名。
export function isUserImageId(id: string) {
  return id.startsWith("user:");
}

// ACT: 用户附件图片 ID 历史上有四种写法：消息 ID / customEntryId 的两段与三段格式；读取与可见性判定统一走候选列表。
export function userImageIdCandidates(messageId: string, mediaIndex: number, attachmentEntryId?: string) {
  const ids = [`user:${messageId}:${mediaIndex}`, `user:${messageId}:0:${mediaIndex}`];
  if (attachmentEntryId) ids.push(`user:${attachmentEntryId}:0:${mediaIndex}`, `user:${attachmentEntryId}:${mediaIndex}`);
  return ids;
}

export type ImageOffloadHistoryEntry = { type?: unknown; customType?: unknown; data?: unknown };

/**
 * 统一解析会话历史中的图片卸载/恢复记录（按分支顺序）：
 * offload 记录把图片移出上下文；restore 记录表示预算恢复后该图片已重新进入上下文。
 * 有效卸载集合 = 全部 offload − 后续 restore；thinking 一旦因隐藏图片失效不再恢复。
 */
export function collectImageOffloadState(entries: readonly ImageOffloadHistoryEntry[], options: { strict?: boolean } = {}) {
  const offloaded = new Set<string>();
  const invalidThinking = new Set<string>();
  const restored = new Set<string>();
  for (const entry of entries) {
    if (entry?.type !== "custom") continue;
    if (entry.customType === "easyvideogenImageOffload") {
      const data = entry.data && typeof entry.data === "object" && !Array.isArray(entry.data) ? entry.data as { images?: unknown; thinking?: unknown } : undefined;
      const imagesValid = Boolean(data && Array.isArray(data.images) && data.images.every(id => typeof id === "string"));
      const thinkingValid = Boolean(data && (data.thinking === undefined || (Array.isArray(data.thinking) && data.thinking.every(id => typeof id === "string"))));
      if (!imagesValid || !thinkingValid) {
        if (options.strict) throw new Error("历史图片卸载记录无效");
        if (imagesValid && data) for (const id of data.images as string[]) offloaded.add(id);
        continue;
      }
      for (const id of data!.images as string[]) offloaded.add(id);
      // ACT: 旧记录可能没有 thinking 字段；图片卸载状态仍需按图片清单生效。
      for (const id of (data!.thinking ?? []) as string[]) invalidThinking.add(id);
    } else if (entry.customType === "easyvideogenImageRestore") {
      const data = entry.data && typeof entry.data === "object" && !Array.isArray(entry.data) ? entry.data as { images?: unknown } : undefined;
      if (!data || !Array.isArray(data.images) || !data.images.every(id => typeof id === "string")) {
        if (options.strict) throw new Error("历史图片恢复记录无效");
        continue;
      }
      for (const id of data.images) {
        if (offloaded.delete(id)) restored.add(id);
      }
    }
  }
  return { offloaded, invalidThinking, restored };
}

/** 收集模型请求真正成功后记录的已发送图片 ID（服务端只在收到成功响应后追加 easyvideogenImageSent）。 */
export function collectImageSentState(entries: readonly ImageOffloadHistoryEntry[]) {
  const sent = new Set<string>();
  for (const entry of entries) {
    if (entry?.type !== "custom" || entry.customType !== "easyvideogenImageSent") continue;
    const data = entry.data && typeof entry.data === "object" && !Array.isArray(entry.data) ? entry.data as { images?: unknown } : undefined;
    if (!data || !Array.isArray(data.images) || !data.images.every(id => typeof id === "string")) continue;
    for (const id of data.images) sent.add(id);
  }
  return sent;
}

/** 追加已发送记录；只记录新增图片，重复调用不重复写入。 */
export function recordImageSentState(
  history: { getBranch(): readonly ImageOffloadHistoryEntry[]; appendCustomEntry(customType: string, data?: unknown): unknown },
  images: readonly { id: string }[],
) {
  const already = collectImageSentState(history.getBranch());
  const fresh = [...new Set(images.map(image => image.id))].filter(id => Boolean(id) && !already.has(id));
  if (!fresh.length) return [];
  history.appendCustomEntry("easyvideogenImageSent", { images: fresh });
  return fresh;
}

export type AgentAttachmentVisibility = { visible: boolean; offloaded: boolean; imageSent?: boolean };

/** 消息 content 中图片/视频 part 的原始下标；用于兼容旧版按原始 part 下标写入的 legacy ID。 */
export function mediaContentPartIndices(content: unknown) {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part, index) => {
    if (!part || typeof part !== "object") return [];
    const value = part as { type?: unknown; mimeType?: unknown };
    const media = value.type === "image" || value.type === "video"
      || (typeof value.mimeType === "string" && /^(image|video)\//.test(value.mimeType));
    return media ? [index] : [];
  });
}

// ACT: 图片/视频 ID 候选统一收口：新口径按媒体序号，兼容历史按 custom entry 与原始 part 下标写入的旧 ID。
export function userMediaIdCandidates(options: {
  messageId: string;
  mediaIndex: number;
  attachmentEntryId?: string;
  legacyEntryIds?: readonly (string | undefined)[];
  legacyContentIndex?: number;
}) {
  const ids = new Set(userImageIdCandidates(options.messageId, options.mediaIndex, options.attachmentEntryId));
  for (const entryId of options.legacyEntryIds ?? []) {
    if (!entryId) continue;
    ids.add(`legacy:${entryId}:${options.mediaIndex}`);
    if (options.legacyContentIndex !== undefined) ids.add(`legacy:${entryId}:${options.legacyContentIndex}`);
  }
  return [...ids];
}

/**
 * 按具体附件计算可见性，而不是让一条消息里任一图片卸载拖累整条消息。
 * visible=该附件实际进入当前模型上下文；offloaded=因请求预算被移出（压缩导致不可见时 visible=false 且 offloaded=false）。
 * 图片/视频共用 mediaIndex（与历史 user:<messageId>:<mediaIndex> 身份一致），文档不占位。
 */
export function attachmentVisibilityForMessage(options: {
  attachments?: readonly { mimeType: string; contentInjectedChars?: number; imageSent?: boolean; imagePlanned?: boolean }[] | undefined;
  offloaded: ReadonlySet<string>;
  /** 已确认发送成功的图片 ID 集合；提供后按真实发送状态推导 imageSent/visible，缺省沿用旧 imageSent 语义。 */
  sent?: ReadonlySet<string>;
  messageId: string;
  attachmentEntryId?: string;
  legacyEntryIds?: readonly (string | undefined)[];
  legacyContentIndices?: readonly number[];
  /** 压缩后已真正回灌/重新进入模型的图片 ID：可见性以实际回灌为准，不再被 compacted 强制隐藏。 */
  reentered?: ReadonlySet<string>;
  compacted?: boolean;
}): AgentAttachmentVisibility[] {
  let mediaIndex = 0;
  return (options.attachments ?? []).map(attachment => {
    if (!/^(image|video)\//.test(attachment.mimeType)) {
      const injected = attachment.contentInjectedChars;
      return { visible: !options.compacted && (injected === undefined || injected > 0), offloaded: false };
    }
    const index = mediaIndex++;
    const identity = {
      messageId: options.messageId,
      mediaIndex: index,
      attachmentEntryId: options.attachmentEntryId,
      legacyEntryIds: options.legacyEntryIds,
      legacyContentIndex: options.legacyContentIndices?.[index],
    };
    if (attachment.mimeType.startsWith("image/")) {
      const offloaded = isUserImageOffloaded(options.offloaded, identity);
      const reentered = options.reentered ? userMediaIdCandidates(identity).some(candidate => options.reentered!.has(candidate)) : false;
      // ACT: 只有确认发送成功（或旧记录本来就标为已发送/缺省）的图片才可能 visible；计划发送和失败不算可见。
      const imageSent = options.sent
        ? userMediaIdCandidates(identity).some(id => options.sent!.has(id))
          || attachment.imageSent === true
          || (attachment.imageSent === undefined && attachment.imagePlanned !== true)
        : attachment.imageSent !== false;
      return {
        visible: !offloaded && (!options.compacted || reentered) && imageSent,
        offloaded,
        ...(options.sent ? { imageSent } : {}),
      };
    }
    const notSent = attachment.imageSent === false;
    return { visible: !options.compacted && !notSent, offloaded: false };
  });
}

// ACT: 旧 legacy 图片按源消息条目 ID 和媒体序号（兼容历史原始 part 下标）记录卸载；只匹配对应 entry 的同一序号，避免一张卸载拖累同消息其他附件。
export function isUserImageOffloaded(offloaded: ReadonlySet<string>, options: {
  messageId: string; mediaIndex: number; attachmentEntryId?: string; legacyEntryIds?: readonly (string | undefined)[]; legacyContentIndex?: number;
}) {
  return userMediaIdCandidates(options).some(id => offloaded.has(id));
}

// ACT: 图片附件随消息发送，但单次请求超预算时会被移出本轮上下文；提示不能承诺“不需要再次读取”。
export function imageAttachmentPromptNote(options: { imageCount: number; imageInput: "supported" | "unknown" | "unsupported"; hasReadTool: boolean }) {
  const notes: string[] = [];
  if (options.imageCount) notes.push(options.hasReadTool
    ? "图片附件随本条消息以真实图片内容发送；若单次请求超出图片字节或张数预算，部分图片会被移出本轮模型上下文（对应位置会留下卸载提示），需要时可用 read 重新读取工作区原图。下面的 name/path 仅用于指代图片。"
    : "图片附件随本条消息以真实图片内容发送；若单次请求超出图片字节或张数预算，部分图片会被移出本轮模型上下文（对应位置会留下卸载提示）。下面的 name/path 仅用于指代图片。");
  if (options.imageInput === "unknown") notes.push("当前模型未声明图片输入能力，图片已尝试发送但可能不可见；看不到时请直接说明，不要根据文件名或路径猜测画面内容。");
  return notes.join("");
}

export type PayloadUserCandidate = { content: string; textParts?: readonly string[] };

function textPartsOf(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap(part => part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
    ? [(part as { text: string }).text] : []);
}

function normalizedText(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * 把请求载荷里的用户消息按上下文顺序对齐到历史用户条目（稳定身份）。
 * 正文只用于确认顺序，不作为索引键：相同正文的多条消息各自匹配到自己的条目，不会互相覆盖。
 */
export function alignPayloadUserMessages<E extends PayloadUserCandidate>(
  payloadMessages: readonly { role?: unknown; content?: unknown }[],
  expectedUsers: readonly E[],
): Map<number, E> {
  const result = new Map<number, E>();
  const expectedTexts = expectedUsers.map(user => (user.textParts ?? textPartsOf(user.content)).map(normalizedText).filter(Boolean));
  const expectedContents = expectedUsers.map(user => textPartsOf(user.content).map(normalizedText).filter(Boolean));
  let cursor = 0;
  for (let index = 0; index < payloadMessages.length; index++) {
    const message = payloadMessages[index]!;
    if (message.role !== "user") continue;
    const parts = textPartsOf(message.content).map(normalizedText).filter(Boolean);
    if (!parts.length) continue;
    // 允许载荷里夹带非用户消息或合成消息：从当前游标往后找第一个与本次载荷文本相符的条目。
    for (let position = cursor; position < expectedUsers.length; position++) {
      const target = expectedTexts[position]!;
      const contentTarget = expectedContents[position]!;
      const equals = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((value, partIndex) => value === right[partIndex]);
      const loose = (boundaries: readonly string[]) => parts.some(part => boundaries.some(item => part === item || part.includes(item)));
      const matched = target.length
        ? (equals(parts, target) || (contentTarget.length > 0 && (equals(parts, contentTarget) || loose(contentTarget))))
        : false;
      if (!matched) continue;
      result.set(index, expectedUsers[position]!);
      cursor = position + 1;
      break;
    }
  }
  return result;
}

const imagePathPattern = /^\.agent\/attachments\/([a-f0-9]{64})\.[a-z0-9][a-z0-9.+-]{0,127}$/;
const referenceSchema = z.strictObject({
  id: z.string().min(1).max(1024).regex(/^[^\x00-\x1f\x7f]+$/),
  path: z.string().regex(imagePathPattern),
  sourcePath: z.string().regex(imagePathPattern),
  mimeType: z.string().regex(/^image\/[a-z0-9][a-z0-9.+-]{0,127}$/),
  bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  note: z.string().max(2048).optional(),
  // ACT: 记录读取时的业务工作区路径，供用途保护和后续重读使用；历史附件没有该字段时按内容地址回退。
  businessPath: z.string().min(1).max(1024).regex(/^[^\x00-\x1f\x7f]+$/).optional(),
});
const imagePartSchema = z.strictObject({
  type: z.literal("text"), text: z.string(), textSignature: z.string().optional(), easyvideogenImage: referenceSchema,
});
const cacheSchema = referenceSchema.omit({ id: true, businessPath: true });

/** 从内容寻址附件路径取出原图内容 hash；非附件路径返回 undefined。 */
export function attachmentImageHash(path: string) {
  return imagePathPattern.exec(path)?.[1];
}

function imageHash(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function imageExtension(mimeType: string) {
  return ({ "image/jpeg": "jpg", "image/svg+xml": "svg", "image/vnd.microsoft.icon": "ico", "image/x-icon": "ico" } as Record<string, string>)[mimeType] ?? mimeType.slice(6);
}

export function getAgentImageReference(part: unknown): AgentImageReference | undefined {
  const parsed = imagePartSchema.safeParse(part);
  if (!parsed.success || !parsed.data.easyvideogenImage.path.endsWith(`.${imageExtension(parsed.data.easyvideogenImage.mimeType)}`)) return;
  return parsed.data.easyvideogenImage;
}

async function saveImageBytes(cwd: string, bytes: Uint8Array, mimeType: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const hash = imageHash(bytes);
  const relativePath = `.agent/attachments/${hash}.${imageExtension(mimeType)}`;
  const target = await resolveWorkspacePath(cwd, relativePath, true);
  signal?.throwIfAborted();
  try { await writeAtomic(target.path, bytes, { exclusive: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const saved = await readFile((await resolveWorkspacePath(cwd, relativePath)).path, { signal });
    if (imageHash(saved) !== hash) throw new Error(t`图片附件内容校验失败：${relativePath}`);
  }
  signal?.throwIfAborted();
  return relativePath;
}

export async function readAgentImage(cwd: string, reference: AgentImageReference, signal?: AbortSignal): Promise<ImageContent> {
  signal?.throwIfAborted();
  const checked = getAgentImageReference({ type: "text", text: "", easyvideogenImage: reference });
  if (!checked) throw new Error("图片附件引用无效");
  const target = await resolveWorkspacePath(await realpath(cwd), checked.path);
  const bytes = await readFile(target.path, { signal });
  signal?.throwIfAborted();
  if (bytes.byteLength !== checked.bytes || imageHash(bytes) !== imagePathPattern.exec(checked.path)![1]) {
    throw new Error(t`图片附件内容校验失败：${checked.path}`);
  }
  return { type: "image", mimeType: checked.mimeType, data: bytes.toString("base64") };
}

function fitAgentImage(width: number, height: number, maxEdge: number) {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function agentImageLowDetail(source: Uint8Array, mimeType: string, width: number, height: number) {
  return mimeType === "image/png" && width > 0 && height > 0 && (source.byteLength * 8) / (width * height) < 4;
}

function preserveAgentImageDetail(source: Uint8Array, mimeType: string, width: number, height: number) {
  return imageHasAlpha(source, mimeType) || agentImageLowDetail(source, mimeType, width, height);
}

// ACT: 文字/线稿用 PNG 与盒式缩小保持字形；透明照片用 WebP 保留透明通道；都不因体积改选 JPEG。
async function encodeAgentDetailImage(source: Uint8Array, start: { width: number; height: number }, originalWidth: number, originalHeight: number, format: "png" | "webp", signal?: AbortSignal): Promise<ResizedImage | null> {
  let target = start;
  for (let attempt = 0; attempt < 8; attempt++) {
    for (const quality of format === "png" ? [0] : [88, 80]) {
      signal?.throwIfAborted();
      const image = new Bun.Image(source).resize(target.width, target.height, { fit: "fill", filter: format === "png" ? "box" : "lanczos3" });
      const bytes = new Uint8Array(await (format === "png" ? image.png() : image.webp({ quality })).buffer());
      const data = Buffer.from(bytes).toString("base64");
      if (Buffer.byteLength(data, "utf8") <= agentImageMaxBytes) {
        return { data, mimeType: format === "png" ? "image/png" : "image/webp", originalWidth, originalHeight, width: target.width, height: target.height, wasResized: true };
      }
    }
    target = { width: Math.max(1, Math.floor(target.width * 0.85)), height: Math.max(1, Math.floor(target.height * 0.85)) };
  }
  return null;
}

async function buildAgentImageVersion(source: Uint8Array, mimeType: string, signal?: AbortSignal): Promise<ResizedImage | null> {
  const resized = await resizeImage(source, mimeType, {
    maxWidth: agentImageMaxEdge,
    maxHeight: agentImageMaxEdge,
    maxBytes: agentImageMaxBytes,
  });
  signal?.throwIfAborted();
  const metadata = await new Bun.Image(source).metadata().catch(() => undefined);
  const originalWidth = resized?.originalWidth ?? metadata?.width ?? 0;
  const originalHeight = resized?.originalHeight ?? metadata?.height ?? 0;
  const detail = preserveAgentImageDetail(source, mimeType, originalWidth, originalHeight);
  if (resized && (!detail || resized.mimeType !== "image/jpeg")) return resized;
  if (!detail || !metadata?.width || !metadata?.height) return resized;
  // ACT: Pi 为透明/文字图选中 JPEG 或未能编码时，改按 PNG（文字/线稿）或 WebP（透明照片）重新等比缩小。
  const start = fitAgentImage(metadata.width, metadata.height, agentImageMaxEdge);
  const format = agentImageLowDetail(source, mimeType, originalWidth, originalHeight) ? "png" : "webp";
  return encodeAgentDetailImage(source, start, originalWidth, originalHeight, format, signal);
}

export async function saveAgentImage(cwd: string, image: ImageContent, id: string, signal?: AbortSignal, options?: { businessPath?: string }): Promise<AgentImagePart> {
  signal?.throwIfAborted();
  referenceSchema.shape.id.parse(id);
  const businessPath = options?.businessPath === undefined ? undefined : referenceSchema.shape.businessPath.parse(options.businessPath);
  const mimeType = referenceSchema.shape.mimeType.parse(image.mimeType?.toLowerCase());
  if (image.type !== "image" || typeof image.data !== "string" || !image.data || image.data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
    throw new Error("图片附件须为有效的 base64 内容");
  }
  const source = Buffer.from(image.data, "base64");
  if (!source.byteLength || source.toString("base64") !== image.data) throw new Error("图片附件须为有效的 base64 内容");
  cwd = await realpath(cwd);
  if (!(await stat(cwd)).isDirectory()) throw new Error("图片附件所属工作区目录无效");
  const folder = await resolveWorkspacePath(cwd, ".agent/attachments", true);
  await mkdir(folder.path, { recursive: true });
  const sourcePath = await saveImageBytes(cwd, source, mimeType, signal);
  // ACT: 对话模型发送版按单图 1 MiB base64、2000 长边预算；只有超出才重编码，普通照片由 Pi 选 JPEG，透明/文字/线稿图另保 PNG。
  // 固定策略从原图生成一次，后续读取缓存或引用，不对已发送版本递减压缩。
  // 缓存名随策略升级，不能复用旧的 4096/10 MiB 或更早发送版。
  const cachePath = await resolveWorkspacePath(cwd, `${sourcePath}.image2000v1.json`, true);
  const saved = await readFile(cachePath.path, { encoding: "utf8", signal }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    throw error;
  });
  let cached: z.infer<typeof cacheSchema>;
  if (saved !== undefined) {
    cached = cacheSchema.parse(JSON.parse(saved));
    if (cached.sourcePath !== sourcePath) throw new Error("图片附件缓存与原图不匹配");
    await readAgentImage(cwd, { id, ...cached }, signal);
  } else {
    const resized = await buildAgentImageVersion(source, mimeType, signal);
    signal?.throwIfAborted();
    if (!resized) throw new Error("图片附件无法解码或生成发送版本，原图已保留但未创建图片引用");
    const bytes = Buffer.from(resized.data, "base64");
    const outputMimeType = resized.mimeType;
    const path = await saveImageBytes(cwd, bytes, outputMimeType, signal);
    const note = formatDimensionNote(resized);
    cached = { path, sourcePath, mimeType: outputMimeType, bytes: bytes.byteLength, ...(note ? { note } : {}) };
    signal?.throwIfAborted();
    await writeAtomic(cachePath.path, JSON.stringify(cached));
  }
  signal?.throwIfAborted();
  const reference: AgentImageReference = { id, ...cached, ...(businessPath ? { businessPath } : {}) };
  return {
    type: "text",
    text: `[图片附件已保存；需要时可 read 原图：${businessPath ?? sourcePath}]${cached.note ? `\n${cached.note}` : ""}`,
    easyvideogenImage: reference,
  };
}
