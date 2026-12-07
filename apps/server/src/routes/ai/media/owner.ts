import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";

export default Router().post("/", validateFields({
  id: z.string().uuid(),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
}), (req, res) => {
  if (!u.mediaTasks.bindMediaTaskOwner(req.body.id, req.body.sessionFile)) {
    return res.status(409).json(error("任务不存在或已绑定其他会话", null, 409));
  }
  res.json(success());
});
