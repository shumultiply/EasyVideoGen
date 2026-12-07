import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, readFile, readdir, rename, stat, unlink, writeAtomic, writeFile } from "@easyvideogen/file";
import { dirname, resolve } from "node:path";

type FileFilter = RegExp | readonly string[] | undefined;

/** 已下线内置文件：只有内容仍与最后一次内置版哈希一致时才删除，避免误删用户自改的同名文件。 */
export type RetiredBuiltInFile = { name: string; sha256: string };

function matchesFilter(name: string, fileFilter: FileFilter) {
  if (!fileFilter) return false;
  return fileFilter instanceof RegExp ? fileFilter.test(name) : fileFilter.includes(name);
}

/** 内置单文件清单的内容指纹：文件名 + 文件内容，顺序稳定。目录不存在时返回 undefined。 */
export async function contentRevision(sourceDirectory: string, fileFilter?: RegExp | readonly string[]) {
  const entries = await readdir(sourceDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!entries) return undefined;
  const hash = createHash("sha256");
  for (const file of entries.filter(file => file.isFile() && matchesFilter(file.name, fileFilter)).sort((left, right) => left.name.localeCompare(right.name))) {
    hash.update(file.name).update("\0");
    // ACT: 与 copyBuiltIn 口径一致：单个源文件读取失败（被删、EACCES 等）只告警跳过，不阻断启动；有失败时本次修订视为不完整，下次启动会重新比对。
    let content: Buffer;
    try {
      content = await readFile(resolve(sourceDirectory, file.name));
    } catch (error) {
      hash.update("\0unreadable\0");
      console.warn(`内置插件源文件读取失败，已跳过修订计算：${resolve(sourceDirectory, file.name)}`, error);
      continue;
    }
    hash.update(content).update("\0");
  }
  return hash.digest("hex");
}

export default async function initializePlugins(targetDirectory: string, sourceDirectory: string, fileFilter?: RegExp | readonly string[], revision?: string, retiredFiles: readonly RetiredBuiltInFile[] = []): Promise<string[]> {
  const retiredNames: string[] = [];
  const marker = resolve(targetDirectory, "initialized");
  // ACT: 目标路径被同名文件占用时该插件类整体跳过（告警不阻断启动），用户清理后下次启动自动恢复同步。
  const targetInfo = await stat(targetDirectory).catch(() => null);
  if (targetInfo && !targetInfo.isDirectory()) {
    console.warn(`插件初始化目标被同名文件占用，已跳过：${targetDirectory}`);
    return retiredNames;
  }
  const initialized = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  // ACT: 未提供内容指纹的旧模式保持“首次安装一次”；带指纹的模式每次启动校正缺失或被改动的内置文件。
  if (initialized !== null && revision === undefined) return retiredNames;

  const entries = await readdir(sourceDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!entries) return retiredNames;
  await mkdir(targetDirectory, { recursive: true });
  const files = entries.filter(file => fileFilter
    ? file.isFile() && matchesFilter(file.name, fileFilter)
    : file.isDirectory());
  if (!files.length && revision === undefined) return retiredNames;
  // ACT: 单个条目拷贝失败（如目标同名文件与源目录类型冲突 ERR_FS_CP_DIR_TO_NON_DIR）只告警跳过，不阻断启动；有失败时不写标记，下次启动重试以自愈。
  let copyFailed = false;
  for (const file of files) {
    const source = resolve(sourceDirectory, file.name);
    const target = resolve(targetDirectory, file.name);
    // ACT: 目录条目版本同步仅增量补缺，force:false 保留用户修改与新增文件。
    if (revision === undefined || file.isDirectory()) {
      await cp(source, target, { recursive: true, force: false }).catch((error: unknown) => {
        copyFailed = true;
        console.warn(`插件初始化条目拷贝失败，已跳过：${source} → ${target}`, error);
      });
      continue;
    }
    // ACT: 内置单文件按内容哈希比对，只覆盖新增或内容变化的文件；用户新增的其他文件不动。
    // ACT: 读取源/目标失败（如源文件被删除或权限不足）按 copyFailed 跳过，不阻断启动；有失败时不写标记，下次启动重试。
    let existing: Buffer | null;
    let incoming: Buffer;
    try {
      [existing, incoming] = await Promise.all([
        readFile(target).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error)),
        readFile(source),
      ]);
    } catch (error) {
      copyFailed = true;
      console.warn(`插件初始化条目读取失败，已跳过：${source} → ${target}`, error);
      continue;
    }
    if (existing !== null && existing.equals(incoming)) continue;
    // ACT: 显式名单用于内置媒体供应商；本地同名文件与内置版不一致时按构建同步覆盖，并在本次启动告警一次。
    if (Array.isArray(fileFilter) && existing !== null) console.warn(`内置媒体供应商已覆盖本地同名文件：${target}`);
    // ACT: 版本同步仅覆盖匹配的内置单文件；同目录 rename 保留失败时的旧文件。
    const temporary = resolve(targetDirectory, `.pluginSync${crypto.randomUUID()}`);
    try {
      await copyFile(source, temporary);
      await rename(temporary, target);
    } catch (error) {
      await unlink(temporary).catch((cleanupError: NodeJS.ErrnoException) => {
        if (cleanupError.code !== "ENOENT") console.warn(`插件同步临时文件清理失败：${temporary}`, cleanupError);
      });
      copyFailed = true;
      console.warn(`插件初始化条目拷贝失败，已跳过：${source} → ${target}`, error);
    }
  }
  // ACT: 已下线内置文件按“文件名 + 最后已知内容哈希”受控移除；用户改过的同名文件保留并告警一行。
  for (const retired of retiredFiles) {
    const target = resolve(targetDirectory, retired.name);
    let checksum: string;
    try {
      checksum = createHash("sha256").update(await readFile(target)).digest("hex");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`已下线内置文件检查失败，已跳过：${target}`, error);
      continue;
    }
    if (checksum !== retired.sha256) {
      console.warn(`已下线内置文件内容与最后内置版不一致，保留用户文件：${target}`);
      continue;
    }
    try {
      await unlink(target);
      retiredNames.push(retired.name);
    } catch (error) {
      console.warn(`已下线内置文件删除失败，已跳过：${target}`, error);
    }
  }
  if (copyFailed) return retiredNames;
  // 同一内容指纹只同步一次；安装器移除标记以支持同版本重装，构建变化支持升级和降级。
  if (revision === undefined) {
    await writeFile(marker, "", { flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  } else if (initialized !== revision) {
    await writeAtomic(marker, revision, { mode: 0o666 });
  }
  return retiredNames;
}

/** 递归内置目录的内容指纹：相对路径 + 文件内容，顺序稳定；目录不存在或无文件时返回 undefined。 */
export async function directoryContentRevision(sourceDirectory: string) {
  const hash = createHash("sha256");
  let found = false;
  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!entries) return;
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) await walk(path, `${prefix}${entry.name}/`);
      else if (entry.isFile()) {
        found = true;
        hash.update(prefix + entry.name).update("\0").update(await readFile(path)).update("\0");
      }
    }
  }
  await walk(sourceDirectory, "");
  return found ? hash.digest("hex") : undefined;
}

