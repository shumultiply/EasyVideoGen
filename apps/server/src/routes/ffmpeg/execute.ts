import { Router } from "express";
import { z } from "zod";
import type { BrowserFfmpegRequest, FfmpegFactory, FfmpegRemoteEvent, FfprobeData } from "@easyvideogen/ffmpeg";
import { dirname } from "node:path";
import { lstat, mkdir, open, readFile, readdir, rename, rm } from "@easyvideogen/file";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { t, translateError, translateMessage, validationOptions } from "@/lib/i18n";
import { resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import {
  buildTimelineExportPlan,
  describeMissingClips,
  findMissingClipIds,
  TimelineExportMissingError,
  TimelineExportSourceUnreadableError,
  readTimelineExportContract,
  type MissingTimelineAsset,
  type TimelineAssetResolution,
  type TimelineExportPlan,
  type TimelineExportWarning,
} from "@/utils/media/timelineExport";
import { hasBlackFrame } from "@/utils/media/blackFrame";
import { createMediaTime, type Timeline } from "@easyvideogen/node-shared/timeline";
import { readTimelineSnapshot, TimelineSnapshotError } from "@/utils/media/timelineSnapshot";
import { writeTimelineReviewSheet } from "@/utils/media/reviewSheet";
import { validateDeliveryPlan, type DeliveryContract } from "@/utils/media/deliveryCheck";

const callSchema = z.object({
  method: z.string().min(1).max(64), args: z.array(z.json()).max(128),
  undefinedArgs: z.array(z.number().int().min(0).max(127)).max(128).optional(),
}).strict();
const inputSchema = z.object({
  requestId: z.uuid(),
  directory: z.string().min(1).max(4096),
  options: z.object({
    source: z.string().min(1).max(4096).optional(),
    cwd: z.string().min(1).max(4096).optional(),
    niceness: z.number().int().min(-20).max(20).optional(),
    priority: z.number().int().min(-20).max(20).optional(),
    stdoutLines: z.number().int().nonnegative().optional(),
    timeout: z.number().nonnegative().optional(),
  }).strict(),
  calls: z.array(callSchema).max(2048),
  operation: callSchema,
});
const timelineAssetSchema = z.object({
  assetId: z.string().min(1).max(4096),
  kind: z.enum(["video", "audio", "image", "text"]),
  path: z.string().min(1).max(4096).optional(),
  text: z.string().max(20000).optional(),
  width: z.number().int().positive().max(16384).optional(),
  height: z.number().int().positive().max(16384).optional(),
  hasAudio: z.boolean().optional(),
}).strict();
const timelineExportSchema = z.object({
  timeline: z.json().optional(),
  assets: z.array(timelineAssetSchema).max(4096).optional(),
  missingClipIds: z.array(z.string().min(1).max(4096)).max(20000).optional(),
  allowMissing: z.boolean().optional(),
  /** 只有用户明确选择“移除无法渲染的文字并导出”时才为 true。 */
  allowTextUnavailable: z.boolean().optional(),
  /** 当前画布工作区相对路径；导出必须绑定画布，避免回退旧项目级快照。 */
  canvasPath: z.string().min(1).max(4096),
  /** 第一个可导出视频片段的请求画幅（如 9:16）；未知时不传，不虚构成已确认。 */
  targetRatio: z.string().max(32).refine(value => numericTargetRatio(value) !== undefined, "targetRatio 必须是形如 16:9 且两边均为正整数的明确目标画幅").optional(),
  width: z.number().int().min(16).max(4096).optional(),
  height: z.number().int().min(16).max(4096).optional(),
}).strict();
const timelineInputSchema = inputSchema.extend({ exportTaskId: z.uuid().optional(), timelineExport: timelineExportSchema.optional() });
type TimelineExportInput = z.infer<typeof timelineExportSchema>;

// ACT: Bun 的静默 SSE 不保证触发断开事件；显式取消复用本接口和单进程会话状态。
const requests = new Map<string, { controller: AbortController; finished: Promise<void> }>();

interface PreparedTimelineExport {
  plan: TimelineExportPlan;
  factory: FfmpegFactory;
  tempRelative: string;
  tempAbsolute: string;
  subtitleAbsolute?: string;
  textAbsolutePaths?: string[];
  finalRelative: string;
  finalAbsolute: string;
  assetRelative: string;
  canvasPath?: string;
  /** 本次导出开始时读取的时间轴快照 revision；导出期间及之后都只能与这份源版本比较。 */
  timelineRevision: string;
  /** 本次导出中仍无法恢复来源节点身份的视觉片段。 */
  sourceIdentityMissing: TimelineSourceIdentityMissing[];
  warnings: TimelineExportWarning[];
  /** 审片对照页的生成素材：导出成功后才落盘，失败不产生残页。 */
  review: { timeline: Timeline; assets: readonly TimelineAssetResolution[] };
  /** 本次实际跳过的缺失片段（含资产路径），用于写入重试授权合同。 */
  missingAssets: MissingTimelineAsset[];
  committed: boolean;
}

function isWorkspacePath(path: string | undefined): path is string {
  return !!path && !/^[a-z][a-z\d+.-]*:/i.test(path) && !path.startsWith("/") && !path.startsWith("\\");
}

function normalizePath(path: string) {
  return path.replaceAll("\\", "/").replace(/^\.?\//, "");
}

function fallbackMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function ffmpegErrorMessage(error: { code?: unknown }): string {
  if (error.code === "ENAMETOOLONG" || error.code === "E2BIG") return translateMessage(t`工程过于复杂，请拆分为多个时间轴`);
  return translateError(error);
}

async function fileExists(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  return !!info?.isFile();
}

async function resolveAssets(
  cwd: string,
  timeline: Awaited<ReturnType<typeof readTimelineSnapshot>>["timeline"],
): Promise<TimelineAssetResolution[]> {
  const result: TimelineAssetResolution[] = [];
  const seen = new Set<string>();

  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      const ref = clip.assetRef;
      const path = ref.path;
      const key = `${ref.assetId}\u0000${path ? normalizePath(path) : ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const base = {
        assetId: ref.assetId,
        kind: ref.kind,
        ...(path ? { path } : {}),
      } satisfies TimelineAssetResolution;

      if (ref.kind === "text" || !isWorkspacePath(path)) {
        result.push({ ...base, ...(ref.kind === "text" ? { exists: true } : { exists: false }) });
        continue;
      }
      try {
        // ACT: 复用工作区路径守卫；越界/非法路径直接拒绝，不降级为“缺失”。
        const resolved = await resolveWorkspacePath(cwd, path);
        result.push({ ...base, absolutePath: resolved.path, exists: await fileExists(resolved.path) });
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 400 || status === 403) throw error;
        result.push({ ...base, exists: false });
      }
    }
  }
  return result;
}

function probe(factory: FfmpegFactory, path: string): Promise<FfprobeData | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: FfprobeData | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 15000);
    try {
      factory.ffprobe(path, (error, data) => finish(error ? null : data));
    } catch {
      finish(null);
    }
  });
}

/** 限制同时运行的 ffprobe 数量，避免长音频轨一次性拉起大量子进程。 */
async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/** 缺省 undefined 表示查询失败，按“有 drawtext”继续，让真实 ffmpeg 报出可定位错误。 */
async function queryTextCapabilities(): Promise<{ drawtext: boolean; subtitles: boolean } | undefined> {
  const filters = await u.ffmpeg.getFilters();
  if (!filters) return undefined;
  return { drawtext: filters.has("drawtext"), subtitles: filters.has("subtitles") };
}

function parsedAspectRatio(value: unknown) {
  if (typeof value !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)[:/](\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return undefined;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  return Number.isFinite(numerator) && Number.isFinite(denominator) && numerator > 0 && denominator > 0
    ? { raw: value.trim(), value: numerator / denominator }
    : undefined;
}

async function attachProbeInfo(
  factory: FfmpegFactory,
  timeline: Timeline,
  assets: TimelineAssetResolution[],
): Promise<{ width?: number; height?: number }> {
  const byId = new Map<string, TimelineAssetResolution | null>();
  for (const asset of assets) {
    const existing = byId.get(asset.assetId);
    if (existing === undefined) byId.set(asset.assetId, asset);
    else if (existing && existing.path !== asset.path) byId.set(asset.assetId, null);
  }
  const byPath = new Map(assets.filter(asset => asset.path).map(asset => [normalizePath(asset.path!), asset]));
  const assetFor = (clip: { assetRef: { assetId: string; path?: string } }) => {
    // ACT: 同一 assetId 可能来自不同目录/画布；path 优先，assetId 仅在唯一时兜底。
    if (clip.assetRef.path) {
      const byPathMatch = byPath.get(normalizePath(clip.assetRef.path));
      if (byPathMatch) return byPathMatch;
    }
    return byId.get(clip.assetRef.assetId) ?? undefined;
  };

  const firstVisual = timeline.tracks
    .filter(track => track.kind === "video" && !track.hidden)
    .flatMap(track => track.clips)
    .find(clip => clip.enabled !== false && (clip.assetRef.kind === "video" || clip.assetRef.kind === "image") && assetFor(clip)?.exists !== false);
  const firstAsset = firstVisual ? assetFor(firstVisual) : undefined;

  interface ProbeJob {
    asset: TimelineAssetResolution;
    clipId: string;
    needMediaInfo: boolean;
    needDuration: boolean;
    needAudio: boolean;
  }
  const jobs = new Map<TimelineAssetResolution, ProbeJob>();
  for (const track of timeline.tracks) {
    if (track.hidden) continue;
    const audioTrack = track.kind === "audio" && !track.muted;
    if (track.kind !== "video" && !audioTrack) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false || clip.assetRef.kind === "text") continue;
      const asset = assetFor(clip);
      if (!asset?.absolutePath || asset.exists === false) continue;
      // ACT: 每个视觉素材都要取得自己的宽高与 SAR/DAR；不能只用 firstVisual 的画幅去归一化整条时间轴。
      const needMediaInfo = track.kind === "video" && (asset.kind === "image"
        ? asset.width === undefined || asset.height === undefined
        : asset.width === undefined || asset.height === undefined || asset.displayAspectRatioSource === undefined);
      const needDuration = asset.kind !== "image" && !clip.assetRef.sourceDuration;
      const needAudio = (audioTrack || (track.kind === "video" && !track.muted)) && asset.hasAudio === undefined;
      if (!needMediaInfo && !needDuration && !needAudio) continue;
      const existing = jobs.get(asset);
      if (existing) {
        existing.needMediaInfo ||= needMediaInfo;
        existing.needDuration ||= needDuration;
        existing.needAudio ||= needAudio;
      } else {
        jobs.set(asset, { asset, clipId: clip.id, needMediaInfo, needDuration, needAudio });
      }
    }
  }
  await mapWithConcurrency([...jobs.values()], 4, async job => {
    const info = await probe(factory, job.asset.absolutePath!);
    const stream = info?.streams?.find(item => item.codec_type === "video");
    if (job.needMediaInfo && stream?.width && stream.height) {
      job.asset.width = stream.width;
      job.asset.height = stream.height;
      if (job.asset.kind === "video") {
        const sample = parsedAspectRatio(stream.sample_aspect_ratio);
        const display = parsedAspectRatio(stream.display_aspect_ratio);
        if (sample) {
          job.asset.sampleAspectRatio = sample.raw;
          job.asset.sampleAspectRatioValue = sample.value;
        }
        if (display) {
          job.asset.displayAspectRatio = display.raw;
          job.asset.displayAspectRatioValue = display.value;
          job.asset.displayAspectRatioSource = "stream";
        } else if (sample) {
          job.asset.displayAspectRatioValue = (stream.width * sample.value) / stream.height;
          job.asset.displayAspectRatio = String(Number(job.asset.displayAspectRatioValue.toFixed(6)));
          job.asset.displayAspectRatioSource = "sar";
        } else {
          job.asset.displayAspectRatioSource = "unknown";
        }
      }
    }
    if (job.needAudio && info?.streams) job.asset.hasAudio = info.streams.some(stream => stream.codec_type === "audio");
    if (!job.needDuration) return;
    const duration = info?.format?.duration;
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
      throw new TimelineExportSourceUnreadableError(job.clipId, job.asset.path ?? job.asset.absolutePath!);
    }
    job.asset.sourceDurationSeconds = duration;
  });
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.assetRef.sourceDuration) continue;
      const asset = assetFor(clip);
      if (!asset?.sourceDurationSeconds) continue;
      clip.assetRef.sourceDuration = createMediaTime(Math.round(asset.sourceDurationSeconds * timeline.timebase), timeline.timebase);
    }
  }

  return { width: firstAsset?.width, height: firstAsset?.height };
}

function timestampName() {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");
}

function parseFfmpegTimemark(value: string): number | undefined {
  const match = value.match(/^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/);
  if (!match) return undefined;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

/** 用 wx 原子占位目标文件，避免“先检查再写入”之间被并发导出抢先。 */
async function uniqueOutputPath(cwd: string, outputName: string) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const name = attempt === 0 ? outputName : `${outputName}-${attempt + 1}`;
    const relative = `assets/timeline/${name}.mp4`;
    const resolved = await resolveWorkspacePath(cwd, relative, true);
    await mkdir(dirname(resolved.path), { recursive: true });
    try {
      const handle = await open(resolved.path, "wx");
      await handle.close();
      return { relative, absolute: resolved.path, name };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw Object.assign(new Error(t`无法生成唯一的成片文件名`), { status: 500 });
}

/**
 * ACT: 进程被杀会留下 `assets/timeline/.timeline-*` 临时产物与 0 字节成片占位（`uniqueOutputPath` 用 wx 抢占文件名），
 * `finally` 只能覆盖正常结束。每次导出前顺手回收同一工作区里 6 小时以前的残留（在途请求不会活过 6 小时，不会误删）。
 * 0 字节成片名文件额外排除任务表当前 active 任务的 outputName：该任务的占位可能正被本次导出使用。
 * 已知上限：永不再次导出的工作区不会触发回收，交由磁盘清理兜底。
 */
async function sweepOrphanTimelineFiles(cwd: string): Promise<void> {
  const directory = (await resolveWorkspacePath(cwd, "assets/timeline", true)).path;
  let names: string[];
  try { names = await readdir(directory); } catch { return; }
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  // ACT: 同一工作区最多一个 active 任务（部分唯一索引保证），其成片占位不能删。
  const active = u.exportTasks.getActiveExportTask(cwd)?.outputName;
  for (const name of names) {
    const temporary = /^\.timeline-.*\.(mp4|ass|txt|jpg)$/.test(name);
    const placeholder = /^timeline-.*\.mp4$/.test(name) && name.replace(/\.mp4$/, "") !== active;
    if (!temporary && !placeholder) continue;
    const target = `${directory}/${name}`;
    const info = await lstat(target).catch(() => null);
    if (!info?.isFile() || info.mtimeMs > cutoff) continue;
    if (placeholder && info.size !== 0) continue;
    await rm(target, { force: true }).catch(() => {});
  }
}

/**
 * ACT: 面板与 Agent 两条导出入口共用同一份快照前置检查。此前两处各写一份 `readTimelineSnapshot`
 * + 只读判定，改动时必须同步，否则会出现“面板能导、Agent 被拦”这类分叉。只读工程必须在建任务前失败。
 */
function numericTargetRatio(value: unknown) {
  if (typeof value !== "string") return undefined;
  const match = value.trim().match(/^(\d+)\s*[:/]\s*(\d+)$/);
  // ACT: 与 buildTimelineExportPlan 的 parseAspectRatio 保持同一合法性口径，0 边不算明确目标。
  return match && Number(match[1]) > 0 && Number(match[2]) > 0 ? value.trim() : undefined;
}

function greatestCommonDivisor(left: number, right: number): number {
  return right === 0 ? left : greatestCommonDivisor(right, left % right);
}

/** 画幅等价键：16:9 与 1920:1080 归一化成同一键，避免数学等价被当成冲突。 */
function aspectRatioKey(value: string) {
  const match = value.trim().match(/^(\d+)\s*[:/]\s*(\d+)$/);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) return undefined;
  const divisor = greatestCommonDivisor(width, height);
  return `${width / divisor}:${height / divisor}`;
}

/**
 * 目标画幅从主视觉片段对应的画布节点读取；adaptive 或非法值视为“没有明确目标”，不当作硬错误。
 * 只跳过不存在的媒体和没有可靠画布身份的片段，避免它们挡住后续可靠目标；多个可靠片段互相冲突时
 * 返回无明确目标，交给 prepareTimelineExport 记录“画幅未确认”警告，不悄悄任选一个。
 */
async function resolveTimelineTargetRatio(cwd: string, timeline: Timeline, explicit?: string) {
  // ACT: 显式提交了 targetRatio 就必须是正边合法比例；0:0、adaptive 等不能被静默降级成“从画布推断”。
  if (explicit !== undefined) {
    const explicitRatio = numericTargetRatio(explicit);
    if (!explicitRatio) throw Object.assign(new Error(`targetRatio 必须是形如 16:9、两边均为正整数的明确目标画幅；收到「${explicit}」，本次没有创建导出任务`), { status: 400, code: "EXPORT_TARGET_RATIO_INVALID" });
    return explicitRatio;
  }
  const clips = timeline.tracks
    .filter(track => track.kind === "video" && !track.hidden)
    .flatMap(track => track.clips)
    .filter(clip => clip.enabled !== false && (clip.assetRef.kind === "video" || clip.assetRef.kind === "image"));
  let resolved: string | undefined;
  let resolvedKey: string | undefined;
  for (const clip of clips) {
    const path = clip.assetRef.path;
    if (!path) continue;
    try {
      const resolvedPath = await resolveWorkspacePath(cwd, path);
      if (!await fileExists(resolvedPath.path)) continue;
    } catch {
      continue;
    }
    const canvasPath = clip.assetRef.canvasPath;
    const nodeId = clip.assetRef.nodeId;
    if (!canvasPath || !nodeId) continue;
    let ratio: string | undefined;
    try {
      const canvas = JSON.parse((await readFile((await resolveWorkspacePath(cwd, canvasPath)).path)).toString("utf8")) as { nodes?: { id?: unknown; data?: { ratio?: unknown } }[] };
      ratio = numericTargetRatio(canvas.nodes?.find(node => node?.id === nodeId)?.data?.ratio);
    } catch {
      continue;
    }
    if (!ratio) continue;
    const key = aspectRatioKey(ratio);
    if (resolvedKey && key !== resolvedKey) return undefined;
    resolved = ratio;
    resolvedKey = key;
  }
  return resolved;
}

function scopeTimelineForCanvas(timeline: Timeline, canvasPath: string | undefined) {
  if (!canvasPath) return { timeline, skippedClipIds: [] as string[] };
  // ACT: 画布路径就是身份，不做大小写折叠；a.json 与 A.json 是两个画布，
  // 折叠会把另一张画布的片段错误纳入导出。重命名由 moveCanvasTimelineEntries 显式迁移。
  const target = normalizePath(canvasPath);
  const skippedClipIds: string[] = [];
  const tracks = timeline.tracks.map(track => ({
    ...track,
    clips: track.clips.filter(clip => {
      const source = clip.assetRef.canvasPath;
      if (!source) return true;
      if (normalizePath(source) === target) return true;
      skippedClipIds.push(clip.id);
      return false;
    }),
  }));
  return { timeline: { ...timeline, tracks }, skippedClipIds };
}

/** 本次导出中仍缺少画布来源身份的视觉片段；只用于警告与无人值守完成判定，不猜节点。 */
interface TimelineSourceIdentityMissing { clipId: string; shotId?: string; path?: string; reason?: string }

type TimelineSourceVersion = {
  version?: unknown;
  state?: unknown;
  media?: { url?: unknown; path?: unknown };
  provenance?: { shotId?: unknown; inputs?: unknown };
  params?: { shotId?: unknown };
  lineage?: { shotId?: unknown };
};

interface TimelineSourceNode {
  id?: unknown;
  type?: unknown;
  data?: {
    lineage?: { shotId?: unknown };
    provenance?: { shotId?: unknown; inputs?: unknown };
    versions?: TimelineSourceVersion[];
    outputs?: Record<string, { dataType?: unknown; value?: unknown }>;
  };
}

const sourceNodeTypeSuffixes: Record<"image" | "video", readonly string[]> = {
  image: ["imageNode", "imageGenerationNode"],
  video: ["videoNode", "videoGenerationNode"],
};

function versionMediaPaths(version: TimelineSourceVersion) {
  return [version.media?.url, version.media?.path]
    .flatMap(value => typeof value === "string" && value ? [normalizePath(value)] : []);
}

function outputMediaPaths(node: TimelineSourceNode) {
  return Object.values(node.data?.outputs ?? {}).flatMap(output => {
    const value = output?.value as { url?: unknown; path?: unknown } | undefined;
    return [value?.url, value?.path].flatMap(item => typeof item === "string" && item ? [normalizePath(item)] : []);
  });
}

/** 版本自身证据；provenance/params/lineage 的 shotId 必须唯一，互相冲突时返回 conflict。 */
function versionShotEvidence(version: TimelineSourceVersion) {
  const values = [version.provenance?.shotId, version.params?.shotId, version.lineage?.shotId]
    .flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []);
  const unique = [...new Set(values)];
  return { shotId: unique.length === 1 ? unique[0] : undefined, conflict: unique.length > 1 };
}

/** 节点当前证据只属于 active 版本；lineage/provenance 冲突时不能拿来背书。 */
function nodeShotEvidence(node: TimelineSourceNode) {
  const values = [node.data?.lineage?.shotId, node.data?.provenance?.shotId]
    .flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []);
  const unique = [...new Set(values)];
  return { shotId: unique.length === 1 ? unique[0] : undefined, conflict: unique.length > 1 };
}

// ACT: 版本级 provenance 与节点当前 provenance 必须逐项一致（含 shotId），才能认为节点证据对应当前 active 版本。
function provenanceSignature(value: { shotId?: unknown; inputs?: unknown } | undefined) {
  if (!value) return "";
  const shotId = typeof value.shotId === "string" ? value.shotId.trim() : "";
  const inputs = Array.isArray(value.inputs) ? value.inputs.flatMap(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const input = item as Record<string, unknown>;
    return [[input.nodeId, input.handle, input.url, input.version]
      .map(part => typeof part === "string" || typeof part === "number" ? String(part) : "")
      .join("\u0000")];
  }).sort().join("\u0002") : "";
  return `${shotId}\u0001${inputs}`;
}

/**
 * ACT: 已有 canvasPath/nodeId 与待恢复身份必须共用同一套真实性校验：
 * 节点存在、类型与媒体一致、路径精确命中该节点版本/输出、shotId 来自被匹配版本自身证据。
 * 历史版本不得用节点当前 shotId 背书；任何一项无法证明都返回具体原因，由调用方列入 sourceIdentityMissing。
 */
function checkTimelineSourceIdentity(node: TimelineSourceNode, kind: "image" | "video", clipPath: string, clipShotId: string | undefined) {
  if (!sourceNodeTypeSuffixes[kind].some(suffix => typeof node.type === "string" && node.type.endsWith(suffix))) {
    return { ok: false as const, reason: `节点类型 ${typeof node.type === "string" ? node.type : "未知"} 与片段媒体类型 ${kind} 不一致` };
  }
  const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
  const pathMatched = versions.filter(version => versionMediaPaths(version).includes(clipPath));
  const outputMatched = outputMediaPaths(node).includes(clipPath);
  const active = versions.find(version => version.state === "active");
  const matched = pathMatched.length
    ? pathMatched
    : outputMatched && active ? [active] : [];
  if (!matched.length) {
    // ACT: 旧画布节点可能只有 outputs、没有 versions；输出路径精确匹配只能证明“节点当前输出”，
    // 不伪造版本编号，也不把节点当前证据套到任何历史版本。
    if (versions.length || !outputMatched) {
      return { ok: false as const, reason: `片段路径 ${clipPath} 不属于该节点的任何真实版本或输出` };
    }
    const current = nodeShotEvidence(node);
    if (current.conflict) return { ok: false as const, reason: "节点 lineage/provenance 的 shotId 互相冲突" };
    if (clipShotId) {
      if (!current.shotId) return { ok: false as const, reason: `缺少当前输出的 shotId 证据，无法证明片段属于镜头 ${clipShotId}` };
      if (current.shotId !== clipShotId) return { ok: false as const, reason: `当前输出镜头 ${current.shotId} 与片段镜头 ${clipShotId} 不一致` };
    }
    return { ok: true as const, ...(current.shotId ? { shotId: current.shotId } : {}) };
  }
  const distinct = [...new Set(matched.map(version => typeof version.version === "number" ? version.version : -1))];
  const evidence = matched.map(version => ({ version, ...versionShotEvidence(version) }));
  const conflict = evidence.find(item => item.conflict);
  if (conflict) return { ok: false as const, reason: `版本 ${String(conflict.version.version ?? "未知")} 的 provenance/params/lineage shotId 互相冲突` };
  const versionShots = [...new Set(evidence.flatMap(item => item.shotId ? [item.shotId] : []))];
  if (versionShots.length > 1) {
    return { ok: false as const, reason: `同一路径命中多个历史版本且 shotId 不一致（${versionShots.join("、")}）` };
  }
  let shotId: string | undefined = versionShots[0];
  const activeMatched = active && matched.some(version => version === active
    || (typeof version.version === "number" && typeof active.version === "number" && version.version === active.version));
  if (!shotId && activeMatched) {
    const nodeEvidence = nodeShotEvidence(node);
    if (nodeEvidence.conflict) return { ok: false as const, reason: "节点 lineage/provenance 的 shotId 互相冲突" };
    const consistent = !!node.data?.provenance && !!active?.provenance
      && provenanceSignature(node.data.provenance) === provenanceSignature(active.provenance);
    if (consistent) shotId = nodeEvidence.shotId;
  }
  if (clipShotId) {
    if (!shotId) return { ok: false as const, reason: `缺少该版本自身的 shotId/来源证据，无法证明片段属于镜头 ${clipShotId}` };
    if (shotId !== clipShotId) return { ok: false as const, reason: `来源镜头 ${shotId} 与片段镜头 ${clipShotId} 不一致` };
  }
  return { ok: true as const, version: distinct.length === 1 && distinct[0]! >= 0 ? distinct[0] : undefined, ...(shotId ? { shotId } : {}) };
}

/**
 * ACT: 旧 Agent 插入的派生中间片可能只带 shotId/path，没有 canvasPath/nodeId。
 * 在导出 preflight 内读取同一份画布文件做确定性恢复：已有身份和待恢复身份都走同一个校验函数；
 * 已有身份无效时不换绑，只去掉 nodeId 并记录具体原因；恢复候选必须唯一，0 个或多个都保持缺失。
 * 导出结束后不再读取画布补来源。
 */
async function restoreTimelineSourceIdentity(cwd: string, timeline: Timeline, canvasPath: string): Promise<{ timeline: Timeline; reasons: Map<string, string> }> {
  // ACT: 来源完整性只针对实际可能进入导出计划的视觉片段；隐藏轨道、禁用片段、音频与文字不参与。
  const targets = timeline.tracks.flatMap(track => (track.kind === "video" && !track.hidden ? track.clips : []))
    .filter(clip => clip.enabled !== false && (clip.assetRef.kind === "video" || clip.assetRef.kind === "image"));
  const reasons = new Map<string, string>();
  if (!targets.length) return { timeline, reasons };
  let nodes: TimelineSourceNode[] = [];
  try {
    const parsed = JSON.parse((await readFile((await resolveWorkspacePath(cwd, canvasPath)).path)).toString("utf8")) as { nodes?: unknown };
    nodes = Array.isArray(parsed.nodes)
      ? parsed.nodes.filter((node): node is TimelineSourceNode => !!node && typeof node === "object" && !Array.isArray(node))
      : [];
  } catch {
    // 画布不可读时按全部缺失处理，不伪造来源，也不阻断导出本身。
    nodes = [];
  }
  const restored = new Map<string, string>();
  for (const clip of targets) {
    const kind = clip.assetRef.kind as "image" | "video";
    const clipPath = clip.assetRef.path ? normalizePath(clip.assetRef.path) : "";
    const shotId = clip.assetRef.shotId?.trim();
    const nodeId = clip.assetRef.nodeId;
    if (!clipPath) {
      reasons.set(clip.id, "片段缺少可验证的素材路径");
      continue;
    }
    if (nodeId) {
      const node = nodes.find(item => item.id === nodeId);
      if (!node) {
        reasons.set(clip.id, `画布节点 ${nodeId} 不存在（可能已删除或画布已更换）`);
        continue;
      }
      const check = checkTimelineSourceIdentity(node, kind, clipPath, shotId);
      if (!check.ok) reasons.set(clip.id, check.reason);
      continue;
    }
    if (!shotId) {
      reasons.set(clip.id, "片段没有 canvasPath/nodeId，也没有 shotId，无法恢复来源");
      continue;
    }
    // ACT: 恢复与已有身份使用同一函数；成功条件只按版本级证据，拒绝用节点当前 shotId 给旧版本背书。
    const candidates = nodes.filter(node => checkTimelineSourceIdentity(node, kind, clipPath, shotId).ok);
    if (candidates.length === 1) restored.set(clip.id, candidates[0]!.id as string);
    else if (!candidates.length) reasons.set(clip.id, `镜头 ${shotId} 与路径 ${clipPath} 在画布中找不到唯一来源节点`);
    else reasons.set(clip.id, `镜头 ${shotId} 与路径 ${clipPath} 同时命中 ${candidates.length} 个来源节点，无法唯一恢复`);
  }
  const tracks = timeline.tracks.map(track => ({
    ...track,
    clips: track.clips.map(clip => {
      const restoredId = restored.get(clip.id);
      if (restoredId) return { ...clip, assetRef: { ...clip.assetRef, canvasPath, nodeId: restoredId } };
      if (!reasons.has(clip.id)) return clip;
      const { nodeId: _nodeId, ...assetRef } = clip.assetRef;
      return { ...clip, assetRef };
    }),
  }));
  return { timeline: { ...timeline, tracks }, reasons };
}

async function prepareExportSource(cwd: string, canvasPath: string): Promise<{ timeline: Timeline; skippedClipIds: string[]; revision: string }> {
  const snapshot = await readTimelineSnapshot(cwd, canvasPath);
  if (snapshot.status === "readOnly") {
    throw new TimelineSnapshotError("TIMELINE_EXPORT_READ_ONLY", "时间轴以只读方式打开，请先另存副本");
  }
  if (snapshot.status === "missing") {
    throw new TimelineSnapshotError("TIMELINE_SNAPSHOT_INVALID", "当前画布还没有时间轴快照");
  }
  // ACT: 这里只读快照并限定画布范围；交付核验统一放到最终导出计划生成之后。
  // 同时带回这次读取的源 revision，后续证据只能绑定它，不能在导出结束后重新读时间轴补证。
  return { ...scopeTimelineForCanvas(snapshot.timeline, canvasPath), revision: snapshot.revision };
}

async function prepareTimelineExport(
  cwd: string,
  timeline: Timeline,
  request: Pick<TimelineExportInput, "allowMissing" | "allowTextUnavailable" | "width" | "height" | "targetRatio" | "canvasPath"> & { skippedClipIds?: readonly string[]; timelineRevision: string; approvedMissingAssets?: readonly MissingTimelineAsset[]; delivery?: DeliveryContract; sourceReasons?: ReadonlyMap<string, string> },
  factory: FfmpegFactory,
  requestId: string,
  outputName: string,
  signal: AbortSignal,
): Promise<PreparedTimelineExport> {
  if (request.skippedClipIds?.length && !timeline.tracks.some(track => track.clips.length)) {
    throw Object.assign(new Error(t`当前画布没有可导出的片段；其他画布片段已跳过，请先显式导入或复制到当前画布`), { status: 400 });
  }
  await sweepOrphanTimelineFiles(cwd).catch(error => console.warn("清理孤儿导出临时文件失败，已跳过", error));
  signal.throwIfAborted();
  const assets = await resolveAssets(cwd, timeline);
  signal.throwIfAborted();
  await attachProbeInfo(factory, timeline, assets);
  signal.throwIfAborted();
  const missing = findMissingClipIds({ timeline, assets });
  if (missing.length && !request.allowMissing) throw new TimelineExportMissingError(describeMissingClips(timeline, assets, missing));
  // ACT: allowMissing 只覆盖用户看到并批准过的那批片段。重试读的是当前时间轴；
  // 之后新增的缺失片段不能被同一个布尔值顺带跳过，必须重新确认授权。
  if (missing.length && request.approvedMissingAssets) {
    // ACT: 授权必须绑定 clipId + assetPath；只认 clipId 时，同一片段换了缺失资产仍会被静默跳过。
    const approved = new Set(request.approvedMissingAssets.map(item => `${item.clipId}\u0000${item.assetPath}`));
    const unapproved = describeMissingClips(timeline, assets, missing).filter(item => !approved.has(`${item.clipId}\u0000${item.assetPath}`));
    if (unapproved.length) {
      const error = new TimelineExportMissingError(unapproved);
      throw Object.assign(error, { message: t`时间轴有 ${unapproved.length} 个缺失片段不在上次批准的跳过范围内（或缺失资产已变化）；请重新确认后再导出` });
    }
  }

  const output = await uniqueOutputPath(cwd, outputName);
  let plannedTempPaths: string[] = [];
  try {
    const tempRelative = `assets/timeline/.${output.name}-${requestId}.mp4`;
    const tempAbsolute = (await resolveWorkspacePath(cwd, tempRelative, true)).path;
    const subtitleAbsolute = (await resolveWorkspacePath(cwd, `assets/timeline/.${output.name}-${requestId}.ass`, true)).path;
    const textFileBase = (await resolveWorkspacePath(cwd, `assets/timeline/.${output.name}-${requestId}`, true)).path;
    const capabilities = await queryTextCapabilities();
    signal.throwIfAborted();

    const plan = buildTimelineExportPlan({
      timeline,
      assets,
      missingClipIds: missing,
      allowMissing: !!request.allowMissing,
      allowTextUnavailable: !!request.allowTextUnavailable,
      preSkippedClipIds: request.skippedClipIds,
      targetRatio: request.targetRatio,
      soundMode: request.delivery?.sound.mode,
      outputAbsolutePath: tempAbsolute,
      outputRelativePath: output.relative,
      width: request.width,
      height: request.height,
      capabilities,
      subtitleAbsolutePath: subtitleAbsolute,
      textFileBaseAbsolute: textFileBase,
    });
    // ACT: prepared 尚未构造，cleanupTimelineExport 覆盖不到这里；先记下本次计划要写的临时文件，写入失败时局部回收。
    plannedTempPaths = [
      ...(plan.subtitleFile ? [plan.subtitleFile.path] : []),
      ...(plan.textFiles?.map(file => file.path) ?? []),
    ];
    // ACT: 交付核验只在这里执行一次，读取的是最终导出计划里真正参与成片的输入。
    if (request.delivery) {
      const validation = validateDeliveryPlan(plan, request.delivery);
      if (!validation.ok) {
        const errors = validation.issues.filter(issue => issue.severity === "error");
        throw Object.assign(new Error(`交付合同未通过核验：${errors.map(issue => issue.message).join("；")}`), {
          status: 409,
          code: "DELIVERY_VALIDATION_FAILED",
          data: { code: "DELIVERY_VALIDATION_FAILED", issues: validation.issues },
        });
      }
    }
    if (!request.targetRatio && request.width === undefined && request.height === undefined) {
      plan.warnings.push({
        code: "timeline-target-ratio-unknown",
        message: t`未获得画布节点的明确目标画幅（adaptive 或缺少比例信息），成片按源媒体画幅输出；请复核画幅。`,
      });
    }
    if (request.skippedClipIds?.length) {
      plan.warnings.push({
        code: "timeline-foreign-canvas-skipped",
        message: t`已跳过 ${request.skippedClipIds.length} 个其他画布片段，默认不参与当前画布导出；请确认这些片段是否需要显式导入。`,
      });
    }
    if (plan.subtitleFile) await writeWorkspaceFile(plan.subtitleFile.path, plan.subtitleFile.content);
    for (const file of plan.textFiles ?? []) await writeWorkspaceFile(file.path, file.content);
    // ACT: 缺失来源只按最终计划实际进入成片的视觉片段计算；隐藏/禁用/缺失资产/音频/文字不阻断。
    const clipById = new Map(timeline.tracks.flatMap(track => track.clips).map(clip => [clip.id, clip]));
    const sourceIdentityMissing: TimelineSourceIdentityMissing[] = plan.visualSources
      .filter(source => !source.nodeId)
      .map(source => {
        const clip = clipById.get(source.clipId);
        const shotId = clip?.assetRef.shotId?.trim();
        const path = clip?.assetRef.path;
        const reason = request.sourceReasons?.get(source.clipId);
        return { clipId: source.clipId, ...(shotId ? { shotId } : {}), ...(path ? { path } : {}), ...(reason ? { reason } : {}) };
      });

    return {
      plan,
      factory,
      tempRelative,
      tempAbsolute,
      ...(plan.subtitleFile ? { subtitleAbsolute } : {}),
      ...(plan.textFiles?.length ? { textAbsolutePaths: plan.textFiles.map(file => file.path) } : {}),
      finalRelative: output.relative,
      finalAbsolute: output.absolute,
      assetRelative: `timeline/${output.name}.mp4`,
      ...(request.canvasPath ? { canvasPath: request.canvasPath } : {}),
      timelineRevision: request.timelineRevision,
      sourceIdentityMissing,
      warnings: [...plan.warnings],
      review: { timeline, assets },
      missingAssets: describeMissingClips(timeline, assets, missing),
      committed: false,
    };
  } catch (error) {
    // ACT: 本次 requestId 的字幕/文字临时路径在 prepared 构造前失败时没有后续 cleanup，必须在这里删净再抛原错误。
    for (const path of plannedTempPaths) await rm(path, { force: true }).catch(() => {});
    await rm(output.absolute, { force: true }).catch(() => {});
    throw error;
  }
}

async function registerGlobalAsset(prepared: PreparedTimelineExport): Promise<{ registered: boolean; warning?: TimelineExportWarning }> {
  try {
    const info = await lstat(prepared.finalAbsolute);
    // ACT: 全局素材库沿用 /api/assets/save 的 writeAssetFile 注册路径，单文件上限 100 MB。
    if (info.size > 100 * 1024 * 1024) {
      return { registered: false, warning: { code: "asset-register-too-large", message: t`成片超过 100 MB，已留在工作区 assets/，未写入全局素材库` } };
    }
    try {
      await u.assets.createAssetDirectory("timeline");
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
    await u.assets.writeAssetFile(prepared.assetRelative, await readFile(prepared.finalAbsolute));
    return { registered: true };
  } catch (error) {
    return {
      registered: false,
      warning: { code: "asset-register-failed", message: t`成片已生成，但写入全局素材库失败：${fallbackMessage(error)}` },
    };
  }
}

async function finalizeTimelineExport(prepared: PreparedTimelineExport, signal: AbortSignal) {
  const info = await probe(prepared.factory, prepared.tempAbsolute);
  const duration = info?.format?.duration;
  const video = info?.streams?.find(stream => stream.codec_type === "video");
  if (!info || !video || typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
    throw new Error(t`成片已生成但无法读取有效的视频流，未提交输出`);
  }
  if (Math.abs(duration - prepared.plan.durationSeconds) > Math.max(0.1, 2 / prepared.plan.fpsNumber)) {
    throw new Error(t`成片实测时长 ${duration}s 与计划 ${prepared.plan.durationSeconds}s 不一致，未提交输出`);
  }
  if ((video.width && video.width !== prepared.plan.width) || (video.height && video.height !== prepared.plan.height)) {
    throw new Error(t`成片实测尺寸 ${video.width}×${video.height} 与计划 ${prepared.plan.width}×${prepared.plan.height} 不一致，未提交输出`);
  }
  const outputSample = parsedAspectRatio(video.sample_aspect_ratio);
  const outputDisplay = parsedAspectRatio(video.display_aspect_ratio);
  const outputAspect = outputDisplay?.value
    ?? (outputSample && video.width && video.height ? (video.width * outputSample.value) / video.height : undefined);
  if (outputAspect !== undefined && Math.abs(outputAspect - prepared.plan.width / prepared.plan.height) / (prepared.plan.width / prepared.plan.height) > 0.005) {
    prepared.warnings.push({
      code: "timeline-output-aspect-mismatch",
      message: t`成片实测 DAR ${outputDisplay?.raw ?? outputAspect.toFixed(3)} 与计划 ${prepared.plan.width}×${prepared.plan.height} 不一致，请复核画幅后再采用。`,
    });
  }
  if (outputSample && Math.abs(outputSample.value - 1) > 0.001) {
    prepared.warnings.push({
      code: "timeline-output-sar-mismatch",
      message: t`成片实测 SAR ${outputSample.raw}，像素宽高比不是 1:1；请复核画幅后再采用。`,
    });
  }
  const hasAudio = info.streams!.some(stream => stream.codec_type === "audio");
  // ACT: 这里只做成片 sanity check（是否仍有音轨）；声音来源是否合规已由 deliveryCheck 在最终计划上核验，不能用“存在任意音频流”反推来源。
  if (prepared.plan.soundMode === "none") {
    if (hasAudio) throw new Error(t`交付合同要求无声成片，但实测仍有音频流，未提交输出`);
  } else if (prepared.plan.soundMode === "post") {
    if (!hasAudio) throw new Error(t`交付合同要求后期声音，但成片实测没有音频流，未提交输出`);
  } else if (prepared.plan.soundMode === "native") {
    if (!hasAudio) throw new Error(t`交付合同要求原生声音，但成片实测没有音频流；源视频可能没有音轨，未提交输出`);
  } else if (prepared.plan.hasAudio && !hasAudio) {
    throw new Error(t`成片方案要求声音，但实测没有音频流，未提交输出`);
  }
  signal.throwIfAborted();
  await rename(prepared.tempAbsolute, prepared.finalAbsolute);
  prepared.committed = true;
  const registration = await registerGlobalAsset(prepared);
  if (registration.warning) prepared.warnings.push(registration.warning);
  return { registration, durationSeconds: duration, hasAudio };
}

interface TimelineExportStart {
  outputPath: string;
  assetPath: string;
  durationSeconds: number;
  width: number;
  height: number;
  warnings: TimelineExportWarning[];
  missingClipIds: string[];
  skippedClipIds: string[];
  /** 本次导出归属的画布；用于面板恢复任务时避免把另一个画布的导出显示到当前画布。 */
  canvasPath?: string;
}

/** 成片视觉片段的真实来源序列；同一节点被多个片段复用时逐片保留。 */
export interface TimelineExportComposition {
  operation: "concat";
  sequence: { nodeId: string }[];
}

interface TimelineExportCompleted {
  outputPath: string;
  assetPath: string | null;
  durationSeconds: number;
  hasAudio: boolean;
  warnings: TimelineExportWarning[];
  /** 本次导出开始时读取的源时间轴 revision；导出后编辑时间轴不会改写这份证据。 */
  timelineRevision: string;
  /** 实际进入成片的视觉片段数；与 composition.sequence 不一致时说明来源链不完整。 */
  visualClipCount: number;
  /** 本次导出中仍无法恢复来源节点身份的视觉片段。 */
  sourceIdentityMissing?: TimelineSourceIdentityMissing[];
  /** 本次最终导出计划采用的明确目标画幅；adaptive、缺失或冲突时缺省。 */
  targetRatio?: string;
  /** 目标画幅与源画幅不一致、已按 contain 等比补边；源画幅不可确认时缺省。 */
  aspectAdapted?: boolean;
  /** 本次最终导出计划里的视觉来源；导出后不再读时间轴，避免期间编辑改变 composition。 */
  composition?: TimelineExportComposition;
  /** 审片对照页的工作区相对路径；生成失败时为 undefined，不影响成片。 */
  reviewPath?: string;
}

function timelineExportStart(prepared: PreparedTimelineExport): TimelineExportStart {
  return {
    outputPath: prepared.plan.outputPath,
    assetPath: prepared.assetRelative,
    durationSeconds: prepared.plan.durationSeconds,
    width: prepared.plan.width,
    height: prepared.plan.height,
    warnings: prepared.plan.warnings,
    missingClipIds: prepared.plan.missingClipIds,
    skippedClipIds: prepared.plan.skippedClipIds,
    ...(prepared.canvasPath ? { canvasPath: prepared.canvasPath } : {}),
  };
}

function timelineExportComposition(plan: TimelineExportPlan): TimelineExportComposition | undefined {
  const sequence = plan.visualSources.flatMap(source => source.nodeId ? [{ nodeId: source.nodeId }] : []);
  return sequence.length ? { operation: "concat", sequence } : undefined;
}

/**
 * ACT: 面板与 Agent 两条入口共用的「执行 → 进度 → 黑帧抽检 → 收尾登记」实现。
 * 差异只在事件转发与任务进度回写：面板通过 `onEvent`/`onProgress` 写 SSE 与任务表，Agent 两条都省略。
 */
async function runTimelineExport(options: {
  cwd: string;
  prepared: PreparedTimelineExport;
  requestId: string;
  paths: Awaited<ReturnType<typeof u.ffmpeg.prepareWorkspaceFfmpeg>>;
  controller: AbortController;
  onProgress?: (percent: number) => void;
  onEvent?: (event: FfmpegRemoteEvent) => void;
}): Promise<TimelineExportCompleted> {
  const { cwd, prepared, requestId, paths, controller, onProgress, onEvent } = options;
  const request: BrowserFfmpegRequest = {
    directory: cwd,
    requestId,
    options: {},
    calls: prepared.plan.calls,
    operation: prepared.plan.operation,
  };
  let failed = false;
  let failureMessage = "FFmpeg 执行失败";
  await u.ffmpeg.executeWorkspaceFfmpeg(cwd, request, event => {
    onEvent?.(event);
    if (event.event === "error") {
      failed = true;
      const failure = event.args[0] as { message?: unknown; code?: unknown } | undefined;
      if (typeof failure?.message === "string") failureMessage = ffmpegErrorMessage(failure);
      return;
    }
    if (event.event !== "progress") return;
    const progress = event.args[0] as { percent?: unknown; timemark?: unknown } | undefined;
    const elapsed = typeof progress?.timemark === "string" ? parseFfmpegTimemark(progress.timemark) : undefined;
    const percent = typeof progress?.percent === "number"
      ? progress.percent
      : elapsed !== undefined && prepared.plan.durationSeconds > 0
      ? elapsed / prepared.plan.durationSeconds * 100
      : undefined;
    // ACT: ffmpeg 的 percent 以 timemark 估算，可能超过 100（实测 1344%），统一夹到 0–99；完成时的 100 由调用方单独发送。
    if (percent !== undefined && Number.isFinite(percent)) onProgress?.(Math.min(99, Math.max(0, percent)));
  }, controller.signal, paths);
  controller.signal.throwIfAborted();
  if (failed) throw Object.assign(new Error(failureMessage), { status: 500, code: "FFMPEG_EXECUTION_FAILED" });

  // ACT: 黑帧抽检是导出后的增强动作，失败只记日志，不能影响已完成的导出结果与产物登记。
  try {
    const blackFrameAtStart = await hasBlackFrame(prepared.factory, cwd, prepared.tempRelative, 0.1, controller.signal);
    const blackFrameInMiddle = await hasBlackFrame(prepared.factory, cwd, prepared.tempRelative, prepared.plan.durationSeconds / 2, controller.signal);
    if (blackFrameAtStart || blackFrameInMiddle) {
      prepared.warnings.push({ code: "black-frame-suspected", message: "成片首帧或中段帧疑似黑场，请检查时间轴素材" });
    }
  } catch (error) {
    if (!controller.signal.aborted) console.warn("[时间轴导出] 黑帧抽检失败，已跳过：", error instanceof Error ? error.message : String(error));
  }
  controller.signal.throwIfAborted();
  const { registration, durationSeconds, hasAudio } = await finalizeTimelineExport(prepared, controller.signal);
  // ACT: 审片对照页是导出后的增强产物；生成失败只记日志，不回滚已成功登记的成片。
  let reviewPath: string | undefined;
  try {
    reviewPath = await writeTimelineReviewSheet({
      cwd,
      timeline: prepared.review.timeline,
      assets: prepared.review.assets,
      factory: prepared.factory,
      outputName: prepared.finalRelative.replace(/^.*\//, "").replace(/\.mp4$/, ""),
      outputRelative: prepared.finalRelative,
      signal: controller.signal,
    });
  } catch (error) {
    if (!controller.signal.aborted) console.warn("[时间轴导出] 审片对照页生成失败，已跳过：", error instanceof Error ? error.message : String(error));
  }
  const composition = timelineExportComposition(prepared.plan);
  // ACT: 来源恢复不了时必须带出具体片段；不能让上层把空 derivedFrom 当成完整来源记录。
  for (const item of prepared.sourceIdentityMissing) {
    prepared.warnings.push({
      code: "timeline-source-identity-missing",
      clipId: item.clipId,
      message: t`片段「${item.clipId}」（镜头 ${item.shotId ?? "未关联"}，路径 ${item.path ?? "无"}）无法在本次画布快照中找到真实版本/输出路径证据或唯一来源节点${item.reason ? `：${item.reason}` : ""}；成片来源链不完整，请补全该片段的 canvasPath/nodeId 或可信来源记录后重新导出。`,
    });
  }
  return {
    outputPath: prepared.finalRelative,
    assetPath: registration.registered ? prepared.assetRelative : null,
    durationSeconds,
    hasAudio,
    warnings: prepared.warnings,
    timelineRevision: prepared.timelineRevision,
    visualClipCount: prepared.plan.visualClipCount,
    ...(prepared.sourceIdentityMissing.length ? { sourceIdentityMissing: prepared.sourceIdentityMissing } : {}),
    ...(prepared.plan.targetRatio ? { targetRatio: prepared.plan.targetRatio } : {}),
    ...(prepared.plan.aspectAdapted !== undefined ? { aspectAdapted: prepared.plan.aspectAdapted } : {}),
    ...(composition ? { composition } : {}),
    ...(reviewPath ? { reviewPath } : {}),
  };
}

/** 两条入口共用的临时产物回收：未提交（或提交失败）的成片占位、字幕与 drawtext 文本文件。 */
async function cleanupTimelineExport(prepared?: PreparedTimelineExport) {
  if (!prepared) return;
  if (!prepared.committed) {
    await rm(prepared.tempAbsolute, { force: true }).catch(() => {});
    await rm(prepared.finalAbsolute, { force: true }).catch(() => {});
  }
  if (prepared.subtitleAbsolute) await rm(prepared.subtitleAbsolute, { force: true }).catch(() => {});
  for (const path of prepared.textAbsolutePaths ?? []) await rm(path, { force: true }).catch(() => {});
}

export type TimelineExportStartOptions = {
  allowTextUnavailable?: boolean;
  allowMissing?: boolean;
  approvedMissingAssets?: MissingTimelineAsset[];
  canvasPath?: string;
  targetRatio?: string;
  width?: number;
  height?: number;
  delivery?: DeliveryContract;
  agentExport?: boolean;
};

export interface PreparedTimelineExportRun {
  cwd: string;
  exportTaskId: string;
  requestId: string;
  requestKey: string;
  controller: AbortController;
  paths: Awaited<ReturnType<typeof u.ffmpeg.prepareWorkspaceFfmpeg>>;
  prepared: PreparedTimelineExport;
  releaseFileLock?: () => void;
  resolveFinished: () => void;
  detachAbort: () => void;
}

/**
 * 导出启动前置：读快照 → 生成最终计划 → 唯一一次交付核验 → 建并登记任务。
 * Agent 导出与任务重试共用本实现；函数返回即代表可以开始 run，失败直接抛给调用方。
 */
export async function preflightTimelineExport(cwd: string, options?: TimelineExportStartOptions, signal?: AbortSignal): Promise<PreparedTimelineExportRun> {
  signal?.throwIfAborted();
  if (!options?.canvasPath) throw Object.assign(new Error("导出缺少画布归属，不能回退旧项目级时间轴；请从时间轴面板重新导出"), { status: 400, code: "EXPORT_CANVAS_REQUIRED" });
  // ACT: Agent 导出必须显式提交交付合同；手动旧项目导出没有 delivery，但带 agentExport=false，继续走原有导出路径。
  if (options.agentExport === true && !options.delivery) throw Object.assign(new Error("Agent 导出缺少交付合同：必须显式提交 shots、sound 与 subtitles；手动旧项目导出不受此限制"), { status: 400, code: "EXPORT_DELIVERY_CONTRACT_MISSING" });
  const requestKey = `${cwd}\0timeline`;
  if (requests.has(requestKey)) throw Object.assign(new Error(t`该工作区已有导出任务正在运行`), { status: 409, code: "EXPORT_BUSY" });
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const detachAbort = () => signal?.removeEventListener("abort", abort);
  const finished = Promise.withResolvers<void>();
  const exportTaskId = crypto.randomUUID();
  const requestId = crypto.randomUUID();
  const outputName = `timeline-${timestampName()}`;
  let taskRegistered = false;
  let prepared: PreparedTimelineExport | undefined;
  let releaseFileLock: (() => void) | undefined;
  // ACT: 预检期间先占住工作区导出通道，避免两次 Agent/重试同时探测和占位；任务记录在核验通过后才创建。
  requests.set(requestKey, { controller, finished: finished.promise });
  try {
    const source = await prepareExportSource(cwd, options.canvasPath);
    // ACT: 来源身份在同一份 preflight 快照内恢复，之后不再读取画布补来源。
    const identity = await restoreTimelineSourceIdentity(cwd, source.timeline, options.canvasPath);
    const paths = await u.ffmpeg.prepareWorkspaceFfmpeg(controller.signal);
    const factory = await u.ffmpeg.createWorkspaceFfmpeg(cwd, controller.signal);
    const targetRatio = await resolveTimelineTargetRatio(cwd, identity.timeline, options.targetRatio);
    prepared = await prepareTimelineExport(cwd, identity.timeline, {
      allowTextUnavailable: !!options.allowTextUnavailable,
      allowMissing: !!options.allowMissing,
      approvedMissingAssets: options.approvedMissingAssets,
      targetRatio,
      canvasPath: options.canvasPath,
      timelineRevision: source.revision,
      width: options.width,
      height: options.height,
      skippedClipIds: source.skippedClipIds,
      delivery: options.delivery,
      sourceReasons: identity.reasons,
    }, factory, requestId, outputName, controller.signal);

    // ACT: 最终计划与交付核验都通过后才登记任务；前置失败不能留下“运行中/已启动”的假任务。
    u.exportTasks.createExportTask(exportTaskId, cwd, outputName, controller, finished.promise);
    taskRegistered = true;
    u.exportTasks.updateExportTask(exportTaskId, {
      result: {
        contract: {
          ...options,
          ...(targetRatio ? { targetRatio } : {}),
          ...(prepared.missingAssets.length ? { approvedMissingAssets: prepared.missingAssets } : {}),
        },
        start: timelineExportStart(prepared),
      },
    });
    releaseFileLock = u.workspaceFile.lockWorkspaceFiles([prepared.finalAbsolute]);
    return {
      cwd, exportTaskId, requestId, requestKey, controller, paths, prepared, releaseFileLock,
      resolveFinished: () => finished.resolve(),
      detachAbort,
    };
  } catch (error) {
    if (taskRegistered) {
      u.exportTasks.updateExportTask(exportTaskId, {
        status: controller.signal.aborted ? "canceled" : "failed",
        error: controller.signal.aborted ? t`已取消导出` : translateError(error),
      });
      u.exportTasks.releaseExportTask(exportTaskId);
    }
    await cleanupTimelineExport(prepared);
    releaseFileLock?.();
    if (requests.get(requestKey)?.controller === controller) requests.delete(requestKey);
    detachAbort();
    finished.resolve();
    throw error;
  }
}

/** 执行已经通过 preflight 的导出；失败写入任务表并把错误抛给调用方。 */
export async function startTimelineExportRun(run: PreparedTimelineExportRun): Promise<{ exportTaskId: string } & TimelineExportCompleted> {
  try {
    const completed = await runTimelineExport({
      cwd: run.cwd, prepared: run.prepared, requestId: run.requestId, paths: run.paths, controller: run.controller,
      // ACT: Agent 入口没有 SSE 订阅方，进度只能写任务中心，否则面板看到的进度长期停在 0。
      onProgress: percent => u.exportTasks.updateExportTask(run.exportTaskId, { progress: percent }),
    });
    u.exportTasks.updateExportTask(run.exportTaskId, { status: "succeeded", progress: 100, error: null, result: { completed } });
    return { exportTaskId: run.exportTaskId, ...completed };
  } catch (error) {
    u.exportTasks.updateExportTask(run.exportTaskId, {
      status: run.controller.signal.aborted ? "canceled" : "failed",
      error: run.controller.signal.aborted ? t`已取消导出` : translateError(error),
    });
    throw error;
  } finally {
    await cleanupTimelineExport(run.prepared);
    run.releaseFileLock?.();
    if (requests.get(run.requestKey)?.controller === run.controller) requests.delete(run.requestKey);
    u.exportTasks.releaseExportTask(run.exportTaskId);
    run.detachAbort();
    run.resolveFinished();
  }
}

export async function exportTimelineFromAgent(cwd: string, signal?: AbortSignal, options?: TimelineExportStartOptions) {
  const run = await preflightTimelineExport(cwd, options, signal);
  return startTimelineExportRun(run);
}

export default Router().post("/", validateFields(timelineInputSchema.shape), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const input = timelineInputSchema.parse(req.body, validationOptions()) as BrowserFfmpegRequest & { exportTaskId?: string; timelineExport?: TimelineExportInput };
  const cwd = await u.workspace.resolveWorkspace(req, input.directory);
  if (input.timelineExport && !input.exportTaskId) throw Object.assign(new Error(t`缺少导出任务标识`), { status: 400 });
  const exportTaskId = input.timelineExport ? input.exportTaskId : undefined;
  const outputName = input.timelineExport ? `timeline-${timestampName()}` : "";
  const requestKey = `${cwd}\0${input.timelineExport ? "timeline" : input.requestId}`;
  if (input.operation.method === "cancel") {
    if (input.exportTaskId) {
      await u.exportTasks.cancelExportTask(input.exportTaskId, cwd);
      res.json(success());
      return;
    }
    const active = requests.get(requestKey);
    active?.controller.abort();
    await active?.finished;
    res.json(success());
    return;
  }
  const controller = new AbortController();
  const finished = Promise.withResolvers<void>();
  if (input.operation.method !== "prepare") {
    if (requests.has(requestKey)) throw Object.assign(new Error(t`该工作区已有导出任务正在运行`), { status: 409, code: "EXPORT_BUSY" });
    if (exportTaskId) {
      u.exportTasks.createExportTask(exportTaskId, cwd, outputName, controller, finished.promise);
      // ACT: 在准备/探测前写入合同，缺素材等前置失败也能带着画布与目标画幅重试。
      u.exportTasks.updateExportTask(exportTaskId, { result: { contract: { ...readTimelineExportContract(input.timelineExport), agentExport: false } } });
    }
    requests.set(requestKey, { controller, finished: finished.promise });
  }
  const close = () => { if (!exportTaskId) controller.abort(); };
  res.once("close", close);
  req.once("aborted", close);
  req.socket.once("close", close);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let prepared: PreparedTimelineExport | undefined;
  let releaseFileLock: (() => void) | undefined;
  let streamedError = false;
  const send = (event: FfmpegRemoteEvent) => {
    if (event.event === "error") streamedError = true;
    const failure = event.event === "error" ? event.args[0] as { message?: unknown; code?: unknown; i18nMessage?: unknown } | undefined : undefined;
    if (failure && typeof failure.message === "string") {
      const { i18nMessage, ...details } = failure;
      event = { ...event, args: [{ ...details, message: ffmpegErrorMessage(failure) }, ...event.args.slice(1)] };
    }
    if (event.event === "progress") {
      const progress = event.args[0] as { percent?: unknown } | undefined;
      // ACT: ffmpeg 的 percent 以 timemark 估算，可能超过 100（实测 1344%），
      // 这里按数据库同样的口径夹取，避免前端出现荒谬进度；完成时的 100 单独发送。
      if (typeof progress?.percent === "number" && Number.isFinite(progress.percent)) {
        event = { ...event, args: [{ ...progress, percent: Math.min(99, Math.max(0, progress.percent)) }, ...event.args.slice(1)] };
      }
    }
    if (!res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  try {
    const paths = await u.ffmpeg.prepareWorkspaceFfmpeg(controller.signal);
    if (input.operation.method === "prepare") {
      res.json(success());
      return;
    }
    if (input.timelineExport) {
      const source = await prepareExportSource(cwd, input.timelineExport.canvasPath);
      const identity = await restoreTimelineSourceIdentity(cwd, source.timeline, input.timelineExport.canvasPath);
      const targetRatio = await resolveTimelineTargetRatio(cwd, identity.timeline, input.timelineExport.targetRatio);
      if (exportTaskId) {
        u.exportTasks.updateExportTask(exportTaskId, {
          result: { contract: { ...readTimelineExportContract(input.timelineExport), ...(targetRatio ? { targetRatio } : {}), agentExport: false } },
        });
      }
      const factory = await u.ffmpeg.createWorkspaceFfmpeg(cwd, controller.signal);
      prepared = await prepareTimelineExport(cwd, identity.timeline, {
        ...input.timelineExport,
        targetRatio,
        timelineRevision: source.revision,
        skippedClipIds: source.skippedClipIds,
        sourceReasons: identity.reasons,
      }, factory, input.requestId, outputName, controller.signal);
      // ACT: 面板导出同样把实际跳过的缺失片段写进合同；任务中心重试不读前端弹窗，只能靠这份授权。
      if (exportTaskId) {
        u.exportTasks.updateExportTask(exportTaskId, {
          result: {
            contract: {
              ...readTimelineExportContract(input.timelineExport),
              ...(targetRatio ? { targetRatio } : {}),
              ...(prepared.missingAssets.length ? { approvedMissingAssets: prepared.missingAssets } : {}),
              agentExport: false,
            },
          },
        });
      }
      releaseFileLock = u.workspaceFile.lockWorkspaceFiles([prepared.finalAbsolute]);
    }
    res.set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    heartbeat = setInterval(() => { if (!res.destroyed) res.write(": keepalive\n\n"); }, 1000);
    if (!prepared) {
      await u.ffmpeg.executeWorkspaceFfmpeg(cwd, input, send, controller.signal, paths);
      controller.signal.throwIfAborted();
      res.end();
      return;
    }
    const start = timelineExportStart(prepared);
    if (exportTaskId) u.exportTasks.updateExportTask(exportTaskId, { result: { start } });
    res.write(`data: ${JSON.stringify({
      event: "timeline-export",
      args: [start],
    })}\n\n`);
    const completed = await runTimelineExport({
      cwd,
      prepared,
      requestId: input.requestId,
      paths,
      controller,
      onEvent: send,
      onProgress: percent => {
        if (exportTaskId) u.exportTasks.updateExportTask(exportTaskId, { progress: percent });
      },
    });
    if (exportTaskId) u.exportTasks.updateExportTask(exportTaskId, { status: "succeeded", progress: 100, error: null, result: { completed } });
    if (!res.destroyed) {
      res.write(`data: ${JSON.stringify({ event: "progress", args: [{ percent: 100 }] })}\n\n`);
      res.write(`data: ${JSON.stringify({
        event: "timeline-export-done",
        args: [completed],
      })}\n\n`);
    }
    res.end();
  } catch (error) {
    if (exportTaskId) {
      u.exportTasks.updateExportTask(exportTaskId, {
        status: controller.signal.aborted ? "canceled" : "failed",
        error: controller.signal.aborted ? t`已取消导出` : error instanceof Error ? translateError(error) : String(error),
      });
    }
    if (!res.headersSent) throw error;
    // ACT: ffmpeg 已通过事件流转发过错误时不再补发，避免面板收到两条终止事件。
    if (!streamedError) send({ event: "error", args: [{
      name: error instanceof Error ? error.name : "Error",
      message: translateError(error),
      ...(error && typeof error === "object" && "code" in error ? { code: error.code } : {}),
    }] });
    res.end();
  } finally {
    await cleanupTimelineExport(prepared);
    releaseFileLock?.();
    if (requests.get(requestKey)?.controller === controller) requests.delete(requestKey);
    if (exportTaskId) u.exportTasks.releaseExportTask(exportTaskId);
    clearInterval(heartbeat);
    res.off("close", close);
    req.off("aborted", close);
    req.socket.off("close", close);
    finished.resolve();
  }
});
