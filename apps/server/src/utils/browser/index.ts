import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { createBrowserRuntime } from "@easyvideogen/tool-browser/host";
import type { ToolContext } from "@easyvideogen/tools-scaffold/runtime";
import { getRuntimePlatform } from "@/lib/platform";
import { resolveBrowserAccess, resolveInstalledExtensionBinding } from "./availability";
import {
  attachLocalHostScreenshotResult,
  clearLocalHostBindings,
  createLocalNativeTabBridge,
  listLocalHostBindings,
  nativeHostBridge,
  receiveLocalHostScreenshotChunk,
  recordLocalHostBinding,
  recordLocalHostScreenshotFailure,
  redeemLocalHostActAuthorization,
  redeemLocalHostScreenshotTicket,
  registerLocalHostTransport,
  releaseLocalHostBinding,
} from "./localHost";
import { createNativeChannel, maxNativeMessageBytes, nativeChannelPlan, readNativeChannelSecret, type NativeChannel, type NativeChannelPeer } from "./nativeChannel";
import { createHostHandshakeResponse, maxControlFrameBytes, NativeHandshakeServer, verifyHandshakeProof } from "./nativeHandshake";

export { nativeHostBridge };
export const browserRuntime = createBrowserRuntime({ native: createLocalNativeTabBridge() });

/** 本机扩展已配对：环境变量只说明装过，必须读到本机宿主登记的已授权会话。 */
export function hasLocalExtensionBinding() {
  const platform = getRuntimePlatform();
  if (!platform.browserSupported) return false;
  return resolveInstalledExtensionBinding({
    installedExtensionId: process.env["EASYVIDEOGEN_EXTENSION_ID"],
    authorizedSessions: listLocalHostBindings(),
  });
}

/** 当前请求可用的浏览器接入方式：真实标签需本机已授权会话，隔离需桌面显式选择，远端拒绝。 */
export function resolveBrowserContextAccess() {
  return resolveBrowserAccess({
    platform: getRuntimePlatform(),
    installedExtensionId: process.env["EASYVIDEOGEN_EXTENSION_ID"],
    authorizedSessions: listLocalHostBindings(),
  });
}

export function createBrowserContext(cwd: string): ToolContext["browser"] {
  const access = resolveBrowserContextAccess();
  // ACT: 远端没有本机授权不提供上下文；桌面/开发即使未配对也保留入口，真实模式转人工，用户可显式选隔离。
  if (!access.ready && access.reason === "remoteServer") return;
  return { execute: (sessionId, args, config, signal, onUpdate) => browserRuntime.execute(cwd, sessionId, args, config, signal, onUpdate) };
}

export function closeBrowsers() {
  return browserRuntime.closeAll();
}

type LocalNativeHostRuntime = {
  channel: NativeChannel;
  handshake: NativeHandshakeServer;
  extensionId: string;
  sessionId: string;
  tokens: Set<string>;
  transports: Map<string, () => void>;
};
let localNativeHost: LocalNativeHostRuntime | undefined;

export type LocalNativeHostStart =
  | { started: true; reused: boolean; listeners: number; endpoint: string; extensionId: string; sessionId: string }
  | { started: false; listeners: 0; reason: "remoteServer" };

function defaultDataDirectory() {
  return process.env.EASYVIDEOGEN_DATA_DIR ?? join(process.cwd(), "data");
}

/**
 * 仅本机启动一次本机原生宿主：校验平台与私有端点后先完成握手再接收标签消息。
 * ACT: 远程服务保持无宿主；重复调用复用同一监听，不重复创建端点。
 */
