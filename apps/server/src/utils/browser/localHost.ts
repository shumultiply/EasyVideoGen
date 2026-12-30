import { createHash } from "node:crypto";
import type { NativeTabBridge, NativeTabEvent, NativeTabInfo } from "@easyvideogen/tool-browser/host";

/**
 * 本机原生宿主登记的已授权会话：只有用户在本机显式配对并完成 bind 后才出现。
 * ACT: 环境变量或安装记录只说明扩展装过，不等于当前用户已授权；真实标签模式以本表为准。
 */
export type LocalHostBinding = {
  extensionId: string;
  token: string;
  requestId: string;
  tabId: string;
  origin: string;
  documentId: string;
  generation: number;
  boundAt: number;
  /** 租约到期时间；到期后服务端立即撤权，旧令牌不能再选择或派发。 */
  expiresAt: number;
  workspace?: string;
  session?: string;
};

export type LocalHostBindingInput = Omit<LocalHostBinding, "expiresAt"> & { expiresAt?: number };

/** 标签租约默认有效期；与扩展本地 grant 期限一致，到期由两端各自回收。 */
export const localHostLeaseTtlMs = 10 * 60 * 1000;
/** 单次动作授权与截图票据的短时有效期。 */
export const localHostGrantTtlMs = 60 * 1000;

const bindings = new Map<string, LocalHostBinding>();
const listeners = new Set<(event: LocalHostEvent) => void>();
const bindingTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** 即使旧绑定已释放也不回退代次，重新配对后仍严格递增。 */
const generationHighWater = new Map<string, number>();
let expiredBindings = 0;

// ---------------------------------------------------------------------------
// 单次截图分片重组：分片只属于一个会话与请求号，最多 8MiB，控制帧不超过 64KiB。
// 图像字节只留在重组内存并回给请求者；日志只记录字节数与结果。
// ---------------------------------------------------------------------------
export const localHostScreenshotLimits = {
  maxBytes: 8 * 1024 * 1024,
  chunkBytes: 48 * 1024,
  maxControlFrameBytes: 64 * 1024,
  maxChunkPayloadBytes: 64 * 1024,
  timeoutMs: 30_000,
} as const;

export type LocalHostScreenshotLogEntry = {
  sessionId: string;
  requestId: string;
  bytes: number;
  result: "started" | "chunk" | "completed" | "missing" | "tooLarge" | "controlFrameTooLarge" | "outOfOrder" | "invalidLength" | "hashMismatch" | "sessionMismatch" | "timeout" | "rejected";
};

type ScreenshotAssembly = {
  token: string;
  sessionId: string;
  requestId: string;
  mimeType: string;
  totalBytes: number;
  chunkCount: number;
  sha256: string;
  chunks: Map<number, Uint8Array>;
  receivedBytes: number;
  nextIndex: number;
  startedAt: number;
};

const screenshotAssemblies = new Map<string, ScreenshotAssembly>();
/** 仅记录字节数和结果，任何分片/图像内容都不写入日志。 */
export const localHostScreenshotLog: LocalHostScreenshotLogEntry[] = [];
/** 截图分片重组完成后的成片，等扩展最终 result 到达时合并回执。 */
const completedScreenshots = new Map<string, { image: Uint8Array; mimeType: string; sha256: string; bytes: number }>();
/** 分片校验失败的请求号：最终 result 到达时覆盖为失败，绝不放行图像。 */
const failedScreenshots = new Map<string, string>();
/** 扩展只能消费宿主签发的单次动作授权；调用者自报的编号无效。 */
const actAuthorizations = new Map<string, LocalHostActGrant>();
/** 截图同样使用宿主签发的一次性票据。 */
const screenshotTickets = new Map<string, LocalHostScreenshotTicket>();
/** 已消费编号保留一段时间用于区分“已使用”和“不存在”，不保存任何页面内容。 */
const usedActAuthorizations = new Set<string>();
const usedScreenshotTickets = new Set<string>();
function markUsed(set: Set<string>, id: string) {
  set.add(id);
  if (set.size > 1024) set.delete(set.values().next().value!);
}

export type LocalHostActGrant = {
  authorizationId: string;
  singleUse: true;
  expiresAt: number;
  token: string;
  action: string;
  ref?: string;
  projectionId?: string;
};

export type LocalHostScreenshotTicket = {
  ticketId: string;
  singleUse: true;
  expiresAt: number;
  token: string;
  requestId: string;
};

function clearGrantsForToken(token: string) {
  for (const [id, grant] of actAuthorizations) if (grant.token === token) actAuthorizations.delete(id);
  for (const [id, ticket] of screenshotTickets) if (ticket.token === token) screenshotTickets.delete(id);
  for (const [requestId, assembly] of screenshotAssemblies) if (assembly.token === token) screenshotAssemblies.delete(requestId);
}

export function clearLocalHostGrants() {
  actAuthorizations.clear();
  screenshotTickets.clear();
  usedActAuthorizations.clear();
  usedScreenshotTickets.clear();
  completedScreenshots.clear();
  failedScreenshots.clear();
}

function screenshotLog(sessionId: string, requestId: string, bytes: number, result: LocalHostScreenshotLogEntry["result"]) {
  localHostScreenshotLog.push({ sessionId, requestId, bytes, result });
  if (localHostScreenshotLog.length > 500) localHostScreenshotLog.splice(0, localHostScreenshotLog.length - 500);
}

