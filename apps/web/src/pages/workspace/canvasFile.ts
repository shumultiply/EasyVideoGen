import axios from "axios";
import type useWorkspaceFiles from "@/lib/workspaceFiles";
import { canvasMarkerHeaderPattern, hasCanvasMarker } from "./canvasBrand";

type CanvasAssetNode = { id: string; data?: unknown };

export function getCanvasAssetDirectories(nodes: CanvasAssetNode[], retainedNodes: CanvasAssetNode[]) {
  const retained = new Set(retainedNodes.map(node => node.id.toLowerCase()));
  // ACT: 角色/风格资产目录是工作区级资源，不属于任何节点，排除在画布清理外
  retained.add("characters");
  retained.add("styles");
  const pending = retainedNodes.map(node => node.data);
  const visited = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      const parts = value.replaceAll("\\", "/").split("/").filter(part => part && part !== ".");
      if (parts[0]?.toLowerCase() === "assets" && parts[1] && !parts.includes("..")) retained.add(parts[1].toLowerCase());
    } else if (value && typeof value === "object" && !visited.has(value)) {
      visited.add(value);
      for (const item of Object.values(value)) pending.push(item);
    }
  }
  // ACT: 仅清理节点所属目录，不把引用路径当作目录归属，避免误删 assets/generated 等共享目录。
  return [...new Set(nodes.map(node => node.id))]
    .filter(id => id && !/[<>:"/\\|?*\x00-\x1f]/.test(id) && !/[. ]$/.test(id)
      && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id) && !retained.has(id.toLowerCase()))
    .map(id => `assets/${id}`);
}

/**
 * ACT: 画布文件分类必须把「不是画布」和「损坏/不可解析」分开。
 * 损坏画布不能当成普通 JSON 静默跳过，否则会被当成“项目里没有画布”并自动新建画布顶替。
 */
export type CanvasFileClassification =
  | { kind: "canvas" }
  | { kind: "other" }
  | { kind: "corrupt"; reason: string }
  | { kind: "missing" };

export async function classifyCanvasFile(files: Pick<ReturnType<typeof useWorkspaceFiles>, "readText">, path: string, signal?: AbortSignal): Promise<CanvasFileClassification> {
  try {
    signal?.throwIfAborted();
    const headerBytes = 4096;
    const header = await files.readText(path, headerBytes, signal);
    signal?.throwIfAborted();
    if (!/^\s*\{/.test(header)) return { kind: "other" };
    // ACT: 自有保存格式将标记置于根对象首字段；兼容旧品牌标记，其它顺序完整解析，避免嵌套标记误判。
    // ACT: 首字段命中只代表“看起来是画布”，文件小于读取上限时 header 就是全文，
    // 必须再完整解析一次，否则被截断的画布会伪装成有效画布，打开时才失败、列表里看不到损坏。
    if (canvasMarkerHeaderPattern().test(header)) {
      if (new TextEncoder().encode(header).byteLength >= headerBytes) return { kind: "canvas" };
      try {
        JSON.parse(header.trimStart());
        return { kind: "canvas" };
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return { kind: "corrupt", reason: canvasCorruptReason(error) };
      }
    }
    try {
      return hasCanvasMarker(JSON.parse(header.trimStart())) ? { kind: "canvas" } : { kind: "other" };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // ACT: 文件小于读取上限时 header 已是完整内容，解析失败就是损坏，不能当成“不是画布”。
      if (new TextEncoder().encode(header).byteLength < headerBytes) return { kind: "corrupt", reason: canvasCorruptReason(error) };
    }
    const content = await files.readText(path, undefined, signal);
    signal?.throwIfAborted();
    try {
      return hasCanvasMarker(JSON.parse(content.trimStart())) ? { kind: "canvas" } : { kind: "other" };
    } catch (error) {
      if (error instanceof SyntaxError) return { kind: "corrupt", reason: canvasCorruptReason(error) };
      throw error;
    }
  } catch (error) {
    signal?.throwIfAborted();
    // ACT: 扫描期间已消失或不可作为文件读取的条目跳过，权限及其他 IO 错误继续抛出。
    if (axios.isAxiosError(error) && [400, 404].includes(error.response?.status ?? 0)) return { kind: "missing" };
    throw error;
  }
}

/** JSON 解析失败的用户可见原因：保留原始解析信息，前面补一条可操作的说明。 */
export function canvasCorruptReason(error: SyntaxError) {
  const detail = error.message.replace(/^JSON\.parse:\s*/i, "").trim();
  return detail ? `JSON 无法解析（${detail}）` : "JSON 无法解析";
}

/** 兼容既有调用方：损坏画布按“不是画布”返回，由画布菜单单独保留并提示，避免其它面板误当成可编辑画布。 */
export async function isCanvasFile(files: Pick<ReturnType<typeof useWorkspaceFiles>, "readText">, path: string, signal?: AbortSignal) {
  const classification = await classifyCanvasFile(files, path, signal);
  if (classification.kind === "missing") return;
  return classification.kind === "canvas";
}
