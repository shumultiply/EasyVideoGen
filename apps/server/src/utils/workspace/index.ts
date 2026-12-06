import type { Request } from "express";
import { realpath, stat } from "@easyvideogen/file";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import conf from "@/utils/conf";
import { getRuntimePlatform } from "@/lib/platform";

function localWorkspaceBase(req: Request) {
  const localAddress = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") && req.get("x-easyvideogen-local-client") !== "0";
  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname);
  const origin = req.get("origin");
  const referer = req.get("referer");
  const localOrigin = `${req.protocol}://${req.get("host")}`;
  // ACT: 本机原生媒体播放器（如 WebView 内 AVFoundation）直连媒体时不携带 Origin/Referer，浏览器的媒体与跨站请求必带其一，故两者皆空视为本机原生客户端放行；配合 files/read.ts 的媒体后缀白名单，已知上限=本机任意进程可无头读取媒体后缀文件，非媒体文件仍需 x-easyvideogen-workspace 头
  const sameOrigin = origin === undefined ? (referer === undefined ? true : referer.startsWith(`${localOrigin}/`)) : origin === localOrigin;
  return Boolean(localAddress && localHost && sameOrigin);
}

export function isLocalWorkspaceRequest(req: Request) {
  return localWorkspaceBase(req) && req.get("x-easyvideogen-workspace") === "1";
}

// ACT: <video>/<img> 等媒体元素不能携带自定义头；本地与同源校验不变，跨站请求仍被同源检查拒绝。
export function isLocalWorkspaceMediaRequest(req: Request) {
  return localWorkspaceBase(req);
}

/**
 * ACT: 应用数据目录（settings.json / easyvideogen.db / assets）不能作为工作区，否则“选个文件夹”就能读到明文密钥。
 * 只放行其下的 workspaces 子树 —— 那是服务器部署自己的项目区。
 */
async function assertNotAppData(directory: string) {
  const dataRoot = await realpath(dirname(conf.path)).catch(() => null);
  if (!dataRoot) return;
  const inside = (root: string, target: string) => {
    const offset = relative(root, target);
    return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
  };
  if (!inside(dataRoot, directory)) return;
  if (inside(resolve(dataRoot, "workspaces"), directory)) return;
  throw Object.assign(new Error("不能把应用数据目录或其子目录选为工作区，请选择项目文件夹"), { status: 403 });
}

export async function resolveWorkspace(req: Request, path: string, media = false) {
  if (!isAbsolute(path)) throw Object.assign(new Error("工作目录必须是绝对路径"), { status: 400 });
  const directory = await realpath(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") throw Object.assign(new Error("工作目录不存在，请重新选择文件夹"), { status: 404 });
    throw err;
  });
  if (!(await stat(directory)).isDirectory()) throw Object.assign(new Error("工作目录不是文件夹，请重新选择"), { status: 404 });
  await assertNotAppData(directory);
  if (getRuntimePlatform().local && (isLocalWorkspaceRequest(req) || (media && isLocalWorkspaceMediaRequest(req)))) return directory;

  const root = await realpath(resolve(dirname(conf.path), "workspaces")).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (root) {
    const offset = relative(root, directory);
    if (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)) return directory;
  }
  throw Object.assign(new Error("服务器部署只能使用服务器工作区"), { status: 403 });
}
