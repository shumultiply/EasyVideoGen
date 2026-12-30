import { createHash } from "node:crypto";
import { stat } from "@easyvideogen/file";
import {
  clipSpeed,
  findTimelineEffect,
  mediaTimeToSeconds,
  normalizeTimelineEffectParams,
  type TimelineAssetKind,
  type TimelineClip,
  type TimelineEffectParams,
} from "@easyvideogen/node-shared/timeline";
import u from "@/utils";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { clipEffectVideoFilters, type ClipEffectWarning } from "./clipEffects";

/**
 * 效果库缩略图：从片段素材抽一帧，叠加该效果的 FFmpeg 滤镜后输出 320px 宽 JPEG。
 *
 * - 滤镜映射复用 clipEffects：构造只含目标效果的临时片段，不在本文件复制映射表；
 * - 参数先按注册表归一（补默认值、夹取范围），缓存 key 用归一后的参数，避免同一效果换写法重复抽帧；
 * - 结果按「素材路径 + mtime + 大小 + 效果 + 参数 + 源时间」缓存在进程内 LRU，上限 200 条；
 * - 抽帧失败返回带下一步的中文错误，不返回空图或未加效果的替代帧。
 */

export const effectThumbnailWidth = 320;
export const effectThumbnailCacheLimit = 200;

const ffmpegTimeoutMessage = "无法生成效果预览：FFmpeg 没能抽出这一帧；请确认素材文件能正常播放，或在设置中检查 FFmpeg 后重试";

export interface EffectThumbnailResult {
  dataUrl: string;
  width: number;
  height: number;
  cached: boolean;
}

export interface EffectThumbnailInput {
  assetPath: string;
  clip: TimelineClip;
  effectId: string;
  params?: TimelineEffectParams;
  /** 片段内相对时间（秒）；省略取片段源窗口中点，超出范围夹到窗口内。 */
  atSeconds?: number;
}

export interface EffectThumbnailPlan {
  effectName: string;
  params: TimelineEffectParams;
  filters: string[];
}

function httpError(message: string, status: number, code: string, detail?: Record<string, unknown>) {
  return Object.assign(new Error(message), { status, code, ...(detail ? { data: { code, ...detail } } : {}) });
}

function isVideoAssetKind(kind: TimelineAssetKind): kind is "video" | "image" {
  return kind === "video" || kind === "image";
}

/**
 * LUT 文件是效果参数里的工作区相对路径；抽帧前先核对文件，避免把“文件被移走”报成抽帧失败。
 * 参数归一已拒绝空值与越界路径，这里只核对归一后仍启用的 LUT。
 */
async function assertLutFileAvailable(workspaceRoot: string, params: TimelineEffectParams): Promise<void> {
  const file = params.file;
  if (typeof file !== "string" || !file) return;
  const resolved = await resolveWorkspacePath(workspaceRoot, file, true).catch(() => undefined);
  const info = resolved ? await stat(resolved.path).catch(() => undefined) : undefined;
  if (!info?.isFile()) {
    throw httpError("这个 LUT 文件不在工作区或已被移除；请重新选择 .cube 文件后重试", 404, "EFFECT_THUMBNAIL_LUT_MISSING");
  }
}

/**
 * 计算抽帧的源时间（秒）：默认取源窗口中点；给了 atSeconds 时按片段内相对时间换算成源时间，
 * 再夹到源窗口内，避免越界取不到帧。
 */
export function thumbnailSourceSeconds(clip: TimelineClip, atSeconds?: number): number {
  const start = mediaTimeToSeconds(clip.trimIn);
  const end = mediaTimeToSeconds(clip.trimOut);
  const window = Math.max(0, end - start);
  const midpoint = start + window / 2;
  if (atSeconds === undefined || !Number.isFinite(atSeconds)) return midpoint;
  const clipDuration = Math.max(0, mediaTimeToSeconds(clip.duration));
  const relative = Math.min(Math.max(atSeconds, 0), clipDuration);
  const target = start + relative * clipSpeed(clip);
  // ACT: 留 1ms 余量，避免正好落在出点导致部分编码器取不到帧。
  const lastFrame = start + Math.max(0, window - Math.min(0.001, window / 2));
  return Math.min(lastFrame, Math.max(start, target));
}

export interface EffectThumbnailPlanOptions {
  /** 自写万花筒构图依赖的 geq/format 是否可用；缺省按可用处理。 */
  capabilities?: { geq?: boolean; format?: boolean; kaleidoscope?: boolean };
  /** 工作区根目录绝对路径；LUT 用它把效果参数里的工作区相对路径解析成绝对路径。 */
  workspaceRoot?: string;
}

