import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";

const router = Router();
const maxBytes = 20 * 1024 * 1024;

export default router.post("/", validateFields({
  fileName: z.string().max(128).optional(),
  base64: z.string().min(1).max(Math.ceil(maxBytes / 3) * 4).base64().optional(),
  url: z.string().url().max(4096).optional(),
  force: z.boolean().optional(),
  dryRun: z.boolean().optional(),
}), async (req, res) => {
  if (!u.workspace.isLocalWorkspaceRequest(req)) return res.status(403).json(error("请在桌面端或服务器本机安装技能", null, 403));
  const { fileName, base64, url, force, dryRun } = req.body as { fileName?: string; base64?: string; url?: string; force?: boolean; dryRun?: boolean };
  if (url ? base64 !== undefined : fileName === undefined || base64 === undefined) {
    return res.status(400).json(error("请选择文件或填写远端地址", null, 400));
  }
  // ACT: 预校验复用安装同一套静态校验，只读不落盘；远端地址需先下载，暂不支持。
  if (dryRun) {
    if (url || !fileName || !base64) return res.status(400).json(error("预校验仅支持上传文件，请提供 fileName 与 base64", null, 400));
    return res.json(success(await u.pluginInstall.validateSkill(fileName, Buffer.from(base64, "base64"), force), "技能校验通过"));
  }
  const result = url
    ? await u.pluginInstall.installRemotePlugin("skill", url, fileName, force)
    : await u.pluginInstall.installSkill(fileName!, Buffer.from(base64!, "base64"), force);
  res.json(success(result, "技能已安装"));
});
