import { withFileAccess } from "@easyvideogen/file";
import {
  FRAME_RATE_30,
  mediaTimeToSeconds,
  type FrameRate,
  type TimelineClip,
  type TimelineEditCommand,
  type TimelinePureEditName,
  type TimelineSuggestion,
} from "@easyvideogen/node-shared/timeline";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { parseSilenceOutput } from "./qualitySignals";

/**
 * 把静音/场景检测结果转成保守的时间轴修改建议。
 *
 * - 检测只读：FFmpeg 只解码到 null，不写工作区文件；建议只描述“想改什么”，本模块不落盘、不删除任何内容。
 * - 命令只用共享纯编辑白名单（updateClipTrim / splitClipAt），由调用方交给 planTimelineEdits 或建议信封
 *   统一校验、预览与提交，这里不复制落位/裁剪/切分规则。
 * - 检测失败、无音轨/视频轨、超时都抛结构化错误；只有“检测成功但没有可操作结果”才返回空建议加说明。
 * - ACT: 本模块只处理 1× 片段：源时间与时间轴 tick 按 1× 映射。片段时长与源窗口不一致（带变速）时
 *   直接拒绝，不猜换算；支持变速后应按 speed 映射再生成建议。
 */

export class AnalysisSuggestionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly data?: Record<string, unknown>;

  constructor(message: string, code: string, status: number, data?: Record<string, unknown>) {
    super(message);
    this.name = "AnalysisSuggestionError";
    this.code = code;
    this.status = status;
    if (data) this.data = { code, ...data };
  }
}

function failure(message: string, code: string, status: number, data?: Record<string, unknown>) {
  return new AnalysisSuggestionError(message, code, status, data);
}

/** 命令名由共享纯编辑白名单的类型兜住，拼错或不在白名单内会在 typecheck 阶段失败。 */
function editCommand(name: TimelinePureEditName, args: Record<string, unknown>): TimelineEditCommand {
  return { name, args };
}

export const defaultSilenceNoiseDb = -35;
export const defaultSilenceMinSeconds = 0.5;
export const defaultSceneThreshold = 0.3;
export const defaultAnalysisTimeoutMs = 60_000;

/** 首尾静音容差：检测到的静音起点/终点与片段源窗口边界差在容差内才算“贴边静音”。 */
const boundaryToleranceSeconds = 0.05;
/** 可操作的最短静音：更短的裁剪/切分不值得让用户确认，也不值得改一个编辑点。 */
const minimumActionableSeconds = 0.1;
/** 裁剪后片段至少保留的时长，避免建议把片段剪到接近 0 长度。 */
const minimumRemainingSeconds = 0.2;

type DetectionKind = "silence" | "scene";

type AnalysisKindLabel = "静音" | "场景";

const analysisKindLabel: Record<DetectionKind, AnalysisKindLabel> = { silence: "静音", scene: "场景" };

/** 建议草案：commands/title/summary/warnings 与 TimelineSuggestion 同口径，id/基线由服务端签发。 */
export type AnalysisSuggestionDraft = Pick<TimelineSuggestion, "commands" | "title" | "summary" | "warnings"> & {
  /** 预计时间轴总时长变化（tick）；负数表示变短，切分建议为 0。 */
  estimatedDurationDeltaTicks: number;
};

export interface AnalysisSuggestionResult {
  mediaPath: string;
  clipId: string;
  trackId: string;
  suggestions: AnalysisSuggestionDraft[];
  /** 没有生成建议时的说明（阈值、跳过原因等），不是错误。 */
  notes: string[];
}

export interface SourceSilenceSegment {
  startSeconds: number;
  endSeconds: number;
}

export interface TimelineSilenceSegment {
  startTicks: number;
  endTicks: number;
}

