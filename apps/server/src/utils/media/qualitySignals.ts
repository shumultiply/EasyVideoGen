import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { verifyFullDecode } from "@/utils/media/decodeVerify";
import { getStatus } from "@/utils/ffmpeg";
import { buildQualityPreflight } from "@easyvideogen/node-shared/mediaQualityPreflight";
import { verifyDeliveryBytes as verifyDelivery } from "@easyvideogen/node-shared/mediaDeliveryVerify";
import { readFile, withFileAccess } from "@easyvideogen/file";
import { probeVideo } from "@/utils/media/probe";

/**
 * 成片离线质量信号：重复帧与静音区间。
 *
 * 只做 FFmpeg 可复算的事实采集，不在工具层下“好/坏”结论；调用方按交付合同与阈值决定
 * 是硬错误还是复核提示。采样帧率固定 2fps，避免长片把整段逐帧解码。
 * ACT: FFmpeg 非零退出、输出为空或半截时状态只能是 failed/unknown；调用方不得把检测失败
 * 当成“没有重复帧/没有静音”的正面结论。
 */

export type QualityDetectionStatus = "ok" | "unknown" | "failed";

export type DuplicateFrameSignal = {
  status: QualityDetectionStatus;
  sampledFrames: number;
  duplicateSamples: number;
  ratio: number;
  longestRun: number;
  detail?: string;
};

export type SilenceSignal = {
  status: QualityDetectionStatus;
  segments: { startSeconds: number; endSeconds: number }[];
  totalSeconds: number;
  longestSeconds: number;
  detail?: string;
};

export type QualitySignals = {
  duplicateFrames: DuplicateFrameSignal;
  silence?: SilenceSignal;
};

function workspaceFile(cwd: string, path: string) {
  const normalized = path.replaceAll("\\", "/");
  if (!normalized || isAbsolute(path) || /^[a-z][a-z\d+.-]*:/i.test(path) || normalized.split("/").some(part => part === "..")) {
    throw Object.assign(new Error(`质量检测路径必须是工作区相对路径：${path}`), { code: "QUALITY_SIGNAL_PATH" });
  }
  return resolve(cwd, normalized);
}

async function ffmpegPath() {
  const { tools } = await getStatus();
  if (!tools.ffmpeg.path || tools.ffmpeg.error) throw Object.assign(new Error("当前环境没有可用的 FFmpeg，无法检测成片质量信号"), { code: "QUALITY_SIGNAL_FFMPEG" });
  return tools.ffmpeg.path;
}

/** 失败原因取 stderr 第一条非空行；不把整段 FFmpeg 日志塞进结果。 */
function failureDetail(stderr: string, exitCode: number) {
  const line = stderr.split("\n").map(item => item.trim()).find(Boolean);
  return `FFmpeg 退出码 ${exitCode}${line ? `：${line.slice(0, 300)}` : ""}`;
}

function parseFramemd5Hashes(output: string) {
  return output.split("\n")
    .filter(line => line && !line.startsWith("#"))
    .map(line => line.split(",").at(-1)?.trim() ?? "")
    .filter(Boolean);
}

/** 解析 framemd5 的尾部 hash，统计相邻采样帧相同的最长连续段。空样本不能算“无重复帧”。 */
export function summarizeDuplicateFrames(hashes: readonly string[]): DuplicateFrameSignal {
  let duplicateSamples = 0;
  let longestRun = 0;
  let run = 1;
  for (let index = 1; index < hashes.length; index++) {
    if (hashes[index] === hashes[index - 1]) {
      duplicateSamples++;
      run++;
      longestRun = Math.max(longestRun, run);
    } else {
      run = 1;
    }
  }
  return {
    status: hashes.length ? "ok" : "unknown",
    sampledFrames: hashes.length,
    duplicateSamples,
    ratio: hashes.length ? duplicateSamples / Math.max(1, hashes.length - 1) : 0,
    longestRun,
    ...(hashes.length ? {} : { detail: "framemd5 没有输出可解析的帧 hash（采样结果为空或格式无法解析）" }),
  };
}

/** 按退出码/输出分类重复帧检测：非零退出=failed，空输出=unknown，其余才按采样 hash 统计。 */
export function duplicateFrameSignal(input: { exitCode: number; stdout: string; stderr?: string }): DuplicateFrameSignal {
  if (input.exitCode !== 0) {
    return { status: "failed", sampledFrames: 0, duplicateSamples: 0, ratio: 0, longestRun: 0, detail: failureDetail(input.stderr ?? "", input.exitCode) };
  }
  return summarizeDuplicateFrames(parseFramemd5Hashes(input.stdout));
}

