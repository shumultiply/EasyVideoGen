/**
 * 本机原生消息宿主：只服务桌面端启动的浏览器扩展，来源必须是安装记录里的唯一扩展 ID。
 * ACT: 宿主清单的 allowed_origins 只写精确扩展源，不写通配；未知来源与空 ID 一律拒绝。
 */
import { mkdir, readFile, unlink, writeAtomic } from "@easyvideogen/file";
import { dirname, join } from "node:path";

export const nativeHostName = "com.easyvideogen.browser";

export type NativeHostManifest = {
  name: string;
  description: string;
  path: string;
  type: "stdio";
  allowed_origins: string[];
};

export type HostInstallRecord = {
  hostName: string;
  manifestPath: string;
  /** 安装时核准的扩展 ID（不是宿主路径），只能有一个。 */
  extensionId: string;
  installPath: string;
};

export type BrowserHostResultMessage = { type: "result"; requestId: string; ok: boolean; result?: unknown; code?: string; detail?: string };
export type BrowserHostVerifyMessage = {
  type: "verifyAuthorization";
  requestId: string;
  kind: "act" | "screenshot";
  ticketId: string;
  token: string;
  tabId?: number;
  origin?: string;
  documentId?: string;
  generation?: number;
  commandRequestId?: string;
  action?: string;
  ref?: string;
  projectionId?: string;
};
export type BrowserHostScreenshotMessage =
  | { type: "screenshotStart"; requestId: string; token: string; ticketId?: string; mimeType?: string; totalBytes?: number; chunkCount?: number; sha256?: string }
  | { type: "screenshotChunk"; requestId: string; token: string; ticketId?: string; index?: number; total?: number; data?: string }
  | { type: "screenshotEnd"; requestId: string; token: string; ticketId?: string; totalBytes?: number; chunkCount?: number; sha256?: string };
export type BrowserHostMessage =
  | { type: "bind"; requestId: string; tabId: number; origin: string; documentId: string }
  | { type: "action"; requestId: string; token: string; action: string }
  | { type: "release"; requestId: string; token: string; reason?: string }
  | BrowserHostResultMessage
  | BrowserHostVerifyMessage
  | BrowserHostScreenshotMessage
  | { type: "capture"; requestId: string; tabId?: number; origin?: string; documentId?: string; url?: string; title?: string; text?: string };

const extensionIdPattern = /^[a-p]{32}$/;

export function extensionOrigin(extensionId: string) {
  if (!extensionId) throw Object.assign(new Error("扩展 ID 为空，拒绝生成宿主来源"), { code: "extensionIdRequired" });
  if (!extensionIdPattern.test(extensionId)) throw Object.assign(new Error("扩展 ID 格式无效"), { code: "extensionIdInvalid" });
  return `chrome-extension://${extensionId}/`;
}

/** 宿主清单：只含一个精确扩展源，无通配与 <all_urls>。 */
export function buildNativeHostManifest(input: { extensionId: string; hostPath: string }): NativeHostManifest {
  return {
    name: nativeHostName,
    description: "EasyVideoGen 桌面端标签采集宿主",
    path: input.hostPath,
    type: "stdio",
    allowed_origins: [extensionOrigin(input.extensionId)],
  };
}

/** 来源校验：必须与安装记录里的扩展源完全一致。 */
export function isAllowedOrigin(manifest: NativeHostManifest, origin: string | undefined) {
  if (!origin) return false;
  return manifest.allowed_origins.length === 1 && manifest.allowed_origins[0] === origin;
}

/** 标签身份里的来源是页面 origin；只接受规范化 http/https 或已登记的扩展源。 */
function isTabOrigin(value: string) {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

const allowedMessageTypes = new Set<BrowserHostMessage["type"]>([
  "bind", "action", "release", "result", "verifyAuthorization",
  "screenshotStart", "screenshotChunk", "screenshotEnd", "capture",
]);

export function parseHostMessage(raw: string): BrowserHostMessage {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("原生消息不是合法 JSON"), { code: "hostMessageInvalid" });
  }
  const message = value as { type?: unknown; requestId?: unknown };
  if (typeof message.type !== "string" || !allowedMessageTypes.has(message.type as BrowserHostMessage["type"])) {
    throw Object.assign(new Error("不支持的宿主消息类型"), { code: "hostMessageUnsupported" });
  }
  if (typeof message.requestId !== "string" || !message.requestId) {
    throw Object.assign(new Error("宿主消息缺少 requestId"), { code: "hostMessageInvalid" });
  }
  const fields = value as Record<string, unknown>;
  if (message.type === "bind") {
    if (typeof fields.tabId !== "number" || !Number.isFinite(fields.tabId) || typeof fields.origin !== "string" || !fields.origin || typeof fields.documentId !== "string" || !fields.documentId) {
      throw Object.assign(new Error("bind 消息缺少 tabId、origin 或 documentId"), { code: "hostMessageInvalid" });
    }
  }
  if (message.type === "release" || message.type === "action") {
    if (typeof fields.token !== "string" || !fields.token) throw Object.assign(new Error("消息缺少票据"), { code: "hostMessageInvalid" });
  }
  if (message.type === "action" && (typeof fields.action !== "string" || !fields.action)) throw Object.assign(new Error("action 消息缺少动作"), { code: "hostMessageInvalid" });
  if (message.type === "result" && typeof fields.ok !== "boolean") throw Object.assign(new Error("result 消息缺少 ok"), { code: "hostMessageInvalid" });
  if (message.type === "verifyAuthorization") {
    if (typeof fields.token !== "string" || !fields.token || typeof fields.ticketId !== "string" || !fields.ticketId || (fields.kind !== "act" && fields.kind !== "screenshot")) {
      throw Object.assign(new Error("验票消息缺少 token、ticketId 或 kind"), { code: "hostMessageInvalid" });
    }
  }
  if (message.type === "screenshotStart" || message.type === "screenshotChunk" || message.type === "screenshotEnd") {
    if (typeof fields.token !== "string" || !fields.token) throw Object.assign(new Error("截图消息缺少票据"), { code: "hostMessageInvalid" });
  }
  return value as BrowserHostMessage;
}

