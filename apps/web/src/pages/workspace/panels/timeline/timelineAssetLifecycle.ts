import type { Timeline, TimelineAssetKind } from "@easyvideogen/node-shared/timeline";
import type useWorkspaceFiles from "@/lib/workspaceFiles";
import { ensureTimelineDirectory } from "./timelineProject";

/**
 * 时间轴资产生命周期（面板侧状态）。
 *
 * Timeline schema 不承载资产在线状态：缺失/孤儿/过期都是“当前工作区”的快照，
 * 会随文件增删而变。这里把状态与基线哈希存到独立文件 `timeline/assets.json`，
 * 不改 Timeline 契约，也不影响已有快照的读写。
 *
 * 与播放引擎的约定：
 * - `ClipAssetState.status` 有 ok/missing/stale/error 四态，缺失与过期都不改变 Timeline 数据；
 * - 缺失片段必须由播放引擎渲染占位并继续播放（`isClipAssetPlayable` 返回 false 时跳过取源，不抛错）；
 * - stale 只提示，播放仍使用原 assetRef；用户采用新版后基线哈希前移，不修改 assetRef。
 */

export const assetLifecyclePath = "timeline/assets.json";
// ACT: 版本 2 起 entries 键为 `<时间轴键>\u0000<clipId>`，主稿/备选分支基线互不覆盖；旧版无作用域键读取时兼容认领一次。
const assetLifecycleVersion = 2;

export type AssetLifecycleStatus = "ok" | "missing" | "stale" | "error";

export type AssetLifecycleReason = "file-missing" | "orphan" | "hash-changed" | "hash-failed" | "new-version";

export interface AssetLifecycleEntry {
  assetId: string;
  path?: string;
  /** 片段创建/重新链接/采用新版时的内容哈希。 */
  baselineHash?: string;
  /** 用户选择“保留旧引用”时确认的当前哈希；同内容再次检查不再提示，内容再变会重新提示。 */
  keptHash?: string;
  updatedAt: string;
}

export interface AssetLifecycleSnapshot {
  version: number;
  entries: Record<string, AssetLifecycleEntry>;
}

export interface ClipAssetState {
  status: AssetLifecycleStatus;
  reason?: AssetLifecycleReason;
  /** 面向用户的中文说明。 */
  message: string;
  baselineHash?: string;
  currentHash?: string;
}

export interface LifecycleAsset {
  assetId: string;
  kind: TimelineAssetKind;
  canvasPath?: string;
  nodeId?: string;
  shotId?: string;
  path?: string;
  versionAt?: number;
}

export interface LifecycleCheckInput {
  timeline: Timeline;
  /** 当前时间轴归属键（画布路径）；主稿与备选分支的基线互不覆盖。 */
  timelineKey: string;
  /** 当前画布/工作区可见资产；用于判断来源节点是否已被删除。 */
  assets: readonly LifecycleAsset[];
  /** 已成功读取的画布文件路径；未读取的画布不做节点级孤儿判定，避免误报。 */
  canvasPaths: ReadonlySet<string>;
}

export interface LifecycleCheckResult {
  states: Record<string, ClipAssetState>;
  snapshot: AssetLifecycleSnapshot;
  /** 基线/清理结果与磁盘快照不同，调用方需要落盘。 */
  changed: boolean;
  /** 读取时磁盘 revision；保存用它做 CAS，未知（文件不存在）时为空串。 */
  revision?: string;
  /** 基线文件损坏/无权限/读取失败：调用方只提示，禁止写回覆盖原文件。 */
  loadError?: string;
}

/** 基线快照与读取时版本；只有文件确实不存在时才返回空 entries。 */
export interface AssetLifecycleRead {
  snapshot: AssetLifecycleSnapshot;
  revision?: string;
}

type LifecycleFiles = Pick<ReturnType<typeof useWorkspaceFiles>, "list" | "mkdir" | "hash" | "readTextSnapshot" | "writeTextSnapshot">;
type LifecycleListEntry = Awaited<ReturnType<LifecycleFiles["list"]>>["entries"][number] & {
  /** 文件版本信号；工作区列举接口提供 size/mtime 或 revision 时用于失效哈希缓存。 */
  size?: number;
  mtimeMs?: number;
  revision?: string;
};

const emptySnapshot = (): AssetLifecycleSnapshot => ({ version: assetLifecycleVersion, entries: {} });

