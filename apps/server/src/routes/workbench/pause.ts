import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { syncIndexEntry, updateTask } from "@/workbench/store";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";
import { abortTask } from "@/workbench/scheduler";

export default Router().post("/", validateFields({ directory: z.string().min(1).max(4096), taskId: z.uuid() }), async (req, res) => {
  const directory = await resolveDirectory(req, req.body.directory as string);
  try {
    // ACT: 暂停同时取消正在进行的采集/模型调用；busy 由被取消轮次收尾释放，界面随后可立即恢复或删除。
    const task = await updateTask(directory, req.body.taskId as string, current => ({ ...current, enabled: false }));
    await syncIndexEntry(directory, task);
    abortTask(directory, task.id, "任务已暂停，已取消正在进行的轮次");
    res.json(success(task));
  } catch (cause) { sendWorkbenchError(res, cause); }
});