/** 握手：一次性随机挑战，来自必须匹配；旧挑战重放拒绝。 */
export class BrowserHostHandshake {
  private challenge: string | undefined;
  private session: { token: string; origin: string; generation: number } | undefined;
  private generation = 0;

  open(origin: string | undefined, manifest: NativeHostManifest) {
    if (!isAllowedOrigin(manifest, origin)) throw Object.assign(new Error("来源不是登记扩展，连接被拒绝"), { code: "originRejected" });
    // ACT: 重连即销毁上一连接的票据，旧票据不能带进新连接。
    this.session = undefined;
    this.generation += 1;
    this.challenge = crypto.randomUUID();
    return { challenge: this.challenge };
  }

  /** 扩展回填挑战：只接受当前挑战，成功后发一次性票据。 */
  accept(input: { origin: string | undefined; challenge: string | undefined }, manifest: NativeHostManifest) {
    if (!isAllowedOrigin(manifest, input.origin)) throw Object.assign(new Error("来源不是登记扩展，连接被拒绝"), { code: "originRejected" });
    if (!this.challenge || input.challenge !== this.challenge) throw Object.assign(new Error("挑战不匹配或已过期，连接被拒绝"), { code: "challengeRejected" });
    const token = `host-token-${crypto.randomUUID()}`;
    this.session = { token, origin: input.origin!, generation: this.generation };
    this.challenge = undefined;
    return { token, generation: this.session.generation };
  }

  get connected() {
    return this.session !== undefined;
  }

  /** 当前连接代次；断开或未连接时为 0。 */
  get connectionGeneration() {
    return this.session?.generation ?? 0;
  }

  disconnect() {
    this.session = undefined;
    this.challenge = undefined;
  }

  /** 只接受本连接签发的完整票据，并核对扩展来源与连接代次；断开后一律拒绝。 */
  authorizeAction(token: string, origin?: string) {
    if (!this.session) throw Object.assign(new Error("宿主连接已断开，动作未执行"), { code: "hostDisconnected" });
    if (token !== this.session.token) throw Object.assign(new Error("票据无效，动作未执行"), { code: "tokenInvalid" });
    // ACT: 扩展来源在握手时已绑定到本连接，后续动作必须仍是同一来源。
    if (origin !== undefined && origin !== this.session.origin) throw Object.assign(new Error("来源与本次连接不一致，动作未执行"), { code: "originRejected" });
    return true;
  }
}

/** 安装登记：只写本机用户范围，未知已有记录不覆盖。 */
export function upsertInstallRecord(existing: HostInstallRecord | undefined, next: { extensionId: string; hostPath: string; installPath: string; manifestPath: string }) {
  if (existing && existing.extensionId !== next.extensionId) {
    return { written: false as const, reason: "unknownInstall" as const, record: existing };
  }
  const record: HostInstallRecord = { hostName: nativeHostName, manifestPath: next.manifestPath, extensionId: next.extensionId, installPath: next.installPath };
  return { written: true as const, record, preservedOriginal: existing ? { ...existing } : undefined };
}

/** 取消连接：不写任何记录。 */
export function cancelInstall(existing: HostInstallRecord | undefined) {
  return { written: false as const, cancelled: true as const, record: existing };
}

