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
import { registerAgentExporter, registerFrameRenderer } from "@/utils/media/exportService";
import {
  buildTimelineExportPlan,
  collectLutFiles,
  describeMissingClips,
  findMissingClipIds,
  TimelineExportMissingError,
  TimelineExportSourceUnreadableError,
  computeEffectiveExportInputs,
  targetAspectRatioMatches,
  rewriteTimelineExportPlanInputPaths,
  type EffectiveExportInputs,
  type MissingTimelineAsset,
  type TimelineAssetResolution,
  type TimelineExportPlan,
  type TimelineExportWarning,
} from "@/utils/media/timelineExport";
import { hasBlackFrame } from "@/utils/media/blackFrame";
import { applyEncodingToPlan, encodingContainer, encodingFormatSchema, encodingUnavailableError, ensureTonemapCapabilities, requiredEncoder, type EncodingFormat } from "@/utils/media/encodingPreset";
import { computeTimelineDuration, createMediaTime, scopeTimelineToRange, type Timeline } from "@easyvideogen/node-shared/timeline";
import { readTimelineSnapshot, TimelineSnapshotError } from "@/utils/media/timelineSnapshot";
import { flattenTimelineNestedFromWorkspace, scopeTimelineToCanvasForExport } from "@/utils/media/timelineNestedExport";
import { exportSourceSnapshotPath, freezeExportSourceSnapshot, freezeTimelineExportInputs, removeFrozenExportInputs, verifyFrozenExportInputs, verifyFrozenExportSourceSnapshot, writeFrozenExportSourceSnapshot, type ExportSourceSnapshot, type FreezeTimelineExportInputsResult } from "@/utils/media/exportSourceSnapshot";
import { writeTimelineReviewSheet } from "@/utils/media/reviewSheet";
import { fileContentHash } from "@/utils/media/contentHash";
import { verifyFullDecode, type DecodeVerification } from "@/utils/media/decodeVerify";
import { deliveryContractSchema, validateDeliveryPlan, validateMeasuredLoudness, type DeliveryContract, type DeliveryIssue, type DeliveryValidation } from "@/utils/media/deliveryCheck";
import { measureProgramLoudness } from "@/utils/media/loudness";
import { buildExportReceipt, exportReceiptPath, writeExportReceiptFile, type ExportReceipt } from "@/utils/media/exportReceipt";
import { compileExportCheck, type ExportCheckIssue } from "@/utils/media/exportCompileCheck";
import { bindQualityEvidence, type DeliveryMetrics } from "@/utils/media/qualityEvidence";
import { measureQualitySignals } from "@/utils/media/qualitySignals";
import { compareFramesAtTick, comparisonPlanView, frameComparisonTolerance, planHashOf, type FrameComparisonRecord } from "@/utils/media/frameComparison";
import { validateNumericDelivery, type DecodeEvidence, type NumericContract, type NumericDeliveryResult, type ProbeEvidence } from "@/utils/media/numericDelivery";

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
export const timelineExportSchema = z.object({
  timeline: z.json().optional(),
  assets: z.array(timelineAssetSchema).max(4096).optional(),
  missingClipIds: z.array(z.string().min(1).max(4096)).max(20000).optional(),
  allowMissing: z.boolean().optional(),
  /** 只有用户明确选择“移除无法渲染的文字并导出”时才为 true。 */
  allowTextUnavailable: z.boolean().optional(),
  /** 当前画布工作区相对路径；导出必须绑定画布，避免回退旧项目级快照。 */
  canvasPath: z.string().min(1).max(4096),
  /** ACT: 用户确认导出时的时间轴 revision；读取时不一致即拒绝，不能把另一版当成用户确认的版本导出。 */
  expectedTimelineRevision: z.string().min(1).max(4096).optional(),
  /** 入出点范围导出；两端必须同时提供。 */
  rangeStartTicks: z.number().int().nonnegative().optional(),
  rangeEndTicks: z.number().int().nonnegative().optional(),
  /** 第一个可导出视频片段的请求画幅（如 9:16）；未知时不传，不虚构成已确认。 */
  targetRatio: z.string().max(32).refine(value => numericTargetRatio(value) !== undefined, "targetRatio 必须是形如 16:9 且两边均为正整数的明确目标画幅").optional(),
  width: z.number().int().min(16).max(4096).optional(),
  height: z.number().int().min(16).max(4096).optional(),
  /** 交付编码预设；不传时保持现有 H.264 导出参数逐字节不变。 */
  format: encodingFormatSchema.optional(),
  /** 手动导出的可选交付合同；不传时保持旧行为（Agent 导出仍由 preflight 强制要求）。 */
  delivery: deliveryContractSchema.optional(),
}).strict();
const timelineInputSchema = inputSchema.extend({ exportTaskId: z.uuid().optional(), timelineExport: timelineExportSchema.optional() });
type TimelineExportInput = z.infer<typeof timelineExportSchema>;

// ACT: Bun 的静默 SSE 不保证触发断开事件；显式取消复用本接口和单进程会话状态。
const requests = new Map<string, { controller: AbortController; finished: Promise<void> }>();

// ACT: 预检阶段还没有任务记录，按 exportTaskId 暂存控制器，取消请求才能中止这一段；登记任务后改由任务表取消。
const pendingTimelinePreflights = new Map<string, AbortController>();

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
  /** 入出点范围（tick）；整轴导出时缺省。 */
  range?: { startTicks: number; endTicks: number };
  /** 本次导出中仍无法恢复来源节点身份的视觉片段。 */
  sourceIdentityMissing: TimelineSourceIdentityMissing[];
  warnings: TimelineExportWarning[];
  /** 审片对照页的生成素材：导出成功后才落盘，失败不产生残页。 */
  review: { timeline: Timeline; assets: readonly TimelineAssetResolution[] };
  /** 本次实际跳过的缺失片段（含资产路径），用于写入重试授权合同。 */
  missingAssets: MissingTimelineAsset[];
  /** ACT: 与导出计划共用同一份有效输入；导出前据它冻结源内容证据。 */
  effective: EffectiveExportInputs;
  /** 本次最终计划上的交付核验结果；手动导出没有交付合同时缺省。 */
  delivery?: { contract: DeliveryContract; validation: DeliveryValidation };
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

/**
 * 3D LUT 文件是效果参数里的工作区相对路径；导出前逐条核对，缺失时给出可行动的中文错误。
 * ACT: 参数归一已拒绝空值/越界路径，这里只核对真正进入成片的片段与主效果，缺失不静默跳过调色。
 */