function parseSilenceSegments(output: string) {
  const segments: { startSeconds: number; endSeconds: number }[] = [];
  let start: number | undefined;
  for (const line of output.split("\n")) {
    const startMatch = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (startMatch) start = Number(startMatch[1]);
    const endMatch = /silence_end:\s*(-?[\d.]+)/.exec(line);
    if (endMatch && start !== undefined) {
      const end = Number(endMatch[1]);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) segments.push({ startSeconds: start, endSeconds: end });
      start = undefined;
    }
  }
  return { segments, pendingStart: start };
}

export function parseSilenceOutput(output: string): SilenceSignal {
  const { segments, pendingStart } = parseSilenceSegments(output);
  const totalSeconds = segments.reduce((total, segment) => total + (segment.endSeconds - segment.startSeconds), 0);
  const longestSeconds = segments.reduce((longest, segment) => Math.max(longest, segment.endSeconds - segment.startSeconds), 0);
  return {
    // ACT: 有 silence_start 却没有 silence_end 说明输出半截，不能把“未结束的静音”当成无静音。
    status: pendingStart === undefined ? "ok" : "unknown",
    segments,
    totalSeconds,
    longestSeconds,
    ...(pendingStart === undefined ? {} : { detail: `silencedetect 输出不完整：silence_start ${pendingStart.toFixed(2)}s 没有对应的 silence_end` }),
  };
}

/** 按退出码/stderr 分类静音检测：非零退出=failed，空日志=unknown，其余解析出的区间才可信。 */
export function silenceSignal(input: { exitCode: number; stderr: string }): SilenceSignal {
  if (input.exitCode !== 0) {
    return { status: "failed", segments: [], totalSeconds: 0, longestSeconds: 0, detail: failureDetail(input.stderr, input.exitCode) };
  }
  if (!input.stderr.trim()) {
    return { status: "unknown", segments: [], totalSeconds: 0, longestSeconds: 0, detail: "silencedetect 没有输出可解析的日志（stderr 为空）" };
  }
  return parseSilenceOutput(input.stderr);
}

async function readStderr(child: ReturnType<typeof Bun.spawn>, signal?: AbortSignal) {
  const text = await new Response(child.stderr as ReadableStream<Uint8Array>).text();
  const exitCode = await child.exited;
  signal?.throwIfAborted();
  return { text, exitCode };
}

export async function measureQualitySignals(
  cwd: string,
  outputPath: string,
  signal?: AbortSignal,
  options: { sampleFps?: number; checkSilence?: boolean; silenceNoiseDb?: number; silenceMinSeconds?: number } = {},
): Promise<QualitySignals> {
  const ffmpeg = await ffmpegPath();
  const file = workspaceFile(cwd, outputPath);
  const sampleFps = options.sampleFps ?? 2;
  const duplicate = Bun.spawn([
    ffmpeg, "-v", "error", "-i", file,
    "-an", "-vf", `fps=${sampleFps},scale=32:18,format=gray`,
    "-f", "framemd5", "-",
  ], { stdout: "pipe", stderr: "pipe", stdin: "ignore", signal });
  const [framemd5, duplicateStderr] = await Promise.all([
    new Response(duplicate.stdout as ReadableStream<Uint8Array>).text(),
    new Response(duplicate.stderr as ReadableStream<Uint8Array>).text(),
  ]);
  const duplicateExitCode = await duplicate.exited;
  signal?.throwIfAborted();
  const duplicateFrames = duplicateFrameSignal({ exitCode: duplicateExitCode, stdout: framemd5, stderr: duplicateStderr });
  if (options.checkSilence === false) return { duplicateFrames };
  const silenced = Bun.spawn([
    ffmpeg, "-hide_banner", "-nostats", "-i", file, "-vn",
    "-af", `silencedetect=noise=${(options.silenceNoiseDb ?? -35)}dB:d=${(options.silenceMinSeconds ?? 0.5)}`,
    "-f", "null", "-",
  ], { stdout: "ignore", stderr: "pipe", stdin: "ignore", signal });
  const silenceOutput = await readStderr(silenced, signal);
  return { duplicateFrames, silence: silenceSignal({ exitCode: silenceOutput.exitCode, stderr: silenceOutput.text }) };
}

/**
 * 编辑前质检：把已有离线信号与阈值投影成可审计回执（输入/输出散列绑定、异常区间定位）。
 * ACT: 只读测量，不写产物；同一计划重放回执一致，换输出字节旧证据失效。
 */
export async function inspectQualityPreflight(cwd: string, input: {
  planHash: string;
  outputPath: string;
  thresholds?: { maxDuplicateRatio?: number; maxSilenceSeconds?: number; requireAudio?: boolean };
}) {
  const signals = await measureQualitySignals(cwd, input.outputPath);
  const outputBytes = await withFileAccess([resolve(cwd, input.outputPath)], "read", () => readFile(resolve(cwd, input.outputPath)));
  const receipt = buildQualityPreflight({
    planHash: input.planHash,
    outputBytes: new Uint8Array(outputBytes),
    inputHashes: [input.planHash],
    thresholds: {
      maxDuplicateRatio: input.thresholds?.maxDuplicateRatio ?? 0.2,
      maxSilenceSeconds: input.thresholds?.maxSilenceSeconds ?? 2,
      requireAudio: input.thresholds?.requireAudio ?? true,
    },
    measurements: {
      duplicateRatio: signals.duplicateFrames.status === "ok" ? signals.duplicateFrames.ratio : undefined,
      longestSilenceSeconds: signals.silence?.status === "ok" ? signals.silence.longestSeconds : undefined,
      hasAudio: signals.silence !== undefined,
      durationSeconds: (signals.silence?.totalSeconds ?? 0) + (signals.silence?.totalSeconds ? 0 : 0),
    },
  });
  return { receipt, signals };
}