export interface SilenceSuggestionInput {
  cwd: string;
  mediaPath: string;
  clip: TimelineClip;
  trackId: string;
  noiseDb?: number;
  minSeconds?: number;
  /** 时间轴帧率；省略时按 30fps 取整（createEmptyTimeline 的默认帧率），调用方应传 timeline.fps。 */
  fps?: FrameRate;
  signal?: AbortSignal;
  /** 检测超时（毫秒，默认 60000）；素材越长解码越久，调用方可按素材时长放宽。 */
  timeoutMs?: number;
}

export interface SilenceSuggestionsResult extends AnalysisSuggestionResult {
  noiseDb: number;
  minSeconds: number;
  /** 源媒体时间轴上的静音区间（秒），未经片段窗口裁剪。 */
  silences: SourceSilenceSegment[];
  /** 映射到时间轴、已裁剪到片段源窗口内的静音区间（tick）。 */
  timelineSilences: TimelineSilenceSegment[];
}

export interface SceneCutSuggestionInput {
  cwd: string;
  mediaPath: string;
  clip: TimelineClip;
  trackId: string;
  threshold?: number;
  /** 时间轴帧率；省略时按 30fps 取整（createEmptyTimeline 的默认帧率），调用方应传 timeline.fps。 */
  fps?: FrameRate;
  signal?: AbortSignal;
  /** 检测超时（毫秒，默认 60000）；场景检测要解码整段视频，调用方可按素材时长放宽。 */
  timeoutMs?: number;
}

export interface SceneCutSuggestionsResult extends AnalysisSuggestionResult {
  threshold: number;
  /** 源媒体时间轴上的场景切换点（秒，来自 showinfo 的 pts_time）。 */
  sceneTimes: number[];
  /** 映射到时间轴、落在片段内部并按帧取整的切点（tick）。 */
  cutTicks: number[];
}

function formatSeconds(seconds: number) {
  return `${(Math.round(seconds * 100) / 100).toFixed(2)}s`;
}

function rangeInput(value: number | undefined, fallback: number, min: number, max: number, label: string) {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved) || resolved < min || resolved > max) {
    throw failure(`${label}必须在 ${min} 到 ${max} 之间（当前 ${String(value)}）`, "ANALYSIS_INPUT_INVALID", 400);
  }
  return resolved;
}

function positiveIntegerInput(value: number | undefined, fallback: number, label: string) {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw failure(`${label}必须是正整数（当前 ${String(value)}）`, "ANALYSIS_INPUT_INVALID", 400);
  }
  return resolved;
}

function assertClip(clip: TimelineClip) {
  if (!clip || typeof clip.id !== "string" || !clip.id) {
    throw failure("片段缺少合法 id，无法生成建议", "ANALYSIS_INPUT_INVALID", 400);
  }
  const times = [clip.start, clip.duration, clip.trimIn, clip.trimOut];
  if (times.some(time => !time || !Number.isSafeInteger(time.ticks) || !Number.isSafeInteger(time.timebase) || time.timebase <= 0)) {
    throw failure("片段的时间字段无效，无法生成建议", "ANALYSIS_INPUT_INVALID", 400);
  }
  if (times.some(time => time.timebase !== clip.start.timebase)) {
    throw failure("片段内时间字段的 timebase 不一致，无法生成建议", "ANALYSIS_INPUT_INVALID", 400);
  }
  if (clip.start.ticks < 0 || clip.duration.ticks <= 0 || clip.trimIn.ticks < 0 || clip.trimOut.ticks <= clip.trimIn.ticks) {
    throw failure("片段的起点/时长/源入出点不合法，无法生成建议", "ANALYSIS_INPUT_INVALID", 400);
  }
  if (clip.trimOut.ticks - clip.trimIn.ticks !== clip.duration.ticks) {
    throw failure("片段时长与源入出点不一致（片段可能带变速）；分析建议目前只按 1× 映射，请先恢复 1× 或分段后重试", "ANALYSIS_INPUT_INVALID", 400);
  }
}

function assertTrackId(trackId: string) {
  if (typeof trackId !== "string" || !trackId.trim()) {
    throw failure("轨道 id 不能为空", "ANALYSIS_INPUT_INVALID", 400);
  }
}

