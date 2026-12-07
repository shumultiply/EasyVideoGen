import { readFile, readdir, stat, type Dirent } from "@easyvideogen/file";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

// ACT: 工作区清单只做“有没有、有多少、最近是什么”的提示，不解析业务字段。
// 每轮有总超时；枚举、stat、读取、解析和缓存都有上限，先按 mtime/size 筛选再读少量候选。
const maxCanvasFiles = 12;
const maxCanvasCandidates = 48;
const maxCanvasBytes = 12 * 1024 * 1024;
const maxCanvasReadBytes = 24 * 1024 * 1024;
const maxCanvasDirs = 20;
const maxCanvasEntries = 200;
const maxAssets = 8;
const maxAssetEntries = 240;
const maxAssetDirs = 24;
const inventoryTimeoutMs = 2500;
const canvasCacheSize = 64;
const mediaExtensions = new Set([".mp4", ".mov", ".webm", ".png", ".jpg", ".jpeg", ".webp", ".mp3", ".wav"]);

type CanvasBrief = { file: string; nodes: number; edges: number; recent: string[]; current?: boolean };
type CanvasCandidate = { path: string; file: string; size: number; mtimeMs: number };
type CanvasCacheEntry = { size: number; mtimeMs: number; brief?: Omit<CanvasBrief, "file" | "current"> };
const canvasCache = new Map<string, CanvasCacheEntry>();

function abortError(signal?: AbortSignal) {
  signal?.throwIfAborted();
}

const readDirents = readdir as unknown as (path: string, options: { withFileTypes: true; signal?: AbortSignal }) => Promise<Dirent[]>;

async function readDirectory(directory: string, signal?: AbortSignal): Promise<Dirent[]> {
  return readDirents(directory, { withFileTypes: true, signal }).catch((error: NodeJS.ErrnoException) => {
    if (signal?.aborted) throw error;
    return [];
  });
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

async function listCanvasCandidates(directory: string, currentFile: string | undefined, signal?: AbortSignal) {
  const files: CanvasCandidate[] = [];
  const seenDirs = new Set<string>();
  const addFile = async (path: string) => {
    if (files.length >= maxCanvasCandidates || files.some(item => item.path === path)) return;
    const candidate = await candidateFor(path, directory, signal);
    if (candidate) files.push(candidate);
  };
  // ACT: 当前画布先登记，之后按目录顺序枚举多少都不会把它挤掉。
  if (currentFile) {
    const path = resolve(directory, currentFile);
    if (path === directory || path.startsWith(`${directory}${sep}`)) await addFile(path);
  }
  const scan = async (target: string, depth: number) => {
    if (files.length >= maxCanvasCandidates || seenDirs.size >= maxCanvasDirs) return;
    seenDirs.add(target);
    const entries = await readDirectory(target, signal);
    for (const entry of entries.slice(0, maxCanvasEntries)) {
      abortError(signal);
      if (files.length >= maxCanvasCandidates) return;
      if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".json") continue;
      await addFile(join(target, entry.name));
    }
    if (depth <= 0) return;
    for (const entry of entries.slice(0, maxCanvasEntries)) {
      abortError(signal);
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "assets" || entry.name === "work" || entry.name === "node_modules") continue;
      await scan(join(target, entry.name), depth - 1);
    }
  };
  // 画布可以放在一级子目录；只下探一层，其余目录按需由 Agent 自己查。
  await scan(directory, 1);
  return files;
}

function parseCanvasBrief(snapshot: unknown): Omit<CanvasBrief, "file" | "current"> | undefined {
  if (!snapshot || typeof snapshot !== "object" || (snapshot as { easyvideogenCanvas?: unknown }).easyvideogenCanvas !== true) return undefined;
  const nodes = Array.isArray((snapshot as { nodes?: unknown }).nodes) ? (snapshot as { nodes: { data?: { label?: unknown } }[] }).nodes : [];
  const edges = Array.isArray((snapshot as { edges?: unknown }).edges) ? (snapshot as { edges: unknown[] }).edges : [];
  const labels = nodes.flatMap(node => typeof node?.data?.label === "string" && node.data.label.trim() ? [node.data.label.trim()] : []);
  return { nodes: nodes.length, edges: edges.length, recent: labels.slice(-3) };
}

