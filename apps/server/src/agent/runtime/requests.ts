import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, AssistantMessageEvent, ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { readFile } from "@easyvideogen/file";
import { attachmentImageHash, collectImageOffloadState, getAgentImageReference, getOffloadedImageText, isUserImageId, readAgentImage, saveAgentImage } from "@/agent/runtime/imageAttachments";
import type { AgentImageReference } from "@/agent/runtime/imageAttachments";
import { getAgentTaskId } from "@/agent/runtime/sessions";
import { isAssetAdopted, readProductionState } from "@/agent/runtime/productionState";
import { readCurrentCanvasAssetPaths } from "@/agent/runtime/inventory";
import { getRequestFiles, type RequestFile } from "@/utils/ai/requestFiles";
import { createFileTransport, FileRequestLimitError } from "@/utils/ai/files";
import { fileContentHash } from "@/utils/media/contentHash";
import { createCanvasPlacement, releaseGenerationNodeReservations } from "@/agent/runtime/canvasPlacement";
import type { CanvasContext } from "@easyvideogen/tools-scaffold/runtime";
import { clearCanvasReadSnapshot } from "@easyvideogen/node-shared/canvasReadSnapshot";
import conf from "@/utils/conf";
import { t } from "@/lib/i18n";
import { waitForOperation, type ExecutionGate } from "./execution";
import { getMediaTask, onMediaTaskSettled } from "@/utils/media/tasks";

