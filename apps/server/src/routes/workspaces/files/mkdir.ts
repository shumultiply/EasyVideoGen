import { mkdir } from "@easyvideogen/file";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();

export default router.post("/", validateFields({ directory: z.string().min(1).max(4096), path: z.string().max(4096) }), async (req, res) => {
  const { directory, path } = await u.workspaceFile.resolveWorkspaceFile(req, req.body.directory, req.body.path, false, true);
  u.workspaceFile.protectWorkspaceRoot(directory, path);
  // ACT: 不允许通过公开接口创建 .agent 内部记录目录。
  u.workspaceFile.assertPublicWorkspacePath(directory, path);
  const release = u.workspaceFile.lockWorkspaceFiles([path]);
  try { await mkdir(path); }
  finally { release(); }
  res.json(success());
});
