import { Router } from "express";
import u from "@/utils";

export default Router().get("/", (req, res) => {
  // ACT: 原生 EventSource 无自定义请求头；仅此只读通知流使用同源校验。
  u.mcpControl.getAppOrigin(req);
  const workspace = typeof req.query.workspace === "string" ? req.query.workspace.replace(/[\\/]+$/, "") : "";
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  res.write(": connected\n\n");
  const write = (event: unknown) => {
    const workspaceName = (event as { workspace?: string }).workspace?.replace(/[\\/]+$/, "");
    if (workspace && workspaceName !== workspace) return;
    if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  const unsubscribeStarted = u.mediaTasks.onMediaTaskStarted(write);
  const unsubscribeSettled = u.mediaTasks.onMediaTaskSettled(write);
  // ACT: 守卫对齐 routes/ai/generate.ts；对已销毁/已结束的响应写入会产生无监听者的异步 error 打崩进程。
  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write(": keepalive\n\n");
  }, 20000);
  res.on("error", () => res.destroy());
  const socket = req.socket;
  const close = () => {
    clearInterval(heartbeat);
    unsubscribeStarted();
    unsubscribeSettled();
    res.off("close", close);
    socket.off("close", close);
  };
  res.once("close", close);
  socket.once("close", close);
});
