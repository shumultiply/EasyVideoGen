import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { syncIndexEntry, updateTask } from "@/workbench/store";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";

export default Router().post("/", validateFields({ directory: z.string().min(1).max(4096), taskId: z.uuid() }), async (req, res) => {
  const directory = await resolveDirectory(req, req.body.directory as string);
  try {
    // ACT: 暂停只改用户意图；正在跑的轮次跑完再停，不被中断。
    const task = await updateTask(directory, req.body.taskId as string, current => ({ ...current, enabled: false }));
    await syncIndexEntry(directory, task);
    res.json(success(task));
  } catch (cause) { sendWorkbenchError(res, cause); }
});
