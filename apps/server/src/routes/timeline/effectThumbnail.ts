import { Router } from "express";
import { z } from "zod";
import { locateClip } from "@easyvideogen/node-shared/timeline";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { readEffectThumbnail } from "@/utils/media/effectThumbnail";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";

const timeoutMs = 20_000;

const effectParamsSchema = z.record(
  z.string().max(64),
  z.union([z.number(), z.string().max(256), z.boolean()]),
);

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  canvasPath: z.string().min(1).max(4096),
  clipId: z.string().min(1).max(256),
  effectId: z.string().min(1).max(64),
  params: effectParamsSchema.optional(),
  atSeconds: z.number().finite().min(0).max(3600).optional(),
});

// ACT: 缩略图是只读派生结果，POST 只因为参数较多；不写工作区，响应禁止缓存，重复请求靠进程内 LRU 命中。
export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, canvasPath, clipId, effectId, params, atSeconds } = inputSchema.parse(req.body);
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 画布路径只作为快照归属 key，仍按工作区路径规则校验，越界与符号链接一律拒绝。
  await resolveWorkspacePath(cwd, canvasPath, true);
  const snapshot = await readTimelineSnapshot(cwd, canvasPath);
  if (snapshot.status === "missing") {
    throw Object.assign(new Error("当前画布还没有已保存的时间轴，无法生成效果预览；请先保存时间轴后重试"), { status: 404, code: "TIMELINE_SNAPSHOT_MISSING" });
  }
  if (snapshot.status === "readOnly") {
    throw Object.assign(new Error("时间轴工程来自更新版本，当前客户端不能生成效果预览；请升级后重试"), { status: 409, code: "TIMELINE_EXPORT_READ_ONLY" });
  }
  const found = locateClip(snapshot.timeline, clipId);
  if (!found) {
    throw Object.assign(new Error("时间轴上找不到这个片段，可能已被删除；请刷新画布后重试"), { status: 404, code: "TIMELINE_CLIP_NOT_FOUND" });
  }
  // ACT: 客户端断开或超时要能中止 FFmpeg 抽帧，避免把子进程留在后台。
  const controller = new AbortController();
  const cancel = () => { if (!res.writableFinished) controller.abort(new Error("效果预览已取消")); };
  res.once("close", cancel);
  req.once("aborted", cancel);
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const thumbnail = await readEffectThumbnail(cwd, {
      assetPath: found.clip.assetRef.path ?? "",
      clip: found.clip,
      effectId,
      ...(params ? { params } : {}),
      ...(atSeconds !== undefined ? { atSeconds } : {}),
    }, AbortSignal.any([controller.signal, timeout]));
    res.set("Cache-Control", "no-store").json(success(thumbnail));
  } catch (error) {
    if (controller.signal.aborted) return;
    if (timeout.aborted) throw Object.assign(new Error("生成效果预览超时，请稍后重试"), { status: 504 });
    throw error;
  } finally {
    res.off("close", cancel);
    req.off("aborted", cancel);
  }
});
