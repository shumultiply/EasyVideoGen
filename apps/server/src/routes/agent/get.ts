import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().get("/", validateFields({
  directory: z.string().min(1).max(4096), sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
}, "query"), async (req, res) => {
  const { directory, sessionFile } = req.query as { directory: string; sessionFile: string };
  const { directory: cwd, path } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  // ACT: 写端是否被占用随快照返回，只读跟随据此判断原窗口是否已退出、能否接回实时流。
  const session = await u.agent.getAgentSession(cwd, path);
  res.set("Cache-Control", "no-store").json(success({ ...session, streamBusy: u.agent.isAgentStreamBusy(cwd, sessionFile) }));
});
