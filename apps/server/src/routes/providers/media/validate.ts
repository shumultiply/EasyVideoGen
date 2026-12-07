import { Router } from "express";
import { z } from "zod";
import { parseTextProvider } from "@easyvideogen/providers";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const inputSchema = z.strictObject({
  source: z.string().min(1).max(2 * 1024 * 1024),
  // ACT: 文本与媒体共用同一校验入口，type 区分产物契约；缺省保持媒体侧旧调用行为。
  type: z.enum(["media", "text"]).default("media"),
});

export default Router().post("/", validateFields(inputSchema.shape), (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { source, type } = inputSchema.parse(req.body);
  if (type === "text") {
    try {
      res.set("Cache-Control", "no-store").json(success(parseTextProvider(source)));
    } catch (err) {
      throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { status: 400 });
    }
    return;
  }
  res.set("Cache-Control", "no-store").json(success(u.mediaProvider.validateMediaProviderSource(source)));
});
