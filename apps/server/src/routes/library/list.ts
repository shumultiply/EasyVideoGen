import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().get("/", validateFields({
  kind: u.library.libraryKindSchema.optional(),
}, "query"), async (req, res) => {
  const kind = typeof req.query.kind === "string" ? req.query.kind as "characterAnchor" | "stylePreset" : undefined;
  res.json(success(u.library.listItems(kind)));
});
