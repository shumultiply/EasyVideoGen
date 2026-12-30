import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { copyFile, mkdir, readFile, rm, writeAtomic } from "@easyvideogen/file";
import { stableStringify } from "@/utils/media/modelOverrides";
import { fileContentHash } from "@/utils/media/contentHash";
import type { EffectiveExportInputs } from "@/utils/media/timelineExport";

/**
 * ACT: 导出开始时的时间轴是不可变的交付依据。导出成功时把真实入片清单与源文件内容 hash
 * 冻结到工作区证据文件，之后评审/交付只读这份快照，不再重新读取当前时间轴——否则导出登记后写入另一份
 * 可读时间轴就能让旧成片“通过”。这只是导出证据，不是新账本；制作记录只保存快照路径、revision 与清单 hash。
 *
 * ACT: v2 快照的条目只来自 `computeEffectiveExportInputs` 的实际入片输入，逐条记录源文件内容
 * sha256；导出前冻结（真正读源/执行 ffmpeg 之前），导出结束再重算比对，写不回“导出后重新读取”的替代证据。
 */

export type ExportSourceEntry = {
  clipId: string;
  trackKind: string;
  /** 时间轴 assetRef.kind：video/image/audio/text/effect 等。 */
  kind: string;
  /** 工作区相对路径；文字片段没有路径。 */
  path?: string;
  shotId?: string;
  /** 在成片中的时间窗（毫秒）。 */
  startMs: number;
  endMs: number;
  /** 源文件内的取用区间（毫秒）：视频/音频按 trimIn 起、按实际采用时长截断；图片/文字为空。 */
  sourceStartMs?: number;
  sourceEndMs?: number;
  /** 音频输入来源：native=视频轨原声，post=独立音频轨；非音频条目为空。 */
  audioSource?: "native" | "post";
  /** 文字片段渲染文本；音频/视频片段为空。 */
  text?: string;
  /** 源文件字节 sha256；文字片段/无源文件时为空。 */
  contentHash?: string;
};

export type ExportSourceSnapshot = {
  version: 2;
  kind: "timelineExportSource";
  exportTaskId: string;
  timelineRevision: string;
  canvasPath?: string;
  /** 入出点范围导出时的范围；整轴导出时缺省。 */
  range?: { startTicks: number; endTicks: number };
  /** 证据冻结时刻（导出前）；不是写盘时刻。 */
  capturedAt: string;
  entries: ExportSourceEntry[];
  /**
   * @deprecated ACT: v2 entries 已逐条覆盖音频输入（含 audioSource），本字段不再写入/读取，
   * 仅为兼容旧 v2 快照保留；新代码禁止消费它。
   */
  audioPaths?: string[];
  /** 内容证据：每个内容 hash 只保留一条路径（不同路径同内容复用同一 hash，避免重复记录）。 */
  sources: { path: string; contentHash: string }[];
  /** version+entries 的稳定 hash；制作记录按它核对快照未被改写。 */
  entryHash: string;
  /** 导出结束后对源文件/时间轴 revision 的重算复核结果；写入时必填。 */
  verification?: { verifiedAt: string; ok: boolean; reasons: string[] };
  /**
   * ACT: 本次证据的 contentHash 来自“导出时冻结副本”的字节（即 ffmpeg 实际读取的字节），
   * 而非导出首尾对原始文件各取一次 hash。缺少该标记的旧 v2 快照仍按旧语义读取。
   */
  inputsFrozen?: boolean;
  /** 冻结副本失败/无法冻结的输入（来源路径：原因）；存在即不能证明 ffmpeg 读取了哪份字节。 */
  frozenFailures?: string[];
};

/** 一个被导出实际使用的本地源文件及其冻结副本（副本字节即 ffmpeg 实际读取的字节）。 */
export type FrozenExportInput = {
  /** 工作区相对源路径（规范化）。 */
  sourcePath: string;
  sourceAbsolutePath: string;
  /** 冻结副本绝对路径；ffmpeg 的 input 已重写为该路径。 */
  frozenAbsolutePath: string;
  /** 副本字节 sha256（即 ffmpeg 实际读取的字节）。 */
  contentHash: string;
};

export type FreezeTimelineExportInputsResult = {
  inputs: FrozenExportInput[];
  /** 原始绝对路径 → 冻结副本绝对路径；用于重写导出计划 calls 的 input 参数。 */
  replacements: Map<string, string>;
  /** 工作区相对路径 → 副本内容 hash；用于快照条目。 */
  hashes: Map<string, string>;
  /** 无法冻结的输入；导出仍可继续，但源证据不可证明（不得 passed）。 */
  failures: { path: string; reason: string }[];
  /** 本次冻结副本目录（导出结束清理）。 */
  directory: string;
};

