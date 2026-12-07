import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { taskSchema, transactTask, WorkbenchError } from "@/workbench/store";
import { resolveDirectory, sendWorkbenchError } from "@/workbench/http";
import { isTaskRunning } from "@/workbench/scheduler";

const patchSchema = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  targets: taskSchema.shape.targets.optional(),
  schedule: taskSchema.shape.schedule.optional(),
  model: taskSchema.shape.model.optional(),
});

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096), taskId: z.uuid(), patch: patchSchema, version: z.number().int().min(0),
}), async (req, res) => {
  const directory = await resolveDirectory(req, req.body.directory as string);
  const { taskId, patch, version } = req.body as { taskId: string; patch: z.infer<typeof patchSchema>; version: number };
  try {
    // ACT: 版本比较、任务写入和版本递增在同一任务级临界区内完成；
    // 之前分属三次独立操作，并发的同版本请求会全部成功，后写者覆盖先写者。
    const committed = await transactTask(directory, taskId, async ({ task, state }) => {
      if (state.version !== version) throw new WorkbenchError("任务状态已被修改，请刷新后重试", "ESTALE");
      const targetsChanged = patch.targets !== undefined && JSON.stringify(patch.targets) !== JSON.stringify(task.targets);
      // 运行中不允许改目标：暂停 → 修改 → 恢复，下一轮生效。
      if (targetsChanged && isTaskRunning(directory, taskId)) {
        throw new WorkbenchError("任务正在运行，请先暂停后再修改监控目标", "BUSY");
      }
      return { task: { ...task, ...patch }, state, result: undefined };
    });
    if (!committed) throw new WorkbenchError("任务不存在", "NOT_FOUND");
    res.json(success({ task: committed.task, state: committed.state }));
  } catch (cause) { sendWorkbenchError(res, cause); }
});