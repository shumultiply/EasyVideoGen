import u from "@/utils";
import { redactSettings } from "@/utils/settingsRedaction";
import { Router } from "express";
import { success } from "@/lib/responseFormat";

const router = Router();

export default router.get("/", (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  const settings = u.conf.get("settings", {});
  if (u.cleanNodeMenuSettings(settings)) u.conf.set("settings", settings);
  const redacted = redactSettings(settings) as Record<string, unknown>;
  // ACT: MCP token 只还给本机页面，它需要真值握手和复制 HTTP 配置；远程访问保持脱敏，
  // 前端识别哨兵后不发起握手。已知上限：同机反向代理会把远程请求转成回环地址，此时无法区分，
  // 部署时不要用同机反代直接暴露设置接口。
  if (["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "")) {
    const mcp = settings.mcp as { token?: unknown } | undefined;
    const redactedMcp = redacted.mcp as { token?: unknown } | undefined;
    if (typeof mcp?.token === "string" && redactedMcp) redactedMcp.token = mcp.token;
  }
  res.json(success({ settings: redacted, revision: u.conf.get("settingsRevision", 0) }));
});
