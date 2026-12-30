import { randomBytes, timingSafeEqual } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Request, Response } from "express";
import { z } from "zod";
import conf, { bumpSettingsRevision } from "@/utils/conf";
import { getRuntimePlatform } from "@/lib/platform";

export const controlStateSchema = z.object({
  directory: z.string().max(4096).nullable(),
  canvasId: z.string().max(256).nullable(),
  panel: z.string().max(32),
  projectList: z.array(z.object({ directory: z.string().max(4096), name: z.string().max(256), lastOpenedAt: z.number() })).max(1000),
  tools: z.array(z.object({
    nodeId: z.string().max(256), name: z.templateLiteral(["node:", z.string()]), nodeLabel: z.string().max(200).optional(),
    description: z.string().max(4000), parameters: z.record(z.string(), z.json()),
  })).max(10000),
}).passthrough();

type ControlState = z.infer<typeof controlStateSchema>;
type ControlResult = { result?: unknown; error?: string };
type Connection = { id: string; state: ControlState; revision: number; response: Response; pending?: { id: string; finish(result: ControlResult): void } };
// ACT: 控制连接只属于当前单进程，重连重新注册，不持久化运行中的命令。
const connections = new Map<string, Connection>();

function mcpSettingsRecord() {
  const settings = conf.get("settings", {});
  const value = settings.mcp && typeof settings.mcp === "object" && !Array.isArray(settings.mcp) ? settings.mcp as Record<string, unknown> : {};
  return { settings, value };
}

export function getMcpSettings() {
  const { value } = mcpSettingsRecord();
  const managementToken = typeof value.managementToken === "string" && value.managementToken.length >= 32 ? value.managementToken : "";
  return {
    enabled: value.enabled === true,
    token: typeof value.token === "string" ? value.token : "",
    managementToken,
    port: typeof value.port === "number" && Number.isInteger(value.port) && value.port >= 1 && value.port <= 65535 ? value.port : 10588,
  };
}

function persistManagementToken(managementToken: string) {
  const { settings, value } = mcpSettingsRecord();
  conf.set("settings", { ...settings, mcp: { ...value, managementToken } });
  bumpSettingsRevision();
}

// ACT: MCP 只读令牌与安装/设置管理令牌分离：read 令牌不能安装插件、改应用设置；
// 管理令牌同时用于独立 Server 的 settings 写接口与敏感读取，默认随机生成并持久化到数据目录 settings.json，
// 不写入页面可读脚本，只通过 HttpOnly 同站 cookie 与显式管理请求头提供。
export function getManagementToken() {
  const current = getMcpSettings().managementToken;
  if (current) return current;
  const token = randomBytes(32).toString("hex");
  persistManagementToken(token);
  return token;
}

// ACT: 轮换只替换管理令牌，保留 mcp 其他字段；写回时 conf.onDidChange 会同步关闭所有 MCP 控制连接，
// 旧令牌随之失效。独立 Server 的管理 cookie 需由路由重新签发，否则当前页面下一次写请求会被判 403。
export function rotateManagementToken() {
  const token = randomBytes(32).toString("hex");
  persistManagementToken(token);
  return token;
}

