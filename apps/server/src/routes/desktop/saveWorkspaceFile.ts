import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();

export default router.post("/", validateFields({
  token: z.string().uuid(),
  directory: z.string().min(1).max(4096),
  path: z.string().min(1).max(4096),
}), async (req, res) => {
  const { path } = await u.workspaceFile.resolveWorkspaceFile(req, req.body.directory, req.body.path, false, true);
  const saved = await u.desktop.getDesktopRuntime(req).saveWorkspaceFile(req.body.token, path);
  res.json(success({ saved }));
});
