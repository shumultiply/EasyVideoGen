import { alignCaptionSegments, toCaptionTextClips } from "@easyvideogen/node-shared/captionSegments";
import { setTrackValue } from "@easyvideogen/node-shared/keyframeTrack";
import { existsSync, mkdtemp, readFile, readdir, rm } from "@easyvideogen/file";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { clipSpeed, clipText, mediaTimeToSeconds, type Timeline, type TimelineClip } from "@easyvideogen/node-shared/timeline";
import conf from "@/utils/conf";
import { readTimelineSnapshot } from "./timelineSnapshot";

/**
 * 带时码语音转写（ASR）提供方注册表与内置实现。
 *
 * 服务端默认转写链路：优先本机 Whisper 命令行，失败或不可用时回退到“画布已有字幕”。
 * 转写失败必须给出可读错误，不能返回空文本让调用方误以为“没有台词”。
 */

export interface TranscriptSegment {
  startSeconds: number;
  endSeconds: number;
  text: string;
  confidence?: number;
}

export interface TranscriptResult {
  providerId: string;
  language?: string;
  segments: TranscriptSegment[];
  text: string;
}

/** 单次转写请求；`canvasPath` 供时间轴字幕转写定位已保存的字幕。 */
export interface TranscriptRequest {
  cwd: string;
  mediaPath: string;
  language?: string;
  signal?: AbortSignal;
  canvasPath?: string;
}

export interface TranscriptProvider {
  id: string;
  label: string;
  available(): Promise<boolean>;
  transcribe(input: TranscriptRequest): Promise<TranscriptResult>;
}

export type TranscriptErrorCode = "ASR_UNAVAILABLE" | "ASR_TIMEOUT" | "ASR_FAILED" | "ASR_EMPTY";

export interface TranscriptAttempt {
  providerId: string;
  code?: TranscriptErrorCode;
  message: string;
}

/** 转写失败的结构化错误；`code` 稳定、message 面向用户中文。 */
export class TranscriptError extends Error {
  readonly status: number;
  readonly data: { code: TranscriptErrorCode; attempts?: TranscriptAttempt[] };

  constructor(readonly code: TranscriptErrorCode, message: string, attempts?: TranscriptAttempt[]) {
    super(message);
    this.name = "TranscriptError";
    this.status = code === "ASR_UNAVAILABLE" ? 503 : code === "ASR_TIMEOUT" ? 504 : 422;
    this.data = { code, ...(attempts?.length ? { attempts } : {}) };
  }
}

/** 多提供方回退结果；`fallback=true` 表示前面的来源不可用或失败过。 */
export interface TranscriptLookupResult extends TranscriptResult {
  fallback: boolean;
  attempts: TranscriptAttempt[];
}

export interface TranscriptOptions {
  /** 指定提供方；指定后不再回退，不可用直接报错。 */
  providerId?: string;
  language?: string;
  canvasPath?: string;
  signal?: AbortSignal;
}

const providers = new Map<string, TranscriptProvider>();
const priorityEnvironmentVariable = "EASYVIDEOGEN_ASR_PROVIDERS";

// ACT: ASR 配置统一从 settings.asr 读；显式环境变量在各自的解析函数里优先。
function asrSetting(key: string): unknown {
  const settings = conf.get("settings", {}) as Record<string, unknown>;
  const asr = settings.asr;
  return asr && typeof asr === "object" && !Array.isArray(asr) ? (asr as Record<string, unknown>)[key] : undefined;
}

function configuredProviderPriority(): string[] {
  const fromEnvironment = (process.env[priorityEnvironmentVariable] ?? "").split(",").map(item => item.trim()).filter(Boolean);
  if (fromEnvironment.length) return fromEnvironment;
  const configured = asrSetting("providerPriority");
  return Array.isArray(configured) ? configured.filter((item): item is string => typeof item === "string" && !!item.trim()).map(item => item.trim()) : [];
}

export function registerTranscriptProvider(provider: TranscriptProvider) {
  if (!provider.id.trim()) throw new Error("转写提供方必须有 id");
  providers.set(provider.id, provider);
}

/** 注销提供方（插件卸载/测试清理）；返回是否确有该提供方。 */
export function unregisterTranscriptProvider(id: string): boolean {
  return providers.delete(id);
}

