import { readFile, realpath, stat } from "@easyvideogen/file";
import { createHash } from "node:crypto";
import { extname, isAbsolute, relative, resolve } from "node:path";

// ACT: 工作区摘要只描述当前画布及其素材；其他画布、其他分支和历史素材不能成为当前制作的依据。
// 每轮有总超时；读取、解析和缓存都有上限，缓存按内容 hash 校验，避免等长替换且保留 mtime 时返回旧摘要。
const maxCanvasBytes = 12 * 1024 * 1024;
// ACT: 用途保护需要覆盖当前画布全部参考图（不只是前几个），单独保留大上限防滥用，超限只少保护不报错。
const maxAssets = 200;
const inventoryTimeoutMs = 2500;
const canvasCacheSize = 64;
const mediaExtensions = new Set([
  ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v",
  ".png", ".jpg", ".jpeg", ".jfif", ".webp", ".gif", ".bmp", ".svg", ".ico", ".avif", ".tif", ".tiff", ".heic", ".heif", ".apng",
  ".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg",
]);

type CanvasBrief = { file: string; nodes: number; edges: number; recent: string[]; assets: string[]; current?: boolean };
type CanvasCandidate = { path: string; file: string; size: number; mtimeMs: number };
type CanvasCacheEntry = { hash: string; brief?: Omit<CanvasBrief, "file" | "current"> };
const canvasCache = new Map<string, CanvasCacheEntry>();

function abortError(signal?: AbortSignal) {
  signal?.throwIfAborted();
}

function normalizeCanvasId(value: string | undefined, directory: string) {
  if (!value?.trim()) return undefined;
  const normalized = value.trim().replace(/\\/g, "/").replace(/^\.?\//, "");
  if (!isAbsolute(normalized)) return normalized;
  const local = relative(directory, normalized).replace(/\\/g, "/");
  return local && !local.startsWith("../") && local !== ".." ? local : undefined;
}

async function candidateFor(path: string, directory: string, signal?: AbortSignal): Promise<CanvasCandidate | undefined> {
  abortError(signal);
  const info = await stat(path).catch(() => undefined);
  abortError(signal);
  if (!info?.isFile() || info.size > maxCanvasBytes) return undefined;
  return { path, file: relative(directory, path).replace(/\\/g, "/"), size: info.size, mtimeMs: info.mtimeMs };
}

function mediaAssetOf(value: unknown) {
  if (typeof value !== "string" || !value.trim() || /^[a-z][a-z\d+.-]*:/i.test(value) || isAbsolute(value)) return undefined;
  const normalized = value.trim().replace(/\\/g, "/").replace(/^\.?\//, "");
  if (!normalized || normalized.split("/").some(part => part === ".." || part === "")) return undefined;
  return mediaExtensions.has(extname(normalized).toLowerCase()) ? normalized : undefined;
}

function collectCanvasAssets(nodes: unknown) {
  const found = new Set<string>();
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || typeof node !== "object") continue;
    const data = (node as { data?: unknown }).data;
    if (!data || typeof data !== "object") continue;
    const outputs = (data as { outputs?: unknown }).outputs;
    if (outputs && typeof outputs === "object") {
      for (const output of Object.values(outputs)) {
        const value = output && typeof output === "object" ? (output as { value?: unknown }).value : undefined;
        const url = value && typeof value === "object" ? (value as { url?: unknown }).url : undefined;
        const asset = mediaAssetOf(url);
        if (asset) found.add(asset);
      }
    }
    const versions = (data as { versions?: unknown }).versions;
    if (Array.isArray(versions)) {
      for (const version of versions) {
        if (!version || typeof version !== "object" || (version as { state?: unknown }).state !== "active") continue;
        const media = (version as { media?: unknown }).media;
        const asset = media && typeof media === "object" ? mediaAssetOf((media as { url?: unknown }).url) : undefined;
        if (asset) found.add(asset);
      }
    }
  }
  return [...found].slice(0, maxAssets);
}

function parseCanvasBrief(snapshot: unknown): Omit<CanvasBrief, "file" | "current"> | undefined {
  if (!snapshot || typeof snapshot !== "object" || (snapshot as { easyvideogenCanvas?: unknown }).easyvideogenCanvas !== true) return undefined;
  const nodes = Array.isArray((snapshot as { nodes?: unknown }).nodes) ? (snapshot as { nodes: { data?: { label?: unknown } }[] }).nodes : [];
  const edges = Array.isArray((snapshot as { edges?: unknown }).edges) ? (snapshot as { edges: unknown[] }).edges : [];
  const labels = nodes.flatMap(node => typeof node?.data?.label === "string" && node.data.label.trim() ? [node.data.label.trim()] : []);
  return { nodes: nodes.length, edges: edges.length, recent: labels.slice(-3), assets: collectCanvasAssets(nodes) };
}