export async function startLocalNativeHost(options: {
  dataDirectory?: string;
  extensionId?: string;
  sessionId?: string;
  platform?: { local: boolean };
  channel?: NativeChannel;
} = {}): Promise<LocalNativeHostStart> {
  const platform = options.platform ?? getRuntimePlatform();
  if (!platform.local) return { started: false, listeners: 0, reason: "remoteServer" };
  if (localNativeHost) {
    return {
      started: true,
      reused: true,
      listeners: localNativeHost.channel.diagnostics.listeners,
      endpoint: localNativeHost.channel.plan.endpoint,
      extensionId: localNativeHost.extensionId,
      sessionId: localNativeHost.sessionId,
    };
  }
  const extensionId = options.extensionId ?? process.env.EASYVIDEOGEN_EXTENSION_ID ?? "unpaired";
  const sessionId = options.sessionId ?? "local-session";
  const channel = options.channel ?? createNativeChannel({ dataDirectory: options.dataDirectory ?? defaultDataDirectory() });
  const tokens = new Set<string>();
  const transports = new Map<string, () => void>();
  let handshake: NativeHandshakeServer | undefined;
  const handlePeer = (peer: NativeChannelPeer) => {
    if (!handshake) { peer.close(); return; }
    let authenticated = false;
    let challenge = "";
    const peerTokens = new Set<string>();
    const openChallenge = () => {
      challenge = handshake!.openChallenge().challenge;
      peer.send({ type: "challenge", challenge });
    };
    openChallenge();
    peer.onClose(() => {
      // ACT: 连接断开即撤销该连接登记的全部租约并停止后续派发。
      for (const token of peerTokens) {
        releaseLocalHostBinding(token);
        tokens.delete(token);
        transports.get(token)?.();
        transports.delete(token);
      }
      peerTokens.clear();
    });
    peer.onMessage((raw, meta) => {
      const message = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
      const requestId = typeof message.requestId === "string" ? message.requestId : "";
      const type = typeof message.type === "string" ? message.type : "";
      if (!authenticated) {
        if (type !== "auth") {
          peer.send({ type: "result", requestId, ok: false, code: "authRequired" });
          peer.close();
          return;
        }
        // ACT: 帧上限按实际字节数校验，不采信对端在消息里自报的 frameBytes。
        const accepted = handshake!.accept({
          challenge: typeof message.challenge === "string" ? message.challenge : challenge,
          nonce: typeof message.nonce === "string" ? message.nonce : "",
          role: typeof message.role === "string" ? message.role : "",
          extensionId: typeof message.extensionId === "string" ? message.extensionId : "",
          sessionId: typeof message.sessionId === "string" ? message.sessionId : "",
          proof: typeof message.proof === "string" ? message.proof : "",
          frameBytes: meta.bytes,
        });
        if (!accepted.ok) {
          peer.send({ type: "result", requestId, ok: false, code: accepted.code });
          peer.close();
          return;
        }
        authenticated = true;
        peer.send({ type: "welcome", requestId, ok: true, generation: accepted.binding.generation, proof: accepted.welcomeProof });
        return;
      }
      // ACT: 控制帧上限 64KiB；截图数据分片受通道 128KiB 上限约束，超限直接拒绝。
      const isScreenshotFrame = type === "screenshotStart" || type === "screenshotChunk" || type === "screenshotEnd";
      if (isScreenshotFrame ? meta.bytes > maxNativeMessageBytes : meta.bytes > maxControlFrameBytes) {
        peer.send({ type: "result", requestId, ok: false, code: "frameTooLarge" });
        return;
      }
      if (isScreenshotFrame) {
        const token = typeof message.token === "string" ? message.token : "";
        if (!peerTokens.has(token)) {
          recordLocalHostScreenshotFailure(requestId, "unauthorized");
          return;
        }
        const outcome = receiveLocalHostScreenshotChunk({ token, message });
        if (!outcome.ok && outcome.code !== "notFound") recordLocalHostScreenshotFailure(requestId, outcome.code);
        return;
      }
      if (type === "result") {
        // 命令回执由该令牌登记的回执监听处理；这里不再回 unsupported。
        return;
      }
      if (type === "authorize") {
        const token = typeof message.token === "string" ? message.token : "";
        if (!peerTokens.has(token)) {
          peer.send({ type: "result", requestId, ok: false, code: "unauthorized" });
          return;
        }
        const kind = message.kind === "screenshot" ? "screenshot" : "act";
        const ticketId = typeof message.ticketId === "string" ? message.ticketId : "";
        const outcome = kind === "screenshot"
          ? redeemLocalHostScreenshotTicket({ token, ticketId, requestId: typeof message.commandRequestId === "string" ? message.commandRequestId : "" })
          : redeemLocalHostActAuthorization({
              token,
              authorizationId: ticketId,
              ...(typeof message.action === "string" ? { action: message.action } : {}),
              ...(typeof message.ref === "string" ? { ref: message.ref } : {}),
              ...(typeof message.projectionId === "string" ? { projectionId: message.projectionId } : {}),
            });
        peer.send({ type: "result", requestId, ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) });
        return;
      }
      if (type === "bind") {
        const tabId = typeof message.tabId === "number" ? String(message.tabId) : typeof message.tabId === "string" ? message.tabId : "";
        const origin = typeof message.origin === "string" ? message.origin : "";
        const documentId = typeof message.documentId === "string" ? message.documentId : "";
        if (!tabId || !origin || !documentId) {
          peer.send({ type: "result", requestId, ok: false, code: "bindInvalid" });
          return;
        }
        const token = `host-token-${crypto.randomUUID()}`;
        const generation = typeof message.generation === "number" && Number.isSafeInteger(message.generation) ? message.generation : 1;
        const binding = recordLocalHostBinding({
          extensionId,
          token,
          requestId,
          tabId,
          origin,
          documentId,
          generation,
          boundAt: Date.now(),
          ...(typeof message.workspace === "string" ? { workspace: message.workspace } : {}),
          ...(typeof message.session === "string" ? { session: message.session } : {}),
        });
        peerTokens.add(token);
        tokens.add(token);
        transports.set(token, registerLocalHostTransport(token, {
          send: command => {
            if (peer.socket.destroyed) return false;
            peer.send({ type: "command", ...command });
            return true;
          },
          onMessage: listener => peer.onMessage(message => {
            if (message && typeof message === "object" && (message as { type?: unknown }).type === "result") {
              listener(attachLocalHostScreenshotResult(message as Record<string, unknown>));
            }
          }),
          onClose: listener => peer.onClose(listener),
        }));
        // ACT: 回执携带服务端生效后的真实绑定代次与租约到期时间，扩展与宿主都以它为准。
        peer.send({ type: "result", requestId, ok: true, token, tabId, origin, documentId, generation: binding.generation, expiresAt: binding.expiresAt });
        return;
      }
      if (type === "release") {
        const token = typeof message.token === "string" ? message.token : "";
        const released = peerTokens.has(token) && releaseLocalHostBinding(token);
        if (released) {
          peerTokens.delete(token);
          tokens.delete(token);
          transports.get(token)?.();
          transports.delete(token);
        }
        peer.send({ type: "result", requestId, ok: released });
        return;
      }
      if (type === "list") {
        peer.send({ type: "result", requestId, ok: true, bindings: listLocalHostBindings(extensionId) });
        return;
      }
      peer.send({ type: "result", requestId, ok: false, code: "unsupported" });
    });
  };
  channel.onConnection(handlePeer);
  await channel.listen();
  const secret = await readNativeChannelSecret(channel.plan);
  handshake = new NativeHandshakeServer({ secret, extensionId, sessionId });
  localNativeHost = { channel, handshake, extensionId, sessionId, tokens, transports };
  return { started: true, reused: false, listeners: channel.diagnostics.listeners, endpoint: channel.plan.endpoint, extensionId, sessionId };
}

