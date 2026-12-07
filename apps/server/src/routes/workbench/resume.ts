import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { readTask, syncIndexEntry, updateTask } from "@/workbench/store";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";

export default Router().post("/", validateFields({ directory: z.string().min(1).max(4096), taskId: z.uuid() }), async (req, res) => {
  const directory = await resolveDirectory(req, req.body.directory as string);
  const taskId = req.body.taskId as string;
  try {
    const current = await readTask(directory, taskId);
    if (current.enabled) throw Object.assign(new Error("任务未暂停"), { status: 409, code: "NOT_PAUSED" });
    if (current.schedule.deadline !== null && Date.parse(current.schedule.deadline) <= Date.now()) {
      throw Object.assign(new Error("任务已过截止时间，无法恢复"), { status: 409, code: "FINISHED" });
    }
    const task = await updateTask(directory, taskId, value => ({ ...value, enabled: true }));
    await syncIndexEntry(directory, task);
    // 恢复后立即到点：nextRunAt 到期即跑，不额外等待一个周期。
    res.json(success(task));
  } catch (cause) { sendWorkbenchError(res, cause); }
});