function normalizePath(path: string) {
  return path.replaceAll("\\", "/").replace(/^\.?\//, "");
}

// ACT: 远程/内联地址无法由工作区接口读取，保留引用但不做存在性与哈希校验。
function isWorkspacePath(path: string) {
  return !!path && !/^[a-z][a-z\d+.-]*:/i.test(path) && !path.startsWith("/") && !path.startsWith("\\");
}

function targetKey(value: { assetId: string; path?: string }) {
  return `${value.assetId}\u0000${value.path ? normalizePath(value.path) : ""}`;
}

// ACT: 只比较内容，不因为多作用域条目的插入顺序变化而触发一次无意义的写盘。
function stableEntries(entries: Record<string, AssetLifecycleEntry>) {
  return JSON.stringify(Object.fromEntries(Object.entries(entries).sort(([left], [right]) => left.localeCompare(right))));
}

/** 基线条目复合键：同一 clipId 在主稿与各备选分支下分别保存，不再互相覆盖。 */
export function assetLifecycleEntryKey(timelineKey: string, clipId: string) {
  return `${normalizePath(timelineKey)}\u0000${clipId}`;
}

function isMissingFileError(error: unknown) {
  const value = error as { response?: { status?: number }; status?: number; code?: string } | undefined;
  return value?.response?.status === 404 || value?.status === 404 || value?.code === "ENOENT";
}

/** CAS 冲突：读取后另有窗口写入基线，调用方应按磁盘 revision 重读合并。 */
export function isAssetLifecycleConflict(error: unknown) {
  const value = error as { response?: { status?: number }; status?: number; code?: string } | undefined;
  return value?.response?.status === 409 || value?.status === 409 || value?.code === "EEXIST" || value?.code === "ESTALE";
}

function assetLifecycleCorruptError() {
  return Object.assign(new Error("时间轴资产基线文件已损坏，已保留原文件未覆盖；请备份后删除该文件以重新建立基线"), { code: "ASSET_LIFECYCLE_CORRUPT" });
}

function emptyMessage(status: AssetLifecycleStatus) {
  if (status === "missing") return "资产缺失";
  if (status === "stale") return "资产内容已更新";
  if (status === "error") return "资产校验失败";
  return "";
}

/**
 * 读取面板侧基线快照。
 * ACT: 只有文件确实不存在才初始化空快照；损坏、无权限、网络等读取失败必须抛出，
 * 由调用方保留原文件并提示 loadError，绝不能拿空快照把磁盘内容写回覆盖。
 */
export async function loadAssetLifecycle(files: LifecycleFiles, signal?: AbortSignal): Promise<AssetLifecycleRead> {
  let text: string;
  let revision: string;
  try {
    const snapshot = await files.readTextSnapshot(assetLifecyclePath, { signal });
    text = snapshot.text;
    revision = snapshot.revision;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isMissingFileError(error)) return { snapshot: emptySnapshot(), revision: "" };
    throw error;
  }
  let parsed: Partial<AssetLifecycleSnapshot>;
  try { parsed = JSON.parse(text) as Partial<AssetLifecycleSnapshot>; }
  catch { throw assetLifecycleCorruptError(); }
  if (!parsed || typeof parsed !== "object" || !parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) {
    throw assetLifecycleCorruptError();
  }
  const entries: Record<string, AssetLifecycleEntry> = {};
  for (const [clipId, value] of Object.entries(parsed.entries)) {
    if (!clipId || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const item = value as Partial<AssetLifecycleEntry>;
    if (typeof item.assetId !== "string" || !item.assetId) continue;
    entries[clipId] = {
      assetId: item.assetId,
      ...(typeof item.path === "string" && item.path ? { path: item.path } : {}),
      ...(typeof item.baselineHash === "string" && item.baselineHash ? { baselineHash: item.baselineHash } : {}),
      ...(typeof item.keptHash === "string" && item.keptHash ? { keptHash: item.keptHash } : {}),
      updatedAt: typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : new Date().toISOString(),
    };
  }
  return { snapshot: { version: assetLifecycleVersion, entries }, revision };
}

/** 覆盖写入面板侧快照；用读取时 revision 做 CAS，空 revision 走排他新建（双窗首存只有一个成功）。 */
export async function saveAssetLifecycle(files: LifecycleFiles, snapshot: AssetLifecycleSnapshot, revision?: string): Promise<void> {
  await ensureTimelineDirectory(files);
  const content = `${JSON.stringify({ version: assetLifecycleVersion, entries: snapshot.entries }, null, 2)}\n`;
  await files.writeTextSnapshot(assetLifecyclePath, content, { revision: revision ?? "", encoding: "utf-8" });
}

/**
 * 文件版本信号：优先用列举接口给出的 size+mtime（同路径换内容必变），其次 revision。
 * 工作区列举没有版本字段时返回空串，只能靠失效调用（外部资产更新事件）或 force 重新实测。
 */
function fileVersion(entry: LifecycleListEntry | undefined): string {
  if (!entry) return "";
  if (typeof entry.size === "number" && typeof entry.mtimeMs === "number") return `${entry.size}:${entry.mtimeMs}`;
  if (typeof entry.revision === "string" && entry.revision) return `rev:${entry.revision}`;
  return "";
}

interface WorkspaceFilePresence {
  exists: boolean;
  version: string;
}

/**
 * 工作区文件存在性：按目录列举一次后在该目录内查名，而不是每个文件各列举一次目录。
 * 目录不可读按缺失处理（与旧的逐文件判定一致），单个目录失败不影响其他目录。
 */
async function existingWorkspacePaths(files: LifecycleFiles, paths: readonly string[], signal?: AbortSignal): Promise<Map<string, WorkspaceFilePresence>> {
  const byDirectory = new Map<string, string[]>();
  for (const path of paths) {
    const normalized = normalizePath(path);
    const slash = normalized.lastIndexOf("/");
    const directory = slash >= 0 ? normalized.slice(0, slash) : "";
    const name = normalized.slice(slash + 1);
    const names = byDirectory.get(directory);
    if (names) names.push(name);
    else byDirectory.set(directory, [name]);
  }
  const existing = new Map<string, WorkspaceFilePresence>();
  for (const [directory, names] of byDirectory) {
    let present: Map<string, LifecycleListEntry>;
    try {
      const listing = await files.list(directory, signal);
      present = new Map((listing.entries as LifecycleListEntry[]).filter(entry => entry.type === "file").map(entry => [entry.name, entry]));
    } catch (error) {
      if (signal?.aborted) throw error;
      present = new Map();
    }
    for (const name of names) {
      const entry = present.get(name);
      existing.set(directory ? `${directory}/${name}` : name, entry ? { exists: true, version: fileVersion(entry) } : { exists: false, version: "" });
    }
  }
  return existing;
}

/**
 * 普通扫描的文件版本缓存：path → 已记录的哈希与当时的文件版本。
 * 编辑后触发的常规检查复用缓存，不重复读取大媒体；同路径文件换了内容（size/mtime 或 revision 变了）
 * 一定重算；显式「检查资产」、采用新版、保留旧引用与交付前用 `force: true` 重新读取实际内容。
 */
type AssetScanCache = { hashes: Map<string, { hash: string; version: string }> };
const scanCaches = new WeakMap<LifecycleFiles, AssetScanCache>();

function scanCache(files: LifecycleFiles): AssetScanCache {
  let cache = scanCaches.get(files);
  if (!cache) {
    cache = { hashes: new Map() };
    scanCaches.set(files, cache);
  }
  return cache;
}

/** 工作区资产文件可能被重新生成/替换（收到资产更新事件）时调用：丢弃普通扫描的哈希缓存。 */
export function invalidateAssetScanCache(files: LifecycleFiles) {
  scanCaches.delete(files);
}

async function hashPaths(files: LifecycleFiles, paths: string[], signal?: AbortSignal): Promise<Record<string, string>> {
  if (!paths.length) return {};
  try {
    return await files.hash(paths, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    // ACT: 单个资产哈希失败（比如超过 100 MB）不影响其他片段，逐个重试并保留成功的哈希。
    const hashes: Record<string, string> = {};
    for (const path of paths) {
      try {
        const value = (await files.hash([path], signal))[path];
        if (value) hashes[path] = value;
      } catch (inner) {
        if (signal?.aborted) throw inner;
      }
    }
    return hashes;
  }
}

function clipState(entry: AssetLifecycleEntry, hash: string | undefined): ClipAssetState {
  if (!entry.baselineHash) return { status: "ok", message: emptyMessage("ok"), ...(hash ? { currentHash: hash } : {}) };
  if (hash && hash !== entry.baselineHash && hash !== entry.keptHash) {
    return { status: "stale", reason: "hash-changed", message: emptyMessage("stale"), baselineHash: entry.baselineHash, currentHash: hash };
  }
  return {
    status: "ok",
    message: emptyMessage("ok"),
    baselineHash: entry.baselineHash,
    ...(hash ? { currentHash: hash } : {}),
  };
}

/**
 * 重新计算所有片段的资产状态。
 *
 * - 文件不存在（含孤儿文件）→ missing；
 * - 画布节点已删除但时间轴仍引用 → missing（orphan）；
 * - 文件存在但哈希与基线不同 → stale；
 * - 文件存在但哈希读取失败 → error（不按 ok 处理，避免过期内容被静默标为可用）；
 * - 首次检查/重新链接后没有基线时，以当前哈希作为基线。
 */
export async function inspectAssetLifecycle(
  files: LifecycleFiles,
  input: LifecycleCheckInput,
  signal?: AbortSignal,
  options?: { force?: boolean },
): Promise<LifecycleCheckResult> {
  let loaded: AssetLifecycleRead;
  try {
    loaded = await loadAssetLifecycle(files, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    // ACT: 损坏/无权限/网络读取失败只暴露 loadError，调用方不得保存（空快照写回会覆盖原文件）。
    return { states: {}, snapshot: emptySnapshot(), changed: false, loadError: error instanceof Error ? error.message : "读取时间轴资产基线失败" };
  }
  const previous = loaded.snapshot;
  const scopeKey = normalizePath(input.timelineKey);
  const assetsByNode = new Map<string, LifecycleAsset>();
  const latestByShot = new Map<string, LifecycleAsset>();
  for (const asset of input.assets) {
    if (asset.canvasPath && asset.nodeId) assetsByNode.set(`${asset.canvasPath}\u0000${asset.nodeId}`, asset);
    if (!asset.shotId || !asset.path) continue;
    const key = `${asset.shotId}\u0000${asset.kind}`;
    const previous = latestByShot.get(key);
    if (!previous || (asset.versionAt !== undefined && (previous.versionAt === undefined || asset.versionAt > previous.versionAt))) {
      latestByShot.set(key, asset);
    }
  }

  const clips = input.timeline.tracks.flatMap(track => track.clips);
  const uniquePaths = [...new Set(clips
    .map(clip => clip.assetRef.path ? normalizePath(clip.assetRef.path) : "")
    .filter(path => isWorkspacePath(path)))];
  const exists = await existingWorkspacePaths(files, uniquePaths, signal);
  const cache = scanCache(files);
  // ACT: 普通扫描复用按路径记录的哈希；文件版本（size+mtime 或 revision）变了必须重算，同路径换内容不能沿用旧哈希。
  const hashTargets = uniquePaths.filter((path) => {
    const presence = exists.get(path);
    if (!presence?.exists) return false;
    if (options?.force) return true;
    const cached = cache.hashes.get(path);
    return !cached || cached.version !== presence.version;
  });
  const freshHashes = await hashPaths(files, hashTargets, signal);
  for (const [path, hash] of Object.entries(freshHashes)) {
    cache.hashes.set(path, { hash, version: exists.get(path)?.version ?? "" });
  }
  const hashes: Record<string, string> = {};
  for (const path of uniquePaths) {
    const presence = exists.get(path);
    if (!presence?.exists) {
      cache.hashes.delete(path);
      continue;
    }
    const cached = cache.hashes.get(path);
    // ACT: force 只认本次实际读取的哈希，读取失败时不能退回旧版本，否则过期内容会被当成当前版本；
    // 普通扫描只在文件版本一致时复用缓存。
    const hash = options?.force
      ? freshHashes[path]
      : cached && cached.version === presence.version ? cached.hash : freshHashes[path];
    if (hash) hashes[path] = hash;
  }

  const states: Record<string, ClipAssetState> = {};
  // ACT: 基线按时间轴 + clipId 复合键保存，当前轴只重算自己的片段；其他画布/备选分支的基线原样保留。
  // 旧版无作用域键（version 1）在读取时允许当前轴一次性认领，保存时统一迁移为复合键并丢弃旧键。
  const activeKeys = new Set(clips.map(clip => assetLifecycleEntryKey(scopeKey, clip.id)));
  const entries: Record<string, AssetLifecycleEntry> = Object.fromEntries(
    Object.entries(previous.entries).filter(([key]) => key.includes("\u0000") && !activeKeys.has(key)),
  );
  const now = new Date().toISOString();

  for (const clip of clips) {
    const ref = clip.assetRef;
    const nodeKey = ref.canvasPath && ref.nodeId ? `${ref.canvasPath}\u0000${ref.nodeId}` : "";
    const orphan = !!nodeKey && input.canvasPaths.has(ref.canvasPath!) && !assetsByNode.has(nodeKey);
    const normalized = ref.path ? normalizePath(ref.path) : "";
    const workspacePath = normalized && isWorkspacePath(normalized) ? normalized : "";
    const fileMissing = !!workspacePath && exists.get(workspacePath)?.exists === false;
    const shotAsset = ref.shotId ? latestByShot.get(`${ref.shotId}\u0000${ref.kind}`) : undefined;
    const entryKey = assetLifecycleEntryKey(scopeKey, clip.id);
    // ACT: 兼容旧版无作用域键：仅当本轴没有复合键记录时认领一次，保存后即迁移为复合键。
    const previousEntry = previous.entries[entryKey] ?? previous.entries[clip.id];
    const previousKey = previousEntry ? targetKey(previousEntry) : "";
    const entry: AssetLifecycleEntry = previousEntry && previousKey === targetKey(ref)
      ? { ...previousEntry }
      : { assetId: ref.assetId, ...(ref.path ? { path: ref.path } : {}), updatedAt: now };

    if (shotAsset?.path && normalizePath(shotAsset.path) !== normalized) {
      states[clip.id] = { status: "stale", reason: "new-version", message: "该镜头有新版本可用；当前片段仍保留旧引用" };
    } else if (fileMissing) {
      states[clip.id] = { status: "missing", reason: "file-missing", message: "资产文件不存在" };
    } else if (orphan) {
      states[clip.id] = { status: "missing", reason: "orphan", message: "来源画布资产已删除" };
    } else {
      const hash = workspacePath ? hashes[workspacePath] : undefined;
      // ACT: 文件存在却拿不到哈希（超限/读取失败）标 error，不能静默回退 ok 让 stale 被掩盖。
      if (workspacePath && !hash) {
        states[clip.id] = { status: "error", reason: "hash-failed", message: emptyMessage("error"), ...(entry.baselineHash ? { baselineHash: entry.baselineHash } : {}) };
      } else {
        if (hash && !entry.baselineHash) {
          entry.baselineHash = hash;
          entry.updatedAt = now;
        }
        states[clip.id] = clipState(entry, hash);
      }
    }
    entries[entryKey] = entry;
  }

  return {
    states,
    snapshot: { version: assetLifecycleVersion, entries },
    changed: stableEntries(previous.entries) !== stableEntries(entries),
    revision: loaded.revision,
  };
}

/**
 * 处理 stale 的两个用户选择：
 * - adopt：把基线推进到当前哈希（此后播放采用新版内容）；
 * - keep：保留旧引用，只记录本次已确认的内容，内容再次变化仍会提示。
 */
export function resolveStaleReference(
  snapshot: AssetLifecycleSnapshot,
  timelineKey: string,
  clipId: string,
  currentHash: string,
  mode: "adopt" | "keep",
): AssetLifecycleSnapshot {
  const entryKey = assetLifecycleEntryKey(timelineKey, clipId);
  // ACT: 兼容旧版无作用域键，认领后写回复合键。
  const entry = snapshot.entries[entryKey] ?? snapshot.entries[clipId];
  if (!entry || !currentHash) return snapshot;
  const next: AssetLifecycleEntry = {
    assetId: entry.assetId,
    ...(entry.path ? { path: entry.path } : {}),
    baselineHash: mode === "adopt" ? currentHash : entry.baselineHash,
    ...(mode === "keep" ? { keptHash: currentHash } : {}),
    updatedAt: new Date().toISOString(),
  };
  return { ...snapshot, entries: { ...snapshot.entries, [entryKey]: next } };
}

/** 播放引擎接口：false 表示资产缺失，应渲染占位并继续播放，不中断整条时间轴。 */
export function isClipAssetPlayable(states: Record<string, ClipAssetState>, clipId: string): boolean {
  return states[clipId]?.status !== "missing";
}

/** 播放引擎接口：缺失/stale 都保留原 Timeline 数据，只有 missing 需要跳过取源。 */
export function getClipAssetStatus(states: Record<string, ClipAssetState>, clipId: string): AssetLifecycleStatus {
  return states[clipId]?.status ?? "ok";
}
