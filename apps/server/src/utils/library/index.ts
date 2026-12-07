import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { copyFile, lstat, mkdir } from "@easyvideogen/file";
import { z } from "zod";
import { getEasyVideoGenDatabase } from "@/utils/database";
import { listCharacters } from "@/utils/characters";
import { listStyles } from "@/utils/styles";
import { isWithin, lockWorkspaceFiles, resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";

export const libraryKindSchema = z.enum(["characterAnchor", "stylePreset"]);
export type LibraryKind = z.infer<typeof libraryKindSchema>;

const anchorSchema = z.object({
  faceShape: z.string().optional(),
  features: z.string().optional(),
  marks: z.string().optional(),
  colors: z.array(z.string()).optional(),
  skin: z.string().optional(),
  hair: z.string().optional(),
});

const referenceSchema = z.object({
  front: z.string().min(1).optional(),
  side: z.string().min(1).optional(),
  back: z.string().min(1).optional(),
});

export const characterAnchorPayloadSchema = z.object({
  name: z.string().min(1).optional(),
  anchor: anchorSchema.optional(),
  prompt: z.string().optional(),
  negativePrompt: z.string().optional(),
  references: referenceSchema.optional(),
});

export const stylePresetPayloadSchema = z.object({
  name: z.string().min(1).optional(),
  prompt: z.string(),
  negativePrompt: z.string().optional(),
  avoid: z.array(z.string()).optional(),
  palette: z.array(z.string()).optional(),
});

export type CharacterAnchorPayload = z.infer<typeof characterAnchorPayloadSchema>;
export type StylePresetPayload = z.infer<typeof stylePresetPayloadSchema>;
export type LibraryPayload = CharacterAnchorPayload | StylePresetPayload;

export type LibraryItem = {
  id: string;
  kind: LibraryKind;
  name: string;
  payload: LibraryPayload;
  previewAssetPath?: string;
  createdAt: number;
  updatedAt: number;
};

export type ImportedLibraryItem = { id: string; kind: LibraryKind; name: string };

// ACT: 全局库与 mediaTasks 共用 data/easyvideogen.db，沿用「CREATE TABLE IF NOT EXISTS + PRAGMA 判列后 ALTER」的迁移方式；
// 预览/视图文件放 data/library/<id>/，表里只存相对路径，data/ 本身不入库。
const createGlobalLibraryTable = `CREATE TABLE IF NOT EXISTS globalLibrary (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  payload TEXT NOT NULL,
  previewAssetPath TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
)`;

const globalLibraryColumns: readonly (readonly [string, string])[] = [
  ["previewAssetPath", "TEXT"],
];

const viewKeys = ["front", "side", "back"] as const;
type ViewKey = (typeof viewKeys)[number];

let tablesReadyFor: Database | null = null;

function dataDirectory() {
  const directory = process.env.EASYVIDEOGEN_DATA_DIR;
  if (!directory) throw Object.assign(new Error("数据目录尚未初始化"), { status: 500 });
  return directory;
}

function libraryRoot() {
  return join(dataDirectory(), "library");
}

function getDb() {
  // ACT: 与媒体任务共享同一个 easyvideogen.db 连接（utils/database.ts）；每次取当前连接而不是缓存，
  // 损坏重建后旧引用会被替换，本模块按连接身份重跑一次幂等的建表迁移。
  const database = getEasyVideoGenDatabase();
  if (tablesReadyFor === database) return database;
  database.run(createGlobalLibraryTable);
  const columns = new Set((database.query("PRAGMA table_info('globalLibrary')").all() as { name: string }[]).map(column => column.name));
  for (const [column, definition] of globalLibraryColumns) {
    if (!columns.has(column)) database.run(`ALTER TABLE globalLibrary ADD COLUMN ${column} ${definition}`);
  }
  database.run("CREATE INDEX IF NOT EXISTS idx_globalLibrary_kind ON globalLibrary(kind, updatedAt DESC)");
  tablesReadyFor = database;
  return database;
}

function notFound() {
  return Object.assign(new Error("全局库条目不存在"), { status: 404, code: "ENOENT" });
}

function invalidPayload(message: string) {
  return Object.assign(new Error(message), { status: 400 });
}

function normalizeName(name: string) {
  const trimmed = name.trim();
  if (!trimmed) throw invalidPayload("名称不能为空");
  return trimmed;
}

export function normalizePayload(kind: LibraryKind, payload: unknown): LibraryPayload {
  const parsed = kind === "characterAnchor"
    ? characterAnchorPayloadSchema.parse(payload)
    : stylePresetPayloadSchema.parse(payload);
  if (kind === "characterAnchor") {
    const character = parsed as CharacterAnchorPayload;
    const normalized: CharacterAnchorPayload = {
      name: character.name,
      anchor: character.anchor ?? {},
      prompt: character.prompt,
      negativePrompt: character.negativePrompt,
    };
    if (character.references) normalized.references = { ...character.references };
    return normalized;
  }
  const style = parsed as StylePresetPayload;
  return {
    name: style.name,
    prompt: style.prompt,
    negativePrompt: style.negativePrompt,
    avoid: style.avoid,
    palette: style.palette,
  };
}

function parseRow(row: Record<string, unknown>): LibraryItem {
  return {
    id: row.id as string,
    kind: row.kind as LibraryKind,
    name: row.name as string,
    payload: JSON.parse(row.payload as string) as LibraryPayload,
    previewAssetPath: typeof row.previewAssetPath === "string" ? row.previewAssetPath : undefined,
    createdAt: row.createdAt as number,
    updatedAt: row.updatedAt as number,
  };
}

export function listItems(kind?: LibraryKind): LibraryItem[] {
  const rows = kind
    ? getDb().query("SELECT id, kind, name, payload, previewAssetPath, createdAt, updatedAt FROM globalLibrary WHERE kind = ? ORDER BY updatedAt DESC, createdAt DESC").all(kind)
    : getDb().query("SELECT id, kind, name, payload, previewAssetPath, createdAt, updatedAt FROM globalLibrary ORDER BY updatedAt DESC, createdAt DESC").all();
  const items: LibraryItem[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    try {
      const item = parseRow(row);
      if (libraryKindSchema.safeParse(item.kind).success) items.push(item);
    } catch (error) {
      // ACT: 单条 payload 损坏只跳过该条，不能让整个全局库列表不可用。
      console.warn("全局库条目损坏，已跳过：", row.id, error);
    }
  }
  return items;
}

export function getItem(id: string): LibraryItem | null {
  const row = getDb().query("SELECT id, kind, name, payload, previewAssetPath, createdAt, updatedAt FROM globalLibrary WHERE id = ?").get(id) as Record<string, unknown> | null;
  return row ? parseRow(row) : null;
}

function extensionOf(path: string) {
  const extension = extname(path).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ".png";
}

async function storeCharacterReferences(sourceRoot: string, itemId: string, payload: CharacterAnchorPayload) {
  const references = payload.references ?? {};
  const stored: Partial<Record<ViewKey, string>> = {};
  let previewAssetPath: string | undefined;
  const itemDirectory = join(libraryRoot(), itemId);
  for (const view of viewKeys) {
    const reference = references[view];
    if (!reference) continue;
    const source = await resolveWorkspacePath(sourceRoot, reference).catch(error => {
      // 视图文件在发布前被删掉属于正常竞态，跳过该视图；路径越界等错误仍然抛出。
      if ((error as { status?: number }).status === 404 || (error as { code?: string }).code === "ENOENT") return null;
      throw error;
    });
    if (!source) continue;
    const info = await lstat(source.path).catch(() => null);
    if (!info?.isFile()) continue;
    const filename = `${view}${extensionOf(reference)}`;
    await mkdir(itemDirectory, { recursive: true });
    await copyFile(source.path, join(itemDirectory, filename));
    stored[view] = filename;
    previewAssetPath ??= `library/${itemId}/${filename}`;
  }
  return {
    payload: Object.keys(stored).length > 0 ? { ...payload, references: stored } : { ...payload, references: undefined },
    previewAssetPath,
  };
}

export async function publishFromNode(input: { kind: LibraryKind; name: string; payload: unknown; sourceDirectory?: string }): Promise<LibraryItem> {
  const name = normalizeName(input.name);
  const id = randomUUID();
  let payload = normalizePayload(input.kind, input.payload);
  let previewAssetPath: string | undefined;
  if (input.kind === "characterAnchor") {
    if (input.sourceDirectory) {
      const sourceRoot = resolve(input.sourceDirectory);
      const stored = await storeCharacterReferences(sourceRoot, id, payload as CharacterAnchorPayload);
      payload = stored.payload;
      previewAssetPath = stored.previewAssetPath;
    } else {
      // ACT: 没有来源工程时无法复制视图文件，只发布六维锚点与提示词，导入后不保留参考图。
      delete (payload as CharacterAnchorPayload).references;
    }
  }
  const now = Date.now();
  getDb().run("INSERT INTO globalLibrary (id, kind, name, payload, previewAssetPath, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, input.kind, name, JSON.stringify(payload), previewAssetPath ?? null, now, now]);
  return { id, kind: input.kind, name, payload, previewAssetPath, createdAt: now, updatedAt: now };
}

function uniqueImportedName(name: string, existing: Iterable<string>) {
  const taken = new Set(existing);
  if (!taken.has(name)) return name;
  if (!taken.has(`${name}（导入）`)) return `${name}（导入）`;
  for (let index = 2; index < 1000; index++) {
    const candidate = `${name}（导入 ${index}）`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${name}（导入 ${Date.now()}）`;
}

function libraryAssetPath(itemId: string, reference: string) {
  if (isAbsolute(reference) || reference.split(/[\\/]/).includes("..")) throw invalidPayload("全局库资源路径无效");
  const directory = join(libraryRoot(), itemId);
  const path = resolve(directory, reference);
  if (!isWithin(directory, path)) throw invalidPayload("全局库资源路径无效");
  return path;
}

async function importCharacter(root: string, item: LibraryItem) {
  const payload = item.payload as CharacterAnchorPayload;
  const existing = await listCharacters(root);
  const name = uniqueImportedName(item.name, existing.map(entry => entry.name));
  const id = randomUUID();
  const directory = await resolveWorkspacePath(root, `assets/characters/${id}`, true);
  await mkdir(directory.path, { recursive: true });
  const references: Partial<Record<ViewKey, string>> = {};
  const storedReferences = payload.references ?? {};
  for (const view of viewKeys) {
    const reference = storedReferences[view];
    if (!reference) continue;
    const source = libraryAssetPath(item.id, reference);
    const info = await lstat(source).catch(() => null);
    if (!info?.isFile()) continue;
    const filename = `${view}${extensionOf(reference)}`;
    await copyFile(source, join(directory.path, filename));
    references[view] = `assets/characters/${id}/${filename}`;
  }
  const now = Date.now();
  const character = {
    easyvideogenCharacter: true as const,
    id,
    name,
    anchor: payload.anchor ?? {},
    prompt: payload.prompt,
    negativePrompt: payload.negativePrompt,
    references,
    createdAt: now,
    updatedAt: now,
  };
  const target = join(directory.path, "character.json");
  const release = lockWorkspaceFiles([target]);
  try {
    await writeWorkspaceFile(target, JSON.stringify(character, null, 2));
  } finally {
    release();
  }
  return { id, kind: item.kind, name } satisfies ImportedLibraryItem;
}

async function importStyle(root: string, item: LibraryItem) {
  const payload = item.payload as StylePresetPayload;
  const existing = await listStyles(root);
  const name = uniqueImportedName(item.name, existing.map(entry => entry.name));
  const id = randomUUID();
  const target = await resolveWorkspacePath(root, `assets/styles/${id}.json`, true);
  await mkdir(dirname(target.path), { recursive: true });
  const now = Date.now();
  const style = {
    easyvideogenStyle: true as const,
    id,
    name,
    prompt: payload.prompt,
    negativePrompt: payload.negativePrompt,
    avoid: payload.avoid,
    palette: payload.palette,
    createdAt: now,
    updatedAt: now,
  };
  const release = lockWorkspaceFiles([target.path]);
  try {
    await writeWorkspaceFile(target.path, JSON.stringify(style, null, 2));
  } finally {
    release();
  }
  return { id, kind: item.kind, name } satisfies ImportedLibraryItem;
}

export async function importToWorkspace(root: string, id: string): Promise<ImportedLibraryItem> {
  const item = getItem(id);
  if (!item) throw notFound();
  // ACT: 显式「导入副本」——新建 id、复制参考图并重写路径，导入后与全局库条目和源工程完全脱钩。
  return item.kind === "characterAnchor" ? importCharacter(root, item) : importStyle(root, item);
}