function clearScreenshotToken(token: string) {
  for (const [requestId, assembly] of screenshotAssemblies) if (assembly.token === token) screenshotAssemblies.delete(requestId);
}

export function clearLocalHostScreenshotState() {
  screenshotAssemblies.clear();
  completedScreenshots.clear();
  failedScreenshots.clear();
}

function sessionKeyOf(binding: LocalHostBinding) {
  return binding.session ?? binding.workspace ?? binding.token;
}

function decodeBase64Strict(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) return undefined;
  return bytes;
}

function isHexSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

export type LocalHostScreenshotOutcome =
  | { ok: true; requestId: string; sessionId: string; bytes: number; image: Uint8Array; sha256: string; mimeType: string }
  | { ok: false; requestId: string; code: "notFound" | "unauthorized" | "badFrame" | "controlFrameTooLarge" | "tooLarge" | "outOfOrder" | "invalidLength" | "missingChunks" | "hashMismatch" | "sessionMismatch" | "timeout" };

/**
 * 接收扩展分片并重组：先校验控制帧大小、总长与 8MiB 上限，再依序校验长度/索引，最后核对 SHA-256。
 * 跨会话、超时、乱序、截断、缺片或散列不符都会清空内存并返回 0 图；日志不含图像字节。
 */
export function receiveLocalHostScreenshotChunk(input: { token: string; message: unknown; now?: number; timeoutMs?: number }): LocalHostScreenshotOutcome {
  const now = input.now ?? Date.now();
  const timeoutMs = input.timeoutMs ?? localHostScreenshotLimits.timeoutMs;
  const binding = bindings.get(input.token);
  if (!binding || binding.expiresAt <= now) return { ok: false, requestId: "", code: "unauthorized" };
  const sessionId = sessionKeyOf(binding);
  if (!input.message || typeof input.message !== "object") return { ok: false, requestId: "", code: "badFrame" };
  const message = input.message as { type?: unknown; requestId?: unknown; totalBytes?: unknown; chunkCount?: unknown; sha256?: unknown; mimeType?: unknown; index?: unknown; total?: unknown; data?: unknown };
  const requestId = typeof message.requestId === "string" ? message.requestId : "";
  if (!requestId) return { ok: false, requestId: "", code: "badFrame" };
  const type = message.type;

  // 过期状态先清内存；之后再按正常路径拒绝或处理。
  for (const [key, assembly] of screenshotAssemblies) {
    if (now - assembly.startedAt > timeoutMs) {
      screenshotAssemblies.delete(key);
      screenshotLog(assembly.sessionId, assembly.requestId, assembly.receivedBytes, "timeout");
    }
  }

  if (type === "screenshotStart" || type === "screenshotEnd") {
    if (Buffer.byteLength(JSON.stringify(input.message), "utf8") > localHostScreenshotLimits.maxControlFrameBytes) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, 0, "controlFrameTooLarge");
      return { ok: false, requestId, code: "controlFrameTooLarge" };
    }
  }

  if (type === "screenshotStart") {
    const totalBytes = Number(message.totalBytes);
    const chunkCount = Number(message.chunkCount);
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || !Number.isSafeInteger(chunkCount) || chunkCount <= 0 || chunkCount !== Math.ceil(totalBytes / localHostScreenshotLimits.chunkBytes) || !isHexSha256(message.sha256) || typeof message.mimeType !== "string" || !/^image\/[a-z0-9.+-]+$/i.test(message.mimeType)) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, Number.isFinite(totalBytes) ? totalBytes : 0, "rejected");
      return { ok: false, requestId, code: "badFrame" };
    }
    if (totalBytes > localHostScreenshotLimits.maxBytes) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, totalBytes, "tooLarge");
      return { ok: false, requestId, code: "tooLarge" };
    }
    const existing = screenshotAssemblies.get(requestId);
    if (existing) {
      // 同一请求号只能属于一个会话；跨会话抢占清空原内存，双方都拿不到图。
      if (existing.token !== input.token || existing.sessionId !== sessionId) {
        screenshotAssemblies.delete(requestId);
        screenshotLog(existing.sessionId, requestId, existing.receivedBytes, "sessionMismatch");
        screenshotLog(sessionId, requestId, 0, "sessionMismatch");
        return { ok: false, requestId, code: "sessionMismatch" };
      }
      // 同一会话重复开始：丢弃旧内存，按新票重新开始。
      screenshotAssemblies.delete(requestId);
    }
    screenshotAssemblies.set(requestId, {
      token: input.token,
      sessionId,
      requestId,
      mimeType: String(message.mimeType),
      totalBytes,
      chunkCount,
      sha256: String(message.sha256).toLowerCase(),
      chunks: new Map(),
      receivedBytes: 0,
      nextIndex: 0,
      startedAt: now,
    });
    screenshotLog(sessionId, requestId, totalBytes, "started");
    return { ok: false, requestId, code: "notFound" };
  }

  const assembly = screenshotAssemblies.get(requestId);
  if (!assembly) return { ok: false, requestId, code: "notFound" };
  if (assembly.token !== input.token || assembly.sessionId !== sessionId) {
    screenshotAssemblies.delete(requestId);
    screenshotLog(assembly.sessionId, requestId, assembly.receivedBytes, "sessionMismatch");
    screenshotLog(sessionId, requestId, 0, "sessionMismatch");
    return { ok: false, requestId, code: "sessionMismatch" };
  }

  if (type === "screenshotChunk") {
    const index = Number(message.index);
    if (!Number.isSafeInteger(index) || index !== assembly.nextIndex || index < 0 || index >= assembly.chunkCount) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, assembly.receivedBytes, "outOfOrder");
      return { ok: false, requestId, code: "outOfOrder" };
    }
    const data = String(message.data ?? "");
    if (data.length === 0 || data.length > localHostScreenshotLimits.maxChunkPayloadBytes) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, assembly.receivedBytes, "invalidLength");
      return { ok: false, requestId, code: "invalidLength" };
    }
    const bytes = decodeBase64Strict(data);
    const expectedLength = index === assembly.chunkCount - 1 ? assembly.totalBytes - (assembly.chunkCount - 1) * localHostScreenshotLimits.chunkBytes : localHostScreenshotLimits.chunkBytes;
    if (!bytes || bytes.length !== expectedLength || assembly.receivedBytes + bytes.length > assembly.totalBytes) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, assembly.receivedBytes, "invalidLength");
      return { ok: false, requestId, code: "invalidLength" };
    }
    assembly.chunks.set(index, bytes);
    assembly.receivedBytes += bytes.length;
    assembly.nextIndex += 1;
    screenshotLog(sessionId, requestId, bytes.length, "chunk");
    return { ok: false, requestId, code: "notFound" };
  }

  if (type === "screenshotEnd") {
    if (message.totalBytes !== assembly.totalBytes || Number(message.chunkCount) !== assembly.chunkCount || !isHexSha256(message.sha256) || String(message.sha256).toLowerCase() !== assembly.sha256) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, assembly.receivedBytes, "hashMismatch");
      return { ok: false, requestId, code: "hashMismatch" };
    }
    if (assembly.nextIndex !== assembly.chunkCount || assembly.chunks.size !== assembly.chunkCount || assembly.receivedBytes !== assembly.totalBytes) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, assembly.receivedBytes, "missing");
      return { ok: false, requestId, code: "missingChunks" };
    }
    const image = new Uint8Array(assembly.totalBytes);
    let offset = 0;
    for (let index = 0; index < assembly.chunkCount; index += 1) {
      const chunk = assembly.chunks.get(index);
      if (!chunk) {
        screenshotAssemblies.delete(requestId);
        screenshotLog(sessionId, requestId, assembly.receivedBytes, "missing");
        return { ok: false, requestId, code: "missingChunks" };
      }
      image.set(chunk, offset);
      offset += chunk.length;
    }
    const hash = createHash("sha256").update(image).digest("hex");
    if (hash !== assembly.sha256) {
      screenshotAssemblies.delete(requestId);
      screenshotLog(sessionId, requestId, assembly.receivedBytes, "hashMismatch");
      return { ok: false, requestId, code: "hashMismatch" };
    }
    const result = { ok: true as const, requestId, sessionId, bytes: assembly.totalBytes, image, sha256: hash, mimeType: assembly.mimeType };
    screenshotAssemblies.delete(requestId);
    completedScreenshots.set(requestId, { image, mimeType: assembly.mimeType, sha256: hash, bytes: assembly.totalBytes });
    if (completedScreenshots.size > 32) completedScreenshots.delete(completedScreenshots.keys().next().value!);
    screenshotLog(sessionId, requestId, assembly.totalBytes, "completed");
    return result;
  }

  screenshotAssemblies.delete(requestId);
  screenshotLog(sessionId, requestId, assembly.receivedBytes, "rejected");
  return { ok: false, requestId, code: "badFrame" };
}