function tokenEquals(actual: string | undefined, expected: string) {
  if (!actual || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookieValue(req: Request, name: string) {
  for (const part of (req.get("cookie") ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0 || part.slice(0, index).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(index + 1).trim()); }
    catch { return undefined; }
  }
  return undefined;
}

/** 独立 Server 的管理请求凭证：cookie 只能由 /api/settings/managementSession 在可信来源下签发，也接受显式请求头供本机脚本/测试使用。 */
export function isManagementRequest(req: Request) {
  const platform = getRuntimePlatform();
  // ACT: 桌面宿主已由原生层限制入口，保持原自定义头校验；开发模式仅限开发者本机使用，同样沿用原校验；
  // 生产独立 Server 的管理 cookie 只能经 /api/settings/managementSession 在可信来源校验后签发，本函数只校验请求是否携带该凭证。
  if (platform.desktop || platform.development) return isAppRequest(req);
  const supplied = req.get("x-easyvideogen-admin") ?? cookieValue(req, "easyvideogenAdmin");
  return tokenEquals(supplied, getManagementToken());
}

export function assertManagementRequest(req: Request) {
  if (!isManagementRequest(req)) throw Object.assign(new Error("管理请求缺少或使用了无效的管理凭证，请刷新页面后重试"), { status: 403 });
}

const loopbackAddresses = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
const loopbackHostnames = ["localhost", "127.0.0.1", "[::1]"];
// ACT: 反代部署必须由反代在认证用户后注入该密钥头，并剥离客户端自带的同名头；未配置时只信任本机页面来源。
const managementProxySecretEnv = "EASYVIDEOGEN_MANAGEMENT_PROXY_SECRET";

// ACT: 回环 socket 也可能来自同机反代（远程请求被转成 127.0.0.1），且默认反代往往不加任何 X-Forwarded-*。
// 因此未配置反代密钥时不能只看“socket 回环 + Origin 主机名回环”：页面来源必须与本次连接的真实本地端口一致，
// 且请求不得带任何转发头；否则同机反代可以只靠伪造回环 Origin 换到管理 cookie。
const forwardingHeaders = [
  "forwarded", "x-forwarded-for", "x-real-ip", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port",
  "x-original-forwarded-for", "cf-connecting-ip", "true-client-ip", "x-client-ip",
];

function hasForwardingHeaders(req: Request) {
  return forwardingHeaders.some(name => req.get(name) !== undefined);
}

function pageOrigin(req: Request) {
  const source = req.get("origin") ?? req.get("referer");
  if (!source) return undefined;
  try { return new URL(source); }
  catch { return undefined; }
}

function originPort(origin: URL) {
  if (origin.port) return origin.port;
  return origin.protocol === "https:" ? "443" : origin.protocol === "http:" ? "80" : "";
}

/** Host 和页面来源都必须指向真实监听端口上的回环地址，且两者主机名一致。 */
function isLocalPageRequest(req: Request) {
  const localPort = req.socket.localPort;
  if (!localPort || !loopbackAddresses.includes(req.socket.localAddress ?? "")) return false;
  const origin = pageOrigin(req);
  if (!origin || !loopbackHostnames.includes(origin.hostname) || originPort(origin) !== String(localPort)) return false;
  const host = req.get("host");
  if (!host) return false;
  let hostUrl: URL;
  try { hostUrl = new URL(`http://${host}`); }
  catch { return false; }
  return loopbackHostnames.includes(hostUrl.hostname) && (hostUrl.port || "80") === String(localPort)
    && hostUrl.hostname === origin.hostname;
}

/** 管理凭证签发来源：桌面/开发沿用应用请求头；独立 Server 只接受本机页面或已认证反代。 */
export function isTrustedManagementIssuer(req: Request) {
  const platform = getRuntimePlatform();
  if (platform.desktop || platform.development) return isAppRequest(req);
  const expected = process.env[managementProxySecretEnv] ?? "";
  // 配置了反代密钥就只认密钥，避免部署方以为已收紧、实际仍能靠回环来源签发。
  if (expected) return tokenEquals(req.get("x-easyvideogen-management-proxy") ?? undefined, expected);
  // 未配置密钥：拒绝一切带转发头的请求（默认反代会把远程请求变成回环 socket），并要求 Host/页面来源与真实监听端口一致。
  // 上限：同机反代若改写 Host 为回环地址、剥离全部转发头且不注入密钥，HTTP 层仍无法与本机浏览器区分；此类部署必须配置密钥。
  return !hasForwardingHeaders(req)
    && loopbackAddresses.includes(req.socket.remoteAddress ?? "")
    && isLocalPageRequest(req);
}

export function assertManagementIssuer(req: Request) {
  if (!isTrustedManagementIssuer(req)) throw Object.assign(new Error(
    "管理会话签发来源不受信任：未配置反代密钥时，只允许在本机通过 localhost/127.0.0.1 且端口与监听端口一致的页面直接访问；反代或局域网部署需配置 EASYVIDEOGEN_MANAGEMENT_PROXY_SECRET，并由反代在认证用户后注入 x-easyvideogen-management-proxy 请求头。",
  ), { status: 403 });
}

const mcpScope = new AsyncLocalStorage<"read" | "manage">();

export function getMcpRequestScope() {
  return mcpScope.getStore() ?? "read";
}

/** 在 MCP 请求的异步上下文内确定 scope；Authorization 携带管理令牌才是 manage。 */
export function runWithMcpScope<T>(req: Request, operation: () => T): T {
  return mcpScope.run(getMcpRequestScopeFor(req), operation);
}

function getMcpRequestScopeFor(req: Request): "read" | "manage" {
  const { enabled, managementToken } = getMcpSettings();
  if (!enabled || !allowedHost(req)) return "read";
  const authorization = req.get("authorization") ?? "";
  return tokenEquals(authorization, `Bearer ${managementToken}`) ? "manage" : "read";
}

function allowedHost(req: Request) {
  return !getRuntimePlatform().requiresLocalHost || ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname);
}