export function listTranscriptProviders(): TranscriptProvider[] {
  return [...providers.values()];
}

function orderedProviders(): TranscriptProvider[] {
  const ordered: TranscriptProvider[] = [];
  const seen = new Set<string>();
  for (const id of configuredProviderPriority()) {
    const provider = providers.get(id);
    if (provider && !seen.has(provider.id)) {
      ordered.push(provider);
      seen.add(provider.id);
    }
  }
  for (const provider of providers.values()) if (!seen.has(provider.id)) ordered.push(provider);
  return ordered;
}

async function isAvailable(provider: TranscriptProvider) {
  try {
    return await provider.available();
  } catch {
    return false;
  }
}

export interface TranscriptProviderStatus {
  id: string;
  label: string;
  available: boolean;
}

/** 按当前优先级汇总提供方可用性；设置页用它说明“为什么现在不能转写”。 */
export async function transcriptProviderStatuses(): Promise<TranscriptProviderStatus[]> {
  return Promise.all(orderedProviders().map(async provider => ({
    id: provider.id,
    label: provider.label || provider.id,
    available: await isAvailable(provider),
  })));
}

/** 按 id 或默认优先级解析可用提供方；不可用时抛出结构化错误，不会静默返回空文本。 */
export async function resolveTranscriptProvider(id?: string): Promise<TranscriptProvider> {
  const requested = id?.trim();
  if (requested) {
    const provider = providers.get(requested);
    if (!provider) throw new TranscriptError("ASR_UNAVAILABLE", `没有名为 ${requested} 的转写服务；可用服务：${listTranscriptProviders().map(item => item.id).join("、") || "无"}`);
    if (!(await isAvailable(provider))) throw new TranscriptError("ASR_UNAVAILABLE", `${provider.label || provider.id} 当前不可用：请安装 Whisper，或在设置页检查可执行文件与模型路径后重试`);
    return provider;
  }
  for (const provider of orderedProviders()) {
    if (await isAvailable(provider)) return provider;
  }
  throw new TranscriptError("ASR_UNAVAILABLE", "当前没有可用的语音转写服务：请安装 Whisper 并在设置页填写可执行文件与模型路径，或改用画布上已有的字幕");
}

