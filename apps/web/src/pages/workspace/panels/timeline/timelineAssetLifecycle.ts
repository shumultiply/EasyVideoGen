import type { Timeline, TimelineAssetKind, TimelineAssetRef } from "@easyvideogen/node-shared/timeline";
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
const assetLifecycleVersion = 1;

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
}

type LifecycleFiles = Pick<ReturnType<typeof useWorkspaceFiles>, "list" | "mkdir" | "hash" | "readText" | "write">;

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

function emptyMessage(status: AssetLifecycleStatus) {
  if (status === "missing") return "资产缺失";
  if (status === "stale") return "资产内容已更新";
  if (status === "error") return "资产校验失败";
  return "";
}

/**
 * 读取面板侧基线快照。
 * 文件不存在/损坏都回退空快照：生命周期信息不能阻断时间轴打开。
 */
export async function loadAssetLifecycle(files: LifecycleFiles, signal?: AbortSignal): Promise<AssetLifecycleSnapshot> {
  try {
    const text = await files.readText(assetLifecyclePath, undefined, signal);
    const parsed = JSON.parse(text) as Partial<AssetLifecycleSnapshot>;
    if (!parsed || typeof parsed !== "object" || !parsed.entries || typeof parsed.entries !== "object") return emptySnapshot();
    const entries: Record<string, AssetLifecycleEntry> = {};
    for (const [clipId, value] of Object.entries(parsed.entries)) {
      if (!clipId || !value || typeof value !== "object") continue;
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
    return { version: assetLifecycleVersion, entries };
  } catch (error) {
    if (signal?.aborted) throw error;
    return emptySnapshot();
  }
}

/** 覆盖写入面板侧快照；不进入 Timeline schema，也不写 data/。 */
export async function saveAssetLifecycle(files: LifecycleFiles, snapshot: AssetLifecycleSnapshot): Promise<void> {
  await ensureTimelineDirectory(files);
  await files.write(assetLifecyclePath, `${JSON.stringify({ version: assetLifecycleVersion, entries: snapshot.entries }, null, 2)}\n`);
}

async function fileExists(files: LifecycleFiles, path: string, signal?: AbortSignal): Promise<boolean> {
  const normalized = normalizePath(path);
  const slash = normalized.lastIndexOf("/");
  const directory = slash >= 0 ? normalized.slice(0, slash) : "";
  const name = normalized.slice(slash + 1);
  try {
    const listing = await files.list(directory, signal);
    return listing.entries.some(entry => entry.type === "file" && (entry.path === normalized || entry.name === name));
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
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
): Promise<LifecycleCheckResult> {
  const previous = await loadAssetLifecycle(files, signal);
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
  const exists = new Map<string, boolean>();
  for (const path of uniquePaths) exists.set(path, await fileExists(files, path, signal));
  const hashes = await hashPaths(files, uniquePaths.filter(path => exists.get(path)), signal);

  const states: Record<string, ClipAssetState> = {};
  // ACT: 生命周期文件按工作区保存，当前画布只重算本轴片段；保留其他画布/已归档片的基线，避免切换画布时互相清空。
  const activeClipIds = new Set(clips.map(clip => clip.id));
  const entries: Record<string, AssetLifecycleEntry> = Object.fromEntries(
    Object.entries(previous.entries).filter(([clipId]) => !activeClipIds.has(clipId)),
  );
  const now = new Date().toISOString();

  for (const clip of clips) {
    const ref = clip.assetRef;
    const nodeKey = ref.canvasPath && ref.nodeId ? `${ref.canvasPath}\u0000${ref.nodeId}` : "";
    const orphan = !!nodeKey && input.canvasPaths.has(ref.canvasPath!) && !assetsByNode.has(nodeKey);
    const normalized = ref.path ? normalizePath(ref.path) : "";
    const workspacePath = normalized && isWorkspacePath(normalized) ? normalized : "";
    const fileMissing = !!workspacePath && exists.get(workspacePath) === false;
    const shotAsset = ref.shotId ? latestByShot.get(`${ref.shotId}\u0000${ref.kind}`) : undefined;
    const previousEntry = previous.entries[clip.id];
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
    entries[clip.id] = entry;
  }

  return {
    states,
    snapshot: { version: assetLifecycleVersion, entries },
    changed: JSON.stringify(previous.entries) !== JSON.stringify(entries),
  };
}

/**
 * 处理 stale 的两个用户选择：
 * - adopt：把基线推进到当前哈希（此后播放采用新版内容）；
 * - keep：保留旧引用，只记录本次已确认的内容，内容再次变化仍会提示。
 */
export function resolveStaleReference(
  snapshot: AssetLifecycleSnapshot,
  clipId: string,
  currentHash: string,
  mode: "adopt" | "keep",
): AssetLifecycleSnapshot {
  const entry = snapshot.entries[clipId];
  if (!entry || !currentHash) return snapshot;
  const next: AssetLifecycleEntry = {
    assetId: entry.assetId,
    ...(entry.path ? { path: entry.path } : {}),
    baselineHash: mode === "adopt" ? currentHash : entry.baselineHash,
    ...(mode === "keep" ? { keptHash: currentHash } : {}),
    updatedAt: new Date().toISOString(),
  };
  return { ...snapshot, entries: { ...snapshot.entries, [clipId]: next } };
}

/** 播放引擎接口：false 表示资产缺失，应渲染占位并继续播放，不中断整条时间轴。 */
export function isClipAssetPlayable(states: Record<string, ClipAssetState>, clipId: string): boolean {
  return states[clipId]?.status !== "missing";
}

/** 播放引擎接口：缺失/stale 都保留原 Timeline 数据，只有 missing 需要跳过取源。 */
export function getClipAssetStatus(states: Record<string, ClipAssetState>, clipId: string): AssetLifecycleStatus {
  return states[clipId]?.status ?? "ok";
}
