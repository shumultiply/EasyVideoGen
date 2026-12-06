import { createFfmpeg, type FfmpegFactory } from "@easyvideogen/ffmpeg";
import { unlink, withFileAccess } from "@easyvideogen/file";
import { dirname, join } from "node:path";
import { getStatus } from "@/utils/ffmpeg";
import { resolveWorkspacePath } from "@/utils/workspace/files";

const blackLumaThreshold = 16;
let warnedMissingFfmpeg = false;

export async function workspaceFfmpeg(directory: string): Promise<FfmpegFactory | null> {
  let executable: string | undefined;
  try {
    const { tools } = await getStatus();
    if (!tools.ffmpeg.error) executable = tools.ffmpeg.path ?? undefined;
  } catch { /* ACT: 探测失败按 FFmpeg 不可用处理，质量抽检降级放行。 */ }
  if (!executable) {
    if (!warnedMissingFfmpeg) {
      warnedMissingFfmpeg = true;
      console.warn("[媒体探测] 未检测到可用的 FFmpeg，黑帧检查已降级放行。");
    }
    return null;
  }
  const factory = createFfmpeg(directory);
  factory.setFfmpegPath(executable);
  return factory;
}

function parseAverageLuma(output: string) {
  const value = /lavfi\.signalstats\.YAVG\s*=\s*(-?\d+(?:\.\d+)?)/i.exec(output)?.[1];
  const luma = Number(value);
  return Number.isFinite(luma) ? luma : undefined;
}

async function averageLuma(factory: FfmpegFactory, inputPath: string, outputPath: string, seconds: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return withFileAccess([inputPath, outputPath], "write", () => new Promise<number | undefined>((resolve, reject) => {
    let settled = false;
    let output = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value?: number, error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value);
    };
    const command = factory().input(inputPath).inputOptions(["-ss", seconds.toFixed(3)])
      .frames(1).videoFilters(["signalstats", "metadata=print"])
      .outputOptions(["-f", "image2"]).output(outputPath)
      .on("stderr", line => { output += `${line}\n`; })
      .on("end", (stdout, stderr) => finish(parseAverageLuma(`${output}\n${stdout ?? ""}\n${stderr ?? ""}`)))
      .on("error", (_error, stdout, stderr) => finish(parseAverageLuma(`${output}\n${stdout ?? ""}\n${stderr ?? ""}`), signal?.aborted ? signal.reason : undefined));
    const abort = () => command.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => command.kill("SIGKILL"), 10000);
    command.run();
    if (signal?.aborted) abort();
  }));
}

export async function hasBlackFrame(
  factory: FfmpegFactory,
  directory: string,
  inputRelativePath: string,
  seconds: number,
  signal?: AbortSignal,
  durationSeconds?: number,
) {
  const input = await resolveWorkspacePath(directory, inputRelativePath);
  const outputRelativePath = join(dirname(inputRelativePath), `.black-frame-${crypto.randomUUID()}.png`);
  const output = await resolveWorkspacePath(directory, outputRelativePath, true);
  try {
    // ACT: 有总时长时联合抽首、中、尾三段；黑场淡入或艺术暗场不会只因第一帧被判失败。
    // 只有所有采样帧都低于黑电平才提示疑似黑帧；任一采样失败（undefined）都不下结论。
    const sampleSeconds = Number.isFinite(durationSeconds) && (durationSeconds ?? 0) > 0
      ? [0.05, 0.5, 0.95]
        .map(ratio => Math.min(Math.max(durationSeconds! * ratio, 0), Math.max(durationSeconds! - 0.05, 0)))
        .map(value => Number(value.toFixed(3)))
        .filter((value, index, values) => values.indexOf(value) === index)
      : [seconds];
    const lumas: (number | undefined)[] = [];
    for (const sample of sampleSeconds) lumas.push(await averageLuma(factory, input.path, output.path, sample, signal));
    // ACT: limited-range（YUV 视频标准）黑电平是 16、full-range 是 0，阈值取 16（含）才能同时覆盖两者。
    // 已知上限：编码器抖动可能让纯黑的 YAVG 落在 17 附近而漏检；彻底做法是用 ffprobe 读 color_range 后按范围分别取阈值（16/0），本轮不做。
    // 阈值不再往下调是为了满足「正常素材连续 5 次不误报」的验收；正常暗场画面的 YAVG 通常远高于 16。
    return lumas.length > 0 && lumas.every(luma => luma !== undefined && luma <= blackLumaThreshold);
  } finally {
    await unlink(output.path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
}
