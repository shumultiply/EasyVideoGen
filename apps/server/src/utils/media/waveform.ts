import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { mkdir, readFile, stat, withFileAccess, writeAtomic } from "@easyvideogen/file";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { probeMedia } from "./probe";

/**
 * 时间轴片段波形：服务端把音轨解码成单声道 PCM 后按桶取峰值，结果按素材指纹缓存。
 * ACT: 固定 8kHz 单声道只保留振幅包络，PCM 体积（约 16KB/s）远小于原始音轨；桶数由调用方按像素宽度决定。
 */
const sampleRate = 8000;
const maxDurationMinutes = 30;
const maxDurationSeconds = maxDurationMinutes * 60;
// ACT: 多解码 1 秒作为溢出判定余量，避免把“恰好到上限”的素材误判为超长。
const maxDecodeSeconds = maxDurationSeconds + 1;
const maxPcmBytes = sampleRate * maxDecodeSeconds * 2;
// 缓存结构/算法变更时递增；读到旧版本按未命中处理并覆盖。
const cacheVersion = 1;
// ACT: 缓存按素材指纹存放；素材变化后旧条目不会被自动清理（单文件是几十 KB 的 JSON），交给磁盘清理兜底。
const cacheDirectory = "assets/timeline/.waveform";

export type WaveformResult = {
  /** 每个桶的峰值，已按整段最大值归一到 0..1。 */
  peaks: number[];
  buckets: number;
  durationSeconds: number;
  /** 是否直接命中了素材指纹缓存。 */
  cached: boolean;
};

type WaveformCache = {
  version: number;
  buckets: number;
  durationSeconds: number;
  peaks: number[];
};

/**
 * 纯峰值计算：每桶取绝对值最大值，再按整段最大值归一到 0..1。
 * 空输入返回空数组；分桶数不是正整数时拒绝。
 * ACT: 按整段最大值归一而不是按 Int16 满量程，波形能按片段高度铺满，弱电平素材也看得清。
 */
export function computeWaveformPeaks(pcm: Int16Array, buckets: number): { peaks: number[] } {
  if (!Number.isInteger(buckets) || buckets <= 0) {
    throw Object.assign(new Error("波形分桶数量必须是正整数"), { status: 400 });
  }
  if (!pcm.length) return { peaks: [] };
  const peakByBucket = new Array<number>(buckets).fill(0);
  let maxPeak = 0;
  for (let index = 0; index < pcm.length; index++) {
    const value = pcm[index]!;
    const peak = value < 0 ? -value : value;
    if (peak > maxPeak) maxPeak = peak;
    const bucket = Math.floor((index * buckets) / pcm.length);
    if (peak > peakByBucket[bucket]!) peakByBucket[bucket] = peak;
  }
  return { peaks: maxPeak ? peakByBucket.map(peak => Math.min(1, peak / maxPeak)) : peakByBucket };
}

function noAudioError() {
  return Object.assign(new Error("该媒体没有音频轨，无法生成波形"), { status: 422, code: "WAVEFORM_NO_AUDIO" });
}

function tooLongError() {
  return Object.assign(new Error(`音频超过 ${maxDurationMinutes} 分钟，暂不支持生成波形；请先裁剪出需要的片段`), { status: 413, code: "WAVEFORM_TOO_LONG" });
}

function decodeFailure(stderr: string, exitCode: number) {
  const detail = stderr.split("\n").map(line => line.trim()).find(Boolean);
  // ACT: ffmpeg 对无音轨输入的报错固定是 “does not contain any stream”；按无音轨返回，不把原始日志丢给用户。
  if (detail && /does not contain any stream/i.test(detail)) return noAudioError();
  return Object.assign(new Error(`无法解码该媒体的音频轨${detail ? `：${detail.slice(0, 300)}` : `（FFmpeg 退出码 ${exitCode}）`}`), {
    status: 422,
    code: "WAVEFORM_DECODE_FAILED",
  });
}

/** 把整段音轨解码成 8kHz 单声道 s16le；超过时长/字节上限直接中止，避免长素材把内存打满。 */
async function decodePcm(ffmpegPath: string, mediaPath: string, signal?: AbortSignal): Promise<Int16Array> {
  const child = (() => {
    try {
      return Bun.spawn([
        ffmpegPath, "-hide_banner", "-nostdin", "-v", "error", "-protocol_whitelist", "file",
        "-i", mediaPath,
        "-vn", "-ac", "1", "-ar", String(sampleRate), "-t", String(maxDecodeSeconds), "-f", "s16le", "pipe:1",
      ], {
        stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, signal,
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT")),
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw Object.assign(new Error("无法启动 FFmpeg 解码音频，请检查 FFmpeg 配置后重试"), { status: 500, cause: error });
    }
  })();
  const stderrText = new Response(child.stderr).text().catch(() => "");
  const chunks: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  let readError: unknown;
  try {
    const reader = child.stdout.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total >= maxPcmBytes) {
        overflow = true;
        child.kill("SIGKILL");
        break;
      }
      chunks.push(value);
    }
  } catch (error) {
    readError = error;
  }
  const [stderr, exitCode] = await Promise.all([stderrText, child.exited]);
  signal?.throwIfAborted();
  if (readError) throw readError;
  if (overflow) throw tooLongError();
  if (exitCode !== 0) throw decodeFailure(stderr, exitCode);
  if (!total) throw noAudioError();
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // ACT: s16le 与运行平台的小端字节序一致；只支持小端平台。
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2));
}