/** 记录分片校验失败，等最终 result 到达时把回执改成失败，避免只凭扩展自报成功返回图像。 */
export function recordLocalHostScreenshotFailure(requestId: string, code: string) {
  if (!requestId) return;
  failedScreenshots.set(requestId, code);
  if (failedScreenshots.size > 32) failedScreenshots.delete(failedScreenshots.keys().next().value!);
}

/**
 * 把扩展最终 result 与已重组的分片合并：只有分片完整重组成功且最终回执为成功时才附带图像；
 * 任一环节失败都清掉成片，回执改为失败码，不向调用方返回 0 字节以外的内容。
 */
export function attachLocalHostScreenshotResult(message: Record<string, unknown>): Record<string, unknown> {
  const requestId = typeof message.requestId === "string" ? message.requestId : "";
  if (!requestId) return message;
  const failure = failedScreenshots.get(requestId);
  const completed = completedScreenshots.get(requestId);
  if (!failure && !completed) return message;
  failedScreenshots.delete(requestId);
  completedScreenshots.delete(requestId);
  if (failure) return { ...message, ok: false, code: failure };
  if (message.ok !== true || !completed) return message;
  const inner = message.result && typeof message.result === "object" ? message.result as Record<string, unknown> : {};
  const screenshot = inner.screenshot && typeof inner.screenshot === "object" ? inner.screenshot as Record<string, unknown> : {};
  return {
    ...message,
    result: {
      ...inner,
      screenshot: { ...screenshot, granted: true, bytes: completed.bytes, mimeType: completed.mimeType, sha256: completed.sha256 },
      image: Buffer.from(completed.image).toString("base64"),
      mimeType: completed.mimeType,
      bytes: completed.bytes,
      sha256: completed.sha256,
    },
  };
}

export type LocalHostEvent = { type: "state" } | { type: "disconnected"; token: string };

