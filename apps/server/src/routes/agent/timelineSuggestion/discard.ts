import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import u from "@/utils";
import { discardTimelineSuggestion } from "@/agent/runtime/timelineSuggestions";

const inputSchema = z.object({
  suggestionId: z.string().trim().min(1).max(128),
});

// ACT: 只清理服务端进程内建议账本，不读写工作区文件；页面拒绝建议后调用。
// ACT: 幂等成功——建议可能已过期/被 apply 作废，重复清理不算错误，页面也无需重试。
export default Router().post("/", validateFields(inputSchema.shape), (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { suggestionId } = req.body as z.infer<typeof inputSchema>;
  discardTimelineSuggestion(suggestionId);
  res.set("Cache-Control", "no-store").json(success({ suggestionId, discarded: true }));
});
