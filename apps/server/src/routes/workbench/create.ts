import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { createTask, taskSchema } from "@/workbench/store";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";
import { registerProject } from "@/workbench/registry";

export default Router().post("/", validateFields({ directory: z.string().min(1).max(4096), task: taskSchema }), async (req, res) => {
  const directory = await resolveDirectory(req, req.body.directory as string);
  try {
    // ACT: 创建即登记后台授权，nextRunAt = now（立即跑首轮）。
    await registerProject(directory);
    const task = await createTask(directory, req.body.task, new Date().toISOString());
    res.json(success(task));
  } catch (cause) { sendWorkbenchError(res, cause); }
});