function notify(event: LocalHostEvent) {
  for (const listener of listeners) {
    try { listener(event); } catch { /* 订阅者已失效时忽略。 */ }
  }
}

function clearBindingTimer(token: string) {
  const timer = bindingTimers.get(token);
  if (timer) clearTimeout(timer);
  bindingTimers.delete(token);
}

function scheduleBindingExpiry(token: string, expiresAt: number) {
  clearBindingTimer(token);
  const delay = Math.max(0, expiresAt - Date.now());
  const timer = setTimeout(() => { expireLocalHostBindings(Date.now()); }, Math.min(delay + 5, 2_147_483_647));
  timer.unref?.();
  bindingTimers.set(token, timer);
}

/**
 * 到期租约立即撤权：移除绑定、清空该令牌的授权/票据/分片、断开在途连接并通知订阅者。
 * ACT: 到期与主动释放走同一清理路径，不保留可被旧连接继续使用的租约。
 */
export function expireLocalHostBindings(now = Date.now()) {
  const expired: LocalHostBinding[] = [];
  for (const binding of bindings.values()) if (binding.expiresAt <= now) expired.push(binding);
  for (const binding of expired) {
    bindings.delete(binding.token);
    clearBindingTimer(binding.token);
    clearScreenshotToken(binding.token);
    clearGrantsForToken(binding.token);
    disconnectLocalHostTransport(binding.token);
    expiredBindings += 1;
    notify({ type: "disconnected", token: binding.token });
  }
  return expired.length;
}

export function localHostExpiredBindings() {
  return expiredBindings;
}

/**
 * 登记/重绑标签租约：同一扩展同一标签的新绑定使旧令牌立即失效，并保证代次单调递增；
 * 导航/重新点击扩展后的旧连接不能继续用旧令牌选择或派发。
 */
export function recordLocalHostBinding(binding: LocalHostBindingInput): LocalHostBinding {
  const now = Date.now();
  const key = `${binding.extensionId}\u0000${binding.tabId}`;
  const highest = generationHighWater.get(key) ?? 0;
  const generation = binding.generation > highest ? binding.generation : highest + 1;
  generationHighWater.set(key, generation);
  const expiresAt = typeof binding.expiresAt === "number" ? binding.expiresAt : now + localHostLeaseTtlMs;
  const stored: LocalHostBinding = { ...binding, generation, expiresAt };
  const sameTab = [...bindings.values()].filter(item => item.extensionId === binding.extensionId && item.tabId === binding.tabId);
  for (const item of sameTab) {
    bindings.delete(item.token);
    clearBindingTimer(item.token);
    clearScreenshotToken(item.token);
    clearGrantsForToken(item.token);
    disconnectLocalHostTransport(item.token);
  }
  clearBindingTimer(binding.token);
  clearGrantsForToken(binding.token);
  clearScreenshotToken(binding.token);
  bindings.set(binding.token, stored);
  scheduleBindingExpiry(binding.token, expiresAt);
  notify({ type: "state" });
  return { ...stored };
}

export function releaseLocalHostBinding(token: string) {
  const removed = bindings.delete(token);
  clearBindingTimer(token);
  clearScreenshotToken(token);
  clearGrantsForToken(token);
  if (removed) notify({ type: "disconnected", token });
  return removed;
}

export function listLocalHostBindings(extensionId?: string): LocalHostBinding[] {
  expireLocalHostBindings(Date.now());
  const all = [...bindings.values()];
  return extensionId ? all.filter(binding => binding.extensionId === extensionId) : all;
}

export function getLocalHostBinding(extensionId?: string): LocalHostBinding | undefined {
  return listLocalHostBindings(extensionId)[0];
}

export function clearLocalHostBindings() {
  for (const token of [...bindingTimers.keys()]) clearBindingTimer(token);
  bindings.clear();
  generationHighWater.clear();
  clearLocalHostGrants();
  clearLocalHostScreenshotState();
  notify({ type: "state" });
}

/** 宿主签发一次性动作授权：绑定到具体令牌、动作、ref 与投影，过期或消费后即失效。 */
export function issueLocalHostActAuthorization(input: { token: string; action: string; ref?: string; projectionId?: string; expiresAt?: number }): LocalHostActGrant | undefined {
  expireLocalHostBindings(Date.now());
  if (!bindings.has(input.token)) return undefined;
  const grant: LocalHostActGrant = {
    authorizationId: `act-auth-${crypto.randomUUID()}`,
    singleUse: true,
    expiresAt: input.expiresAt ?? Date.now() + localHostGrantTtlMs,
    token: input.token,
    action: input.action,
    ...(input.ref !== undefined ? { ref: input.ref } : {}),
    ...(input.projectionId !== undefined ? { projectionId: input.projectionId } : {}),
  };
  actAuthorizations.set(grant.authorizationId, grant);
  if (actAuthorizations.size > 256) actAuthorizations.delete(actAuthorizations.keys().next().value!);
  return { ...grant };
}

