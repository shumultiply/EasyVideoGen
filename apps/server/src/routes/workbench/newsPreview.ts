import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";
import { exportNewsPreview } from "@/workbench/newsPreview";

// ACT: 只有人工批准的两句已核旁白才进入真实导出；来源失效/撤权在登记任务前拒绝，且不产生成片或回执。
export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  taskId: z.uuid(),
  candidateIds: z.array(z.string().min(1).max(512)).min(1).max(8),
}), async (req, res) => {
  const directory = await resolveDirectory(req, req.body.directory as string);
  try {
    const result = await exportNewsPreview({
      directory,
      taskId: req.body.taskId as string,
      candidateIds: req.body.candidateIds as string[],
    });
    res.set("Cache-Control", "no-store").json(success(result));
  } catch (cause) {
    sendWorkbenchError(res, cause);
  }
});
