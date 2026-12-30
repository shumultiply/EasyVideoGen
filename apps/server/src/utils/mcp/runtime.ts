import { msg, t, translateError } from "@/lib/i18n";
import { messageError } from "@easyvideogen/i18n/errors";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeAtomicSync } from "@easyvideogen/file";
import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import type { Socket } from "node:net";
import type { Express } from "express";
import conf, { bumpSettingsRevision } from "@/utils/conf";
import { getManagementToken, getMcpSettings } from "@/utils/mcp/control";
import { closeMcpServers } from "@/utils/mcp/servers";

let runtime: { app: Express; appOrigin: string; requestHeaders: Record<string, string>; server?: Server; sockets?: Set<Socket>; url?: string; port?: number; preferredPort?: number; file?: string; command: string; entry: string; error?: { cause: unknown; keepAddress: boolean } } | undefined;
let reloadQueue = Promise.resolve();

function removeRuntime(file?: string) {
  if (!file) return;
  // ACT: 文件按端口复用；只清理自己的记录，不能删除接替此端口的另一个实例。
  try {
    if (JSON.parse(readFileSync(file, "utf8")).pid === process.pid) rmSync(file, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("清理 MCP 运行信息失败：", error);
  }
}

function saveRuntime(value = runtime) {
  const { enabled, token } = getMcpSettings();
  if (!value?.file) return;
  if (enabled && token.length >= 32) {
    writeAtomicSync(value.file, JSON.stringify({ pid: process.pid, url: value.url, token }), { mode: 0o600 });
  } else removeRuntime(value.file);
}

export function initializeMcpRuntime(app: Express, url: string, entry: string, command = process.execPath, requestHeaders: Record<string, string> = {}) {
  const settings = conf.get("settings", {});
  const currentMcp = settings.mcp && typeof settings.mcp === "object" && !Array.isArray(settings.mcp)
    ? settings.mcp as Record<string, unknown>
    : {};
  // 已有可用令牌就沿用。每次启动都轮换会抬高设置版本，打开中的页面再保存就会被 409 拒绝。
  const token = typeof currentMcp.token === "string" && currentMcp.token.length >= 32
    ? currentMcp.token
    : randomBytes(32).toString("hex");
  if (token !== currentMcp.token) {
    conf.set("settings", { ...settings, mcp: { ...currentMcp, token } });
    bumpSettingsRevision();
  }
  // ACT: 管理令牌在启动时生成并持久化，供独立 Server 的设置写接口与 MCP 管理 scope 使用；
  // 只读 token 已存在时不轮换，避免页面保存因设置版本变化被 409。
  getManagementToken();
  runtime = { app, appOrigin: new URL(url).origin, entry, command, requestHeaders: { ...requestHeaders } };
  return reloadMcpRuntime();
}

export function getAppRequestHeaders() {
  return { ...runtime?.requestHeaders };
}

export function stopMcpRuntime() {
  reloadQueue = reloadQueue.catch(() => {}).then(async () => {
    const current = runtime;
    runtime = undefined;
    removeRuntime(current?.file);
    await closeMcpServers();
    if (!current?.server) return;
    await new Promise<void>(resolve => {
      current.server!.close(() => resolve());
      for (const socket of current.sockets ?? []) socket.destroy();
    });
  });
  return reloadQueue;
}

export function reloadMcpRuntime() {
  // ACT: 设置保存和跨进程 watch 共用串行重载，避免同时抢端口；不重启宿主服务。
  reloadQueue = reloadQueue.catch(() => {}).then(async () => {
    const current = runtime;
    if (!current) return;
    const preferredPort = getMcpSettings().port;
    if (current.server && current.preferredPort === preferredPort && !current.error) return;
    const server = createServer((req, res) => {
      // 复用宿主协议和鉴权，但固定端口只暴露 MCP，不开放页面及管理接口。
      if (!/^\/mcp\/?(?:\?|$)/.test(req.url ?? "")) {
        res.writeHead(404).end();
        return;
      }
      current.app(req, res);
    });
    const sockets = new Set<Socket>();
    server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
    let file: string | undefined;
    try {
      // ACT: 单机多开最多尝试 32 个相邻端口；直接 listen，避免探测后端口被抢占。
      for (let port = preferredPort; port <= Math.min(preferredPort + 31, 65535); port++) {
        if (port === current.port) {
          current.preferredPort = preferredPort;
          current.error = undefined;
          return;
        }
        try {
          const listening = once(server, "listening");
          server.listen(port, "127.0.0.1");
          await listening;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
          throw error;
        }
        file = resolve(dirname(conf.path), `mcpRuntime${port}.json`);
        const next = { ...current, server, sockets, preferredPort, port, url: `http://127.0.0.1:${port}/mcp`, file, error: undefined };
        saveRuntime(next);
        runtime = next;
        server.unref();
        current.server?.close();
        for (const socket of current.sockets ?? []) socket.destroy();
        removeRuntime(current.file);
        return;
      }
      throw messageError(msg`MCP 端口 ${preferredPort}–${Math.min(preferredPort + 31, 65535)} 均已占用，请修改首选端口`);
    } catch (error) {
      server.close();
      removeRuntime(file);
      current.error = { cause: error, keepAddress: Boolean(current.url) };
      console.error("MCP 端口切换失败：", error);
    }
  });
  return reloadQueue;
}

export function getMcpRuntime() {
  const preferredPort = getMcpSettings().port;
  return {
    appOrigin: runtime?.appOrigin,
    endpoint: runtime?.url ?? null,
    preferredPort,
    port: runtime?.port ?? null,
    error: runtime?.error ? runtime.error.keepAddress
      ? t`MCP 端口切换失败，继续使用原地址：${translateError(runtime.error.cause)}`
      : t`MCP 端口切换失败：${translateError(runtime.error.cause)}` : null,
    stdio: runtime?.file && existsSync(runtime.entry)
      ? { command: runtime.command, args: [runtime.entry, "--runtime", runtime.file] }
      : null,
  };
}

conf.onDidChange("settings", (next, previous) => {
  if (JSON.stringify(next?.mcp) === JSON.stringify(previous?.mcp)) return;
  saveRuntime();
  void reloadMcpRuntime().catch(error => console.error("重载 MCP 失败：", error));
});

process.once("exit", () => removeRuntime(runtime?.file));

// ACT: exit 事件是同步的，等不了异步清理；Windows 下 stdio 子进程会孤儿化且不随父进程退出，
// 也不监听开发端口（bun run stop 清不掉）。收到终止信号时最多等 3 秒关闭 MCP 连接再退出。
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  const timer = setTimeout(() => process.exit(143), 3000);
  void closeMcpServers().catch(() => {}).finally(() => {
    clearTimeout(timer);
    process.exit(signal === "SIGINT" ? 130 : 143);
  });
});