async function assertLutFilesAvailable(cwd: string, timeline: Timeline, renderClipIds: readonly string[]): Promise<void> {
  for (const file of collectLutFiles(timeline, new Set(renderClipIds))) {
    const resolved = await resolveWorkspacePath(cwd, file, true).catch(() => undefined);
    if (!resolved || !(await fileExists(resolved.path))) {
      throw Object.assign(new Error(`LUT 文件「${file}」不在工作区或已被移除；请重新选择 .cube 文件后再导出`), {
        status: 422,
        code: "LUT_FILE_MISSING",
      });
    }
  }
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

/** 缺省 undefined 表示查询失败，按“有 drawtext / sidechaincompress / zscale / tonemap / loudnorm”继续，让真实 ffmpeg 报出可定位错误。 */
async function queryFilterCapabilities(): Promise<{ drawtext: boolean; subtitles: boolean; sidechainCompress: boolean; zscale: boolean; tonemap: boolean; colorspace: boolean; loudnorm: boolean; geq: boolean; format: boolean } | undefined> {
  const filters = await u.ffmpeg.getFilters();
  if (!filters) return undefined;
  return {
    drawtext: filters.has("drawtext"),
    subtitles: filters.has("subtitles"),
    sidechainCompress: filters.has("sidechaincompress"),
    zscale: filters.has("zscale"),
    tonemap: filters.has("tonemap"),
    colorspace: filters.has("colorspace"),
    loudnorm: filters.has("loudnorm"),
    // ACT: 万花筒由 geq + format 自写折叠，按实际构图滤镜探测；原生 kaleidoscope 不参与判断。
    geq: filters.has("geq"),
    format: filters.has("format"),
  };
}

/** 探测 tonemap 滤镜支持哪些算法；探测失败返回 undefined，不据此拦截，交给实际渲染报错。 */
async function queryTonemapAlgorithms(): Promise<string[] | undefined> {
  const status = await u.ffmpeg.getStatus();
  const ffmpeg = status.tools.ffmpeg.path;
  if (!ffmpeg || status.tools.ffmpeg.error) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = Bun.spawn([ffmpeg, "-hide_banner", "-h", "filter=tonemap"], { stdout: "pipe", stderr: "ignore" });
    timer = setTimeout(() => child.kill(), 5000);
    const output = await new Response(child.stdout).text();
    if (await child.exited !== 0) return undefined;
    const block = /tonemap AVOptions:[\s\S]*?^\s+tonemap\s+<int>[^\n]*\n((?:[ \t]+\w+[ \t]+\d+[ \t]+[^\n]*\n)+)/m.exec(output);
    if (!block) return undefined;
    const names = [...block[1]!.matchAll(/^\s+(\w+)\s+\d+\s/gm)].map(match => match[1]!);
    return names.length ? names : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 读取首段视觉输入的实际传递特性，供色调映射按 PQ/HLG 组装输入参数；读不到时按自动探测。 */
async function probeVisualInputTransfer(factory: FfmpegFactory, timeline: Timeline, assets: TimelineAssetResolution[]): Promise<"pq" | "hlg" | undefined> {
  const visual = timeline.tracks
    .filter(track => track.kind === "video" && !track.hidden)
    .flatMap(track => track.clips)
    .find(clip => clip.enabled !== false && (clip.assetRef.kind === "video" || clip.assetRef.kind === "image"));
  if (!visual) return undefined;
  const path = visual.assetRef.path ? normalizePath(visual.assetRef.path) : undefined;
  const asset = assets.find(item => (path && item.path ? normalizePath(item.path) === path : item.assetId === visual.assetRef.assetId));
  if (!asset?.absolutePath || !asset.exists) return undefined;
  const info = await probe(factory, asset.absolutePath);
  const transfer = info?.streams?.find(stream => stream.codec_type === "video")?.color_transfer;
  if (transfer === "smpte2084") return "pq";
  if (transfer === "arib-std-b67") return "hlg";
  return undefined;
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
async function uniqueOutputPath(cwd: string, outputName: string, extension: "mp4" | "mov") {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const name = attempt === 0 ? outputName : `${outputName}-${attempt + 1}`;
    const relative = `assets/timeline/${name}.${extension}`;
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
    const temporary = /^\.timeline-.*\.(mp4|mov|ass|txt|jpg)$/.test(name);
    const placeholder = /^timeline-.*\.(mp4|mov)$/.test(name) && name.replace(/\.(mp4|mov)$/, "") !== active;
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

/**
 * ACT: 只传一边尺寸时必须由明确目标画幅推出另一边，不能拿源媒体尺寸补齐导致拉伸；
 * 两边都传时按实际比例，与目标画幅明显冲突就拒绝，而不是静默拉伸。
 */
function resolveExportDimensions(width: number | undefined, height: number | undefined, targetRatio: string | undefined): { width?: number; height?: number } {
  if (width === undefined && height === undefined) return {};
  const match = numericTargetRatio(targetRatio)?.match(/^(\d+)\s*[:/]\s*(\d+)$/);
  const ratioWidth = match ? Number(match[1]) : 0;
  const ratioHeight = match ? Number(match[2]) : 0;
  const ratio = ratioWidth > 0 && ratioHeight > 0 ? `${ratioWidth}:${ratioHeight}` : undefined;
  const targetAspect = ratio ? ratioWidth / ratioHeight : undefined;
  if (width !== undefined && height !== undefined) {
    if (ratio && !targetAspectRatioMatches(width, height, ratio)) {
      throw Object.assign(new Error(`导出尺寸 ${width}×${height} 与目标画幅 ${ratio} 不一致；请只传宽或高，由目标画幅换算另一边，或修正尺寸后再导出`), { status: 400, code: "EXPORT_ASPECT_CONFLICT" });
    }
    return { width, height };
  }
  // ACT: 单边尺寸没有目标画幅就无法推出另一边，按源媒体补齐会得到任意画幅；宁可拒绝也不静默拉伸。
  if (!targetAspect) {
    throw Object.assign(new Error("只传一边尺寸时必须提供明确目标画幅（如 16:9）来推算另一边；请补 targetRatio 或同时给出宽高后再导出"), { status: 400, code: "EXPORT_DIMENSION_UNRESOLVED" });
  }
  const roundDimension = (value: number) => {
    const dimension = Math.round(value / 2) * 2;
    if (!Number.isFinite(dimension) || dimension < 16 || dimension > 4096) {
      throw Object.assign(new Error(`按目标画幅 ${ratio} 换算出的尺寸超出 16–4096 范围；请显式给出合法的宽高后再导出`), { status: 400, code: "EXPORT_DIMENSION_INVALID" });
    }
    return dimension;
  };
  return width !== undefined
    ? { width, height: roundDimension(width / targetAspect) }
    : { width: roundDimension(height! * targetAspect), height };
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

async function prepareExportSource(cwd: string, canvasPath: string, expectedRevision?: string): Promise<{ timeline: Timeline; skippedClipIds: string[]; revision: string }> {
  const snapshot = await readTimelineSnapshot(cwd, canvasPath);
  // ACT: 只导出用户确认过的版本：快照已消失或 revision 不同都按导出取消处理，不能“读一次最新版就导出”。
  if (expectedRevision && (snapshot.status === "missing" || snapshot.revision !== expectedRevision)) {
    throw Object.assign(new Error("时间轴在确认导出后已变化，本次没有导出；请重新确认时间轴版本后再导出"), {
      status: 409,
      code: "EXPORT_TIMELINE_CHANGED",
      data: { code: "EXPORT_TIMELINE_CHANGED", expectedRevision, currentRevision: snapshot.revision },
    });
  }
  if (snapshot.status === "readOnly") {
    throw new TimelineSnapshotError("TIMELINE_EXPORT_READ_ONLY", "时间轴以只读方式打开，请先另存副本");
  }
  if (snapshot.status === "missing") {
    throw new TimelineSnapshotError("TIMELINE_SNAPSHOT_INVALID", "当前画布还没有时间轴快照");
  }
  // ACT: 这里只读快照并限定画布范围；交付核验统一放到最终导出计划生成之后。
  // 同时带回这次读取的源 revision，后续证据只能绑定它，不能在导出结束后重新读时间轴补证。
  // ACT: 嵌套片段的 canvasPath 指向被嵌套画布，范围过滤必须按当前画布放行，否则展开前就被当其他画布片段跳过。
  return { ...scopeTimelineToCanvasForExport(snapshot.timeline, canvasPath), revision: snapshot.revision };
}

async function prepareTimelineExport(
  cwd: string,
  timeline: Timeline,
  request: Pick<TimelineExportInput, "allowMissing" | "allowTextUnavailable" | "width" | "height" | "targetRatio" | "canvasPath" | "format"> & { skippedClipIds?: readonly string[]; timelineRevision: string; approvedMissingAssets?: readonly MissingTimelineAsset[]; delivery?: DeliveryContract; sourceReasons?: ReadonlyMap<string, string>; range?: { startTicks: number; endTicks: number } },
  factory: FfmpegFactory,
  requestId: string,
  outputName: string,
  signal: AbortSignal,
): Promise<PreparedTimelineExport> {
  if (request.skippedClipIds?.length && !timeline.tracks.some(track => track.clips.length)) {
    throw Object.assign(new Error(t`当前画布没有可导出的片段；其他画布片段已跳过，请先显式导入或复制到当前画布`), { status: 400 });
  }
  // ACT: 调用方必须在进入本函数前展开嵌套序列（导出前置与抽帧各自展开一次），这里不再重复展开。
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

  const container = encodingContainer(request.format);
  const output = await uniqueOutputPath(cwd, outputName, container);
  let plannedTempPaths: string[] = [];
  try {
    const tempRelative = `assets/timeline/.${output.name}-${requestId}.${container}`;
    const tempAbsolute = (await resolveWorkspacePath(cwd, tempRelative, true)).path;
    const subtitleAbsolute = (await resolveWorkspacePath(cwd, `assets/timeline/.${output.name}-${requestId}.ass`, true)).path;
    const textFileBase = (await resolveWorkspacePath(cwd, `assets/timeline/.${output.name}-${requestId}`, true)).path;
    const capabilities = await queryFilterCapabilities();
    signal.throwIfAborted();
    // ACT: 编码器缺失时在占位成片与登记任务之前给出结论；探测失败按可用处理，让 ffmpeg 自己报可定位错误。
    if (request.format) {
      const encoders = await u.ffmpeg.getEncoders();
      signal.throwIfAborted();
      if (encoders && !encoders.has(requiredEncoder(request.format))) throw encodingUnavailableError(request.format);
    }
    // ACT: 色调映射按实际滤镜组合与所选算法判定，并读取实际输入传递特性（PQ/HLG）组装；明确缺失时在登记任务前返回 424。
    const encodingCapabilities = capabilities
      ? {
        ...capabilities,
        ...(request.format?.hdrMode === "tonemap" ? { tonemapAlgorithms: await queryTonemapAlgorithms() } : {}),
        ...(request.format?.hdrMode === "tonemap" ? { inputTransfer: await probeVisualInputTransfer(factory, timeline, assets) } : {}),
      }
      : undefined;
    ensureTonemapCapabilities(request.format, encodingCapabilities);

    // ACT: 有效输入只在这里算一次，导出计划与源证据快照共用；禁止快照另写筛选规则。
    const effective = computeEffectiveExportInputs({
      timeline,
      assets,
      missingClipIds: missing,
      preSkippedClipIds: request.skippedClipIds,
      soundMode: request.delivery?.sound.mode,
    });
    await assertLutFilesAvailable(cwd, timeline, effective.visualInputs.map(item => item.clip.id));
    signal.throwIfAborted();
    // ACT: 编码预设只改输出编码参数与末级像素格式；不传 format 时计划逐字节不变。
    const plan = applyEncodingToPlan(buildTimelineExportPlan({
      timeline,
      assets,
      missingClipIds: missing,
      allowMissing: !!request.allowMissing,
      allowTextUnavailable: !!request.allowTextUnavailable,
      preSkippedClipIds: request.skippedClipIds,
      targetRatio: request.targetRatio,
      soundMode: request.delivery?.sound.mode,
      effectiveInputs: effective,
      outputAbsolutePath: tempAbsolute,
      outputRelativePath: output.relative,
      workspaceRoot: cwd,
      width: request.width,
      height: request.height,
      capabilities,
      subtitleAbsolutePath: subtitleAbsolute,
      textFileBaseAbsolute: textFileBase,
    }), request.format, encodingCapabilities);
    // ACT: prepared 尚未构造，cleanupTimelineExport 覆盖不到这里；先记下本次计划要写的临时文件，写入失败时局部回收。
    plannedTempPaths = [
      ...(plan.subtitleFile ? [plan.subtitleFile.path] : []),
      ...(plan.textFiles?.map(file => file.path) ?? []),
    ];
    // ACT: 滤镜探测失败时不能声称 HDR 转 SDR 一定可用，降级为可行动告警，由实际渲染结果兜底。
    if (request.format?.hdrMode === "tonemap" && !capabilities) {
      plan.warnings.push({
        code: "hdr-tonemap-capability-unknown",
        message: t`无法确认当前 FFmpeg 是否支持 HDR 转 SDR 所需的滤镜，已按支持处理；若导出失败，请改用普通 SDR 导出或安装完整版 FFmpeg 后重试。`,
      });
    }
    // ACT: 交付核验只在这里执行一次，读取的是最终导出计划里真正参与成片的输入。
    const deliveryValidation = request.delivery ? validateDeliveryPlan(plan, request.delivery) : undefined;
    if (deliveryValidation && !deliveryValidation.ok) {
      const errors = deliveryValidation.issues.filter(issue => issue.severity === "error");
      throw Object.assign(new Error(`交付合同未通过核验：${errors.map(issue => issue.message).join("；")}`), {
        status: 409,
        code: "DELIVERY_VALIDATION_FAILED",
        data: { code: "DELIVERY_VALIDATION_FAILED", issues: deliveryValidation.issues },
      });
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
      assetRelative: `timeline/${output.name}.${container}`,
      ...(request.canvasPath ? { canvasPath: request.canvasPath } : {}),
      timelineRevision: request.timelineRevision,
      ...(request.range ? { range: request.range } : {}),
      sourceIdentityMissing,
      warnings: [...plan.warnings],
      review: { timeline, assets },
      missingAssets: describeMissingClips(timeline, assets, missing),
      effective,
      ...(deliveryValidation && request.delivery ? { delivery: { contract: request.delivery, validation: deliveryValidation } } : {}),
      committed: false,
    };
  } catch (error) {
    // ACT: 本次 requestId 的字幕/文字临时路径在 prepared 构造前失败时没有后续 cleanup，必须在这里删净再抛原错误。
    for (const path of plannedTempPaths) await rm(path, { force: true }).catch(() => {});
    await rm(output.absolute, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 交付定向复检：只读画布快照构建最终导出计划并做一次交付核验，不渲染、不写盘、不探测媒体流。
 * ACT: 复检复用与正式导出相同的画布范围、资产解析、缺失判定和计划构建，避免两套口径；
 * 媒体流级事实（是否真有音轨、实测响度）只能由正式导出/验收给出，这里不冒充已知。
 */
export async function inspectTimelineDelivery(
  cwd: string,
  options: { canvasPath: string; expectedTimelineRevision?: string; delivery?: DeliveryContract },
): Promise<{ timelineRevision: string; validation?: DeliveryValidation }> {
  const source = await prepareExportSource(cwd, options.canvasPath, options.expectedTimelineRevision);
  if (!options.delivery) return { timelineRevision: source.revision };
  // ACT: 交付复检必须与实际导出看到同一份内容，嵌套序列先展开再核验。
  const nested = await flattenTimelineNestedFromWorkspace(cwd, source.timeline);
  const assets = await resolveAssets(cwd, nested.timeline);
  const missing = findMissingClipIds({ timeline: nested.timeline, assets });
  const plan = buildTimelineExportPlan({
    timeline: nested.timeline,
    assets,
    missingClipIds: missing,
    allowMissing: true,
    preSkippedClipIds: source.skippedClipIds,
    soundMode: options.delivery.sound.mode,
    outputAbsolutePath: "",
    outputRelativePath: "assets/timeline/.deliveryFindings.mp4",
    workspaceRoot: cwd,
    // ACT: 文字临时文件路径只为让计划按 drawtext 分支产出 renderedTexts；本函数不写盘，路径不会被创建。
    textFileBaseAbsolute: "assets/timeline/.deliveryFindings",
    capabilities: { drawtext: true, subtitles: false },
  });
  return { timelineRevision: source.revision, validation: validateDeliveryPlan(plan, options.delivery) };
}

/** 从 ffprobe 流信息解析实测帧率（优先平均帧率，退回标称帧率）。 */
function parseFrameRate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const [numerator, denominator = "1"] = value.split("/");
  const n = Number(numerator);
  const d = Number(denominator);
  return Number.isFinite(n) && Number.isFinite(d) && d > 0 ? n / d : undefined;
}

/** 成片探测值投影成数值交付合同的 probe 证据。 */
function numericProbeEvidence(info: FfprobeData | null, durationSeconds?: number): ProbeEvidence {
  const video = info?.streams?.find(stream => stream.codec_type === "video");
  const hasAudio = info?.streams?.some(stream => stream.codec_type === "audio") ?? false;
  return {
    ...(video?.width !== undefined ? { width: video.width } : {}),
    ...(video?.height !== undefined ? { height: video.height } : {}),
    fps: parseFrameRate(video?.avg_frame_rate ?? video?.r_frame_rate),
    durationSeconds: durationSeconds ?? (typeof info?.format?.duration === "number" ? info.format.duration : undefined),
    hasAudio,
  };
}

/** 当前导出的数值交付合同：目标帧率取最终计划，是否必须有音轨取交付合同/计划声音声明。 */
function numericContractForExport(plan: TimelineExportPlan): NumericContract {
  const requireAudio = plan.soundMode === "none" ? false : plan.soundMode === "native" || plan.soundMode === "post" ? true : plan.hasAudio;
  return { fps: plan.fpsNumber, requireAudio };
}

/**
 * 成片探测后按数值交付合同核对：传入当前合同与完整解码证据，逐字段返回不符项。
 * ACT: 合同要求 30fps 且带音频时，25fps 静音无音轨成片会同时回传 fps 与 hasAudio 两项错误；文件本身不由本函数删除或改写。
 */
export async function validateExportDeliveryArtifact(input: {
  cwd: string;
  outputPath: string;
  contract: NumericContract;
  decode: DecodeEvidence;
  /** 调用方已完成探测时可直接复用，避免重复起 ffprobe。 */
  probe?: ProbeEvidence;
}): Promise<{ validation: NumericDeliveryResult; probe: ProbeEvidence }> {
  let probeEvidence = input.probe;
  if (!probeEvidence) {
    const factory = await u.ffmpeg.createWorkspaceFfmpeg(input.cwd);
    const absolute = input.outputPath.startsWith("/") ? input.outputPath : (await resolveWorkspacePath(input.cwd, input.outputPath)).path;
    probeEvidence = numericProbeEvidence(await probe(factory, absolute));
  }
  return { validation: validateNumericDelivery({ contract: input.contract, probe: probeEvidence, decode: input.decode }), probe: probeEvidence };
}

/** 抽第一帧为 RGB24；文件缺帧、尺寸不符或解码失败返回 undefined（由调用方记未核验）。 */
async function decodeFirstFrameRgb(ffmpegPath: string, file: string, width: number, height: number): Promise<Uint8Array | undefined> {
  try {
    const child = Bun.spawn([ffmpegPath, "-v", "error", "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const [buffer, exitCode] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
    if (exitCode !== 0) return undefined;
    const bytes = new Uint8Array(buffer);
    return bytes.length === width * height * 3 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 同一计划同一 tick（首帧）的预览与成片对比：用同一份导出计划只渲染一帧作为预览，再解码成片首帧比较。
 * ACT: 任一侧缺帧只记未核验，不冒充通过；渲染/解码失败只告警，不影响已提交的成片。
 */
async function compareExportPreviewFrame(cwd: string, prepared: PreparedTimelineExport, ffmpegPath: string, signal: AbortSignal): Promise<FrameComparisonRecord> {
  const tick = 0;
  const atSeconds = 0;
  const planView = comparisonPlanView(prepared.plan);
  const expectedPlanHash = planHashOf(planView);
  const { width, height } = prepared.plan;
  let previewRgb: Uint8Array | undefined;
  const previewRelative = `assets/timeline/.frame-compare-${crypto.randomUUID()}.mp4`;
  try {
    const previewAbsolute = (await resolveWorkspacePath(cwd, previewRelative, true)).path;
    try {
      const calls = prepared.plan.calls.map(call => {
        if (call.method === "output") return { ...call, args: [previewAbsolute] };
        if (call.method === "outputOptions") {
          const options = Array.isArray(call.args[0]) ? call.args[0] as string[] : [];
          return { ...call, args: [[...options, "-frames:v", "1"]] };
        }
        return call;
      });
      await u.ffmpeg.executeWorkspaceFfmpeg(cwd, { directory: cwd, requestId: crypto.randomUUID(), options: {}, calls, operation: prepared.plan.operation }, () => {}, signal);
      previewRgb = await decodeFirstFrameRgb(ffmpegPath, previewAbsolute, width, height);
    } finally {
      await rm(previewAbsolute, { force: true }).catch(() => {});
    }
  } catch (error) {
    if (!signal.aborted) console.warn("[时间轴导出] 预览帧对比渲染失败，本次帧对比记为未核验：", error instanceof Error ? error.message : String(error));
  }
  const encodedRgb = await decodeFirstFrameRgb(ffmpegPath, prepared.finalAbsolute, width, height);
  return compareFramesAtTick({
    tick,
    atSeconds,
    preview: previewRgb ? { width, height, rgb: previewRgb, plan: planView } : null,
    encoded: encodedRgb ? { width, height, rgb: encodedRgb, plan: planView } : null,
    expectedPlanHash,
    tolerance: frameComparisonTolerance,
  });
}

async function finalizeTimelineExport(cwd: string, prepared: PreparedTimelineExport, signal: AbortSignal, decode: DecodeVerification) {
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
  // ACT: 数值交付合同在成片探测后、声音模式判定前核对；不符时保留成片（先提交文件）但拒绝交付，并一次回传全部不符字段。
  const { validation: numericDelivery } = await validateExportDeliveryArtifact({
    cwd,
    outputPath: prepared.tempAbsolute,
    contract: numericContractForExport(prepared.plan),
    decode: { ok: decode.ok, ...(decode.ok ? {} : { detail: decode.message }) },
    probe: numericProbeEvidence(info, duration),
  });
  if (!numericDelivery.ok) {
    await rename(prepared.tempAbsolute, prepared.finalAbsolute);
    prepared.committed = true;
    const failedFields = numericDelivery.fields.filter(field => !field.ok).map(field => field.field);
    throw Object.assign(new Error(`成片数值交付核验未通过（${failedFields.join("、")}），已保留成片但拒绝交付；请按交付合同重新导出`), {
      status: 422,
      code: "NUMERIC_DELIVERY_REJECTED",
      data: { code: "NUMERIC_DELIVERY_REJECTED", fields: numericDelivery.fields, failedFields, outputPath: prepared.finalRelative },
    });
  }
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
  return { durationSeconds: duration, hasAudio, numericDelivery };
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
  /** 本次实际导出的时间轴快照 revision；前端据此确认导出绑定的是哪一个确认版本。 */
  timelineRevision: string;
  /** 本次入出点范围（tick）；整轴导出时缺省。 */
  rangeStartTicks?: number;
  rangeEndTicks?: number;
}

/** 成片视觉片段的真实来源序列；同一节点被多个片段复用时逐片保留。 */
export interface TimelineExportComposition {
  operation: "concat";
  sequence: { nodeId: string }[];
}

/** 导出交付回执：合同核验原样透传；响度只在合同声明规格时按成片实测采集。 */
interface TimelineExportDelivery {
  ok: boolean;
  issues: DeliveryIssue[];
  loudness?: { integratedLufs?: number; truePeakDbfs?: number; lra?: number };
}

interface TimelineExportCompleted {
  outputPath: string;
  assetPath: string | null;
  durationSeconds: number;
  hasAudio: boolean;
  /** 成片已通过一次全解码技术核验（渲染成功不等于文件可完整解码）。 */
  decodeVerified: boolean;
  /** 入出点范围（tick）；整轴导出时缺省。 */
  rangeStartTicks?: number;
  rangeEndTicks?: number;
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
  /** ACT: 导出源证据冻结/复核结果；缺失/复核失败时制作记录按 gap/stale 处理，不能 passed。 */
  sourceEvidence?: { path?: string; entryHash?: string; verified: boolean; reasons: string[] };
  /** 本次导出交付合同核验回执；没有交付合同时缺省。 */
  delivery?: TimelineExportDelivery;
  /** 本次导出实际读取的冻结输入散列；用于回执输入散列。 */
  inputHashes?: string[];
  /** 本次导出的去敏参数快照；与回执 parameters 同源。 */
  parameters?: Record<string, unknown>;
  /** 实际参与编码的 FFmpeg 版本。 */
  toolVersion?: string;
  /** 绑定成片实际输出散列的离线质量证据。 */
  quality?: DeliveryMetrics;
  /** 同计划同 tick 的预览与成片解码对比结果；缺帧标未核验。 */
  frameComparison?: FrameComparisonRecord;
  /** 成片探测与完整解码证据上的数值交付合同结果。 */
  numericDelivery?: NumericDeliveryResult;
  /** 成品交付回执写入结果（含待恢复标记）。 */
  receipt?: ExportReceiptRecord;
}

/** 成片回执的写入结论：重复回调复用旧回执；写失败/参数冲突保留成片并标回执待恢复。 */
export type ExportReceiptRecord = {
  path: string;
  written: boolean;
  pendingRecovery: boolean;
  reason?: "duplicate" | "parameterChanged" | "writeFailed";
  error?: string;
};

function timelineExportStart(prepared: PreparedTimelineExport): TimelineExportStart {
  return {
    outputPath: prepared.plan.outputPath,
    assetPath: "",
    durationSeconds: prepared.plan.durationSeconds,
    width: prepared.plan.width,
    height: prepared.plan.height,
    warnings: prepared.plan.warnings,
    missingClipIds: prepared.plan.missingClipIds,
    skippedClipIds: prepared.plan.skippedClipIds,
    ...(prepared.canvasPath ? { canvasPath: prepared.canvasPath } : {}),
    timelineRevision: prepared.timelineRevision,
    ...(prepared.range ? { rangeStartTicks: prepared.range.startTicks, rangeEndTicks: prepared.range.endTicks } : {}),
  };
}

function timelineExportComposition(plan: TimelineExportPlan): TimelineExportComposition | undefined {
  const sequence = plan.visualSources.flatMap(source => source.nodeId ? [{ nodeId: source.nodeId }] : []);
  return sequence.length ? { operation: "concat", sequence } : undefined;
}

export interface TimelineFrameRenderResult {
  /** 抽帧图片的工作区相对路径。 */
  framePath: string;
  /** 本次抽帧所用导出计划的散列；与正式导出对比时用它确认是同一次合成。 */
  planHash?: string;
  atSeconds: number;
  width: number;
  height: number;
  sha256: string;
  timelineRevision: string;
}

/**
 * 从固定时间轴快照渲染单帧给 Agent 看：复用正式导出的同一份计划/文字/ASS，只把输出改成一张 PNG。
 * 只读源快照，不登记素材、不写制作记录；临时成片用完即删。
 */
export async function renderTimelineFrame(
  cwd: string,
  timeline: Timeline,
  atTicks: number,
  options: { timelineRevision: string; canvasPath: string; targetRatio?: string; width?: number; height?: number; signal: AbortSignal },
): Promise<TimelineFrameRenderResult> {
  const { signal } = options;
  signal.throwIfAborted();
  if (!Number.isSafeInteger(atTicks) || atTicks < 0) throw Object.assign(new Error("抽帧时间点必须是非负整数 tick"), { status: 400, code: "TIMELINE_FRAME_INVALID" });
  // ACT: 单帧与正式导出共用画布过滤、来源恢复、目标画幅推断与单边尺寸换算，抽帧看到的才是成片会用的那份内容。
  const scoped = scopeTimelineToCanvasForExport(timeline, options.canvasPath);
  const identity = await restoreTimelineSourceIdentity(cwd, scoped.timeline, options.canvasPath);
  // ACT: 抽帧与正式导出同一口径：嵌套序列先展开成内部片段，抽到的是成片会用的真实内容。
  const nested = await flattenTimelineNestedFromWorkspace(cwd, identity.timeline);
  const targetRatio = await resolveTimelineTargetRatio(cwd, nested.timeline, options.targetRatio);
  const dimensions = resolveExportDimensions(options.width, options.height, targetRatio);
  const factory = await u.ffmpeg.createWorkspaceFfmpeg(cwd, signal);
  const prepared = await prepareTimelineExport(cwd, nested.timeline, {
    allowMissing: false,
    allowTextUnavailable: false,
    timelineRevision: options.timelineRevision,
    canvasPath: options.canvasPath,
    ...(targetRatio ? { targetRatio } : {}),
    ...(dimensions.width !== undefined ? { width: dimensions.width } : {}),
    ...(dimensions.height !== undefined ? { height: dimensions.height } : {}),
    skippedClipIds: scoped.skippedClipIds,
    sourceReasons: identity.reasons,
  }, factory, crypto.randomUUID(), "frame", signal);
  const tempRelative = `assets/timeline/.frame-${crypto.randomUUID()}.mp4`;
  const tempAbsolute = (await resolveWorkspacePath(cwd, tempRelative, true)).path;
  const frameRelative = `assets/timeline/frames/frame-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.png`;
  const frameAbsolute = (await resolveWorkspacePath(cwd, frameRelative, true)).path;
  const atSeconds = Math.max(0, Math.min(atTicks / timeline.timebase, Math.max(0, prepared.plan.durationSeconds - 0.001)));
  const outputCall = prepared.plan.calls.find(call => call.method === "output");
  const optionsCall = prepared.plan.calls.find(call => call.method === "outputOptions");
  if (!outputCall || !optionsCall) throw Object.assign(new Error("导出计划缺少输出节点，无法抽帧"), { status: 500, code: "TIMELINE_FRAME_PLAN_INVALID" });
  const originalOutput = outputCall.args[0];
  const originalOptions = optionsCall.args[0];
  // ACT: 预览与正式导出写不同目标文件；回执计划散列按比较视图（输出目标归一）计算，才可与成片计划对照。
  const planHash = planHashOf(comparisonPlanView(prepared.plan));
  try {
    await mkdir(dirname(frameAbsolute), { recursive: true });
    // 先渲染一帧短视频（保持原计划的时间轴合成），再从该文件抽 PNG；-an 避免为一张图编码音轨。
    outputCall.args[0] = tempAbsolute;
    optionsCall.args[0] = [...(Array.isArray(originalOptions) ? originalOptions : []), "-ss", atSeconds.toFixed(6), "-frames:v", "1", "-an"];
    await u.ffmpeg.executeWorkspaceFfmpeg(cwd, {
      directory: cwd,
      requestId: crypto.randomUUID(),
      options: {},
      calls: prepared.plan.calls,
      operation: prepared.plan.operation,
    }, () => {}, signal);
    await u.ffmpeg.executeWorkspaceFfmpeg(cwd, {
      directory: cwd,
      requestId: crypto.randomUUID(),
      options: {},
      calls: [
        { method: "input", args: [tempAbsolute] },
        { method: "outputOptions", args: [["-frames:v", "1", "-c:v", "png", "-update", "1"]] },
        { method: "output", args: [frameAbsolute] },
      ],
      operation: { method: "run", args: [] },
    }, () => {}, signal);
    signal.throwIfAborted();
    return {
      framePath: frameRelative,
      // ACT: 抽帧与正式导出共用同一份计划构建；回执带计划散列才能证明两入口一致。
      planHash,
      atSeconds,
      width: prepared.plan.width,
      height: prepared.plan.height,
      sha256: await fileContentHash(frameAbsolute),
      timelineRevision: options.timelineRevision,
    };
  } finally {
    outputCall.args[0] = originalOutput;
    optionsCall.args[0] = originalOptions;
    await rm(tempAbsolute, { force: true }).catch(() => {});
    await cleanupTimelineExport(prepared);
  }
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
  /** 导出任务 id：导出成功时把本次源时间轴冻结成入片清单证据。 */
  exportTaskId?: string;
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
  // ACT: request.calls 与 prepared.plan.calls 是同一数组引用；冻结输入后在下方原地重写 input 参数，
  // ffmpeg 实际执行的就是冻结副本路径（而不是原始源文件）。
  // ACT: 真正执行 ffmpeg 之前，把所有被使用的本地源文件冻结成一次副本，并把计划里的 input
  // 改指向副本；这样源文件在导出期间被替换/改写不会影响本次导出，证据 hash 也来自副本字节（实际被读取的字节）。
  let frozenInputs: FreezeTimelineExportInputsResult | undefined;
  let frozenInputFailure = "";
  if (options.exportTaskId) {
    try {
      frozenInputs = await freezeTimelineExportInputs(cwd, options.exportTaskId, prepared.effective);
      const rewritten = rewriteTimelineExportPlanInputPaths(prepared.plan, frozenInputs.replacements);
      if (rewritten) console.info(`[时间轴导出] 已将 ${rewritten} 个 ffmpeg input 指向冻结副本`);
    } catch (error) {
      frozenInputFailure = error instanceof Error ? error.message : String(error);
      console.warn("[时间轴导出] 冻结导出源输入失败，本次导出证据不可证明：", frozenInputFailure);
    }
  }
  try {
  // ACT: 真正读源/执行 ffmpeg 之前固定源内容证据；这里失败不阻断导出，
  // 但登记侧读不到快照会记 sourceEvidenceMissing gap，本次导出不能 passed（可交付但带 gap）。
  let frozenSourceEvidence: ExportSourceSnapshot | undefined;
  let freezeFailure = "";
  if (options.exportTaskId) {
    try {
      frozenSourceEvidence = await freezeExportSourceSnapshot(cwd, {
        exportTaskId: options.exportTaskId,
        timelineRevision: prepared.timelineRevision,
        ...(prepared.canvasPath ? { canvasPath: prepared.canvasPath } : {}),
        ...(prepared.range ? { range: prepared.range } : {}),
        effective: prepared.effective,
        // ACT: 源证据里的文字只认最终真正烧录的文本（含副行等实际内容），与成片逐字一致；未渲染的文字不进证据。
        renderedTexts: new Map(prepared.plan.renderedTexts.map(item => [item.clipId, item.text])),
        // ACT: contentHash 用冻结副本字节的 hash，而不是导出前后对原始文件各取一次 hash。
        frozenSourceHashes: frozenInputs?.hashes,
        frozenFailures: frozenInputs?.failures.length
          ? frozenInputs.failures
          : frozenInputFailure ? [{ path: "*", reason: frozenInputFailure }] : undefined,
      });
    } catch (error) {
      freezeFailure = error instanceof Error ? error.message : String(error);
      console.warn("[时间轴导出] 冻结导出源证据失败，本次导出将不能声明 passed：", freezeFailure);
    }
  }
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
  // ACT: 全解码是每次正式导出的技术门禁：渲染进程成功但文件有坏帧/截断时阻断交付。
  const decode = await verifyFullDecode(paths.ffmpeg, prepared.tempAbsolute, controller.signal);
  if (!decode.ok) {
    // ACT: 用户侧只看到可行动结论；FFmpeg 原始输出放技术详情，避免面板直接暴露底层 stderr。
    console.warn("[时间轴导出] 全解码技术核验失败：", decode.message);
    throw Object.assign(new Error("成片技术核验未通过（全解码失败），本次没有交付；请重试导出或检查源素材"), {
      status: 500,
      code: "TIMELINE_EXPORT_DECODE_FAILED",
      data: { code: "TIMELINE_EXPORT_DECODE_FAILED", technicalDetail: decode.message.slice(0, 500), exitCode: decode.exitCode },
    });
  }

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
  const { durationSeconds, hasAudio, numericDelivery } = await finalizeTimelineExport(cwd, prepared, controller.signal, decode);
  // ACT: 同一计划同一 tick 的预览与成片解码对比；缺帧只记未核验，不影响已提交的成片。
  const frameComparison = prepared.canvasPath
    ? await compareExportPreviewFrame(cwd, prepared, paths.ffmpeg, controller.signal)
    : compareFramesAtTick({ tick: 0, atSeconds: 0, preview: null, encoded: null });
  // ACT: 交付回执里的 ok/issues 直接透传计划阶段已做的核验，不在这里重新判定；
  // 响度只在合同显式声明规格时按成片实测采集，测不到就不写数值并给出警告（不能当作符合规格）。
  let deliveryReceipt: TimelineExportDelivery | undefined = prepared.delivery
    ? { ok: prepared.delivery.validation.ok, issues: prepared.delivery.validation.issues }
    : undefined;
  if (deliveryReceipt && prepared.delivery?.contract.sound.loudness) {
    const spec = prepared.delivery.contract.sound.loudness;
    const measurement = await measureProgramLoudness({
      cwd,
      outputPath: prepared.finalRelative,
      durationSeconds,
      signal: controller.signal,
    }).catch(() => undefined);
    const measured = measurement?.status === "ok" && measurement.loudness ? measurement.loudness : undefined;
    // ACT: 规格一旦声明就必须有实测结论：测不到或超差都并入同一份 issues，不能显示「交付核验通过」。
    const loudnessIssues = validateMeasuredLoudness(spec, measured);
    const mergedIssues = [...deliveryReceipt.issues, ...loudnessIssues];
    deliveryReceipt = {
      ...deliveryReceipt,
      ok: !mergedIssues.some(issue => issue.severity === "error"),
      issues: mergedIssues,
      ...(measured ? { loudness: { ...measured } } : {}),
    };
    if (!measured && !controller.signal.aborted) {
      prepared.warnings.push({
        code: "delivery-loudness-unmeasured",
        message: t`交付合同声明了响度规格，但成片响度未能实测${measurement?.detail ? `（${measurement.detail}）` : ""}；不能据此判定响度合格，请人工复核。`,
      });
    }
  }
  // ACT: 成片提交后重新计算源内容 hash 与时间轴 revision，与导出前冻结的证据比对；
  // 写入的仍是导出前固定的那份条目/内容 hash，导出后读取只用于复核，不能替换证据。
  let sourceEvidence: TimelineExportCompleted["sourceEvidence"];
  if (options.exportTaskId) {
    if (frozenSourceEvidence) {
      // ACT: 冻结副本不完整/无法冻结时，无法证明 ffmpeg 实际读取的字节。
      // 仍写快照（带 frozenFailures），但不写 verification → 登记侧按 sourceEvidenceUnverified gap 处理，不得 passed。
      const freezeFailedReasons = [
        ...(frozenInputs?.failures.map(item => `sourceFrozenFailed：${item.path}（${item.reason}）`) ?? []),
        ...(frozenInputFailure ? [`sourceFrozenFailed：${frozenInputFailure}`] : []),
        ...(!frozenInputs && !frozenInputFailure ? ["sourceFrozenFailed：本次导出没有生成冻结输入副本"] : []),
      ];
      let reasons: string[] = [...freezeFailedReasons];
      let verified = false;
      if (!freezeFailedReasons.length && frozenInputs) {
        // 导出结束复核：重新读冻结副本字节，证明副本在导出期间未被改写；同时复核时间轴 revision。
        const frozenCheck = await verifyFrozenExportInputs(frozenInputs.inputs);
        const currentTimelineRevision = prepared.canvasPath
          ? await readTimelineSnapshot(cwd, prepared.canvasPath).then(snapshot => snapshot.revision).catch(() => undefined)
          : undefined;
        const verification = await verifyFrozenExportSourceSnapshot(frozenSourceEvidence, {
          contentFailures: frozenCheck.reasons,
          ...(currentTimelineRevision !== undefined ? { currentTimelineRevision } : {}),
        });
        frozenSourceEvidence.verification = { verifiedAt: new Date().toISOString(), ...verification };
        reasons = verification.reasons;
        verified = verification.ok;
      }
      sourceEvidence = {
        path: exportSourceSnapshotPath(options.exportTaskId),
        entryHash: frozenSourceEvidence.entryHash,
        verified,
        reasons,
      };
      try {
        await writeFrozenExportSourceSnapshot(cwd, frozenSourceEvidence);
        if (freezeFailedReasons.length) {
          sourceEvidence = {
            entryHash: frozenSourceEvidence.entryHash,
            verified: false,
            reasons: [...reasons, "sourceEvidenceUnverified：冻结输入副本不完整，不能证明 ffmpeg 实际读取了哪份字节，不能 passed"],
          };
        }
      } catch (error) {
        // ACT: 写失败不能让导出“看起来有证据”；登记侧读不到快照会记 gap 并阻止 passed。
        const reason = error instanceof Error ? error.message : String(error);
        console.warn("[时间轴导出] 写入导出源证据失败，本次导出不能声明 passed：", reason);
        sourceEvidence = { entryHash: frozenSourceEvidence.entryHash, verified: false, reasons: [...reasons, `sourceSnapshotWriteFailed：${reason}`] };
      }
    } else {
      sourceEvidence = { verified: false, reasons: [`sourceEvidenceMissing：${freezeFailure || "无法冻结导出源证据"}`] };
    }
  }
  // ACT: 审片对照页是导出后的增强产物；生成失败只记日志，不回滚已成功登记的成片。
  let reviewPath: string | undefined;
  try {
    reviewPath = await writeTimelineReviewSheet({
      cwd,
      timeline: prepared.review.timeline,
      assets: prepared.review.assets,
      factory: prepared.factory,
      outputName: prepared.finalRelative.replace(/^.*\//, "").replace(/\.(mp4|mov)$/, ""),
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
  // ACT: 交付证据统一绑定成片实际输出散列；质量信号缺失只能是 unknown，不能当成合格。
  const outputHash = await fileContentHash(prepared.finalAbsolute, { fresh: true });
  const qualitySignals = await measureQualitySignals(cwd, prepared.finalRelative, controller.signal).catch(() => undefined);
  const measuredLoudness = deliveryReceipt?.loudness;
  const quality: DeliveryMetrics = bindQualityEvidence({
    outputHash,
    durationSeconds,
    duplicateFrames: qualitySignals
      ? {
        status: qualitySignals.duplicateFrames.status,
        duplicateSamples: qualitySignals.duplicateFrames.duplicateSamples,
        ratio: qualitySignals.duplicateFrames.ratio,
        longestRun: qualitySignals.duplicateFrames.longestRun,
        ...(qualitySignals.duplicateFrames.detail ? { detail: qualitySignals.duplicateFrames.detail } : {}),
      }
      : { status: "unknown", duplicateSamples: 0, ratio: 0, longestRun: 0, detail: "重复帧信号未采集" },
    silence: qualitySignals?.silence
      ? {
        status: qualitySignals.silence.status,
        segments: qualitySignals.silence.segments,
        totalSeconds: qualitySignals.silence.totalSeconds,
        ...(qualitySignals.silence.detail ? { detail: qualitySignals.silence.detail } : {}),
      }
      : { status: "unknown", segments: [], totalSeconds: 0, detail: "静音信号未采集" },
    ...(measuredLoudness
      ? {
        loudness: {
          ...(measuredLoudness.integratedLufs !== undefined ? { lufs: measuredLoudness.integratedLufs } : {}),
          ...(measuredLoudness.lra !== undefined ? { lra: measuredLoudness.lra } : {}),
          ...(measuredLoudness.truePeakDbfs !== undefined ? { truePeakDbfs: measuredLoudness.truePeakDbfs } : {}),
        },
      }
      : {}),
  });
  const ffmpegStatus = await u.ffmpeg.getStatus();
  const toolVersion = ffmpegStatus.tools.ffmpeg.version ?? "";
  // ACT: 输入散列取导出时冻结副本的散列（FFmpeg 实际读取的字节）；冻结失败时留空，不拿原始文件补证。
  const inputHashes = frozenInputs ? [...frozenInputs.hashes.values()] : [];
  const parameters: Record<string, unknown> = {
    canvasPath: prepared.canvasPath,
    timelineRevision: prepared.timelineRevision,
    outputPath: prepared.finalRelative,
    width: prepared.plan.width,
    height: prepared.plan.height,
    fps: prepared.plan.fpsNumber,
    durationSeconds,
    ...(prepared.plan.targetRatio ? { targetRatio: prepared.plan.targetRatio } : {}),
    ...(prepared.range ? { rangeStartTicks: prepared.range.startTicks, rangeEndTicks: prepared.range.endTicks } : {}),
    ...(prepared.delivery ? { delivery: prepared.delivery.contract } : {}),
  };
  return {
    outputPath: prepared.finalRelative,
    assetPath: null,
    durationSeconds,
    hasAudio,
    decodeVerified: true,
    ...(prepared.range ? { rangeStartTicks: prepared.range.startTicks, rangeEndTicks: prepared.range.endTicks } : {}),
    warnings: prepared.warnings,
    timelineRevision: prepared.timelineRevision,
    visualClipCount: prepared.plan.visualClipCount,
    ...(prepared.sourceIdentityMissing.length ? { sourceIdentityMissing: prepared.sourceIdentityMissing } : {}),
    ...(prepared.plan.targetRatio ? { targetRatio: prepared.plan.targetRatio } : {}),
    ...(prepared.plan.aspectAdapted !== undefined ? { aspectAdapted: prepared.plan.aspectAdapted } : {}),
    ...(composition ? { composition } : {}),
    ...(reviewPath ? { reviewPath } : {}),
    ...(sourceEvidence ? { sourceEvidence } : {}),
    ...(deliveryReceipt ? { delivery: deliveryReceipt } : {}),
    frameComparison,
    numericDelivery,
    ...(inputHashes.length ? { inputHashes } : {}),
    parameters,
    toolVersion,
    quality,
  };
  } finally {
    // ACT: 无论成功/失败/取消都清理本次导出的冻结输入副本；快照 JSON 保留，清理失败只告警不影响结论。
    if (options.exportTaskId) {
      await removeFrozenExportInputs(cwd, options.exportTaskId).catch(error => {
        console.warn("[时间轴导出] 清理冻结输入副本失败（不影响本次成片与证据结论）：", error instanceof Error ? error.message : String(error));
      });
    }
  }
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

/** 入出点范围：两端必须同时提供；非法范围在预检阶段给出 400，不创建任务。 */
function resolveExportRange(options: TimelineExportStartOptions | undefined): { startTicks: number; endTicks: number } | undefined {
  const start = options?.rangeStartTicks;
  const end = options?.rangeEndTicks;
  if (start === undefined && end === undefined) return undefined;
  if (start === undefined || end === undefined) {
    throw Object.assign(new Error("范围导出必须同时提供入点与出点"), { status: 400, code: "TIMELINE_RANGE_INVALID" });
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    throw Object.assign(new Error("导出范围无效：终点必须大于起点"), { status: 400, code: "TIMELINE_RANGE_INVALID" });
  }
  return { startTicks: start, endTicks: end };
}

export type TimelineExportStartOptions = {
  allowTextUnavailable?: boolean;
  allowMissing?: boolean;
  approvedMissingAssets?: MissingTimelineAsset[];
  canvasPath?: string;
  targetRatio?: string;
  width?: number;
  height?: number;
  /** 交付编码预设；缺省时沿用现有 H.264 参数。 */
  format?: EncodingFormat;
  delivery?: DeliveryContract;
  agentExport?: boolean;
  /** ACT: 用户确认导出时的时间轴 revision；缺省表示本次没有可绑定的确认版本。 */
  expectedTimelineRevision?: string;
  /** 入出点范围（tick）；两端必须同时提供。 */
  rangeStartTicks?: number;
  rangeEndTicks?: number;
  /** 提交前预生成的导出任务 id（Agent 工具已写入制作操作身份）；缺省时由 preflight 生成。 */
  exportTaskId?: string;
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
 * 任务登记前按 exportTaskId 中止仍在预检的导出；返回是否命中预检。
 * 任务已登记时取消走任务表，预检阶段只能靠这里的控制器。
 */
export function abortPendingTimelinePreflight(exportTaskId: string) {
  const controller = pendingTimelinePreflights.get(exportTaskId);
  if (!controller) return false;
  controller.abort();
  return true;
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
  // ACT: Agent 工具在提交前已预生成 exportTaskId 并写入制作操作身份；这里必须复用同一 id，恢复对账才能精确匹配。
  const exportTaskId = options.exportTaskId ?? crypto.randomUUID();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(exportTaskId)) {
    throw Object.assign(new Error("导出任务标识必须是有效 uuid"), { status: 400, code: "EXPORT_TASK_ID_INVALID" });
  }
  const requestId = crypto.randomUUID();
  const outputName = `timeline-${timestampName()}`;
  let taskRegistered = false;
  let prepared: PreparedTimelineExport | undefined;
  let releaseFileLock: (() => void) | undefined;
  // ACT: 预检期间先占住工作区导出通道，避免两次 Agent/重试同时探测和占位；任务记录在核验通过后才创建。
  requests.set(requestKey, { controller, finished: finished.promise });
  pendingTimelinePreflights.set(exportTaskId, controller);
  try {
    const source = await prepareExportSource(cwd, options.canvasPath, options.expectedTimelineRevision);
    // ACT: 来源身份在同一份 preflight 快照内恢复，之后不再读取画布补来源。
    const identity = await restoreTimelineSourceIdentity(cwd, source.timeline, options.canvasPath);
    // ACT: 嵌套片段在来源恢复之后展开：展开出的内部片段保留自己画布的 nodeId，不会被根画布的节点表误删。
    const nested = await flattenTimelineNestedFromWorkspace(cwd, identity.timeline);
    const paths = await u.ffmpeg.prepareWorkspaceFfmpeg(controller.signal);
    const factory = await u.ffmpeg.createWorkspaceFfmpeg(cwd, controller.signal);
    const range = resolveExportRange(options);
    // ACT: 范围导出只裁内存快照，源 revision 与冻结证据仍绑定原文档；任务合同记录范围以便原版本重试。
    const exportTimeline = range ? scopeTimelineToRange(nested.timeline, range.startTicks, range.endTicks) : nested.timeline;
    if (range && computeTimelineDuration(exportTimeline).ticks === 0) {
      throw Object.assign(new Error("所选导出范围内没有片段，请调整入出点后重试"), { status: 400, code: "TIMELINE_RANGE_EMPTY" });
    }
    // ACT: 导出登记前先做统一编译检查：缺素材与不可解析目标一起收集，按字段去重后一次性返回全部阻断原因。
    const precheckAssets = await resolveAssets(cwd, exportTimeline);
    const precheckMissingIds = findMissingClipIds({ timeline: exportTimeline, assets: precheckAssets });
    const approvedMissing = new Set((options.approvedMissingAssets ?? []).map(item => `${item.clipId}\u0000${item.assetPath}`));
    const missingDetails = describeMissingClips(exportTimeline, precheckAssets, precheckMissingIds);
    const blockingMissing = options.allowMissing
      ? missingDetails.filter(item => !approvedMissing.has(`${item.clipId}\u0000${item.assetPath}`))
      : missingDetails;
    let targetRatio: string | undefined;
    const targetIssues: ExportCheckIssue[] = [];
    try {
      targetRatio = await resolveTimelineTargetRatio(cwd, exportTimeline, options.targetRatio);
    } catch (error) {
      targetIssues.push({
        code: (error as { code?: string }).code ?? "EXPORT_TARGET_RATIO_INVALID",
        severity: "error",
        message: error instanceof Error ? error.message : String(error),
        fieldPath: "targetRatio",
      });
    }
    const compileCheck = compileExportCheck({
      missingAssets: blockingMissing.map(item => ({ clipId: item.clipId, assetPath: item.assetPath })),
      deliveryIssues: targetIssues,
    });
    if (!compileCheck.ok) {
      // 已有预检项按字段去重：同一片段/字段只保留一条阻断原因，不同字段的全部保留。
      const seenFields = new Set<string>();
      const issues = compileCheck.issues
        .filter(issue => issue.severity === "error")
        .filter(issue => {
          const key = `${issue.clipId ?? ""}\u0000${issue.fieldPath ?? ""}`;
          if (seenFields.has(key)) return false;
          seenFields.add(key);
          return true;
        });
      if (issues.every(issue => issue.code === "missingAsset")) throw new TimelineExportMissingError(blockingMissing);
      if (issues.length === 1 && issues[0]!.code === "EXPORT_TARGET_RATIO_INVALID") {
        throw Object.assign(new Error(issues[0]!.message), { status: 400, code: issues[0]!.code });
      }
      throw Object.assign(new Error(`导出前编译检查未通过（${issues.length} 项）：${issues.map(issue => issue.message).join("；")}`), {
        status: 409,
        code: "EXPORT_COMPILE_FAILED",
        data: {
          code: "EXPORT_COMPILE_FAILED",
          issues,
          ...(blockingMissing.length ? { missing: blockingMissing.map(item => ({ ...item })), count: blockingMissing.length } : {}),
        },
      });
    }
    const dimensions = resolveExportDimensions(options.width, options.height, targetRatio);
    prepared = await prepareTimelineExport(cwd, exportTimeline, {
      allowTextUnavailable: !!options.allowTextUnavailable,
      allowMissing: !!options.allowMissing,
      approvedMissingAssets: options.approvedMissingAssets,
      targetRatio,
      canvasPath: options.canvasPath,
      timelineRevision: source.revision,
      ...(range ? { range } : {}),
      ...(dimensions.width !== undefined ? { width: dimensions.width } : {}),
      ...(dimensions.height !== undefined ? { height: dimensions.height } : {}),
      ...(options.format ? { format: options.format } : {}),
      skippedClipIds: source.skippedClipIds,
      delivery: options.delivery,
      sourceReasons: identity.reasons,
    }, factory, requestId, outputName, controller.signal);
    // ACT: 嵌套展开的告警必须同时进入预检回执与最终导出结果。
    prepared.plan.warnings.push(...nested.warnings);
    prepared.warnings.push(...nested.warnings);

    // ACT: 最终计划与交付核验都通过后才登记任务；前置失败不能留下“运行中/已启动”的假任务。
    u.exportTasks.createExportTask(exportTaskId, cwd, outputName, controller, finished.promise);
    taskRegistered = true;
    // ACT: 登记后取消改由任务表负责，预检占位不再需要。
    pendingTimelinePreflights.delete(exportTaskId);
    u.exportTasks.updateExportTask(exportTaskId, {
      result: {
        contract: {
          ...options,
          // ACT: 合同必须记下本次实际启动的版本；调用方没带确认版本时（如用最新版重试）也不能留空，否则下次重试失去版本前置。
          expectedTimelineRevision: options.expectedTimelineRevision ?? prepared.timelineRevision,
          ...(targetRatio ? { targetRatio } : {}),
          ...(dimensions.width !== undefined ? { width: dimensions.width } : {}),
          ...(dimensions.height !== undefined ? { height: dimensions.height } : {}),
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
    pendingTimelinePreflights.delete(exportTaskId);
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

/**
 * 成片成功终态的回执写入：用导出计划与成片实际字节散列幂等落盘。
 * ACT: 重复完成回调复用同一份回执；参数被改过的重放拒绝覆盖；写失败不删除成片，只标回执待恢复。
 */
export async function recordExportReceipt(
  run: PreparedTimelineExportRun,
  completed: TimelineExportCompleted,
  options: { parameters?: Record<string, unknown> } = {},
): Promise<ExportReceiptRecord> {
  const taskId = run.exportTaskId;
  const path = exportReceiptPath(taskId);
  try {
    const outputAbsolute = (await resolveWorkspacePath(run.cwd, completed.outputPath, true)).path;
    const outputBytes = await readFile(outputAbsolute);
    const receipt: ExportReceipt = buildExportReceipt({
      taskId,
      outputBytes: new Uint8Array(outputBytes),
      plan: run.prepared.plan,
      ...(completed.inputHashes ? { inputHashes: completed.inputHashes } : {}),
      toolVersion: completed.toolVersion ?? "",
      parameters: options.parameters ?? completed.parameters ?? {},
      probe: {
        durationSeconds: completed.durationSeconds,
        width: run.prepared.plan.width,
        height: run.prepared.plan.height,
        hasAudio: completed.hasAudio,
        frameCount: Math.max(1, Math.round(completed.durationSeconds * run.prepared.plan.fpsNumber)),
      },
      outputPath: completed.outputPath,
      ...(completed.quality ? { quality: completed.quality } : {}),
      ...(completed.frameComparison ? { frameComparison: completed.frameComparison } : {}),
      ...(completed.numericDelivery ? { numericDelivery: completed.numericDelivery } : {}),
    });
    const written = await writeExportReceiptFile(run.cwd, receipt, path);
    if (written.written) return { path, written: true, pendingRecovery: false };
    if (written.reason === "duplicate") return { path, written: false, pendingRecovery: false, reason: "duplicate" };
    return { path, written: false, pendingRecovery: true, reason: "parameterChanged" };
  } catch (error) {
    // ACT: 回执写失败绝不删成片、也不把成功任务改成失败；交给调用方标“回执待恢复”。
    return { path, written: false, pendingRecovery: true, reason: "writeFailed", error: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}

/** 执行已经通过 preflight 的导出；失败写入任务表并把错误抛给调用方。 */
export async function startTimelineExportRun(run: PreparedTimelineExportRun, hooks: { onEvent?: (event: FfmpegRemoteEvent) => void } = {}): Promise<{ exportTaskId: string } & TimelineExportCompleted> {
  try {
    const completed = await runTimelineExport({
      cwd: run.cwd, prepared: run.prepared, requestId: run.requestId, paths: run.paths, controller: run.controller,
      exportTaskId: run.exportTaskId,
      // ACT: 面板走 SSE 转发进度；Agent 入口没有 SSE 订阅方，进度只能写任务中心，否则面板看到的进度长期停在 0。
      ...(hooks.onEvent ? { onEvent: hooks.onEvent } : {}),
      onProgress: percent => u.exportTasks.updateExportTask(run.exportTaskId, { progress: percent }),
    });
    // ACT: 成片提交成功后再写交付回执；回执失败只标待恢复，不回滚成片、不改任务为失败。
    const receipt = await recordExportReceipt(run, completed);
    const warnings = receipt.pendingRecovery
      ? [...completed.warnings, {
        code: receipt.reason === "parameterChanged" ? "export-receipt-conflict" : "export-receipt-pending",
        message: receipt.reason === "parameterChanged"
          ? t`成片已生成并保留，但同一导出任务已有参数不同的回执，旧回执未覆盖；请核对任务记录后重新导出以刷新回执。`
          : t`成片已生成并保留，但交付回执写入未完成；请稍后重新核验或重新导出以补齐回执。`,
      }]
      : completed.warnings;
    const finalized: TimelineExportCompleted = { ...completed, warnings, receipt };
    u.exportTasks.updateExportTask(run.exportTaskId, { status: "succeeded", progress: 100, error: null, result: { completed: finalized } });
    return { exportTaskId: run.exportTaskId, ...finalized };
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
  const requestKey = `${cwd}\0${input.timelineExport ? "timeline" : input.requestId}`;
  if (input.operation.method === "cancel") {
    if (input.exportTaskId) {
      await u.exportTasks.cancelExportTask(input.exportTaskId, cwd);
      // ACT: 预检阶段任务还没登记，取消必须直接中止正在预检的导出，不能等任务表里出现记录。
      pendingTimelinePreflights.get(input.exportTaskId)?.abort();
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
  if (input.operation.method !== "prepare" && requests.has(requestKey)) {
    throw Object.assign(new Error(t`该工作区已有导出任务正在运行`), { status: 409, code: "EXPORT_BUSY" });
  }
  let run: PreparedTimelineExportRun | undefined;
  let runSettled = false;
  let plainRequestRegistered = false;
  // ACT: 任务登记前仍属预检，连接关闭（含面板取消）要能中止；登记后按持久任务语义继续，由任务轮询收敛。
  const close = () => { if (!run) controller.abort(); };
  res.once("close", close);
  req.once("aborted", close);
  req.socket.once("close", close);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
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
    if (input.operation.method === "prepare") {
      await u.ffmpeg.prepareWorkspaceFfmpeg(controller.signal);
      res.json(success());
      return;
    }
    let paths: Awaited<ReturnType<typeof u.ffmpeg.prepareWorkspaceFfmpeg>> | undefined;
    if (input.timelineExport) {
      const exportOptions = input.timelineExport;
      // ACT: 手动导出与 Agent/重试共用同一份 preflight：完整预检（来源、画布范围、目标画幅、最终计划、交付核验）
      // 全部通过后才登记任务；只读/全外部画布/无可渲染片段等前置失败一律零任务。
      run = await preflightTimelineExport(cwd, {
        canvasPath: exportOptions.canvasPath,
        ...(exportOptions.expectedTimelineRevision ? { expectedTimelineRevision: exportOptions.expectedTimelineRevision } : {}),
        allowMissing: exportOptions.allowMissing,
        allowTextUnavailable: exportOptions.allowTextUnavailable,
        ...(exportOptions.targetRatio ? { targetRatio: exportOptions.targetRatio } : {}),
        ...(exportOptions.width !== undefined ? { width: exportOptions.width } : {}),
        ...(exportOptions.height !== undefined ? { height: exportOptions.height } : {}),
        ...(exportOptions.format ? { format: exportOptions.format } : {}),
        ...(exportOptions.rangeStartTicks !== undefined ? { rangeStartTicks: exportOptions.rangeStartTicks } : {}),
        ...(exportOptions.rangeEndTicks !== undefined ? { rangeEndTicks: exportOptions.rangeEndTicks } : {}),
        ...(exportOptions.delivery ? { delivery: exportOptions.delivery } : {}),
        exportTaskId: exportTaskId!,
        agentExport: false,
      }, controller.signal);
    } else {
      requests.set(requestKey, { controller, finished: finished.promise });
      plainRequestRegistered = true;
      paths = await u.ffmpeg.prepareWorkspaceFfmpeg(controller.signal);
    }
    res.set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    heartbeat = setInterval(() => { if (!res.destroyed) res.write(": keepalive\n\n"); }, 1000);
    if (!run) {
      await u.ffmpeg.executeWorkspaceFfmpeg(cwd, input, send, controller.signal, paths);
      controller.signal.throwIfAborted();
      res.end();
      return;
    }
    res.write(`data: ${JSON.stringify({
      event: "timeline-export",
      args: [timelineExportStart(run.prepared)],
    })}\n\n`);
    let completed: Awaited<ReturnType<typeof startTimelineExportRun>> | undefined;
    try {
      completed = await startTimelineExportRun(run, { onEvent: send });
    } finally {
      // 运行收尾（清理、任务状态、通道占位）由 startTimelineExportRun 负责；这里只记录不必再兜底。
      runSettled = true;
    }
    if (!res.destroyed && completed) {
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
    // ACT: 只有 preflight 成功、运行未接管时（SSE 建连失败等）才需要在这里回收；运行路径已在 run 内结清。
    if (run && !runSettled) {
      await cleanupTimelineExport(run.prepared);
      run.releaseFileLock?.();
      if (requests.get(run.requestKey)?.controller === run.controller) requests.delete(run.requestKey);
      u.exportTasks.releaseExportTask(run.exportTaskId);
      run.detachAbort();
      run.resolveFinished();
    }
    if (plainRequestRegistered && requests.get(requestKey)?.controller === controller) requests.delete(requestKey);
    clearInterval(heartbeat);
    res.off("close", close);
    req.off("aborted", close);
    req.socket.off("close", close);
    finished.resolve();
  }
});

// ACT: 在路由装配点登记看帧与 Agent 导出实现，工具侧只经服务调用，不再导入 routes。
registerFrameRenderer(renderTimelineFrame);
registerAgentExporter(exportTimelineFromAgent);
