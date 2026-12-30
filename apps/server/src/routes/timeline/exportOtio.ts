import { Router } from "express";
import { z } from "zod";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, writeAtomic } from "@easyvideogen/file";
import { exportTimelineToOtio } from "@easyvideogen/node-shared/timeline";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  canvasPath: z.string().min(1).max(4096),
  expectedTimelineRevision: z.string().min(1).max(4096).optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, canvasPath, expectedTimelineRevision } = inputSchema.parse(req.body);
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  const snapshot = await readTimelineSnapshot(cwd, canvasPath);
  if (snapshot.status === "missing") throw Object.assign(new Error("当前画布还没有时间轴快照，无法导出 OTIO"), { status: 404, code: "TIMELINE_SNAPSHOT_MISSING" });
  if (snapshot.status === "readOnly") throw Object.assign(new Error("时间轴工程来自更新版本，当前客户端不能导出；请升级后重试"), { status: 409, code: "TIMELINE_EXPORT_READ_ONLY" });
  if (snapshot.status !== "loaded") throw Object.assign(new Error("时间轴快照无效，无法导出 OTIO"), { status: 409, code: "TIMELINE_SNAPSHOT_INVALID" });
  if (expectedTimelineRevision && expectedTimelineRevision !== snapshot.revision) {
    throw Object.assign(new Error("时间轴在确认导出后已变化，请重新确认后再导出"), { status: 409, code: "EXPORT_TIMELINE_CHANGED" });
  }
  const safeName = (snapshot.timeline.name ?? snapshot.timeline.id ?? "timeline").replace(/[\\/:*?"<>|\s]+/g, "-").slice(0, 64) || "timeline";
  // ACT: 文件名带随机后缀，避免同一毫秒内两次导出互相覆盖。
  const relativePath = `assets/timeline/${safeName}-${Date.now()}-${randomUUID().slice(0, 8)}.otio`;
  // ACT: 先按工作区路径规则解析目标（拒绝符号链接与越界路径），再以排他方式新建。
  const target = await resolveWorkspacePath(cwd, relativePath, true);
  const exported = exportTimelineToOtio(snapshot.timeline, { canvasPath, otioFilePath: relativePath });
  await mkdir(dirname(target.path), { recursive: true });
  await writeAtomic(target.path, `${JSON.stringify(exported.otio, null, 2)}\n`, { exclusive: true, mode: 0o600 });
  res.json(success({
    path: relativePath,
    clipCount: exported.clipCount,
    markerCount: exported.markerCount,
    warnings: exported.warnings,
    timelineRevision: snapshot.revision,
  }));
});