function workspacePath(cwd: string, path: string) {
  const normalized = path.replaceAll("\\", "/");
  if (!normalized || isAbsolute(path) || /^[a-z][a-z\d+.-]*:/i.test(path) || normalized.split("/").some(part => part === "..")) {
    throw new TranscriptError("ASR_FAILED", `媒体路径必须是工作区相对路径：${path}`);
  }
  return resolve(cwd, normalized);
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function clockSeconds(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const matched = /^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(value.trim());
  if (!matched) return undefined;
  return Number(matched[1]) * 3600 + Number(matched[2]) * 60 + Number(matched[3]) + Number(matched[4].padEnd(3, "0")) / 1000;
}

function segment(startSeconds: number | undefined, endSeconds: number | undefined, text: unknown, confidence?: number): TranscriptSegment | undefined {
  if (startSeconds === undefined || endSeconds === undefined || !Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) return undefined;
  if (startSeconds < 0 || endSeconds <= startSeconds) return undefined;
  if (typeof text !== "string" || !text.trim()) return undefined;
  return {
    startSeconds,
    endSeconds,
    text: text.trim(),
    ...(confidence !== undefined && Number.isFinite(confidence) ? { confidence } : {}),
  };
}

/** 解析 whisper.cpp（transcription + offsets/timestamps）与 openai-whisper（segments + start/end）的 JSON。 */
export function parseWhisperJson(value: unknown): { segments: TranscriptSegment[]; language?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TranscriptError("ASR_FAILED", "Whisper 输出不是合法的 JSON 对象");
  const record = value as {
    segments?: unknown;
    transcription?: unknown;
    language?: unknown;
    result?: { language?: unknown };
  };
  const segments: TranscriptSegment[] = [];
  if (Array.isArray(record.segments)) {
    for (const item of record.segments) {
      if (!item || typeof item !== "object") continue;
      const entry = item as { start?: unknown; end?: unknown; text?: unknown; avg_logprob?: unknown };
      const confidence = typeof entry.avg_logprob === "number" ? Math.exp(entry.avg_logprob) : undefined;
      const parsed = segment(finiteNumber(entry.start), finiteNumber(entry.end), entry.text, confidence);
      if (parsed) segments.push(parsed);
    }
  } else if (Array.isArray(record.transcription)) {
    for (const item of record.transcription) {
      if (!item || typeof item !== "object") continue;
      const entry = item as { offsets?: { from?: unknown; to?: unknown }; timestamps?: { from?: unknown; to?: unknown }; text?: unknown };
      const from = finiteNumber(entry.offsets?.from);
      const to = finiteNumber(entry.offsets?.to);
      // whisper.cpp 的 offsets 单位是毫秒；缺失时回退到 HH:MM:SS,mmm 时间戳。
      const parsed = from !== undefined && to !== undefined
        ? segment(from / 1000, to / 1000, entry.text)
        : segment(clockSeconds(entry.timestamps?.from), clockSeconds(entry.timestamps?.to), entry.text);
      if (parsed) segments.push(parsed);
    }
  } else {
    throw new TranscriptError("ASR_FAILED", "Whisper 输出缺少带时码的转写段（需要 segments 或 transcription）");
  }
  const language = typeof record.language === "string" && record.language.trim()
    ? record.language.trim()
    : typeof record.result?.language === "string" && record.result.language.trim() ? record.result.language.trim() : undefined;
  return { segments, ...(language ? { language } : {}) };
}

/** 解析 SRT 字幕文本；时间行格式 `HH:MM:SS,mmm --> HH:MM:SS,mmm`。 */
export function parseSrt(text: string): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  for (const block of text.replaceAll("\r\n", "\n").split(/\n{2,}/)) {
    const lines = block.split("\n").map(line => line.trim()).filter(Boolean);
    const timeIndex = lines.findIndex(line => line.includes("-->"));
    if (timeIndex < 0) continue;
    const [from, to] = lines[timeIndex].split("-->").map(item => item.trim().split(/\s+/)[0]);
    const parsed = segment(clockSeconds(from), clockSeconds(to), lines.slice(timeIndex + 1).join("\n"));
    if (parsed) segments.push(parsed);
  }
  return segments;
}

function joinTranscriptText(segments: TranscriptSegment[]) {
  return segments.map(item => item.text).join("\n");
}

function whisperExecutable(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!trimmed.includes("/") && !trimmed.includes("\\")) return Bun.which(trimmed) ?? undefined;
  return existsSync(trimmed) ? resolve(trimmed) : undefined;
}

// ACT: 显式配置的 Whisper 路径找不到时判不可用，不回退 PATH：用户填错路径要能立刻看到，而不是被别的二进制掩盖。
function configuredWhisperBin(): string | undefined {
  const fromEnvironment = (process.env.WHISPER_BIN ?? "").trim();
  if (fromEnvironment) return fromEnvironment;
  const fromSettings = asrSetting("whisperBin");
  return typeof fromSettings === "string" && fromSettings.trim() ? fromSettings.trim() : undefined;
}

/** 解析 Whisper 命令行：环境变量 > settings.asr.whisperBin > PATH（whisper-cli、whisper）。 */
export function resolveWhisperCli(): { bin: string; mode: "cpp" | "openai" } | undefined {
  const configured = configuredWhisperBin();
  if (configured) {
    const bin = whisperExecutable(configured);
    if (!bin) return undefined;
    // openai-whisper 的可执行文件名是 whisper；其他（whisper-cli/main）按 whisper.cpp 参数约定调用。
    return { bin, mode: basename(bin).toLowerCase() === "whisper" ? "openai" : "cpp" };
  }
  const cpp = Bun.which("whisper-cli");
  if (cpp) return { bin: cpp, mode: "cpp" };
  const openai = Bun.which("whisper");
  return openai ? { bin: openai, mode: "openai" } : undefined;
}

/** 解析 Whisper 模型：环境变量 > settings.asr.whisperModel。 */
export function whisperModel(): string | undefined {
  const configured = (process.env.WHISPER_MODEL ?? "").trim();
  if (configured) return configured;
  const fromSettings = asrSetting("whisperModel");
  return typeof fromSettings === "string" && fromSettings.trim() ? fromSettings.trim() : undefined;
}

