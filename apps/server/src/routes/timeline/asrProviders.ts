import { Router } from "express";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { transcriptProviderStatuses, whisperConfiguration } from "@/utils/media/transcript";

export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const providers = await transcriptProviderStatuses();
  // ACT: 只回显已解析的可执行文件与模型路径，不含密钥；设置页据此显示可用性。
  res.json(success({ providers, ...whisperConfiguration() }));
});
