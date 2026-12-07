import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";
import { runNow } from "@/workbench/scheduler";

export default Router().post("/", validateFields({ directory: z.string().min(1).max(4096), taskId: z.uuid() }), async (req, res) => {
  const directory = await resolveDirectory(req, req.body.directory as string);
  try {
    const runId = await runNow(directory, req.body.taskId as string);
    res.json(success({ runId }));
  } catch (cause) { sendWorkbenchError(res, cause); }
});
