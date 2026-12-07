import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().post("/", validateFields({
  kind: u.library.libraryKindSchema,
  name: z.string().min(1).max(200),
  directory: z.string().min(1).max(4096).optional(),
  payload: z.record(z.string(), z.unknown()),
}), async (req, res) => {
  // ACT: 发布是复制语义；来源工程只用于把角色三视图复制进全局库，发布后画布与全局库互不影响。
  const sourceDirectory = req.body.directory
    ? await u.workspace.resolveWorkspace(req, req.body.directory)
    : undefined;
  res.json(success(await u.library.publishFromNode({
    kind: req.body.kind,
    name: req.body.name,
    payload: req.body.payload,
    sourceDirectory,
  })));
});
