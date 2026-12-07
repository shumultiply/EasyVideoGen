import { withFileAccess } from "@easyvideogen/file";
import conf from "@/utils/conf";
import { getStatus } from "@/utils/ffmpeg";

export type MediaProbeAudioStream = {
  codec?: string;
  channels?: number;
  sampleRate?: number;
  duration?: number;
};

export type MediaProbe = {
  available: boolean;
  hasStream: boolean;
  // ACT: 探测工具本身不可执行（不存在、启动失败、输出无法解析）时降级；此时不能把 hasStream=false 当作坏片。
  degraded?: boolean;
  // ACT: 文件可解析但规格/容器异常或 ffprobe 明确报错时的原始信息；这一路径必须按技术失败处理。
  error?: string;
  width?: number;
  height?: number;
  duration?: number;
  /** 真实音频流清单；视频带 AAC 音轨不等于视频流损坏。 */
  audioStreams: MediaProbeAudioStream[];
  /** ffprobe 原始 SAR；缺失或非法时为 undefined。 */
  sampleAspectRatio?: string;
  /** ffprobe 原始 DAR；缺失时由 SAR + 像素宽高推导，仍无法取得则保持 undefined。 */
  displayAspectRatio?: string;
  displayAspectRatioValue?: number;
  displayAspectRatioSource?: "stream" | "sar" | "unknown";
  aspectRatioUnknownReason?: string;
};

type VideoProbe = MediaProbe & { valid: boolean };

let probeCache: { config: string; expires: number; value: Promise<string | null> } | undefined;
let warnedMissingProbe = false;

