import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().post("/", validateFields({
  id: z.string().min(1).max(64),
  directory: z.string().min(1).max(4096),
}), async (req, res) => {
  const root = await u.workspace.resolveWorkspace(req, req.body.directory);
  // ACT: 导入是深拷贝：新 id、新文件路径，之后删除或修改全局库条目不影响已导入副本。
  res.json(success(await u.library.importToWorkspace(root, req.body.id)));
});