/** 消费一次性动作授权：编号、令牌、动作、ref、投影任一不符或已过期都拒绝。 */
export function redeemLocalHostActAuthorization(input: {
  token: string;
  authorizationId: string;
  action?: string;
  ref?: string;
  projectionId?: string;
  now?: number;
}): { ok: true } | { ok: false; code: "authorizationInvalid" | "authorizationUsed" | "authorizationExpired" | "authorizationMismatch" | "unauthorized" } {
  const now = input.now ?? Date.now();
  expireLocalHostBindings(now);
  const binding = bindings.get(input.token);
  if (!binding) return { ok: false, code: "unauthorized" };
  if (usedActAuthorizations.has(input.authorizationId)) return { ok: false, code: "authorizationUsed" };
  const grant = actAuthorizations.get(input.authorizationId);
  if (!grant) return { ok: false, code: "authorizationInvalid" };
  if (grant.token !== input.token) return { ok: false, code: "authorizationInvalid" };
  // ACT: 无论成功与否都消费该编号；单次授权不能用于第二次尝试。
  actAuthorizations.delete(input.authorizationId);
  markUsed(usedActAuthorizations, input.authorizationId);
  if (grant.expiresAt <= now) return { ok: false, code: "authorizationExpired" };
  if (input.action !== undefined && grant.action !== input.action) return { ok: false, code: "authorizationMismatch" };
  if (grant.ref !== undefined && grant.ref !== input.ref) return { ok: false, code: "authorizationMismatch" };
  if (grant.projectionId !== undefined && grant.projectionId !== input.projectionId) return { ok: false, code: "authorizationMismatch" };
  return { ok: true };
}

/** 宿主签发一次性截图票据：与请求号绑定，只能兑换一次。 */
export function issueLocalHostScreenshotTicket(input: { token: string; requestId: string; expiresAt?: number }): LocalHostScreenshotTicket | undefined {
  expireLocalHostBindings(Date.now());
  if (!bindings.has(input.token)) return undefined;
  const ticket: LocalHostScreenshotTicket = {
    ticketId: `shot-ticket-${crypto.randomUUID()}`,
    singleUse: true,
    expiresAt: input.expiresAt ?? Date.now() + localHostGrantTtlMs,
    token: input.token,
    requestId: input.requestId,
  };
  screenshotTickets.set(ticket.ticketId, ticket);
  if (screenshotTickets.size > 256) screenshotTickets.delete(screenshotTickets.keys().next().value!);
  return { ...ticket };
}

export function redeemLocalHostScreenshotTicket(input: { token: string; ticketId: string; requestId: string; now?: number }): { ok: true } | { ok: false; code: "authorizationInvalid" | "authorizationUsed" | "authorizationExpired" | "authorizationMismatch" | "unauthorized" } {
  const now = input.now ?? Date.now();
  expireLocalHostBindings(now);
  const binding = bindings.get(input.token);
  if (!binding) return { ok: false, code: "unauthorized" };
  if (usedScreenshotTickets.has(input.ticketId)) return { ok: false, code: "authorizationUsed" };
  const ticket = screenshotTickets.get(input.ticketId);
  if (!ticket) return { ok: false, code: "authorizationInvalid" };
  if (ticket.token !== input.token) return { ok: false, code: "authorizationInvalid" };
  screenshotTickets.delete(input.ticketId);
  markUsed(usedScreenshotTickets, input.ticketId);
  if (ticket.expiresAt <= now) return { ok: false, code: "authorizationExpired" };
  if (ticket.requestId !== input.requestId) return { ok: false, code: "authorizationMismatch" };
  return { ok: true };
}

/** 已授权会话是否存在；给了扩展 ID 时还要求来源一致。 */
export function hasAuthorizedLocalHostSession(extensionId?: string) {
  return listLocalHostBindings(extensionId).length > 0;
}

export function subscribeLocalHost(listener: (event: LocalHostEvent) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 原生宿主事件：bind/release 直接登记/撤销本机授权会话。 */
export function nativeHostBridge(extensionId: string) {
  return {
    onBind(binding: { token: string; requestId: string; tabId: number; origin: string; documentId: string; generation: number; workspace?: string; session?: string }) {
      recordLocalHostBinding({
        extensionId,
        token: binding.token,
        requestId: binding.requestId,
        tabId: String(binding.tabId),
        origin: binding.origin,
        documentId: binding.documentId,
        generation: binding.generation,
        boundAt: Date.now(),
        ...(binding.workspace ? { workspace: binding.workspace } : {}),
        ...(binding.session ? { session: binding.session } : {}),
      });
    },
    onRelease(binding: { token: string }) {
      releaseLocalHostBinding(binding.token);
    },
    onAction() {
      // ACT: 宿主只转交已登记的 bind/release；真实标签动作通道未接通时不伪造成功。
      return { ok: false, detail: "真实标签动作通道尚未接入" };
    },
  };
}

/** 按工作区、会话、扩展、用户指定标签、文档和代次选择已绑定标签；多个匹配要求本人重选，不默认取第一项。 */
export type LocalHostSelectionQuery = {
  workspace?: string;
  session?: string;
  extensionId?: string;
  tabId?: string;
  documentId?: string;
  generation?: number;
};

export type LocalHostSelection =
  | { ok: true; binding: LocalHostBinding }
  | { ok: false; reason: "notFound" | "selectionRequired"; candidates: LocalHostBinding[] };

export function selectLocalHostBinding(query: LocalHostSelectionQuery): LocalHostSelection {
  expireLocalHostBindings(Date.now());
  const candidates = [...bindings.values()].filter(binding => {
    if (query.workspace !== undefined && binding.workspace !== query.workspace) return false;
    if (query.session !== undefined && binding.session !== query.session) return false;
    if (query.extensionId !== undefined && binding.extensionId !== query.extensionId) return false;
    if (query.tabId !== undefined && binding.tabId !== query.tabId) return false;
    if (query.documentId !== undefined && binding.documentId !== query.documentId) return false;
    if (query.generation !== undefined && binding.generation !== query.generation) return false;
    return true;
  }).map(binding => ({ ...binding }));
  if (!candidates.length) return { ok: false, reason: "notFound", candidates: [] };
  if (candidates.length > 1) return { ok: false, reason: "selectionRequired", candidates };
  return { ok: true, binding: candidates[0]! };
}

export type LocalNativeCommand = {
  requestId: string;
  action: string;
  payload?: unknown;
  /** 写动作在超时后不得重试；仅用于审计与回执语义。 */
  write: boolean;
  /** 以下绑定身份随命令一起发给扩展，扩展据此核对当前 grant，不信任调用者另传。 */
  token: string;
  tabId: string;
  origin: string;
  documentId: string;
  generation: number;
  expiresAt: number;
  projectionId?: string;
  authorization?: { authorizationId: string; singleUse: true; expiresAt: number };
  ticket?: { ticketId: string; singleUse: true; expiresAt: number };
};

export type LocalNativeActAuthorizationInput = { authorizationId: string; singleUse: true; expiresAt: number };
export type LocalNativeScreenshotTicketInput = { ticketId: string; singleUse: true; expiresAt: number };

export type LocalNativeTransport = {
  send(command: LocalNativeCommand): boolean;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: () => void): () => void;
};

