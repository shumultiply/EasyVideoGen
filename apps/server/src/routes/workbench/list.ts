import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { listTasks } from "@/workbench/store";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";
import { registerProject } from "@/workbench/registry";
import { isBusy } from "@/workbench/scheduler";

export default Router().get("/", validateFields({ directory: z.string().min(1).max(4096) }, "query"), async (req, res) => {
  const directory = await resolveDirectory(req, req.query.directory as string);
  try {
    // ACT: 打开工作台本身就是一次授权动作（目录已经过 resolveWorkspace），
    // 文档承诺「移动项目后打开工作台即可重新授权」依赖这里登记，不能只靠创建任务。
    await registerProject(directory);
    res.set("Cache-Control", "no-store").json(success({ directory, tasks: await listTasks(directory), busy: isBusy() }));
  } catch (cause) { sendWorkbenchError(res, cause); }
});