/** 关闭本机宿主：停监听、销毁连接、撤销本进程登记的全部租约。 */
export async function closeLocalNativeHost(): Promise<{ closed: boolean; listeners: number; bindings: number }> {
  const runtime = localNativeHost;
  if (!runtime) return { closed: false, listeners: 0, bindings: listLocalHostBindings().length };
  localNativeHost = undefined;
  for (const dispose of runtime.transports.values()) dispose();
  runtime.transports.clear();
  runtime.tokens.clear();
  await runtime.channel.close();
  clearLocalHostBindings();
  return { closed: true, listeners: 0, bindings: listLocalHostBindings().length };
}

export function localNativeHostStatus() {
  return {
    running: localNativeHost !== undefined,
    listeners: localNativeHost?.channel.diagnostics.listeners ?? 0,
    bindings: listLocalHostBindings().length,
    endpoint: localNativeHost?.channel.plan.endpoint,
  };
}

export type LocalNativeHostClient = {
  endpoint: string;
  extensionId: string;
  bind(input: { tabId: number; origin: string; documentId: string; generation?: number; workspace?: string; session?: string }): Promise<{ ok: true; token: string; generation: number; expiresAt: number }>;
  release(token: string): Promise<{ ok: boolean }>;
  list(): Promise<unknown[]>;
  /** 向服务端兑换宿主签发的一次性动作授权/截图票据。 */
  verifyGrant(input: {
    token: string;
    kind: "act" | "screenshot";
    ticketId: string;
    commandRequestId?: string;
    action?: string;
    ref?: string;
    projectionId?: string;
  }): Promise<{ ok: boolean; code?: string }>;
  onCommand(listener: (command: unknown) => void): () => void;
  sendResult(result: { requestId: string; ok: boolean; result?: unknown; code?: string }): void;
  /** 转发扩展的截图分片等事件消息；只写回本连接。 */
  sendExtensionMessage(message: Record<string, unknown>): boolean;
  close(): Promise<void>;
};

