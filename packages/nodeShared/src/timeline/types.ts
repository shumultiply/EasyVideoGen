// ACT: 时间轴的数据结构与类型定义。
// 本文件只定义时间轴数据结构与纯换算函数，不包含 UI、渲染器或 FFmpeg 调用。

/** 当前时间轴 schema 版本。结构变更时递增，由 deserialize 拒绝未知版本。 */
export const TIMELINE_SCHEMA_VERSION = 1;

/**
 * 默认时间基：每秒 90000 tick。
 * 90000 可被 24/25/30/50/60 及 30000/1001 帧率整除，便于帧边界无余数换算。
 */
export const DEFAULT_TIMELINE_TIMEBASE = 90_000;

export type RoundingMode = "floor" | "ceil" | "round" | "trunc";

/**
 * tick 制媒体时间。
 *
 * - `ticks`：整数 tick 数，允许为负以承载中间运算结果；时间轴内的绝对位置要求非负。
 * - `timebase`：每秒 tick 数（ticks per second），必须为正整数。
 *
 * 同一个 Timeline 内所有 MediaTime 必须使用 `timeline.timebase`。
 * 需要原生媒体时间基时，通过 rescaleMediaTime 换算后再写入。
 */
export interface MediaTime {
  ticks: number;
  timebase: number;
}

/**
 * 有理数帧率，避免 29.97/23.976 用浮点表示时产生累计误差。
 * 例如 29.97fps 写作 { numerator: 30000, denominator: 1001 }。
 */
export interface FrameRate {
  numerator: number;
  denominator: number;
}

export const FRAME_RATE_23_976: FrameRate = { numerator: 24_000, denominator: 1001 };
export const FRAME_RATE_24: FrameRate = { numerator: 24, denominator: 1 };
export const FRAME_RATE_25: FrameRate = { numerator: 25, denominator: 1 };
export const FRAME_RATE_29_97: FrameRate = { numerator: 30_000, denominator: 1001 };
export const FRAME_RATE_30: FrameRate = { numerator: 30, denominator: 1 };
export const FRAME_RATE_50: FrameRate = { numerator: 50, denominator: 1 };
export const FRAME_RATE_59_94: FrameRate = { numerator: 60_000, denominator: 1001 };
export const FRAME_RATE_60: FrameRate = { numerator: 60, denominator: 1 };

/** 校验并创建 MediaTime；负 ticks 合法，timebase 必须为正整数。 */
export function createMediaTime(ticks: number, timebase: number): MediaTime {
  if (!Number.isSafeInteger(ticks)) throw new RangeError("刻度 ticks 必须是安全整数");
  if (!Number.isSafeInteger(timebase) || timebase <= 0) throw new RangeError("时间基 timebase 必须是正整数");
  return { ticks: ticks === 0 ? 0 : ticks, timebase };
}

export function isMediaTime(value: unknown): value is MediaTime {
  if (typeof value !== "object" || value === null) return false;
  const time = value as Partial<MediaTime>;
  return Number.isSafeInteger(time.ticks) && Number.isSafeInteger(time.timebase) && (time.timebase as number) > 0;
}

export function mediaTimeZero(timebase = DEFAULT_TIMELINE_TIMEBASE): MediaTime {
  return createMediaTime(0, timebase);
}

function roundRatio(value: number, mode: RoundingMode): number {
  switch (mode) {
    case "floor": return Math.floor(value);
    case "ceil": return Math.ceil(value);
    case "trunc": return Math.trunc(value);
    case "round": return Math.round(value);
  }
}

/** 秒 → tick。按指定取整方式落到整数 tick。 */
export function secondsToMediaTime(seconds: number, timebase = DEFAULT_TIMELINE_TIMEBASE, mode: RoundingMode = "round"): MediaTime {
  if (!Number.isFinite(seconds)) throw new RangeError("秒数必须是有限数值");
  if (!Number.isSafeInteger(timebase) || timebase <= 0) throw new RangeError("时间基 timebase 必须是正整数");
  const ticks = roundRatio(seconds * timebase, mode);
  if (!Number.isSafeInteger(ticks)) throw new RangeError("换算后的 tick 超出安全整数范围");
  return createMediaTime(ticks, timebase);
}

