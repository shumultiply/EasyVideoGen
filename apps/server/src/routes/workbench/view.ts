import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import { readState, readTask } from "@/workbench/store";
import { latestRunFile, readEvidenceFile, readReport, resolveDirectory, sendWorkbenchError } from "@/workbench/http";
import { registerProject } from "@/workbench/registry";
import { isBusy } from "@/workbench/scheduler";

export default Router().get("/", validateFields({ directory: z.string().min(1).max(4096), taskId: z.uuid() }, "query"), async (req, res) => {
  const directory = await resolveDirectory(req, req.query.directory as string);
  const taskId = req.query.taskId as string;
  try {
    const [task, state] = await Promise.all([readTask(directory, taskId), readState(directory, taskId)]);
    // ACT: 「最近一次运行」与「最近一份报告」是两个指针，不能混用：
    // 本轮失败时 latestPublishedRunId 仍指向上一次成功，用它会掩盖本轮的真实错误。
    const run = await latestRunFile(directory, taskId);
    const latestRunId = state.currentRunId ?? run?.id ?? null;
    res.set("Cache-Control", "no-store").json(success({
      task,
      state,
      report: await readReport(directory, taskId, state.latestPublishedRunId) ?? "",
      reportRunId: state.latestPublishedRunId,
      evidence: await readEvidenceFile(directory, taskId, latestRunId) ?? null,
      run: run ?? null,
      busy: isBusy(),
    }));
  } catch (cause) { sendWorkbenchError(res, cause); }
});
