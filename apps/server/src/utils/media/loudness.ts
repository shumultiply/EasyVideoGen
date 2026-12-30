import { isAbsolute, resolve } from "node:path";
import { getStatus } from "@/utils/ffmpeg";

/**
 * 成片程序响度（EBU R128）测量：integrated LUFS、LRA、true peak（dBFS）。
 *
 * 只做 FFmpeg 可复算的事实采集，不下“符合交付规格”的结论；规格判定由调用方按交付合同完成。
 * ACT: 没有音轨、FFmpeg 不可用、解析失败、超时或成片超过分析时长上限时，结果只能是 unknown；
 * 调用方不得把“没测到”当成响度合格。
 */

export type ProgramLoudness = {
  /** integrated loudness（LUFS）。 */
  integratedLufs: number;
  /** loudness range（LU）。 */
  lra: number;
  /** true peak（dBFS）。 */
  truePeakDbfs: number;
};

/** ok=三项都测到；unknown=没测到（无音轨/解析失败/工具不可用/超时/超出时长上限），不能当合格。 */
export type LoudnessMeasurementStatus = "ok" | "unknown";

export type LoudnessMeasurement = {
  status: LoudnessMeasurementStatus;
  loudness?: ProgramLoudness;
  /** 实际参与分析的时长（秒）；超出上限时不会截断成“整片响度”。 */
  analyzedSeconds?: number;
  detail?: string;
};

/** 分析时长上限：默认只接受 15 分钟以内的成片，避免长片把整段解码。 */
export const defaultMaxLoudnessSeconds = 900;
/** FFmpeg 响度分析超时：默认 120s；超时按 unknown 返回，不阻塞验收。 */
export const defaultLoudnessTimeoutMs = 120_000;

function workspaceFile(cwd: string, path: string) {
  const normalized = path.replaceAll("\\", "/");
  if (!normalized || isAbsolute(path) || /^[a-z][a-z\d+.-]*:/i.test(path) || normalized.split("/").some(part => part === "..")) {
    throw Object.assign(new Error(`响度检测路径必须是工作区相对路径：${path}`), { code: "LOUDNESS_PATH" });
  }
  return resolve(cwd, normalized);
}

function finiteNumber(raw: string | undefined) {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

type Ebur128Fields = { fields: Partial<ProgramLoudness>; missing: (keyof ProgramLoudness)[] };

/** 解析 ebur128 的 Summary 段：I/LRA/Peak 三项必须都是有限数；-inf 表示没有可测峰值，按缺失处理。 */
function ebur128Fields(output: string): Ebur128Fields {
  const values: Record<keyof ProgramLoudness, string | undefined> = {
    integratedLufs: /^\s*I:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*LUFS/m.exec(output)?.[1],
    lra: /^\s*LRA:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*LU/m.exec(output)?.[1],
    truePeakDbfs: /^\s*Peak:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dBFS/m.exec(output)?.[1],
  };
  const fields: Partial<ProgramLoudness> = {};
  const missing: (keyof ProgramLoudness)[] = [];
  for (const key of ["integratedLufs", "lra", "truePeakDbfs"] as const) {
    const value = finiteNumber(values[key]);
    if (value === undefined) missing.push(key);
    else fields[key] = value;
  }
  return { fields, missing };
}

/** 解析 ebur128 Summary；三项缺一即返回 undefined（半截/静音的 -inf 输出不能被当成完整测量）。 */
export function parseEbur128Summary(output: string): ProgramLoudness | undefined {
  const { fields, missing } = ebur128Fields(output);
  return missing.length ? undefined : fields as ProgramLoudness;
}

/** 解析 loudnorm print_format=json 的 input_* 字段；解析不到完整三项时返回 undefined。 */
export function parseLoudnormJson(output: string): ProgramLoudness | undefined {
  const integrated = finiteNumber(/^\s*"input_i"\s*:\s*"([^"]+)"/m.exec(output)?.[1]);
  const truePeak = finiteNumber(/^\s*"input_tp"\s*:\s*"([^"]+)"/m.exec(output)?.[1]);
  const lra = finiteNumber(/^\s*"input_lra"\s*:\s*"([^"]+)"/m.exec(output)?.[1]);
  if (integrated === undefined || truePeak === undefined || lra === undefined) return undefined;
  return { integratedLufs: integrated, lra, truePeakDbfs: truePeak };
}

