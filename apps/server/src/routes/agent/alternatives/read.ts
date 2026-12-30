import { createHash } from "node:crypto";
import { lstat, readFile } from "@easyvideogen/file";
import { relative } from "node:path";
import { Router } from "express";
import { z } from "zod";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import { readAlternativeManifest, readLatestAlternativeManifest, type AlternativeManifestState } from "@/agent/alternatives";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { resolveWorkspace } from "@/utils/workspace";
import { resolveWorkspacePath } from "@/utils/workspace/files";

export type AlternativeCanvasSnapshot = {
  text: string;
  revision: string;
  encoding: "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be";
  branchId: string;
  manifestPath: string;
  canvasPath: string;
};

export type AlternativeCanvasOwnership = { sessionFile?: string; manifestPath?: string };
export type AlternativeManifestOwnership = { sessionFile?: string; manifestPath?: string };

export type AlternativeCanvasMembership = {
  state: AlternativeManifestState;
  /** 解析并校验后的工作区绝对路径。 */
  targetPath: string;
  /** 工作区相对、规范化后的完整分支画布路径。 */
  canvasPath: string;
  manifestPath: string;
  /** 清单自身所在目录（工作区相对）：分支画布必须落在该目录之下。 */
  manifestRoot: string;
  branchId: string;
};

const alternativesRoot = ".agent/alternatives";
/** ACT: 域读/人工写最多处理 20 MB 内部画布文档，避免把超大文件读进内存。 */
const maxAlternativeCanvasBytes = 20 * 1024 * 1024;

function forbidden(message: string) {
  return Object.assign(new Error(message), { status: 403, code: "ALTERNATIVE_CANVAS_FORBIDDEN" });
}

function decodeText(bytes: Uint8Array): { text: string; encoding: AlternativeCanvasSnapshot["encoding"] } {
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
  return { text, encoding };
}

/**
 * ACT: 分支画布是 `.agent` 内部记录，不能走公开文件读取（会一律 403）。
 * 领域读取/人工写按「工作区 + 所属会话/清单 + 清单分支成员 + 清单自身目录」精确校验目标：
 * 目标必须是规范化后的完整路径，且精确等于该清单某分支的 canvasPath，并落在清单/分支目录内；
 * basename、同名文件、`..`、清单外路径、跨清单别名一律 403。
 */
/**
 * ACT: 方案清单归属校验的唯一入口：get/select 路由与分支画布领域读共用同一套语义。
 * - 必须显式给出会话或清单归属，缺归属不猜；
 * - 清单文件本身必须落在 `.agent/alternatives` 下，任意工作区 JSON 不能冒充清单；
 * - 给出会话时必须精确同属该会话（跨会话旧面板不能读到/写到别人的清单）。
 * 返回 missing 由调用方决定（查询接口按“没有清单”，写入接口按归属拒绝）。
 */
export type AlternativeManifestLookup =
  | { kind: "ok"; state: AlternativeManifestState }
  | { kind: "missing" }
  | { kind: "forbidden"; message: string };

export async function lookupAlternativeManifest(cwd: string, ownership: AlternativeManifestOwnership): Promise<AlternativeManifestLookup> {
  const sessionFile = ownership.sessionFile?.trim() || undefined;
  const manifestPath = ownership.manifestPath?.trim() || undefined;
  if (!sessionFile && !manifestPath) return { kind: "forbidden", message: "读取备选方案清单必须提供所属会话或清单" };
  const state = manifestPath
    ? await readAlternativeManifest(cwd, manifestPath)
    : await readLatestAlternativeManifest(cwd, { includeSettled: true, ...(sessionFile ? { sessionFile } : {}) });
  if (!state) return { kind: "missing" };
  // ACT: 清单本身也必须落在 alternatives 目录内；否则任意 JSON 都能被当成“清单”来授权/选择。
  const manifestRelative = normalizeCanvasPath(state.manifestPath);
  const root = normalizeCanvasPath(alternativesRoot);
  if (manifestRelative !== root && !manifestRelative.startsWith(`${root}/`)) return { kind: "forbidden", message: "备选方案清单不在 alternatives 目录内" };
  if (sessionFile && state.manifest.sessionFile !== sessionFile) return { kind: "forbidden", message: "备选方案清单不属于该会话" };
  return { kind: "ok", state };
}