// ACT: 跨站判定不再比对 Origin 与 Host：反向代理常改写 Host（Nginx 未写 proxy_set_header Host 时
// 指向 upstream），原实现会把正常部署误判成跨站并整片 403。改为要求非标准请求头——浏览器跨站
// 携带自定义头必须先通过 CORS 预检，本服务不返回任何 CORS 头，预检失败即被拦下，DNS rebinding
// 同样被拦；该判定与 Host 无关，反代无需额外配置。SSE 只能用原生 EventSource，卡在浏览器 CORS，
// 已知上限=同源 rebinding 可读只读事件流（不含密钥）。
export function isAppRequest(req: Request) {
  return req.get("x-easyvideogen-workspace") === "1" || req.get("x-easyvideogen-desktop") === "1";
}

export function getAppOrigin(req: Request) {
  const source = req.get("origin") ?? req.get("referer");
  if (!source || !allowedHost(req)) throw Object.assign(new Error("只允许 EasyVideoGen 页面访问控制连接"), { status: 403 });
  let url: URL;
  try { url = new URL(source); }
  catch { throw Object.assign(new Error("页面来源无效"), { status: 403 }); }
  if (!["http:", "https:"].includes(url.protocol)) throw Object.assign(new Error("页面来源无效"), { status: 403 });
  return url.origin;
}

export function authorizeMcp(req: Request) {
  const { enabled, token, managementToken } = getMcpSettings();
  if (!enabled || !allowedHost(req)) return false;
  const actual = req.get("authorization") ?? "";
  if (!tokenEquals(actual, `Bearer ${token}`) && !tokenEquals(actual, `Bearer ${managementToken}`)) return false;
  if (req.get("origin")) {
    try { getAppOrigin(req); } catch { return false; }
  }
  return true;
}

export function assertAppRequest(req: Request) {
  if (!isAppRequest(req)) throw Object.assign(new Error("只允许 EasyVideoGen 页面访问控制连接"), { status: 403 });
}

export function assertControlRequest(req: Request) {
  assertAppRequest(req);
  if (!authorizeMcp(req)) throw Object.assign(new Error("MCP 未开启或访问凭证无效"), { status: 403 });
}

export function listConnections() {
  return [...connections.values()].map(({ id, state }) => ({ id, state }));
}

export function getConnection(id?: string, directory?: string) {
  if (id) {
    const connection = connections.get(id);
    if (!connection) throw new Error("EasyVideoGen 页面已断开，请重新调用 getAppState");
    return connection;
  }
  const matches = [...connections.values()].filter(item => !directory || item.state.directory === directory);
  if (matches.length > 1) throw new Error("存在多个 EasyVideoGen 页面，请用 target.connectionId 指定操作目标");
  return matches[0];
}

