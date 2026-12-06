import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { getRuntimePlatform } from "@/lib/platform";

const router = Router();

export default router.get("/", async (req, res) => {
  const canManage = u.workspace.isLocalWorkspaceRequest(req);
  const tools = (await u.plugins.listTools()).map(tool => ({ ...tool, builtin: req.app.locals.builtinPlugins.tool.has(tool.name) }));
  // ACT: 浏览器工具插件存在不代表宿主能执行，Web 端据此降级为无浏览生成。
  const platform = getRuntimePlatform();
  res.json(success({ tools: canManage ? tools : tools.map(tool => ({ ...tool, config: {} })), canManage, browserSupported: platform.desktop || platform.development }));
});
