import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success, error } from "@/lib/responseFormat";
import u from "@/utils";

/**
 * ACT: 有供应商句柄的任务只读查询入口。只按原句柄查询并结算事实，绝不转成新提交。
 * 无句柄的 unknown 明确拒绝，保持人工核对路径。
 */
const router = Router();
router.post("/attach-handle", validateFields({
  directory: z.string().min(1).max(4096),
  taskId: z.string().uuid(),
  providerJobId: z.string().trim().min(1).max(512),
}), async (req, res) => {
  const cwd = await u.workspace.resolveWorkspace(req, String(req.body.directory));
  const outcome = u.mediaTasks.attachMediaTaskProviderHandle(cwd, req.body.taskId, req.body.providerJobId);
  if (!outcome.ok) {
    res.status(outcome.status).json(error(outcome.message, { code: outcome.code }, outcome.status));
    return;
  }
  res.set("Cache-Control", "no-store").json(success({ attached: true }));
});

router.get("/", validateFields({
  directory: z.string().min(1).max(4096),
  id: z.string().uuid(),
}, "query"), async (req, res) => {
  const cwd = await u.workspace.resolveWorkspace(req, String(req.query.directory));
  const outcome = await u.mediaTasks.queryMediaTask(String(req.query.id), { workspace: cwd });
  if (!outcome.ok) {
    res.status(outcome.status).json(error(outcome.message, { code: outcome.code }, outcome.status));
    return;
  }
  res.set("Cache-Control", "no-store").json(success(outcome));
});

export default router;