export function connectControl(id: string, response: Response) {
  if (connections.has(id)) throw Object.assign(new Error("控制连接已存在"), { status: 409 });
  const connection: Connection = { id, response, revision: 0, state: { directory: null, canvasId: null, panel: "home", projectList: [], tools: [] } };
  response.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
  response.flushHeaders();
  connections.set(id, connection);
  response.write(`data: ${JSON.stringify({ type: "ready" })}\n\n`);
  // ACT: 守卫对齐 routes/ai/generate.ts；对已销毁/已结束的响应写入会产生无监听者的异步 error 打崩进程。
  const heartbeat = setInterval(() => {
    if (!response.destroyed && !response.writableEnded && !response.writableNeedDrain) response.write(": keepalive\n\n");
  }, 20000);
  response.on("error", () => response.destroy());
  const socket = response.socket;
  const close = () => {
    clearInterval(heartbeat);
    response.off("close", close);
    socket?.off("close", close);
    if (connections.get(id) === connection) connections.delete(id);
    connection.pending?.finish({ error: "EasyVideoGen 页面已断开，操作已取消" });
  };
  response.once("close", close);
  socket?.once("close", close);
}

export function updateControlState(id: string, revision: number, state: ControlState) {
  const connection = getConnection(id)!;
  if (revision <= connection.revision) return;
  connection.revision = revision;
  connection.state = state;
}

export function finishControlCall(connectionId: string, callId: string, result: ControlResult) {
  const connection = getConnection(connectionId)!;
  if (connection.pending?.id !== callId) throw Object.assign(new Error("控制命令已取消或不存在"), { status: 404 });
  connection.pending.finish(result);
}

export function callControl(connectionId: string, name: string, args: Record<string, unknown>, signal: AbortSignal, directory?: string) {
  signal.throwIfAborted();
  const connection = getConnection(connectionId)!;
  if (connection.pending) throw new Error("此页面正在执行另一条控制命令，请等待完成");
  if (directory && connection.state.directory !== directory) throw new Error("工作区已切换，请重新调用 getAppState");
  // ACT: close 事件尚未到达时连接可能已不可写；此时下发命令会永久占用 pending，先拒绝让调用方重连。
  if (connection.response.destroyed || connection.response.writableEnded) throw new Error("EasyVideoGen 页面已断开，请重新调用 getAppState");
  const callId = crypto.randomUUID();
  return new Promise<unknown>((resolve, reject) => {
    const finish = ({ result, error }: ControlResult) => {
      if (connection.pending?.id !== callId) return;
      delete connection.pending;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error !== undefined) reject(new Error(error));
      else resolve(result);
    };
    const abort = () => {
      if (!connection.response.destroyed && !connection.response.writableEnded) connection.response.write(`data: ${JSON.stringify({ type: "cancel", callId })}\n\n`);
      finish({ error: "控制命令已取消或超时" });
    };
    // ACT: A2A/MCP 的转写与 Agent 共用浏览器 ASR，长音频不做两分钟截断，但保留十五分钟兜底，
    // 避免页面挂起且连接未断时 pending 永久占用，该页面后续所有控制命令死锁到重连为止。
    const timer = setTimeout(abort, name === "transcribeAudio" ? 900000 : 120000);
    connection.pending = { id: callId, finish };
    signal.addEventListener("abort", abort, { once: true });
    connection.response.write(`data: ${JSON.stringify({ type: "call", callId, name, args, directory })}\n\n`);
  });
}

for (const key of ["settings.mcp.enabled", "settings.mcp.token", "settings.mcp.managementToken"] as const) conf.onDidChange(key, () => {
  for (const connection of connections.values()) {
    // ACT: 单个连接清理失败不得中断其余连接；end() 已销毁的响应会产生无监听者的异步 error。
    try {
      connection.pending?.finish({ error: "MCP 设置已修改，控制命令已取消" });
      if (!connection.response.destroyed && !connection.response.writableEnded) connection.response.end();
    } catch (error) { console.error("[mcp] 关闭控制连接失败", error); }
  }
  connections.clear();
});