/**
 * 本机客户端（供独立原生宿主进程使用）：读取私有通道端点与密钥，完成双向握手后收发绑定/命令。
 * ACT: 握手失败只返回脱敏原因码，不把目标路径、密钥或底层异常文本带给调用方；
 * 帧缓冲按实际字节设上限，不依赖对端自报长度。
 */
export async function connectLocalNativeHost(input: {
  dataDirectory?: string;
  extensionId: string;
  sessionId?: string;
  timeoutMs?: number;
}): Promise<LocalNativeHostClient> {
  const plan = nativeChannelPlan({ dataDirectory: input.dataDirectory ?? defaultDataDirectory() });
  let secret: string;
  try {
    secret = await readNativeChannelSecret(plan);
  } catch {
    throw Object.assign(new Error("本机通道不可用，请确认本机宿主已启动"), { code: "channelUnavailable" });
  }
  const sessionId = input.sessionId ?? "local-session";
  const timeoutMs = input.timeoutMs ?? 5000;
  const socket = createConnection(plan.endpoint);
  socket.setEncoding("utf8");
  let buffer = "";
  const pending = new Map<string, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const commandListeners = new Set<(command: unknown) => void>();
  let closed = false;
  let authenticated = false;
  let authResolve: (() => void) | undefined;
  let authReject: ((error: Error) => void) | undefined;
  let serverNonce = "";
  let hostNonce = "";

  const failAll = (error: Error) => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
    authReject?.(error);
  };

  const consumeLine = (line: string) => {
    let message: Record<string, unknown>;
    try { message = JSON.parse(line) as Record<string, unknown>; }
    catch { return; }
    if (message.type === "challenge") {
      serverNonce = String(message.challenge ?? "");
      const response = createHostHandshakeResponse({ secret, challenge: serverNonce, extensionId: input.extensionId, sessionId });
      hostNonce = response.nonce;
      write({ type: "auth", requestId: "auth", ...response });
      return;
    }
    if (message.type === "welcome") {
      // ACT: 宿主必须验证服务端证明，单向挑战不构成双向认证。
      const proof = typeof message.proof === "string" ? message.proof : "";
      const verified = message.ok === true && hostNonce !== "" && verifyHandshakeProof({ secret, serverNonce, hostNonce, role: "server", extensionId: input.extensionId, sessionId }, proof);
      if (!verified) {
        authReject?.(Object.assign(new Error("本机握手失败"), { code: "handshakeFailed", reason: "proofMismatch" }));
        socket.destroy();
        return;
      }
      authenticated = true;
      authResolve?.();
      return;
    }
    if (!authenticated && message.type === "result" && String(message.requestId ?? "") === "auth") {
      authReject?.(Object.assign(new Error("本机握手失败"), { code: "handshakeFailed", reason: String(message.code ?? "rejected") }));
      return;
    }
    if (message.type === "command") {
      for (const listener of commandListeners) listener(message);
      return;
    }
    if (message.type === "result" && typeof message.requestId === "string") {
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      clearTimeout(entry.timer);
      entry.resolve(message);
    }
  };
  socket.on("data", chunk => {
    buffer += String(chunk);
    if (Buffer.byteLength(buffer, "utf8") > maxNativeMessageBytes) {
      buffer = "";
      failAll(Object.assign(new Error("本机消息超过上限"), { code: "frameTooLarge" }));
      socket.destroy();
      return;
    }
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index < 0) break;
      const rawLine = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (Buffer.byteLength(rawLine, "utf8") > maxNativeMessageBytes) continue;
      const line = rawLine.trim();
      if (line) consumeLine(line);
    }
  });
  function write(message: unknown) {
    if (closed || socket.destroyed) return false;
    socket.write(`${JSON.stringify(message)}\n`);
    return true;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      authResolve = resolve;
      authReject = reject;
      const timer = setTimeout(() => reject(Object.assign(new Error("本机握手超时"), { code: "handshakeFailed", reason: "timeout" })), timeoutMs);
      authResolve = () => { clearTimeout(timer); resolve(); };
      socket.once("error", () => { clearTimeout(timer); reject(Object.assign(new Error("本机通道不可用"), { code: "channelUnavailable" })); });
      socket.once("close", () => {
        if (!authenticated) { clearTimeout(timer); reject(Object.assign(new Error("本机握手失败"), { code: "handshakeFailed", reason: "closed" })); }
      });
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
  socket.on("close", () => {
    failAll(Object.assign(new Error("本机通道已关闭"), { code: "disconnected" }));
  });
  socket.on("error", () => {
    failAll(Object.assign(new Error("本机通道不可用"), { code: "channelUnavailable" }));
  });
  const request = (message: Record<string, unknown>, timeout = timeoutMs) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const requestId = `client-${crypto.randomUUID()}`;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(Object.assign(new Error("本机宿主未在期限内回执"), { code: "outcomeUnknown" }));
    }, timeout);
    pending.set(requestId, { resolve, reject, timer });
    if (!write({ ...message, requestId })) {
      pending.delete(requestId);
      clearTimeout(timer);
      reject(Object.assign(new Error("本机通道已关闭"), { code: "disconnected" }));
    }
  });
  return {
    endpoint: plan.endpoint,
    extensionId: input.extensionId,
    async bind(binding) {
      const result = await request({
        type: "bind",
        tabId: binding.tabId,
        origin: binding.origin,
        documentId: binding.documentId,
        generation: binding.generation ?? 1,
        ...(binding.workspace ? { workspace: binding.workspace } : {}),
        ...(binding.session ? { session: binding.session } : {}),
      });
      if (result.ok !== true || typeof result.token !== "string") throw Object.assign(new Error("标签绑定被拒绝"), { code: String(result.code ?? "bindRejected") });
      return {
        ok: true as const,
        token: result.token,
        generation: typeof result.generation === "number" && Number.isSafeInteger(result.generation) ? result.generation : binding.generation ?? 1,
        expiresAt: typeof result.expiresAt === "number" ? result.expiresAt : Date.now() + 10 * 60 * 1000,
      };
    },
    async release(token: string) {
      const result = await request({ type: "release", token });
      return { ok: result.ok === true };
    },
    async list() {
      const result = await request({ type: "list" });
      return Array.isArray(result.bindings) ? result.bindings : [];
    },
    async verifyGrant(grant) {
      const result = await request({ type: "authorize", ...grant });
      return { ok: result.ok === true, ...(typeof result.code === "string" ? { code: result.code } : {}) };
    },
    onCommand(listener) {
      commandListeners.add(listener);
      return () => { commandListeners.delete(listener); };
    },
    sendResult(result) {
      write({ type: "result", ...result });
    },
    sendExtensionMessage(message) {
      return write(message);
    },
    async close() {
      if (closed) return;
      closed = true;
      failAll(Object.assign(new Error("本机通道已关闭"), { code: "disconnected" }));
      await new Promise<void>(resolve => {
        socket.once("close", () => resolve());
        socket.end();
        setTimeout(() => { socket.destroy(); resolve(); }, 50);
      });
    },
  };
}
