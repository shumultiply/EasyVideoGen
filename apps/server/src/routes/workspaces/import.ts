import { Router, type Request } from "express";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "@easyvideogen/file";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import {
  decodeProjectZip,
  PROJECT_MAX_BYTES,
  validateExtractedProject,
} from "@/utils/workspace/projectArchive";
import { internalWorkspaceDirectory } from "@/utils/workspace/files";

const inputSchema = z.strictObject({
  directory: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(200).optional(),
  fileName: z.string().max(260).optional(),
});

function projectName(value: string) {
  let name = value.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "").trim().slice(0, 80);
  // ACT: 导入落位是工作区根下的新目录；保留名（含大小写/尾点变体，尾点已在上一步裁掉）不能与内部记录同名。
  if (!name || name.toLowerCase() === internalWorkspaceDirectory || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = "EasyVideoGen 项目";
  return name;
}

function fileNameBase(value?: string) {
  if (!value) return;
  const name = basename(value.replace(/\\/g, "/"));
  return name.replace(/\.(?:easyvideogen\.)?zip$/i, "");
}

async function uniqueDirectory(parent: string, name: string) {
  for (let index = 0; index < 1000; index++) {
    const candidate = join(parent, index === 0 ? name : `${name} 导入${index}`);
    const existing = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!existing) return candidate;
  }
  throw Object.assign(new Error("同名项目过多，请修改项目名称后重试"), { status: 409 });
}

async function readArchiveBody(req: Request, signal: AbortSignal) {
  const declared = Number(req.get("content-length"));
  if (Number.isFinite(declared) && declared > PROJECT_MAX_BYTES) {
    throw Object.assign(new Error(`项目包不能超过 ${PROJECT_MAX_BYTES / 1024 / 1024} MB`), { status: 413 });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    signal.throwIfAborted();
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > PROJECT_MAX_BYTES) {
      throw Object.assign(new Error(`项目包不能超过 ${PROJECT_MAX_BYTES / 1024 / 1024} MB`), { status: 413 });
    }
    chunks.push(bytes);
  }
  if (!size) throw Object.assign(new Error("请上传项目 ZIP 文件"), { status: 400 });
  return Buffer.concat(chunks, size);
}

export default Router().post("/", validateFields(inputSchema.shape, "query"), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const input = inputSchema.parse(req.query);
  if (!req.is("application/zip") && !req.is("application/x-zip-compressed") && !req.is("application/octet-stream")) {
    throw Object.assign(new Error("请以 ZIP 文件内容作为请求体上传，Content-Type 使用 application/zip"), { status: 415 });
  }

  const controller = new AbortController();
  const close = () => { if (!res.writableFinished) controller.abort(new Error("项目导入已取消")); };
  res.once("close", close);
  req.once("aborted", close);
  req.socket.once("close", close);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);

  let parent: string | undefined;
  let staging: string | undefined;
  let stagingInfo: Awaited<ReturnType<typeof lstat>> | undefined;
  let placed: string | undefined;
  let release: (() => void) | undefined;
  try {
    parent = await u.workspace.resolveWorkspace(req, input.directory);
    const bytes = await readArchiveBody(req, signal);
    signal.throwIfAborted();

    // ACT: 复用项目克隆的 ZIP 校验上限（512 MB / 2 万条目），压缩包先完整校验再写盘。
    const files = decodeProjectZip(bytes);
    signal.throwIfAborted();

    staging = await mkdtemp(join(parent, ".easyvideogen-import-"));
    stagingInfo = await lstat(staging);
    if (!u.workspaceFile.isWithin(parent, await realpath(staging))) throw new Error("项目导入临时目录超出所选位置");
    release = u.workspaceFile.lockWorkspaceFiles([staging]);

    for (const [path, content] of files) {
      signal.throwIfAborted();
      const candidate = await u.workspaceFile.resolveWorkspacePath(staging, path, true);
      // ACT: 项目包不允许携带 .agent 内部记录（制作/会话/授权/桥账本），避免导入伪造状态。
      u.workspaceFile.assertPublicWorkspacePath(staging, candidate.path);
      await mkdir(dirname(candidate.path), { recursive: true });
      // 导入目标文件通常尚不存在，允许缺失父目录/文件后由 mkdir+写盘创建。
      const target = await u.workspaceFile.resolveWorkspacePath(staging, path, true);
      await u.workspaceFile.writeWorkspaceFile(target.path, content, true);
    }
    signal.throwIfAborted();

    // ACT: 落位前从临时目录校验画布结构与资产引用；失败只删除本次临时目录，不产生半成品项目。
    const { manifest } = await validateExtractedProject(staging, files);
    signal.throwIfAborted();

    const name = projectName(input.name ?? manifest?.name ?? fileNameBase(input.fileName) ?? "EasyVideoGen 项目");
    const target = await uniqueDirectory(parent, name);
    await rename(staging, target);
    placed = target;
    res.status(201).json(success({ directory: target, name: basename(target) }, "项目已导入"));
  } catch (error) {
    if (staging && stagingInfo && !placed) {
      try {
        const current = await lstat(staging);
        const actual = await realpath(staging);
        if (current.isSymbolicLink() || current.ino !== stagingInfo.ino || current.dev !== stagingInfo.dev
          || !parent || staging === parent || !u.workspaceFile.isWithin(parent, actual)) {
          throw new Error("临时目录已变更，未自动删除");
        }
        await rm(staging, { recursive: true });
      } catch (cleanupError) {
        throw new Error(`项目导入失败，未能清理临时目录 ${staging}：${cleanupError instanceof Error ? cleanupError.message : "请检查目录权限"}`, { cause: error });
      }
    }
    if (signal.aborted && !controller.signal.aborted) {
      throw Object.assign(new Error("项目导入超时（5 分钟），请检查文件后重试", { cause: error }), { status: 504 });
    }
    throw error;
  } finally {
    release?.();
    res.off("close", close);
    req.off("aborted", close);
    req.socket.off("close", close);
  }
});
