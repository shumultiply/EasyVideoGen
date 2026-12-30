import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { chmod, lstat, mkdir, readFile, stat, unlink, writeAtomic } from "@easyvideogen/file";
import { maxControlFrameBytes } from "./nativeHandshake";

/**
 * 本机原生宿主通道：只在本人私有目录创建 Unix socket（目录 0700 / 端点 0600）或按账户 SID 隔离的
 * Windows 命名管道；不监听 TCP/公网端口，拒绝不满足隔离条件的目录或平台。
 * ACT: 密钥只用 exclusive 首建，日志与状态不回显密钥；单帧上限同时约束缓冲，不依赖对端自报长度。
 */
export type NativeChannelPlatform = "unix" | "windows";

/** 单条换行分隔消息的实际上限；截图数据分片需容纳 base64 载荷，控制帧另有 64KiB 上限。 */
export const maxNativeMessageBytes = 128 * 1024;
/** Windows 命名管道客户端身份只接受操作系统查询结果，不接受对端自报账户。 */
export type WindowsPeerIdentity = { sid?: string; verified: boolean; remote?: boolean };
export type WindowsPipeSecurity = {
  applyAcl(plan: NativeChannelPlan): Promise<void> | void;
  peerIdentity(socket: Socket): Promise<WindowsPeerIdentity> | WindowsPeerIdentity;
};

export type NativeChannelPlan = {
  platform: NativeChannelPlatform;
  kind: "unixSocket" | "namedPipe";
  directory: string;
  endpoint: string;
  secretPath: string;
  account?: string;
  /** Windows 当前账户 SID；没有 SID 时不能声明账户隔离。 */
  accountSid?: string;
  /** 供 Windows 命名管道 ACL 使用的受限描述符（SYSTEM/Administrators/当前用户 SID）。 */
  securityDescriptor?: string;
  isolation: "ownerOnly" | "accountOnly" | "unverified";
};

export type NativeChannelDiagnostics = {
  listeners: number;
  tcpListeners: number;
  connections: number;
  secretLogMatches: number;
  oversizedFrames: number;
  rejectedPeers: number;
};

export type NativeChannelPeer = {
  socket: Socket;
  send(message: unknown): void;
  /** 第二个参数是本次帧的实际字节数，供握手/控制帧校验，不采信消息内自报值。 */
  onMessage(listener: (message: unknown, meta: { bytes: number }) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): void;
};

export type NativeChannelServerLike = {
  listen(path: string, listener?: () => void): unknown;
  close(callback?: (error?: Error) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
};

export type NativeChannel = {
  plan: NativeChannelPlan;
  diagnostics: NativeChannelDiagnostics;
  listen(): Promise<{ endpoint: string; platform: NativeChannelPlatform; tcpListeners: 0 }>;
  close(): Promise<void>;
  onConnection(listener: (peer: NativeChannelPeer) => void): () => void;
  readonly listening: boolean;
};

const windowsSidPattern = /^S-1-5-\d+(?:-\d+)*$/;

/** 从本机操作系统读取当前账户 SID；读不到时不猜测、不降级。 */
export function resolveWindowsAccountSid(): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const output = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, timeout: 3000 });
    const match = /"(S-1-5-\d+(?:-\d+)*)"/.exec(output);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/** Windows 命名管道 DACL：只允许 SYSTEM、Administrators 与当前账户 SID 完整访问。 */
export function buildWindowsPipeSecurityDescriptor(accountSid: string) {
  if (!windowsSidPattern.test(accountSid)) throw Object.assign(new Error("Windows 账户 SID 无效"), { code: "accountSidInvalid" });
  return `D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;${accountSid})`;
}