/** 内置技能按内容哈希逐文件收敛：新增与内容漂移的内置文件随构建同步；覆盖差异文件前先备份到 backupDirectory，备份失败则不覆盖；目标侧独有的用户条目不动，上游移除的条目不清除；有失败时不写标记，下次启动自愈。 */
export async function initializeSkillContent(targetDirectory: string, sourceDirectory: string, revision: string, backupDirectory: string) {
  const marker = resolve(targetDirectory, "initialized");
  const initialized = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (initialized === revision) return;
  let syncFailed = false;
  async function syncFile(source: string, relative: string) {
    const target = resolve(targetDirectory, relative);
    let existing: Buffer | null;
    let incoming: Buffer;
    try {
      [existing, incoming] = await Promise.all([
        readFile(target).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error)),
        readFile(source),
      ]);
    } catch (error) {
      syncFailed = true;
      console.warn(`内置技能条目读取失败，已跳过：${source} → ${target}`, error);
      return;
    }
    if (existing !== null && existing.equals(incoming)) return;
    if (existing !== null) {
      try {
        const backup = resolve(backupDirectory, relative);
        await mkdir(dirname(backup), { recursive: true });
        await copyFile(target, backup);
        console.warn(`内置技能已覆盖本地同名文件，原文件已备份：${target} → ${backup}`);
      } catch (error) {
        syncFailed = true;
        console.warn(`内置技能备份失败，已跳过覆盖：${target}`, error);
        return;
      }
    }
    // ACT: 与 initializePlugins 口径一致：同目录临时文件 + rename 保留失败时的旧文件。
    const temporary = resolve(dirname(target), `.skillSync${crypto.randomUUID()}`);
    try {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, temporary);
      await rename(temporary, target);
    } catch (error) {
      await unlink(temporary).catch((cleanupError: NodeJS.ErrnoException) => {
        if (cleanupError.code !== "ENOENT") console.warn(`技能同步临时文件清理失败：${temporary}`, cleanupError);
      });
      syncFailed = true;
      console.warn(`内置技能条目同步失败，已跳过：${source} → ${target}`, error);
    }
  }
  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!entries) return;
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.isDirectory()) await walk(resolve(directory, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile()) await syncFile(resolve(directory, entry.name), `${prefix}${entry.name}`);
    }
  }
  await walk(sourceDirectory, "");
  if (!syncFailed) await writeAtomic(marker, revision, { mode: 0o666 });
}
