import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success, error } from "@/lib/responseFormat";
import u from "@/utils";

const assetSchema = z.object({
  path: z.string().min(1).max(4096),
  mediaType: z.enum(["image", "video", "audio"]),
});

export default Router().post("/", validateFields({
  taskId: z.string().uuid(),
  assets: z.array(assetSchema).max(64).optional(),
  // 落地前为 no-op：任务表没有价格列，仅接收不落库。
  chargedPrice: z.number().finite().nonnegative().optional(),
  currency: z.string().min(1).max(16).optional(),
  absent: z.boolean().optional(),
}), async (req, res) => {
  const outcome = await u.mediaTasks.collectMediaTask(req.body);
  if ("error" in outcome) {
    res.status(outcome.error.status).json(error(outcome.error.message, { code: outcome.error.code }, outcome.error.status));
    return;
  }
  res.json(success(outcome.result));
});