/** 旧版（v1）快照：读取保持兼容，但没有内容 hash，视为“无内容证据”，不能据此声明 passed。 */
export type LegacyExportSourceSnapshot = {
  version: 1;
  kind: "timelineExportSource";
  exportTaskId: string;
  timelineRevision: string;
  canvasPath?: string;
  capturedAt: string;
  entries: ExportSourceEntry[];
  audioPaths: string[];
  entryHash: string;
};

export type ExportSourceSnapshotRecord = ExportSourceSnapshot | LegacyExportSourceSnapshot;

/** 读取失败必须区分原因：调用方按 fail-closed 处理，不能折成 undefined 后回落当前时间轴。 */
export type ExportSourceSnapshotReadReason = "missing" | "corrupt" | "unreadable";

export type ExportSourceSnapshotRead =
  | { ok: true; snapshot: ExportSourceSnapshotRecord }
  | { ok: false; reason: ExportSourceSnapshotReadReason };

const snapshotDirectory = ".agent/production/exportSources";

export function exportSourceSnapshotPath(exportTaskId: string) {
  return `${snapshotDirectory}/${exportTaskId}.json`;
}

// ACT: 与 productionState.normalizeMediaAssetPath 同口径；放在 utils 层避免 productionState ↔ 本文件循环依赖。
function normalizeSnapshotPath(path: string) {
  return path.trim().replaceAll("\\", "/").replace(/^\.?\//, "");
}

function secondsToMs(value: number) {
  return Math.round(value * 1000);
}

function mediaSeconds(time: { ticks: number; timebase: number } | undefined) {
  return time && time.timebase > 0 ? time.ticks / time.timebase : 0;
}

/** ACT: 本次导出的冻结输入副本目录（导出结束删除，快照 JSON 保留）。 */
export function frozenExportInputsDirectory(exportTaskId: string) {
  return `${snapshotDirectory}/${exportTaskId}/inputs`;
}

function safeFrozenInputName(sourcePath: string, index: number) {
  const name = basename(sourcePath).replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120);
  return `${String(index).padStart(4, "0")}-${name || "input"}`;
}

function isLocalSourcePath(path: string) {
  return isAbsolute(path) && !/^[a-z][a-z\d+.-]*:\/\//i.test(path);
}

/**
 * ACT: 在执行 ffmpeg 前把 effective 输入里每个被使用的本地源文件复制成一次冻结副本。
 * 之后导出计划/ffmpeg 的 input 改用副本路径，源文件在导出期间被替换/改写不会影响本次导出；
 * 副本字节的 sha256 就是 ffmpeg 实际读取的字节（而不是首尾各对原始文件取一次 hash）。
 * 复制失败/非本地输入不阻断导出，但会记入 failures，导出证据必须视为不可证明（不得 passed）。
 */
export async function freezeTimelineExportInputs(cwd: string, exportTaskId: string, effective: EffectiveExportInputs): Promise<FreezeTimelineExportInputsResult> {
  const directory = join(cwd, frozenExportInputsDirectory(exportTaskId));
  await mkdir(directory, { recursive: true });
  const inputs: FrozenExportInput[] = [];
  const replacements = new Map<string, string>();
  const hashes = new Map<string, string>();
  const failures: { path: string; reason: string }[] = [];
  const seen = new Set<string>();
  let index = 0;
  const freezeOne = async (absolutePath: string | undefined, sourcePath: string | undefined) => {
    if (!absolutePath || !sourcePath) return;
    if (seen.has(absolutePath)) return;
    seen.add(absolutePath);
    const normalized = normalizeSnapshotPath(sourcePath);
    if (!isLocalSourcePath(absolutePath)) {
      failures.push({ path: normalized, reason: "非本地文件输入（URL/stream），无法冻结副本" });
      return;
    }
    index += 1;
    const frozenAbsolutePath = join(directory, safeFrozenInputName(absolutePath, index));
    try {
      await copyFile(absolutePath, frozenAbsolutePath);
      // ACT: 对副本字节取 hash（fresh，不读缓存），这就是 ffmpeg 之后实际读取的字节。
      const contentHash = await fileContentHash(frozenAbsolutePath, { fresh: true });
      inputs.push({ sourcePath: normalized, sourceAbsolutePath: absolutePath, frozenAbsolutePath, contentHash });
      replacements.set(absolutePath, frozenAbsolutePath);
      hashes.set(normalized, contentHash);
    } catch (error) {
      failures.push({ path: normalized, reason: error instanceof Error ? error.message : String(error) });
    }
  };
  for (const item of effective.visualInputs) await freezeOne(item.asset.absolutePath, item.asset.path);
  for (const item of effective.audioInputs) await freezeOne(item.asset.absolutePath, item.asset.path);
  return { inputs, replacements, hashes, failures, directory };
}