export type LocalNativeDispatchOutcome =
  | { ok: true; requestId: string; result: unknown; submitted: true }
  | { ok: false; requestId: string; code: "disconnected" | "outcomeUnknown" | "aborted" | "rejected"; submitted: boolean };

export const localNativeDispatchDiagnostics = { sent: 0, settled: 0, ignoredResults: 0 };

type TransportRecord = { transport: LocalNativeTransport; connected: boolean; dispose(): void };
const transports = new Map<string, TransportRecord>();
type PendingRecord = {
  requestId: string;
  token: string;
  settled: boolean;
  promise: Promise<LocalNativeDispatchOutcome>;
  settle(outcome: LocalNativeDispatchOutcome): void;
  onSettled?: (outcome: LocalNativeDispatchOutcome) => void;
};
const pendingDispatches = new Map<string, PendingRecord>();

/** 绑定一个已认证本机连接到授权会话；同一 token 重绑时旧连接先清理。 */
export function registerLocalHostTransport(token: string, transport: LocalNativeTransport) {
  transports.get(token)?.dispose();
  const record: TransportRecord = { transport, connected: true, dispose: () => {} };
  const offMessage = transport.onMessage(message => {
    if (!message || typeof message !== "object") return;
    const payload = message as { type?: unknown; requestId?: unknown; ok?: unknown; result?: unknown; code?: unknown };
    if (payload.type !== "result" || typeof payload.requestId !== "string") return;
    const pending = pendingDispatches.get(payload.requestId);
    if (!pending || pending.token !== token || pending.settled) {
      localNativeDispatchDiagnostics.ignoredResults += 1;
      return;
    }
    if (payload.ok === true) pending.settle({ ok: true, requestId: pending.requestId, result: payload.result, submitted: true });
    else pending.settle({ ok: false, requestId: pending.requestId, code: "rejected", submitted: true });
  });
  const offClose = transport.onClose(() => {
    if (!record.connected) return;
    record.connected = false;
    for (const pending of [...pendingDispatches.values()]) {
      if (pending.token !== token) continue;
      // ACT: 连接断开时仍未收到回执的已发请求按结果未知结算，写请求不自动重试。
      pending.settle({ ok: false, requestId: pending.requestId, code: "outcomeUnknown", submitted: true });
    }
  });
  record.dispose = () => {
    offMessage();
    offClose();
    record.connected = false;
    if (transports.get(token) === record) transports.delete(token);
  };
  transports.set(token, record);
  return record.dispose;
}

export function disconnectLocalHostTransport(token: string) {
  const record = transports.get(token);
  if (!record) return false;
  record.connected = false;
  for (const pending of [...pendingDispatches.values()]) {
    if (pending.token !== token) continue;
    pending.settle({ ok: false, requestId: pending.requestId, code: "outcomeUnknown", submitted: true });
  }
  record.dispose();
  return true;
}

/**
 * 把获准动作发给对应已认证连接：按 requestId 合并单次请求/响应，重复或迟到回执不改变终态；
 * 5 秒无回执按结果未知返回，写请求只提交一次、绝不重试；断线后不再发包。
 */