export function nativeChannelPlan(input: { dataDirectory: string; platform?: NodeJS.Platform; account?: string; accountSid?: string }): NativeChannelPlan {
  const platform = input.platform ?? process.platform;
  const directory = join(input.dataDirectory, "browserNative");
  const secretPath = join(directory, "secret");
  if (platform === "win32") {
    const account = (input.account ?? userInfo().username ?? "").trim();
    const candidateSid = (input.accountSid ?? (input.platform === undefined ? resolveWindowsAccountSid() : undefined) ?? "").trim();
    const accountSid = windowsSidPattern.test(candidateSid) ? candidateSid : undefined;
    // ACT: 管道名包含当前账户 SID 摘要，并提供只允许当前 SID 访问的 DACL 计划；
    // 没有操作系统确认的 SID 时不能声明隔离，监听保持拒绝而不是退化成用户名散列。
    const hashSource = accountSid ? `easyvideogen-browser-sid:${accountSid}` : account ? `easyvideogen-browser:${account}` : "";
    const accountHash = hashSource ? createHash("sha256").update(hashSource).digest("hex").slice(0, 16) : "";
    const securityDescriptor = accountSid ? buildWindowsPipeSecurityDescriptor(accountSid) : undefined;
    return {
      platform: "windows",
      kind: "namedPipe",
      directory,
      endpoint: accountHash ? `\\\\.\\pipe\\easyvideogen-browser-${accountHash}` : "",
      secretPath,
      ...(account ? { account } : {}),
      ...(accountSid ? { accountSid } : {}),
      ...(securityDescriptor ? { securityDescriptor } : {}),
      isolation: accountSid && securityDescriptor ? "ownerOnly" : "unverified",
    };
  }
  return {
    platform: "unix",
    kind: "unixSocket",
    directory,
    endpoint: join(directory, "native.sock"),
    secretPath,
    isolation: "ownerOnly",
  };
}

export type PrivateDirectoryVerdict =
  | { ok: true; directory: string; mode: number; uid: number | undefined }
  | { ok: false; code: "directoryMissing" | "directoryPermissions" | "directoryOwner"; detail: string };

/** 校验私有目录：必须存在、只允许属主访问（0700），且属主必须是当前用户。 */
export async function verifyPrivateDirectory(input: { directory: string; expectedUid?: number }): Promise<PrivateDirectoryVerdict> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(input.directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, code: "directoryMissing", detail: "本机通道目录不存在" };
    throw error;
  }
  if (!info.isDirectory()) return { ok: false, code: "directoryPermissions", detail: "本机通道路径不是目录" };
  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0) return { ok: false, code: "directoryPermissions", detail: "本机通道目录权限过宽，拒绝使用" };
  const currentUid = input.expectedUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  if (currentUid !== undefined && info.uid !== currentUid) {
    return { ok: false, code: "directoryOwner", detail: "本机通道目录不属于当前用户" };
  }
  return { ok: true, directory: input.directory, mode, uid: info.uid };
}

/**
 * Windows 命名管道对端判定：只接受操作系统查询出的对端 SID，且必须已验证为本机同账户。
 * ACT: 对端自报账户名不构成隔离证明；没有 SID 或未验证时一律拒绝。
 */
export function windowsPipeAllowsPeer(input: { pipePath: string; currentSid?: string; peerSid?: string; peerIdentityVerified?: boolean; remote?: boolean }) {
  if (!input.pipePath.startsWith("\\\\.\\pipe\\")) return { allowed: false as const, reason: "notLocalPipe" as const };
  if (input.remote) return { allowed: false as const, reason: "remotePeer" as const };
  if (input.peerIdentityVerified !== true) return { allowed: false as const, reason: "accountUnverified" as const };
  const current = (input.currentSid ?? "").trim();
  const peer = (input.peerSid ?? "").trim();
  if (!windowsSidPattern.test(current) || !windowsSidPattern.test(peer)) return { allowed: false as const, reason: "accountUnverified" as const };
  if (current !== peer) return { allowed: false as const, reason: "otherAccount" as const };
  return { allowed: true as const, reason: "sameAccount" as const };
}

async function ensurePrivateDirectory(directory: string) {
  // ACT: 已存在的目录必须本身就是私有目录；权限或属主不符直接拒绝，不能悄悄 chmod 后继续使用。
  const existing = await stat(directory).catch(() => undefined);
  if (!existing) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }
  const verdict = await verifyPrivateDirectory({ directory });
  if (!verdict.ok) throw Object.assign(new Error(verdict.detail), { code: verdict.code });
}

