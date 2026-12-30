import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { getRuntimePlatform } from "@/lib/platform";

/**
 * ACT: 管理令牌只由服务端生成，设置保存接口会保留旧值，因此显式轮换必须走独立接口。
 * 桌面/development 模式的管理请求靠应用请求头，无需 cookie；独立 Server 的 cookie 绑定旧令牌，
 * 轮换后当场重签，当前页面会话才保持有效。
 * 明文只出现在本次确认轮换的响应体（no-store），不进 URL、日志或页面持久化存储。
 */
export default Router().post("/", (req, res) => {
  u.mcpControl.assertManagementRequest(req);
  const managementToken = u.mcpControl.rotateManagementToken();
  if (!getRuntimePlatform().desktop) {
    res.cookie("easyvideogenAdmin", managementToken, {
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: req.secure,
    });
  }
  // ACT: 审计只记动作不记明文；旧令牌已随写入失效，已连接的控制命令在下一次连接时需重新携带新令牌。
  console.info("[mcp] 管理令牌已轮换，已连接的 MCP 控制客户端已断开");
  res.set("Cache-Control", "no-store").json(success({ managementToken }));
});