/**
 * 构造单效果缩略图的滤镜链：校验片段与效果范围，归一参数，再复用 clipEffects 的映射。
 * 返回的 filters 末尾已带上 320px 宽的输出缩放。
 */
export function buildEffectThumbnailPlan(
  clip: TimelineClip,
  effectId: string,
  params?: TimelineEffectParams,
  options?: EffectThumbnailPlanOptions,
): EffectThumbnailPlan {
  if (!isVideoAssetKind(clip.assetRef.kind)) {
    throw httpError("这个片段不是视频或图片，无法生成效果预览；请选择视频或图片片段后重试", 422, "EFFECT_THUMBNAIL_CLIP_UNSUPPORTED");
  }
  if (!clip.assetRef.path?.trim()) {
    throw httpError("这个片段缺少素材路径，可能素材还没有链接；请重新链接素材后重试", 422, "EFFECT_THUMBNAIL_ASSET_MISSING");
  }
  const definition = findTimelineEffect(effectId);
  if (!definition) {
    throw httpError("没有找到这个效果，可能已被移除；请从效果库重新选择后重试", 422, "EFFECT_THUMBNAIL_EFFECT_UNKNOWN");
  }
  if (definition.scope !== "video") {
    throw httpError(`「${definition.name}」是音频效果，不改变画面；请把它应用到片段后试听声音，或换一个画面效果再预览`, 422, "EFFECT_THUMBNAIL_EFFECT_SCOPE");
  }
  const normalized = normalizeTimelineEffectParams(definition, params);
  const warnings: ClipEffectWarning[] = [];
  const target = { ...clip, effects: [{ id: "effect-thumbnail", effectId, params: normalized }] };
  const filters = clipEffectVideoFilters(target, warnings, options);
  if (warnings.length) {
    throw httpError(`效果「${definition.name}」需要当前 FFmpeg 支持对应滤镜；请安装完整版 FFmpeg 后重试，或换一个效果预览`, 422, "EFFECT_THUMBNAIL_EFFECT_UNSUPPORTED");
  }
  return {
    effectName: definition.name,
    params: normalized,
    filters: [...filters, `scale=${effectThumbnailWidth}:-2`],
  };
}

export interface EffectThumbnailCacheKeyInput {
  assetPath: string;
  mtimeMs: number;
  size: number;
  effectId: string;
  params: TimelineEffectParams;
  sourceSeconds: number;
}

/** 缓存 key：素材指纹（路径 + mtime + 大小）+ 效果 id + 归一参数 + 实际源时间。 */
export function effectThumbnailCacheKey(input: EffectThumbnailCacheKeyInput): string {
  return createHash("sha256").update([
    input.assetPath,
    Math.trunc(input.mtimeMs),
    input.size,
    input.effectId,
    JSON.stringify(input.params),
    input.sourceSeconds.toFixed(3),
  ].join("\u0000")).digest("hex");
}

/** 简单 LRU：Map 的插入顺序即新近顺序，命中和写入都刷新到队尾，超出上限淘汰最旧。 */
export function createLruCache<T>(limit: number) {
  const entries = new Map<string, T>();
  return {
    get(key: string): T | undefined {
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key: string, value: T) {
      entries.delete(key);
      entries.set(key, value);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

const thumbnailCache = createLruCache<Omit<EffectThumbnailResult, "cached">>(effectThumbnailCacheLimit);

/** 只清理进程内缩略图缓存；测试与切换素材后使用。 */
export function clearEffectThumbnailCache() {
  thumbnailCache.clear();
}

/** 读取 JPEG 真实输出尺寸；不是合法 JPEG 或缺少 SOF 段时返回 undefined。 */
export function readJpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    // 填充字节与无长度的独立标记（TEM/RST）直接跳过。
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    if (length < 2 || offset + 2 + length > bytes.length) return undefined;
    // SOF0..SOF15，跳过 DHT(C4)/JPG(C8)/DAC(CC)。
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return undefined;
      const height = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const width = (bytes[offset + 7]! << 8) | bytes[offset + 8]!;
      return width && height ? { width, height } : undefined;
    }
    offset += 2 + length;
  }
  return undefined;
}

export interface EffectThumbnailFfmpegOptions {
  assetPath: string;
  assetKind: "video" | "image";
  sourceSeconds: number;
  filters: readonly string[];
}

/** 抽帧参数：视频先做输入级 seek 再取第一帧；图片循环成流后取第一帧。 */
export function effectThumbnailFfmpegArgs(ffmpegPath: string, options: EffectThumbnailFfmpegOptions): string[] {
  const inputOptions = options.assetKind === "image"
    ? ["-loop", "1", "-framerate", "25"]
    : ["-ss", options.sourceSeconds.toFixed(3)];
  return [
    ffmpegPath, "-hide_banner", "-nostdin", "-v", "error", "-protocol_whitelist", "file",
    ...inputOptions, "-i", options.assetPath,
    "-an", "-frames:v", "1", "-vf", options.filters.join(","),
    // ACT: JPEG 需要全范围 YUV；显式指定避免 limited-range 视频被 mjpeg 编码器按 strict 标准拒绝。
    "-pix_fmt", "yuvj420p", "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "4", "pipe:1",
  ];
}

