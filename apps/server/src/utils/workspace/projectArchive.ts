import { lstat, readFile, readdir, realpath } from "@easyvideogen/file";
import { join } from "node:path";
import { skillZip } from "@/utils/plugins/install";
import { isWithin } from "@/utils/workspace/files";

export const PROJECT_MANIFEST_FILE = "easyvideogen.project.json";
export const PROJECT_SCHEMA_VERSION = 1;
export const PROJECT_MAX_BYTES = 512 * 1024 * 1024;
export const PROJECT_MAX_ENTRIES = 20000;

const maxCanvasBytes = 20 * 1024 * 1024;
const canvasMarkerPattern = /"easyvideogenCanvas"\s*:\s*true/;
// ACT: 仅扫描画布中承载文件引用的字段，避免把提示词里出现的路径当成必须打包的资产。
const assetReferenceKeys = new Set([
  "textPath", "contentPath", "url", "filePath", "localPath", "path", "src", "file",
  "imagePath", "videoPath", "audioPath", "coverPath", "assetPath", "outputPath",
]);

function invalid(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export type ProjectManifest = {
  format: "easyvideogen-project";
  schemaVersion: number;
  easyvideogenVersion?: string;
  exportedAt?: string;
  name?: string;
  canvasFiles?: string[];
  fileCount?: number;
  totalBytes?: number;
};

export type CanvasDocument = {
  easyvideogenCanvas: true;
  nodes: { id: string; [key: string]: unknown }[];
  edges: { source: string; target: string; [key: string]: unknown }[];
  viewport: { x: number; y: number; zoom: number; [key: string]: unknown };
  [key: string]: unknown;
};

export type CanvasEntry = { path: string; canvas: CanvasDocument };

export function decodeProjectZip(bytes: Uint8Array) {
  try {
    return skillZip(bytes, { maxBytes: PROJECT_MAX_BYTES, maxEntries: PROJECT_MAX_ENTRIES });
  } catch (error) {
    if (error instanceof Error) {
      error.message = error.message.replaceAll("技能包", "项目包").replaceAll("技能", "项目").replaceAll("插件", "项目");
    }
    throw error;
  }
}

export function readProjectManifest(files: Map<string, Uint8Array>): ProjectManifest | undefined {
  const raw = files.get(PROJECT_MANIFEST_FILE);
  if (!raw) return undefined;
  if (raw.byteLength > 1024 * 1024) invalid("项目元数据不能超过 1 MB");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw).replace(/^\uFEFF/, ""));
  } catch {
    invalid("项目元数据不是有效的 UTF-8 JSON");
  }
  if (!isRecord(value)) invalid("项目元数据格式不正确");
  if (value.format !== "easyvideogen-project") invalid("项目元数据格式不正确：缺少 easyvideogen-project 标识");
  const schemaVersion = value.schemaVersion;
  if (!Number.isInteger(schemaVersion) || (schemaVersion as number) < 1) invalid("项目元数据缺少有效的 schema 版本");
  if ((schemaVersion as number) > PROJECT_SCHEMA_VERSION) {
    invalid(`项目包使用 schema ${schemaVersion}，当前 EasyVideoGen 仅支持 schema ${PROJECT_SCHEMA_VERSION}，请更新版本后再导入`);
  }
  return {
    format: "easyvideogen-project",
    schemaVersion: schemaVersion as number,
    easyvideogenVersion: typeof value.easyvideogenVersion === "string" ? value.easyvideogenVersion : undefined,
    exportedAt: typeof value.exportedAt === "string" ? value.exportedAt : undefined,
    name: typeof value.name === "string" ? value.name : undefined,
    canvasFiles: Array.isArray(value.canvasFiles) ? value.canvasFiles.filter((item): item is string => typeof item === "string") : undefined,
    fileCount: typeof value.fileCount === "number" ? value.fileCount : undefined,
    totalBytes: typeof value.totalBytes === "number" ? value.totalBytes : undefined,
  };
}

export function assertCanvasDocument(value: unknown, path: string): CanvasDocument {
  if (!isRecord(value) || value.easyvideogenCanvas !== true) invalid(`画布文件 ${path} 缺少 easyvideogenCanvas 标记`);
  if (!Array.isArray(value.nodes) || !Array.isArray(value.edges)) invalid(`画布文件 ${path} 缺少 nodes 或 edges 数组`);
  const viewport = value.viewport;
  if (!isRecord(viewport) || !Number.isFinite(viewport.x) || !Number.isFinite(viewport.y)
    || !Number.isFinite(viewport.zoom) || (viewport.zoom as number) <= 0) {
    invalid(`画布文件 ${path} 的 viewport 无效`);
  }
  const nodeIds = new Set<string>();
  for (const node of value.nodes) {
    if (!isRecord(node) || typeof node.id !== "string" || !node.id || nodeIds.has(node.id)) {
      invalid(`画布文件 ${path} 包含无效或重复的节点 ID`);
    }
    nodeIds.add(node.id);
  }
  for (const edge of value.edges) {
    if (!isRecord(edge) || typeof edge.source !== "string" || typeof edge.target !== "string"
      || !nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      invalid(`画布文件 ${path} 包含指向不存在节点的连线`);
    }
  }
  return value as CanvasDocument;
}