export function dispatchLocalHostAction(input: {
  token: string;
  action: string;
  payload?: unknown;
  write?: boolean;
  requestId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onSettled?: (outcome: LocalNativeDispatchOutcome) => void;
  projectionId?: string;
  authorization?: LocalNativeActAuthorizationInput;
  ticket?: LocalNativeScreenshotTicketInput;
}): Promise<LocalNativeDispatchOutcome> {
  const requestId = input.requestId ?? `native-cmd-${crypto.randomUUID()}`;
  expireLocalHostBindings(Date.now());
  const binding = bindings.get(input.token);
  if (!binding || binding.expiresAt <= Date.now()) {
    localNativeDispatchDiagnostics.settled += 1;
    input.onSettled?.({ ok: false, requestId, code: "disconnected", submitted: false });
    return Promise.resolve({ ok: false, requestId, code: "disconnected", submitted: false });
  }
  const existing = pendingDispatches.get(requestId);
  if (existing && !existing.settled) return existing.promise;
  const finish = (outcome: LocalNativeDispatchOutcome) => {
    if (record.settled) return;
    record.settled = true;
    pendingDispatches.delete(requestId);
    if (timer) clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
    localNativeDispatchDiagnostics.settled += 1;
    input.onSettled?.(outcome);
    resolve(outcome);
  };
  let resolve!: (outcome: LocalNativeDispatchOutcome) => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => finish({ ok: false, requestId, code: "aborted", submitted: true });
  const record: PendingRecord = {
    requestId,
    token: input.token,
    settled: false,
    promise: undefined as unknown as Promise<LocalNativeDispatchOutcome>,
    settle: outcome => finish(outcome),
    onSettled: input.onSettled,
  };
  record.promise = new Promise<LocalNativeDispatchOutcome>(res => { resolve = res; });
  const connected = transports.get(input.token);
  if (input.signal?.aborted) {
    record.settled = true;
    localNativeDispatchDiagnostics.settled += 1;
    input.onSettled?.({ ok: false, requestId, code: "aborted", submitted: false });
    return Promise.resolve({ ok: false, requestId, code: "aborted", submitted: false });
  }
  if (!connected || !connected.connected) {
    record.settled = true;
    localNativeDispatchDiagnostics.settled += 1;
    input.onSettled?.({ ok: false, requestId, code: "disconnected", submitted: false });
    return Promise.resolve({ ok: false, requestId, code: "disconnected", submitted: false });
  }
  pendingDispatches.set(requestId, record);
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const command: LocalNativeCommand = {
    requestId,
    action: input.action,
    ...(input.payload !== undefined ? { payload: input.payload } : {}),
    write: input.write !== false,
    token: binding.token,
    tabId: binding.tabId,
    origin: binding.origin,
    documentId: binding.documentId,
    generation: binding.generation,
    expiresAt: binding.expiresAt,
    ...(input.projectionId !== undefined ? { projectionId: input.projectionId } : {}),
    ...(input.authorization !== undefined ? { authorization: input.authorization } : {}),
    ...(input.ticket !== undefined ? { ticket: input.ticket } : {}),
  };
  const sent = connected.transport.send(command);
  if (!sent) {
    finish({ ok: false, requestId, code: "disconnected", submitted: false });
    return record.promise;
  }
  localNativeDispatchDiagnostics.sent += 1;
  timer = setTimeout(() => finish({ ok: false, requestId, code: "outcomeUnknown", submitted: true }), input.timeoutMs ?? 5000);
  return record.promise;
}

/**
 * 给运行时的真实标签桥：只暴露本机已配对会话，未配对时不启动任何浏览器进程；动作经单次回执通道派发。
 * ACT: 每次动作由宿主签发一次性授权/票据，扩展执行前向宿主兑换；调用者自报的授权不参与放行。
 */