/** 当前用户范围的 Chrome 原生消息清单路径；不写系统级或其它用户目录。 */
export function nativeHostManifestPath(input: { homeDirectory: string; platform?: NodeJS.Platform }) {
  const platform = input.platform ?? process.platform;
  if (platform === "darwin") return join(input.homeDirectory, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts", `${nativeHostName}.json`);
  if (platform === "win32") return join(input.homeDirectory, "AppData", "Local", "EasyVideoGen", "BrowserHost", `${nativeHostName}.json`);
  return join(input.homeDirectory, ".config", "google-chrome", "NativeMessagingHosts", `${nativeHostName}.json`);
}

/** 配对登记文件：只记录当前用户安装的这一份宿主与唯一扩展。 */
export function browserHostInstallRecordPath(input: { dataDirectory: string }) {
  return join(input.dataDirectory, "browserHost", "install.json");
}

export type BrowserHostInstallInput = {
  homeDirectory: string;
  dataDirectory: string;
  extensionId: string;
  hostPath: string;
  installPath: string;
  platform?: NodeJS.Platform;
};

export type BrowserHostInstallResult =
  | { written: true; manifestPath: string; recordPath: string; record: HostInstallRecord; manifest: NativeHostManifest }
  | { written: false; reason: "foreignInstall"; manifestPath: string; recordPath: string; preserved: { record?: string; manifest?: string } };

async function readTextOrUndefined(path: string) {
  try { return (await readFile(path, "utf8")) as string; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** 在桌面显式配对流程登记本机宿主与唯一许可扩展；已有异主记录逐字节保留、拒绝覆盖。 */
export async function installBrowserHost(input: BrowserHostInstallInput): Promise<BrowserHostInstallResult> {
  const manifestPath = nativeHostManifestPath(input);
  const recordPath = browserHostInstallRecordPath(input);
  const expectedOrigin = extensionOrigin(input.extensionId);
  const existingRecordText = await readTextOrUndefined(recordPath);
  const existingManifestText = await readTextOrUndefined(manifestPath);
  if (existingRecordText !== undefined) {
    let existing: HostInstallRecord | undefined;
    try { existing = JSON.parse(existingRecordText) as HostInstallRecord; } catch { existing = undefined; }
    if (!existing || existing.extensionId !== input.extensionId) {
      return { written: false, reason: "foreignInstall", manifestPath, recordPath, preserved: { record: existingRecordText, ...(existingManifestText !== undefined ? { manifest: existingManifestText } : {}) } };
    }
  }
  if (existingManifestText !== undefined) {
    let existing: NativeHostManifest | undefined;
    try { existing = JSON.parse(existingManifestText) as NativeHostManifest; } catch { existing = undefined; }
    // ACT: 只接受由本扩展独占的清单；其它应用已登记的宿主记录不覆盖。
    if (!existing || !Array.isArray(existing.allowed_origins) || existing.allowed_origins.length !== 1 || existing.allowed_origins[0] !== expectedOrigin) {
      return { written: false, reason: "foreignInstall", manifestPath, recordPath, preserved: { ...(existingRecordText !== undefined ? { record: existingRecordText } : {}), manifest: existingManifestText } };
    }
  }
  const record: HostInstallRecord = { hostName: nativeHostName, manifestPath, extensionId: input.extensionId, installPath: input.installPath };
  const manifest = buildNativeHostManifest({ extensionId: input.extensionId, hostPath: input.hostPath });
  await mkdir(dirname(manifestPath), { recursive: true });
  await mkdir(dirname(recordPath), { recursive: true });
  await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await writeAtomic(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return { written: true, manifestPath, recordPath, record, manifest };
}

/** 卸载只撤销本扩展登记的清单与记录；异主记录保持不变。 */
export async function uninstallBrowserHost(input: { homeDirectory: string; dataDirectory: string; extensionId: string; platform?: NodeJS.Platform }) {
  const manifestPath = nativeHostManifestPath(input);
  const recordPath = browserHostInstallRecordPath(input);
  const recordText = await readTextOrUndefined(recordPath);
  let record: HostInstallRecord | undefined;
  try { record = recordText === undefined ? undefined : JSON.parse(recordText) as HostInstallRecord; } catch { record = undefined; }
  if (recordText !== undefined && (!record || record.extensionId !== input.extensionId)) {
    return { removed: false as const, reason: "foreignInstall" as const, manifestPath, recordPath, preserved: recordText };
  }
  const manifestText = await readTextOrUndefined(manifestPath);
  if (manifestText !== undefined) {
    let manifest: NativeHostManifest | undefined;
    try { manifest = JSON.parse(manifestText) as NativeHostManifest; } catch { manifest = undefined; }
    if (!manifest || manifest.allowed_origins?.[0] !== extensionOrigin(input.extensionId)) {
      return { removed: false as const, reason: "foreignInstall" as const, manifestPath, recordPath, preserved: manifestText };
    }
  }
  if (manifestText !== undefined) await unlink(manifestPath);
  if (recordText !== undefined) await unlink(recordPath);
  return { removed: true as const, manifestRemoved: manifestText !== undefined, recordRemoved: recordText !== undefined, manifestPath, recordPath };
}


/** Native Messaging 帧：4 字节小端长度 + UTF-8 JSON。 */
export function encodeNativeMessage(message: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(message));
  const frame = new Uint8Array(4 + body.length);
  new DataView(frame.buffer).setUint32(0, body.length, true);
  frame.set(body, 4);
  return frame;
}

/** 逐步解析被拆包/粘包的 Native Messaging 帧，不完整的尾部留到下一块。 */
export class NativeMessageFramer {
  private buffer = new Uint8Array(0);

  feed(chunk: Uint8Array): unknown[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    const messages: unknown[] = [];
    let offset = 0;
    while (merged.length - offset >= 4) {
      const length = new DataView(merged.buffer, merged.byteOffset + offset, 4).getUint32(0, true);
      if (merged.length - offset - 4 < length) break;
      const body = merged.subarray(offset + 4, offset + 4 + length);
      offset += 4 + length;
      try { messages.push(JSON.parse(new TextDecoder().decode(body))); }
      catch { messages.push({ type: "__invalid_json__" }); }
    }
    this.buffer = merged.subarray(offset);
    return messages;
  }
}

export type NativeHostBinding = {
  token: string;
  requestId: string;
  tabId: number;
  origin: string;
  documentId: string;
  generation: number;
  expiresAt?: number;
};

export type NativeHostReply = {
  type: "result";
  requestId: string;
  ok: boolean;
  token?: string;
  generation?: number;
  expiresAt?: number;
  tabId?: number;
  origin?: string;
  documentId?: string;
  released?: boolean;
  proof?: string;
  code?: string;
  detail?: string;
};

export type NativeHostAuthorizationReply = {
  type: "authorizationResult";
  requestId: string;
  ok: boolean;
  code?: string;
};

/** 原生宿主转交 bind/release/action，并为已认证服务端命令、扩展结果与验票请求提供双向通道。 */
export type NativeHostBridge = {
  /** runNativeHost 启动收发循环后注入向扩展写帧的函数；生产桥在此注册服务端命令监听。 */
  onAttach?(send: (message: unknown) => Promise<void> | void): void | Promise<void>;
  /** 返回服务端确认后的真实令牌/代次/期限；返回空则沿用宿主本地值（仅兼容测试注入桩）。 */
  onBind?(binding: NativeHostBinding): Promise<{ token?: string; generation?: number; expiresAt?: number } | void> | { token?: string; generation?: number; expiresAt?: number } | void;
  onRelease?(binding: NativeHostBinding): void | Promise<void>;
  onAction?(binding: NativeHostBinding, action: string, requestId: string): Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string };
  /** 扩展请求兑换单次授权/截图票据时，向服务端核验并消费。 */
  onVerifyGrant?(binding: NativeHostBinding, request: { kind: "act" | "screenshot"; ticketId: string; commandRequestId?: string; action?: string; ref?: string; projectionId?: string }): Promise<{ ok: boolean; code?: string }> | { ok: boolean; code?: string };
  /** 扩展回传的命令结果或截图分片；由生产桥按原端口核对后转给服务端。 */
  onExtensionMessage?(binding: NativeHostBinding, message: Record<string, unknown>): void | Promise<void>;
};

/** 只观测是否尝试开调试端口或创建窗口；stdio 宿主不会调用它们。 */
export type NativeHostObserver = {
  onDebugPort?(port: number): void;
  onWindow?(): void;
};

/** 原生消息宿主会话：只接受本机显式配对后登记的扩展来源，保存精确票据并在重连/释放时销毁。 */
export class NativeHostSession {
  readonly diagnostics = { debugPorts: 0, windows: 0, binds: 0, releases: 0, actions: 0, invalidMessages: 0 };
  private bound: NativeHostBinding | undefined;
  private bindingCount = 0;
  private readonly manifest: NativeHostManifest;
  private readonly origin: string | undefined;
  private readonly bridge: NativeHostBridge;
  private readonly observer: NativeHostObserver | undefined;
  private generation = 0;

  constructor(input: { manifest: NativeHostManifest; origin: string | undefined; bridge?: NativeHostBridge; observer?: NativeHostObserver }) {
    this.manifest = input.manifest;
    this.origin = input.origin;
    this.bridge = input.bridge ?? {};
    this.observer = input.observer;
    if (!isAllowedOrigin(this.manifest, this.origin)) throw Object.assign(new Error("来源不是登记扩展，连接被拒绝"), { code: "originRejected" });
  }

  get connected() {
    return this.bound !== undefined;
  }

  get currentBinding() {
    return this.bound ? { ...this.bound } : undefined;
  }

  get totalBindings() {
    return this.bindingCount;
  }

  async receive(raw: unknown): Promise<NativeHostReply | NativeHostAuthorizationReply | undefined> {
    let message: BrowserHostMessage;
    try { message = parseHostMessage(typeof raw === "string" ? raw : JSON.stringify(raw)); }
    catch (error) {
      this.diagnostics.invalidMessages += 1;
      const requestId = raw && typeof raw === "object" && "requestId" in raw && typeof (raw as { requestId?: unknown }).requestId === "string" ? (raw as { requestId: string }).requestId : "";
      return { type: "result", requestId, ok: false, code: (error as { code?: string }).code ?? "hostMessageInvalid" };
    }
    const requestId = message.requestId;
    if (message.type === "bind") {
      // ACT: 扩展源由进程参数/清单校验；bind 里的 origin 是当前标签页面 origin，两者都不允许任意站点冒充。
      if (message.origin !== this.origin && !isTabOrigin(message.origin)) return { type: "result", requestId, ok: false, code: "originRejected" };
      // 新绑定原子前进代次并作废旧票；同一时刻只保留一枚精确票据。
      const candidate: NativeHostBinding = { token: `host-token-${crypto.randomUUID()}`, requestId, tabId: message.tabId, origin: message.origin, documentId: message.documentId, generation: this.generation + 1 };
      let outcome: { token?: string; generation?: number; expiresAt?: number } | void;
      try {
        outcome = await this.bridge.onBind?.({ ...candidate });
      } catch (error) {
        // ACT: 桥接/服务端不可达时不得让扩展看到绑定成功；返回失败码并保持未绑定。
        return { type: "result", requestId, ok: false, code: (error as { code?: string }).code ?? "bridgeUnavailable" };
      }
      // ACT: 服务端租约的令牌/代次/期限是唯一权威，扩展后续释放与验票都使用同一枚令牌。
      const effective: NativeHostBinding = {
        ...candidate,
        ...(outcome && typeof outcome.token === "string" && outcome.token ? { token: outcome.token } : {}),
        ...(outcome && typeof outcome.generation === "number" && Number.isSafeInteger(outcome.generation) && outcome.generation >= 1 ? { generation: outcome.generation } : {}),
        ...(outcome && typeof outcome.expiresAt === "number" ? { expiresAt: outcome.expiresAt } : {}),
      };
      this.generation = Math.max(this.generation, effective.generation);
      this.bound = effective;
      this.bindingCount += 1;
      this.diagnostics.binds += 1;
      return {
        type: "result", requestId, ok: true, token: effective.token, generation: effective.generation,
        ...(effective.expiresAt !== undefined ? { expiresAt: effective.expiresAt } : {}),
        tabId: effective.tabId, origin: effective.origin, documentId: effective.documentId,
      };
    }
    if (message.type === "release") {
      if (!this.bound || message.token !== this.bound.token) return { type: "result", requestId, ok: false, code: "tokenInvalid" };
      const binding = this.bound;
      this.bound = undefined;
      this.diagnostics.releases += 1;
      try {
        await this.bridge.onRelease?.({ ...binding });
      } catch (error) {
        return { type: "result", requestId, ok: false, code: (error as { code?: string }).code ?? "bridgeUnavailable" };
      }
      return { type: "result", requestId, ok: true, released: true };
    }
    if (message.type === "action") {
      if (!this.bound || message.token !== this.bound.token) return { type: "result", requestId, ok: false, code: "tokenInvalid" };
      this.diagnostics.actions += 1;
      const binding = this.bound;
      let outcome: { ok: boolean; detail?: string } | undefined;
      try {
        outcome = await this.bridge.onAction?.({ ...binding }, message.action, requestId);
      } catch (error) {
        return { type: "result", requestId, ok: false, code: (error as { code?: string }).code ?? "bridgeUnavailable" };
      }
      if (!outcome) return { type: "result", requestId, ok: false, code: "actionUnsupported" };
      return { type: "result", requestId, ok: outcome.ok, ...(outcome.detail ? { detail: outcome.detail } : {}) };
    }
    if (message.type === "verifyAuthorization") {
      // ACT: 扩展只能为当前绑定验票；令牌、身份或期限不符直接拒绝，不把请求转给服务端。
      const binding = this.bound;
      if (!binding) return { type: "authorizationResult", requestId, ok: false, code: "unauthorized" };
      const identityMatches = message.token === binding.token
        && (message.tabId === undefined || message.tabId === binding.tabId)
        && (message.origin === undefined || message.origin === binding.origin)
        && (message.documentId === undefined || message.documentId === binding.documentId)
        && (message.generation === undefined || message.generation === binding.generation);
      if (!identityMatches || (binding.expiresAt !== undefined && binding.expiresAt <= Date.now())) {
        return { type: "authorizationResult", requestId, ok: false, code: "unauthorized" };
      }
      let outcome: { ok: boolean; code?: string };
      try {
        outcome = await this.bridge.onVerifyGrant?.({ ...binding }, {
          kind: message.kind,
          ticketId: message.ticketId,
          ...(message.commandRequestId !== undefined ? { commandRequestId: message.commandRequestId } : {}),
          ...(message.action !== undefined ? { action: message.action } : {}),
          ...(message.ref !== undefined ? { ref: message.ref } : {}),
          ...(message.projectionId !== undefined ? { projectionId: message.projectionId } : {}),
        }) ?? { ok: false, code: "authorizationUnsupported" };
      } catch (error) {
        outcome = { ok: false, code: (error as { code?: string }).code ?? "authorizationUnverified" };
      }
      return { type: "authorizationResult", requestId, ok: outcome.ok === true, ...(outcome.ok ? {} : { code: outcome.code ?? "authorizationInvalid" }) };
    }
    if (message.type === "screenshotStart" || message.type === "screenshotChunk" || message.type === "screenshotEnd") {
      if (!this.bound || message.token !== this.bound.token) return undefined;
      try { await this.bridge.onExtensionMessage?.({ ...this.bound }, message as unknown as Record<string, unknown>); } catch { /* 扩展消息转发失败不影响后续帧。 */ }
      return undefined;
    }
    if (message.type === "result") {
      if (!this.bound) return undefined;
      try { await this.bridge.onExtensionMessage?.({ ...this.bound }, message as unknown as Record<string, unknown>); } catch { /* 回执转发失败由服务端超时结算。 */ }
      return undefined;
    }
    if (message.type === "capture") {
      // ACT: 绑定后的正文采集结果不在此通道落盘；由扩展与业务侧既有授权流程处理。
      return undefined;
    }
    return { type: "result", requestId, ok: false, code: "hostMessageUnsupported" };
  }
}

export type NativeHostRunSummary = {
  started: boolean;
  code?: string;
  replies: number;
  binds: number;
  releases: number;
  actions: number;
  debugPorts: number;
  windows: number;
};

export type NativeHostRunInput = {
  manifest: NativeHostManifest;
  origin: string | undefined;
  /** 只有本机显式配对完成后才允许启动。 */
  paired: boolean;
  input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  write: (chunk: Uint8Array) => Promise<void> | void;
  bridge?: NativeHostBridge;
  observer?: NativeHostObserver;
};

/** 运行 stdio 原生消息宿主：只按长度前缀收发，不监听网络端口、不创建窗口。 */
export async function runNativeHost(input: NativeHostRunInput): Promise<NativeHostRunSummary> {
  const summary: NativeHostRunSummary = { started: false, replies: 0, binds: 0, releases: 0, actions: 0, debugPorts: 0, windows: 0 };
  if (!input.paired) { summary.code = "pairingRequired"; return summary; }
  let session: NativeHostSession;
  try { session = new NativeHostSession({ manifest: input.manifest, origin: input.origin, bridge: input.bridge, observer: input.observer }); }
  catch (error) { summary.code = (error as { code?: string }).code ?? "originRejected"; return summary; }
  const send = async (message: unknown) => { await input.write(encodeNativeMessage(message)); };
  try {
    // ACT: 服务端命令从同一 stdout 主动下发；先挂接命令监听，再开始读取扩展输入。
    await input.bridge?.onAttach?.(send);
  } catch (error) {
    summary.code = (error as { code?: string }).code ?? "bridgeUnavailable";
    return summary;
  }
  summary.started = true;
  const framer = new NativeMessageFramer();
  for await (const chunk of input.input) {
    for (const message of framer.feed(chunk)) {
      const reply = await session.receive(message);
      if (!reply) continue;
      await input.write(encodeNativeMessage(reply));
      summary.replies += 1;
    }
  }
  summary.binds = session.diagnostics.binds;
  summary.releases = session.diagnostics.releases;
  summary.actions = session.diagnostics.actions;
  summary.debugPorts = session.diagnostics.debugPorts;
  summary.windows = session.diagnostics.windows;
  return summary;
}

/** 读取本机显式配对登记；不存在时原生宿主不得启动。 */
export async function readBrowserHostInstallRecord(dataDirectory: string): Promise<HostInstallRecord | undefined> {
  const text = await readTextOrUndefined(browserHostInstallRecordPath({ dataDirectory }));
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as HostInstallRecord; } catch { return undefined; }
}

export type InstalledNativeHostReason = "pairingRequired" | "extensionMismatch" | "handshakeFailed" | "channelUnavailable";
export type InstalledNativeHostConnection =
  | { ok: true; client: Awaited<ReturnType<typeof import("@easyvideogen/server/browser").connectLocalNativeHost>> }
  | { ok: false; reason: InstalledNativeHostReason };

/**
 * 用本机安装记录连接真实服务端的本机宿主：只有记录中唯一扩展来源才可连接；
 * ACT: 握手/通道失败只返回脱敏原因码，不向调用方透出路径、密钥或底层异常文本。
 */
export async function connectInstalledNativeHost(input: {
  dataDirectory: string;
  extensionId: string;
  origin?: string;
  sessionId?: string;
  timeoutMs?: number;
}): Promise<InstalledNativeHostConnection> {
  const record = await readBrowserHostInstallRecord(input.dataDirectory);
  if (!record) return { ok: false, reason: "pairingRequired" };
  if (!input.extensionId || record.extensionId !== input.extensionId) return { ok: false, reason: "extensionMismatch" };
  if (input.origin !== undefined && !isAllowedOrigin(buildNativeHostManifest({ extensionId: record.extensionId, hostPath: "" }), input.origin)) {
    return { ok: false, reason: "extensionMismatch" };
  }
  let localHost: typeof import("@easyvideogen/server/browser");
  try {
    localHost = await import("@easyvideogen/server/browser");
  } catch {
    return { ok: false, reason: "channelUnavailable" };
  }
  try {
    const client = await localHost.connectLocalNativeHost({
      dataDirectory: input.dataDirectory,
      extensionId: input.extensionId,
      sessionId: input.sessionId ?? "local-session",
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    });
    return { ok: true, client };
  } catch (error) {
    return { ok: false, reason: (error as { code?: string }).code === "handshakeFailed" ? "handshakeFailed" : "channelUnavailable" };
  }
}

export type NativeHostProcessInput = {
  dataDirectory: string;
  origin?: string;
  hostPath?: string;
  stdin?: AsyncIterable<Uint8Array>;
  stdout?: { write(chunk: Uint8Array): unknown };
  bridge?: NativeHostBridge;
  observer?: NativeHostObserver;
};

/** 桌面入口的原生宿主模式：校验本机显式配对记录后进入 stdio 收发。 */
export async function runNativeHostFromProcess(options: NativeHostProcessInput): Promise<NativeHostRunSummary> {
  const record = await readBrowserHostInstallRecord(options.dataDirectory);
  if (!record) throw Object.assign(new Error("尚未完成桌面端显式配对，拒绝启动原生宿主"), { code: "pairingRequired" });
  const manifest = buildNativeHostManifest({ extensionId: record.extensionId, hostPath: options.hostPath ?? process.execPath });
  let bridge: NativeHostBridge;
  if (options.bridge) {
    bridge = options.bridge;
  } else {
    try {
      bridge = await loadLocalHostBridge(record.extensionId, options.dataDirectory);
    } catch (error) {
      // ACT: 连接服务端失败时不得返回空桥继续让扩展绑定成功；直接以脱敏原因码拒绝启动。
      return { started: false, code: (error as { code?: string }).code ?? "bridgeUnavailable", replies: 0, binds: 0, releases: 0, actions: 0, debugPorts: 0, windows: 0 };
    }
  }
  return runNativeHost({
    manifest,
    origin: options.origin,
    paired: true,
    input: options.stdin ?? process.stdin,
    write: chunk => { (options.stdout ?? process.stdout).write(chunk); },
    bridge,
    observer: options.observer,
  });
}

/**
 * 生产桥：经独立本机客户端把扩展绑定到真实服务端，并把服务端命令转发给当前扩展连接。
 * ACT: 连接失败直接抛错不返回空桥；令牌/代次/期限采用服务端回执，回执只认原命令端口。
 */
export async function loadLocalHostBridge(extensionId: string, dataDirectory?: string): Promise<NativeHostBridge> {
  if (!dataDirectory) throw Object.assign(new Error("缺少本机数据目录，无法连接本机宿主"), { code: "pairingRequired" });
  const connected = await connectInstalledNativeHost({ dataDirectory, extensionId });
  if (!connected.ok) throw Object.assign(new Error("本机宿主通道不可用"), { code: connected.reason });
  const client = connected.client;
  const router = new NativeHostCommandRouter();
  const portId = "extension";
  let currentBinding: NativeHostBinding | undefined;
  let sendToExtension: ((message: unknown) => Promise<void> | void) | undefined;
  router.registerPort({
    id: portId,
    write(chunk) {
      if (!sendToExtension) return;
      const text = new TextDecoder().decode(chunk);
      try { void Promise.resolve(sendToExtension(JSON.parse(text) as unknown)).catch(() => {}); } catch { /* 非法命令不转给扩展。 */ }
    },
  });
  client.onCommand(command => {
    if (!command || typeof command !== "object") return;
    const record = command as Record<string, unknown>;
    const token = typeof record.token === "string" ? record.token : currentBinding?.token ?? "";
    const requestId = typeof record.requestId === "string" ? record.requestId : "";
    const action = typeof record.action === "string" ? record.action : "";
    if (!requestId || !action) return;
    // ACT: 命令原样带绑定身份与到期时间；转发器只认当前绑定令牌，跨端口/未认证命令不落地。
    router.forwardFromServer({ authenticated: true, token, command: { ...record, requestId, action } as NativeHostCommand });
  });
  return {
    async onAttach(send) {
      sendToExtension = send;
    },
    async onBind(binding) {
      const result = await client.bind({ tabId: binding.tabId, origin: binding.origin, documentId: binding.documentId, generation: binding.generation });
      currentBinding = { ...binding, token: result.token, generation: result.generation, expiresAt: result.expiresAt };
      router.bindToken(result.token, portId);
      return { token: result.token, generation: result.generation, expiresAt: result.expiresAt };
    },
    async onRelease(binding) {
      if (currentBinding?.token === binding.token) currentBinding = undefined;
      router.unbindToken(binding.token);
      await client.release(binding.token);
    },
    async onVerifyGrant(binding, request) {
      if (!currentBinding || currentBinding.token !== binding.token) return { ok: false, code: "unauthorized" };
      return client.verifyGrant({ token: binding.token, ...request });
    },
    async onExtensionMessage(binding, message) {
      if (!currentBinding || currentBinding.token !== binding.token) return;
      const type = typeof message.type === "string" ? message.type : "";
      if (type === "result") {
        const requestId = typeof message.requestId === "string" ? message.requestId : "";
        const ok = message.ok === true;
        const outcome = router.receiveFromPort({ portId, result: { requestId, ok, ...(message.result !== undefined ? { result: message.result } : {}) } });
        if (!outcome.accepted) return;
        client.sendResult({
          requestId,
          ok,
          ...(message.result !== undefined ? { result: message.result } : {}),
          ...(typeof message.code === "string" ? { code: message.code } : {}),
        });
        return;
      }
      if (type === "screenshotStart" || type === "screenshotChunk" || type === "screenshotEnd") {
        // ACT: 截图分片原样转给服务端重组；不在这里缓存或拼接图像。
        client.sendExtensionMessage(message);
      }
    },
    onAction() {
      // ACT: 扩展主动动作不再走旧入口；动作只由服务端签发并经命令通道下发。
      return { ok: false, detail: "动作由服务端命令通道派发" };
    },
  };
}

/**
 * 多端口命令路由：服务端已认证的有界命令只转发给绑定所在端口；回执按 requestId 只认原端口，
 * 跨端口、重复与未知回执一律丢弃，避免把结果送回错误的扩展连接。
 */
export const maxNativeCommandBytes = 64 * 1024;
export type NativeHostPort = { id: string; write(chunk: Uint8Array): void };
export type NativeHostCommand = {
  requestId: string;
  action: string;
  payload?: unknown;
  token?: string;
  tabId?: string;
  origin?: string;
  documentId?: string;
  generation?: number;
  expiresAt?: number;
  projectionId?: string;
  authorization?: { authorizationId: string; singleUse: true; expiresAt?: number };
  ticket?: { ticketId: string; singleUse: true; expiresAt?: number };
};

export class NativeHostCommandRouter {
  readonly diagnostics = { forwarded: 0, droppedUnauthenticated: 0, droppedOversized: 0, droppedCrossPort: 0, droppedDuplicate: 0, droppedUnknown: 0 };
  private readonly ports = new Map<string, NativeHostPort>();
  private readonly tokenPorts = new Map<string, string>();
  private readonly pending = new Map<string, { portId: string }>();
  private readonly delivered = new Set<string>();

  registerPort(port: NativeHostPort) {
    this.ports.set(port.id, port);
    return () => {
      this.ports.delete(port.id);
      for (const [token, portId] of this.tokenPorts) if (portId === port.id) this.tokenPorts.delete(token);
    };
  }

  bindToken(token: string, portId: string) {
    this.tokenPorts.set(token, portId);
  }

  unbindToken(token: string) {
    this.tokenPorts.delete(token);
  }

  /** 服务端命令必须已认证、有界且命中绑定端口；成功后记录原端口用于回执核对。 */
  forwardFromServer(input: { authenticated: boolean; token: string; command: NativeHostCommand }): { forwarded: boolean; reason?: "unauthenticated" | "oversized" | "portMissing" } {
    if (!input.authenticated) {
      this.diagnostics.droppedUnauthenticated += 1;
      return { forwarded: false, reason: "unauthenticated" };
    }
    const bytes = new TextEncoder().encode(JSON.stringify(input.command));
    if (bytes.length > maxNativeCommandBytes) {
      this.diagnostics.droppedOversized += 1;
      return { forwarded: false, reason: "oversized" };
    }
    const portId = this.tokenPorts.get(input.token);
    const port = portId ? this.ports.get(portId) : undefined;
    if (!port || !portId) return { forwarded: false, reason: "portMissing" };
    this.pending.set(input.command.requestId, { portId });
    port.write(bytes);
    this.diagnostics.forwarded += 1;
    return { forwarded: true };
  }

  /** 端口回执只接受原端口且每个 requestId 只结算一次；返回应回传的服务端连接 token。 */
  receiveFromPort(input: { portId: string; result: { requestId: string; ok: boolean; result?: unknown } }): { accepted: boolean; token?: string; reason?: "crossPort" | "duplicate" | "unknown" } {
    const pending = this.pending.get(input.result.requestId);
    if (!pending) {
      if (this.delivered.has(input.result.requestId)) {
        this.diagnostics.droppedDuplicate += 1;
        return { accepted: false, reason: "duplicate" };
      }
      this.diagnostics.droppedUnknown += 1;
      return { accepted: false, reason: "unknown" };
    }
    if (pending.portId !== input.portId) {
      this.diagnostics.droppedCrossPort += 1;
      return { accepted: false, reason: "crossPort" };
    }
    this.pending.delete(input.result.requestId);
    this.delivered.add(input.result.requestId);
    const token = [...this.tokenPorts].find(([, portId]) => portId === pending.portId)?.[0];
    return { accepted: true, ...(token ? { token } : {}) };
  }
}