function parseCanvasText(text: string, path: string): CanvasDocument | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    invalid(`画布文件 ${path} 不是有效的 JSON`);
  }
  if (!isRecord(value) || value.easyvideogenCanvas !== true) return undefined;
  return assertCanvasDocument(value, path);
}

export type ProjectValidationOptions = {
  /** 导入/克隆要求画布；导出允许只含资产与配置的工作区。 */
  requireCanvas?: boolean;
};

export function collectCanvases(files: Map<string, Uint8Array>, options: ProjectValidationOptions = {}): CanvasEntry[] {
  const canvases: CanvasEntry[] = [];
  for (const [path, content] of files) {
    if (path === PROJECT_MANIFEST_FILE) continue;
    // ACT: 素材目录里的 JSON 不作为画布候选，与项目克隆的识别规则保持一致。
    if (path.split("/").some(part => part.toLowerCase() === "assets")) continue;
    if (!/\.json$/i.test(path) || content.byteLength > maxCanvasBytes) continue;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    } catch {
      continue;
    }
    if (!canvasMarkerPattern.test(text)) continue;
    const canvas = parseCanvasText(text, path);
    if (canvas) canvases.push({ path, canvas });
  }
  if (!canvases.length && options.requireCanvas !== false) invalid("项目包必须包含有效的 EasyVideoGen 画布 JSON 文件");
  return canvases;
}

function normalizeAssetReference(value: string) {
  const path = value.replace(/^(\.\/)+/, "");
  if (!path.startsWith("assets/") || path.endsWith("/") || path.includes("\0") || path.includes("?") || path.includes("#")) return;
  const name = path.split("/").at(-1) ?? "";
  if (!name || name.startsWith(".") || !/^[^/]+\.[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/.test(name)) return;
  return path;
}

function collectAssetReferences(value: unknown, references: Set<string>, key?: string) {
  if (typeof value === "string") {
    if (key && assetReferenceKeys.has(key)) {
      const reference = normalizeAssetReference(value);
      if (reference) references.add(reference);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAssetReferences(item, references);
    return;
  }
  if (isRecord(value)) {
    for (const [childKey, item] of Object.entries(value)) collectAssetReferences(item, references, childKey);
  }
}

export function validateAssetReferences(canvases: CanvasEntry[], files: Map<string, Uint8Array>) {
  const missing = new Map<string, string>();
  for (const { path, canvas } of canvases) {
    const references = new Set<string>();
    collectAssetReferences(canvas, references);
    for (const reference of references) {
      if (!files.has(reference) && !missing.has(reference)) missing.set(reference, path);
    }
  }
  if (missing.size) {
    const examples = [...missing.keys()].slice(0, 5).join("、");
    invalid(`项目包缺少画布引用的资产文件：${examples}${missing.size > 5 ? ` 等 ${missing.size} 个文件` : ""}`);
  }
}

export function validateProjectFiles(files: Map<string, Uint8Array>, options: ProjectValidationOptions = {}) {
  const manifest = readProjectManifest(files);
  const canvases = collectCanvases(files, options);
  validateAssetReferences(canvases, files);
  return { manifest, canvases };
}

export async function validateExtractedProject(directory: string, files: Map<string, Uint8Array>) {
  for (const [path, content] of files) {
    const target = join(directory, ...path.split("/"));
    const info = await lstat(target);
    if (!info.isFile() || info.size !== content.byteLength) invalid(`项目包解压后文件校验失败：${path}`);
  }
  return validateProjectFiles(files);
}

export async function collectProjectFiles(directory: string) {
  const root = await realpath(directory);
  const files = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let entries = 0;
  let totalBytes = 0;

  async function walk(path: string, relativePath: string) {
    const info = await lstat(path);
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) invalid("工程包含符号链接或特殊文件，无法导出");
    const actual = await realpath(path);
    if (!isWithin(root, actual)) invalid("工程文件超出目录范围，无法导出");
    if (info.isDirectory()) {
      const children = (await readdir(path, { withFileTypes: true }))
        .sort((left, right) => left.name.localeCompare(right.name, "zh-CN", { numeric: true }));
      for (const child of children) {
        if (!relativePath && child.name === ".agent") continue;
        // ACT: .parts 是断点续传的临时目录，不应进入导出的项目包。
        if (child.isDirectory() && child.name === ".parts") continue;
        if (child.name === ".DS_Store" || child.name === "Thumbs.db") continue;
        const childPath = relativePath ? `${relativePath}/${child.name}` : child.name;
        if (!relativePath && childPath === PROJECT_MANIFEST_FILE) continue;
        await walk(join(path, child.name), childPath);
      }
      return;
    }
    if (++entries > PROJECT_MAX_ENTRIES) invalid(`工程最多包含 ${PROJECT_MAX_ENTRIES} 个文件`, 413);
    const content = await readFile(path);
    totalBytes += content.byteLength;
    if (totalBytes > PROJECT_MAX_BYTES) invalid(`工程文件总大小不能超过 ${PROJECT_MAX_BYTES / 1024 / 1024} MB`, 413);
    const collisionKey = relativePath.toLowerCase();
    if (seen.has(collisionKey)) invalid("工程包含仅在大小写上不同的文件路径，无法导出");
    seen.add(collisionKey);
    files.set(relativePath, content);
  }

  await walk(root, "");
  return { files, fileCount: entries, totalBytes };
}