function failureDetail(stderr: string, exitCode: number) {
  const line = stderr.split("\n").map(item => item.trim()).find(Boolean);
  return `FFmpeg 退出码 ${exitCode}${line ? `：${line.slice(0, 300)}` : ""}`;
}

/** 按退出码/超时/输出分类测量结果：非零退出、超时、空输出都只能是 unknown。 */
export function loudnessMeasurement(input: { exitCode: number; stderr: string; timedOut?: boolean; durationSeconds?: number }): LoudnessMeasurement {
  if (input.timedOut) return { status: "unknown", detail: "FFmpeg 响度分析超时，未得到完整测量" };
  if (input.exitCode !== 0) {
    const detail = /matches no streams|does not contain any stream|No such stream/i.test(input.stderr)
      ? "成片没有可测量的音频流（或音频流无法解码）"
      : failureDetail(input.stderr, input.exitCode);
    return { status: "unknown", detail };
  }
  const loudness = parseEbur128Summary(input.stderr) ?? parseLoudnormJson(input.stderr);
  if (!loudness) {
    const { missing } = ebur128Fields(input.stderr);
    return {
      status: "unknown",
      detail: missing.length
        ? `FFmpeg 响度摘要缺少 ${missing.join("/")}（输出不完整或包含 -inf，不能当作完整测量）`
        : "FFmpeg 没有输出可解析的 EBU R128 响度摘要",
    };
  }
  return {
    status: "ok",
    loudness,
    ...(input.durationSeconds && input.durationSeconds > 0 ? { analyzedSeconds: input.durationSeconds } : {}),
  };
}

async function ffmpegExecutable() {
  const { tools } = await getStatus();
  if (!tools.ffmpeg.path || tools.ffmpeg.error) return undefined;
  return tools.ffmpeg.path;
}

/**
 * 对成片音轨做 EBU R128 测量（ebur128=peak=true，失败时回退解析 loudnorm JSON）。
 * - 只分析第一条音频流；没有音轨返回 unknown（不是 0 LUFS）。
 * - 时长上限：durationSeconds 超过 maxDurationSeconds 直接 unknown，不截断后冒充整片响度。
 * - 超时：timeoutMs 到点 SIGKILL，返回 unknown；signal 取消时抛 AbortError。
 */
export async function measureProgramLoudness(input: {
  cwd: string;
  outputPath: string;
  durationSeconds?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxDurationSeconds?: number;
  /** 便于测试/复用：注入 FFmpeg 可执行文件路径。 */
  ffmpegPath?: string;
}): Promise<LoudnessMeasurement> {
  const { signal } = input;
  signal?.throwIfAborted();
  const maxDurationSeconds = input.maxDurationSeconds ?? defaultMaxLoudnessSeconds;
  const timeoutMs = input.timeoutMs ?? defaultLoudnessTimeoutMs;
  if (input.durationSeconds !== undefined && input.durationSeconds > maxDurationSeconds) {
    return {
      status: "unknown",
      detail: `成片时长 ${input.durationSeconds.toFixed(1)}s 超过响度分析上限 ${maxDurationSeconds}s；不能只用前段推断整片响度`,
    };
  }
  const ffmpeg = input.ffmpegPath ?? await ffmpegExecutable();
  if (!ffmpeg) return { status: "unknown", detail: "当前环境没有可用的 FFmpeg，无法测量成片响度" };
  const file = workspaceFile(input.cwd, input.outputPath);
  const child = Bun.spawn([
    ffmpeg, "-hide_banner", "-nostats", "-nostdin", "-v", "info",
    "-i", file, "-map", "0:a:0",
    "-af", "ebur128=peak=true:framelog=quiet",
    // ACT: 只有拿到真实时长并已确认在上限内才整片分析；时长未知时不做截断，超时由 timeoutMs 兜底。
    ...(input.durationSeconds !== undefined ? ["-t", String(maxDurationSeconds)] : []),
    "-f", "null", "-",
  ], { stdout: "ignore", stderr: "pipe", stdin: "ignore", signal });
  // ACT: 用独立计时器区分“分析超时”和“FFmpeg 已执行但文件/音轨有问题”；超时必须按 unknown 返回。
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
  let stderr: string;
  let exitCode: number;
  try {
    [stderr, exitCode] = await Promise.all([new Response(child.stderr as ReadableStream<Uint8Array>).text(), child.exited]);
  } finally {
    clearTimeout(timer);
  }
  signal?.throwIfAborted();
  return loudnessMeasurement({ exitCode, stderr, timedOut, ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}) });
}