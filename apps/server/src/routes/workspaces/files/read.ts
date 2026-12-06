import { lstat, readFile } from "@easyvideogen/file";
import { createHash } from "node:crypto";
import { sendFile } from "@/utils/fileHttp";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();

// ACT: 媒体直链旁路（原生播放器与 <video>/<img> 无法携带自定义头）只对被动媒体后缀的普通读取开放；
// 此前任意本机进程可借此旁路无头读取任意文件。svg/html 等可执行文档不列入，页面展示走带头鉴权的
// blob 读取。正解是启动时生成进程级随机令牌注入媒体 URL（未实施），当前上限=本机进程可无头读媒体文件。
const mediaExtensionPattern = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|tif?f|heic|heif|mp3|wav|ogg|oga|m4a|aac|flac|opus|mp4|webm|mov|m4v|avi|mkv)$/i;

export default router.get("/", validateFields({ directory: z.string().min(1).max(4096), path: z.string().max(4096), snapshot: z.enum(["true"]).optional(), hash: z.enum(["true"]).optional(), maxBytes: z.coerce.number().int().positive().max(20 * 1024 * 1024).optional() }, "query"), async (req, res, next) => {
  const queryPath = req.query.path as string;
  const media = req.query.hash !== "true" && req.query.snapshot !== "true" && mediaExtensionPattern.test(queryPath);
  const { path } = await u.workspaceFile.resolveWorkspaceFile(req, req.query.directory as string, queryPath, media);
  // ACT: 目标不存在按 404 返回（前端据此区分"新建"与真实故障）；此前 ENOENT 无 status 被统一错误处理映射成 500。
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw Object.assign(new Error("文件不存在"), { status: 404 });
    throw error;
  });
  if (!file.isFile()) throw Object.assign(new Error("只能读取文件"), { status: 400 });
  res.set("Cache-Control", "no-store");
  // ACT: 生成节点需要按字节绑定参考资产内容，哈希读取不套用文本 20 MB 上限，与素材读取保持一致。
  if (req.query.hash === "true") {
    if (file.size > 100 * 1024 * 1024) throw Object.assign(new Error("文件超过 100 MB，无法计算哈希"), { status: 413 });
    const bytes = await readFile(path);
    res.json(success({ sha256: createHash("sha256").update(bytes).digest("hex") }));
    return;
  }
  if (req.query.snapshot === "true") {
    const maxBytes = req.query.maxBytes === undefined ? undefined : Number(req.query.maxBytes);
    if (maxBytes !== undefined && file.size > maxBytes) throw Object.assign(new Error("文件超过本次文本读取的大小限制"), { status: 413 });
    const bytes = await readFile(path);
    if (maxBytes !== undefined && bytes.length > maxBytes) throw Object.assign(new Error("文件超过本次文本读取的大小限制"), { status: 413 });
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be"
        : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? "utf-8-bom" : "utf-8";
    let text: string;
    try {
      text = new TextDecoder(encoding === "utf-8-bom" ? "utf-8" : encoding, { fatal: true }).decode(bytes);
      if (text.includes("\0")) throw new Error("binary");
    } catch {
      throw Object.assign(new Error("文件不是受支持的 UTF-8 或带 BOM 的 UTF-16 文本，请先用原编辑器转换编码后再打开，原文件未修改"), { status: 415 });
    }
    res.json(success({ text, encoding, revision: createHash("sha256").update(bytes).digest("hex") }));
    return;
  }
  // ACT: 媒体直链对可执行文档类型下沙箱，防工作区 html/svg 在应用源内执行脚本（存储型 XSS）；CSP sandbox 不影响图片/视频等被动媒体引用。
  if (/\.(?:html?|xhtml|svg|xml|mhtml?)$/i.test(path)) res.set("Content-Security-Policy", "sandbox");
  await sendFile(res, path, { dotfiles: "allow" }, err => { if (err) next(err); });
});