function contentHash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isMediaContentPart(part: unknown) {
  if (!part || typeof part !== "object") return false;
  const value = part as { type?: unknown; mimeType?: unknown };
  return value.type === "image" || value.type === "video" || (typeof value.mimeType === "string" && /^(image|video)\//.test(value.mimeType));
}

export type ImageSourceInfo = { role?: string; currentRound?: boolean; protected?: boolean; discarded?: boolean; pinned?: boolean };
export type ImageOffloadTier = "discarded" | "oldProcess" | "currentProcess" | "protected" | "user" | "pinned";
export type ImageOffloadCandidate = { id: string; bytes: number; count: number; order: number };

const imageTierOrder: ImageOffloadTier[] = ["discarded", "oldProcess", "currentProcess", "protected", "user", "pinned"];

function imageOffloadTier(id: string, source?: ImageSourceInfo): ImageOffloadTier {
  // ACT: 显式受保护的审片证据永不因预算卸载，排在最后仅表示不可牺牲；实际选择时直接跳过 pinned。
  if (source?.pinned) return "pinned";
  // ACT: 用户图按 ID 约定或源消息角色（legacy 裸图片）归类；不按路径/文件名猜锚点。
  if (isUserImageId(id) || source?.role === "user") return "user";
  // ACT: 业务用途优先：废弃/失败/被取代候选先卸载；当前采用的角色锚点/首尾帧/审片对照图后卸载。
  if (source?.discarded) return "discarded";
  if (source?.protected) return "protected";
  return source?.currentRound ? "currentProcess" : "oldProcess";
}

// ACT: 预算不足时按废弃候选 → 旧过程图 → 本轮过程图 → 采用锚点/首尾帧 → 用户上传图分档，同档保持上下文顺序（旧到新）。
// 源消息角色与本轮位置由请求上下文提供，legacy 用户图不再因缺少 user: 前缀而被当作旧过程图；pinned 证据不参与卸载。
export function orderImagesForOffload(ids: Iterable<string>, sources?: ReadonlyMap<string, ImageSourceInfo>) {
  const groups: Record<ImageOffloadTier, string[]> = { discarded: [], oldProcess: [], currentProcess: [], protected: [], user: [], pinned: [] };
  for (const id of ids) groups[imageOffloadTier(id, sources?.get(id))].push(id);
  return imageTierOrder.flatMap(tier => groups[tier]);
}

function byContextOrder(left: ImageOffloadCandidate, right: ImageOffloadCandidate) {
  return left.order - right.order || left.id.localeCompare(right.id);
}

// ACT: 旧过程图/本轮过程图同档内优先少卸：先按可卸载字节从大到小凑够目标，再在不增加卸载张数的前提下换成更小的图。
function pickMinCost(candidates: ImageOffloadCandidate[], needBytes: number, needCount: number) {
  const sorted = [...candidates].sort((left, right) => right.bytes - left.bytes || byContextOrder(left, right));
  const selected = new Set<ImageOffloadCandidate>();
  let bytes = 0;
  let count = 0;
  for (const candidate of sorted) {
    selected.add(candidate);
    bytes += candidate.bytes;
    count += candidate.count;
    if (bytes >= needBytes && count >= needCount) break;
  }
  for (let pass = 0; pass < selected.size + 1; pass++) {
    let changed = false;
    for (const current of [...selected].sort((left, right) => left.bytes - right.bytes || byContextOrder(left, right))) {
      const restBytes = bytes - current.bytes;
      const restCount = count - current.count;
      let replacement: ImageOffloadCandidate | undefined;
      for (const candidate of sorted) {
        if (selected.has(candidate) || candidate.bytes >= current.bytes) continue;
        if (restBytes + candidate.bytes < needBytes || restCount + candidate.count < needCount) continue;
        if (!replacement || candidate.bytes < replacement.bytes || (candidate.bytes === replacement.bytes && byContextOrder(candidate, replacement) < 0)) replacement = candidate;
      }
      if (!replacement) continue;
      selected.delete(current);
      selected.add(replacement);
      bytes = restBytes + replacement.bytes;
      count = restCount + replacement.count;
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return [...selected].sort(byContextOrder);
}

// ACT: 用户图仍按旧→新卸载，保留既有语义；预算不足时用户图同样会被卸载，不因分档而豁免。
function pickOldestFirst(candidates: ImageOffloadCandidate[], needBytes: number, needCount: number) {
  const picked: ImageOffloadCandidate[] = [];
  let bytes = 0;
  let count = 0;
  for (const candidate of [...candidates].sort(byContextOrder)) {
    picked.push(candidate);
    bytes += candidate.bytes;
    count += candidate.count;
    if (bytes >= needBytes && count >= needCount) break;
  }
  return picked;
}

// ACT: 分档卸载并满足字节/张数目标；旧过程图与本轮过程图按最小代价选择，用户图最后且按旧→新；pinned 证据不卸载。
export function selectImagesForOffload(candidates: readonly ImageOffloadCandidate[], target: number, count = 0, sources?: ReadonlyMap<string, ImageSourceInfo>) {
  let needBytes = Math.max(0, target);
  let needCount = Math.max(0, count);
  const selected: ImageOffloadCandidate[] = [];
  const tiered = new Map<ImageOffloadTier, ImageOffloadCandidate[]>();
  for (const candidate of candidates) {
    const source = sources?.get(candidate.id);
    if (source?.pinned) continue;
    const tier = imageOffloadTier(candidate.id, source);
    tiered.set(tier, [...(tiered.get(tier) ?? []), candidate]);
  }
  for (const tier of imageTierOrder) {
    if (needBytes <= 0 && needCount <= 0) break;
    const group = tiered.get(tier) ?? [];
    if (!group.length) continue;
    const totalBytes = group.reduce((sum, item) => sum + item.bytes, 0);
    const totalCount = group.reduce((sum, item) => sum + item.count, 0);
    const enough = totalBytes >= needBytes && totalCount >= needCount;
    const picked = enough
      ? (tier === "user" ? pickOldestFirst(group, needBytes, needCount) : pickMinCost(group, needBytes, needCount))
      : [...group].sort(byContextOrder);
    selected.push(...picked);
    if (enough) break;
    needBytes = Math.max(0, needBytes - picked.reduce((sum, item) => sum + item.bytes, 0));
    needCount = Math.max(0, needCount - picked.reduce((sum, item) => sum + item.count, 0));
  }
  return selected
    .sort((left, right) => imageTierOrder.indexOf(imageOffloadTier(left.id, sources?.get(left.id)))
      - imageTierOrder.indexOf(imageOffloadTier(right.id, sources?.get(right.id))) || byContextOrder(left, right))
    .map(item => item.id);
}

export type AgentRequestImageProtection = {
  /**
   * 本次请求必须保留的图片证据路径：支持工作区相对业务路径、`.agent/attachments/<sha256>.<ext>` 附件路径、
   * `sha256:<hex>` 或裸 64 位 hex 内容 hash；按附件业务路径/sourcePath/path/内容 hash 任一命中即硬保护。
   */
  protectedImagePaths?: readonly string[];
  /** 本次请求所有图片都不得因预算被卸载；预算不足时 fail-closed，不静默丢证据。 */
  protectAllImages?: boolean;
};

export type AgentRequestOptions = AgentRequestImageProtection & {
  canvas?: CanvasContext;
  prompt?: string;
  execution?: ExecutionGate;
  idleTimeoutMs?: number;
  /** ACT: 首页制作任务固定使用的画布；模型工具不能通过 addCanvas/switchCanvas 改走其它画布。 */
  fixedCanvasId?: string;
  /** 当前 run 仍持有原执行权时，延迟完成的工具结果才允许自动落回原画布。 */
  isRunActive?: () => boolean;
  /** 延迟落点按 taskId 暴露可等待的 Promise；无人值守自动接续前必须先等落点完成。 */
  pendingPlacements?: Map<string, Promise<void>>;
};

export function configureAgentRequests(session: AgentSession, limits?: { maxRequestImageBytes?: number; maxRequestBytes?: number }, runSignal?: AbortSignal, onRetry?: (replyTo?: string) => void, requestOptions?: AgentRequestOptions, onImagesOffloaded?: (images: { id: string; sourcePath?: string }[]) => void, onImagesRestored?: (images: { id: string; sourcePath?: string }[]) => void, onImagesSent?: (images: { id: string; sourcePath?: string }[]) => void) {
  for (const value of Object.values(limits ?? {})) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new Error("图片请求预算必须为正安全整数");
  }
  const history = session.sessionManager;
  const cwd = history.getCwd();
  type ImagePurposeMatch = { protected: boolean; discarded: boolean; pinned: boolean };
  type ImageReferenceOrigin = { paths: string[]; hashes: string[] };
  type ImagePurposeIndex = {
    protected: Set<string>;
    discarded: Set<string>;
    explicit: Set<string>;
    protectedHashes: Set<string>;
    discardedHashes: Set<string>;
    explicitHashes: Set<string>;
    protectAll: boolean;
    /** 当前仍有效的用户明确指定参考图（硬保护 + 压缩后可重新纳入请求）。 */
    userReferences: UserReferenceImage[];
    /** 被压缩出上下文后允许重新纳入请求的用户图片（明确有效参考图 + 未被撤销的普通用户图）。 */
    reentryImages: UserReferenceImage[];
    /** 曾被明确引用、后被用户撤销/替换的图片；仍留在历史消息里也不能继续进入当前模型请求。 */
    revokedReferences: UserReferenceImage[];
    hashForPaths(paths: ReadonlySet<string>): Promise<Set<string>>;
  };
  function normalizePurposePath(value: unknown) {
    if (typeof value !== "string" || !value.trim()) return undefined;
    const base = cwd.replaceAll("\\", "/");
    const raw = value.trim().replaceAll("\\", "/");
    const absolute = isAbsolute(raw) ? raw : resolve(base, raw);
    const rel = relative(base, absolute).replaceAll("\\", "/");
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return undefined;
    return rel;
  }
  function parseProtectedImageToken(value: unknown): { path?: string; hash?: string } {
    if (typeof value !== "string" || !value.trim()) return {};
    const trimmed = value.trim();
    const hash = /^(?:sha256[:\-])?([a-f0-9]{64})$/i.exec(trimmed);
    if (hash) return { hash: hash[1].toLowerCase() };
    const path = normalizePurposePath(trimmed);
    if (!path) return {};
    const attachmentHash = attachmentImageHash(path);
    return { path, ...(attachmentHash ? { hash: attachmentHash.toLowerCase() } : {}) };
  }
  function referenceOrigin(reference: { path: string; sourcePath?: string; businessPath?: string }): ImageReferenceOrigin {
    const paths = [reference.businessPath, reference.sourcePath, reference.path]
      .map(value => normalizePurposePath(value))
      .filter((value): value is string => Boolean(value));
    const hashes = [...new Set(paths.map(path => attachmentImageHash(path)).filter((value): value is string => Boolean(value)))];
    return { paths, hashes };
  }
  function purposeMatches(origin: ImageReferenceOrigin, paths: ReadonlySet<string>, hashes: ReadonlySet<string>) {
    return origin.paths.some(path => paths.has(path)) || origin.hashes.some(hash => hashes.has(hash));
  }
  type UserReferenceImage = { entryId: string; mediaIndex: number; name: string; path: string; mimeType: string };
  /**
   * 用户明确指定的参考图（当前仍有效）：只按用户消息原文识别“使用/参考/这张图/图 A…”并追踪后续弃用/改用/替换。
   * 仅这些图片进入硬保护（pinned）；普通用户上传图仍按 user 档参与预算卸载，不能无差别永久 pinned。
   */
  async function collectUserReferenceImages(signal?: AbortSignal): Promise<{ explicit: UserReferenceImage[]; all: UserReferenceImage[]; revoked: UserReferenceImage[] }> {
    const branch = history.getBranch();
    const deletedIds = new Set<string>();
    const records = new Map<string, { content: string; attachments: { name: string; path: string; mimeType: string }[] }>();
    for (const entry of branch) {
      if (entry.type === "custom" && entry.customType === "easyvideogenDeletedUser") deletedIds.add(entry.id);
      if (entry.type !== "custom" || (entry.customType !== "easyvideogenAttachments" && entry.customType !== "easyvideogenUserMessage")) continue;
      const data = entry.data as { messageId?: unknown; content?: unknown; attachments?: unknown } | undefined;
      if (typeof data?.messageId !== "string" || typeof data?.content !== "string" || !Array.isArray(data.attachments)) continue;
      const attachments = data.attachments.filter((item): item is { name: string; path: string; mimeType: string } =>
        !!item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
        && typeof (item as { path?: unknown }).path === "string" && typeof (item as { mimeType?: unknown }).mimeType === "string");
      records.set(data.messageId, { content: data.content, attachments });
    }
    // ACT: 兼容只有 easyvideogenImageAttachment 附件记录（无 userMessage 记录）的历史/测试会话；按 user:<entryId>:<index> 归属。
    const imageAttachmentsByEntry = new Map<string, ({ name: string; path: string; mimeType: string; mediaIndex: number } | undefined)[]>();
    for (const entry of branch) {
      if (entry.type !== "custom" || entry.customType !== "easyvideogenImageAttachment") continue;
      const reference = getAgentImageReference({ type: "text", text: "", easyvideogenImage: entry.data });
      if (!reference) continue;
      const match = /^user:([^:]+):(\d+)$/.exec(reference.id);
      if (!match) continue;
      const list = imageAttachmentsByEntry.get(match[1]!) ?? [];
      const index = Number(match[2]);
      if (!list[index]) list[index] = { name: basename(reference.path), path: reference.path, mimeType: reference.mimeType, mediaIndex: index };
      imageAttachmentsByEntry.set(match[1]!, list);
    }
    const plainText = (content: unknown) => typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.flatMap(part => part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : []).join("\n")
        : "";
    const messages: { entryId: string; content: string; attachments: { name: string; path: string; mimeType: string; mediaIndex: number }[] }[] = [];
    for (const entry of branch) {
      if (entry.type !== "message" || entry.message.role !== "user" || deletedIds.has(entry.id)) continue;
      const record = records.get(entry.id);
      // ACT: 图片与视频共用媒体序号（与历史 user:<messageId>:<mediaIndex> 一致）；只筛图片不能重排序号，
      // 否则“视频在前、图片在后”的附件会把图片 ID 误算成 0，与已记录的卸载/恢复/发送身份错位。
      let mediaIndex = 0;
      const fromRecord = (record?.attachments ?? []).flatMap(item => {
        if (!/^(image|video)\//.test(item.mimeType)) return [];
        const indexed = { ...item, mediaIndex: mediaIndex++ };
        return item.mimeType.startsWith("image/") ? [indexed] : [];
      });
      const fromReferences = (imageAttachmentsByEntry.get(entry.id) ?? []).filter((item): item is { name: string; path: string; mimeType: string; mediaIndex: number } => Boolean(item));
      const attachments = fromRecord.length ? fromRecord : fromReferences;
      messages.push({ entryId: entry.id, content: record?.content ?? plainText(entry.message.content), attachments });
    }
    const allImages: UserReferenceImage[] = [];
    for (const message of messages) {
      for (const attachment of message.attachments) {
        allImages.push({ entryId: message.entryId, mediaIndex: attachment.mediaIndex, name: attachment.name, path: attachment.path, mimeType: attachment.mimeType });
      }
    }
    const active = new Set<number>();
    // ACT: 记录曾被明确指定后又弃用/替换的图片，压缩后不能把它们重新回灌进请求。
    const everActive = new Set<number>();
    let cursor = 0;
    const negativeClause = /(?:弃用|放弃|不用|不要|禁止|去掉|删除|替换掉|替换|换掉|换去|删了|删掉|作废|淘汰|撤掉|拿掉|顶替|代替|别用|不再用|不再(?:使用|参考|采用)|取消|移除)/;
    // ACT: “不要删除/别移除这张图”是保护素材，不是撤销或禁止使用；两种解析入口都必须先识别这一语义。
    const protectiveClause = /(?:不要|别|不能|不得|不准|不许|避免|勿|请不要|千万别)[^。！？!?；;\n，,]{0,8}?(?:删除|删掉|删了|删去|删|移除|去掉|去除|撤掉|丢弃)/;
    const positiveClause = /(?:使用|采用|改用|换成|改为|改成|选用|保留|参考|作为|以|用)/;
    // ACT: 无字母的“之前的/刚才的参考图”指此前消息中已明确的图片；不能当成对本条新附件的要求。
    const previousReference = /(?:之前|此前|刚才|先前|前面|原来|原先|旧的?|上一张|前一张|刚发|上面)(?:的|那张|那幅|这个|那个)?\s*(?:参考图|参考图片|图片|图|照片|附件|素材)/;
    const replacementVerb = /(?:改用|换成|改为|改成|替换成|替换为|替代|换掉|换去|顶替|代替)/;
    const currentReference = /(?:这张图|这张图片|这张照片|该图|这个图|本张|附件图|新图|新上传的图|新参考图)/;
    const genericReference = /(?:参考图|参考图片|参考素材|人物参考|场景参考|首帧|尾帧|主角形象依据|上传的图|附件图)/;
    for (const message of messages) {
      const start = cursor;
      const count = message.attachments.length;
      cursor += count;
      // ACT: 并列连词也是指令边界：“不要删除 A 且不要使用 B”必须拆开判断，保护 A 不能掩盖对 B 的撤销。
      const clauses = message.content.split(/[。！？!?；;\n，,]+|(?:并且|以及|同时|且)/).map(item => item.trim()).filter(Boolean);
      let currentReferenced = false;
      let currentExplicitlyRevoked = false;
      for (const clause of clauses) {
        const letters = [...clause.matchAll(/(?:参考图|参考图片|图片|图)\s*([A-Za-z])(?![A-Za-z])/g)].map(match => match[1]!.toUpperCase());
        const protective = protectiveClause.test(clause);
        const negative = !protective && negativeClause.test(clause);
        const previous = previousReference.test(clause);
        // “弃用/换掉之前的参考图”撤销此前已明确引用过的旧图；本条附件由“这张图/改用”另行激活，不能被同一句否定带走。
        if (previous && (negative || replacementVerb.test(clause))) {
          for (let index = 0; index < start; index++) active.delete(index);
        }
        if (letters.length) {
          for (const letter of letters) {
            const index = letter.charCodeAt(0) - 65;
            if (index < 0 || index >= allImages.length) continue;
            if (negative) active.delete(index);
            else if (positiveClause.test(clause)) { active.add(index); everActive.add(index); }
          }
          continue;
        }
        const replaceToCurrent = /(?:用|使用|换成|改为|改成|改用|替换成|替换为|作为|采用)\s*(?:这张|这个图|该图|本张|新图|这张图)/.test(clause);
        const currentMarker = currentReference.test(clause);
        // “不要用/别用/弃用这张图”是对当前所指图片的明确撤销；它可能指向本条新附件，
        // 也可能（本条没有新附件时）指向此前已明确的参考图。不能因为句中含“用这张”就当成正向再引用。
        const negativeCurrent = !protective && currentMarker
          && /(?:不要|不用|别|禁止|取消|不能|不得|避免|弃用|放弃|删除|删掉|移除|去掉|不采用|不使用|不再用|别再|不必)/.test(clause);
        const currentPositive = !negativeCurrent && (replaceToCurrent
          || (currentMarker && !negative && positiveClause.test(clause))
          || (!negative && genericReference.test(clause) && positiveClause.test(clause)));
        if (currentPositive && count > 0) {
          currentReferenced = true;
          for (let index = start; index < start + count; index++) { active.add(index); everActive.add(index); }
        }
        if (negativeCurrent) {
          currentExplicitlyRevoked = true;
          if (count > 0) {
            for (let index = start; index < start + count; index++) active.delete(index);
          } else {
            // 本条没有新附件时，“这张图/该图”指此前明确引用的图：撤销此前 active，不能继续 pinned。
            for (let index = 0; index < start; index++) active.delete(index);
          }
        }
      }
      // 未带字母、也没有明确指向本条新附件的整条否定（如“不要用刚才的图/弃用这些参考图”）：
      // 既不影响已经由“这张图”重新指定的新附件，也要覆盖“别用这些附件”这类对本条附件的否定。
      if (!currentReferenced && !currentExplicitlyRevoked && !protectiveClause.test(message.content)
        && !/(?:参考图|图片|图)\s*[A-Za-z](?![A-Za-z])/.test(message.content)
        && /(?:弃用|不要用|不用|放弃|移除|删除|去掉|别用|不再用)[^。；，,\n]{0,12}?(?:图|照片|附件|参考)/.test(message.content)) {
        for (let index = start; index < start + count; index++) active.delete(index);
      }
    }
    signal?.throwIfAborted();
    const sorted = (indices: Iterable<number>) => [...indices].sort((left, right) => left - right).map(index => allImages[index]!);
    return {
      explicit: sorted(active),
      all: allImages,
      revoked: sorted([...everActive].filter(index => !active.has(index))),
    };
  }
  /**
   * ACT: 图片保留顺序按当前制作/画布的业务用途判断，不按文件名或路径模式猜：
   * 已采用素材、当前画布 active 素材优先；failed/superseded/abandoned 候选优先卸载。
   * 显式 protectedImagePaths 是硬保护；制作/画布用途是软保护（保留到最后，但必要时仍可让位给用户图）。
   * 业务路径在读取时记录到附件 businessPath；历史附件按 sourcePath/path 的内容 hash 反查业务文件。
   */
  async function loadImagePurposeIndex(canvasId: string | undefined, signal?: AbortSignal): Promise<ImagePurposeIndex> {
    const protectedPaths = new Set<string>();
    const discardedPaths = new Set<string>();
    const explicitPaths = new Set<string>();
    const protectedHashes = new Set<string>();
    const discardedHashes = new Set<string>();
    const explicitHashes = new Set<string>();
    function addPurposePath(paths: Set<string>, hashes: Set<string>, value: unknown) {
      const path = normalizePurposePath(value);
      if (!path) return;
      paths.add(path);
      const hash = attachmentImageHash(path);
      if (hash) hashes.add(hash.toLowerCase());
    }
    function removePurposeHash(hashes: Set<string>, value: unknown) {
      const path = normalizePurposePath(value);
      const hash = path ? attachmentImageHash(path) : undefined;
      if (hash) hashes.delete(hash.toLowerCase());
    }
    for (const value of requestOptions?.protectedImagePaths ?? []) {
      const token = parseProtectedImageToken(value);
      if (token.hash) explicitHashes.add(token.hash);
      if (token.path) explicitPaths.add(token.path);
    }
    // ACT: 用户明确指定的参考图进入保护集合（pinned）；普通用户图不自动 pinned，避免预算冲突。
    const collectedUserImages = await collectUserReferenceImages(signal);
    const userReferences = collectedUserImages.explicit;
    const revokedKeys = new Set(collectedUserImages.revoked.map(image => `${image.entryId}:${image.mediaIndex}`));
    const reentryImages = collectedUserImages.all.filter(image => !revokedKeys.has(`${image.entryId}:${image.mediaIndex}`));
    for (const image of userReferences) {
      const path = normalizePurposePath(image.path);
      if (!path) continue;
      explicitPaths.add(path);
      const attachmentHash = attachmentImageHash(path);
      if (attachmentHash) explicitHashes.add(attachmentHash.toLowerCase());
      else {
        try { explicitHashes.add((await fileContentHash(resolve(cwd, path))).toLowerCase()); } catch { /* 文件不可读时仍按路径匹配，读取阶段会 fail-closed 阻断 */ }
      }
    }
    const boundCanvas = normalizePurposePath(canvasId);
    let recordCanvasId: string | undefined;
    try {
      const getSessionFile = (history as { getSessionFile?: () => string | undefined }).getSessionFile;
      const sessionFile = typeof getSessionFile === "function" ? getSessionFile.call(history) : undefined;
      if (sessionFile) {
        const state = await readProductionState(cwd, sessionFile);
        const records = (state?.productions ?? []).filter(record => record.status !== "archived");
        const active = state?.activeProductionId ? records.find(record => record.productionId === state.activeProductionId) : undefined;
        const latest = active ?? [...records].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
        recordCanvasId = latest?.canvasPath ?? latest?.canvasId;
        // ACT: 用途索引只限当前绑定画布/制作，不遍历其它画布的制作记录；无画布上下文时只取当前活动/最新制作。
        const scopedRecords = boundCanvas
          ? records.filter(record => normalizePurposePath(record.canvasPath ?? record.canvasId) === boundCanvas)
          : active ? [active] : latest ? [latest] : [];
        for (const record of scopedRecords) {
          const assets = Object.values(record.assets);
          const adoptedSlots = new Set(assets.filter(asset => isAssetAdopted(asset) && asset.slot).map(asset => asset.slot));
          for (const asset of assets) {
            const path = normalizePurposePath(asset.path);
            if (!path) continue;
            if (isAssetAdopted(asset)) {
              addPurposePath(protectedPaths, protectedHashes, path);
              discardedPaths.delete(path);
              removePurposeHash(discardedHashes, path);
            } else if ((asset.frameRole === "firstFrame" || asset.frameRole === "lastFrame")
              && !["failed", "superseded", "abandoned", "capped"].includes(asset.status)) {
              // ACT: 当前首尾帧是生成必须可用的素材，即使尚未 adopted 也进入保护集合。
              addPurposePath(protectedPaths, protectedHashes, path);
              discardedPaths.delete(path);
              removePurposeHash(discardedHashes, path);
            } else if (asset.status === "failed" || asset.status === "superseded" || asset.status === "abandoned" || asset.status === "capped"
              || (asset.slot && adoptedSlots.has(asset.slot) && asset.status === "passed")) {
              // ACT: 已采用槽位里未采用的历史版本/失败候选属于重复或废弃素材，优先卸载；pendingQuality 新候选不受影响。
              if (!protectedPaths.has(path)) addPurposePath(discardedPaths, discardedHashes, path);
            }
          }
        }
      }
    } catch {
      // 制作记录不可读时退回通用分档，不阻断本轮模型请求。
    }
    const currentCanvas = (canvasId ?? "").trim() || recordCanvasId;
    if (currentCanvas) {
      for (const asset of await readCurrentCanvasAssetPaths(cwd, currentCanvas, signal)) {
        const path = normalizePurposePath(asset);
        if (path && !discardedPaths.has(path)) addPurposePath(protectedPaths, protectedHashes, path);
      }
    }
    const imageFilePattern = /\.(?:png|jpe?g|webp|gif|bmp|svg|ico|avif|tiff?)$/i;
    const hashCache = new Map<string, Promise<string | undefined>>();
    async function fileHashOf(path: string) {
      if (attachmentImageHash(path) || !imageFilePattern.test(path)) return undefined;
      let pending = hashCache.get(path);
      if (!pending) {
        pending = (async () => {
          signal?.throwIfAborted();
          try { return await fileContentHash(resolve(cwd, path)); }
          catch (error) { if (signal?.aborted) throw error; return undefined; }
        })();
        hashCache.set(path, pending);
      }
      return pending;
    }
    async function hashForPaths(paths: ReadonlySet<string>) {
      const hashes = new Set<string>();
      for (const path of paths) {
        const hash = await fileHashOf(path);
        if (hash) hashes.add(hash);
      }
      return hashes;
    }
    return {
      protected: protectedPaths, discarded: discardedPaths, explicit: explicitPaths,
      protectedHashes, discardedHashes, explicitHashes,
      protectAll: requestOptions?.protectAllImages === true,
      userReferences,
      reentryImages,
      revokedReferences: collectedUserImages.revoked,
      hashForPaths,
    };
  }
  async function purposeOfReference(reference: { path: string; sourcePath?: string; businessPath?: string }, index: ImagePurposeIndex): Promise<ImagePurposeMatch> {
    if (index.protectAll) return { protected: true, discarded: false, pinned: true };
    const origin = referenceOrigin(reference);
    if (purposeMatches(origin, index.explicit, index.explicitHashes)) return { protected: true, discarded: false, pinned: true };
    if (origin.hashes.length && index.explicit.size) {
      const explicitFileHashes = await index.hashForPaths(index.explicit);
      if (origin.hashes.some(hash => explicitFileHashes.has(hash))) return { protected: true, discarded: false, pinned: true };
    }
    if (purposeMatches(origin, index.protected, index.protectedHashes)) return { protected: true, discarded: false, pinned: false };
    if (purposeMatches(origin, index.discarded, index.discardedHashes)) return { protected: false, discarded: true, pinned: false };
    if (origin.hashes.length && index.protected.size) {
      const protectedFileHashes = await index.hashForPaths(index.protected);
      if (origin.hashes.some(hash => protectedFileHashes.has(hash))) return { protected: true, discarded: false, pinned: false };
    }
    if (origin.hashes.length && index.discarded.size) {
      const discardedFileHashes = await index.hashForPaths(index.discarded);
      if (origin.hashes.some(hash => discardedFileHashes.has(hash))) return { protected: false, discarded: true, pinned: false };
    }
    return { protected: false, discarded: false, pinned: false };
  }
  function wakeRetryForSteering() {
    if (!runSignal?.aborted && session.isRetrying && session.agent.getQueuedMessages().steering.some(message => message.role === "user"
      || (message.role === "custom" && message.customType === "agentMessage"))) {
      session.abortRetry();
    }
  }
  let retryMessage: { id: string; replyTo?: string } | undefined;
  session.subscribe(event => {
    if (event.type === "queue_update") wakeRetryForSteering();
    if (event.type === "message_start" && event.message.role === "user") retryMessage = undefined;
    if (event.type === "auto_retry_start") {
      const branch = history.getBranch();
      const entry = branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
      const task = branch.findLast(entry => Boolean(getAgentTaskId(entry)));
      retryMessage = entry?.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error"
        ? { id: entry.id, replyTo: getAgentTaskId(task) } : undefined;
      // SDK 在通知后才建立退避 controller；已有插话时立即唤醒，避免继续等重试计时。
      queueMicrotask(wakeRetryForSteering);
    }
    if (event.type === "message_start" && event.message.role === "assistant" && event.message.stopReason !== "aborted" && retryMessage) {
      // ACT: 真正开始下一次生成才替换失败片段；退避期间停止仍保留原回复，原始记录与用量不删除。
      history.appendCustomEntry("easyvideogenRetriedMessage", { messageId: retryMessage.id });
      const { replyTo } = retryMessage;
      retryMessage = undefined;
      onRetry?.(replyTo);
    }
  });
  const afterToolCall = session.agent.afterToolCall;
  const beforeToolCall = session.agent.beforeToolCall;
  const toolReleases = new Map<string, () => void>();
  session.agent.beforeToolCall = async (call, signal) => {
    signal = runSignal && signal ? AbortSignal.any([runSignal, signal]) : runSignal ?? signal;
    const toolCallId = call.toolCall.id;
    // ACT: 制作任务的画布归属由程序固定；普通工具调用不得另建或切换到别的画布（分支走 runtime 自己的受控调用）。
    const switchTarget = (call.args ?? call.toolCall.arguments) as { canvasId?: unknown } | undefined;
    const currentTarget = (requestOptions?.canvas as (CanvasContext & { getConfirmedCanvasPath?: () => string }) | undefined)?.getConfirmedCanvasPath?.();
    const permittedSwitch = call.toolCall.name === "switchCanvas" && typeof switchTarget?.canvasId === "string"
      && [requestOptions?.fixedCanvasId, currentTarget].some(path => path && normalizePurposePath(path) === normalizePurposePath(switchTarget.canvasId));
    if (requestOptions?.fixedCanvasId && (call.toolCall.name === "addCanvas" || (call.toolCall.name === "switchCanvas" && !permittedSwitch))) {
      return { block: true, reason: "本次任务已固定使用当前画布，请直接在这张画布上完成；需要独立画布请从首页重新发起任务。" };
    }
    // ACT: 委派工具在等其它受控任务，不能算作在途操作；否则暂停子任务会挡住父任务排空。
    const coordinator = ["subAgent", "sendAgentMessage", "waitForAgents"].includes(call.toolCall.name);
    const release = coordinator
      ? (await requestOptions?.execution?.wait(signal), undefined)
      : await requestOptions?.execution?.enter(`正在执行 ${call.toolCall.name}`, signal);
    if (release) toolReleases.set(toolCallId, release);
    try { return await beforeToolCall?.(call, signal); }
    catch (error) { clearCanvasReadSnapshot(requestOptions?.canvas?.id, toolCallId); release?.(); toolReleases.delete(toolCallId); throw error; }
  };
  const placeOnCanvas = createCanvasPlacement(requestOptions?.canvas, requestOptions?.prompt, cwd);
  type PlacementCall = Parameters<typeof placeOnCanvas>[0];
  /**
   * 前台超时只结束本次等待，不取消供应商任务。活动 run 仍持有原执行权时，终态回执继续复用同一落点函数；
   * run 已结束、停止或画布执行器不可用时只保留任务与产物证据，等任务中心或下次会话核对。
   */
  function armPendingPlacement(call: PlacementCall, signal?: AbortSignal) {
    const details = call.result.details;
    if (!details || typeof details !== "object" || Array.isArray(details)) return;
    const record = details as { pending?: unknown; taskId?: unknown; results?: unknown };
    const pending = new Map<string, { row?: Record<string, unknown>; index?: number }>();
    if (record.pending === true && typeof record.taskId === "string" && record.taskId) pending.set(record.taskId, {});
    if (Array.isArray(record.results)) {
      for (const row of record.results) {
        if (!row || typeof row !== "object" || Array.isArray(row)) continue;
        const value = row as { pending?: unknown; taskId?: unknown; index?: unknown };
        if (value.pending === true && typeof value.taskId === "string" && value.taskId) {
          pending.set(value.taskId, { row: value as Record<string, unknown>, ...(typeof value.index === "number" ? { index: value.index } : {}) });
        }
      }
    }
    for (const [taskId, pendingInfo] of pending) {
      let handled = false;
      let unsubscribe: (() => void) | undefined;
      const onAbort = () => { unsubscribe?.(); unsubscribe = undefined; };
      const finish = (event: { status?: string; result?: unknown }) => {
        if (handled) return;
        handled = true;
        unsubscribe?.();
        unsubscribe = undefined;
        signal?.removeEventListener("abort", onAbort);
        if (event.status !== "succeeded" || !Array.isArray(event.result) || !event.result.length) return;
        if (signal?.aborted || requestOptions?.isRunActive?.() === false) return;
        const nextDetails = pendingInfo.row
          ? { ...record, results: [{ ...pendingInfo.row, status: "succeeded", assets: event.result, pending: false }] }
          : { ...record, status: "succeeded", pending: false, taskId, assets: event.result };
        const nextCall = {
          ...call,
          toolCall: { ...call.toolCall, id: `${call.toolCall.id}:pending:${taskId}` },
          result: { ...call.result, details: nextDetails },
        } as PlacementCall;
        const placementSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
          : AbortSignal.timeout(60_000);
        const placed = placeOnCanvas(nextCall, placementSignal)
          .then(() => undefined)
          .catch(error => console.warn("[agent] 延迟完成的媒体结果落点失败，任务与产物已保留：", error));
        requestOptions?.pendingPlacements?.set(taskId, placed);
        void placed.finally(() => {
          if (requestOptions?.pendingPlacements?.get(taskId) === placed) requestOptions.pendingPlacements.delete(taskId);
        });
      };
      unsubscribe = onMediaTaskSettled(event => {
        if (event.taskId === taskId) finish(event);
      });
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }
      try {
        const current = getMediaTask(taskId);
        if (current && ["succeeded", "failed", "canceled", "unknown"].includes(current.status)) {
          finish({ status: current.status, result: current.result });
        }
      } catch { /* 任务稍后由回执消费者落定；当前订阅仍然有效。 */ }
    }
  }
  // ACT: 工具读图的产物会被内容寻址保存成附件；这里保留 read 的业务路径，后续用途保护/证据保护才能对上真实素材。
  function readBusinessPathOfToolCall(call: { toolCall: { name: string; arguments?: unknown }; args?: unknown }) {
    if (call.toolCall.name !== "read") return undefined;
    const args = call.args && typeof call.args === "object" && !Array.isArray(call.args) ? call.args : call.toolCall.arguments;
    if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
    return normalizePurposePath((args as { path?: unknown }).path);
  }
  function protectedImageReadError(reference: AgentImageReference, pinned: boolean) {
    const location = reference.businessPath ?? reference.sourcePath ?? "附件";
    return new Error(pinned
      ? t`受保护证据图片无法读取：${location}；不能跳过证据继续审查，请确认文件存在后重试`
      : t`受保护素材图片无法读取：${location}；当前锚点/首尾帧/用户指定参考图缺失或不可读，不能跳过继续，请确认文件存在且可读后重试`);
  }

  // 非 pinned 的历史已卸载图片文件也不可读：必须明确说明无法恢复，不能静默当作“仍可读取的已卸载图片”。
  function unreadableOffloadedImageText(reference: AgentImageReference) {
    const location = reference.businessPath ?? reference.sourcePath ?? "附件";
    return `此前已移出上下文的图片文件缺失或不可读（${location}），无法恢复为图片；不要把它当作仍可读取的已卸载图片，也不要假设已看到该画面。请检查工作区文件是否存在且可读，或请用户重新上传。`;
  }

  session.agent.afterToolCall = async (call, signal) => {
    signal = runSignal && signal ? AbortSignal.any([runSignal, signal]) : runSignal ?? signal;
    clearCanvasReadSnapshot(requestOptions?.canvas?.id, call.toolCall.id);
    if (signal?.aborted && call.isError) {
      releaseGenerationNodeReservations(call.toolCall.id);
      toolReleases.get(call.toolCall.id)?.();
      toolReleases.delete(call.toolCall.id);
      return call.result;
    }
    try {
      signal?.throwIfAborted();
      await placeOnCanvas(call, signal);
      armPendingPlacement(call, signal);
      const observationId = randomUUID();
      const businessPath = readBusinessPathOfToolCall(call);
      const content: (TextContent | ImageContent)[] = [];
      for (const [index, part] of call.result.content.entries()) {
        content.push(part.type === "image" ? await saveAgentImage(cwd, part, `tool:${observationId}:${index}`, signal, { businessPath }) : part);
      }
      // ACT: 三个组合入口均禁用 Pi 扩展；先附件化再交原 hook，避免 SDK 二次缩放和重复尺寸说明。
      const previous = await afterToolCall?.({ ...call, result: { ...call.result, content } }, signal);
      const result: (TextContent | ImageContent)[] = [];
      for (const [index, part] of (previous?.content ?? content).entries()) {
        result.push(part.type === "image" ? await saveAgentImage(cwd, part, `hook:${observationId}:${index}`, signal, { businessPath }) : part);
      }
      return { ...previous, content: result };
    } catch (error) {
      // ACT: 工具后处理失败只影响这一次工具结果，由上层（:333 起的兜底）转成 error 事件；
      // 不再挂到下一轮请求上，避免“已计费却把整轮判失败”。
      if (!signal?.aborted) console.warn("[工具] 调用失败，已作为工具错误返回：", error);
      throw error;
    } finally {
      // ACT: 节点预留必须持续到落点完成（成功、失败、取消都释放），释放按本次工具调用 owner 校验。
      releaseGenerationNodeReservations(call.toolCall.id);
      toolReleases.get(call.toolCall.id)?.();
      toolReleases.delete(call.toolCall.id);
    }
  };

  const streamFunction = session.agent.streamFunction;
  const idleTimeoutMs = requestOptions?.idleTimeoutMs ?? 30 * 60 * 1000;
  session.agent.streamFunction = (model, context, options) => {
    const operationSignal = options?.signal;
    const requestController = new AbortController();
    // SDK 压缩后可能创建新 controller；整轮取消仍约束后续摘要、正文和重试请求。
    const signals = [runSignal, operationSignal, requestController.signal].filter((signal): signal is AbortSignal => !!signal);
    options = { ...options, signal: signals.length ? AbortSignal.any(signals) : undefined };
    const output = createAssistantMessageEventStream();
    void (async () => {
      let partial: AssistantMessage | undefined;
      let release: (() => void) | undefined;
      try {
        release = await requestOptions?.execution?.enter("正在等待模型响应", options?.signal);
        options?.signal?.throwIfAborted();
        const providers = conf.get("settings", {}).customProviders;
        const provider = Array.isArray(providers) ? providers.find(item => item?.id === model.provider) : undefined;
        const auth = await waitForOperation(session.modelRuntime.getAuth(model, { apiKey: options?.apiKey, env: options?.env, signal: options?.signal }), options?.signal, idleTimeoutMs);
        const apiKey = options?.apiKey ?? auth?.auth.apiKey;
        const files = createFileTransport({
          apiUrl: auth?.auth.baseUrl ?? model.baseUrl,
          apiKey: apiKey ?? "",
          protocol: model.api,
        }, { fetch: options?.fetch, signal: options?.signal });
        const maxRequestImageBytes = limits?.maxRequestImageBytes ?? provider?.maxRequestImageBytes ?? 20 * 1024 * 1024;
        const maxRequestBytes = limits?.maxRequestBytes ?? provider?.maxRequestBytes ?? 32 * 1024 * 1024;
        for (const value of [maxRequestImageBytes, maxRequestBytes]) {
          if (!Number.isSafeInteger(value) || value <= 0) throw new Error("图片请求预算必须为正安全整数");
        }
        const references = new Map<string, AgentImageReference>();
        const branch = history.getBranch();
        // ACT: 历史消息身份按上下文顺序对应条目 ID；同一正文/hash 的多条消息各自保留身份，不能用内容 hash 当 entryId。
        let contextEntries: typeof branch;
        try { contextEntries = history.buildContextEntries(); } catch { contextEntries = branch; }
        const messageEntries = new Map<string, string[]>();
        for (const entry of contextEntries) {
          if (entry.type !== "message") continue;
          const hash = contentHash(entry.message);
          messageEntries.set(hash, [...(messageEntries.get(hash) ?? []), entry.id]);
        }
        const offloadState = collectImageOffloadState(branch, { strict: true });
        // ACT: 历史 offload 记录不再永久屏蔽图片；每轮先尝试重新纳入，预算不足再重新卸载。
        // historyOffloaded 用于记录真实状态转换与 thinking 失效；activeOffloaded 只表示本轮已卸下的图片。
        const historyOffloaded = new Set(offloadState.offloaded);
        const activeOffloaded = new Set<string>();
        const invalidThinking = new Set(offloadState.invalidThinking);
        for (const entry of branch) {
          if (entry.type !== "custom" || entry.customType !== "easyvideogenImageAttachment") continue;
          const reference = getAgentImageReference({ type: "text", text: "", easyvideogenImage: entry.data });
          if (!reference) throw new Error("历史图片附件记录无效");
          references.set(reference.id, reference);
        }
        const loaded = new Map<string, ImageContent>();
        async function readImage(reference: AgentImageReference) {
          if (!loaded.has(reference.path)) loaded.set(reference.path, await readAgentImage(cwd, reference, options?.signal));
          return loaded.get(reference.path)!;
        }
        function recordOffload(ids: string[]) {
          const newly = ids.filter(id => !activeOffloaded.has(id));
          // ACT: 只有真正卸载图片时才影响 thinking；迁移/替换不再写入空图片的卸载记录。
          if (!newly.length) return false;
          const thinking = context.messages.filter(message => message.role === "assistant" && message.content.some(part => part.type === "thinking"))
            .map(contentHash).filter(key => !invalidThinking.has(key));
          options?.signal?.throwIfAborted();
          for (const id of newly) activeOffloaded.add(id);
          for (const key of thinking) invalidThinking.add(key);
          const recorded = newly.filter(id => !historyOffloaded.has(id));
          if (recorded.length) {
            history.appendCustomEntry("easyvideogenImageOffload", { images: recorded, thinking });
            for (const id of recorded) historyOffloaded.add(id);
            // ACT: 图片因请求预算被移出上下文时必须让用户看见；只在状态真正变化时提示，避免重复警告。
            try { onImagesOffloaded?.(recorded.map(id => ({ id, sourcePath: references.get(id)?.sourcePath }))); }
            catch (error) { console.warn("[agent] 发送图片卸载提示失败", error); }
          }
          return true;
        }
        let currentContextReferenceIds = new Set<string>();
        // ACT: onPayload 里按稳定图片 ID 注入的用户/外部附件也属于本次请求；恢复与发送确认必须包含它们。
        let currentPayloadReferenceIds = new Set<string>();
        let sentNotified = false;
        function restoreImages() {
          const restored = [...new Set([...currentContextReferenceIds, ...currentPayloadReferenceIds])].filter(id => historyOffloaded.has(id) && !activeOffloaded.has(id));
          if (!restored.length) return;
          // ACT: 只在图片确实重新进入本轮请求后写恢复记录（offload/restore 成对出现，无变化时不追加）。
          history.appendCustomEntry("easyvideogenImageRestore", { images: restored });
          for (const id of restored) historyOffloaded.delete(id);
          // ACT: 通知宿主把已恢复的附件同步回可见状态；只在状态真正变化后触发，避免刷新前一直显示已卸载。
          try { onImagesRestored?.(restored.map(id => ({ id, sourcePath: references.get(id)?.sourcePath }))); }
          catch (error) { console.warn("[agent] 发送图片恢复提示失败", error); }
        }
        function notifyImagesSent() {
          if (sentNotified) return;
          sentNotified = true;
          const sent = [...new Set([...currentContextReferenceIds, ...currentPayloadReferenceIds])]
            .filter(id => !activeOffloaded.has(id));
          if (!sent.length) return;
          // ACT: 只有请求真正成功返回后才记录“已发送”；失败/取消不写发送确认。
          try { onImagesSent?.(sent.map(id => ({ id, sourcePath: references.get(id)?.sourcePath }))); }
          catch (error) { console.warn("[agent] 记录图片发送状态失败", error); }
        }
        // ACT: 压缩后被重新纳入请求的用户图片必须在历史里留下“已回灌”证据，
        // 否则重载会话时只看到 message.compacted 而误报“本次模型输入不再包含这些附件”。
        function recordReentryRestores() {
          if (!reentryReferenceIds.length) return;
          const activeIds = new Set([...currentContextReferenceIds, ...currentPayloadReferenceIds]);
          const restored = reentryReferenceIds.filter(id => activeIds.has(id) && !activeOffloaded.has(id));
          if (!restored.length) return;
          const currentBranch = history.getBranch();
          const latestCompaction = currentBranch.findLastIndex(entry => entry.type === "compaction");
          if (latestCompaction < 0) return;
          const recorded = new Set<string>();
          for (const entry of currentBranch.slice(latestCompaction + 1)) {
            if (entry.type !== "custom" || entry.customType !== "easyvideogenImageRestore") continue;
            const data = entry.data as { images?: unknown } | undefined;
            if (Array.isArray(data?.images)) for (const id of data.images) if (typeof id === "string") recorded.add(id);
          }
          const fresh = restored.filter(id => !recorded.has(id));
          if (!fresh.length) return;
          history.appendCustomEntry("easyvideogenImageRestore", { images: fresh });
          try { onImagesRestored?.(fresh.map(id => ({ id, sourcePath: references.get(id)?.sourcePath }))); }
          catch (error) { console.warn("[agent] 发送图片回灌状态失败", error); }
        }
        // ACT: 来源角色与本轮位置取自请求上下文：最新用户消息或有效 assistant 回复之后的工具图算本轮证据。
        // 同一回合内的旧工具图、跨回合的过程图都算旧过程图；legacy 裸图片按源消息 role 归类，不依赖 user: 前缀或附件路径。
        const lastUserMessageIndex = context.messages.findLastIndex(message => message.role === "user");
        const lastAssistantMessageIndex = context.messages.findLastIndex(message => message.role === "assistant"
          && message.stopReason !== "error" && message.stopReason !== "aborted");
        const currentRoundStart = Math.max(lastUserMessageIndex, lastAssistantMessageIndex);
        const imageSources = new Map<string, ImageSourceInfo>();
        const purposeIndex = await loadImagePurposeIndex(requestOptions?.canvas?.id, options?.signal);
        const revokedReferenceIds = new Set(purposeIndex.revokedReferences.map(item => `user:${item.entryId}:${item.mediaIndex}`));
        // ACT: 被压缩出上下文的用户图片可重新进入请求：从附件记录恢复真实图片字节，而不是只靠摘要文字。
        // 仍有效（未被弃用/替换）的用户图都允许回灌：明确指定的参考图保持 pinned 保护；普通用户图仍按 user 档参与预算卸载。
        const contextEntryIds = new Set(contextEntries.map(entry => entry.id));
        const explicitReferenceKeys = new Set(purposeIndex.userReferences.map(item => `${item.entryId}:${item.mediaIndex}`));
        const reentryParts: (TextContent & { easyvideogenImage?: AgentImageReference })[] = [];
        const reentryReferenceIds: string[] = [];
        for (const item of purposeIndex.reentryImages) {
          if (contextEntryIds.has(item.entryId)) continue;
          const explicit = explicitReferenceKeys.has(`${item.entryId}:${item.mediaIndex}`);
          const referenceId = `user:${item.entryId}:${item.mediaIndex}`;
          let reference = references.get(referenceId);
          if (!reference) {
            let bytes: Uint8Array;
            try { bytes = Buffer.from(await readFile(resolve(cwd, item.path), { signal: options?.signal }) as Uint8Array); }
            catch (error) {
              if (options?.signal?.aborted) throw error;
              if (explicit) throw new Error(t`受保护的用户参考图无法读取：${item.path}；该图片已压缩出上下文且文件缺失或不可读，不能跳过继续，请确认文件存在且可读后重试`);
              // 非 pinned 的普通用户图缺失/不可读：明确提示未能重新载入，不阻断整轮请求，也不冒充已看到。
              reentryParts.push({ type: "text", text: `[早期用户图片无法重新载入：${normalizePurposePath(item.path) ?? item.path}（文件缺失或不可读；不是仍可恢复的已卸载图片）]` });
              continue;
            }
            try {
              const saved = await saveAgentImage(cwd, { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: item.mimeType }, referenceId, options?.signal);
              reference = saved.easyvideogenImage;
            } catch (error) {
              if (options?.signal?.aborted) throw error;
              if (explicit) throw new Error(t`受保护的用户参考图无法读取或不是有效图片：${item.path}；不能跳过继续，请确认文件内容后重试`);
              reentryParts.push({ type: "text", text: `[早期用户图片无法重新载入：${normalizePurposePath(item.path) ?? item.path}（不是有效图片）]` });
              continue;
            }
            references.set(referenceId, reference);
            history.appendCustomEntry("easyvideogenImageAttachment", reference);
          }
          if (!reentryParts.length || !reentryParts.some(part => part.text?.startsWith("【已压缩出上下文的用户图片】"))) {
            reentryParts.unshift({ type: "text", text: "【已压缩出上下文的用户图片】以下为从早先用户消息重新纳入的图片（仍属于当前有效要求，不是新指令；明确指定的参考图受保护，其余可按预算卸载）；请以实际画面为准，不要按文件名或路径猜测。" });
          }
          reentryParts.push({ type: "text", text: `[${explicit ? "用户参考图" : "用户图片"}：${item.name} → ${normalizePurposePath(item.path) ?? item.path}]`, easyvideogenImage: reference });
          reentryReferenceIds.push(reference.id);
        }
        const reentryMessage = reentryParts.length ? { role: "user", content: reentryParts } as Message : undefined;
        let networkRecoveries = 0;
        for (;;) {
          options?.signal?.throwIfAborted();
          const messageHashCursor = new Map<string, number>();
          const imageQueue = new Map<string, AgentImageReference[]>();
          const contextReferenceIds = new Set<string>();
          const messages: Message[] = [];
          const requestMessages = [
            ...context.messages,
            ...(reentryMessage ? [reentryMessage] : []),
          ];
          for (const [messageIndex, message] of requestMessages.entries()) {
            const currentRound = currentRoundStart >= 0 && messageIndex > currentRoundStart;
            if (message.role === "assistant" || typeof message.content === "string") { messages.push(message); continue; }
            // ACT: 消息身份取上下文顺序对应的历史条目 ID，同一正文/内容 hash 的多条消息也不会共用身份。
            const messageHash = contentHash(message);
            const occurrence = messageHashCursor.get(messageHash) ?? 0;
            messageHashCursor.set(messageHash, occurrence + 1);
            const entryId = messageEntries.get(messageHash)?.[occurrence] ?? `context-entry-${messageIndex}`;
            const content: (TextContent | ImageContent)[] = [];
            // ACT: legacy 图片 ID 使用媒体序号（仅图片/视频占位），与附件可见性/卸载消费端口径一致。
            let mediaIndex = 0;
            for (const part of message.content) {
              let reference = getAgentImageReference(part);
              if ("easyvideogenImage" in part && !reference) throw new Error("图片附件引用无效");
              const mediaPart = isMediaContentPart(part);
              const currentMediaIndex = mediaPart ? mediaIndex : undefined;
              if (mediaPart) mediaIndex += 1;
              if (part.type === "image") {
                const id = `legacy:${entryId}:${currentMediaIndex ?? 0}`;
                reference = references.get(id);
                if (!reference) {
                  const saved = await saveAgentImage(cwd, part, id, options?.signal);
                  reference = saved.easyvideogenImage;
                  history.appendCustomEntry("easyvideogenImageAttachment", reference);
                  references.set(id, reference);
                }
              }
              if (!reference) { content.push(part); continue; }
              // ACT: 用户已明确弃用/替换的参考图即使仍留在较早消息里，也不能继续进入当前模型请求。
              if (revokedReferenceIds.has(reference.id)) {
                recordOffload([reference.id]);
                content.push({ type: "text", text: getOffloadedImageText(reference) });
                continue;
              }
              const purpose = await purposeOfReference(reference, purposeIndex);
              imageSources.set(reference.id, { role: message.role, currentRound, ...purpose });
              references.set(reference.id, reference);
              contextReferenceIds.add(reference.id);
              let image: ImageContent;
              try {
                image = await readImage(reference);
              } catch (error) {
                if (options?.signal?.aborted) throw error;
                // ACT: 受保护证据/素材（含用户明确指定参考图、当前锚点、首尾帧）不可读时必须阻断，不能静默跳过继续。
                if (purpose.pinned || purpose.protected) throw protectedImageReadError(reference, purpose.pinned);
                // ACT: 曾卸载且文件已不可读的非 pinned 图按仍卸载处理，但必须明确提示文件不可读，不能静默沿用可恢复文案。
                if (historyOffloaded.has(reference.id) || activeOffloaded.has(reference.id)) {
                  activeOffloaded.add(reference.id);
                  content.push({ type: "text", text: unreadableOffloadedImageText(reference) });
                  continue;
                }
                throw error;
              }
              const key = contentHash(image.data);
              imageQueue.set(key, [...(imageQueue.get(key) ?? []), reference]);
              const text = part.type === "text" ? part.text
                : `[图片附件：${reference.businessPath ?? reference.sourcePath}]${reference.note ? `\n${reference.note}` : ""}`;
              content.push({ type: "text", text }, image);
            }
            messages.push({ ...message, content });
          }
          currentContextReferenceIds = contextReferenceIds;
          const requestContext = {
            ...context,
            messages: messages.flatMap((message, index) => {
              if (message.role !== "assistant" || !context.messages[index] || !invalidThinking.has(contentHash(context.messages[index]))) return [message];
              const content = message.content.filter(part => part.type !== "thinking");
              return content.length ? [{ ...message, content }] : [];
            }),
          };
          let restart = false;
          const rebuildRequest = new Error("图片上下文已调整，重新构建请求");
          let http413 = false;
          let fatalError: { error: unknown } | undefined;
          let activeImages: { reference: AgentImageReference; file: RequestFile }[] = [];
          const pinnedActiveImages = () => activeImages.filter(image => imageSources.get(image.reference.id)?.pinned === true);
          function protectedImageBudgetError(pinned: { reference: AgentImageReference }[]) {
            return new Error(t`本次请求有 ${pinned.length} 张受保护证据图片不能因预算被卸载，但仍超过图片请求限制；请提高模型的图片请求预算或减少本次审查证据后重试`);
          }
          function offloadBytes(target: number, count = 0, useFileBytes = false) {
            const candidates: ImageOffloadCandidate[] = [];
            const sizes = new Map<string, ImageOffloadCandidate>();
            for (const image of activeImages) {
              const id = image.reference.id;
              const previous = sizes.get(id);
              const bytes = useFileBytes ? image.reference.bytes : image.file.inlineBytes;
              if (previous) {
                previous.bytes += bytes;
                previous.count += 1;
              } else {
                const candidate = { id, bytes, count: 1, order: candidates.length };
                sizes.set(id, candidate);
                candidates.push(candidate);
              }
            }
            // ACT: 废弃/失败候选 → 旧过程图 → 本轮过程图 → 当前采用锚点/首尾帧 → 用户图；预算仍需满足，必要时连同用户图一起卸载；pinned 证据永不卸载。
            const ids = selectImagesForOffload(
              candidates.filter(candidate => !activeOffloaded.has(candidate.id) && candidate.bytes > 0 && imageSources.get(candidate.id)?.pinned !== true),
              target, count, imageSources,
            );
            if (!ids.length) return false;
            if (ids.some(id => imageSources.get(id)?.pinned === true)) throw new Error("受保护图片不能因预算被卸载");
            recordOffload(ids);
            return true;
          }
          const request = files.fetch;
          const stream = await waitForOperation(Promise.resolve(streamFunction(model, requestContext, {
            ...options,
            apiKey,
            onPayload: async (payload, requestModel) => {
              try {
                const body = await options?.onPayload?.(payload, requestModel) ?? payload;
                const images = getRequestFiles(body).filter(file => file.mimeType.toLowerCase().startsWith("image/"));
                const imageCursors = new Map<string, number>();
                activeImages = [];
                currentPayloadReferenceIds = new Set();
                for (const image of images) {
                  options?.signal?.throwIfAborted();
                  const imageKey = contentHash(image.data);
                  const cursor = imageCursors.get(imageKey) ?? 0;
                  let reference = image.id ? references.get(image.id) : imageQueue.get(imageKey)?.[cursor];
                  if (!image.id) imageCursors.set(imageKey, cursor + 1);
                  const fromContext = !image.id && Boolean(reference);
                  if (!reference) {
                    if (!image.id) throw new Error("onPayload 注入的图片必须提供稳定的 easyvideogenImageId，每次重新观察图片时使用新 ID");
                    const saved = await saveAgentImage(cwd, { type: "image", data: image.data, mimeType: image.mimeType }, image.id, options?.signal);
                    reference = saved.easyvideogenImage;
                    history.appendCustomEntry("easyvideogenImageAttachment", reference);
                    references.set(image.id, reference);
                  }
                  if (!imageSources.has(reference.id)) {
                    const purpose = await purposeOfReference(reference, purposeIndex);
                    imageSources.set(reference.id, { currentRound: true, ...purpose });
                  }
                  // ACT: 用户已明确撤销/替换的参考图，即使经 onPayload 以稳定 ID 注入，也不能继续发送。
                  if (revokedReferenceIds.has(reference.id)) {
                    recordOffload([reference.id]);
                    image.offload(getOffloadedImageText(reference));
                    continue;
                  }
                  if (activeOffloaded.has(reference.id)) { image.offload(getOffloadedImageText(reference)); continue; }
                  let fixed: ImageContent;
                  try {
                    fixed = await readImage(reference);
                  } catch (error) {
                    if (options?.signal?.aborted) throw error;
                    const source = imageSources.get(reference.id);
                    // 受保护证据/素材/生成前素材不可读必须 fail-closed；非 pinned 的历史卸载图明确提示不可读。
                    if (source?.pinned || source?.protected) throw protectedImageReadError(reference, source.pinned === true);
                    if (historyOffloaded.has(reference.id) || activeOffloaded.has(reference.id)) {
                      activeOffloaded.add(reference.id);
                      image.offload(unreadableOffloadedImageText(reference));
                      continue;
                    }
                    throw error;
                  }
                  image.replace(fixed, fromContext ? undefined : reference.note);
                  // ACT: 真正留在本次请求里的图片才计入发送/恢复清单（含用户附件等按稳定 ID 注入的图片）。
                  currentPayloadReferenceIds.add(reference.id);
                  activeImages.push({ reference, file: image });
                }
                if (restart) throw rebuildRequest;
                try { await files.prepare(body); }
                catch (error) {
                  // 文件 ID 只缩小 JSON；供应商仍限制图片总字节和张数，超限也按旧观察卸载。
                  if (error instanceof FileRequestLimitError) {
                    if (offloadBytes(error.excessBytes, error.excessCount, true)) {
                      restart = true;
                      throw rebuildRequest;
                    }
                    const pinned = pinnedActiveImages();
                    if (pinned.length) throw protectedImageBudgetError(pinned);
                  }
                  throw error;
                }
                const imageBytes = activeImages.reduce((sum, image) => sum + image.file.inlineBytes, 0);
                const bodyBytes = Buffer.byteLength(JSON.stringify(body), "utf8");
                // ACT: 上传后再计内联 base64 与 JSON；文件 ID 不再占用内联预算，超限仍卸载旧观察。
                if (imageBytes > maxRequestImageBytes || bodyBytes > maxRequestBytes) {
                  if (!offloadBytes(Math.max(imageBytes - maxRequestImageBytes, bodyBytes - maxRequestBytes))) {
                    const nonImageBytes = Math.max(0, bodyBytes - imageBytes);
                    const pinned = pinnedActiveImages();
                    if (pinned.length && nonImageBytes <= maxRequestBytes) throw protectedImageBudgetError(pinned);
                    throw new Error(t`模型请求的非图片内容超过 ${maxRequestBytes} 字节预算，请压缩对话或减少附件内容后重试`);
                  }
                  restart = true;
                }
                if (restart) throw rebuildRequest;
                return body;
              } catch (error) {
                if (error !== rebuildRequest) fatalError = { error };
                throw error;
              }
            },
            fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
              const inputRequest = typeof input === "object" && "url" in input ? input : undefined;
              const requestSignal = init?.signal === undefined ? inputRequest?.signal : init.signal;
              const signal = options?.signal && requestSignal ? AbortSignal.any([options.signal, requestSignal]) : options?.signal ?? requestSignal;
              signal?.throwIfAborted();
              if (typeof init?.body === "string" && Buffer.byteLength(init.body, "utf8") > maxRequestBytes) {
                try {
                  const bodyBytes = Buffer.byteLength(init.body, "utf8");
                  restart = offloadBytes(bodyBytes - maxRequestBytes);
                  if (!restart) {
                    const imageBytes = activeImages.reduce((sum, image) => sum + image.file.inlineBytes, 0);
                    const pinned = pinnedActiveImages();
                    fatalError = { error: pinned.length && Math.max(0, bodyBytes - imageBytes) <= maxRequestBytes
                      ? protectedImageBudgetError(pinned)
                      : new Error(t`模型请求的非图片内容超过 ${maxRequestBytes} 字节预算，请压缩对话或减少附件内容后重试`) };
                  }
                } catch (error) { fatalError = { error }; }
                return new Response(JSON.stringify({ error: { message: "请求超过本地字节限制" } }), {
                  status: 413, headers: { "content-type": "application/json", "x-should-retry": "false" },
                });
              }
              const response = await request(input, { ...init, signal });
              if (response.status !== 413) return response;
              http413 = true;
              const headers = new Headers(response.headers);
              headers.set("x-should-retry", "false");
              return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
            }, request),
          })), options?.signal, idleTimeoutMs);
          let visible = false;
          let start: AssistantMessageEvent | undefined;
          let retry = false;
          const iterator = stream[Symbol.asyncIterator]();
          for (;;) {
            const next = await waitForOperation(iterator.next(), options?.signal, idleTimeoutMs);
            if (next.done) break;
            const event = next.value;
            options?.signal?.throwIfAborted();
            if ("partial" in event) partial = event.partial;
            if (event.type === "start") { start = event; continue; }
            if (event.type === "error") {
              if (fatalError) throw fatalError.error;
              const imageBytes = activeImages.reduce((sum, image) => sum + image.file.inlineBytes, 0);
              const offloadedFor413 = !visible && !restart && http413 && networkRecoveries < 4
                && offloadBytes(Math.max(1, networkRecoveries === 3 ? imageBytes : imageBytes / 2));
              if (!visible && (restart || offloadedFor413)) {
                if (http413) networkRecoveries++;
                retry = true;
                break;
              }
              if (!visible && http413) {
                const pinned = pinnedActiveImages();
                if (pinned.length && !activeImages.some(image => !imageSources.get(image.reference.id)?.pinned && !activeOffloaded.has(image.reference.id))) {
                  throw protectedImageBudgetError(pinned);
                }
              }
            }
            if (start) { output.push(start); start = undefined; }
            output.push(event);
            visible = true;
            if (event.type === "done") {
              notifyImagesSent();
              restoreImages();
              recordReentryRestores();
            }
            if (event.type === "done" || event.type === "error") return;
          }
          if (retry) continue;
          const message = await waitForOperation(stream.result(), options?.signal, idleTimeoutMs);
          options?.signal?.throwIfAborted();
          if (message.stopReason !== "error" && message.stopReason !== "aborted") {
            notifyImagesSent();
            restoreImages();
            recordReentryRestores();
          }
          if (start) output.push(start);
          output.push(message.stopReason === "error" || message.stopReason === "aborted"
            ? { type: "error", reason: message.stopReason, error: message }
            : { type: "done", reason: message.stopReason as "stop" | "length" | "toolUse", message });
          return;
        }
      } catch (error) {
        const reason = runSignal?.aborted ? runSignal.reason : operationSignal?.aborted ? operationSignal.reason : error;
        const message: AssistantMessage = {
          role: "assistant", content: partial?.content ?? [], api: model.api, provider: model.provider, model: model.id,
          stopReason: runSignal?.aborted || operationSignal?.aborted ? "aborted" : "error",
          errorMessage: reason instanceof Error ? reason.message : String(reason),
          usage: partial?.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          timestamp: Date.now(),
        };
        output.push({ type: "error", reason: message.stopReason as "error" | "aborted", error: message });
      } finally {
        requestController.abort();
        release?.();
        output.end();
      }
    })();
    return output;
  };
}