async function readCanvasBrief(candidate: CanvasCandidate, signal?: AbortSignal): Promise<CanvasBrief | undefined> {
  abortError(signal);
  let content: string;
  try {
    content = await readFile(candidate.path, { encoding: "utf8", signal });
  } catch {
    abortError(signal);
    return undefined;
  }
  // ACT: 缓存必须内容敏感：等长替换并保留 mtime 时旧缓存不能复用。
  const hash = createHash("sha256").update(content).digest("hex");
  const cached = canvasCache.get(candidate.path);
  let brief: Omit<CanvasBrief, "file" | "current"> | undefined;
  if (cached && cached.hash === hash) {
    brief = cached.brief;
  } else {
    abortError(signal);
    try {
      brief = parseCanvasBrief(JSON.parse(content));
    } catch {
      abortError(signal);
      brief = undefined;
    }
    if (canvasCache.size >= canvasCacheSize) canvasCache.delete(canvasCache.keys().next().value!);
    canvasCache.set(candidate.path, { hash, brief });
  }
  return brief ? { ...brief, file: candidate.file } : undefined;
}

async function assetsWithinWorkspace(root: string, assets: string[], signal?: AbortSignal) {
  abortError(signal);
  const checked = await Promise.all(assets.map(async (asset) => {
    try {
      const real = await realpath(resolve(root, asset));
      const local = relative(root, real).replace(/\\/g, "/");
      if (!local || local === ".." || local.startsWith("../") || isAbsolute(local)) return undefined;
      return asset;
    } catch (error) {
      // ACT: 尚不存在/已删除的目标无法注入内容，保留路径供用途保护匹配；越界软链一律剔除。
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? asset : undefined;
    }
  }));
  abortError(signal);
  return checked.filter((asset): asset is string => Boolean(asset));
}

/** 把画布路径解析为工作区内真实文件；软链越界或不存在时返回 undefined，绝不跟随到工作区外。 */
async function resolveCanvasTarget(root: string, currentFile: string) {
  const path = resolve(root, currentFile);
  const local = relative(root, path).replace(/\\/g, "/");
  if (!local || local === ".." || local.startsWith("../") || isAbsolute(local)) return { outside: true as const };
  let real: string;
  try { real = await realpath(path); }
  catch { return { missing: true as const }; }
  const realLocal = relative(root, real).replace(/\\/g, "/");
  if (!realLocal || realLocal === ".." || realLocal.startsWith("../") || isAbsolute(realLocal)) return { outside: true as const };
  return { path: real };
}

/** 读取当前画布 active 素材路径，供图片上下文按业务用途保护当前锚点/首尾帧；不读取其他画布。 */
export async function readCurrentCanvasAssetPaths(directory: string, currentCanvasId?: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(inventoryTimeoutMs);
  const callSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const currentFile = normalizeCanvasId(currentCanvasId, directory);
  if (!currentFile) return [];
  try {
    const root = await realpath(directory);
    const target = await resolveCanvasTarget(root, currentFile);
    if (!("path" in target) || !target.path) return [];
    const candidate = await candidateFor(target.path, root, callSignal);
    const brief = candidate ? await readCanvasBrief(candidate, callSignal) : undefined;
    return brief ? await assetsWithinWorkspace(root, brief.assets, callSignal) : [];
  } catch {
    return [];
  }
}

/**
 * 生成每轮消息注入的工作区摘要：只描述当前会话绑定的画布及其当前素材/节点。
 * 不再扫描其他画布、最近素材目录或历史成片，避免新项目被旧画布的人物、场景和制作线索污染。
 */
export async function describeWorkspaceInventory(directory: string, signal?: AbortSignal, currentCanvasId?: string) {
  const timeout = AbortSignal.timeout(inventoryTimeoutMs);
  const callSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const currentFile = normalizeCanvasId(currentCanvasId, directory);
  try {
    abortError(callSignal);
    if (!currentFile) {
      return "当前会话尚未绑定画布；未读取其他画布或工作区模板，动手前以当前画布和用户要求为准。";
    }
    const root = await realpath(directory);
    const target = await resolveCanvasTarget(root, currentFile);
    if ("outside" in target) return "当前画布路径不在本次工作区内，已跳过盘点。";
    if ("missing" in target) return `当前画布 ${currentFile} 尚未读取到有效内容；未读取其他画布或素材。`;
    const candidate = await candidateFor(target.path, root, callSignal);
    const brief = candidate ? await readCanvasBrief(candidate, callSignal) : undefined;
    if (!brief) return `当前画布 ${currentFile} 尚未读取到有效内容；未读取其他画布或素材。`;
    const assets = await assetsWithinWorkspace(root, brief.assets, callSignal);
    const recent = brief.recent.length ? `，最近节点：${brief.recent.join("、")}` : "";
    const canvasLine = `当前画布：${brief.file}（${brief.nodes} 节点 / ${brief.edges} 连线${recent}）`;
    const assetsLine = assets.length
      ? `当前画布素材（${assets.length}）：${assets.map(asset => asset.split("/").pop() ?? asset).join("、")}`
      : "当前画布尚未登记图片、视频或音频素材";
    const summary = `${canvasLine}；${assetsLine}；其他画布未纳入本次制作依据`;
    return summary.length > 600 ? `${summary.slice(0, 599)}…` : summary;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (callSignal.aborted) return "当前画布清单读取超时，已跳过本轮盘点；动手前以实际读取为准，不要沿用其他画布信息。";
    throw error;
  }
}