function positive(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// ACT: ffprobe 的 SAR/DAR 是比号文本，部分容器会返回 0:1、N/A 或直接省略；非法值不能猜成 1:1。
function aspectRatio(value: unknown) {
  const raw = text(value);
  if (!raw) return undefined;
  const matched = /^(\d+(?:\.\d+)?)[:/](\d+(?:\.\d+)?)$/.exec(raw);
  if (!matched) return undefined;
  const numerator = Number(matched[1]);
  const denominator = Number(matched[2]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || numerator <= 0 || denominator <= 0) return undefined;
  return { raw, value: numerator / denominator };
}

function aspectFields(stream: { sample_aspect_ratio?: unknown; display_aspect_ratio?: unknown } | undefined, width: number | undefined, height: number | undefined) {
  const sample = aspectRatio(stream?.sample_aspect_ratio);
  const display = aspectRatio(stream?.display_aspect_ratio);
  if (display) {
    return {
      ...(sample ? { sampleAspectRatio: sample.raw } : {}),
      displayAspectRatio: display.raw,
      displayAspectRatioValue: display.value,
      displayAspectRatioSource: "stream" as const,
    };
  }
  if (sample && width && height) {
    const value = (width * sample.value) / height;
    return {
      sampleAspectRatio: sample.raw,
      displayAspectRatio: String(Number(value.toFixed(6))),
      displayAspectRatioValue: value,
      displayAspectRatioSource: "sar" as const,
    };
  }
  return {
    ...(sample ? { sampleAspectRatio: sample.raw } : {}),
    displayAspectRatioSource: "unknown" as const,
    aspectRatioUnknownReason: display
      ? "display_aspect_ratio 非法"
      : sample
        ? "缺少 width/height，无法由 sample_aspect_ratio 推导 display_aspect_ratio"
        : "ffprobe 未返回 sample_aspect_ratio/display_aspect_ratio",
  };
}

export function probeExecutable() {
  const config = JSON.stringify(conf.get("settings", {}).ffmpeg ?? {});
  if (probeCache?.config === config && probeCache.expires > Date.now()) return probeCache.value;
  const entry = { config, expires: Infinity, value: Promise.resolve<string | null>(null) };
  // ACT: 合并在途版本检查并缓存 10 秒；探测工具缺失只降级，不阻断生成。
  entry.value = getStatus().then(({ tools }) => tools.ffprobe.error ? null : tools.ffprobe.path).catch(() => null)
    .finally(() => { entry.expires = Date.now() + 10_000; });
  probeCache = entry;
  return entry.value;
}

export async function probeMedia(path: string, mediaType: "video" | "audio", signal?: AbortSignal): Promise<MediaProbe> {
  signal?.throwIfAborted();
  const executable = await probeExecutable();
  signal?.throwIfAborted();
  if (!executable) {
    if (!warnedMissingProbe) {
      warnedMissingProbe = true;
      console.warn("[媒体探测] 未检测到可用的 ffprobe，媒体质量检查已降级放行。");
    }
    return { available: false, hasStream: false, audioStreams: [] };
  }
  try {
    return await withFileAccess([path], "read", async () => {
      const child = (() => {
        try {
          return Bun.spawn([executable, "-v", "error", "-protocol_whitelist", "file",
            "-format_whitelist", "mov,matroska,webm,ogg,wav,mp3,flac,aac",
            "-show_entries", "stream=codec_type,codec_name,width,height,duration,sample_aspect_ratio,display_aspect_ratio,channels,sample_rate:format=duration", "-of", "json", "-i", path], {
            stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, signal,
            env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT")),
          });
        } catch (error) {
          signal?.throwIfAborted();
          return error instanceof Error ? error : new Error(String(error));
        }
      })();
      if (child instanceof Error) return { available: true, hasStream: false, degraded: true, error: child.message, audioStreams: [] };
      // ACT: 用独立计时器区分“工具超时”和“工具已执行但文件损坏”；Bun 的 killed 在正常退出后也可能为 true。
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 5000);
      let output: string;
      let stderr: string;
      let code: number;
      try {
        [output, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      } finally {
        clearTimeout(timer);
      }
      signal?.throwIfAborted();
      if (code !== 0 && timedOut) return { available: true, hasStream: false, degraded: true, error: "ffprobe 执行超时", audioStreams: [] };
      if (code !== 0) return { available: true, hasStream: false, error: (stderr.trim() || `ffprobe 退出码 ${code}`).slice(0, 1000), audioStreams: [] };
      let data: {
        streams?: {
          codec_type?: unknown;
          codec_name?: unknown;
          width?: unknown;
          height?: unknown;
          duration?: unknown;
          sample_aspect_ratio?: unknown;
          display_aspect_ratio?: unknown;
          channels?: unknown;
          sample_rate?: unknown;
        }[];
        format?: { duration?: unknown };
      };
      try {
        data = JSON.parse(output) as typeof data;
      } catch {
        // ACT: 可执行但输出不是 JSON 属于探测工具异常，不是文件损坏；降级并保留原因，交给上层 warning。
        return { available: true, hasStream: false, degraded: true, error: "ffprobe 输出无法解析", audioStreams: [] };
      }
      const audioStreams: MediaProbeAudioStream[] = (data.streams ?? [])
        .filter(item => item.codec_type === "audio")
        .map(item => ({
          ...(text(item.codec_name) ? { codec: text(item.codec_name) } : {}),
          ...(positive(item.channels) ? { channels: positive(item.channels) } : {}),
          ...(positive(item.sample_rate) ? { sampleRate: positive(item.sample_rate) } : {}),
          ...(positive(item.duration) ? { duration: positive(item.duration) } : {}),
        }));
      const stream = data.streams?.find(item => item.codec_type === mediaType);
      if (!stream) return { available: true, hasStream: false, error: `未找到${mediaType === "video" ? "视频" : "音频"}流`, audioStreams };
      const width = positive(stream.width);
      const height = positive(stream.height);
      const duration = positive(stream.duration) ?? positive(data.format?.duration);
      return {
        available: true,
        hasStream: true,
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        ...(duration ? { duration } : {}),
        audioStreams,
        ...(mediaType === "video" ? aspectFields(stream, width, height) : {}),
      };
    });
  } catch (error) {
    signal?.throwIfAborted();
    return { available: true, hasStream: false, degraded: true, error: error instanceof Error ? error.message : String(error), audioStreams: [] };
  }
}

export async function probeVideo(path: string, signal?: AbortSignal): Promise<VideoProbe> {
  const probe = await probeMedia(path, "video", signal);
  return { ...probe, valid: probe.available && probe.hasStream && !!probe.width && !!probe.height };
}
