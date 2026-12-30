import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";

export default Router().get("/", async (req, res) => {
  // ACT: 列表不依赖请求内容；参数位置由 Express 回调签名固定，显式忽略。
  void req;
  res.json(success(await u.mediaProvider.listMediaProviders()));
});