async function waveformCachePath(cwd: string, key: string) {
  try {
    return (await resolveWorkspacePath(cwd, `${cacheDirectory}/${key}.json`, true)).path;
  } catch (error) {
    // ACT: 缓存只是加速层；工作区内部有符号链接等异常结构时跳过缓存，不阻断波形读取。
    console.warn("波形缓存路径不可用，本次跳过缓存", error);
    return undefined;
  }
}

async function readWaveformCache(path: string, buckets: number): Promise<WaveformCache | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!parsed || typeof parsed !== "object") return undefined;
    const cache = parsed as Partial<WaveformCache>;
    if (cache.version !== cacheVersion || cache.buckets !== buckets) return undefined;
    if (typeof cache.durationSeconds !== "number" || !Number.isFinite(cache.durationSeconds) || cache.durationSeconds <= 0) return undefined;
    if (!Array.isArray(cache.peaks) || cache.peaks.length !== buckets) return undefined;
    if (!cache.peaks.every(peak => typeof peak === "number" && Number.isFinite(peak) && peak >= 0 && peak <= 1)) return undefined;
    return { version: cacheVersion, buckets, durationSeconds: cache.durationSeconds, peaks: cache.peaks };
  } catch {
    // 缓存缺失、读取失败或内容损坏一律视为未命中，交给调用方重算并覆盖。
    return undefined;
  }
}

async function writeWaveformCache(path: string, cache: WaveformCache) {
  try {
    await mkdir(dirname(path), { recursive: true });
    // ACT: 缓存是整份派生快照，用原子写保证并发读取要么读到旧完整文件、要么读到新完整文件。
    await writeAtomic(path, `${JSON.stringify(cache)}\n`, { mode: 0o600 });
  } catch (error) {
    // ACT: 缓存写入失败不影响本次结果；下次请求会重新计算。
    console.warn(`波形缓存写入失败，已跳过缓存：${path}`, error);
  }
}

/**
 * 读取工作区内媒体文件的波形峰值。
 * 先按「工作区相对路径 + mtime + 大小 + 桶数」的指纹查缓存；未命中时用 ffprobe 确认音轨与时长，
 * 再用 FFmpeg 解码 PCM 计算峰值并写回缓存。
 */
export async function readWaveform(cwd: string, mediaRelativePath: string, buckets: number, signal?: AbortSignal): Promise<WaveformResult> {
  signal?.throwIfAborted();
  if (!Number.isInteger(buckets) || buckets <= 0) {
    throw Object.assign(new Error("波形分桶数量必须是正整数"), { status: 400 });
  }
  const media = await resolveWorkspacePath(cwd, mediaRelativePath);
  const info = await stat(media.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw Object.assign(new Error("文件不存在"), { status: 404, code: "ENOENT" });
    throw error;
  });
  if (!info.isFile()) throw Object.assign(new Error("只能为媒体文件生成波形"), { status: 400 });

  const normalizedPath = mediaRelativePath.replaceAll("\\", "/").replace(/^\.?\//, "");
  const key = createHash("sha256")
    .update([normalizedPath, Math.trunc(info.mtimeMs), info.size, buckets].join("\u0000"))
    .digest("hex");
  const cachePath = await waveformCachePath(cwd, key);
  if (cachePath) {
    const cache = await readWaveformCache(cachePath, buckets);
    if (cache) return { peaks: cache.peaks, buckets, durationSeconds: cache.durationSeconds, cached: true };
  }
  signal?.throwIfAborted();

  const { ffmpeg } = await prepareWorkspaceFfmpeg(signal);
  const probe = await probeMedia(media.path, "audio", signal);
  if (!probe.available) throw Object.assign(new Error("当前环境没有可用的 FFmpeg，无法生成波形"), { status: 424 });
  // 探测降级时无法断定有没有音轨，继续解码让 FFmpeg 给出真实结论。
  if (!probe.hasStream && !probe.degraded) throw noAudioError();
  const probedDuration = probe.duration ?? probe.audioStreams.find(stream => stream.duration)?.duration;
  if (probedDuration !== undefined && probedDuration > maxDurationSeconds) throw tooLongError();

  const pcm = await withFileAccess([media.path], "read", () => decodePcm(ffmpeg, media.path, signal), signal);
  const { peaks } = computeWaveformPeaks(pcm, buckets);
  const durationSeconds = Math.round((pcm.length / sampleRate) * 1000) / 1000;
  if (cachePath) await writeWaveformCache(cachePath, { version: cacheVersion, buckets, durationSeconds, peaks });
  return { peaks, buckets, durationSeconds, cached: false };
}
