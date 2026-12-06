import type { Edge, Node, ViewportTransform } from "@vue-flow/core";
import axios from "axios";
import type useWorkspaceFiles from "@/lib/workspaceFiles";
import { isCanvasFile } from "@/pages/workspace/canvasFile";
import { canvasSchemaVersion, readCanvas } from "./canvasMigration";

type Files = ReturnType<typeof useWorkspaceFiles>;
type CanvasFile = { easyvideogenCanvas: true; schemaVersion: number; nodes: Node[]; edges: Edge[]; viewport: ViewportTransform };
export type DocumentNode = { canvasPath: string; nodeId: string; label: string; nodeType?: string; parentNode?: string };
export type DocumentNodeOptions = { canvasPath?: string; includeGroups?: boolean; signal?: AbortSignal; onError?: (path: string, error: unknown) => void };

const warnedLegacyVideoEdges = new Set<string>();

// ACT: 已移除 videoNode.in；旧画布残留边在加载时丢弃，同一工作区/画布只告警一次。
export function dropLegacyVideoInputEdges(nodes: Node[], edges: Edge[], directory: string, canvasPath: string) {
  const videoNodeIds = new Set(nodes.filter(node => node.type === "remote-videoNode" || node.type === "videoNode").map(node => node.id));
  const kept = edges.filter(edge => !(edge.targetHandle === "in" && videoNodeIds.has(edge.target)));
  const key = `${directory}\u0000${canvasPath}`;
  if (kept.length !== edges.length && !warnedLegacyVideoEdges.has(key)) {
    warnedLegacyVideoEdges.add(key);
    console.warn(`[画布加载] ${canvasPath} 丢弃 ${edges.length - kept.length} 条指向 videoNode.in 的旧连线（工作区：${directory}）`);
  }
  return kept;
}

export function remapNodeReferences(node: Pick<Node, "data">, ids: ReadonlyMap<string, string>) {
  const remapReference = (value: string) => {
    try {
      const reference = JSON.parse(decodeURIComponent(value));
      if (Array.isArray(reference) && reference.length === 2 && ids.has(reference[0])) return encodeURIComponent(JSON.stringify([ids.get(reference[0]), reference[1]]));
    } catch { /* 普通文本不是节点参考标识。 */ }
    return value;
  };
  if (node.data?.referenceOrder && typeof node.data.referenceOrder === "object") {
    for (const [handle, order] of Object.entries(node.data.referenceOrder)) {
      if (Array.isArray(order)) node.data.referenceOrder[handle] = order.map(value => typeof value === "string" ? remapReference(value) : value);
    }
  }
  if (Array.isArray(node.data?.promptModel)) for (const line of node.data.promptModel) {
    if (!Array.isArray(line)) continue;
    for (const tag of line) if (tag?.type === "Custom" && typeof tag.html === "string") {
      tag.html = tag.html.replace(/(data-reference-id=["'])([^"']+)(["'])/g, (_match: string, before: string, value: string, after: string) => before + remapReference(value) + after);
    }
  }
  // ACT: 复制/粘贴/整画布复制时，storyboard 的场景/人物/道具引用必须跟节点一起重映射；
  // 只替换本次一起复制的节点，指向外部节点的引用保持原 ID。
  const remapId = (value: unknown) => typeof value === "string" && ids.has(value) ? ids.get(value)! : value;
  const storyboard = node.data?.easyvideogenStoryboard;
  if (storyboard && typeof storyboard === "object") {
    if (typeof storyboard.sceneRef === "string") storyboard.sceneRef = remapId(storyboard.sceneRef) as string;
    for (const key of ["characterRefs", "propRefs"] as const) {
      if (Array.isArray(storyboard[key])) storyboard[key] = storyboard[key].map(remapId);
    }
  }
  // 正文里的结构化 JSON 与 data.easyvideogenStoryboard 必须一致；只处理同时出现三组分镜引用字段的 JSON 块。
  const remapStoryboardText = (text: string) => {
    if (!text.includes("sceneRef") && !text.includes("characterRefs") && !text.includes("propRefs")) return text;
    return text.replace(/(### 结构化数据\s*```json\s*)([\s\S]*?)(```)/i, (match: string, before: string, body: string, after: string) => {
      try {
        const payload = JSON.parse(body) as { sceneRef?: unknown; characterRefs?: unknown; propRefs?: unknown };
        if (payload.sceneRef !== undefined) payload.sceneRef = remapId(payload.sceneRef);
        for (const key of ["characterRefs", "propRefs"] as const) {
          if (Array.isArray(payload[key])) payload[key] = payload[key].map(remapId);
        }
        return `${before}${JSON.stringify(payload, null, 2)}\n${after}`;
      } catch {
        return match;
      }
    });
  };
  if (typeof node.data?.textSnapshot === "string") node.data.textSnapshot = remapStoryboardText(node.data.textSnapshot);
  if (node.data?.outputs && typeof node.data.outputs === "object") {
    for (const output of Object.values(node.data.outputs) as { value?: unknown }[]) {
      if (output && typeof output === "object" && typeof output.value === "string") output.value = remapStoryboardText(output.value);
    }
  }
}