async function readCanvasBrief(candidate: CanvasCandidate, signal?: AbortSignal): Promise<CanvasBrief | undefined> {
  const cached = canvasCache.get(candidate.path);
  let brief: Omit<CanvasBrief, "file" | "current"> | undefined;
  if (cached && cached.size === candidate.size && cached.mtimeMs === candidate.mtimeMs) {
    brief = cached.brief;
  } else {
    abortError(signal);
    try {
      const content = await readFile(candidate.path, { encoding: "utf8", signal });
      brief = parseCanvasBrief(JSON.parse(content));
    } catch {
      abortError(signal);
      brief = undefined;
    }
    if (canvasCache.size >= canvasCacheSize) canvasCache.delete(canvasCache.keys().next().value!);
    canvasCache.set(candidate.path, { size: candidate.size, mtimeMs: candidate.mtimeMs, brief });
  }
  return brief ? { ...brief, file: candidate.file } : undefined;
}

async function listRecentAssets(directory: string, signal?: AbortSignal) {
  const root = resolve(directory, "assets");
  const names: { name: string; time: number }[] = [];
  const seenDirs = new Set<string>();
  let scanned = 0;
  const scan = async (target: string, depth: number) => {
    if (seenDirs.size >= maxAssetDirs || scanned >= maxAssetEntries) return;
    seenDirs.add(target);
    const entries = await readDirectory(target, signal);
    for (const entry of entries.slice(0, maxAssetEntries)) {
      abortError(signal);
      if (scanned >= maxAssetEntries) return;
      if (entry.name.startsWith(".")) continue;
      const path = join(target, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) await scan(path, depth - 1);
        continue;
      }
      if (!mediaExtensions.has(extname(entry.name).toLowerCase())) continue;
      scanned++;
      const info = await stat(path).catch(() => undefined);
      abortError(signal);
      if (info?.isFile()) names.push({ name: entry.name, time: info.mtimeMs });
    }
  };
  await scan(root, 1);
  return names.sort((left, right) => right.time - left.time).slice(0, maxAssets);
}

/**
 * 生成每轮消息注入的工作区摘要：画布、最近素材、成片线索。
 * 让 Agent 在动手前知道工作区里已经有什么，不必依赖单个画布摘要或自己 ls。
 */
export async function describeWorkspaceInventory(directory: string, signal?: AbortSignal, currentCanvasId?: string) {
  const timeout = AbortSignal.timeout(inventoryTimeoutMs);
  const callSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const currentFile = normalizeCanvasId(currentCanvasId, directory);
  try {
    const [canvasFiles, assets] = await Promise.all([listCanvasCandidates(directory, currentFile, callSignal), listRecentAssets(directory, callSignal)]);
    // ACT: 当前画布优先，其余按 mtime 从新到旧；避免固定目录顺序截掉当前画布。
    const ordered = [...canvasFiles].sort((left, right) => (left.file === currentFile ? -1 : right.file === currentFile ? 1 : 0) || right.mtimeMs - left.mtimeMs);
    const briefs: CanvasBrief[] = [];
    let readBytes = 0;
    for (const candidate of ordered.slice(0, maxCanvasFiles)) {
      abortError(callSignal);
      if (readBytes >= maxCanvasReadBytes) break;
      const brief = await readCanvasBrief(candidate, callSignal);
      if (!brief) continue;
      briefs.push({ ...brief, ...(candidate.file === currentFile ? { current: true } : {}) });
      readBytes += candidate.size;
    }
    const lines: string[] = [];
    if (briefs.length) {
      lines.push(`画布（${briefs.length}）：${briefs.map(brief => {
        const recent = brief.recent.length ? `，最近：${brief.recent.join("、")}` : "";
        return `${brief.file}（${brief.nodes} 节点 / ${brief.edges} 连线${recent}${brief.current ? "，当前" : ""}）`;
      }).join("；")}`);
    } else {
      lines.push("画布：暂无");
    }
    lines.push(assets.length
      ? `最近素材（${assets.length}）：${assets.map(asset => asset.name).join("、")}`
      : "素材：assets 下暂无图片或音视频");
    const summary = lines.join("；");
    return summary.length > 600 ? `${summary.slice(0, 599)}…` : summary;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (callSignal.aborted) return "工作区清单读取超时，已跳过本轮盘点；动手前以实际读取为准。";
    throw error;
  }
}
