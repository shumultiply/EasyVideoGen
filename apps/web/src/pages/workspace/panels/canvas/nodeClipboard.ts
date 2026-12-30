import type { Edge, GraphEdge, GraphNode, Node } from "@vue-flow/core";
import { writeClipboardText } from "@/lib/clipboard";

export const nodeClipboardCommand = /^easyvideogen:paste-node:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ClipboardNode = { type: string; data: Record<string, unknown> };
type ClipboardEntry = { command: string; directory: string; node?: ClipboardNode; nodes?: Node[]; edges?: Edge[] };

const workspaceReferenceKey = /^(?:url|uri|path|.*(?:Path|Url|Directory|Dir))$/i;
/** 即使字段名不是路径，整段文本就是媒体/工程文件时也按引用处理，宁可多拦不放过。 */
const workspaceArtifactPath = /\.(?:mp4|mov|mkv|webm|m4v|avi|wav|mp3|m4a|aac|flac|ogg|opus|png|jpg|jpeg|webp|gif|avif|bmp|svg|srt|vtt|json|edl|otio|fcpxml|mlt)$/i;

function workspaceReferenceValue(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return false;
  // ACT: 超长值无法安全判定时按“可能引用”处理，跨项目粘贴必须 fail-closed。
  if (trimmed.length > 4096) return true;
  // 远程地址不是工作区文件；file://、绝对路径与盘符同样指向本机文件，必须按引用拦截。
  if (/^(?:https?|data|blob|about):/i.test(trimmed)) return false;
  if (/^(?:file:|[a-z]:[\\/]|[/\\]{1,2})/i.test(trimmed)) return true;
  const normalized = trimmed.replaceAll("\\", "/");
  return normalized !== "." && normalized !== "..";
}

function artifactValue(value: string) {
  const trimmed = value.trim();
  return !/\s/.test(trimmed) && workspaceArtifactPath.test(trimmed) && workspaceReferenceValue(trimmed);
}

/**
 * 跨项目粘贴时不能只看 outputs：版本、来源链、文本路径等内部结构同样可能指向工作区文件。
 * 只把路径/URL 类字段的相对值当作引用，避免把提示词里的普通斜杠文本误判成素材路径。
 */
function containsWorkspaceReference(value: unknown, key = "", depth = 0, seen = new WeakSet<object>()): boolean {
  // ACT: 超深/超大结构无法逐项验证时按“可能引用”处理，跨项目粘贴必须 fail-closed。
  if (depth > 32) return true;
  if (typeof value === "string") return (workspaceReferenceKey.test(key) && workspaceReferenceValue(value)) || artifactValue(value);
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > 2000) return true;
    return value.some(item => containsWorkspaceReference(item, key, depth + 1, seen));
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 2000) return true;
  return entries.some(([entryKey, entryValue]) => containsWorkspaceReference(entryValue, entryKey, depth + 1, seen));
}

async function openClipboardDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("easyvideogen.nodeClipboard", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("nodes");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function accessClipboard(entry?: ClipboardEntry) {
  const database = await openClipboardDatabase();
  try {
    return await new Promise<ClipboardEntry | undefined>((resolve, reject) => {
      const transaction = database.transaction("nodes", entry ? "readwrite" : "readonly");
      const store = transaction.objectStore("nodes");
      // ACT: 只保留最近一次快照；旧命令失效，不累计复制历史。
      const request = entry ? store.put(entry, "latest") : store.get("latest");
      transaction.oncomplete = () => resolve(entry ?? request.result);
      transaction.onabort = () => reject(transaction.error ?? new Error("节点剪贴数据读写失败"));
    });
  } finally {
    database.close();
  }
}

export function copyNodeToClipboard(node: Pick<Node, "type" | "data">, directory: string) {
  return copyNodesToClipboard([{ ...node, id: crypto.randomUUID(), position: { x: 0, y: 0 } }], [], directory);
}

export async function copyNodesToClipboard(nodes: Node[], edges: Edge[], directory: string) {
  if (!directory) throw new Error("请先打开项目");
  if (!nodes.length || nodes.some(node => !node.type)) throw new Error("节点类型无效");
  const command = `easyvideogen:paste-node:${crypto.randomUUID()}`;
  const ids = new Set(nodes.map(node => node.id));
  // ACT: 与画布序列化一样移除运行态字段，保留分组、尺寸及节点自定义持久配置。
  const snapshot = JSON.parse(JSON.stringify({
    nodes: nodes.map(node => {
      const { computedPosition, handleBounds, selected, dimensions, isParent, resizing, dragging, events, initialized, ...saved } = node as GraphNode & { initialized?: boolean };
      return { ...saved, data: saved.data ?? {} };
    }),
    edges: edges.filter(edge => ids.has(edge.source) && ids.has(edge.target)).map(edge => {
      const { selected, sourceNode, targetNode, sourceX, sourceY, targetX, targetY, events, ...saved } = edge as GraphEdge;
      return saved;
    }),
  })) as { nodes: Node[]; edges: Edge[] };
  await accessClipboard({ command, directory, ...snapshot });
  await writeClipboardText(command);
}

export async function readClipboardNodes(command: string, directory: string) {
  if (!nodeClipboardCommand.test(command)) return;
  const entry = await accessClipboard();
  if (!entry || entry.command !== command) throw new Error("节点剪贴数据已失效，请重新复制");
  const nodes = entry.nodes ?? (entry.node ? [{ ...entry.node, id: "clipboardNode", position: { x: 0, y: 0 } }] : undefined);
  const edges = entry.edges ?? [];
  if (!Array.isArray(nodes) || !nodes.length || !Array.isArray(edges) || nodes.some(node => !node
    || typeof node.id !== "string" || !node.id || typeof node.type !== "string" || !node.type
    || !node.data || typeof node.data !== "object" || Array.isArray(node.data)
    || !node.position || !Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)
    || (node.parentNode !== undefined && (typeof node.parentNode !== "string" || node.parentNode === node.id)))) {
    throw new Error("节点剪贴数据格式错误，请重新复制");
  }
  const ids = new Set(nodes.map(node => node.id));
  if (ids.size !== nodes.length || nodes.some(node => node.parentNode !== undefined && !ids.has(node.parentNode))
    || edges.some(edge => !edge || typeof edge.id !== "string" || !edge.id || !ids.has(edge.source) || !ids.has(edge.target)
      || (edge.sourceHandle != null && typeof edge.sourceHandle !== "string")
      || (edge.targetHandle != null && typeof edge.targetHandle !== "string"))
    || new Set(edges.map(edge => edge.id)).size !== edges.length) {
    throw new Error("节点剪贴数据格式错误，请重新复制");
  }
  const parents = new Map(nodes.map(node => [node.id, node.parentNode]));
  const checked = new Set<string>();
  for (const node of nodes) {
    const path = new Set<string>();
    let id: string | undefined = node.id;
    while (id && !checked.has(id)) {
      if (path.has(id)) throw new Error("节点剪贴数据格式错误，请重新复制");
      path.add(id);
      id = parents.get(id);
    }
    path.forEach(id => checked.add(id));
  }
  const hasWorkspaceFile = nodes.some(node => containsWorkspaceReference(node.data));
  if (hasWorkspaceFile && entry.directory !== directory) {
    throw new Error(entry.directory ? "此节点引用工作区文件，不能跨项目粘贴" : "节点剪贴数据缺少工作目录，请重新复制");
  }
  return { nodes, edges };
}
