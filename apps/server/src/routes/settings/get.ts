import u from "@/utils";
import { redactSettings } from "@/utils/settingsRedaction";
import { getRuntimePlatform } from "@/lib/platform";
import { Router } from "express";
import { success } from "@/lib/responseFormat";

const router = Router();

const loopbackAddresses = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

export default router.get("/", (req, res) => {
  // ACT: 敏感读取必须先确认管理主体；独立 Server 模式只认页面注入的管理凭证，
  // 不再仅凭回环 socket 地址就把 MCP/A2A 管理令牌明文返回（同机反代会把远程请求转成回环）。
  u.mcpControl.assertManagementRequest(req);
  res.set("Cache-Control", "no-store");
  const settings = u.conf.get("settings", {});
  if (u.cleanNodeMenuSettings(settings)) u.conf.set("settings", settings);
  const redacted = redactSettings(settings) as Record<string, unknown>;
  // ACT: MCP 令牌只还给已认证的管理页面：独立 Server 走管理凭证；桌面模式保持原有本机回环判断。
  // 管理令牌同样只在本机页面可见，供用户配置带安装/设置权限的 MCP 客户端。
  const privileged = !getRuntimePlatform().desktop || loopbackAddresses.includes(req.socket.remoteAddress ?? "");
  if (privileged) {
    const mcp = settings.mcp as { token?: unknown; managementToken?: unknown } | undefined;
    const redactedMcp = redacted.mcp as { token?: unknown; managementToken?: unknown } | undefined;
    if (redactedMcp) {
      if (typeof mcp?.token === "string") redactedMcp.token = mcp.token;
      if (typeof mcp?.managementToken === "string" && mcp.managementToken.length >= 32) redactedMcp.managementToken = mcp.managementToken;
    }
  }
  res.json(success({ settings: redacted, revision: u.conf.get("settingsRevision", 0) }));
});
