import { Router } from "express";
import { z } from "zod";
import { imageGenerationSchema, videoGenerationSchema } from "@easyvideogen/tool-media-generation/runtime";
import { validateFields } from "@/lib/middleware";
import { success, error } from "@/lib/responseFormat";
import { translateMessage, validationOptions } from "@/lib/i18n";
import { resolveWorkspaceTargetGenerationNode } from "@/agent/tools/generationTarget";
import u from "@/utils";

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096).optional(), mediaType: z.enum(["image", "video"]),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { directory, mediaType, ...request } = req.body;
  const schema = (mediaType === "image" ? imageGenerationSchema : videoGenerationSchema).extend({ prompt: z.string().trim().max(100000) });
  const parsed = schema.safeParse(request, validationOptions());
  if (!parsed.success) {
    res.status(400).json(error("参数错误", parsed.error.issues.map(issue => ({ ...issue, message: translateMessage(issue.message) })), 400));
    return;
  }
  const controller = new AbortController();
  const close = () => controller.abort();
  res.once("close", close);
  req.once("aborted", close);
  req.socket.once("close", close);
  try {
    const cwd = directory ? await u.workspace.resolveWorkspace(req, directory) : undefined;
    if (parsed.data.targetNodeId) {
      if (!cwd) throw Object.assign(new Error(`无法校验 targetNodeId ${parsed.data.targetNodeId}：当前请求未指定工作区`), { status: 400, code: "GENERATION_TARGET_INVALID" });
      try {
        await resolveWorkspaceTargetGenerationNode(cwd, mediaType, parsed.data);
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 400, code: "GENERATION_TARGET_INVALID" });
      }
    }
    const price = await u.mediaGeneration.getMediaPrice(cwd, mediaType, parsed.data, controller.signal);
    if (!res.destroyed) res.set("Cache-Control", "no-store").json(success(price));
  } catch (err) {
    if (!controller.signal.aborted) throw err;
  } finally {
    res.off("close", close);
    req.off("aborted", close);
    req.socket.off("close", close);
  }
});
