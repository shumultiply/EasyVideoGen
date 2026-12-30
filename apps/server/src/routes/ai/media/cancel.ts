import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success, error } from "@/lib/responseFormat";
import u from "@/utils";

export default Router().post("/", validateFields({
  id: z.uuid().optional(),
  onlyUnsubmitted: z.boolean().optional(),
  // ACT: 节点停止/删节点可能还不知道 taskId；按批次或节点落盘目录撤回尚未发往供应商的排队任务。
  directory: z.string().min(1).max(4096).optional(),
  batchId: z.uuid().optional(),
  outputDirectories: z.array(z.string().min(1).max(4096)).min(1).max(50).optional(),
}), async (req, res) => {
  const { id, onlyUnsubmitted, directory, batchId, outputDirectories } = req.body as {
    id?: string;
    onlyUnsubmitted?: boolean;
    directory?: string;
    batchId?: string;
    outputDirectories?: string[];
  };
  if (id) {
    if (!u.mediaTasks.cancelMediaTask(id, { onlyUnsubmitted: onlyUnsubmitted === true })) {
      res.status(404).json(error("任务不存在、已结束或已提交供应商，不能只取消本地排队", [], 404));
      return;
    }
    res.json(success({ id, canceled: [id] }));
    return;
  }
  if (!directory || (!batchId && !outputDirectories?.length)) {
    res.status(400).json(error("缺少任务 id，或按批次/节点撤回所需的 directory 与 batchId/outputDirectories", [], 400));
    return;
  }
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 批次停止先落 tombstone 再撤回当前排队任务；已提交供应商的任务保留给供应商终态。
  const canceled = batchId
    ? u.mediaTasks.cancelMediaTaskBatch(cwd, batchId)
    : u.mediaTasks.cancelUnsubmittedMediaTasks(cwd, { outputDirectories });
  res.json(success({ ...(batchId ? { batchId } : {}), canceled }));
});