async function captureFrame(
  ffmpegPath: string,
  options: EffectThumbnailFfmpegOptions,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const args = effectThumbnailFfmpegArgs(ffmpegPath, options);
  const child = (() => {
    try {
      return Bun.spawn(args, {
        stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, signal,
        // ACT: FFREPORT 会让 ffmpeg 往工作目录写日志文件，缩略图不允许产生磁盘副作用。
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT")),
      });
    } catch {
      signal?.throwIfAborted();
      throw httpError("无法启动 FFmpeg 生成效果预览，请在设置中检查 FFmpeg 配置后重试", 424, "FFMPEG_REQUIRED");
    }
  })();
  const stderrText = new Response(child.stderr).text().catch(() => "");
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
  } catch {
    child.kill("SIGKILL");
    await stderrText;
    signal?.throwIfAborted();
    throw httpError(ffmpegTimeoutMessage, 422, "EFFECT_THUMBNAIL_FAILED");
  }
  const [stderr, exitCode] = await Promise.all([stderrText, child.exited]);
  signal?.throwIfAborted();
  if (exitCode !== 0 || !bytes.byteLength) {
    const detail = stderr.split("\n").map(line => line.trim()).find(Boolean);
    throw httpError(ffmpegTimeoutMessage, 422, "EFFECT_THUMBNAIL_FAILED", detail ? { detail: detail.slice(0, 300) } : undefined);
  }
  return Buffer.from(bytes);
}

/**
 * 读取工作区内片段素材的单帧效果预览。
 * 同一素材指纹 + 效果 + 参数 + 源时间重复请求命中进程内 LRU，返回 cached=true。
 */
export async function readEffectThumbnail(
  cwd: string,
  input: EffectThumbnailInput,
  signal?: AbortSignal,
): Promise<EffectThumbnailResult> {
  signal?.throwIfAborted();
  // ACT: 万花筒由 geq + format 自写构图，按实际滤镜能力选链；探测失败按可用处理，让 ffmpeg 报可定位错误。
  const filtersAvailable = await u.ffmpeg.getFilters().catch(() => undefined);
  const plan = buildEffectThumbnailPlan(
    input.clip,
    input.effectId,
    input.params,
    {
      ...(filtersAvailable ? { capabilities: { geq: filtersAvailable.has("geq"), format: filtersAvailable.has("format") } } : {}),
      workspaceRoot: cwd,
    },
  );
  await assertLutFileAvailable(cwd, plan.params);
  // ACT: 允许父目录不存在，先由 stat 明确判定素材缺失并给出下一步，而不是抛通用的“文件不存在”。
  const asset = await resolveWorkspacePath(cwd, input.assetPath, true);
  const info = await stat(asset.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw httpError("找不到片段素材文件，可能已被移动或删除；请重新链接素材后重试", 404, "EFFECT_THUMBNAIL_ASSET_MISSING");
    }
    throw error;
  });
  if (!info.isFile()) throw httpError("片段素材路径不是文件；请重新链接素材后重试", 422, "EFFECT_THUMBNAIL_ASSET_MISSING");
  signal?.throwIfAborted();

  const sourceSeconds = thumbnailSourceSeconds(input.clip, input.atSeconds);
  const cacheKey = effectThumbnailCacheKey({
    assetPath: asset.path,
    mtimeMs: info.mtimeMs,
    size: info.size,
    effectId: input.effectId,
    params: plan.params,
    sourceSeconds,
  });
  const cached = thumbnailCache.get(cacheKey);
  if (cached) return { ...cached, cached: true };

  const { ffmpeg } = await prepareWorkspaceFfmpeg(signal);
  const jpeg = await captureFrame(ffmpeg, {
    assetPath: asset.path,
    assetKind: input.clip.assetRef.kind as "video" | "image",
    sourceSeconds,
    filters: plan.filters,
  }, signal);
  const size = readJpegSize(jpeg);
  if (!size) {
    throw httpError("无法生成效果预览：抽帧结果不是有效图片；请确认素材文件能正常播放，或重新配置 FFmpeg 后重试", 422, "EFFECT_THUMBNAIL_DECODE_FAILED");
  }
  const result = {
    dataUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}`,
    width: size.width,
    height: size.height,
  };
  thumbnailCache.set(cacheKey, result);
  return { ...result, cached: false };
}
