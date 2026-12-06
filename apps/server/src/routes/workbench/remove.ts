import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { readTask, removeTask } from "@/workbench/store";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";
import { isTaskRunning } from "@/workbench/scheduler";

export default Router().post("/", validateFields({ directory: z.string().min(1).max(4096), taskId: z.uuid() }), async (req, res) => {
  const directory = await resolveDirectory(req, req.body.directory as string);
  const taskId = req.body.taskId as string;
  try {
    await readTask(directory, taskId);
    // ACT: 只拦「这个任务」自己在跑的轮次；别的任务在跑不应该阻止删除空闲任务。
    if (isTaskRunning(directory, taskId)) throw Object.assign(new Error("该任务正在运行，请等待本轮结束后再删除"), { code: "BUSY" });
    await removeTask(directory, taskId);
    res.json(success());
  } catch (cause) { sendWorkbenchError(res, cause); }
});
