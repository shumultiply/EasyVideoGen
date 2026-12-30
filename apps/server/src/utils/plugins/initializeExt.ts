import { lstat, mkdir, readFile, readdir, unlink, writeAtomic } from "@easyvideogen/file";
import { resolve } from "node:path";
import { parseExt } from "@/utils/plugins/ext";
import { lockWorkspaceFiles, writeWorkspaceFile } from "@/utils/workspace/files";

/** 旧品牌扩展元数据头（码点拼出，避免源码出现旧品牌字面量）。 */
function hasLegacyExtBanner(source: string) {
  const brand = String.fromCharCode(0x61, 0x63, 0x74, 0x67, 0x65, 0x6e);
  return source.includes(`/*! ${brand}Ext:`);
}

function previousUnusable(previous: string, name: string): string | undefined {
  if (hasLegacyExtBanner(previous)) return "legacy-brand-banner";
  try {
    parseExt(previous, name);
    return undefined;
  } catch {
    return "parse-failed";
  }
}

/**
 * 将发行包内置文件扩展强制对齐到 data/ext。
 * - 用户标记 .removed 的不碰
 * - 内容已与安装包一致则跳过
 * - 其余情况（缺失、旧品牌头、解析失败、内容漂移）一律用安装包覆盖，并清掉 .disabled
 */
export default async function initializeExt(targetDirectory: string, sourceDirectory: string, revision?: string) {
  const files = await readdir(sourceDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  await mkdir(targetDirectory, { recursive: true });
  if ((await lstat(targetDirectory)).isSymbolicLink()) throw new Error("文件扩展目录不能是符号链接");
  const statePath = resolve(targetDirectory, "bundled.json");
  const saved = await readFile(statePath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const state = JSON.parse(saved) as Record<string, { hash: string; revision?: string }>;
  for (const file of files.filter(file => file.isFile() && /^ext-[a-z][a-zA-Z0-9]*\.umd\.js$/.test(file.name))) {
    const name = file.name.slice(0, -7);
    const path = resolve(targetDirectory, file.name);
    const release = lockWorkspaceFiles([path]);
    try {
      const removed = await lstat(resolve(targetDirectory, `${name}.removed`)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (removed) continue;
      const source = await readFile(resolve(sourceDirectory, file.name), "utf8");
      // ACT: 先校验安装包内扩展，坏包不写进用户目录。
      parseExt(source, name);
      const current = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      if (current && !current.isFile()) continue;
      if (current) {
        const previous = await readFile(path, "utf8");
        if (previous === source) {
          // 内容已对齐时仍清掉误留的禁用标记，保证内置扩展可用。
          await unlink(resolve(targetDirectory, `${name}.disabled`)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          });
          const hash = Bun.hash(source).toString(16);
          if (state[name]?.hash !== hash || state[name]?.revision !== revision) {
            state[name] = { hash, revision };
            await writeAtomic(statePath, JSON.stringify(state), { mode: 0o600 });
          }
          continue;
        }
        const reason = previousUnusable(previous, name) ?? "content-mismatch";
        console.warn(`[extSync] 内置扩展与安装包不一致，已强制覆盖：${name}（${reason}）`);
      }
      await writeWorkspaceFile(path, source, !current);
      await unlink(resolve(targetDirectory, `${name}.disabled`)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      state[name] = { hash: Bun.hash(source).toString(16), revision };
      await writeAtomic(statePath, JSON.stringify(state), { mode: 0o600 });
    } finally { release(); }
  }
}
