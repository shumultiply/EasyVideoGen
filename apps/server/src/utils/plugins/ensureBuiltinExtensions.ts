/**
 * 启动时保证内置文件扩展可用：存在 .umd.js 且用户未标记 .removed 时，清掉误留的 .disabled。
 * 解决卸旧装新后「画布节点」等内置扩展被关掉，打开节点就报未启用扩展。
 */

import { lstat, readdir, unlink } from "@easyvideogen/file";
import { resolve } from "node:path";
import { extDirectory } from "./ext";
import { isBuiltinExtName } from "./builtinRegistry";

export async function ensureBuiltinExtensionsEnabled(): Promise<string[]> {
  const restored: string[] = [];
  const files = await readdir(extDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const file of files.filter(entry => entry.isFile() && /^ext-[a-z][a-zA-Z0-9]*\.umd\.js$/.test(entry.name))) {
    const name = file.name.slice(0, -7);
    if (!isBuiltinExtName(name)) continue;
    if (files.some(entry => entry.name === `${name}.removed`)) continue;
    const disabledPath = resolve(extDirectory, `${name}.disabled`);
    const disabled = await lstat(disabledPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!disabled) continue;
    if (!disabled.isFile()) {
      console.warn(`[extEnsure] 跳过异常禁用标记：${disabledPath}`);
      continue;
    }
    await unlink(disabledPath);
    restored.push(name);
    console.warn(`[extEnsure] 已重新启用内置扩展：${name}`);
  }
  return restored;
}
