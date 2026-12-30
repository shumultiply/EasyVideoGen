import { Router } from "express";
import { z } from "zod";
import { claimOwnerEpoch } from "@/agent/runtime/bridgeOps";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import u from "@/utils";

// ACT: 既有 /api/agent/takeover 是流接管，且 Express 路由默认大小写不敏感、文件系统也不区分
// takeOver.ts 与 takeover.ts，因此接管代次单独用 ownerEpoch 路径，不复用同名。
const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  target: z.object({
    canvasPath: z.string().min(1).max(4096),
    objectId: z.string().min(1).max(256).optional(),
  }),
  expectedOwnerEpoch: z.number().int().nonnegative(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, target, expectedOwnerEpoch } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  const claim = await claimOwnerEpoch(cwd, target, expectedOwnerEpoch);
  if (!claim.raised) {
    res.status(409).json(error("这个目标已被人工接管，请刷新后再试", { ownerEpoch: claim.ownerEpoch }, 409));
    return;
  }
  res.status(200).json(success({ ownerEpoch: claim.ownerEpoch }));
});