/** tick → 秒（可能为小数）。 */
export function mediaTimeToSeconds(time: MediaTime): number {
  assertMediaTime(time);
  return time.ticks / time.timebase;
}

/** 在保持时长语义的前提下换算到目标时间基。 */
export function rescaleMediaTime(time: MediaTime, targetTimebase: number, mode: RoundingMode = "round"): MediaTime {
  assertMediaTime(time);
  if (!Number.isSafeInteger(targetTimebase) || targetTimebase <= 0) throw new RangeError("目标时间基必须为正整数");
  const ticks = roundRatio((time.ticks * targetTimebase) / time.timebase, mode);
  if (!Number.isSafeInteger(ticks)) throw new RangeError("换算后的 tick 超出安全整数范围");
  return createMediaTime(ticks, targetTimebase);
}

/** 同时间基相加；不同时间基时把 b 换算到 a 的时间基。 */
export function addMediaTime(a: MediaTime, b: MediaTime): MediaTime {
  assertMediaTime(a);
  assertMediaTime(b);
  const right = a.timebase === b.timebase ? b : rescaleMediaTime(b, a.timebase);
  return createMediaTime(a.ticks + right.ticks, a.timebase);
}

/** 同时间基相减；结果可为负。 */
export function subtractMediaTime(a: MediaTime, b: MediaTime): MediaTime {
  assertMediaTime(a);
  assertMediaTime(b);
  const right = a.timebase === b.timebase ? b : rescaleMediaTime(b, a.timebase);
  return createMediaTime(a.ticks - right.ticks, a.timebase);
}

