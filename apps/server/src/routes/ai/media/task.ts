import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success, error } from "@/lib/responseFormat";
import u from "@/utils";

export default Router().get("/", validateFields({ id: z.string().uuid() }, "query"), (req, res) => {
  const task = u.mediaTasks.getMediaTask(String(req.query.id));
  if (!task) {
    res.status(404).json(error("任务不存在", [], 404));
    return;
  }
  res.json(success(task));
});