/**
 * 交付字节级核验：容器结构 + 探测 + 全解码证据一起判定，零模型调用。
 * ACT: 截断件与只有抽样证据都不通过；观测值绑定输入字节与规格散列。
 */
export type DeliveryEvidenceReceipt = {
  planHash: string;
  outputHash: string;
  specHash: string;
  inputHash: string;
  frameCount: number;
  decode: "full";
  observations: Record<string, number | string | boolean>;
};

export type DeliveryBytesVerification = Awaited<ReturnType<typeof verifyDelivery>> & {
  /** 实际全解码帧数：读取文件真实解码结果，不信任调用方自报。 */
  frameCount: number;
  /** 成片字节散列；与回执 outputHash 绑定。 */
  fileHash: string;
  /** 只有结构、探测、实际全解码与字节散列全部通过才 ready。 */
  ready: boolean;
  /** 合格回执：截断或解码失败时不发布。 */
  receipt?: DeliveryEvidenceReceipt;
};

async function readFrameCount(file: string, signal?: AbortSignal): Promise<number> {
  const ffprobe = Bun.which("ffprobe");
  if (!ffprobe) return 0;
  try {
    const child = Bun.spawn([
      ffprobe, "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file,
    ], { stdout: "pipe", stderr: "ignore", stdin: "ignore", signal });
    const output = await new Response(child.stdout as ReadableStream<Uint8Array>).text();
    const exitCode = await child.exited;
    if (exitCode !== 0) return 0;
    const count = Number.parseInt(output.trim().split("\n")[0] ?? "", 10);
    return Number.isFinite(count) && count > 0 ? count : 0;
  } catch {
    return 0;
  }
}

/**
 * 交付字节级核验：读取真实文件字节，按实际全解码与探测结果判定，并把输出散列绑定到合格回执。
 * ACT: 截断件、解码失败件不发布 ready 或合格回执；回执包含损失/问题清单与测量项。
 */
export async function verifyDeliveryBytesAtPath(cwd: string, input: {
  outputPath: string;
  spec: { container: "mp4" | "mov"; minDurationSeconds: number; maxDurationSeconds: number; width: number; height: number; requireAudio: boolean };
  planHash?: string;
  signal?: AbortSignal;
}): Promise<DeliveryBytesVerification> {
  const absolute = resolve(cwd, input.outputPath);
  const bytes = await withFileAccess([absolute], "read", () => readFile(absolute));
  const fileHash = createHash("sha256").update(bytes).digest("hex");
  const probed = await probeVideo(absolute).catch(() => undefined);
  const { tools } = await getStatus().catch(() => ({ tools: undefined } as unknown as Awaited<ReturnType<typeof getStatus>>));
  const ffmpeg = tools?.ffmpeg?.path;
  const decodeOk = ffmpeg ? (await verifyFullDecode(ffmpeg, absolute, input.signal ?? new AbortController().signal)).ok : false;
  const frameCount = decodeOk ? await readFrameCount(absolute, input.signal) : 0;
  const spec = { ...input.spec, decode: (decodeOk && frameCount > 0 ? "full" : "failed") as "full" | "failed" };
  const result = verifyDelivery({
    bytes: new Uint8Array(bytes),
    spec,
    probe: {
      ...(typeof probed?.duration === "number" ? { durationSeconds: probed.duration } : {}),
      ...(probed?.width !== undefined ? { width: probed.width } : {}),
      ...(probed?.height !== undefined ? { height: probed.height } : {}),
      hasAudio: (probed?.audioStreams?.length ?? 0) > 0,
      ...(probed?.audioStreams?.[0]?.codec ? { videoCodec: probed.audioStreams[0].codec } : {}),
    },
  });
  const ready = result.ok && decodeOk && frameCount > 0 && result.inputHash === fileHash;
  return {
    ...result,
    frameCount,
    fileHash,
    ready,
    ...(ready ? {
      receipt: {
        planHash: input.planHash ?? createHash("sha256").update(JSON.stringify(input.spec)).digest("hex"),
        outputHash: fileHash,
        specHash: result.specHash,
        inputHash: result.inputHash,
        frameCount,
        decode: "full" as const,
        observations: result.observations,
      },
    } : {}),
  };
}