export async function findRemainingCanvas(files: Files, excludedPath: string, signal?: AbortSignal) {
  const folders = [""];
  for (const folder of folders) {
    const { entries } = await files.list(folder, signal);
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.path === excludedPath || entry.path.startsWith(`${excludedPath}/`)) continue;
      if (entry.type === "directory") {
        if (!["assets", ".agent"].includes(entry.name.toLowerCase())) folders.push(entry.path);
      } else if (/\.json$/i.test(entry.name) && await isCanvasFile(files, entry.path, signal)) {
        return { id: entry.path, name: entry.name.slice(0, -5) };
      }
    }
  }
}

export async function readCanvasFiles(files: Files, path = "", options: Omit<DocumentNodeOptions, "canvasPath"> = {}) {
  const { signal, onError } = options;
  signal?.throwIfAborted();
  const entries = path ? (await files.list(path.slice(0, path.lastIndexOf("/") + 1), signal)).entries.filter(entry => entry.path === path) : (await files.list("", signal)).entries;
  signal?.throwIfAborted();
  if (path && !entries.length) throw new Error("文件或目录不存在");
  const canvases: { id: string; name: string; data: CanvasFile; readOnly: boolean }[] = [];
  for (let index = 0; index < entries.length; index++) {
    signal?.throwIfAborted();
    const entry = entries[index]!;
    try {
      if (entry.type === "directory") {
        if (entry.name.toLowerCase() !== "assets") entries.push(...(await files.list(entry.path, signal)).entries);
        continue;
      }
      if (!/\.json$/i.test(entry.name) || !await isCanvasFile(files, entry.path, signal)) continue;
      const source = await files.readJson<unknown>(entry.path, signal);
      signal?.throwIfAborted();
      const { data, readOnly } = readCanvas(source);
      if (data.nodes.some(node => !node || typeof node.id !== "string" || !node.id || /[\\/\0]/.test(node.id) || [".", ".."].includes(node.id))) {
        throw new Error(`画布文件格式无效：${entry.path}`);
      }
      const ids = new Set(data.nodes.map(node => node.id));
      if (ids.size !== data.nodes.length || data.edges.some(edge => !edge || !ids.has(edge.source) || !ids.has(edge.target))) throw new Error(`画布节点或连线无效：${entry.path}`);
      canvases.push({ id: entry.path, name: entry.name.slice(0, -5), data, readOnly });
    } catch (error) {
      signal?.throwIfAborted();
      if (!onError || axios.isCancel(error) || error instanceof Error && error.name === "AbortError") throw error;
      onError(entry.path, error);
    }
  }
  return canvases;
}

