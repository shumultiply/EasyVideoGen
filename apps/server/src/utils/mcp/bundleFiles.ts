import { lstat, mkdir, realpath, rm } from "@easyvideogen/file";
import { dirname, relative, resolve } from "node:path";
import { z } from "zod";
import conf from "@/utils/conf";

/**
 * MCP 包目录的边界与删除：servers 与 dxt 都从这里取，避免两端互相静态导入。
 * ACT: 删除只接受包根下的 uuid 目录，符号链接、重定向与越界路径一律拒绝。
 */
export function invalidBundle(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status, code: "MCP_BUNDLE_INVALID" });
}

export async function bundleRoot(create = false) {
  const root = resolve(dirname(conf.path), "mcpBundles");
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && !create) return null;
    throw error;
  });
  if (!info) return;
  if (!info.isDirectory() || info.isSymbolicLink() || relative(root, await realpath(root)) !== "") invalidBundle("MCP 包目录不能包含符号链接或重定向路径", 403);
  return root;
}

/** 包根内路径校验：必须在 root 下且直接子级。 */
export function assertBundlePathInside(root: string, target: string) {
  const offset = relative(root, target);
  if (offset === "" || offset.startsWith("..") || offset.includes("/") || offset.includes("\\")) invalidBundle("MCP 包目录越界", 403);
  return target;
}

export async function removeBundleDirectory(bundleId: string) {
  if (!z.uuid().safeParse(bundleId).success) invalidBundle("MCP 包目录标识无效", 403);
  const root = await bundleRoot();
  if (!root) return;
  const target = assertBundlePathInside(root, resolve(root, bundleId));
  if (dirname(target) !== root) invalidBundle("MCP 包目录越界", 403);
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return;
  if (!info.isDirectory() || info.isSymbolicLink() || relative(target, await realpath(target)) !== "") invalidBundle("MCP 包目录不能包含符号链接或重定向路径", 403);
  await rm(target, { recursive: true, force: false });
}

/** 删除已安装包：目录先删，再清登记项；登记项已变化时不动。 */
export async function removeMcpBundle(id: string) {
  const bundleId = conf.get("mcpBundles", {})[id];
  if (!bundleId) return;
  await removeBundleDirectory(bundleId);
  const bundles = conf.get("mcpBundles", {});
  if (bundles[id] !== bundleId) return;
  delete bundles[id];
  conf.set("mcpBundles", bundles);
}
