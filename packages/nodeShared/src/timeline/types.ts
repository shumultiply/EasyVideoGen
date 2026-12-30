// ACT: 时间轴的数据结构与类型定义。
// 本文件只定义时间轴数据结构与纯换算函数，不包含 UI、渲染器或 FFmpeg 调用。

/** 当前时间轴 schema 版本。结构变更时递增，由 deserialize 拒绝未知版本。 */
export const TIMELINE_SCHEMA_VERSION = 3;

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

/** 引用资产的原生媒体类型；`timeline` 表示嵌套序列（引用另一个画布的时间轴）。 */
export type TimelineAssetKind = "video" | "audio" | "image" | "text" | "timeline";

/** 嵌套序列允许的最大层数；根时间轴算第 1 层。 */
export const maxNestedTimelineDepth = 3;

/**
 * 对画布资产的引用。时间轴只存引用与制作参数，不内嵌媒体二进制。
 * `assetId` 对应工作区 `assets/<assetId>/`；`canvasPath`/`nodeId` 用于回溯来源节点。
 */
export interface TimelineAssetRef {
  /** 画布资产 id；非空字符串。 */
  assetId: string;
  /** 原生媒体类型，用于校验轨道兼容性。 */
  kind: TimelineAssetKind;
  /** 资产所属画布文件路径（工作区相对路径）；`kind: "timeline"` 时必填，指向被嵌套的画布。 */
  canvasPath?: string;
  /** 嵌套序列的显示名，只用于界面展示；缺省时回落到片段名或画布路径。 */
  timelineName?: string;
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

/** 内置缓动枚举：关键帧、转场与接缝转场都能用。 */
export type Easing = "linear" | "easeIn" | "easeOut" | "easeInOut" | "step";

/** 内置缓动清单；校验、命令与说明文案共用这一份，避免各处清单漂移。 */
export const easingKinds: readonly Easing[] = ["linear", "easeIn", "easeOut", "easeInOut", "step"];

/**
 * 自定义三次贝塞尔缓动：端点固定为 (0,0) 与 (1,1)，控制点 (x1,y1)、(x2,y2)。
 * x 限定 0..1 保证时间轴单调（x→t 唯一），y 允许 -1..2 表达过冲/回弹，求值结果再夹回 0..1。
 */
export interface TimelineBezierEasing {
  type: "bezier";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 缓动：内置枚举或自定义贝塞尔曲线。 */
export type TimelineEasing = Easing | TimelineBezierEasing;

/** 贝塞尔缓动允许的控制点取值范围。 */
export const bezierEasingBounds = { xMin: 0, xMax: 1, yMin: -1, yMax: 2 } as const;

/** 贝塞尔缓动的契约字段；序列化与校验都按它拒绝未知字段。 */
export const bezierEasingFields = ["type", "x1", "y1", "x2", "y2"] as const;

function isEasingScalar(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function clampEasingScalar(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(max, Math.max(min, value));
}

/** 是否为自定义贝塞尔缓动对象；只认 type 字段，不校验数值。 */
export function isTimelineBezierEasing(value: unknown): value is TimelineBezierEasing {
  return typeof value === "object" && value !== null && (value as { type?: unknown }).type === "bezier";
}

/** 缓动是否合法：枚举值，或字段完整、数值有限且在范围内且没有未知字段的贝塞尔对象。 */
export function isValidEasing(value: unknown): value is TimelineEasing {
  if (typeof value === "string") return (easingKinds as readonly string[]).includes(value);
  if (!isTimelineBezierEasing(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== bezierEasingFields.length || keys.some(key => !(bezierEasingFields as readonly string[]).includes(key))) {
    return false;
  }
  const { x1, y1, x2, y2 } = value;
  return isEasingScalar(x1, bezierEasingBounds.xMin, bezierEasingBounds.xMax)
    && isEasingScalar(x2, bezierEasingBounds.xMin, bezierEasingBounds.xMax)
    && isEasingScalar(y1, bezierEasingBounds.yMin, bezierEasingBounds.yMax)
    && isEasingScalar(y2, bezierEasingBounds.yMin, bezierEasingBounds.yMax);
}

/** 归一化贝塞尔缓动：固定字段顺序、数值夹到允许区间。 */
function normalizeBezierEasing(easing: TimelineBezierEasing): TimelineBezierEasing {
  return {
    type: "bezier",
    x1: clampEasingScalar(easing.x1, bezierEasingBounds.xMin, bezierEasingBounds.xMax),
    y1: clampEasingScalar(easing.y1, bezierEasingBounds.yMin, bezierEasingBounds.yMax),
    x2: clampEasingScalar(easing.x2, bezierEasingBounds.xMin, bezierEasingBounds.xMax),
    y2: clampEasingScalar(easing.y2, bezierEasingBounds.yMin, bezierEasingBounds.yMax),
  };
}

/**
 * 归一化缓动：合法枚举原样返回，贝塞尔固定字段顺序并夹取数值，其他输入回落 linear。
 * 命令层需要拒绝非法输入时先用 `isValidEasing` 判定，不要依赖这里静默回落。
 */
export function normalizeEasing(value: unknown): TimelineEasing {
  if (typeof value === "string") {
    return (easingKinds as readonly string[]).includes(value) ? value as Easing : "linear";
  }
  return isTimelineBezierEasing(value) ? normalizeBezierEasing(value) : "linear";
}

/** 贝塞尔在参数 t 处的坐标；首末控制点固定为 0 与 1。 */
function bezierCoordinate(t: number, first: number, second: number): number {
  const inverse = 1 - t;
  return 3 * inverse * inverse * t * first + 3 * inverse * t * t * second + t * t * t;
}

/**
 * 由 x 反解贝塞尔参数 t：先牛顿迭代（5 次内收敛即返回），导数过小或未收敛时二分兜底。
 * 控制点 x 落在 0..1 内保证 x(t) 单调，因此解唯一，二分 30 次足够精确。
 */
function solveBezierParameter(progress: number, x1: number, x2: number): number {
  const target = Math.min(1, Math.max(0, progress));
  const sample = (t: number) => bezierCoordinate(t, x1, x2);
  let t = target;
  for (let index = 0; index < 8; index++) {
    const delta = sample(t) - target;
    if (Math.abs(delta) < 1e-7) return t;
    const derivative = 3 * (1 - t) * (1 - t) * x1 + 6 * (1 - t) * t * (x2 - x1) + 3 * t * t * (1 - x2);
    if (Math.abs(derivative) < 1e-7) break;
    t = Math.min(1, Math.max(0, t - delta / derivative));
  }
  let low = 0;
  let high = 1;
  t = target;
  for (let index = 0; index < 40; index++) {
    const delta = sample(t) - target;
    if (Math.abs(delta) < 1e-7) return t;
    if (delta < 0) low = t;
    else high = t;
    t = (low + high) / 2;
  }
  return t;
}

/** 贝塞尔缓动求值：x→t 反解后取 y，结果夹回 0..1（y 允许过冲）。 */
function evaluateBezierEasing(easing: TimelineBezierEasing, progress: number): number {
  const normalized = normalizeBezierEasing(easing);
  const t = solveBezierParameter(progress, normalized.x1, normalized.x2);
  return Math.min(1, Math.max(0, bezierCoordinate(t, normalized.y1, normalized.y2)));
}

/**
 * 缓动求值口径：
 * - 枚举沿用既有公式：linear=t、easeIn=t²、easeOut=1-(1-t)²、easeInOut 分段二次、step 段内恒 0；
 * - 贝塞尔按 x(t)=progress 反解参数 t 后取 y(t)，输出夹 0..1；
 * - progress 先夹 0..1；非法缓动回落 linear，调用方需要提示时自行用 `isValidEasing` 判定。
 */
export function evaluateEasing(easing: TimelineEasing | undefined, progress: number): number {
  const t = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  if (easing === undefined) return t;
  if (typeof easing === "object") {
    return isTimelineBezierEasing(easing) ? evaluateBezierEasing(easing, t) : t;
  }
  switch (easing) {
    case "linear": return t;
    case "easeIn": return t * t;
    case "easeOut": return 1 - (1 - t) * (1 - t);
    case "easeInOut": return t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
    case "step": return 0;
    default: return t;
  }
}

/** 贝塞尔控制点；枚举缓动没有控制点、返回 undefined（预览/导出沿用既有枚举公式）。 */
export function easingProgressPoint(easing?: TimelineEasing): { x1: number; y1: number; x2: number; y2: number } | undefined {
  if (easing === undefined || typeof easing !== "object" || !isTimelineBezierEasing(easing)) return undefined;
  const normalized = normalizeBezierEasing(easing);
  return { x1: normalized.x1, y1: normalized.y1, x2: normalized.x2, y2: normalized.y2 };
}

export interface Keyframe {
  /** 相对 clip.start 的偏移；必须落在 [0, clip.duration] 内。 */
  time: MediaTime;
  value: number;
  /** 本关键帧到下一关键帧的缓动；默认 linear。 */
  easing?: TimelineEasing;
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
  /** 出入场缓动：枚举或自定义贝塞尔曲线。 */
  easing?: TimelineEasing;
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
 * - duration === round((trimOut - trimIn) / speed)（speed 缺省 1，至少 1 tick）。
 *
 * 源窗口 trimOut - trimIn 是源媒体时间；duration 是时间轴时间，两者通过 speed 换算。
 */
/** 片段级音频淡入/淡出；与画面转场独立，缺省回退 transition 的 fade。 */
export interface TimelineAudioFade {
  /** 从片段起点算起的淡入时长。 */
  fadeIn?: MediaTime;
  /** 到片段终点结束的淡出时长。 */
  fadeOut?: MediaTime;
}

/** 单个效果参数的取值；类型由效果定义中的 param.kind 决定。 */
export type TimelineEffectParamValue = number | string | boolean;

/** 一组效果参数：key 对应效果定义里的参数 key。 */
export type TimelineEffectParams = Record<string, TimelineEffectParamValue>;

/**
 * 片段上应用的一个效果实例。
 * `id` 是实例 id（同一片段内唯一），`effectId` 指向共享效果注册表；`enabled: false` 保留参数但不参与预览与导出。
 */
export interface TimelineClipEffect {
  id: string;
  effectId: string;
  enabled?: boolean;
  params?: TimelineEffectParams;
}

/**
 * 速度曲线控制点：把时间轴局部 tick 分段线性映射到源窗口 tick。
 *
 * - `atTicks` 相对片段起点，首点必须是 0、严格递增、末点等于 clip.duration；
 * - `sourceTicks` 落在源窗口内，首点等于 trimIn、严格递增、末点等于 trimOut。
 */
export interface TimelineTimeMapPoint {
  atTicks: number;
  sourceTicks: number;
}

export interface TimelineClip {
  id: string;
  /** 显示标签；文字片段的正文真源是 `text`，缺省时回退这里。 */
  name?: string;
  /** 文字/字幕正文；缺省时回退 `name`。非文字片段也可携带，但不参与渲染。 */
  text?: string;
  /** 逐条字幕样式，只允许出现在文字片段；未给出的字段回落到 `timeline.subtitleStyle`。 */
  textStyle?: TimelineSubtitleStyle;
  /**
   * 跟随的源片段 id：文字片段的起点保持为「源片段起点 + followOffsetTicks」，
   * 源片段移动、裁剪、切分时由编辑入口同步。只允许文字片段设置；
   * 被跟随片段必须是视频、音频或图片片段，且不能自己再跟随其他片段（只支持单层）。
   */
  followsClipId?: string;
  /** 相对被跟随片段起点的偏移（timeline.timebase tick，>= 0）；缺省 0，序列化时 0 不写。 */
  followOffsetTicks?: number;
  assetRef: TimelineAssetRef;
  /** 在轨道上的起始位置（timeline.timebase）。 */
  start: MediaTime;
  /** 在轨道上占据的时长（timeline.timebase）。 */
  duration: MediaTime;
  /** 源媒体入点，从源起点算起（timeline.timebase）。 */
  trimIn: MediaTime;
  /** 源媒体出点（不含），从源起点算起（timeline.timebase）。 */
  trimOut: MediaTime;
  /**
   * 播放速度倍数，缺省 1（旧数据按 1:1 处理）。
   * 范围 0.1–10；文字/字幕片段不支持变速。源窗口不变，时间轴 duration 按速度重算。
   */
  speed?: number;
  /**
   * 整段源窗口倒放，缺省 false；文字/字幕片段不支持。
   * 与 speed 可叠加：先倒放源窗口，再按 speed 换算时间轴时长；源窗口与 duration 不变量不变。
   */
  reverse?: boolean;
  /**
   * 画面定格在 trimIn 那一帧，缺省 false；文字/字幕片段不支持。
   * 源窗口与 duration 仍按现有不变量保留，声音照常按源窗口播放；与 reverse 互斥，只允许 1 倍速。
   */
  freeze?: boolean;
  /**
   * 速度曲线：用分段线性映射替代恒定 speed，实现加速/减速曲线；首末点必须与源窗口、时间轴时长一致。
   * 与 speed / reverse / freeze 互斥，只允许视频、音频或嵌套序列片段；校验见 validateTimeline。
   */
  timeMap?: TimelineTimeMapPoint[];
  transform?: TimelineTransform;
  /** 剪辑音量倍数，>= 0；缺省 1。 */
  volume?: number;
  /** 音频淡入/淡出；缺省时回退 transition.kind=fade 的时长。 */
  audioFade?: TimelineAudioFade;
  transition?: TimelineTransition;
  /** 参数化动画；同一 property 只允许一条曲线。 */
  animations?: AnimationCurve[];
  /** 应用到该片段的效果；画面效果只允许视频轨上的 video/image 片段，音频效果只允许带声音的片段，最多 8 个。 */
  effects?: TimelineClipEffect[];
  /** false 时保留数据但不参与播放/合成。 */
  enabled?: boolean;
  metadata?: Record<string, unknown>;
}

/**
 * 读取片段正文：`text` 是正文真源，缺省回退 `name`，都没有时为空字符串。
 * 预览、导出与字幕导入导出统一走这里，避免各处 `??` 顺序漂移。
 */
export function clipText(clip: Pick<TimelineClip, "text" | "name">): string {
  return clip.text ?? clip.name ?? "";
}

/** 变速允许范围（倍）。 */
export const minClipSpeed = 0.1;
export const maxClipSpeed = 10;

/** 片段播放速度；旧数据没有 speed 时按 1:1 处理。 */
export function clipSpeed(clip: Pick<TimelineClip, "speed">): number {
  return clip.speed ?? 1;
}

/** 源窗口 tick 数（trimOut - trimIn），与播放速度无关。 */
export function clipSourceWindowTicks(clip: Pick<TimelineClip, "trimIn" | "trimOut">): number {
  return clip.trimOut.ticks - clip.trimIn.ticks;
}

/** 源窗口 → 时间轴时长（tick）：按速度四舍五入，且至少 1 tick。 */
export function sourceWindowToTimelineTicks(sourceTicks: number, speed: number): number {
  return Math.max(1, Math.round(sourceTicks / speed));
}

/** 时间轴位移 → 源 tick：按速度四舍五入。split/裁剪共用同一换算，保证与 duration 公式自洽。 */
export function timelineTicksToSourceTicks(timelineTicks: number, speed: number): number {
  return Math.round(timelineTicks * speed);
}

/** 时间映射的一段：时间轴局部区间对应源窗口区间，speed 为该段的播放倍率。 */
export interface TimelineTimeMapSegment {
  /** 相对片段起点的段起始 tick。 */
  startTicks: number;
  durationTicks: number;
  sourceStartTicks: number;
  sourceEndTicks: number;
  /** 该段播放速度倍数 = 源增量 / 时间轴增量。 */
  speed: number;
}

/**
 * 采样片段在时间轴局部 tick 处读取的源 tick；越界夹到两端。
 *
 * 有速度曲线时分段线性插值；否则按现有剪辑语义回落：定格停在入点，倒放从出点反向，其余按恒定 speed 正向映射。
 * 预览与导出据此取源帧，避免两处各写一套映射。
 */
export function sampleTimeMapSourceTicks(clip: TimelineClip, timelineLocalTicks: number): number {
  const local = Math.min(Math.max(0, timelineLocalTicks), clip.duration.ticks);
  const points = clip.timeMap;
  if (points && points.length >= 2) {
    const first = points[0]!;
    const last = points[points.length - 1]!;
    if (local <= first.atTicks) return first.sourceTicks;
    if (local >= last.atTicks) return last.sourceTicks;
    for (let index = 0; index < points.length - 1; index++) {
      const from = points[index]!;
      const to = points[index + 1]!;
      if (local < from.atTicks || local > to.atTicks) continue;
      const span = to.atTicks - from.atTicks;
      if (span <= 0) return from.sourceTicks;
      return from.sourceTicks + (to.sourceTicks - from.sourceTicks) * ((local - from.atTicks) / span);
    }
    return last.sourceTicks;
  }
  if (clip.freeze === true) return clip.trimIn.ticks;
  const sourceTicks = local * clipSpeed(clip);
  if (clip.reverse === true) return Math.max(clip.trimIn.ticks, clip.trimOut.ticks - sourceTicks);
  return Math.min(clip.trimOut.ticks, clip.trimIn.ticks + sourceTicks);
}

/**
 * 把片段拆成恒定速度的时间映射段，供导出按段设置播放率、预览按段插值。
 * 速度曲线片段逐段返回；没有曲线时返回单段（reverse 的读取方向由调用方另行处理）。
 */
export function deriveTimeMapSegments(clip: TimelineClip): TimelineTimeMapSegment[] {
  const points = clip.timeMap;
  if (points && points.length >= 2) {
    const segments: TimelineTimeMapSegment[] = [];
    for (let index = 0; index < points.length - 1; index++) {
      const from = points[index]!;
      const to = points[index + 1]!;
      const durationTicks = to.atTicks - from.atTicks;
      const sourceTicks = to.sourceTicks - from.sourceTicks;
      segments.push({
        startTicks: from.atTicks,
        durationTicks,
        sourceStartTicks: from.sourceTicks,
        sourceEndTicks: to.sourceTicks,
        speed: durationTicks > 0 ? sourceTicks / durationTicks : 1,
      });
    }
    return segments;
  }
  return [{
    startTicks: 0,
    durationTicks: clip.duration.ticks,
    sourceStartTicks: clip.trimIn.ticks,
    sourceEndTicks: clip.trimOut.ticks,
    speed: clipSpeed(clip),
  }];
}

/**
 * 自动闪避（ducking）：本轨（通常是音乐）在触发轨出声时自动压低音量。
 *
 * - `amountDb` 是期望压低量，预览按它做近似包络；导出的实际压缩量由 `thresholdDb`/`ratio` 决定。
 * - `thresholdDb` 以 dBFS 表示，导出时换算成 sidechaincompress 需要的线性幅度 10^(dB/20)；
 *   `attackMs`/`releaseMs` 直接以毫秒传入，`ratio` 直接使用。
 */
export interface TimelineDucking {
  /** 触发轨 id；必须是存在的 audio 轨或带原声的 video 轨，不能是本轨。 */
  triggerTrackId: string;
  /** 期望压低量（dB，负值），范围 -60..0（不含 0），缺省 -12；仅用于预览近似包络。 */
  amountDb?: number;
  /** 侧链阈值（dBFS），范围 -60..0，缺省 -30；-60 对应 ffmpeg 允许的最小线性阈值。 */
  thresholdDb?: number;
  /** 压缩比，范围 1..20，缺省 4。 */
  ratio?: number;
  /** 启动时间（毫秒），范围 0..2000，缺省 20。 */
  attackMs?: number;
  /** 释放时间（毫秒），范围 0..5000，缺省 300。 */
  releaseMs?: number;
}

/** 自动闪避参数的缺省值；预览与导出共用同一套口径。 */
export const defaultTimelineDucking = {
  amountDb: -12,
  thresholdDb: -30,
  ratio: 4,
  attackMs: 20,
  releaseMs: 300,
} as const;

/** 合并缺省值后的自动闪避参数；triggerTrackId 原样保留。 */
export function resolveTimelineDucking(ducking: TimelineDucking): Required<TimelineDucking> {
  return {
    triggerTrackId: ducking.triggerTrackId,
    amountDb: ducking.amountDb ?? defaultTimelineDucking.amountDb,
    thresholdDb: ducking.thresholdDb ?? defaultTimelineDucking.thresholdDb,
    ratio: ducking.ratio ?? defaultTimelineDucking.ratio,
    attackMs: ducking.attackMs ?? defaultTimelineDucking.attackMs,
    releaseMs: ducking.releaseMs ?? defaultTimelineDucking.releaseMs,
  };
}

/**
 * 音频限幅器：峰值上限与释放时间，轨道级与主总线共用。
 * 只记录参数，缺省字段在预览/导出时按 `defaultAudioLimiter` 补齐。
 */
export interface TimelineAudioLimiter {
  /** 峰值上限（dBFS），-12..0；缺省 -1。 */
  ceilingDbfs?: number;
  /** 释放时间（毫秒），0..1000；缺省 100。 */
  releaseMs?: number;
}

/** 限幅器字段与默认值；预览与导出共用这一份口径。 */
export const audioLimiterBounds = {
  ceilingDbfs: { min: -12, max: 0 },
  releaseMs: { min: 0, max: 1000 },
} as const;

/** 限幅器缺省值：峰值 -1 dBFS、释放 100 毫秒。 */
export const defaultAudioLimiter = { ceilingDbfs: -1, releaseMs: 100 } as const;

/** 主音频总线：主音量、总线限幅与交付响度目标。 */
export interface TimelineMasterAudio {
  /** 主音量（dB），-60..12；缺省 0（不改变电平）。 */
  volume?: number;
  /** 主总线限幅器；缺省不限制。 */
  limiter?: TimelineAudioLimiter;
  /** 交付响度目标（LUFS），-40..0；缺省不约束。 */
  loudnessTargetLufs?: number;
}

/** 主音量允许范围（dB）。 */
export const masterAudioVolumeDbBounds = { min: -60, max: 12 } as const;

/**
 * 音频总线：把若干音频轨汇总成一条可独立调音量/限幅/静音的子混音，再进入主总线。
 * 轨道用 `busId` 指到某条 bus；未分配或指向不存在 bus 的轨道直接进入主总线。
 */
export interface TimelineAudioBus {
  /** 非空且在时间轴内唯一。 */
  id: string;
  name?: string;
  /** 总线音量（dB），范围与主音量一致 -60..12；缺省 0（不改变电平）。 */
  volumeDb?: number;
  /** 总线限幅器；缺省不限制。 */
  limiter?: TimelineAudioLimiter;
  /** 静音整条总线；缺省 false。 */
  muted?: boolean;
}

/** 交付响度目标允许范围（LUFS）。 */
export const loudnessTargetLufsBounds = { min: -40, max: 0 } as const;

/** 主效果总线上限；与片段效果上限相互独立。 */
export const maxMasterEffects = 4;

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
  /** 独奏：video 轨只保留同类中 solo 的视频轨画面，audio 轨只保留同类中 solo 的音频轨声音；缺省 false。 */
  solo?: boolean;
  /** 自动闪避：本轨被 triggerTrackId 触发而降低音量；只有 audio 轨允许设置。 */
  ducking?: TimelineDucking;
  /** 声像 -1（最左）..1（最右），缺省 0（居中）；只有 audio 轨允许设置。 */
  pan?: number;
  /** 轨道限幅器；只有 audio 轨允许设置，缺省不限制。 */
  limiter?: TimelineAudioLimiter;
  /** 所属音频总线 id；只有 audio 轨允许设置，缺省直接进入主总线。 */
  busId?: string;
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
 * 片段生效字幕样式：片段级字段优先，未给出的字段回落到时间轴级，再回落到默认导出效果。
 * 预览与导出共用这一份合并逻辑；`secondaryLine` 传空字符串表示该条不显示副行。
 */
export function resolveClipSubtitleStyle(
  timelineStyle?: TimelineSubtitleStyle,
  clipStyle?: TimelineSubtitleStyle,
): ReturnType<typeof resolveSubtitleStyle> {
  if (!clipStyle) return resolveSubtitleStyle(timelineStyle);
  const merged: TimelineSubtitleStyle = { ...timelineStyle };
  for (const [key, value] of Object.entries(clipStyle) as [keyof TimelineSubtitleStyle, unknown][]) {
    if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
  }
  return resolveSubtitleStyle(merged);
}

/** 标记颜色的规范格式：`#` 加 6 位十六进制；读取时允许大写，写入统一小写。 */
export const markerColorPattern = /^#[0-9a-fA-F]{6}$/;

/** 标记说明的最大长度（字符）。 */
export const maxMarkerLabelLength = 200;

/** 是否为合法的十六进制标记颜色 `#rrggbb`。 */
export function isMarkerColor(value: unknown): value is string {
  return typeof value === "string" && markerColorPattern.test(value);
}

/**
 * 时间轴标记：只用于定位与协作标注，不参与预览合成与 FFmpeg 导出。
 * `color` 是 `#rrggbb` 十六进制颜色；省略时界面使用默认色。
 */
export interface TimelineMarker {
  /** 非空且在时间轴内唯一。 */
  id: string;
  /** 相对时间轴起点的位置（timeline.timebase），必须 >= 0。 */
  ticks: MediaTime;
  /** 标记说明，最多 200 字。 */
  label?: string;
  /** 十六进制颜色 `#rrggbb`，写入时统一小写。 */
  color?: string;
}

/** 标记按 tick 升序，同 tick 按 id 字典序；读取、序列化与命令共用同一顺序。 */
export function sortTimelineMarkers(markers: readonly TimelineMarker[]): TimelineMarker[] {
  return [...markers].sort((left, right) => left.ticks.ticks - right.ticks.ticks
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** A/B 接缝转场类型：crossDissolve 叠化、wipe 擦除、slide 滑移。 */
export type TimelineSeamTransitionKind = "crossDissolve" | "wipe" | "slide";

/** 接缝转场窗口相对接缝的位置：center 居中；start 从接缝开始；end 到接缝结束。 */
export type SeamTransitionAlignment = "center" | "start" | "end";

/**
 * A/B 接缝转场：同一视频轨上严格相邻的两个片段（left.end === right.start）在接缝处同时出画。
 *
 * 转场不修改片段自身的时间与时长，只额外占用两侧片段的源余量（handles）：
 * 窗口落在接缝之后的部分需要 left 的源尾部余量，落在接缝之前的部分需要 right 的源头部余量。
 */
export interface TimelineSeamTransition {
  /** 非空且在时间轴内唯一。 */
  id: string;
  /** 接缝左侧片段 id；必须与 rightClipId 同轨且严格相邻。 */
  leftClipId: string;
  /** 接缝右侧片段 id。 */
  rightClipId: string;
  kind: TimelineSeamTransitionKind;
  /** 转场窗口时长；必须 > 0 且不超过两侧片段时长（保证窗口不越出片段）。 */
  duration: MediaTime;
  /** 窗口相对接缝的位置：start 从接缝开始、end 到接缝结束，缺省 center。 */
  alignment?: SeamTransitionAlignment;
  /** 接缝窗口内的缓动：枚举或自定义贝塞尔曲线。 */
  easing?: TimelineEasing;
  /** wipe/slide 必填；slide 表示运动方向，wipe 表示揭开的起始边。 */
  direction?: "left" | "right" | "up" | "down";
}

/** 接缝窗口的 tick 换算结果。 */
export interface SeamTransitionWindow {
  /** 窗口起点相对接缝的 tick 偏移（<= 0）。 */
  startOffsetTicks: number;
  /** 窗口终点相对接缝的 tick 偏移（>= 0）。 */
  endOffsetTicks: number;
  /** 左片段需要向后延伸的时间轴 tick 数，即窗口落在接缝之后的部分。 */
  leftExtensionTicks: number;
  /** 右片段需要向前延伸的时间轴 tick 数，即窗口落在接缝之前的部分。 */
  rightExtensionTicks: number;
}

/**
 * 接缝窗口相对接缝的偏移。center 均分 duration；start 从接缝开始；end 到接缝结束。
 * ACT: 窗口长度恒为 duration，每侧延伸只取窗口真正越出该片段自身范围的部分：
 * start 只消耗 left 的尾部余量，end 只消耗 right 的头部余量，避免要求用不到的源余量。
 */
export function resolveSeamTransitionWindow(
  seam: Pick<TimelineSeamTransition, "duration" | "alignment">,
): SeamTransitionWindow {
  const duration = seam.duration.ticks;
  const alignment = seam.alignment ?? "center";
  if (alignment === "start") {
    return { startOffsetTicks: 0, endOffsetTicks: duration, leftExtensionTicks: duration, rightExtensionTicks: 0 };
  }
  if (alignment === "end") {
    return { startOffsetTicks: -duration, endOffsetTicks: 0, leftExtensionTicks: 0, rightExtensionTicks: duration };
  }
  const before = Math.floor(duration / 2);
  const after = duration - before;
  return { startOffsetTicks: -before, endOffsetTicks: after, leftExtensionTicks: after, rightExtensionTicks: before };
}

/**
 * 交换格式（OTIO/FCPXML/EDL/MLT）没有接缝转场的对应表达；导出器用这条统一说明降级。
 * 返回 undefined 表示没有接缝转场，调用方不要写 warning。
 */
export function seamTransitionExchangeWarning(timeline: Pick<Timeline, "seamTransitions">): string | undefined {
  const count = timeline.seamTransitions?.length ?? 0;
  return count > 0 ? `${count} 条接缝转场在交换格式中没有对应表达，未导出` : undefined;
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
  /** 字幕统一样式；片段可用 `textStyle` 逐条覆盖，缺省等于旧导出效果。 */
  subtitleStyle?: TimelineSubtitleStyle;
  /** 标记：只用于定位与协作标注，不参与预览与导出；序列化时按时间升序。 */
  markers?: TimelineMarker[];
  /** A/B 接缝转场：不改变片段时长，只在接缝窗口内让左右两侧同时出画。 */
  seamTransitions?: TimelineSeamTransition[];
  /** 多机位组：每组引用同一时段不同视频轨上的角度片段。 */
  multicamGroups?: TimelineMulticamGroup[];
  /** 多机位切换点：每组最多一条，按组内角度序号决定当前显示的画面。 */
  multicamSwitches?: TimelineMulticamSwitches[];
  /** 主音频总线：主音量、总线限幅与响度目标；缺省不改变旧工程电平。 */
  masterAudio?: TimelineMasterAudio;
  /** 音频总线：每条 bus 汇总分配到的音频轨后再进入主总线；缺省没有 bus，旧工程电平不变。 */
  audioBuses?: TimelineAudioBus[];
  /**
   * 主效果总线：作用于最终合成画面（导出接在最后一帧滤镜链），没有轨道级语义。
   * 最多 4 个画面效果，替代「效果轨」的整幅叠加入口。
   */
  masterEffects?: TimelineClipEffect[];
  /** 派生字段：所有轨道的最大 clip 结束时间。 */
  duration?: MediaTime;
  metadata?: Record<string, unknown>;
}

/** 多机位角度：引用时间轴上另一条视频轨的片段，作为该机位的画面来源。 */
export interface TimelineMulticamAngle {
  /** 角度片段 id；必须是已存在的视频轨视频/图片片段。 */
  clipId: string;
  /** 角度标签，例如「主机位」；缺省按角度序号显示。 */
  label?: string;
}

/** 多机位组：同一时段的多条角度片段，切换点决定当前显示哪一条。 */
export interface TimelineMulticamGroup {
  /** 非空且在时间轴内唯一。 */
  id: string;
  name?: string;
  /** 机位角度，至少 2 个；同一片段不能出现在多个组。 */
  angles: TimelineMulticamAngle[];
}

/** 多机位切换点：`atTicks` 为时间轴绝对 tick。 */
export interface TimelineMulticamSwitch {
  atTicks: number;
  /** 目标角度序号（0 开始），缺省 0。 */
  angleIndex?: number;
}

/** 一个多机位组的切换点列表；首个切换点必须等于组起点，同一组最多一条。 */
export interface TimelineMulticamSwitches {
  groupId: string;
  switches: TimelineMulticamSwitch[];
}

/** 切换点实际生效的角度序号；缺省 0 表示组内第一个角度。 */
export function multicamSwitchAngleIndex(entry: Pick<TimelineMulticamSwitch, "angleIndex">): number {
  return entry.angleIndex ?? 0;
}

function locateMulticamAngleClip(timeline: Pick<Timeline, "tracks">, clipId: string): TimelineClip | undefined {
  for (const track of timeline.tracks) {
    const clip = track.clips.find(item => item.id === clipId);
    if (clip) return clip;
  }
  return undefined;
}

/**
 * 多机位组的覆盖区间（时间轴绝对 tick）：角度片段的最早起点到最晚结束点。
 * 角度片段都缺失时返回 undefined，调用方按没有可用机位处理。
 */
export function multicamGroupRange(
  timeline: Pick<Timeline, "tracks">,
  group: Pick<TimelineMulticamGroup, "angles">,
): { startTicks: number; endTicks: number } | undefined {
  const clips = group.angles
    .map(angle => locateMulticamAngleClip(timeline, angle.clipId))
    .filter((clip): clip is TimelineClip => clip !== undefined);
  if (!clips.length) return undefined;
  return {
    startTicks: Math.min(...clips.map(clip => clip.start.ticks)),
    endTicks: Math.max(...clips.map(clip => clip.start.ticks + clip.duration.ticks)),
  };
}

/**
 * 解析某个多机位组在 `atTicks` 时生效的角度片段 id。
 * 组不存在、时间不在组覆盖区间内或切换点全部失效时返回 undefined。
 */
export function resolveMulticamAngle(
  timeline: Pick<Timeline, "tracks" | "multicamGroups" | "multicamSwitches">,
  groupId: string,
  atTicks: number,
): string | undefined {
  const group = timeline.multicamGroups?.find(item => item.id === groupId);
  if (!group) return undefined;
  const range = multicamGroupRange(timeline, group);
  if (!range || atTicks < range.startTicks || atTicks > range.endTicks) return undefined;
  const switches = timeline.multicamSwitches?.find(item => item.groupId === groupId)?.switches;
  let angleIndex = 0;
  if (switches?.length) {
    for (const point of switches) {
      if (point.atTicks > atTicks) break;
      angleIndex = multicamSwitchAngleIndex(point);
    }
  }
  return group.angles[angleIndex]?.clipId;
}

/** 某一时刻所有多机位组的生效片段 id；供预览/导出决定保留哪些角度的画面。 */
export function activeMulticamClipIds(
  timeline: Pick<Timeline, "tracks" | "multicamGroups" | "multicamSwitches">,
  atTicks: number,
): Set<string> {
  const clipIds = new Set<string>();
  for (const group of timeline.multicamGroups ?? []) {
    const clipId = resolveMulticamAngle(timeline, group.id, atTicks);
    if (clipId) clipIds.add(clipId);
  }
  return clipIds;
}

/** 角度生效窗口（时间轴绝对 tick）；没有切换点时整组覆盖区间都归第一个角度。 */
export interface TimelineMulticamWindow {
  clipId: string;
  angleIndex: number;
  startTicks: number;
  endTicks: number;
}

/** 返回某个多机位组的角度生效窗口列表，供预览切换与导出拆段使用。 */
export function multicamWindows(
  timeline: Pick<Timeline, "tracks" | "multicamGroups" | "multicamSwitches">,
  groupId: string,
): TimelineMulticamWindow[] {
  const group = timeline.multicamGroups?.find(item => item.id === groupId);
  if (!group) return [];
  const range = multicamGroupRange(timeline, group);
  if (!range) return [];
  const switches = timeline.multicamSwitches?.find(item => item.groupId === groupId)?.switches ?? [];
  if (!switches.length) {
    const clipId = group.angles[0]?.clipId;
    return clipId ? [{ clipId, angleIndex: 0, startTicks: range.startTicks, endTicks: range.endTicks }] : [];
  }
  const windows: TimelineMulticamWindow[] = [];
  switches.forEach((point, index) => {
    const next = switches[index + 1];
    const startTicks = point.atTicks;
    const endTicks = next ? next.atTicks : range.endTicks;
    if (endTicks <= startTicks) return;
    const angleIndex = multicamSwitchAngleIndex(point);
    const clipId = group.angles[angleIndex]?.clipId;
    if (clipId) windows.push({ clipId, angleIndex, startTicks, endTicks });
  });
  return windows;
}

/**
 * 轨道画面是否参与合成。solo 只作用于同类轨道：存在 solo 的 video 轨时只保留 solo 的视频轨，
 * 文字/效果轨不参与 solo、始终可见；hidden 由调用方另行判断。
 */
export function isTrackVisibleUnderSolo(
  timeline: Pick<Timeline, "tracks">,
  track: Pick<TimelineTrack, "kind" | "solo">,
): boolean {
  if (track.kind !== "video") return true;
  return track.solo === true || !timeline.tracks.some(item => item.kind === "video" && item.solo === true);
}

/**
 * 轨道声音是否参与混音。
 *
 * ACT: audio 轨 solo 表示「只听这条」：除 solo 的音频轨外，所有声音都静音，包括视频轨原声；
 * video 轨 solo 只收窄画面与原声，独立音频轨照常播放；文字/效果轨没有声音。
 */
export function isTrackAudibleUnderSolo(
  timeline: Pick<Timeline, "tracks">,
  track: Pick<TimelineTrack, "kind" | "solo">,
): boolean {
  const audioSolo = timeline.tracks.some(item => item.kind === "audio" && item.solo === true);
  if (track.kind === "video") return !audioSolo && isTrackVisibleUnderSolo(timeline, track);
  if (track.kind !== "audio") return true;
  return track.solo === true || !audioSolo;
}

/** 限幅器生效值：缺省峰值 -1 dBFS、释放 100 毫秒，数值夹到允许区间；预览与导出共用。 */
export function resolveAudioLimiter(limiter?: TimelineAudioLimiter): Required<TimelineAudioLimiter> {
  const ceiling = limiter?.ceilingDbfs;
  const release = limiter?.releaseMs;
  return {
    ceilingDbfs: Number.isFinite(ceiling)
      ? Math.min(audioLimiterBounds.ceilingDbfs.max, Math.max(audioLimiterBounds.ceilingDbfs.min, ceiling!))
      : defaultAudioLimiter.ceilingDbfs,
    releaseMs: Number.isFinite(release)
      ? Math.min(audioLimiterBounds.releaseMs.max, Math.max(audioLimiterBounds.releaseMs.min, release!))
      : defaultAudioLimiter.releaseMs,
  };
}

/** 轨道声像：缺省 0（居中），数值夹到 -1..1；非有限值按 0 处理。 */
export function resolveTrackPan(track: Pick<TimelineTrack, "pan">): number {
  const pan = track.pan;
  if (pan === undefined || !Number.isFinite(pan)) return 0;
  return Math.min(1, Math.max(-1, pan));
}

/** 主音频总线线性增益：缺省 1；主音量按 dB 换算为 10^(dB/20)。 */
export function masterAudioGain(timeline: Pick<Timeline, "masterAudio">): number {
  const volumeDb = timeline.masterAudio?.volume;
  if (volumeDb === undefined || !Number.isFinite(volumeDb)) return 1;
  const clamped = Math.min(masterAudioVolumeDbBounds.max, Math.max(masterAudioVolumeDbBounds.min, volumeDb));
  return 10 ** (clamped / 20);
}

/** 音频混音快照里的一条轨道。 */
export interface AudioMixerTrackSnapshot {
  trackId: string;
  kind: "video" | "audio";
  /** 线性音量倍数（轨道 volume，缺省 1）。 */
  volume: number;
  /** 声像 -1..1，缺省 0。 */
  pan: number;
  /** 限幅器生效值；该轨没有限幅器时缺省。 */
  limiter?: Required<TimelineAudioLimiter>;
}

/** 音频混音快照：预览与导出共用同一份轨道/主总线取值。 */
export interface AudioMixerSnapshot {
  tracks: AudioMixerTrackSnapshot[];
  master: {
    /** 主音量（dB），缺省 0。 */
    volumeDb: number;
    /** 主音量线性增益，缺省 1。 */
    gain: number;
    /** 主总线限幅器生效值；没有限幅器时缺省。 */
    limiter?: Required<TimelineAudioLimiter>;
    loudnessTargetLufs?: number;
  };
}

/**
 * 音频混音快照：汇总可能出声的 video/audio 轨（文字/效果轨没有声音）与主总线电平。
 * 只表达电平与限幅参数，不表达 muted/solo/hidden——那些由调用方按既有轨道判定处理。
 * 入参不被修改，返回值中的 limiter 已补齐缺省值。
 */
export function audioMixerSnapshot(timeline: Pick<Timeline, "tracks" | "masterAudio">): AudioMixerSnapshot {
  const tracks: AudioMixerTrackSnapshot[] = [];
  for (const track of timeline.tracks) {
    if (track.kind !== "video" && track.kind !== "audio") continue;
    const volume = track.volume === undefined || !Number.isFinite(track.volume) ? 1 : Math.max(0, track.volume);
    tracks.push({
      trackId: track.id,
      kind: track.kind,
      volume,
      pan: resolveTrackPan(track),
      ...(track.limiter !== undefined ? { limiter: resolveAudioLimiter(track.limiter) } : {}),
    });
  }
  const master = timeline.masterAudio;
  const volumeDb = master?.volume === undefined || !Number.isFinite(master.volume) ? 0 : master.volume;
  return {
    tracks,
    master: {
      volumeDb,
      gain: masterAudioGain(timeline),
      ...(master?.limiter !== undefined ? { limiter: resolveAudioLimiter(master.limiter) } : {}),
      ...(master?.loudnessTargetLufs !== undefined ? { loudnessTargetLufs: master.loudnessTargetLufs } : {}),
    },
  };
}

/** 总线音量线性增益：缺省 1；按 dB 换算 10^(dB/20)，夹到主音量允许区间。 */
export function audioBusGain(bus: Pick<TimelineAudioBus, "volumeDb">): number {
  const volumeDb = bus.volumeDb;
  if (volumeDb === undefined || !Number.isFinite(volumeDb)) return 1;
  const clamped = Math.min(masterAudioVolumeDbBounds.max, Math.max(masterAudioVolumeDbBounds.min, volumeDb));
  return 10 ** (clamped / 20);
}

/** 轨道所属总线：busId 指向存在的 bus 时返回该 bus；未分配或引用不存在时返回 undefined。 */
export function resolveTrackBus(
  timeline: Pick<Timeline, "audioBuses">,
  track: Pick<TimelineTrack, "busId">,
): TimelineAudioBus | undefined {
  const busId = track.busId;
  if (busId === undefined) return undefined;
  return timeline.audioBuses?.find(bus => bus.id === busId);
}

/** 音频总线快照里的一条总线。 */
export interface AudioBusSnapshotEntry {
  busId: string;
  name?: string;
  /** 总线音量（dB），缺省 0。 */
  volumeDb: number;
  /** 总线音量线性增益，缺省 1。 */
  gain: number;
  muted: boolean;
  /** 总线限幅器生效值；该 bus 没有限幅器时缺省。 */
  limiter?: Required<TimelineAudioLimiter>;
  /** 分配到这组总线的轨道 id，按时间轴顺序。 */
  trackIds: string[];
}

/** 音频总线快照：预览与导出共用同一份 bus 取值与轨道分配。 */
export interface AudioBusSnapshot {
  buses: AudioBusSnapshotEntry[];
  /** 未分配总线、直接进入主总线的声音轨 id（含视频轨原声），按时间轴顺序。 */
  unassignedTrackIds: string[];
}

/**
 * 音频总线快照：汇总每条 bus 的音量/限幅/静音与分配到的轨道。
 * ACT: 只有音频轨参与总线分配（视频轨原声始终直接进主总线）；轨道自身的 muted/solo/hidden 由调用方按既有判定处理。
 */
export function audioBusSnapshot(timeline: Pick<Timeline, "tracks" | "audioBuses">): AudioBusSnapshot {
  const trackIdsByBusId = new Map<string, string[]>();
  for (const bus of timeline.audioBuses ?? []) trackIdsByBusId.set(bus.id, []);
  const unassignedTrackIds: string[] = [];
  for (const track of timeline.tracks) {
    if (track.kind !== "video" && track.kind !== "audio") continue;
    const bus = track.kind === "audio" ? resolveTrackBus(timeline, track) : undefined;
    if (bus) trackIdsByBusId.get(bus.id)!.push(track.id);
    else unassignedTrackIds.push(track.id);
  }
  const buses = (timeline.audioBuses ?? []).map(bus => {
    const volumeDb = bus.volumeDb === undefined || !Number.isFinite(bus.volumeDb) ? 0 : bus.volumeDb;
    return {
      busId: bus.id,
      ...(bus.name !== undefined ? { name: bus.name } : {}),
      volumeDb,
      gain: audioBusGain(bus),
      muted: bus.muted === true,
      ...(bus.limiter !== undefined ? { limiter: resolveAudioLimiter(bus.limiter) } : {}),
      trackIds: trackIdsByBusId.get(bus.id) ?? [],
    };
  });
  return { buses, unassignedTrackIds };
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
    return from.value + (to.value - from.value) * evaluateEasing(from.easing ?? "linear", progress);
  }
  return last.value;
}
