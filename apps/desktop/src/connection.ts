import express from "express";
import { once } from "node:events";
import type { AddressInfo, Socket } from "node:net";
import { initializeMcpRuntime, stopMcpRuntime } from "@easyvideogen/server/mcp";
import { languageRequest, translateError, translateMessage } from "@easyvideogen/server/i18n";

export default async function createDesktopConnection(app: express.Express, mcpEntry: string) {
  const gateway = express();
  gateway.use(languageRequest);
  let origin = "";
  gateway.use((req, res, next) => {
    const localSocket = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
    const source = req.get("origin");
    const referer = req.get("referer");
    if (!localSocket || `http://${req.get("host")}` !== origin ||
      source !== undefined && source !== origin || referer !== undefined && !referer.startsWith(`${origin}/`)) {
      return void res.sendStatus(403);
    }
    res.set("Cache-Control", "no-store");
    if (req.method === "GET" && req.path === "/") {
      const target = new URL(req.originalUrl, origin);
      target.searchParams.set("desktop", "1");
      if (`${target.pathname}${target.search}` !== req.originalUrl) return void res.redirect(`${target.pathname}${target.search}`);
    }
    next();
  });
  gateway.use(app);
  gateway.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    res.status(500).json({ message: error instanceof Error ? translateError(error) : translateMessage("桌面服务请求失败") });
  });
  const server = gateway.listen(0, "127.0.0.1");
  const sockets = new Set<Socket>();
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
  await initializeMcpRuntime(app, origin, mcpEntry);
  return {
    get port() { return port; },
    async close() {
      await stopMcpRuntime();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        // Bun 的 closeAllConnections 未可靠关闭 SSE，显式释放页面的全部连接。
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
