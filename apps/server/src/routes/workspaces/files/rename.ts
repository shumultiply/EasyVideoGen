import { Router } from "express";
import { basename, dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "@easyvideogen/file";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { verifyBridgeApprovedRename } from "@/agent/runtime/bridgeOps";

const router = Router();

export default router.post("/", validateFields({
  directory: z.string().min(1).max(4096),
  path: z.string().max(4096),
  target: z.string().min(1).max(4096),
  // ACT: Agent 发起的改名必须带桥接操作身份；普通手动改名不带这些参数，保持原行为。
  opId: z.string().min(1).max(80).optional(),
  executorGeneration: z.number().int().min(1).optional(),
  sessionFile: z.string().min(1).max(4096).optional(),
}), async (req, res) => {
  const source = await u.workspaceFile.resolveWorkspaceFile(req, req.body.directory, req.body.path);
  const target = await u.workspaceFile.resolveWorkspacePath(source.directory, req.body.target, true);
  u.workspaceFile.protectWorkspaceRoot(source.directory, source.path);
  u.workspaceFile.protectWorkspaceRoot(target.directory, target.path);
  target.path = resolve(dirname(target.path), basename(resolve(source.directory, req.body.target)));
  // ACT: 改名两端都拒绝 .agent 内部记录（含以目录为单位的祖先/子树操作）。
  u.workspaceFile.assertPublicWorkspaceTree(source.directory, source.path);
  u.workspaceFile.assertPublicWorkspacePath(target.directory, target.path);
  const { opId, executorGeneration, sessionFile } = req.body as { opId?: string; executorGeneration?: number; sessionFile?: string };
  if (!!opId !== (executorGeneration !== undefined)) {
    throw Object.assign(new Error("桥接改名必须同时提供 opId 与 executorGeneration"), { status: 400, code: "AGENT_BRIDGE_IDENTITY_INCOMPLETE" });
  }
  const release = u.workspaceFile.lockWorkspaceFiles([source.path, target.path]);
  let revised: string | undefined;
  try {
    // ACT: 身份校验、来源基线比对与改名在同一把文件锁内完成；接管/撤销后旧执行端的改名会被拒。
    if (opId && executorGeneration !== undefined) {
      await verifyBridgeApprovedRename(source.directory, req.body.path, req.body.target, {
        opId, executorGeneration, ...(sessionFile ? { sessionFile } : {}),
      });
    }
    await u.workspaceFile.renameWorkspaceFile(source.path, target.path);
    // ACT: 回执登记本次写接口 revision（改名后目标文件真实字节的 sha256），前端不必再重读整份文件。
    revised = await readFile(target.path)
      .then(bytes => createHash("sha256").update(bytes).digest("hex"))
      .catch(error => {
        console.warn("[agent] 读取改名后文件版本失败：", error);
        return undefined;
      });
  }
  finally { release(); }
  res.json(success(revised ? { revised } : undefined));
});