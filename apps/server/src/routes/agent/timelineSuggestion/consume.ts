import { Router } from "express";
import { z } from "zod";
import { success } from "@/lib/responseFormat";
import { validateFields } from "@/lib/middleware";
import u from "@/utils";
import { consumeTimelineSuggestion } from "@/agent/runtime/timelineSuggestions";

const inputSchema = z.object({
  suggestionId: z.string().trim().min(1).max(128),
});

// ACT: 接受建议已在面板落盘，这里只回收服务端账本；不读写工作区文件、不写历史。
// ACT: 幂等成功——建议可能已过期/已提交，重复消费返回 alreadyConsumed，页面无需重试也不会误报失败。
export default Router().post("/", validateFields(inputSchema.shape), (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { suggestionId } = req.body as z.infer<typeof inputSchema>;
  const consumption = consumeTimelineSuggestion(suggestionId);
  res.set("Cache-Control", "no-store").json(success(consumption));
});