export async function resolveAlternativeCanvasMembership(
  cwd: string,
  canvasPath: string,
  ownership: AlternativeCanvasOwnership,
): Promise<AlternativeCanvasMembership> {
  // ACT: 没有会话/清单归属就不能证明该分支画布属于调用方，不能按路径猜归属。
  if (!ownership.sessionFile?.trim() && !ownership.manifestPath?.trim()) throw forbidden("读取备选分支画布必须提供所属会话或清单");
  const lookup = await lookupAlternativeManifest(cwd, ownership);
  if (lookup.kind === "missing") throw forbidden("备选方案清单不存在或不属于当前工作区");
  if (lookup.kind === "forbidden") throw forbidden(lookup.message);
  const state = lookup.state;
  const manifestRelative = normalizeCanvasPath(state.manifestPath);
  const root = normalizeCanvasPath(alternativesRoot);
  // ACT: 清单必须位于自身独立目录下；跨清单复制/自写清单不能借成员校验读另一 run 的分支画布。
  const manifestCut = manifestRelative.lastIndexOf("/");
  const manifestRoot = manifestCut > 0 ? manifestRelative.slice(0, manifestCut) : "";
  if (!manifestRoot.startsWith(`${root}/`)) throw forbidden("备选方案清单不在独立目录内");
  let target: { directory: string; path: string };
  try {
    target = await resolveWorkspacePath(cwd, canvasPath, true);
  } catch (error) {
    // ACT: 非法路径（绝对路径、`..`、符号链接等）在领域校验里统一按 403 处理，不借 400 暴露路径规则差异。
    const status = (error as { status?: number } | undefined)?.status;
    if (status === 400 || status === 403) throw forbidden("目标画布路径无效或不在工作区内");
    throw error;
  }
  const requested = normalizeCanvasPath(relative(cwd, target.path));
  // ACT: 分支画布必须位于 alternatives 目录且是画布文档；清单被篡改/历史脏数据也不能借此读取其他 .agent 记录。
  if (!requested.startsWith(`${root}/`) || !requested.endsWith("/canvas.json")) throw forbidden("目标画布不在备选方案目录内");
  const branch = state.manifest.branches.find(item => item.canvasPath && normalizeCanvasPath(item.canvasPath) === requested);
  if (!branch) throw forbidden("目标画布不是该会话备选方案清单中的分支画布");
  // ACT: 路径必须落在清单自身目录根之下（至少），再优先要求落在该 branchId 对应目录。
  if (!requested.startsWith(`${manifestRoot}/`)) throw forbidden("目标画布不属于该清单目录");
  const branchDirectory = branch.directory ? normalizeCanvasPath(branch.directory) : "";
  const scopedDirectory = branchDirectory.startsWith(`${manifestRoot}/`) ? branchDirectory : "";
  if (scopedDirectory && !requested.startsWith(`${scopedDirectory}/`)) throw forbidden("目标画布不属于该分支目录");
  return { state, targetPath: target.path, canvasPath: requested, manifestPath: state.manifestPath, manifestRoot, branchId: branch.id };
}

/** 人工保存分支画布前的归属校验：与领域读同一套成员/目录约束，不含文件存在性。 */
export async function assertAlternativeCanvasWriteOwnership(cwd: string, canvasPath: string, ownership: AlternativeCanvasOwnership) {
  return resolveAlternativeCanvasMembership(cwd, canvasPath, ownership);
}

/** ACT: 领域读同样应用 maxBytes 与 20 MB 硬上限，超限返回 413，不把超大内部文件读进内存。 */
export async function readAlternativeCanvasSnapshot(
  cwd: string,
  canvasPath: string,
  ownership: AlternativeCanvasOwnership,
  options: { maxBytes?: number } = {},
): Promise<AlternativeCanvasSnapshot> {
  const membership = await resolveAlternativeCanvasMembership(cwd, canvasPath, ownership);
  const file = await lstat(membership.targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw Object.assign(new Error("文件不存在"), { status: 404 });
    throw error;
  });
  if (!file.isFile()) throw Object.assign(new Error("只能读取文件"), { status: 400 });
  const limit = Math.min(options.maxBytes ?? maxAlternativeCanvasBytes, maxAlternativeCanvasBytes);
  if (file.size > limit) throw Object.assign(new Error("文件超过本次文本读取的大小限制"), { status: 413 });
  const bytes = await readFile(membership.targetPath);
  if (bytes.length > limit) throw Object.assign(new Error("文件超过本次文本读取的大小限制"), { status: 413 });
  return {
    ...decodeText(bytes),
    revision: createHash("sha256").update(bytes).digest("hex"),
    branchId: membership.branchId,
    manifestPath: membership.manifestPath,
    canvasPath: membership.canvasPath,
  };
}

export default Router().get("/", validateFields({
  directory: z.string().min(1).max(4096),
  path: z.string().min(1).max(4096),
  sessionFile: z.string().min(1).max(4096).optional(),
  manifestPath: z.string().min(1).max(4096).optional(),
  maxBytes: z.coerce.number().int().positive().max(maxAlternativeCanvasBytes).optional(),
}, "query"), async (req, res) => {
  const { directory, path, sessionFile, manifestPath, maxBytes } = req.query as unknown as { directory: string; path: string; sessionFile?: string; manifestPath?: string; maxBytes?: string };
  const cwd = await resolveWorkspace(req, directory);
  // ACT: 只读同一份字节：内容与 revision 来自同一次 readFile，保存时用该 revision 做 CAS。
  const snapshot = await readAlternativeCanvasSnapshot(cwd, path, {
    ...(sessionFile ? { sessionFile } : {}),
    ...(manifestPath ? { manifestPath } : {}),
  }, { ...(maxBytes !== undefined ? { maxBytes: Number(maxBytes) } : {}) });
  res.set("Cache-Control", "no-store").json(success(snapshot));
});