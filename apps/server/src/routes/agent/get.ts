import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().get("/", validateFields({
  directory: z.string().min(1).max(4096), sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
  submissionId: z.string().min(1).max(128).optional(),
}, "query"), async (req, res) => {
  const { directory, sessionFile, submissionId } = req.query as { directory: string; sessionFile: string; submissionId?: string };
  const { directory: cwd, path } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  // ACT: 写端是否被占用随快照返回，只读跟随据此判断原窗口是否已退出、能否接回实时流。
  const session = await u.agent.getAgentSession(cwd, path);
  // ACT: 可按 submissionId 查询持久受理回执；客户端重试以此判定“已接收”，不能靠 runId/文本猜。
  // ACT: 明确区分已受理/未受理/状态不明；状态不明时客户端只能再查回执，不能重发。
  const submissionState = submissionId ? await u.agent.readSubmissionAcceptance(cwd, sessionFile, submissionId) : undefined;
  const submissionAccepted = submissionState === undefined ? undefined : submissionState === "accepted";
  res.set("Cache-Control", "no-store").json(success({
    ...session,
    streamBusy: u.agent.isAgentStreamBusy(cwd, sessionFile),
    ...(submissionAccepted !== undefined ? { submissionAccepted, submissionState } : {}),
  }));
});