/** 当前生效的 Whisper 配置（已解析的可执行文件与模型，不是密钥）；供设置页回显可用性。 */
export function whisperConfiguration(): { whisperBin: string | null; whisperModel: string | null } {
  return { whisperBin: resolveWhisperCli()?.bin ?? null, whisperModel: whisperModel() ?? null };
}

function whisperTimeoutMs() {
  const configured = Number(process.env.WHISPER_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 30 * 60_000) : 300_000;
}

function whisperArgs(cli: { bin: string; mode: "cpp" | "openai" }, input: { media: string; model: string; language?: string; directory: string }) {
  const language = input.language?.trim();
  if (cli.mode === "openai") {
    return [
      cli.bin, input.media, "--model", input.model, "--output_format", "json", "--output_dir", input.directory,
      ...(language ? ["--language", language] : []),
    ];
  }
  return [
    cli.bin, "-m", input.model, "-f", input.media, "-oj", "-of", join(input.directory, "transcript"),
    ...(language ? ["-l", language] : []),
  ];
}

// ACT: Whisper 各版本输出位置不同（whisper.cpp 由 -of 决定，openai-whisper 由 --output_dir 决定），
// 统一扫描临时目录里的 JSON/SRT，避免依赖某一种命名。
async function readWhisperOutput(directory: string): Promise<{ segments: TranscriptSegment[]; language?: string }> {
  const names = (await readdir(directory)).filter(name => !name.startsWith("."));
  const jsonName = names.find(name => name.toLowerCase().endsWith(".json"));
  if (jsonName) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(directory, jsonName), "utf8"));
    } catch {
      throw new TranscriptError("ASR_FAILED", "Whisper 的输出文件无法解析为 JSON");
    }
    const result = parseWhisperJson(parsed);
    if (!result.segments.length) throw new TranscriptError("ASR_EMPTY", "Whisper 没有识别出可用文本");
    return result;
  }
  const srtName = names.find(name => name.toLowerCase().endsWith(".srt"));
  if (srtName) {
    const segments = parseSrt(await readFile(join(directory, srtName), "utf8"));
    if (!segments.length) throw new TranscriptError("ASR_EMPTY", "Whisper 没有识别出可用文本");
    return { segments };
  }
  throw new TranscriptError("ASR_FAILED", "Whisper 没有生成可解析的转写结果（需要 JSON 或 SRT 输出）");
}

export const whisperCliProvider: TranscriptProvider = {
  id: "whisperCli",
  label: "Whisper 命令行",
  async available() {
    const cli = resolveWhisperCli();
    if (!cli) return false;
    const model = whisperModel();
    if (!model) return false;
    // openai-whisper 的模型可以只是名称（small/medium），不必是本机文件。
    return cli.mode === "openai" ? true : existsSync(model);
  },
  async transcribe(input) {
    input.signal?.throwIfAborted();
    const cli = resolveWhisperCli();
    if (!cli) throw new TranscriptError("ASR_UNAVAILABLE", "没有找到 Whisper 可执行文件：请安装 Whisper，或在设置页填写可执行文件路径后重试");
    const model = whisperModel();
    if (!model) throw new TranscriptError("ASR_UNAVAILABLE", "没有配置 Whisper 模型：请在设置页选择模型文件（或设置环境变量 WHISPER_MODEL）后重试");
    if (cli.mode !== "openai" && !existsSync(model)) throw new TranscriptError("ASR_UNAVAILABLE", `Whisper 模型文件不存在：${model}。请在设置页重新选择模型文件`);
    const media = workspacePath(input.cwd, input.mediaPath);
    if (!existsSync(media)) throw new TranscriptError("ASR_FAILED", `媒体文件不存在：${input.mediaPath}`);
    const directory = await mkdtemp(join(tmpdir(), "easyvideogen-transcript-"));
    const timeoutMs = whisperTimeoutMs();
    let timedOut = false;
    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn(whisperArgs(cli, { media, model, directory, ...(input.language ? { language: input.language } : {}) }), {
        stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, signal: input.signal,
      });
    } catch (error) {
      input.signal?.throwIfAborted();
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw new TranscriptError("ASR_FAILED", `Whisper 启动失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    try {
      const [, stderr, code] = await Promise.all([
        new Response(child.stdout as ReadableStream<Uint8Array>).text(),
        new Response(child.stderr as ReadableStream<Uint8Array>).text(),
        child.exited,
      ]);
      input.signal?.throwIfAborted();
      if (timedOut) throw new TranscriptError("ASR_TIMEOUT", `Whisper 转写超时（超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`);
      if (code !== 0) {
        const detail = stderr.split("\n").map(line => line.trim()).find(Boolean);
        throw new TranscriptError("ASR_FAILED", `Whisper 退出码 ${code}${detail ? `：${detail.slice(0, 300)}` : ""}`);
      }
      const output = await readWhisperOutput(directory);
      input.signal?.throwIfAborted();
      return {
        providerId: whisperCliProvider.id,
        segments: output.segments,
        text: joinTranscriptText(output.segments),
        ...(output.language ? { language: output.language } : {}),
      };
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof TranscriptError) throw error;
      throw new TranscriptError("ASR_FAILED", `Whisper 转写失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  },
};

// ACT: 时间轴字幕只按画布取文案，不能从媒体反推画布；调用方需显式给 canvasPath。
function timelineTextSegments(timeline: Timeline): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  for (const track of timeline.tracks) {
    if (track.kind !== "text" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const text = clipText(clip).trim();
      if (!text) continue;
      const startSeconds = mediaTimeToSeconds(clip.start);
      const endSeconds = startSeconds + mediaTimeToSeconds(clip.duration);
      if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || endSeconds <= startSeconds) continue;
      segments.push({ startSeconds, endSeconds, text });
    }
  }
  return segments.sort((left, right) => left.startSeconds - right.startSeconds || left.endSeconds - right.endSeconds);
}

