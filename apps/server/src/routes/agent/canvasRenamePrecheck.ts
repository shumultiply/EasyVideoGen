import { lstat } from "@easyvideogen/file";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { dirname, relative } from "node:path";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  previous: z.string().min(1).max(4096),
  target: z.string().min(1).max(4096),
  // ACT: Agent 发起改名时带上自己的会话文件；预检排除调用方自身，仍拒绝其它运行中会话。
  // 手工改名不带该字段，保持“任何运行中会话都拒绝”的原行为。
  sessionFile: z.string().min(1).max(4096).optional(),
});

// ACT: 画布改名/移动前的只读预检：目标位置必须可用，且没有运行中的 Agent 会话占用被改名画布的绑定。
// 目录改名时调用方把 target 传为目录目标根路径，逐个 previous 查各自会话，目标只校验根路径一次。
export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, previous, target, sessionFile } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  const source = await u.workspaceFile.resolveWorkspacePath(cwd, previous);
  const destination = await u.workspaceFile.resolveWorkspacePath(cwd, target, true);
  // ACT: 绑定路径统一用工作区相对路径并保留大小写，和 renameAgentCanvasBindings 的规范口径一致。
  const previousPath = normalizeCanvasPath(relative(cwd, source.path));
  const targetPath = normalizeCanvasPath(relative(cwd, destination.path));
  if (!previousPath || !targetPath) throw Object.assign(new Error("画布路径无效"), { status: 400, code: "AGENT_CANVAS_RENAME_PATH_INVALID" });
  const existing = await lstat(destination.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) throw Object.assign(new Error("目标位置已存在同名文件或文件夹，请换一个名称"), { status: 409, code: "AGENT_CANVAS_RENAME_TARGET_EXISTS" });
  const parent = await lstat(dirname(destination.path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!parent?.isDirectory()) throw Object.assign(new Error("目标所在目录不存在"), { status: 409, code: "AGENT_CANVAS_RENAME_TARGET_DIRECTORY_MISSING" });
  const sessions = await u.agent.listCanvasBindingSessions(cwd, previousPath);
  // ACT: 运行中的调用方自己持有绑定是正常状态（Agent 正在改自己绑定的画布），排除自身只拦其它会话。
  const blocking = sessionFile ? sessions.filter(session => session.sessionFile !== sessionFile) : sessions;
  if (blocking.some(session => session.running)) {
    throw Object.assign(new Error("有 Agent 会话正在使用该画布，暂时不能改名或移动，请先停止会话后重试"), {
      status: 409, code: "AGENT_CANVAS_RENAME_SESSION_BUSY", data: { code: "AGENT_CANVAS_RENAME_SESSION_BUSY", sessions: blocking },
    });
  }
  res.json(success({ sessions }));
});