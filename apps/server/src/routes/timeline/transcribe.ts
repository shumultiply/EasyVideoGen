import { Router } from "express";
import { z } from "zod";
import { locateClip } from "@easyvideogen/node-shared/timeline";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { getTranscriptForMedia, mapTranscriptToClipWindow, timelineSubtitleProvider } from "@/utils/media/transcript";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  canvasPath: z.string().min(1).max(4096),
  clipId: z.string().min(1).max(256),
  language: z.string().trim().min(1).max(64).optional(),
  providerId: z.string().trim().min(1).max(128).optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, canvasPath, clipId, language, providerId } = inputSchema.parse(req.body);
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 画布路径只作为快照归属 key，仍按工作区路径规则校验，越界、非法字符与符号链接一律拒绝。
  await resolveWorkspacePath(cwd, canvasPath, true);
  const snapshot = await readTimelineSnapshot(cwd, canvasPath);
  if (snapshot.status === "missing") {
    throw Object.assign(new Error("当前画布还没有已保存的时间轴，无法生成字幕；请先保存时间轴后重试"), { status: 404, code: "TIMELINE_SNAPSHOT_MISSING" });
  }
  if (snapshot.status === "readOnly") {
    throw Object.assign(new Error("时间轴工程来自更新版本，当前客户端不能生成字幕；请升级后重试"), { status: 409, code: "TIMELINE_EXPORT_READ_ONLY" });
  }
  const found = locateClip(snapshot.timeline, clipId);
  if (!found) throw Object.assign(new Error("时间轴上找不到这个片段，可能已被删除；请刷新画布后重试"), { status: 404, code: "TIMELINE_CLIP_NOT_FOUND" });
  const assetPath = found.clip.assetRef.path?.trim();
  if ((found.clip.assetRef.kind !== "video" && found.clip.assetRef.kind !== "audio") || !assetPath) {
    throw Object.assign(new Error("这个片段没有可转写的音频：请选择带声音的视频或音频片段，或改用画布上已有的字幕"), { status: 422, code: "TRANSCRIBE_ASSET_UNSUPPORTED" });
  }
  const transcript = await getTranscriptForMedia(cwd, assetPath, {
    canvasPath,
    ...(language ? { language } : {}),
    ...(providerId ? { providerId } : {}),
  });
  const timeBasis = transcript.providerId === timelineSubtitleProvider.id ? "timeline" : "source";
  const mapped = mapTranscriptToClipWindow(transcript.segments, found.clip, timeBasis);
  const data = {
    clipId,
    providerId: transcript.providerId,
    ...(transcript.language ? { language: transcript.language } : {}),
    segments: mapped.segments,
    text: mapped.text,
    fallback: transcript.fallback,
    attempts: transcript.attempts,
    mappedToTimeline: true,
    clipWindow: mapped.clipWindow,
  };
  if (!mapped.segments.length) {
    res.json(success(data, "该片段窗口内没有识别到台词"));
    return;
  }
  res.json(success(data));
});