/** 精确比较（内部用 BigInt 交叉相乘，避免浮点误差）。返回 -1/0/1。 */
export function compareMediaTime(a: MediaTime, b: MediaTime): -1 | 0 | 1 {
  assertMediaTime(a);
  assertMediaTime(b);
  const left = BigInt(a.ticks) * BigInt(b.timebase);
  const right = BigInt(b.ticks) * BigInt(a.timebase);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function maxMediaTime(a: MediaTime, b: MediaTime): MediaTime {
  return compareMediaTime(a, b) >= 0 ? a : b;
}

export function minMediaTime(a: MediaTime, b: MediaTime): MediaTime {
  return compareMediaTime(a, b) <= 0 ? a : b;
}

function assertMediaTime(value: MediaTime): void {
  if (!isMediaTime(value)) throw new TypeError("不是合法的 MediaTime（ticks/timebase 必须为整数，timebase > 0）");
}

export function createFrameRate(numerator: number, denominator = 1): FrameRate {
  if (!Number.isSafeInteger(numerator) || numerator <= 0) throw new RangeError("帧率分子必须是正整数");
  if (!Number.isSafeInteger(denominator) || denominator <= 0) throw new RangeError("帧率分母必须是正整数");
  return { numerator, denominator };
}

/** 帧率数值，例如 30000/1001 → 29.970029... */
export function frameRateToNumber(fps: FrameRate): number {
  assertFrameRate(fps);
  return fps.numerator / fps.denominator;
}

/** 一帧的秒数。 */
export function frameDurationSeconds(fps: FrameRate): number {
  assertFrameRate(fps);
  return fps.denominator / fps.numerator;
}

function gcd(a: number, b: number): number {
  let left = Math.abs(a);
  let right = Math.abs(b);
  while (right !== 0) [left, right] = [right, left % right];
  return left;
}

/**
 * 能精确表示单帧的最小时间基（ticks/秒）。
 * 24fps → 24；29.97fps → 30000；60fps → 60。
 * 实际项目建议仍使用 DEFAULT_TIMELINE_TIMEBASE（90000）以兼容常见帧率。
 */
export function frameRateTimebase(fps: FrameRate): number {
  assertFrameRate(fps);
  return fps.numerator / gcd(fps.numerator, fps.denominator);
}

/** 帧号 → tick。允许小数帧号，最终按 mode 落到整数 tick。 */
export function framesToMediaTime(frames: number, fps: FrameRate, timebase = DEFAULT_TIMELINE_TIMEBASE, mode: RoundingMode = "round"): MediaTime {
  if (!Number.isFinite(frames)) throw new RangeError("帧号必须是有限数值");
  assertFrameRate(fps);
  if (!Number.isSafeInteger(timebase) || timebase <= 0) throw new RangeError("时间基 timebase 必须是正整数");
  const ticks = roundRatio((frames * timebase * fps.denominator) / fps.numerator, mode);
  if (!Number.isSafeInteger(ticks)) throw new RangeError("换算后的 tick 超出安全整数范围");
  return createMediaTime(ticks, timebase);
}

/** tick → 帧号（整数）。 */
export function mediaTimeToFrames(time: MediaTime, fps: FrameRate, mode: RoundingMode = "round"): number {
  assertMediaTime(time);
  assertFrameRate(fps);
  const frames = roundRatio((time.ticks * fps.numerator) / (time.timebase * fps.denominator), mode);
  if (!Number.isSafeInteger(frames)) throw new RangeError("换算后的帧号超出安全整数范围");
  return frames;
}

/**
 * 非丢帧 timecode：HH:MM:SS:FF。
 * 29.97/59.94 使用名义帧率 30/60 计数；需要广播丢帧码时由时间轴编辑器另行处理。
 */
export function formatTimecode(time: MediaTime, fps: FrameRate): string {
  const negative = time.ticks < 0;
  const absolute = { ticks: Math.abs(time.ticks), timebase: time.timebase };
  const totalFrames = mediaTimeToFrames(absolute, fps, "floor");
  const nominal = Math.max(1, Math.round(frameRateToNumber(fps)));
  const frames = totalFrames % nominal;
  const totalSeconds = Math.floor(totalFrames / nominal);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${negative ? "-" : ""}${pad(hours)}:${pad(minutes)}:${pad(seconds)}:${pad(frames)}`;
}

function assertFrameRate(fps: FrameRate): void {
  if (!Number.isSafeInteger(fps.numerator) || fps.numerator <= 0 || !Number.isSafeInteger(fps.denominator) || fps.denominator <= 0) {
    throw new TypeError("不是合法的 FrameRate（分子/分母必须为正整数）");
  }
}

/** 轨道类型。effect 用于滤镜/叠加层，不参与主画面轨道排序。 */
export type TimelineTrackKind = "video" | "audio" | "text" | "effect";

/** 引用资产的原生媒体类型。 */
export type TimelineAssetKind = "video" | "audio" | "image" | "text";

/**
 * 对画布资产的引用。时间轴只存引用与制作参数，不内嵌媒体二进制。
 * `assetId` 对应工作区 `assets/<assetId>/`；`canvasPath`/`nodeId` 用于回溯来源节点。
 */
export interface TimelineAssetRef {
  /** 画布资产 id；非空字符串。 */
  assetId: string;
  /** 原生媒体类型，用于校验轨道兼容性。 */
  kind: TimelineAssetKind;
  /** 资产所属画布文件路径（工作区相对路径）。 */
  canvasPath?: string;
  /** 产出该资产的画布节点 id。 */
  nodeId?: string;
  /** 该片段归属的镜头 id；由 storyboard 产出，随镜头血缘接线。 */
  shotId?: string;
  /** 资产文件的工作区相对路径，例如 `assets/<id>/video.mp4`。 */
  path?: string;
  mimeType?: string;
  /** 原生媒体总时长；用于校验 trimOut 不越界。必须使用 timeline.timebase。 */
  sourceDuration?: MediaTime;
  /** 已授权的请求时长（秒），只记录授权；插轴默认使用完整源时长，不按它截断。 */
  requestedDurationSeconds?: number;
}

/** 归一化画布坐标点：0,0 为左上，1,1 为右下。 */
export interface TimelinePoint {
  x: number;
  y: number;
}

/** 静态变换。动画曲线在此基础上叠加。 */
export interface TimelineTransform {
  /** 中心点位置，缺省 (0.5, 0.5)。 */
  position?: TimelinePoint;
  /** 相对原始尺寸的缩放倍数，缺省 (1, 1)。 */
  scale?: TimelinePoint;
  /** 顺时针旋转角度（度）。 */
  rotation?: number;
  /** 不透明度 0..1，缺省 1。 */
  opacity?: number;
  /** 变换锚点，0..1，缺省 (0.5, 0.5)。 */
  anchor?: TimelinePoint;
}

/** 可参数化动画的属性通道。 */
export type AnimationProperty = "position.x" | "position.y" | "scale.x" | "scale.y" | "rotation" | "opacity" | "volume";

/** 关键帧到下一关键帧之间的缓动方式。 */
export type Easing = "linear" | "easeIn" | "easeOut" | "easeInOut" | "step";

export interface Keyframe {
  /** 相对 clip.start 的偏移；必须落在 [0, clip.duration] 内。 */
  time: MediaTime;
  value: number;
  /** 本关键帧到下一关键帧的缓动；默认 linear。 */
  easing?: Easing;
}

/** 单一属性的关键帧曲线；关键帧按 time 严格递增。 */
export interface AnimationCurve {
  property: AnimationProperty;
  keyframes: Keyframe[];
}

export type TimelineTransitionKind = "fade" | "crossfade" | "slide" | "wipe" | "dipToBlack";

/** 入场/转场参数。duration 不得超过所在 clip 的 duration。 */
export interface TimelineTransition {
  kind: TimelineTransitionKind;
  duration: MediaTime;
  easing?: Easing;
  direction?: "left" | "right" | "up" | "down";
}

/**
 * 时间轴片段。
 *
 * 时间不变量：
 * - start >= 0；
 * - duration > 0；
 * - trimIn >= 0；
 * - trimOut > trimIn；
 * - duration === trimOut - trimIn（当前版本不支持变速，源窗口与时间轴时长一一对应）。
 */
export interface TimelineClip {
  id: string;
  name?: string;
  assetRef: TimelineAssetRef;
  /** 在轨道上的起始位置（timeline.timebase）。 */
  start: MediaTime;
  /** 在轨道上占据的时长（timeline.timebase）。 */
  duration: MediaTime;
  /** 源媒体入点，从源起点算起（timeline.timebase）。 */
  trimIn: MediaTime;
  /** 源媒体出点（不含），从源起点算起（timeline.timebase）。 */
  trimOut: MediaTime;
  transform?: TimelineTransform;
  /** 剪辑音量倍数，>= 0；缺省 1。 */
  volume?: number;
  transition?: TimelineTransition;
  /** 参数化动画；同一 property 只允许一条曲线。 */
  animations?: AnimationCurve[];
  /** false 时保留数据但不参与播放/合成。 */
  enabled?: boolean;
  metadata?: Record<string, unknown>;
}

/**
 * 轨道。同一轨道内的 clips 必须按 start 升序且互不重叠。
 * 空 clips 数组合法，表示已创建但尚未放置素材的空轨。
 */
export interface TimelineTrack {
  id: string;
  kind: TimelineTrackKind;
  name?: string;
  clips: TimelineClip[];
  muted?: boolean;
  locked?: boolean;
  hidden?: boolean;
  /** 轨道级音量倍数，>= 0；缺省 1。 */
  volume?: number;
  /** 轨道级不透明度 0..1；缺省 1。 */
  opacity?: number;
  metadata?: Record<string, unknown>;
}

/**
 * 字幕样式。所有字段可选，缺省值必须与引入该字段前的导出一致，
 * 保证旧工程不写 `subtitleStyle` 时逐帧不变。
 */
export type SubtitleAlignment = "left" | "center" | "right";

export interface TimelineSubtitleStyle {
  /** 基础字号（像素）；导出时再乘片段 transform.scale，缺省 44。 */
  fontSizePx?: number;
  /** 多行行距倍数；缺省 1.2。drawtext 用 line_spacing 换算，ASS 由 libass 行距决定。 */
  lineHeight?: number;
  /** 横向对齐；仅 `marginVPx > 0` 贴底时生效，缺省 center。 */
  alignment?: SubtitleAlignment;
  /** 底部安全区（像素）。0 表示沿用片段 transform.position 定位（旧工程行为）。 */
  marginVPx?: number;
  /** 描边宽度（像素），0–8，缺省 0。 */
  outlinePx?: number;
  /** 是否加粗，缺省 false。 */
  bold?: boolean;
  /** 双语副行；导出时接在正文下一行。 */
  secondaryLine?: string;
}

/** 与引入 `subtitleStyle` 之前的导出效果一致。 */
export const defaultSubtitleStyle = {
  fontSizePx: 44,
  lineHeight: 1.2,
  alignment: "center",
  marginVPx: 0,
  outlinePx: 0,
  bold: false,
} as const satisfies Required<Omit<TimelineSubtitleStyle, "secondaryLine">>;

/** 合并缺省值；未显式给出的字段一律回落到旧导出效果。 */
export function resolveSubtitleStyle(style?: TimelineSubtitleStyle): Required<Omit<TimelineSubtitleStyle, "secondaryLine">> & { secondaryLine?: string } {
  return {
    fontSizePx: style?.fontSizePx ?? defaultSubtitleStyle.fontSizePx,
    lineHeight: style?.lineHeight ?? defaultSubtitleStyle.lineHeight,
    alignment: style?.alignment ?? defaultSubtitleStyle.alignment,
    marginVPx: style?.marginVPx ?? defaultSubtitleStyle.marginVPx,
    outlinePx: style?.outlinePx ?? defaultSubtitleStyle.outlinePx,
    bold: style?.bold ?? defaultSubtitleStyle.bold,
    ...(style?.secondaryLine !== undefined ? { secondaryLine: style.secondaryLine } : {}),
  };
}

/**
 * 时间轴工程。
 *
 * `duration` 是派生字段：serializeTimeline 会写入由所有 clip 末端计算出的最大值；
 * deserializeTimeline 若读到该字段会校验其与派生值一致。调用方无需手写。
 */
export interface Timeline {
  version: number;
  id: string;
  name?: string;
  /** 全局时间基；所有 MediaTime 必须与之一致。 */
  timebase: number;
  fps: FrameRate;
  tracks: TimelineTrack[];
  /** 字幕统一样式；缺省等于旧导出效果。 */
  subtitleStyle?: TimelineSubtitleStyle;
  /** 派生字段：所有轨道的最大 clip 结束时间。 */
  duration?: MediaTime;
  metadata?: Record<string, unknown>;
}

function ease(easing: Easing, progress: number): number {
  const t = Math.min(1, Math.max(0, progress));
  switch (easing) {
    case "linear": return t;
    case "easeIn": return t * t;
    case "easeOut": return 1 - (1 - t) * (1 - t);
    case "easeInOut": return t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
    case "step": return 0;
  }
}

/**
 * 在给定时间采样动画曲线。
 * 时间相对 clip.start；早于首帧返回首帧值，晚于末帧返回末帧值。
 */
export function evaluateAnimationCurve(curve: AnimationCurve, time: MediaTime): number {
  if (curve.keyframes.length === 0) throw new RangeError("动画曲线至少需要一个关键帧");
  const keyframes = curve.keyframes;
  if (compareMediaTime(time, keyframes[0]!.time) <= 0) return keyframes[0]!.value;
  const last = keyframes[keyframes.length - 1]!;
  if (compareMediaTime(time, last.time) >= 0) return last.value;
  for (let index = 0; index < keyframes.length - 1; index++) {
    const from = keyframes[index]!;
    const to = keyframes[index + 1]!;
    if (compareMediaTime(time, from.time) < 0 || compareMediaTime(time, to.time) > 0) continue;
    const span = mediaTimeToSeconds(subtractMediaTime(to.time, from.time));
    const elapsed = mediaTimeToSeconds(subtractMediaTime(time, from.time));
    const progress = span === 0 ? 1 : elapsed / span;
    return from.value + (to.value - from.value) * ease(from.easing ?? "linear", progress);
  }
  return last.value;
}
