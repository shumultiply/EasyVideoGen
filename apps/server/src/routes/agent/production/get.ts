import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { readProductionProgress } from "@/agent/runtime/productionState";

export default Router().get("/", validateFields({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
  canvasPath: z.string().min(1).max(4096).optional(),
  branchId: z.string().trim().min(1).max(256).optional(),
}, "query"), async (req, res) => {
  const { directory, sessionFile, canvasPath, branchId } = req.query as {
    directory: string; sessionFile: string; canvasPath?: string; branchId?: string;
  };
  const { directory: cwd } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  // ACT: 只读服务端制作记录（文件持久化，不依赖内存/窗口）；所有窗口关闭后仍能查回同一份进度。
  const production = await readProductionProgress(cwd, sessionFile, {
    ...(canvasPath ? { canvasPath } : {}),
    ...(branchId ? { branchId } : {}),
  });
  res.set("Cache-Control", "no-store").json(success(production ?? null));
});