export async function copyCanvasFiles(files: Files, path: string, target: string) {
  const canvases = await readCanvasFiles(files, path);
  if (canvases.some(canvas => canvas.readOnly)) throw new Error("高版本画布已只读打开，无法转换为当前版本副本");
  if (!canvases.length) { await files.copy(path, target); return []; }
  const temporary = `.easyvideogenCopy${crypto.randomUUID()}`;
  const root = canvases.length ? (await files.list()).entries : [];
  const assets = root.some(entry => entry.type === "directory" && entry.path === "assets") ? (await files.list("assets")).entries : [];
  const owned = new Set(assets.filter(entry => entry.type === "directory").map(entry => entry.name));
  const copiedAssets: string[] = [];
  let createdAssets = false;
  let copied = false;
  try {
    await files.copy(path, temporary);
    copied = true;
    for (const canvas of canvases) {
      const ids = new Map(canvas.data.nodes.map(node => [node.id, crypto.randomUUID()]));
      const paths = new Map<string, string>();
      for (const [id, next] of ids) {
        if (!owned.has(id)) continue;
        const destination = `assets/${next}`;
        await files.copy(`assets/${id}`, destination);
        copiedAssets.push(destination);
        paths.set(`assets/${id}`, destination);
      }
      // ACT: 节点所属素材整体独立复制；未归属本画布节点的公共素材继续引用原文件。
      const remapPath = (value: string) => {
        const normalized = value.replaceAll("\\", "/");
        for (const [source, destination] of paths) if (normalized === source || normalized.startsWith(`${source}/`)) return destination + normalized.slice(source.length);
        return value;
      };
      const remapData = (value: unknown): unknown => {
        if (typeof value === "string") return remapPath(value);
        if (Array.isArray(value)) return value.map(remapData);
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remapData(item)]));
        return value;
      };
      for (const node of canvas.data.nodes) {
        const id = node.id;
        const textPath = node.data?.textPath;
        node.id = ids.get(id)!;
        if (node.parentNode) node.parentNode = ids.get(node.parentNode) ?? node.parentNode;
        Object.assign(node, { selected: false });
        Reflect.deleteProperty(node, "initialized");
        node.data = remapData(node.data) as Node["data"];
        if (typeof textPath === "string") {
          const destination = `assets/${node.id}/content.md`;
          if (remapPath(textPath) !== destination) {
            if (!root.some(entry => entry.path === "assets") && !createdAssets) {
              createdAssets = await files.mkdir("assets").then(() => true, (error: { response?: { data?: { data?: { code?: string } } } }) => {
                if (error.response?.data?.data?.code !== "EEXIST") throw error;
                return false;
              });
              root.push({ name: "assets", path: "assets", type: "directory" });
            }
            if (!copiedAssets.includes(`assets/${node.id}`)) {
              await files.mkdir(`assets/${node.id}`);
              copiedAssets.push(`assets/${node.id}`);
            }
            await files.copy(textPath, destination);
          }
          node.data.textPath = destination;
        }
        remapNodeReferences(node, ids);
      }
      for (const edge of canvas.data.edges) Object.assign(edge, { id: crypto.randomUUID(), source: ids.get(edge.source)!, target: ids.get(edge.target)!, selected: false });
      const suffix = canvas.id.slice(path.length);
      await files.writeJson(temporary + suffix, { ...canvas.data, schemaVersion: canvasSchemaVersion });
      canvas.id = target + suffix;
      canvas.name = canvas.id.split("/").at(-1)!.slice(0, -5);
    }
    // 所有正文、素材和引用完成后才发布副本，目标已存在时仍由 rename 拒绝覆盖。
    await files.rename(temporary, target);
    copied = false;
    return canvases.map(({ id, name }) => ({ id, name }));
  } catch (error) {
    const cleanup = await Promise.allSettled([...copiedAssets, ...(copied ? [temporary] : [])].map(path => files.remove(path, true)));
    if (createdAssets) cleanup.push(...await Promise.allSettled([files.remove("assets")]));
    if (cleanup.some(result => result.status === "rejected")) throw new Error(`复制失败且部分副本未能清理，请检查“${target}”：${error instanceof Error ? error.message : "文件操作失败"}`);
    throw error;
  }
}
