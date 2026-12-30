import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { eliminateAlternativeBranch } from "@/agent/alternatives";

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  manifestPath: z.string().min(1).max(4096),
  branchId: z.string().trim().min(1).max(256),
  reason: z.string().trim().min(8).max(1000),
  evidence: z.array(z.string().trim().min(1).max(4096)).min(1).max(10),
}), async (req, res) => {
  const { directory, manifestPath, branchId, reason, evidence } = req.body as { directory: string; manifestPath: string; branchId: string; reason: string; evidence: string[] };
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 只有质量太差才淘汰；必须记录可复核原因与证据。分支目录/时间轴/成片不删除，其他分支不受影响。
  const manifest = await eliminateAlternativeBranch(cwd, { manifestPath, branchId, reason, evidence });
  res.set("Cache-Control", "no-store").json(success({ manifest }));
});