/** 导出结束复核：重新读冻结副本字节，证明副本在导出期间未被改写/删除。 */
export async function verifyFrozenExportInputs(inputs: readonly FrozenExportInput[]): Promise<{ ok: boolean; reasons: string[] }> {
  const reasons: string[] = [];
  for (const input of inputs) {
    const actual = await fileContentHash(input.frozenAbsolutePath, { fresh: true }).catch(() => undefined);
    if (!actual) {
      reasons.push(`frozenInputUnreadable：${input.sourcePath}（副本 ${input.frozenAbsolutePath}）`);
      continue;
    }
    if (actual !== input.contentHash) {
      reasons.push(`frozenInputChanged：${input.sourcePath}（副本冻结 ${input.contentHash.slice(0, 16)}，导出结束 ${actual.slice(0, 16)}）`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** 导出结束清理冻结副本目录；失败由调用方只告警（快照 JSON 与成片不受影响）。 */
export async function removeFrozenExportInputs(cwd: string, exportTaskId: string) {
  await rm(join(cwd, frozenExportInputsDirectory(exportTaskId)), { recursive: true, force: true });
}

function entryHashOf(entries: ExportSourceEntry[]) {
  return createHash("sha256").update(stableStringify({ version: 2, entries })).digest("hex");
}

/**
 * ACT: 导出前冻结证据。条目/内容 hash 都来自与导出计划共用的有效输入；
 * 同一路径只哈希一次，不同路径相同内容复用同一 hash 值（快照的 sources 按 hash 去重）。
 */
export async function freezeExportSourceSnapshot(cwd: string, input: {
  exportTaskId: string;
  timelineRevision: string;
  canvasPath?: string;
  range?: { startTicks: number; endTicks: number };
  effective: EffectiveExportInputs;
  /**
   * ACT: 实际渲染到成片的文字 clip → 最终烧录文本（含副行等全部实际内容），来自导出计划的
   * renderedTexts；键集合就是“真正渲染”的文字。未渲染（缺 drawtext/subtitles 或被允许跳过）的
   * 文字不进入源证据，文字条目 text 必须与成片实际烧录内容逐字一致。
   * 缺省时保持原语义：全部有效文字按 item.text 记录，不静默丢条目。
   */
  renderedTexts?: ReadonlyMap<string, string>;
  capturedAt?: string;
  /**
   * ACT: 冻结副本的 工作区相对路径→副本字节 sha256。有值时条目 contentHash 直接取副本 hash，
   * 证明的是 ffmpeg 实际读取的字节；缺省时退回对原始文件 fresh 取 hash（旧语义/无副本场景）。
   */
  frozenSourceHashes?: ReadonlyMap<string, string>;
  /** 冻结失败的输入；存在时对应条目不再冒充“已证明字节”，快照写入后必须视为 unverified。 */
  frozenFailures?: readonly { path: string; reason: string }[];
}): Promise<ExportSourceSnapshot> {
  // ACT: 冻结证据只按有效输入与冻结副本散列计算，不读工作区根；参数位置保留以维持调用形状。
  void cwd;
  const hashByPath = new Map<string, string>();
  const contentHashOf = async (absolutePath: string, relativePath: string): Promise<string | undefined> => {
    const cached = hashByPath.get(relativePath);
    if (cached) return cached;
    const frozenHash = input.frozenSourceHashes?.get(relativePath);
    if (frozenHash) {
      hashByPath.set(relativePath, frozenHash);
      return frozenHash;
    }
    // ACT: 有冻结失败时不能用原始文件 hash 冒充“ffmpeg 实际读取的字节”，该条目内容证据留空。
    if (input.frozenFailures?.length) return undefined;
    // ACT: 没有冻结副本时退回导出前真实读字节（fresh），不能只 stat 命中缓存。
    const hash = await fileContentHash(absolutePath, { fresh: true }).catch(() => undefined);
    if (!hash) {
      throw Object.assign(new Error(`无法读取导出源文件内容证据：${relativePath}；本次导出不能证明绑定该源版本`), {
        code: "AGENT_EXPORT_SOURCE_EVIDENCE_MISSING",
        status: 409,
        data: { path: relativePath },
      });
    }
    // ACT: 同一路径只算一次；不同路径同内容时 hash 值天然相同，sources 再按 hash 去重记录。
    hashByPath.set(relativePath, hash);
    return hash;
  };

  const entries: ExportSourceEntry[] = [];
  for (const item of input.effective.visualInputs) {
    const path = item.asset.path ? normalizeSnapshotPath(item.asset.path) : undefined;
    if (!path || !item.asset.absolutePath) continue;
    // ACT: 多机位窗口/速度曲线拆段时片段可能只以某个子窗口进入成片，证据按实际窗口与源起点记录。
    const startSeconds = item.windowStart ?? mediaSeconds(item.clip.start);
    const sourceStartSeconds = item.sourceStart ?? mediaSeconds(item.clip.trimIn);
    const contentHash = await contentHashOf(item.asset.absolutePath, path);
    entries.push({
      clipId: item.clip.id,
      trackKind: item.track.kind,
      kind: item.asset.kind,
      path,
      ...(item.clip.assetRef.shotId?.trim() ? { shotId: item.clip.assetRef.shotId.trim() } : {}),
      startMs: secondsToMs(startSeconds),
      endMs: secondsToMs(startSeconds + item.duration),
      // ACT: 源证据的结束点取实际读取的源秒数；变速片段读取量是时间轴时长的 speed 倍。
      ...(sourceStartSeconds > 0 ? { sourceStartMs: secondsToMs(sourceStartSeconds), sourceEndMs: secondsToMs(sourceStartSeconds + item.sourceDuration) } : {}),
      ...(contentHash ? { contentHash } : {}),
    });
  }
  for (const item of input.effective.audioInputs) {
    const path = item.asset.path ? normalizeSnapshotPath(item.asset.path) : undefined;
    if (!path || !item.asset.absolutePath) continue;
    const startSeconds = item.windowStart ?? mediaSeconds(item.clip.start);
    const sourceStartSeconds = item.sourceStart ?? mediaSeconds(item.clip.trimIn);
    const contentHash = await contentHashOf(item.asset.absolutePath, path);
    entries.push({
      clipId: item.clip.id,
      trackKind: item.track.kind,
      kind: item.asset.kind,
      path,
      ...(item.clip.assetRef.shotId?.trim() ? { shotId: item.clip.assetRef.shotId.trim() } : {}),
      startMs: secondsToMs(startSeconds),
      endMs: secondsToMs(startSeconds + item.duration),
      // ACT: 同视觉输入：变速片段证据的源结束点按实际读取的源秒数记录。
      ...(sourceStartSeconds > 0 ? { sourceStartMs: secondsToMs(sourceStartSeconds), sourceEndMs: secondsToMs(sourceStartSeconds + item.sourceDuration) } : {}),
      audioSource: item.source,
      ...(contentHash ? { contentHash } : {}),
    });
  }
  for (const item of input.effective.textInputs) {
    // ACT: 最终文本映射是渲染与否的唯一口径；映射里没有说明该文字没有烧进成片，不进入源证据。
    const renderedText = input.renderedTexts?.get(item.clip.id);
    if (input.renderedTexts && renderedText === undefined) continue;
    const startSeconds = mediaSeconds(item.clip.start);
    entries.push({
      clipId: item.clip.id,
      trackKind: item.track.kind,
      kind: "text",
      startMs: secondsToMs(startSeconds),
      endMs: secondsToMs(startSeconds + mediaSeconds(item.clip.duration)),
      text: renderedText ?? item.text,
    });
  }
  const sources = [...new Map([...hashByPath.entries()].map(([path, contentHash]) => [contentHash, { path, contentHash }])).values()];
  return {
    version: 2,
    kind: "timelineExportSource",
    exportTaskId: input.exportTaskId,
    timelineRevision: input.timelineRevision,
    ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
    ...(input.range ? { range: input.range } : {}),
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    entries,
    sources,
    entryHash: entryHashOf(entries),
    ...(input.frozenSourceHashes
      ? { inputsFrozen: !input.frozenFailures?.length }
      : {}),
    ...(input.frozenFailures?.length ? { frozenFailures: input.frozenFailures.map(item => `${item.path}：${item.reason}`) } : {}),
  };
}

/**
 * ACT: 复核快照内容证据。entryHash 必须与条目重算一致，且每个源文件当前字节 hash
 * 必须等于冻结时的 contentHash；任何不一致/不可读都返回失败原因，调用方不得据此声明 passed。
 */
export async function verifyExportSourceSnapshotContent(cwd: string, snapshot: ExportSourceSnapshotRecord): Promise<string[]> {
  if (snapshot.version !== 2) return ["sourceEvidenceLegacy：旧版 v1 快照没有内容 hash 证据，不能证明成片绑定源内容"];
  const failures: string[] = [];
  if (entryHashOf(snapshot.entries) !== snapshot.entryHash) failures.push("sourceEntryHashMismatch：入片清单 hash 与条目重算不一致");
  const expected = new Map<string, string>();
  for (const entry of snapshot.entries) {
    if (!entry.path || !entry.contentHash) continue;
    expected.set(normalizeSnapshotPath(entry.path), entry.contentHash);
  }
  for (const source of snapshot.sources) {
    if (!source.path || !source.contentHash) continue;
    expected.set(normalizeSnapshotPath(source.path), source.contentHash);
  }
  for (const [path, contentHash] of expected) {
    // ACT: 复核必须强制重读字节（fresh），同尺寸同 mtime 的替换也要能识别。
    const actual = await fileContentHash(resolve(cwd, path), { fresh: true }).catch(() => undefined);
    if (!actual) {
      failures.push(`sourceFileUnreadable：${path}`);
      continue;
    }
    if (actual !== contentHash) failures.push(`sourceContentChanged：${path}（快照 ${contentHash.slice(0, 16)}，当前 ${actual.slice(0, 16)}）`);
  }
  return failures;
}

/** 导出结束复核：重算内容 hash + 时间轴 revision 未变；结果写回快照的 verification。 */
export async function verifyFrozenExportSourceSnapshot(snapshot: ExportSourceSnapshot, input: {
  contentFailures: readonly string[];
  currentTimelineRevision?: string;
}): Promise<{ ok: boolean; reasons: string[] }> {
  const reasons = [...input.contentFailures];
  if (input.currentTimelineRevision !== undefined && input.currentTimelineRevision !== snapshot.timelineRevision) {
    reasons.push(`timelineRevisionChanged：导出时 ${snapshot.timelineRevision}，导出结束 ${input.currentTimelineRevision}`);
  }
  if (input.currentTimelineRevision === undefined && snapshot.canvasPath) {
    reasons.push("timelineUnreadable：导出结束后无法读取时间轴 revision，不能证明导出期间源版本未变");
  }
  return { ok: reasons.length === 0, reasons };
}

/** 导出成功后落冻结快照（含导出结束复核结果）；写失败必须由调用方按“无证据”处理，不能只 warn 当成功。 */
export async function writeFrozenExportSourceSnapshot(cwd: string, snapshot: ExportSourceSnapshot): Promise<ExportSourceSnapshot> {
  const target = join(cwd, exportSourceSnapshotPath(snapshot.exportTaskId));
  await mkdir(dirname(target), { recursive: true });
  await writeAtomic(target, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
  return snapshot;
}

function isSnapshotRecord(value: unknown): value is ExportSourceSnapshotRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ExportSourceSnapshotRecord>;
  if (record.kind !== "timelineExportSource") return false;
  if (typeof record.exportTaskId !== "string" || !record.exportTaskId) return false;
  if (typeof record.timelineRevision !== "string" || typeof record.entryHash !== "string") return false;
  if (typeof record.capturedAt !== "string" || !Array.isArray(record.entries)) return false;
  if (record.entries.some(entry => !entry || typeof entry !== "object" || typeof entry.clipId !== "string" || typeof entry.startMs !== "number" || typeof entry.endMs !== "number")) return false;
  // ACT: v1 仍要求 audioPaths（旧结构）；v2 已停用该字段（entries 覆盖音频），只要求 sources。
  if (record.version === 1) return Array.isArray(record.audioPaths);
  return record.version === 2 && Array.isArray(record.sources);
}

/** ACT: ENOENT=missing，JSON/结构非法=corrupt，EACCES/IO=unreadable；禁止折成 undefined。 */
export async function readExportSourceSnapshotFile(cwd: string, relativePath: string): Promise<ExportSourceSnapshotRead> {
  let raw: string;
  try {
    raw = await readFile(join(cwd, relativePath), "utf8");
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    return { ok: false, reason: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "corrupt" };
  }
  return isSnapshotRecord(parsed) ? { ok: true, snapshot: parsed } : { ok: false, reason: "corrupt" };
}

export async function readExportSourceSnapshot(cwd: string, exportTaskId: string): Promise<ExportSourceSnapshotRead> {
  return readExportSourceSnapshotFile(cwd, exportSourceSnapshotPath(exportTaskId));
}