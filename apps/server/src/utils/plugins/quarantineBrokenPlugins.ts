/**
 * 启动时隔离用户目录里无法通过静态校验的第三方节点/工具。
 * 写入同名 .disabled，保留原文件；内置插件一律不自动禁用。
 */

import { lstat, readdir, readFile, writeFile } from "@easyvideogen/file";
import { resolve } from "node:path";
import { isBuiltinNodeName, isBuiltinToolName } from "./builtinRegistry";
import { nodesDirectory } from "./nodes";
import { toolsDirectory, readTool } from "./tools";

async function ensureDisabled(directory: string, name: string): Promise<boolean> {
  const markerPath = resolve(directory, `${name}.disabled`);
  const existing = await lstat(markerPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing?.isFile()) return false;
  if (existing) {
    console.warn(`[pluginQuarantine] 跳过异常状态文件：${markerPath}`);
    return false;
  }
  await writeFile(markerPath, "", { flag: "wx" });
  return true;
}

function nodeLooksCompatible(name: string, source: string) {
  if (!source.includes("easyvideogenNodeHost")) return false;
  if (!source.includes(`easyvideogenNodes.${name}`)) return false;
  try {
    new Bun.Transpiler({ loader: "js" }).scan(source);
    return true;
  } catch {
    return false;
  }
}

/** 禁用已确认损坏的用户工具；供 Agent 装配路径在运行时失败时复用。 */
export async function disableBrokenUserTool(name: string, reason: string) {
  if (!/^[a-z][a-zA-Z0-9]*$/.test(name) || isBuiltinToolName(name)) return false;
  try {
    if (!(await lstat(resolve(toolsDirectory, `${name}.tool.js`))).isFile()) return false;
    const disabled = await ensureDisabled(toolsDirectory, name);
    if (disabled) console.warn(`[pluginQuarantine] 已自动禁用工具 ${name}：${reason}`);
    return disabled;
  } catch (error) {
    console.warn(`[pluginQuarantine] 禁用工具 ${name} 失败`, error);
    return false;
  }
}

/** 禁用已确认损坏的用户节点；供画布加载失败时复用。 */
export async function disableBrokenUserNode(name: string, reason: string) {
  if (!/^[a-z][a-zA-Z0-9]*$/.test(name) || isBuiltinNodeName(name)) return false;
  try {
    if (!(await lstat(resolve(nodesDirectory, `${name}.umd.js`))).isFile()) return false;
    const disabled = await ensureDisabled(nodesDirectory, name);
    if (disabled) console.warn(`[pluginQuarantine] 已自动禁用节点 ${name}：${reason}`);
    return disabled;
  } catch (error) {
    console.warn(`[pluginQuarantine] 禁用节点 ${name} 失败`, error);
    return false;
  }
}

export async function quarantineBrokenPlugins(): Promise<{ tools: string[]; nodes: string[] }> {
  const tools: string[] = [];
  const nodes: string[] = [];

  const toolFiles = await readdir(toolsDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const file of toolFiles.filter(entry => entry.isFile() && /^[a-z][a-zA-Z0-9]*\.tool\.js$/.test(entry.name))) {
    const name = file.name.slice(0, -8);
    if (isBuiltinToolName(name)) continue;
    if (toolFiles.some(entry => entry.name === `${name}.disabled`)) continue;
    try {
      await readTool(name);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (await disableBrokenUserTool(name, reason)) tools.push(name);
    }
  }

  const nodeFiles = await readdir(nodesDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const file of nodeFiles.filter(entry => entry.isFile() && /^[a-z][a-zA-Z0-9]*\.umd\.js$/.test(entry.name))) {
    const name = file.name.slice(0, -7);
    if (isBuiltinNodeName(name)) continue;
    if (nodeFiles.some(entry => entry.name === `${name}.disabled`)) continue;
    let source: string;
    try {
      source = await readFile(resolve(nodesDirectory, file.name), "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (await disableBrokenUserNode(name, reason)) nodes.push(name);
      continue;
    }
    if (nodeLooksCompatible(name, source)) continue;
    if (await disableBrokenUserNode(name, "静态校验未通过（导出名或宿主 API 不兼容）")) nodes.push(name);
  }

  return { tools, nodes };
}