export function createLocalNativeTabBridge(): NativeTabBridge {
  const tabOf = (binding: LocalHostBinding): NativeTabInfo => ({
    tabId: binding.tabId,
    url: binding.origin,
    title: "真实标签",
    documentId: binding.documentId,
    authorized: true,
    generation: binding.generation,
  });
  const selectFor = (tabId: string, generation: number) => {
    // ACT: 控制代次可在接管/恢复时继续前进，但租约代次是扩展 grant 的真实代次；旧于租约代次的请求一律拒绝。
    const selection = selectLocalHostBinding({ tabId });
    if (!selection.ok) return selection;
    if (!Number.isSafeInteger(generation) || generation < selection.binding.generation) {
      return { ok: false as const, reason: "notFound" as const, candidates: [] };
    }
    return selection;
  };
  return {
    currentTab: () => {
      // ACT: 多个已绑定标签时不能默认取第一项代表用户意图；仅在唯一会话时返回当前标签。
      const all = listLocalHostBindings();
      return all.length === 1 ? tabOf(all[0]!) : undefined;
    },
    listTabs: () => listLocalHostBindings().map(tabOf),
    selectTab: (tabId: string) => {
      const selection = selectLocalHostBinding({ tabId });
      return selection.ok ? tabOf(selection.binding) : undefined;
    },
    // ACT: 原生标签首发面：只读投影、获权普通输入、滚动与展开，另有本人单次批准的截图；
    // 其余动作由 host 明确返回 manualRequired，不静默改走隔离浏览器。
    supportedActions: ["project", "fill", "scroll", "expand", "screenshot"],
    dispatch: async input => {
      const selection = selectFor(input.tabId, input.generation);
      if (!selection.ok) throw Object.assign(new Error(selection.reason === "selectionRequired" ? "存在多个匹配标签，请本人重新选择" : "目标标签未授权或已释放"), { code: selection.reason });
      const binding = selection.binding;
      const requestId = `native-cmd-${crypto.randomUUID()}`;
      const raw = input.action && typeof input.action === "object" ? input.action as Record<string, unknown> : {};
      // ACT: 截图/人工截图入口直接调用桥时没有 name 字段；按浏览器动作名映射到与宿主一致的命令名。
      const actionName = typeof raw.name === "string" && raw.name
        ? raw.name
        : raw.action === "screenshot" ? "screenshot"
        : raw.action === "type" ? "fill"
        : raw.action === "click" ? "expand"
        : raw.action === "scroll" ? "scroll"
        : raw.action === "snapshot" || raw.action === "read" ? "project"
        : "";
      let commandAction: "project" | "act" | "screenshot";
      let payload: Record<string, unknown> = {};
      let write = false;
      let projectionId: string | undefined;
      let authorization: LocalNativeActAuthorizationInput | undefined;
      let ticket: LocalNativeScreenshotTicketInput | undefined;
      if (actionName === "project") {
        commandAction = "project";
      } else if (actionName === "fill" || actionName === "expand" || actionName === "scroll") {
        if (typeof input.projectionId !== "string" || !input.projectionId) {
          throw Object.assign(new Error("动作缺少投影标识，请先读取当前页面再操作"), { code: "projectionRequired" });
        }
        const kind = actionName === "fill" ? "textField" : actionName === "expand" ? "expand" : "scroll";
        const ref = typeof raw.ref === "string" ? raw.ref : undefined;
        const issued = issueLocalHostActAuthorization({ token: binding.token, action: kind, ...(ref ? { ref } : {}), projectionId: input.projectionId });
        if (!issued) throw Object.assign(new Error("标签授权已失效，请重新配对"), { code: "pairingRequired" });
        projectionId = input.projectionId;
        authorization = { authorizationId: issued.authorizationId, singleUse: true, expiresAt: issued.expiresAt };
        payload = { kind, ...(ref ? { ref } : {}), ...(actionName === "fill" && typeof raw.text === "string" ? { value: raw.text } : {}) };
        commandAction = "act";
        write = true;
      } else if (actionName === "screenshot") {
        const issued = issueLocalHostScreenshotTicket({ token: binding.token, requestId });
        if (!issued) throw Object.assign(new Error("标签授权已失效，请重新配对"), { code: "pairingRequired" });
        ticket = { ticketId: issued.ticketId, singleUse: true, expiresAt: issued.expiresAt };
        payload = { region: typeof raw.region === "string" ? raw.region : "full" };
        commandAction = "screenshot";
        write = true;
      } else {
        throw Object.assign(new Error(`真实标签模式不支持自动执行 ${actionName || "unknown"}，请本人在原浏览器中完成`), { status: 409, code: "manualRequired" });
      }
      const outcome = await dispatchLocalHostAction({
        token: binding.token,
        action: commandAction,
        payload,
        write,
        requestId,
        signal: input.signal,
        ...(projectionId !== undefined ? { projectionId } : {}),
        ...(authorization !== undefined ? { authorization } : {}),
        ...(ticket !== undefined ? { ticket } : {}),
      });
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.code === "outcomeUnknown" ? "动作回执超时，结果未知，请核对页面后再决定是否重试" : "标签动作未执行"), { code: outcome.code });
      }
      const resultRecord = outcome.result && typeof outcome.result === "object" ? outcome.result as Record<string, unknown> : {};
      const nested = resultRecord.data && typeof resultRecord.data === "object" ? resultRecord.data as Record<string, unknown> : undefined;
      const status = typeof resultRecord.status === "number" ? resultRecord.status : typeof nested?.status === "number" ? nested.status : undefined;
      const retryAfter = typeof resultRecord.retryAfter === "string" ? resultRecord.retryAfter : typeof nested?.retryAfter === "string" ? nested.retryAfter : undefined;
      const metadata = {
        tab: tabOf(binding),
        ...(status !== undefined ? { status } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      };
      // ACT: 真实链路把 429/挑战与截图结果放在同一 result 内，这里提升为桥的顶层字段，
      // 让 host 的来源冷却、人工暂停与图像回程走与假桥完全相同的入口。
      if (commandAction === "screenshot") {
        const image = typeof resultRecord.image === "string" ? resultRecord.image : undefined;
        const shot = resultRecord.screenshot && typeof resultRecord.screenshot === "object" ? resultRecord.screenshot as Record<string, unknown> : {};
        return {
          ...metadata,
          data: { screenshot: { ...shot, granted: Boolean(image), bytes: typeof resultRecord.bytes === "number" ? resultRecord.bytes : Number(shot.bytes ?? 0), maskedRegions: Number(shot.maskedRegions ?? 0) } },
          ...(image ? { image } : {}),
        };
      }
      return { ...metadata, data: resultRecord };
    },
    async focusTab(tabId: string) {
      const selection = selectLocalHostBinding({ tabId });
      if (!selection.ok) return;
      await dispatchLocalHostAction({ token: selection.binding.token, action: "focus", write: false, timeoutMs: 2000 });
    },
    async revoke(input: { tabId: string; generation?: number; reason?: string }) {
      const selection = selectLocalHostBinding({ tabId: input.tabId });
      if (!selection.ok) return;
      const token = selection.binding.token;
      try {
        await dispatchLocalHostAction({ token, action: "release", write: false, timeoutMs: 1000 });
      } catch {
        // ACT: 撤销失败也立即回收本机租约，宁可要求重新配对也不保留可继续派发的旧授权。
      } finally {
        releaseLocalHostBinding(token);
      }
    },
    subscribe(listener: (event: NativeTabEvent) => void) {
      return subscribeLocalHost(event => {
        if (event.type === "disconnected") listener({ type: "disconnected" });
        else {
          const all = listLocalHostBindings();
          if (all.length === 1) listener({ type: "state", tab: tabOf(all[0]!) });
          else listener({ type: "state" });
        }
      });
    },
  };
}