/**
 * 解析 showinfo 的 pts_time：与工具侧 parseSceneTimes 同一规则（去重、毫秒精度、升序）。
 * ACT: 服务端不能依赖插件包，这里只保留解析事实；阈值与剪辑决策仍由调用方决定。
 */
export function parseSceneTimesFromStderr(stderr: string): number[] {
  const times = new Set<number>();
  for (const line of stderr.split("\n")) {
    const match = /pts_time:\s*([\d.]+)/.exec(line);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value)) times.add(Math.round(value * 1000) / 1000);
  }
  return [...times].sort((left, right) => left - right);
}

function frameTicksFor(timebase: number, fps: FrameRate) {
  if (!Number.isSafeInteger(fps.numerator) || !Number.isSafeInteger(fps.denominator) || fps.numerator <= 0 || fps.denominator <= 0) {
    throw failure("时间轴帧率无效，无法按帧取整", "ANALYSIS_INPUT_INVALID", 400);
  }
  return Math.max(1, Math.round((timebase * fps.denominator) / fps.numerator));
}

function roundToFrame(ticks: number, frameTicks: number, mode: "floor" | "ceil" | "round") {
  const units = mode === "floor" ? Math.floor(ticks / frameTicks) : mode === "ceil" ? Math.ceil(ticks / frameTicks) : Math.round(ticks / frameTicks);
  return units * frameTicks;
}

/** 帧对齐取整：新入点向下、新出点向上，落在静音内侧，宁可少裁一点也不误切非静音内容。 */
function sourceTicksAt(clip: TimelineClip, seconds: number, frameTicks: number, mode: "floor" | "ceil") {
  return roundToFrame(seconds * clip.start.timebase, frameTicks, mode);
}

/** 源时间 → 时间轴绝对 tick；偏移基于片段 trimIn，按 1× 映射后再对齐帧（变速片段在上面已拒绝）。 */
function timelineTicksAt(clip: TimelineClip, seconds: number, frameTicks: number) {
  const offsetSeconds = seconds - mediaTimeToSeconds(clip.trimIn);
  return roundToFrame(clip.start.ticks + offsetSeconds * clip.start.timebase, frameTicks, "round");
}

interface DetectionRun {
  stderr: string;
  exitCode: number;
}

interface DetectionRequest {
  ffmpegPath: string;
  mediaFile: string;
  filterArgs: string[];
  signal?: AbortSignal;
  timeoutMs: number;
  kind: DetectionKind;
}

function ffmpegEnvironment() {
  // ACT: FFREPORT 会让 FFmpeg 额外写文件，检测只允许读媒体、不产生任何落盘副作用。
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "FFREPORT"));
}

