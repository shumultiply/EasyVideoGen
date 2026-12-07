import u from "@/utils";
import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();

router.get("/", (req, res) => {
  u.mcpControl.assertAppRequest(req);
  res.set("Cache-Control", "no-store");
  res.json(success(u.conf.get("pluginProvenance", {})));
});

// ACT: GET 与 PUT 共用同一路径，扫描路由按文件挂载，故同文件注册；写入以 identifier 为键合并，来源只允许 file / ai。
router.put("/", validateFields({
  type: z.enum(["node", "tool", "skill", "ext", "agent"]),
  identifier: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  version: z.string().max(256).optional(),
  sha256: z.string().max(128).optional(),
  source: z.enum(["file", "ai"]),
}), (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const { type, identifier, name, version, sha256, source } = req.body as {
    type: "node" | "tool" | "skill" | "ext" | "agent";
    identifier: string;
    name: string;
    version?: string;
    sha256?: string;
    source: "file" | "ai";
  };
  const next = {
    ...u.conf.get("pluginProvenance", {}),
    [identifier]: {
      type,
      identifier,
      name,
      version: version ?? "",
      sha256: sha256 ?? "",
      installedAt: new Date().toISOString(),
      source,
    },
  };
  u.conf.set("pluginProvenance", next);
  res.set("Cache-Control", "no-store");
  res.json(success(next));
});

export default router;
