import { lstat, readdir } from "@easyvideogen/file";
import { join, relative, sep } from "node:path";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();

export default router.get("/", validateFields({ directory: z.string().min(1).max(4096), path: z.string().max(4096).optional() }, "query"), async (req, res) => {
  // ACT: 列举允许目标目录尚不存在（下方 readdir 按空目录降级）；只读侧仍然要拒绝 .agent 子树。
  const { directory, path } = await u.workspaceFile.resolveWorkspaceFile(req, req.query.directory as string, (req.query.path as string | undefined) ?? "", false, true);
  u.workspaceFile.assertPublicWorkspacePath(directory, path);
  // ACT: 角色/风格等可选资产目录尚未创建时按空目录返回，面板首次打开不再把 ENOENT 当成失败。
  const entries = await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  // ACT: 只在工作区根过滤内部记录目录；子目录仍由上面的守卫拒绝进入。
  const visible = relative(directory, path) === "" ? entries.filter(entry => entry.name.toLowerCase() !== u.workspaceFile.internalWorkspaceDirectory) : entries;
  // ACT: 列举附带文件版本（size+mtimeMs），前端按版本缓存资产哈希；同路径换内容必须能被发现，
  // 不能再只按 path 命中旧哈希。目录不带版本字段。
  const items = await Promise.all(visible.filter(entry => entry.isFile() || entry.isDirectory()).map(async entry => {
    const base = { name: entry.name, path: relative(directory, join(path, entry.name)).split(sep).join("/"), type: entry.isDirectory() ? "directory" as const : "file" as const };
    if (!entry.isFile()) return base;
    const info = await lstat(join(path, entry.name)).catch(() => undefined);
    return info ? { ...base, size: info.size, mtimeMs: info.mtimeMs } : base;
  }));
  res.set("Cache-Control", "no-store").json(success({
    directory,
    empty: visible.length === 0,
    entries: items.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true })),
  }));
});