/** 运行只读检测滤镜（输出到 null）：超时 SIGKILL、signal 取消、stderr 全量收集。 */
async function runDetection(request: DetectionRequest): Promise<DetectionRun> {
  const { ffmpegPath, mediaFile, filterArgs, signal, timeoutMs, kind } = request;
  signal?.throwIfAborted();
  const label = `${analysisKindLabel[kind]}检测`;
  const child = (() => {
    try {
      return Bun.spawn([
        ffmpegPath, "-hide_banner", "-nostdin", "-nostats", "-v", "info", "-protocol_whitelist", "file",
        "-i", mediaFile, ...filterArgs, "-f", "null", "-",
      ], {
        stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true, signal, env: ffmpegEnvironment(),
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw failure(
        `无法启动 FFmpeg 进行${label}，请检查 FFmpeg 配置后重试：${error instanceof Error ? error.message : String(error)}`,
        "ANALYSIS_FFMPEG_UNAVAILABLE",
        500,
      );
    }
  })();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  let stderr = "";
  let exitCode = 0;
  try {
    [stderr, exitCode] = await Promise.all([
      new Response(child.stderr as ReadableStream<Uint8Array>).text(),
      child.exited,
    ]);
  } finally {
    clearTimeout(timer);
  }
  signal?.throwIfAborted();
  if (timedOut) {
    throw failure(
      `${label}超时（${timeoutMs} 毫秒），未得到结果；请缩短素材、取消手头任务后重试`,
      "ANALYSIS_TIMEOUT",
      504,
      { timeoutMs },
    );
  }
  return { stderr, exitCode };
}

const noStreamPattern = /does not contain any stream|matches no streams|Stream specifier .* matches no streams/i;
const unreadablePattern = /No such file or directory|Invalid data found when processing input|moov atom not found|could not find codec parameters|Error opening input/i;

/** 按 FFmpeg 输出分类检测失败：无流、文件不可读都不能伪装成“检测成功但没有结果”。 */
function detectionFailure(kind: DetectionKind, run: DetectionRun): never {
  const label = `${analysisKindLabel[kind]}检测`;
  const detail = run.stderr.split("\n").map(line => line.trim()).find(line => /error|invalid|not found|no such|does not contain|matches no streams/i.test(line));
  if (noStreamPattern.test(run.stderr)) {
    if (kind === "silence") {
      throw failure("该媒体没有音频轨，无法检测静音；请改用带音轨的媒体，或先确认素材是否需要配音。", "ANALYSIS_NO_AUDIO", 422);
    }
    throw failure("该媒体没有视频轨，无法检测场景切换；请确认素材包含画面。", "ANALYSIS_NO_VIDEO", 422);
  }
  if (unreadablePattern.test(run.stderr)) {
    throw failure(`无法读取媒体文件，${label}未完成：文件可能损坏或不是支持的媒体格式`, "ANALYSIS_MEDIA_UNREADABLE", 422, { detail });
  }
  throw failure(
    `${label}失败（FFmpeg 退出码 ${run.exitCode}）${detail ? `：${detail.slice(0, 200)}` : ""}`,
    "ANALYSIS_DETECT_FAILED",
    422,
    { exitCode: run.exitCode, detail },
  );
}

interface MediaContext {
  mediaFile: string;
  ffmpegPath: string;
}

async function prepareMediaContext(cwd: string, mediaPath: string, signal?: AbortSignal): Promise<MediaContext> {
  if (typeof mediaPath !== "string" || !mediaPath.trim()) {
    throw failure("媒体路径不能为空", "ANALYSIS_INPUT_INVALID", 400);
  }
  signal?.throwIfAborted();
  // ACT: 只接受工作区相对路径；绝对路径、上级目录、符号链接与工作区外文件都由共享守卫拒绝。
  const media = await resolveWorkspacePath(cwd, mediaPath);
  signal?.throwIfAborted();
  const { ffmpeg } = await prepareWorkspaceFfmpeg(signal);
  return { mediaFile: media.path, ffmpegPath: ffmpeg };
}

interface SilenceOverlap {
  startSeconds: number;
  endSeconds: number;
}

function silenceOverlaps(clip: TimelineClip, silences: readonly SourceSilenceSegment[]): SilenceOverlap[] {
  const windowStart = mediaTimeToSeconds(clip.trimIn);
  const windowEnd = mediaTimeToSeconds(clip.trimOut);
  return silences
    .map(segment => ({ startSeconds: Math.max(segment.startSeconds, windowStart), endSeconds: Math.min(segment.endSeconds, windowEnd) }))
    .filter(overlap => overlap.endSeconds > overlap.startSeconds)
    .sort((left, right) => left.startSeconds - right.startSeconds);
}

function trimSuggestion(clip: TimelineClip, input: {
  trimInTicks: number;
  trimOutTicks: number;
  headRemovedSeconds: number;
  tailRemovedSeconds: number;
}): AnalysisSuggestionDraft {
  const { trimInTicks, trimOutTicks, headRemovedSeconds, tailRemovedSeconds } = input;
  const title = headRemovedSeconds > 0 && tailRemovedSeconds > 0
    ? `剪掉片段首尾静音（开头 ${formatSeconds(headRemovedSeconds)}，结尾 ${formatSeconds(tailRemovedSeconds)}）`
    : headRemovedSeconds > 0
      ? `剪掉片段开头静音（${formatSeconds(headRemovedSeconds)}）`
      : `剪掉片段结尾静音（${formatSeconds(tailRemovedSeconds)}）`;
  const originalTicks = clip.trimOut.ticks - clip.trimIn.ticks;
  const nextTicks = trimOutTicks - trimInTicks;
  const detected = [
    headRemovedSeconds > 0 ? `开头静音 ${formatSeconds(headRemovedSeconds)}` : "",
    tailRemovedSeconds > 0 ? `结尾静音 ${formatSeconds(tailRemovedSeconds)}` : "",
  ].filter(Boolean);
  const adjustment = headRemovedSeconds > 0 && tailRemovedSeconds > 0
    ? "把源入点、出点分别收到静音结束、开始处"
    : headRemovedSeconds > 0 ? "把源入点收到静音结束处" : "把源出点收到静音开始处";
  return {
    title,
    summary: `片段源窗口 ${formatSeconds(mediaTimeToSeconds(clip.trimIn))}–${formatSeconds(mediaTimeToSeconds(clip.trimOut))} 检测到${detected.join("、")}；建议${adjustment}，片段时长减少约 ${formatSeconds((originalTicks - nextTicks) / clip.start.timebase)}。`,
    warnings: [
      "裁剪只缩短该片段，不会带动同轨后续片段；需要合拢空隙时请另行移动片段。",
      "本条建议只改片段源入点/出点，不删除片段、不写盘；应用前请先预览。",
    ],
    commands: [editCommand("updateClipTrim", { clipId: clip.id, startTicks: clip.start.ticks, trimInTicks, trimOutTicks })],
    estimatedDurationDeltaTicks: nextTicks - originalTicks,
  };
}

/**
 * 静音检测 → 保守建议。
 *
 * - 首/尾静音：updateClipTrim 收源入点/出点（起点不变，不去动同轨其他片段）。
 * - 片段内部静音：在静音中点 splitClipAt 切一刀，是否删除静音段交给用户下一步确认，本条不删除。
 * - 无音轨、文件损坏、超时、检测输出不完整都抛结构化错误；检测成功但没有建议时返回空数组加 notes。
 */
export async function silenceSuggestionsForClip(input: SilenceSuggestionInput): Promise<SilenceSuggestionsResult> {
  const { cwd, mediaPath, clip, trackId, signal } = input;
  signal?.throwIfAborted();
  assertTrackId(trackId);
  assertClip(clip);
  const noiseDb = rangeInput(input.noiseDb, defaultSilenceNoiseDb, -80, -5, "静音阈值 noiseDb");
  const minSeconds = rangeInput(input.minSeconds, defaultSilenceMinSeconds, 0.1, 60, "最短静音时长 minSeconds");
  const timeoutMs = positiveIntegerInput(input.timeoutMs, defaultAnalysisTimeoutMs, "检测超时 timeoutMs");
  const fps = input.fps ?? FRAME_RATE_30;
  const frameTicks = frameTicksFor(clip.start.timebase, fps);
  const media = await prepareMediaContext(cwd, mediaPath, signal);

  const run = await withFileAccess(
    [media.mediaFile],
    "read",
    () => runDetection({
      ffmpegPath: media.ffmpegPath,
      mediaFile: media.mediaFile,
      filterArgs: ["-vn", "-af", `silencedetect=noise=${noiseDb}dB:d=${minSeconds}`],
      signal,
      timeoutMs,
      kind: "silence",
    }),
    signal,
  );
  if (run.exitCode !== 0) detectionFailure("silence", run);
  const parsed = parseSilenceOutput(run.stderr);
  // ACT: silencedetect 半截输出（有 silence_start 没有 silence_end）说明结果不可信，不能当成“没有静音”。
  if (parsed.status !== "ok") {
    throw failure(
      parsed.detail ?? "silencedetect 没有输出可解析的日志，静音检测结果未知；不能当成“没有静音”",
      "ANALYSIS_DETECT_FAILED",
      422,
    );
  }

  const silences = parsed.segments;
  const notes: string[] = [];
  const windowStart = mediaTimeToSeconds(clip.trimIn);
  const windowEnd = mediaTimeToSeconds(clip.trimOut);
  const overlaps = silenceOverlaps(clip, silences);
  const timelineSilences = overlaps.map(overlap => ({
    startTicks: timelineTicksAt(clip, overlap.startSeconds, frameTicks),
    endTicks: timelineTicksAt(clip, overlap.endSeconds, frameTicks),
  }));
  const result = (suggestions: AnalysisSuggestionDraft[]): SilenceSuggestionsResult => ({
    mediaPath,
    clipId: clip.id,
    trackId,
    noiseDb,
    minSeconds,
    silences: silences.map(segment => ({ startSeconds: segment.startSeconds, endSeconds: segment.endSeconds })),
    timelineSilences,
    suggestions,
    notes: [
      ...notes,
      "源时间与时间轴 tick 按 1× 映射；变速片段暂不支持生成建议。",
    ],
  });

  const first = overlaps[0];
  const last = overlaps[overlaps.length - 1];
  const head = first && first.startSeconds - windowStart <= boundaryToleranceSeconds ? first : undefined;
  const tail = last && windowEnd - last.endSeconds <= boundaryToleranceSeconds ? last : undefined;
  if (head && tail && (head === tail || head.endSeconds >= tail.startSeconds)) {
    notes.push(`片段源窗口 ${formatSeconds(windowStart)}–${formatSeconds(windowEnd)} 整段静音，裁剪会把片段剪成 0 长度；如需去掉请显式删除片段。`);
    return result([]);
  }

  const suggestions: AnalysisSuggestionDraft[] = [];
  let trimInTicks = clip.trimIn.ticks;
  let trimOutTicks = clip.trimOut.ticks;
  let headRemovedSeconds = 0;
  let tailRemovedSeconds = 0;
  if (head) {
    const removed = head.endSeconds - windowStart;
    const candidate = sourceTicksAt(clip, head.endSeconds, frameTicks, "floor");
    if (removed < minimumActionableSeconds) {
      notes.push(`开头静音只有 ${formatSeconds(removed)}，不足 ${formatSeconds(minimumActionableSeconds)}，未建议裁剪。`);
    } else if (candidate - trimInTicks < frameTicks) {
      notes.push("开头静音不足一帧，按帧取整后无法再裁，未建议裁剪。");
    } else {
      trimInTicks = candidate;
      headRemovedSeconds = removed;
    }
  }
  if (tail) {
    const removed = windowEnd - tail.startSeconds;
    const candidate = sourceTicksAt(clip, tail.startSeconds, frameTicks, "ceil");
    if (removed < minimumActionableSeconds) {
      notes.push(`结尾静音只有 ${formatSeconds(removed)}，不足 ${formatSeconds(minimumActionableSeconds)}，未建议裁剪。`);
    } else if (trimOutTicks - candidate < frameTicks) {
      notes.push("结尾静音不足一帧，按帧取整后无法再裁，未建议裁剪。");
    } else {
      trimOutTicks = candidate;
      tailRemovedSeconds = removed;
    }
  }
  if (trimInTicks !== clip.trimIn.ticks || trimOutTicks !== clip.trimOut.ticks) {
    const remainingTicks = trimOutTicks - trimInTicks;
    const minimumRemainingTicks = Math.max(frameTicks, Math.round(minimumRemainingSeconds * clip.start.timebase));
    if (remainingTicks < minimumRemainingTicks) {
      notes.push(`首尾静音合计过长，裁剪后只剩 ${formatSeconds(remainingTicks / clip.start.timebase)}，低于最短保留 ${formatSeconds(minimumRemainingTicks / clip.start.timebase)}，未生成裁剪建议。`);
    } else {
      suggestions.push(trimSuggestion(clip, { trimInTicks, trimOutTicks, headRemovedSeconds, tailRemovedSeconds }));
    }
  }

  const clipStartTicks = clip.start.ticks;
  const clipEndTicks = clipStartTicks + clip.duration.ticks;
  let splitCount = 0;
  const interior = overlaps.filter(overlap => overlap !== head && overlap !== tail);
  for (const overlap of interior) {
    const silenceSeconds = overlap.endSeconds - overlap.startSeconds;
    const midpoint = (overlap.startSeconds + overlap.endSeconds) / 2;
    const atTicks = timelineTicksAt(clip, midpoint, frameTicks);
    if (silenceSeconds < minimumActionableSeconds) {
      notes.push(`片段内部静音 ${formatSeconds(overlap.startSeconds)}–${formatSeconds(overlap.endSeconds)} 只有 ${formatSeconds(silenceSeconds)}，未生成切分建议。`);
      continue;
    }
    if (atTicks - clipStartTicks < frameTicks || clipEndTicks - atTicks < frameTicks) {
      notes.push(`静音中点 ${formatSeconds(midpoint)} 离片段边界不足一帧，无法切分。`);
      continue;
    }
    splitCount++;
    // ACT: splitClipAt 产生的新片段 id 无法在同批命令里静态引用，所以不把 removeClip 拼进建议；
    // 删除静音段由用户确认，或在切分后的时间轴上重新分析、基于新片段 id 再生成建议。
    suggestions.push({
      title: `在静音中点切分片段（时间轴 ${formatSeconds(atTicks / clip.start.timebase)}）`,
      summary: `片段源窗口内检测到 ${formatSeconds(overlap.startSeconds)}–${formatSeconds(overlap.endSeconds)} 的静音（源时间），中点是 ${formatSeconds(midpoint)}；建议在该点切分，切分后可逐段处理静音，本条不删除任何片段。`,
      warnings: [
        "切分只增加一个切口，不删除内容；删除静音所在片段需要另行确认。",
        "同一片段的多条切分建议不能合并成一批提交，请逐条应用后重新检测。",
      ],
      commands: [editCommand("splitClipAt", { clipId: clip.id, atTicks })],
      estimatedDurationDeltaTicks: 0,
    });
  }

  if (!silences.length) {
    notes.push(`未检测到满足条件的静音区间（noise=${noiseDb}dB，最短 ${formatSeconds(minSeconds)}），没有可生成的建议。`);
  } else if (!suggestions.length) {
    notes.push("检测到静音，但没有可保守应用的裁剪/切分建议。");
  }
  if (splitCount > 1) {
    notes.push(`检测到 ${splitCount} 段片段内部静音，已分别生成切分建议；同一片段的多条切分建议需要逐条应用。`);
  }
  return result(suggestions);
}

/**
 * 场景检测 → 按场景点切分的建议。
 *
 * - 场景点映射到时间轴 tick 并按帧取整；贴片段边界（不足一帧）或与已有动画关键帧重合的点直接过滤。
 * - 每条建议只 splitClipAt，不删除任何画面；切分后是否删减交给用户下一步确认。
 */
export async function sceneCutSuggestionsForClip(input: SceneCutSuggestionInput): Promise<SceneCutSuggestionsResult> {
  const { cwd, mediaPath, clip, trackId, signal } = input;
  signal?.throwIfAborted();
  assertTrackId(trackId);
  assertClip(clip);
  const threshold = rangeInput(input.threshold, defaultSceneThreshold, 0.01, 0.9, "场景阈值 threshold");
  const timeoutMs = positiveIntegerInput(input.timeoutMs, defaultAnalysisTimeoutMs, "检测超时 timeoutMs");
  const fps = input.fps ?? FRAME_RATE_30;
  const frameTicks = frameTicksFor(clip.start.timebase, fps);
  const media = await prepareMediaContext(cwd, mediaPath, signal);

  const run = await withFileAccess(
    [media.mediaFile],
    "read",
    () => runDetection({
      ffmpegPath: media.ffmpegPath,
      mediaFile: media.mediaFile,
      filterArgs: ["-an", "-vf", `select='gt(scene,${threshold})',showinfo`],
      signal,
      timeoutMs,
      kind: "scene",
    }),
    signal,
  );
  if (run.exitCode !== 0) detectionFailure("scene", run);
  if (!run.stderr.trim()) {
    throw failure("场景检测没有输出任何日志，检测结果未知；不能当成“没有场景切换”。", "ANALYSIS_DETECT_FAILED", 422);
  }

  const sceneTimes = parseSceneTimesFromStderr(run.stderr);
  const notes: string[] = [];
  const windowStart = mediaTimeToSeconds(clip.trimIn);
  const windowEnd = mediaTimeToSeconds(clip.trimOut);
  const clipStartTicks = clip.start.ticks;
  const clipEndTicks = clipStartTicks + clip.duration.ticks;
  const keyframeTicks = (clip.animations ?? [])
    .flatMap(curve => curve.keyframes.map(keyframe => clipStartTicks + keyframe.time.ticks));
  const cutTicks: number[] = [];
  const skipped = { outside: 0, boundary: 0, keyframe: 0, duplicate: 0 };
  for (const time of sceneTimes) {
    if (time < windowStart || time > windowEnd) {
      skipped.outside++;
      continue;
    }
    const atTicks = timelineTicksAt(clip, time, frameTicks);
    if (atTicks - clipStartTicks < frameTicks || clipEndTicks - atTicks < frameTicks) {
      skipped.boundary++;
      continue;
    }
    if (cutTicks.some(existing => Math.abs(existing - atTicks) < frameTicks)) {
      skipped.duplicate++;
      continue;
    }
    if (keyframeTicks.some(keyframe => Math.abs(keyframe - atTicks) < frameTicks)) {
      skipped.keyframe++;
      continue;
    }
    cutTicks.push(atTicks);
  }
  cutTicks.sort((left, right) => left - right);

  const suggestions = cutTicks.map(atTicks => ({
    title: `按场景切换点切分片段（时间轴 ${formatSeconds(atTicks / clip.start.timebase)}）`,
    summary: `片段源窗口内检测到场景切换（时间轴 ${formatSeconds(atTicks / clip.start.timebase)}）；建议在该点切分，便于分别处理前后画面。`,
    warnings: [
      "本条建议只切分，不删除任何画面；是否删减或调整任一段需要另行确认。",
      "切分后左右两段共用同一素材，时间轴总时长不变。",
    ],
    commands: [editCommand("splitClipAt", { clipId: clip.id, atTicks })],
    estimatedDurationDeltaTicks: 0,
  })) satisfies AnalysisSuggestionDraft[];

  const skippedTotal = skipped.outside + skipped.boundary + skipped.keyframe + skipped.duplicate;
  if (skippedTotal > 0) {
    const reasons = [
      skipped.outside ? `${skipped.outside} 个在片段范围外` : "",
      skipped.boundary ? `${skipped.boundary} 个贴片段边界（不足一帧）` : "",
      skipped.keyframe ? `${skipped.keyframe} 个与已有动画关键帧重合` : "",
      skipped.duplicate ? `${skipped.duplicate} 个与已有切点重复` : "",
    ].filter(Boolean);
    notes.push(`已过滤 ${skippedTotal} 个场景点：${reasons.join("、")}。`);
  }
  if (!sceneTimes.length) {
    notes.push(`未检测到场景切换点（阈值 ${threshold}），没有可生成的建议。`);
  } else if (!suggestions.length) {
    notes.push("检测到场景切换，但都落在片段边界或已有剪辑点上，没有可应用的切分建议。");
  }
  if (suggestions.length > 1) {
    notes.push(`同一片段生成 ${suggestions.length} 条切分建议，不能合并成一批提交；请逐条应用后重新检测。`);
  }
  return {
    mediaPath,
    clipId: clip.id,
    trackId,
    threshold,
    sceneTimes,
    cutTicks,
    suggestions,
    notes: [...notes, "源时间与时间轴 tick 按 1× 映射；变速片段暂不支持生成建议。"],
  };
}
