import { readFile, realpath } from "@easyvideogen/file";
import { isAbsolute, relative, resolve } from "node:path";
import type { SubjectAnchor } from "@/agent/runtime/productionState";

type CanvasNode = {
  id?: unknown;
  type?: unknown;
  outputs?: Record<string, { dataType?: unknown; value?: unknown }>;
  data?: {
    characterId?: unknown;
    view?: unknown;
    versions?: { state?: unknown; version?: unknown; media?: { url?: unknown; mimeType?: unknown } }[];
    outputs?: Record<string, { dataType?: unknown; value?: unknown }>;
  };
};

function normalizedPath(value: string) {
  return value.trim().replaceAll("\\", "/").replace(/^\.?\//, "");
}

/** 当前画布上的 active 人物锚点：只读真实画布文件，不采用请求自报的版本。 */
async function readCanvasAnchors(cwd: string, canvasPath: string): Promise<SubjectAnchor[]> {
  if (!canvasPath.trim()) return [];
  const root = await realpath(cwd).catch(() => undefined);
  if (!root) return [];
  const target = await realpath(resolve(root, canvasPath)).catch(() => undefined);
  if (!target) return [];
  const offset = relative(root, target).replaceAll("\\", "/");
  if (!offset || offset === ".." || offset.startsWith("../") || isAbsolute(offset)) return [];
  let parsed: { nodes?: unknown };
  try {
    parsed = JSON.parse(await readFile(target, "utf8")) as { nodes?: unknown };
  } catch {
    return [];
  }
  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes as CanvasNode[] : [];
  const anchors: SubjectAnchor[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const data = node.data ?? {};
    const type = typeof node.type === "string" ? node.type : "";
    const characterId = typeof data.characterId === "string" && data.characterId.trim() ? data.characterId.trim() : undefined;
    if (!characterId && !type.endsWith("characterAnchorNode")) continue;
    const versions = Array.isArray(data.versions) ? data.versions : [];
    const active = versions.find(version => version?.state === "active");
    let path = typeof active?.media?.url === "string" && active.media.url ? active.media.url : undefined;
    let mimeType = typeof active?.media?.mimeType === "string" ? active.media.mimeType : undefined;
    if (!path) {
      // 有版本台账却没有 active 版本时，旧 outputs 只是历史产物，不能当当前人物锚点。
      if (versions.length) continue;
      const outputs = { ...(node.outputs ?? {}), ...(data.outputs ?? {}) };
      for (const output of Object.values(outputs)) {
        const value = output?.value as { url?: unknown; mimeType?: unknown } | undefined;
        if (output?.dataType === "IMAGE" && typeof value?.url === "string" && value.url) {
          path = value.url;
          if (typeof value.mimeType === "string") mimeType = value.mimeType;
          break;
        }
      }
    }
    if (!path) continue;
    anchors.push({
      subjectId: characterId ?? "",
      ...(characterId ? { characterId } : {}),
      ...(data.view === "front" || data.view === "side" || data.view === "back" ? { view: data.view } : {}),
      ...(typeof node.id === "string" && node.id ? { nodeId: node.id } : {}),
      ...(typeof active?.version === "number" ? { version: active.version } : {}),
      path: normalizedPath(path),
      ...(mimeType ? { mimeType } : {}),
    });
  }
  return anchors;
}

/** 读取画布上全部 active 人物锚点（供角色母版审查对照同角色锚点）。 */
export async function readCanvasSubjectAnchors(cwd: string, canvasPath: string | undefined): Promise<SubjectAnchor[]> {
  if (!canvasPath) return [];
  return readCanvasAnchors(cwd, canvasPath);
}

/**
 * 独立读取当前有效人物锚点并映射到候选的 subjectId：
 * 生成时记录了 characterId/nodeId/path 的按真实节点匹配；旧无 characterId 锚点按节点/路径匹配。
 * 找不到当前 active 锚点时返回空数组，由调用方按证据不足阻断，不能沿用旧版本。
 */
export async function readCurrentSubjectAnchors(
  cwd: string,
  canvasPath: string | undefined,
  input: { subjectIds?: string[]; generationAnchors?: SubjectAnchor[] },
): Promise<SubjectAnchor[]> {
  if (!canvasPath) return [];
  const anchors = await readCanvasAnchors(cwd, canvasPath);
  if (!anchors.length) return [];
  const result: SubjectAnchor[] = [];
  const add = (anchor: SubjectAnchor, subjectId: string) => {
    const mapped = { ...anchor, subjectId: subjectId || anchor.characterId || anchor.subjectId };
    const key = `${mapped.subjectId}\u0000${mapped.nodeId ?? ""}\u0000${mapped.version ?? ""}\u0000${normalizedPath(mapped.path)}`;
    if (!result.some(item => `${item.subjectId}\u0000${item.nodeId ?? ""}\u0000${item.version ?? ""}\u0000${normalizedPath(item.path)}` === key)) result.push(mapped);
  };
  for (const generated of input.generationAnchors ?? []) {
    const desired = generated.subjectId || generated.characterId || "";
    const matches = anchors.filter(anchor =>
      (generated.characterId && anchor.characterId === generated.characterId)
      || (generated.nodeId && anchor.nodeId === generated.nodeId)
      || normalizedPath(anchor.path) === normalizedPath(generated.path));
    for (const anchor of matches) add(anchor, desired);
  }
  for (const subjectId of input.subjectIds ?? []) {
    if (result.some(anchor => anchor.subjectId === subjectId)) continue;
    for (const anchor of anchors.filter(item => item.characterId === subjectId)) add(anchor, subjectId);
  }
  return result;
}
