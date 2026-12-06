import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success, error } from "@/lib/responseFormat";
import u from "@/utils";

export default Router().post("/", validateFields({ id: z.string().uuid() }), (req, res) => {
  if (!u.mediaTasks.cancelMediaTask(req.body.id)) {
    res.status(404).json(error("任务不存在或已结束", [], 404));
    return;
  }
  res.json(success({ id: req.body.id }));
});