async function readOrCreateSecret(secretPath: string): Promise<string> {
  try {
    await writeAtomic(secretPath, randomBytes(32).toString("hex"), { exclusive: true, mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = await stat(secretPath);
  if ((info.mode & 0o077) !== 0) await chmod(secretPath, 0o600);
  return (await readFile(secretPath, "utf8")).trim();
}

function isTcpListenPath(path: string) {
  // Unix socket 与命名管道路径都不是 TCP；纯端口或 host:port 才会创建 TCP 监听。
  return !path.startsWith("/") && !path.startsWith("\\\\.\\pipe\\");
}

/** 创建本机原生宿主通道；listen 幂等前需由调用方保证单例，close 会销毁连接并清理端点与未决请求。 */
export function createNativeChannel(input: {
  dataDirectory: string;
  platform?: NodeJS.Platform;
  account?: string;
  accountSid?: string;
  serverFactory?: (onConnection: (socket: Socket) => void) => NativeChannelServerLike;
  /** Windows 命名管道 ACL 应用与对端 SID 查询；缺失时拒绝监听，不靠用户名散列冒充隔离。 */
  windowsPipeSecurity?: WindowsPipeSecurity;
}): NativeChannel {
  const plan = nativeChannelPlan(input);
  const diagnostics: NativeChannelDiagnostics = { listeners: 0, tcpListeners: 0, connections: 0, secretLogMatches: 0, oversizedFrames: 0, rejectedPeers: 0 };
  const connectionListeners = new Set<(peer: NativeChannelPeer) => void>();
  const sockets = new Set<Socket>();
  let server: NativeChannelServerLike | undefined;
  let listening = false;

  function attachPeer(socket: Socket) {
    const start = () => {
      sockets.add(socket);
      diagnostics.connections += 1;
      const messageListeners = new Set<(message: unknown, meta: { bytes: number }) => void>();
      const closeListeners = new Set<() => void>();
      let buffer = "";
      const peer: NativeChannelPeer = {
        socket,
        send(message: unknown) {
          if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
        },
        onMessage(listener) {
          messageListeners.add(listener);
          return () => { messageListeners.delete(listener); };
        },
        onClose(listener) {
          closeListeners.add(listener);
          return () => { closeListeners.delete(listener); };
        },
        close() {
          socket.destroy();
        },
      };
      socket.setEncoding("utf8");
      socket.on("data", chunk => {
        buffer += String(chunk);
        // ACT: 先按实际字节限制缓冲，避免无换行数据无限增长；超限直接断开连接。
        if (Buffer.byteLength(buffer, "utf8") > maxNativeMessageBytes) {
          diagnostics.oversizedFrames += 1;
          buffer = "";
          socket.destroy();
          return;
        }
        for (;;) {
          const index = buffer.indexOf("\n");
          if (index < 0) break;
          const rawLine = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          const bytes = Buffer.byteLength(rawLine, "utf8");
          const line = rawLine.trim();
          if (!line) continue;
          if (bytes > maxNativeMessageBytes) {
            diagnostics.oversizedFrames += 1;
            continue;
          }
          let message: unknown;
          try { message = JSON.parse(line); }
          catch { message = { type: "__invalid_json__" }; }
          for (const listener of [...messageListeners]) {
            try { listener(message, { bytes }); } catch { /* 单条消息失败不拖垮连接。 */ }
          }
        }
      });
      const cleanup = () => {
        sockets.delete(socket);
        for (const listener of closeListeners) {
          try { listener(); } catch { /* 连接关闭通知失败不影响清理。 */ }
        }
        closeListeners.clear();
        messageListeners.clear();
      };
      socket.once("close", cleanup);
      for (const listener of connectionListeners) {
        try { listener(peer); } catch { /* 连接回调失败不拖垮监听。 */ }
      }
    };
    if (plan.platform === "windows") {
      const security = input.windowsPipeSecurity;
      if (!security) {
        diagnostics.rejectedPeers += 1;
        socket.destroy();
        return;
      }
      Promise.resolve()
        .then(() => security.peerIdentity(socket))
        .then(identity => {
          const verdict = windowsPipeAllowsPeer({
            pipePath: plan.endpoint,
            ...(plan.accountSid ? { currentSid: plan.accountSid } : {}),
            ...(identity.sid ? { peerSid: identity.sid } : {}),
            peerIdentityVerified: identity.verified,
            ...(identity.remote !== undefined ? { remote: identity.remote } : {}),
          });
          if (!verdict.allowed) {
            diagnostics.rejectedPeers += 1;
            socket.destroy();
            return;
          }
          start();
        })
        .catch(() => {
          diagnostics.rejectedPeers += 1;
          socket.destroy();
        });
      return;
    }
    start();
  }

  return {
    plan,
    diagnostics,
    get listening() { return listening; },
    async listen() {
      if (listening) return { endpoint: plan.endpoint, platform: plan.platform, tcpListeners: 0 as const };
      if (plan.isolation === "unverified") throw Object.assign(new Error("无法证明本机端点隔离，保持人工"), { code: "channelIsolationUnverified" });
      if (!plan.endpoint) throw Object.assign(new Error("本机端点不可用"), { code: "channelEndpointUnavailable" });
      if (plan.platform === "windows") {
        // ACT: 命名管道必须同时具备 SID 限制的 ACL 应用与对端 SID 查询；缺任一项都保持人工。
        if (!plan.accountSid || !plan.securityDescriptor || !input.windowsPipeSecurity) {
          throw Object.assign(new Error("Windows 命名管道隔离尚未完成系统级校验，保持人工"), { code: "channelIsolationUnverified" });
        }
      }
      await ensurePrivateDirectory(plan.directory);
      await readOrCreateSecret(plan.secretPath);
      if (plan.platform === "windows") await input.windowsPipeSecurity!.applyAcl(plan);
      if (plan.kind === "unixSocket") {
        const existing = await lstat(plan.endpoint).catch(() => undefined);
        if (existing) await unlink(plan.endpoint).catch(() => undefined);
      }
      if (isTcpListenPath(plan.endpoint)) diagnostics.tcpListeners += 1;
      server = input.serverFactory ? input.serverFactory(attachPeer) : createServer(attachPeer);
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onError = (error: Error) => { if (!settled) { settled = true; reject(error); } };
        server!.on("error", error => onError(error as Error));
        server!.listen(plan.endpoint, () => { settled = true; resolve(); });
      });
      if (plan.kind === "unixSocket") await chmod(plan.endpoint, 0o600).catch(() => undefined);
      listening = true;
      diagnostics.listeners += 1;
      return { endpoint: plan.endpoint, platform: plan.platform, tcpListeners: 0 as const };
    },
    async close() {
      if (!listening && !server) return;
      listening = false;
      for (const socket of [...sockets]) socket.destroy();
      sockets.clear();
      const current = server;
      server = undefined;
      if (current) {
        await new Promise<void>(resolve => {
          try { current.close(() => resolve()); } catch { resolve(); }
        });
      }
      if (plan.kind === "unixSocket") await unlink(plan.endpoint).catch(() => undefined);
    },
    onConnection(listener) {
      connectionListeners.add(listener);
      return () => { connectionListeners.delete(listener); };
    },
  };
}

/** 读取已有通道密钥（桌面端客户端使用）；只读当前用户私有目录内的文件。 */
export async function readNativeChannelSecret(plan: NativeChannelPlan): Promise<string> {
  const verdict = await verifyPrivateDirectory({ directory: plan.directory });
  if (!verdict.ok) throw Object.assign(new Error(verdict.detail), { code: verdict.code });
  const info = await stat(plan.secretPath).catch(() => undefined);
  if (!info) throw Object.assign(new Error("本机通道密钥不存在"), { code: "secretMissing" });
  if ((info.mode & 0o077) !== 0) throw Object.assign(new Error("本机通道密钥权限过宽"), { code: "secretPermissions" });
  return (await readFile(plan.secretPath, "utf8")).trim();
}

export type { Server };