/** 从时间轴文字片段生成带时码转写；导出供测试与复用。 */
export function timelineTranscriptSegments(timeline: Timeline): TranscriptSegment[] {
  return timelineTextSegments(timeline);
}

/** 片段级转写：`segments` 已是时间轴时间，并保留片段在时间轴上的 tick 窗口便于排查。 */
export interface ClipTranscriptWindow {
  segments: TranscriptSegment[];
  text: string;
  clipWindow: { startTicks: number; endTicks: number };
}

/**
 * 源转写按片段源窗口裁剪并变速，时间轴字幕直接按片段时间轴窗口裁剪。
 * 与片段窗口没有交集的段落直接丢弃；窗口内没有台词时返回空 segments，不编造文本。
 */
export function mapTranscriptToClipWindow(
  segments: readonly TranscriptSegment[],
  clip: Pick<TimelineClip, "start" | "duration" | "trimIn" | "trimOut" | "speed">,
  timeBasis: "source" | "timeline" = "source",
): ClipTranscriptWindow {
  const startSeconds = mediaTimeToSeconds(clip.start);
  const trimInSeconds = timeBasis === "timeline" ? startSeconds : mediaTimeToSeconds(clip.trimIn);
  const trimOutSeconds = timeBasis === "timeline" ? startSeconds + mediaTimeToSeconds(clip.duration) : mediaTimeToSeconds(clip.trimOut);
  const speed = timeBasis === "timeline" ? 1 : clipSpeed(clip);
  const mapped: TranscriptSegment[] = [];
  for (const segment of segments) {
    const from = Math.max(segment.startSeconds, trimInSeconds);
    const to = Math.min(segment.endSeconds, trimOutSeconds);
    if (!(to > from)) continue;
    mapped.push({
      startSeconds: startSeconds + (from - trimInSeconds) / speed,
      endSeconds: startSeconds + (to - trimInSeconds) / speed,
      text: segment.text,
      ...(segment.confidence !== undefined ? { confidence: segment.confidence } : {}),
    });
  }
  return {
    segments: mapped,
    text: mapped.map(item => item.text).join("\n"),
    clipWindow: { startTicks: clip.start.ticks, endTicks: clip.start.ticks + clip.duration.ticks },
  };
}

