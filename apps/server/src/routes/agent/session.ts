import { unlink } from "@easyvideogen/file";
import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

/**
 * ACT: 会话文件是工作区内部记录（.agent/sessions），公开的文件 API 一律拒绝修改；
 * 删除历史对话必须走本所有者入口，只接受单层安全文件名并删除对应会话文件。
 */
export default Router().delete("/", validateFields({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
}), async (req, res) => {
  const { directory, sessionFile } = req.body as { directory: string; sessionFile: string };
  const { path } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw Object.assign(new Error("对话不存在或已删除"), { status: 404, code: "ENOENT" });
    throw error;
  });
  res.set("Cache-Control", "no-store").json(success());
});