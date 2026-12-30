import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";

/**
 * ACT: 独立 Server 的管理 cookie 只能经本路由在可信来源校验后签发，获取 / 与 /index.html 不再注入；
 * 反代只代理 /api、页面由静态服务器托管时，浏览器通过这里用应用请求头换取同站 HttpOnly 管理会话。
 * 签发来源受 assertManagementIssuer 限制（可信本机页面或已认证反代），桌面/development 模式仍走 isAppRequest 回退。
 */
export default Router().get("/", (req, res) => {
  u.mcpControl.assertAppRequest(req);
  // ACT: 签发前校验来源，只有可信本机页面或已认证反代能换取管理 cookie；失败 403 交给统一错误处理。
  u.mcpControl.assertManagementIssuer(req);
  res.cookie("easyvideogenAdmin", u.mcpControl.getManagementToken(), {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    secure: req.secure,
  });
  res.set("Cache-Control", "no-store").json(success({ managementSession: true }));
});