export const timelineSubtitleProvider: TranscriptProvider = {
  id: "timelineSubtitle",
  label: "画布字幕",
  async available() {
    return true;
  },
  async transcribe(input) {
    input.signal?.throwIfAborted();
    const canvasPath = input.canvasPath?.trim();
    if (!canvasPath) throw new TranscriptError("ASR_FAILED", "从画布字幕提取转写需要提供画布路径");
    let snapshot;
    try {
      snapshot = await readTimelineSnapshot(input.cwd, canvasPath);
    } catch (error) {
      input.signal?.throwIfAborted();
      throw new TranscriptError("ASR_FAILED", `读取画布时间轴失败：${error instanceof Error ? error.message : String(error)}`);
    }
    input.signal?.throwIfAborted();
    if (snapshot.status !== "loaded") throw new TranscriptError("ASR_EMPTY", "画布还没有可读的已保存时间轴，没有字幕可以提取");
    const segments = timelineTextSegments(snapshot.timeline);
    if (!segments.length) throw new TranscriptError("ASR_EMPTY", "画布时间轴上没有可用的字幕文本");
    return { providerId: timelineSubtitleProvider.id, segments, text: joinTranscriptText(segments) };
  },
};

registerTranscriptProvider(whisperCliProvider);
registerTranscriptProvider(timelineSubtitleProvider);

/**
 * 按优先级转写媒体，失败逐级回退；全部不可用时抛出结构化错误，绝不返回空文本。
 * `fallback=true` 表示最终结果来自备用来源（前面的提供方不可用或失败）。
 */
export async function getTranscriptForMedia(cwd: string, mediaPath: string, options: TranscriptOptions = {}): Promise<TranscriptLookupResult> {
  if (!cwd?.trim()) throw new TranscriptError("ASR_FAILED", "缺少工作区目录，无法转写");
  if (!mediaPath?.trim()) throw new TranscriptError("ASR_FAILED", "缺少媒体路径，无法转写");
  options.signal?.throwIfAborted();
  const candidates = options.providerId
    ? [await resolveTranscriptProvider(options.providerId)]
    : orderedProviders();
  const attempts: TranscriptAttempt[] = [];
  for (const provider of candidates) {
    options.signal?.throwIfAborted();
    const label = provider.label || provider.id;
    try {
      if (!(await isAvailable(provider))) {
        attempts.push({ providerId: provider.id, code: "ASR_UNAVAILABLE", message: `${label} 当前不可用` });
        continue;
      }
      options.signal?.throwIfAborted();
      const result = await provider.transcribe({
        cwd,
        mediaPath,
        ...(options.language ? { language: options.language } : {}),
        ...(options.canvasPath ? { canvasPath: options.canvasPath } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!result.segments.length || !result.text.trim()) {
        attempts.push({ providerId: provider.id, code: "ASR_EMPTY", message: `${label} 没有返回可用的转写文本` });
        continue;
      }
      return { ...result, providerId: provider.id, fallback: attempts.length > 0, attempts };
    } catch (error) {
      options.signal?.throwIfAborted();
      const failure = error instanceof TranscriptError
        ? error
        : new TranscriptError("ASR_FAILED", error instanceof Error ? error.message : String(error));
      attempts.push({ providerId: provider.id, code: failure.code, message: failure.message });
    }
  }
  throw new TranscriptError(
    "ASR_UNAVAILABLE",
    `当前没有可用的转写来源${attempts.length ? `：${attempts.map(item => item.message).join("；")}` : ""}。请安装 Whisper 并在设置页填写可执行文件与模型路径后重试，或改用画布上已有的字幕`,
    attempts,
  );
}

/**
 * 字幕跟随片段 + 词级时间：把转写段落对齐成可编辑文字片段候选。
 * ACT: 起止单调且无负值；非法段落整批拒绝，不落半份字幕。
 */
export function alignTranscriptToCaptionClips(result: Pick<TranscriptResult, "segments" | "language">) {
  const aligned = alignCaptionSegments(result.segments.map(segment => ({
    text: segment.text,
    startSeconds: segment.startSeconds,
    endSeconds: segment.endSeconds,
  })));
  if (!aligned.ok) return { ok: false as const, issues: aligned.issues, clips: [] };
  return { ok: true as const, language: result.language, clips: toCaptionTextClips(aligned.segments) };
}

// ACT: 字幕/属性关键帧统一从这里改动：同一属性同时间只保留一帧，X/Y 互不影响。
export { setTrackValue };
