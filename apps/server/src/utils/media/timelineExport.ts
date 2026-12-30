// ACT: 时间轴→成片导出适配层。
// 本文件只把已经通过 validateTimeline 的 Timeline 映射为 fluent-ffmpeg 调用计划，
// 不启动进程、不读写工作区文件，也不依赖 data/tools 下的 videoComposer 插件。
import { existsSync } from "@easyvideogen/file";
import {
  audioBusGain,
  clipSpeed,
  clipText,
  createMediaTime,
  findTimelineEffect,
  frameRateToNumber,
  mediaTimeToSeconds,
  evaluateAnimationCurve,
  isValidEasing,
  isTrackAudibleUnderSolo,
  isTrackVisibleUnderSolo,
  masterAudioGain,
  masterEffectOrder,
  multicamWindows,
  normalizeTimelineEffectParams,
  resolveAudioLimiter,
  resolveClipSubtitleStyle,
  resolveSeamTransitionWindow,
  resolveTimelineDucking,
  resolveTrackBus,
  resolveTrackPan,
  sampleTimeMapSourceTicks,
  type AnimationCurve,
  type AnimationProperty,
  type MediaTime,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAudioBus,
  type TimelineAudioLimiter,
  type TimelineClip,
  type TimelineClipEffect,
  type TimelineEasing,
  type TimelineSeamTransition,
  type TimelineSubtitleStyle,
  type TimelineTrack,
  type TimelineTransitionKind,
} from "@easyvideogen/node-shared/timeline";
import { t } from "@/lib/i18n";
import { deliveryContractSchema, type DeliveryContract } from "./deliveryCheck";
import {
  audioPanFilter,
  clipEffectAudioFilters,
  clipEffectVideoFilters,
  type ClipEffectVideoFilterOptions,
  type ClipEffectWarning,
} from "./clipEffects";
import {
  multicamAngleGroupIds,
  resolveClipRenderWindows,
  timeMapSegmentsInWindow,
  type TimelineExportSegment,
} from "./timelineClipWindows";
import { bezierEasingExpression, expressionNumber } from "./timelineEasing";

export interface TimelineFfmpegCall {
  method: string;
  args: unknown[];
  undefinedArgs?: number[];
}

/**
 * 资产解析表中的一项。路由层负责把 assetRef.path 用工作区路径守卫解析成 absolutePath，
 * 并在这里带上存在性与 ffprobe 结果；适配层因此保持纯函数，不做 I/O。
 */
export interface TimelineAssetResolution {
  assetId: string;
  kind: TimelineAssetKind;
  path?: string;
  absolutePath?: string;
  /** false 表示资产文件在工作区内不存在；undefined 视为未知（由路由预检兜底）。 */
  exists?: boolean;
  width?: number;
  height?: number;
  /** ffprobe 回填的源媒体总时长（秒）；静态图片/文字无此字段。 */
  sourceDurationSeconds?: number;
  sampleAspectRatio?: string;
  sampleAspectRatioValue?: number;
  displayAspectRatio?: string;
  displayAspectRatioValue?: number;
  displayAspectRatioSource?: "stream" | "sar" | "unknown";
  /** 音/视频输入是否含音频流；undefined 时按源文件含音频处理，由 FFmpeg 校验。 */
  hasAudio?: boolean;
}

export interface TimelineExportWarning {
  code: string;
  message: string;
  clipId?: string;
  trackId?: string;
}

export interface BuildTimelineExportPlanInput {
  timeline: Timeline;
  assets: readonly TimelineAssetResolution[];
  /** 面板生命周期检查已判定缺失的 clip id；服务端仍会独立做文件存在性检查。 */
  missingClipIds?: readonly string[];
  allowMissing: boolean;
  outputAbsolutePath: string;
  outputRelativePath: string;
  width?: number;
  height?: number;
  /**
   * 滤镜能力：drawtext 优先，缺失时回退 libass subtitles；undefined 表示查询失败按 drawtext 处理。
   * `sidechainCompress` 描述 sidechaincompress 是否可用；undefined 按可用处理，false 时自动闪避回退普通音量。
   * `loudnorm` 描述 loudnorm 是否可用；undefined 按可用处理，false 时跳过响度目标并告警。
   * `geq`/`format` 描述自写万花筒实际构图滤镜是否可用；缺任一项才跳过并告警。
   */
  capabilities?: { drawtext: boolean; subtitles: boolean; sidechainCompress?: boolean; loudnorm?: boolean; geq?: boolean; format?: boolean };
  /** 回退 libass 时写入 ASS 字幕的工作区绝对路径。 */
  subtitleAbsolutePath?: string;
  /** drawtext 分支：每段文字写入独立文件时的路径前缀，实际文件名为 `<前缀>-<序号>.txt`。 */
  textFileBaseAbsolute?: string;
  /** 工作区根目录绝对路径；LUT 等需要读工作区文件的效果用它把效果参数里的相对路径解析成绝对路径。 */
  workspaceRoot?: string;
  /** 用户已明确同意“移除无法渲染的文字后导出”；false/省略时文字不可用直接失败。 */
  allowTextUnavailable?: boolean;
  /** 导出前已按画布归属排除的片段，只用于回传跳过清单。 */
  preSkippedClipIds?: readonly string[];
  /** 目标画幅（如 9:16）；有值时按 contain 适配源媒体，不拉伸。 */
  targetRatio?: string;
  /** 交付合同声音模式；none 跳过全部音频输入并在输出显式 -an。 */
  soundMode?: "native" | "post" | "none";
  /** ACT: 调用方已算好的有效输入（导出前证据与计划共用同一份计算）；缺省时本函数自行计算。 */
  effectiveInputs?: EffectiveExportInputs;
}

export interface TimelineExportPlan {
  calls: TimelineFfmpegCall[];
  operation: TimelineFfmpegCall;
  outputPath: string;
  durationSeconds: number;
  width: number;
  height: number;
  fps: string;
  fpsNumber: number;
  warnings: TimelineExportWarning[];
  missingClipIds: string[];
  skippedClipIds: string[];
  visualClipCount: number;
  textClipCount: number;
  audioClipCount: number;
  hasAudio: boolean;
  /** 本次导出实际采用的明确目标画幅；adaptive、缺失或多片段冲突时缺省。 */
  targetRatio?: string;
  /** 目标画幅与任一真实视觉输入不一致、已按 contain 等比补边；源画幅不可确认时缺省。 */
  aspectAdapted?: boolean;
  /** 交付合同声音模式；手动旧项目导出没有合同时为 undefined。 */
  soundMode?: "native" | "post" | "none";
  /** 交付合同为 sound.mode=none，导出后必须实测没有音频流。 */
  silent: boolean;
  /** 实际进入最终视觉输入的镜头血缘；交付核验只看这里，不回看原始时间轴。 */
  visualShots: { clipId: string; shotId?: string }[];
  /**
   * 实际进入最终视觉输出的片段与来源节点，按时间轴顺序逐片保留。
   * ACT: 同一节点被多个片段复用时必须保留多条，不能用节点 id 去重；隐藏/禁用/缺失/跳过片段不在这里。
   */
  visualSources: { clipId: string; nodeId?: string; canvasPath?: string; path?: string }[];
  /** 实际进入最终混音的音频输入路径、音量与来源；来源由输入所属轨道决定，不按路径推断。 */
  audioPaths: { clipId: string; path: string; volume: number; source: "native" | "post" }[];
  /** 实际渲染到成片的文字（含双语副行）；被 allowTextUnavailable 等规则跳过的不在这里。 */
  renderedTexts: { clipId: string; name?: string; text: string }[];
  /** 本次导出是否允许移除不可渲染文字；与 subtitles 合同互斥由交付核验判定。 */
  allowTextUnavailable: boolean;
  subtitleFile?: { path: string; content: string };
  textFiles?: { path: string; content: string }[];
}

export type MissingTimelineAsset = { clipId: string; assetPath: string };

/** 导出合同：重试必须沿用同一画布、目标画幅和用户已批准的降级许可。 */
export interface TimelineExportContract {
  canvasPath?: string;
  /** ACT: 导出启动时必须匹配的时间轴文档 revision；读取时不一致即拒绝，不再“读一次最新版就导出”。 */
  expectedTimelineRevision?: string;
  /** 入出点范围导出（tick）；两端同时出现才生效，重试沿用同一范围。 */
  rangeStartTicks?: number;
  rangeEndTicks?: number;
  targetRatio?: string;
  allowMissing?: boolean;
  allowTextUnavailable?: boolean;
  /** 用户当初明确批准跳过的缺失片段（绑定资产路径）；同 clipId 换了缺失资产也必须重新确认。 */
  approvedMissingAssets?: MissingTimelineAsset[];
  width?: number;
  height?: number;
  /** Agent 导出的交付合同；手动旧项目导出没有该字段。 */
  delivery?: DeliveryContract;
  /** true=Agent 导出，必须显式交付合同；手动旧项目导出保持兼容。 */
  agentExport?: boolean;
}

export function readTimelineExportContract(value: unknown): TimelineExportContract | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const text = (field: string) => typeof record[field] === "string" && (record[field] as string).trim() ? (record[field] as string).trim() : undefined;
  const dimension = (field: string) => typeof record[field] === "number" && Number.isInteger(record[field]) && (record[field] as number) >= 16 && (record[field] as number) <= 4096 ? record[field] as number : undefined;
  const canvasPath = text("canvasPath");
  const expectedTimelineRevision = text("expectedTimelineRevision");
  const tick = (field: string) => typeof record[field] === "number" && Number.isSafeInteger(record[field]) && (record[field] as number) >= 0 ? record[field] as number : undefined;
  const rangeStartTicks = tick("rangeStartTicks");
  const rangeEndTicks = tick("rangeEndTicks");
  const targetRatio = text("targetRatio");
  const width = dimension("width");
  const height = dimension("height");
  const approvedMissingAssets = Array.isArray(record.approvedMissingAssets)
    ? record.approvedMissingAssets.flatMap(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const clipId = (item as { clipId?: unknown }).clipId;
      const assetPath = (item as { assetPath?: unknown }).assetPath;
      return typeof clipId === "string" && clipId.trim() && clipId.length <= 256 && typeof assetPath === "string" && assetPath.length <= 4096
        ? [{ clipId, assetPath }]
        : [];
    })
    : undefined;
  const delivery = deliveryContractSchema.safeParse(record.delivery);
  const contract: TimelineExportContract = {
    ...(canvasPath ? { canvasPath } : {}),
    ...(expectedTimelineRevision ? { expectedTimelineRevision } : {}),
    ...(rangeStartTicks !== undefined ? { rangeStartTicks } : {}),
    ...(rangeEndTicks !== undefined ? { rangeEndTicks } : {}),
    ...(targetRatio ? { targetRatio } : {}),
    ...(typeof record.allowMissing === "boolean" ? { allowMissing: record.allowMissing } : {}),
    ...(typeof record.allowTextUnavailable === "boolean" ? { allowTextUnavailable: record.allowTextUnavailable } : {}),
    ...(approvedMissingAssets?.length ? { approvedMissingAssets } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(delivery.success ? { delivery: delivery.data } : {}),
    ...(typeof record.agentExport === "boolean" ? { agentExport: record.agentExport } : {}),
  };
  return Object.keys(contract).length ? contract : undefined;
}

export class TimelineTextUnavailableError extends Error {
  readonly clipIds: readonly string[];
  readonly data: { code: string; clipIds: string[]; count: number };
  readonly status = 400;
  readonly code = "TIMELINE_TEXT_UNAVAILABLE";

  constructor(clipIds: readonly string[]) {
    super(t`当前 FFmpeg 缺少文字渲染滤镜（drawtext/subtitles），${clipIds.length} 段文字无法导出；请更换支持 libfreetype/libass 的 FFmpeg，或明确选择“移除文字并导出”`);
    this.name = "TimelineTextUnavailableError";
    this.clipIds = [...clipIds];
    this.data = { code: this.code, clipIds: [...clipIds], count: clipIds.length };
  }
}

export class TimelineExportMissingError extends Error {
  readonly missing: readonly MissingTimelineAsset[];
  readonly data: { code: string; missing: MissingTimelineAsset[]; count: number };
  readonly status = 409;
  readonly code = "TIMELINE_EXPORT_MISSING";

  constructor(missing: readonly MissingTimelineAsset[]) {
    super(t`时间轴有 ${missing.length} 个片段资产缺失，无法导出成片`);
    this.name = "TimelineExportMissingError";
    this.missing = missing;
    this.data = { code: this.code, missing: missing.map(item => ({ ...item })), count: missing.length };
  }
}

export class TimelineExportSourceUnreadableError extends Error {
  readonly data: { code: string; clipId: string; assetPath: string };
  readonly status = 422;
  readonly code = "TIMELINE_EXPORT_SOURCE_UNREADABLE";

  constructor(clipId: string, assetPath: string) {
    super(t`无法读取片段「${clipId}」的源文件时长：${assetPath || clipId}`);
    this.name = "TimelineExportSourceUnreadableError";
    this.data = { code: this.code, clipId, assetPath };
  }
}

export type TimelineExportLimitAt = "duration" | "clipCount" | "commandLength";

export class TimelineExportLimitError extends Error {
  readonly status = 400;
  readonly data: { code: string; limit: number; actual: number; at: TimelineExportLimitAt };

  constructor(code: "TIMELINE_EXPORT_TOO_LONG" | "TIMELINE_EXPORT_TOO_MANY_CLIPS" | "TIMELINE_EXPORT_TOO_COMPLEX", limit: number, actual: number, at: TimelineExportLimitAt, message: string) {
    super(message);
    this.name = "TimelineExportLimitError";
    this.data = { code, limit, actual, at };
  }
}

const MAX_DIMENSION = 4096;

function seconds(time: MediaTime | undefined): number {
  return time ? mediaTimeToSeconds(time) : 0;
}

function evenDimension(value: number | undefined, fallback: number): number {
  const number = Number.isFinite(value) && value && value > 0 ? value : fallback;
  return Math.max(16, Math.min(MAX_DIMENSION, Math.round(number / 2) * 2));
}

function parseAspectRatio(value: string | undefined) {
  const match = value?.trim().match(/^(\d+)\s*[:/]\s*(\d+)$/);
  if (!match) return undefined;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  return numerator > 0 && denominator > 0 ? numerator / denominator : undefined;
}

/**
 * 成片真实像素比例是否与明确目标比例一致。
 * ACT: 与导出计划共用 0.5% 画幅容差；targetRatio 缺失/非法时返回 false，不能把 adaptive 当成已证明。
 */
export function targetAspectRatioMatches(width: number, height: number, targetRatio: string | undefined) {
  const target = parseAspectRatio(targetRatio);
  if (!target || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  return Math.abs(width / height - target) / target <= 0.005;
}

function clipEndSeconds(clip: TimelineClip): number {
  return seconds(clip.start) + seconds(clip.duration);
}

function timelineDurationSeconds(timeline: Timeline): number {
  let duration = 0;
  for (const track of timeline.tracks) {
    if (track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      duration = Math.max(duration, clipEndSeconds(clip));
    }
  }
  return duration;
}

function targetKey(asset: TimelineAssetResolution): string[] {
  return [
    `id:${asset.assetId}`,
    asset.path ? `path:${asset.path.replaceAll("\\", "/").replace(/^\.?\//, "")}` : "",
  ].filter(Boolean);
}

function buildAssetIndex(assets: readonly TimelineAssetResolution[]) {
  const byId = new Map<string, TimelineAssetResolution | null>();
  const byPath = new Map<string, TimelineAssetResolution>();
  for (const asset of assets) {
    for (const key of targetKey(asset)) {
      if (key.startsWith("id:")) {
        const id = key.slice(3);
        const existing = byId.get(id);
        // ACT: 同一 assetId 对应不同路径时不能后写覆盖前写；标记为歧义，交给 path 解析。
        if (existing === undefined) byId.set(id, asset);
        else if (existing && existing.path !== asset.path) byId.set(id, null);
      } else byPath.set(key.slice(5), asset);
    }
  }
  return { byId, byPath };
}

function resolveClipAsset(clip: TimelineClip, index: ReturnType<typeof buildAssetIndex>): TimelineAssetResolution | undefined {
  // ACT: 路径比 assetId 更具体；assetId 冲突时先按 path 解析，绝不静默用另一份合法素材。
  const path = clip.assetRef.path?.replaceAll("\\", "/").replace(/^\.?\//, "");
  if (path) {
    const byPath = index.byPath.get(path);
    if (byPath) return byPath;
  }
  return index.byId.get(clip.assetRef.assetId) ?? undefined;
}

/** 把缺失 clip id 映射为可展示的资产路径；解析表没有路径时回落到 clip 自带的 assetRef.path。 */
export function describeMissingClips(timeline: Timeline, assets: readonly TimelineAssetResolution[], missingClipIds: readonly string[]): MissingTimelineAsset[] {
  const index = buildAssetIndex(assets);
  const pending = new Set(missingClipIds);
  const details: MissingTimelineAsset[] = [];
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (!pending.delete(clip.id)) continue;
      details.push({ clipId: clip.id, assetPath: clip.assetRef.path ?? resolveClipAsset(clip, index)?.path ?? "" });
    }
  }
  for (const clipId of pending) details.push({ clipId, assetPath: "" });
  return details;
}

/** 缺失判定：面板声明、解析表存在性、解析表缺少绝对路径三者任一成立。 */
export function findMissingClipIds(input: {
  timeline: Timeline;
  assets: readonly TimelineAssetResolution[];
  missingClipIds?: readonly string[];
}): string[] {
  const index = buildAssetIndex(input.assets);
  const declared = new Set(input.missingClipIds ?? []);
  const missing = new Set<string>();
  for (const track of input.timeline.tracks) {
    if (track.hidden) continue;
    // ACT: 被 solo 收窄掉的轨道不参与成片，其缺失资产也不该阻断导出（与 hidden 同口径）。
    if (track.kind === "video" && !isTrackVisibleUnderSolo(input.timeline, track)) continue;
    if (track.kind === "audio" && !isTrackAudibleUnderSolo(input.timeline, track)) continue;
    // ACT: 静音总线上的音频轨不会进入成片，其缺失素材也不该阻断导出（与 hidden/solo 同口径）。
    if (track.kind === "audio" && track.busId) {
      const bus = input.timeline.audioBuses?.find(item => item.id === track.busId);
      if (bus?.muted === true) continue;
    }
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      if (declared.has(clip.id)) {
        missing.add(clip.id);
        continue;
      }
      if (clip.assetRef.kind === "text") continue;
      const asset = resolveClipAsset(clip, index);
      if (!asset || asset.exists === false || !asset.absolutePath) missing.add(clip.id);
    }
  }
  return [...missing];
}

/**
 * 音频变速滤镜链：单级 atempo 只接受 0.5–2 倍，超出范围用多级串联。
 * atempo 保持音高不变，0.1–10 倍最多 5 级；变速后音频时长与视频 setpts 一致。
 */
function atempoChain(speed: number): string[] {
  const factors: number[] = [];
  let remaining = speed;
  while (remaining > 2 + 1e-9) {
    factors.push(2);
    remaining /= 2;
  }
  while (remaining < 0.5 - 1e-9) {
    factors.push(0.5);
    remaining /= 0.5;
  }
  factors.push(remaining);
  return factors.map(factor => `atempo=${expressionNumber(factor)}`);
}

/**
 * 动画表达式里的片段局部时间占位符；生成具体滤镜时替换成 t / T / (t-start) 等时基变量。
 * 表达式里其它内容只能是数值、函数名与固定枚举，用户文本永不进入表达式。
 */
const ANIMATION_TIME_TOKEN = "#time#";

/** 单属性表达式字符上限；超过时该属性静态降级并 warning，避免把命令行撑爆。 */
// ACT: 贝塞尔缓动编译成分段线性表达式后单段约 1.7k 字符；上限放到 12000，仍受整轴 12000 预算约束。
const MAX_ANIMATION_EXPRESSION_LENGTH = 12000;

/** 整条时间轴的动画表达式字符总预算。 */
const MAX_ANIMATION_EXPRESSION_BUDGET = 12000;

/** 单属性关键帧数量上限；超过时静态降级并 warning，不静默丢动画。 */
const MAX_ANIMATION_KEYFRAMES = 32;

/** 逐像素 alpha 计算（不透明度动画、crossfade/wipe 遮罩）按“画幅像素 × 帧数”限制成本；超限时降级并 warning。 */
const MAX_OPACITY_ANIMATION_PIXEL_FRAMES = 2_000_000_000;

/** 单片段速度曲线拆段数上限：超过时只是提示命令较长，仍按实际控制点导出，不静默丢段。 */
const MAX_TIME_MAP_EXPORT_SEGMENTS = 64;

/** 旋转表达式里角度到弧度的换算系数（π/180）。 */
const DEGREES_TO_RADIANS = Math.PI / 180;

const animationPropertyLabels: Record<string, string> = {
  "position.x": "水平位置",
  "position.y": "垂直位置",
  "scale.x": "水平缩放",
  "scale.y": "垂直缩放",
  rotation: "旋转",
  opacity: "不透明度",
  volume: "音量",
};

/** 逗号在滤镜链里是分隔符，即使写在单引号内也统一转义，避免表达式把滤镜链截断。 */
function escapeFilterExpression(expression: string): string {
  return expression.replaceAll(",", "\\,");
}

/** 片段局部时间表达式里的占位符替换；调用方给出的时基变量必须来自固定字面量，不能拼接用户文本。 */
function materializeExpression(expression: string, timeToken: string): string {
  return escapeFilterExpression(expression.replaceAll(ANIMATION_TIME_TOKEN, timeToken));
}

/**
 * 缓动曲线：枚举与 evaluateAnimationCurve 的 ease 实现逐一对应，step 在一段内保持起始值；
 * 自定义贝塞尔走分段线性近似的 FFmpeg 表达式（精度取舍见 timelineEasing）。
 */
function easingExpression(easing: TimelineEasing, progress: string): string {
  if (typeof easing === "object") return bezierEasingExpression(easing, progress);
  const value = `(${progress})`;
  switch (easing) {
    case "easeIn":
      return `${value}*${value}`;
    case "easeOut":
      return `1-(1-${value})*(1-${value})`;
    case "easeInOut":
      return `if(lt(${value},0.5),2*${value}*${value},1-2*(1-${value})*(1-${value}))`;
    case "step":
      return "0";
    case "linear":
    default:
      return value;
  }
}

/** 转场进度表达式：局部时间在 [offset, offset+span] 内取 0→1，其余夹到 0/1。 */
function transitionProgressExpression(timeToken: string, offsetSeconds: number, spanSeconds: number): string {
  const span = expressionNumber(Math.max(spanSeconds, 1e-6));
  const local = offsetSeconds > 0 ? `(${timeToken}-${expressionNumber(offsetSeconds)})` : timeToken;
  return `min(1,max(0,${local}/${span}))`;
}

/** 转场入场/出场缓动后的进度；缓动表达式与预览 evaluateAnimationCurve 的 ease 实现逐一对应。 */
function easedTransitionProgress(easing: TimelineEasing, timeToken: string, offsetSeconds: number, spanSeconds: number): string {
  return easingExpression(easing, transitionProgressExpression(timeToken, offsetSeconds, spanSeconds));
}

/**
 * 片段局部时间的滤镜变量：`t`/`T` 加上窗口偏移；偏移 0 时保持原变量，保证无新字段时滤镜串逐字节不变。
 * ACT: 头部延伸让窗口起点早于片段起点（负偏移），多机位裁窗让窗口起点晚于片段起点（正偏移）。
 */
function offsetTimeToken(base: "t" | "T", shiftSeconds: number): string {
  if (Math.abs(shiftSeconds) < 1e-9) return base;
  const value = expressionNumber(Math.abs(shiftSeconds));
  return shiftSeconds > 0 ? `(${base}+${value})` : `(${base}-${value})`;
}

/**
 * crossfade 的 alpha 系数：入场从透明到不透明、出场回到透明，与**下层画面/背景**合成。
 * 同轨相邻片段不重叠，模型没有 A/B 双源重叠，因此这不是接缝交叉淡化。
 */
function crossfadeAlphaExpression(transition: ResolvedTransition, clipDuration: number, timeToken = "T"): string {
  const entry = easedTransitionProgress(transition.easing, timeToken, 0, transition.span);
  const exit = easedTransitionProgress(transition.easing, timeToken, Math.max(0, clipDuration - transition.span), transition.span);
  return `(${entry})*(1-(${exit}))`;
}

/**
 * wipe 的 alpha 系数：入场按 direction 从一侧揭开（遮罩逐渐扩大），出场用透明度收尾。
 * direction 表示揭开起始边：left 从左缘、right 从右缘、up 从下缘、down 从上缘；
 * 遮罩以片段自身画幅为界（未缩放片段与预览的 clip-path inset 同口径）。
 */
function wipeAlphaExpression(transition: ResolvedTransition, clipDuration: number, timeToken = "T"): string {
  const entry = easedTransitionProgress(transition.easing, timeToken, 0, transition.span);
  const exit = easedTransitionProgress(transition.easing, timeToken, Math.max(0, clipDuration - transition.span), transition.span);
  const reveal = transition.direction === "right"
    ? `gt(X,W*(1-(${entry})))`
    : transition.direction === "up"
      ? `gt(Y,H*(1-(${entry})))`
      : transition.direction === "down"
        ? `lt(Y,H*(${entry}))`
        : `lt(X,W*(${entry}))`;
  return `(1-(${exit}))*${reveal}`;
}

/**
 * slide 的归一化位移：direction 是入场运动方向，从画布外滑入到最终位置，出场继续沿同方向滑出。
 * 位移叠加在 position 关键帧表达式上，不改动原有动画曲线。
 */
function slideOffsetExpression(transition: ResolvedTransition, clipDuration: number, localTimeToken: string): string {
  const entry = easedTransitionProgress(transition.easing, localTimeToken, 0, transition.span);
  const exit = easedTransitionProgress(transition.easing, localTimeToken, Math.max(0, clipDuration - transition.span), transition.span);
  const along = `((1-(${entry}))-(${exit}))`;
  return transition.direction === "left" || transition.direction === "up" ? along : `(-1*${along})`;
}

/**
 * 接缝窗口内的 alpha 表达式：right 侧的 crossDissolve 用 alpha 渐变、wipe 用逐像素遮罩；
 * slide 不改 alpha，left 侧始终保持不透明（source-over 下才是正确的 A/B 叠化）。
 */
function seamAlphaExpression(seam: SeamRenderInfo, localWindowStart: number): string | undefined {
  const span = seam.windowEnd - seam.windowStart;
  if (span <= 0) return undefined;
  const progress = easedTransitionProgress(seam.easing, "T", localWindowStart, span);
  if (seam.kind === "crossDissolve") return `min(1,max(0,(${progress})))`;
  if (seam.kind !== "wipe") return undefined;
  return seam.direction === "right"
    ? `gt(X,W*(1-(${progress})))`
    : seam.direction === "up"
      ? `gt(Y,H*(1-(${progress})))`
      : seam.direction === "down"
        ? `lt(Y,H*(${progress}))`
        : `lt(X,W*(${progress}))`;
}

/** 接缝 slide 的归一化位移：right 从反方向滑入，left 沿运动方向滑出。 */
function seamSlideOffsetExpression(seam: SeamRenderInfo): { axis: "x" | "y"; expression: string } {
  const span = seam.windowEnd - seam.windowStart;
  const progress = span > 0 ? easedTransitionProgress(seam.easing, "t", seam.windowStart, span) : "1";
  const sign = seam.direction === "left" || seam.direction === "up" ? 1 : -1;
  const expression = seam.role === "right"
    ? `(${expressionNumber(sign)}*(1-(${progress})))`
    : `(${expressionNumber(-sign)}*(${progress}))`;
  return { axis: seam.direction === "left" || seam.direction === "right" ? "x" : "y", expression };
}

/**
 * 把关键帧曲线编译成 FFmpeg 表达式：局部时间落在 [t_i, t_(i+1)) 时按该段缓动插值，
 * 首帧之前取首帧值、末帧之后取末帧值，与 evaluateAnimationCurve 的边界一致。
 */
function buildAnimationExpression(keyframes: AnimationCurve["keyframes"]): string {
  const points = keyframes.map(keyframe => ({
    time: seconds(keyframe.time),
    value: keyframe.value,
    easing: keyframe.easing ?? "linear",
  }));
  const token = ANIMATION_TIME_TOKEN;
  const last = points[points.length - 1]!;
  let expression = expressionNumber(last.value);
  for (let index = points.length - 2; index >= 0; index -= 1) {
    const from = points[index]!;
    const to = points[index + 1]!;
    const span = to.time - from.time;
    const segment = from.easing === "step" || span <= 0
      ? expressionNumber(from.value)
      : `${expressionNumber(from.value)}+${expressionNumber(to.value - from.value)}*(${easingExpression(from.easing, `(${token}-${expressionNumber(from.time)})/${expressionNumber(span)}`)})`;
    expression = `if(lt(${token},${expressionNumber(to.time)}),${segment},${expression})`;
  }
  return `if(lt(${token},${expressionNumber(points[0]!.time)}),${expressionNumber(points[0]!.value)},${expression})`;
}

/** 片段属性解析结果：静态值 + 可选的局部时间表达式（含占位符）。 */
interface ResolvedScalar {
  /** 静态值；有动画时为曲线首帧值，与预览首帧一致。 */
  value: number;
  /** 含 ANIMATION_TIME_TOKEN 的局部时间表达式；静态属性缺省。 */
  expression?: string;
  /** 曲线关键帧极值；缓动均单调，端点即极值，用于计算静态布框。 */
  min?: number;
  max?: number;
}

interface AnimationBudget {
  remaining: number;
}

/** 首帧静态值：没有动画曲线时用静态值，有曲线时取局部 0 秒处，与预览首帧一致。 */
function firstFrameValue(clip: TimelineClip, property: AnimationProperty, fallback: number): number {
  const curve = clip.animations?.find(item => item.property === property);
  if (!curve) return fallback;
  return evaluateAnimationCurve(curve, createMediaTime(0, clip.start.timebase));
}

function degradeAnimation(warnings: TimelineExportWarning[], clip: TimelineClip, code: string, message: string): void {
  warnings.push({ code, message, clipId: clip.id });
}

/** 所有关键帧数值相同的曲线等价于静态值：不生成表达式，避免无意义的动态滤镜与组合降级。 */
function isConstantCurve(curve: AnimationCurve): boolean {
  const first = curve.keyframes[0]!.value;
  const tolerance = Math.max(1, Math.abs(first)) * 1e-9;
  return curve.keyframes.every(keyframe => Math.abs(keyframe.value - first) <= tolerance);
}

function resolveScalarAnimation(
  clip: TimelineClip,
  property: AnimationProperty,
  fallback: number,
  warnings: TimelineExportWarning[],
  budget: AnimationBudget,
): ResolvedScalar {
  const curve = clip.animations?.find(item => item.property === property);
  if (!curve || !curve.keyframes.length) return { value: fallback };
  const label = animationPropertyLabels[property] ?? property;
  const first = curve.keyframes[0]!.value;
  if (curve.keyframes.length === 1 || isConstantCurve(curve)) return { value: first };
  if (curve.keyframes.some(keyframe => keyframe.easing !== undefined && !isValidEasing(keyframe.easing))) {
    degradeAnimation(warnings, clip, "animation-easing-unsupported", t`关键帧缓动方式不受支持，属性「${label}」已按首帧静态合成`);
    return { value: first };
  }
  if (curve.keyframes.length > MAX_ANIMATION_KEYFRAMES) {
    degradeAnimation(warnings, clip, "animation-too-complex", t`关键帧数量超过导出上限（${MAX_ANIMATION_KEYFRAMES}），属性「${label}」已按首帧静态合成`);
    return { value: first };
  }
  const expression = buildAnimationExpression(curve.keyframes);
  if (expression.length > MAX_ANIMATION_EXPRESSION_LENGTH || expression.length > budget.remaining) {
    degradeAnimation(warnings, clip, "animation-too-complex", t`关键帧动画过于复杂，属性「${label}」已按首帧静态合成`);
    return { value: first };
  }
  budget.remaining -= expression.length;
  const values = curve.keyframes.map(keyframe => keyframe.value);
  return { value: first, expression, min: Math.min(...values), max: Math.max(...values) };
}

interface ResolvedTransform {
  position: { x: ResolvedScalar; y: ResolvedScalar };
  scale: { x: ResolvedScalar; y: ResolvedScalar };
  rotation: ResolvedScalar;
  opacity: ResolvedScalar;
}

/**
 * 解析片段变换。animation=true 时把关键帧编译为 FFmpeg 表达式；false 时（文字烧录等
 * 无法逐帧变换的路径）只取首帧值，并由调用方给出静态降级 warning。
 */
function resolveTransform(
  clip: TimelineClip,
  warnings: TimelineExportWarning[],
  budget: AnimationBudget,
  options: { animation: boolean } = { animation: true },
): ResolvedTransform {
  const transform = clip.transform ?? {};
  const resolve = (property: AnimationProperty, fallback: number): ResolvedScalar => options.animation
    ? resolveScalarAnimation(clip, property, fallback, warnings, budget)
    : { value: firstFrameValue(clip, property, fallback) };
  const position = {
    x: resolve("position.x", transform.position?.x ?? 0.5),
    y: resolve("position.y", transform.position?.y ?? 0.5),
  };
  const scale = {
    x: resolve("scale.x", transform.scale?.x ?? 1),
    y: resolve("scale.y", transform.scale?.y ?? 1),
  };
  const rotation = resolve("rotation", transform.rotation ?? 0);
  const opacity = resolve("opacity", transform.opacity ?? 1);
  if (options.animation) {
    for (const curve of clip.animations ?? []) {
      // ACT: 属性名来自时间轴文件，只认自有表项；不能用 `in` 走原型链，也不能把属性名拼进滤镜。
      if (!Object.prototype.hasOwnProperty.call(animationPropertyLabels, curve.property)) {
        degradeAnimation(warnings, clip, "animation-property-unsupported", t`片段含不支持的动画属性，该属性已忽略`);
      }
    }
  }
  if (transform.anchor && (Math.abs(transform.anchor.x - 0.5) > 1e-6 || Math.abs(transform.anchor.y - 0.5) > 1e-6)) {
    warnings.push({
      code: "anchor-unsupported",
      message: t`变换锚点暂不支持，已按画面中心锚点合成`,
      clipId: clip.id,
    });
  }
  return { position, scale, rotation, opacity };
}

interface ResolvedVolume {
  /** 静态音量（首帧曲线值 × 轨道音量）；有动画时供计划证据使用。 */
  value: number;
  /** 曲线内可达的最大音量（×轨道音量）；交付可听性按它判定，避免“首帧静音”误判成不可听。 */
  max: number;
  /** 含占位符的局部时间表达式；静态音量缺省。 */
  expression?: string;
}

function resolveClipVolume(
  clip: TimelineClip,
  trackVolume: number,
  warnings: TimelineExportWarning[],
  budget: AnimationBudget,
): ResolvedVolume {
  const track = Math.max(0, trackVolume);
  const baseVolume = Math.max(0, clip.volume ?? 1) * track;
  const curve = clip.animations?.find(item => item.property === "volume");
  if (!curve || !curve.keyframes.length) return { value: baseVolume, max: baseVolume };
  // 与预览一致：音量曲线覆盖片段基础音量，只再乘轨道音量。
  const first = Math.max(0, curve.keyframes[0]!.value) * track;
  if (curve.keyframes.length === 1 || isConstantCurve(curve)) return { value: first, max: first };
  if (curve.keyframes.some(keyframe => keyframe.easing !== undefined && !isValidEasing(keyframe.easing))) {
    degradeAnimation(warnings, clip, "animation-easing-unsupported", t`关键帧缓动方式不受支持，属性「音量」已按首帧静态合成`);
    return { value: first, max: first };
  }
  if (curve.keyframes.length > MAX_ANIMATION_KEYFRAMES) {
    degradeAnimation(warnings, clip, "animation-too-complex", t`关键帧数量超过导出上限（${MAX_ANIMATION_KEYFRAMES}），属性「音量」已按首帧静态合成`);
    return { value: first, max: first };
  }
  const expression = buildAnimationExpression(curve.keyframes);
  if (expression.length > MAX_ANIMATION_EXPRESSION_LENGTH || expression.length > budget.remaining) {
    degradeAnimation(warnings, clip, "animation-too-complex", t`关键帧动画过于复杂，属性「音量」已按首帧静态合成`);
    return { value: first, max: first };
  }
  budget.remaining -= expression.length;
  const max = Math.max(0, ...curve.keyframes.map(keyframe => keyframe.value)) * track;
  return { value: first, max, expression: track === 1 ? expression : `(${expression})*${expressionNumber(track)}` };
}

/** 数据模型允许的转场 kind；未知 kind（手改文件等）仍按无转场降级并 warning。 */
const supportedTransitionKinds: ReadonlySet<string> = new Set(["fade", "crossfade", "slide", "wipe", "dipToBlack"]);

type TransitionDirection = "left" | "right" | "up" | "down";

/** crossfade/slide/wipe 的合成参数；fade/dipToBlack 继续走原有的淡变/黑场路径。 */
interface ResolvedTransition {
  kind: "crossfade" | "slide" | "wipe";
  /** 入场与出场各自的秒数，按片段时长一半封顶，与预览 sampleTransition 同口径。 */
  span: number;
  easing: TimelineEasing;
  direction: TransitionDirection;
}

/**
 * 转场时长：入场与出场各占 duration，短片段压到片段一半。未知 kind 给 warning 并按无转场处理，
 * 不静默改变画面。
 */
function transitionSpanSeconds(
  clip: TimelineClip,
  warnings: TimelineExportWarning[],
): { kind: TimelineTransitionKind; span: number } | undefined {
  const transition = clip.transition;
  if (!transition) return undefined;
  if (!supportedTransitionKinds.has(transition.kind)) {
    warnings.push({
      code: "transition-unsupported",
      message: t`转场 ${transition.kind} 暂不支持，已跳过并直接切换`,
      clipId: clip.id,
    });
    return undefined;
  }
  const span = Math.min(seconds(transition.duration), seconds(clip.duration) / 2);
  return span > 0 ? { kind: transition.kind, span } : undefined;
}

/** fade/dipToBlack 的出入场秒数；也是未设置 audioFade 时音频淡变的回退值。 */
function fadeDurationSeconds(clip: TimelineClip, warnings: TimelineExportWarning[]): number {
  const resolved = transitionSpanSeconds(clip, warnings);
  if (!resolved) return 0;
  return resolved.kind === "fade" || resolved.kind === "dipToBlack" ? resolved.span : 0;
}

interface ResolvedTransitionSettings {
  /** fade/dipToBlack 的出入场秒数；crossfade/slide/wipe 为 0（音频淡变不回退到这三种）。 */
  fade: number;
  dipToBlack: boolean;
  transition?: ResolvedTransition;
}

/**
 * 一次解析片段转场，避免同一片段在视觉/音频路径里重复产出同一条 warning。
 * crossfade/slide/wipe 的缓动缺省与预览一致：crossfade 用 easeInOut，slide/wipe 用 linear；
 * 显式 easing 原值生效，不认识的缓动按 linear 合成。
 * crossfade 只与本层下方的画面/背景做 alpha 叠化：同轨片段不重叠，模型里没有 A/B 双源重叠，
 * 不是接缝交叉淡化。
 */
function resolveTransitionSettings(clip: TimelineClip, warnings: TimelineExportWarning[]): ResolvedTransitionSettings {
  const resolved = transitionSpanSeconds(clip, warnings);
  if (!resolved) return { fade: 0, dipToBlack: false };
  if (resolved.kind === "fade" || resolved.kind === "dipToBlack") {
    return { fade: resolved.span, dipToBlack: resolved.kind === "dipToBlack" };
  }
  const requested = clip.transition?.easing;
  const fallback: TimelineEasing = resolved.kind === "crossfade" ? "easeInOut" : "linear";
  const easing: TimelineEasing = requested === undefined ? fallback : isValidEasing(requested) ? requested : "linear";
  return {
    fade: 0,
    dipToBlack: false,
    transition: { kind: resolved.kind, span: resolved.span, easing, direction: clip.transition?.direction ?? "left" },
  };
}

/** 动画属性的关键帧极值；所有缓动都单调，因此端点即极值。 */
function scalarExtremes(scalar: ResolvedScalar, fallback: number): { min: number; max: number } {
  const min = scalar.min ?? fallback;
  const max = scalar.max ?? fallback;
  return { min: Math.min(min, max), max: Math.max(min, max) };
}

/**
 * 等比缩放动画判定：两条缩放曲线按各自最大值归一后逐点相同，先旋转再逐帧等比缩放
 * 才与“逐帧布框后再旋转”等价；归一后不同则两者不能同链实现。
 */
function proportionalScaleAnimation(clip: TimelineClip): boolean {
  const scaleX = clip.animations?.find(item => item.property === "scale.x");
  const scaleY = clip.animations?.find(item => item.property === "scale.y");
  if (!scaleX?.keyframes.length || !scaleY?.keyframes.length) return false;
  const maxX = Math.max(...scaleX.keyframes.map(keyframe => keyframe.value));
  const maxY = Math.max(...scaleY.keyframes.map(keyframe => keyframe.value));
  if (!(maxX > 0) || !(maxY > 0)) return false;
  const ticks = [...new Set([...scaleX.keyframes, ...scaleY.keyframes].map(keyframe => keyframe.time.ticks))].sort((left, right) => left - right);
  const samples = [...ticks];
  for (let index = 0; index < ticks.length - 1; index += 1) samples.push(Math.floor((ticks[index]! + ticks[index + 1]!) / 2));
  const timebase = clip.start.timebase;
  return samples.every(sample => {
    const time = createMediaTime(sample, timebase);
    return Math.abs(evaluateAnimationCurve(scaleX, time) / maxX - evaluateAnimationCurve(scaleY, time) / maxY) <= 1e-4;
  });
}

/** 旋转区间内的最大外接尺寸；rotate 的 ow/oh 只在初始化时求值，必须给整段动画的固定上限。 */
function rotationBoxSize(inputWidth: number, inputHeight: number, minRadians: number, maxRadians: number): { width: number; height: number } {
  const low = Math.min(minRadians, maxRadians);
  const high = Math.max(minRadians, maxRadians);
  const range = high - low;
  if (!Number.isFinite(range) || range >= Math.PI * 2) {
    const diagonal = Math.ceil(Math.hypot(inputWidth, inputHeight)) + 2;
    return { width: diagonal, height: diagonal };
  }
  const steps = Math.max(1, Math.min(720, Math.ceil(range / (Math.PI / 180))));
  let width = 0;
  let height = 0;
  for (let index = 0; index <= steps; index += 1) {
    const angle = low + (range * index) / steps;
    const cos = Math.abs(Math.cos(angle));
    const sin = Math.abs(Math.sin(angle));
    width = Math.max(width, cos * inputWidth + sin * inputHeight);
    height = Math.max(height, sin * inputWidth + cos * inputHeight);
  }
  return { width: Math.max(2, Math.ceil(width) + 2), height: Math.max(2, Math.ceil(height) + 2) };
}

interface RotationStage {
  filter: string;
  width: number;
  height: number;
}

/** 旋转滤镜：角度可逐帧求值，外接尺寸取整段动画的固定上限，避免旋转过程被裁切。 */
function buildRotationStage(item: VisualInput, inputWidth: number, inputHeight: number, timeToken = "t"): RotationStage {
  const rotation = item.transform.rotation;
  const angle = rotation.expression
    ? `(${materializeExpression(rotation.expression, timeToken)})*${expressionNumber(DEGREES_TO_RADIANS)}`
    : expressionNumber(rotation.value * DEGREES_TO_RADIANS);
  const limits = scalarExtremes(rotation, rotation.value);
  const box = rotationBoxSize(inputWidth, inputHeight, limits.min * DEGREES_TO_RADIANS, limits.max * DEGREES_TO_RADIANS);
  return {
    filter: `rotate=angle='${angle}':ow=${box.width}:oh=${box.height}:c=none`,
    width: box.width,
    height: box.height,
  };
}

/** 单轴缩放比例（相对画布）；未动画的一侧输出静态常量。 */
function scaleFactorExpression(scalar: ResolvedScalar): string {
  return scalar.expression ? `clip(${scalar.expression},0.01,64)` : expressionNumber(Math.max(0.01, Math.min(64, scalar.value)));
}

/** 逐帧布框：宽度/高度表达式由画布尺寸、缩放曲线与固定小数位拼出，不含用户文本。 */
function dynamicScaleFilter(item: VisualInput, width: number, height: number, timeToken = "t"): string {
  const scaleX = materializeExpression(`min(8192,max(2,${expressionNumber(width)}*${scaleFactorExpression(item.transform.scale.x)}))`, timeToken);
  const scaleY = materializeExpression(`min(8192,max(2,${expressionNumber(height)}*${scaleFactorExpression(item.transform.scale.y)}))`, timeToken);
  return `scale=w='${scaleX}':h='${scaleY}':force_original_aspect_ratio=decrease:eval=frame`;
}

/** 先旋转后逐帧等比缩放：缩放系数相对整段动画的最大值，保证只做等比放大/缩小。 */
function postRotationScaleFilter(scale: ResolvedScalar, maxScale: number, boxWidth: number, boxHeight: number, timeToken = "t"): string {
  const source = scale.expression;
  if (!source) return "";
  const ratio = `clip((${source})/${expressionNumber(Math.max(0.01, maxScale))},0.001,64)`;
  const filterWidth = materializeExpression(`min(8192,max(2,${expressionNumber(boxWidth)}*${ratio}))`, timeToken);
  const filterHeight = materializeExpression(`min(8192,max(2,${expressionNumber(boxHeight)}*${ratio}))`, timeToken);
  return `scale=w='${filterWidth}':h='${filterHeight}':eval=frame`;
}

/**
 * 覆盖层位置表达式：位置为画布归一化坐标，换算成像素后让覆盖层中心落在目标点。
 * offsetExpression 是叠加在归一化位置上的转场位移（按全局时间 t 写出），两段拼好后统一转义逗号，
 * 避免关键帧表达式里的 `if(lt(...))` 把滤镜链截断。
 */
function overlayPositionExpression(
  scalar: ResolvedScalar,
  axis: "x" | "y",
  canvasSize: number,
  startSeconds: number,
  offsetExpression?: string,
): string {
  // ACT: 归一化位置按目标轴尺寸换算，画布尺寸参数保留以维持调用形状。
  void canvasSize;
  const size = axis === "x" ? "W" : "H";
  const own = axis === "x" ? "w" : "h";
  if (!offsetExpression) {
    if (!scalar.expression) return `${size}*${scalar.value.toFixed(6)}-${own}/2`;
    const timeToken = startSeconds > 0 ? `(t-${expressionNumber(startSeconds)})` : "t";
    return `${size}*(${materializeExpression(scalar.expression, timeToken)})-${own}/2`;
  }
  const timeToken = startSeconds > 0 ? `(t-${expressionNumber(startSeconds)})` : "t";
  const position = scalar.expression
    ? scalar.expression.replaceAll(ANIMATION_TIME_TOKEN, timeToken)
    : expressionNumber(scalar.value);
  return escapeFilterExpression(`${size}*(${position}+${offsetExpression})-${own}/2`);
}

function escapeFilterText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "\\'")
    .replaceAll(":", "\\:")
    .replaceAll("%", "\\%")
    .replace(/\r?\n/g, " ");
}

function escapeFontPath(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll(":", "\\:").replaceAll("'", "\\'");
}

const cjk = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

/** 跨平台默认字体：优先使用系统自带 CJK 字体，避免 drawtext 无 fontconfig 时找不到字形。 */
function systemFontFile(text: string, bold = false): string | undefined {
  const candidates = cjk.test(text)
    ? process.platform === "win32"
      ? bold ? ["C:/Windows/Fonts/msyhbd.ttc", "C:/Windows/Fonts/simhei.ttf", "C:/Windows/Fonts/msyh.ttc"] : ["C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simhei.ttf", "C:/Windows/Fonts/simsun.ttc"]
      : process.platform === "darwin"
        ? ["/System/Library/Fonts/PingFang.ttc", "/System/Library/Fonts/STHeiti Medium.ttc", "/System/Library/Fonts/Supplemental/Arial Unicode.ttf"]
        : ["/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc", "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"]
    : process.platform === "win32"
      ? bold ? ["C:/Windows/Fonts/arialbd.ttf", "C:/Windows/Fonts/arial.ttf"] : ["C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/segoeui.ttf"]
      : process.platform === "darwin"
        ? ["/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/Helvetica.ttc"]
        : ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"];
  return candidates.find(candidate => existsSync(candidate));
}

function assTime(value: number): string {
  const centiseconds = Math.max(0, Math.round(value * 100));
  const hours = Math.floor(centiseconds / 360000);
  const minutes = Math.floor(centiseconds / 6000) % 60;
  const secondsValue = Math.floor(centiseconds / 100) % 60;
  const fraction = centiseconds % 100;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(secondsValue).padStart(2, "0")}.${String(fraction).padStart(2, "0")}`;
}

/** 实际烧录到成片里的文字：正文 + 可选双语副行；字体判定、ASS、drawtext 与导出证据必须共用这一份文本。 */
function resolveRenderedText(text: string, secondaryLine?: string): string {
  // ACT: 空字串/未设置副行时只烧正文，与引入 secondaryLine 之前的输出一致。
  return secondaryLine ? `${text}\n${secondaryLine}` : text;
}

function escapeAssText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("{", "\\{").replaceAll("}", "\\}").replace(/\r?\n/g, "\\N");
}

function assFontFamily(text: string): string {
  if (cjk.test(text)) {
    return process.platform === "win32" ? "Microsoft YaHei" : process.platform === "darwin" ? "PingFang SC" : "Noto Sans CJK SC";
  }
  return process.platform === "win32" ? "Arial" : process.platform === "darwin" ? "Helvetica" : "DejaVu Sans";
}

function buildAssSubtitles(
  texts: readonly TextInput[],
  width: number,
  height: number,
  timelineStyle: TimelineSubtitleStyle | undefined,
  legacy: boolean,
): string {
  // ACT: 未写 subtitleStyle 且没有片段级 textStyle 的旧工程必须与改动前逐字节一致：
  // 沿用 an5+pos、44px、默认样式行（Outline 2/Shadow 1）。逐条样式在事件行的内联标签里覆盖，
  // 因此同一份 ASS 里不同片段可以各有字号/描边/加粗/对齐/边距。
  const events = texts.map(item => {
    const style = resolveClipSubtitleStyle(timelineStyle, item.clip.textStyle);
    const anchored = !legacy && style.marginVPx > 0;
    const alignment = style.alignment === "left" ? 1 : style.alignment === "right" ? 3 : 2;
    // ACT: 安全区最多占画幅 30%；未显式设置样式时保持旧工程的 transform.position 定位。
    const marginV = Math.round(Math.min(style.marginVPx, height * 0.3));
    const styleTags = legacy ? "" : `\\b${style.bold ? 1 : 0}\\bord${Math.round(style.outlinePx)}`;
    const start = seconds(item.clip.start);
    const end = start + seconds(item.clip.duration);
    const x = Math.round(width * item.position.x);
    const y = Math.round(height * item.position.y);
    const fontSize = Math.max(8, Math.round(style.fontSizePx * Math.max(0.01, item.scale)));
    const alpha = Math.round((1 - Math.min(1, Math.max(0, item.opacity))) * 255).toString(16).padStart(2, "0").toUpperCase();
    const placement = anchored
      ? `\\an${alignment}\\marginV${marginV}\\marginL0\\marginR0`
      : `\\an5\\pos(${x},${y})`;
    // ACT: lineHeight 无 ASS 对应属性（由 libass 的行距决定），两分支只保证字号/描边/加粗/位置一致。
    // ACT: 字体族按主文案与副行合并判断，副行含 CJK 时也必须选 CJK 字体。
    const rawText = resolveRenderedText(item.text, style.secondaryLine);
    const text = escapeAssText(rawText);
    return `Dialogue: 0,${assTime(start)},${assTime(end)},Default,,0,0,0,,{${placement}\\fn${assFontFamily(rawText)}\\fs${fontSize}${styleTags}\\alpha&H${alpha}&}${text}`;
  });
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    legacy
      ? "Style: Default,Arial,44,&H00FFFFFF,&H00FFFFFF,&H80000000,&H59000000,0,0,0,0,100,100,0,0,1,2,1,5,10,10,10,1"
      : "Style: Default,Arial,44,&H00FFFFFF,&H00FFFFFF,&H80000000,&H59000000,0,0,0,0,100,100,0,0,1,0,0,5,10,10,10,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...events,
  ].join("\n");
}

function enableBetween(start: number, end: number): string {
  return `between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})`;
}

/**
 * 收集时间轴里已启用的 3D LUT 文件（参数归一后的工作区相对路径），供导出前核对文件可用性。
 * 给了 `renderClipIds` 时只检查真正进入成片的片段，隐藏/禁用片段的失效 LUT 不阻断导出。
 */
export function collectLutFiles(timeline: Timeline, renderClipIds?: ReadonlySet<string>): string[] {
  const files = new Set<string>();
  const collect = (effects: readonly TimelineClipEffect[] | undefined) => {
    for (const instance of effects ?? []) {
      if (instance.enabled === false) continue;
      const def = findTimelineEffect(instance.effectId);
      if (def?.id !== "lut") continue;
      const file = normalizeTimelineEffectParams(def, instance.params).file;
      if (typeof file === "string" && file) files.add(file);
    }
  };
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (renderClipIds && !renderClipIds.has(clip.id)) continue;
      collect(clip.effects);
    }
  }
  collect(masterEffectOrder(timeline));
  return [...files];
}

/** 片段效果与主效果共用同一份导出选项：滤镜能力 + 工作区根目录。 */
function timelineEffectFilterOptions(input: BuildTimelineExportPlanInput): ClipEffectVideoFilterOptions {
  return {
    ...(input.capabilities ? { capabilities: { geq: input.capabilities.geq, format: input.capabilities.format } } : {}),
    ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
  };
}

/**
 * 主效果总线的最终画面滤镜：复用片段效果的 FFmpeg builder，构造只带主效果的临时片段。
 * ACT: 音频效果与未知效果已由模型层/masterEffectOrder 拒绝；已知但缺 FFmpeg 实现的画面效果由 builder 补 warning。
 */
function masterEffectVideoFilters(timeline: Timeline, warnings: TimelineExportWarning[], options?: ClipEffectVideoFilterOptions): string[] {
  const effects = masterEffectOrder(timeline);
  if (!effects.length) return [];
  const timebase = timeline.timebase;
  const scratch: TimelineClip = {
    id: "master-effects",
    name: "主效果",
    assetRef: { assetId: "master-effects", kind: "video" },
    start: createMediaTime(0, timebase),
    duration: createMediaTime(1, timebase),
    trimIn: createMediaTime(0, timebase),
    trimOut: createMediaTime(1, timebase),
    effects,
  };
  const effectWarnings: ClipEffectWarning[] = [];
  const filters = clipEffectVideoFilters(scratch, effectWarnings, options);
  for (const warning of effectWarnings) warnings.push({ code: warning.code, message: warning.message });
  return filters;
}

interface VisualInput {
  clip: TimelineClip;
  track: TimelineTrack;
  asset: TimelineAssetResolution;
  transform: ResolvedTransform;
  /** 片段在时间轴上占据的秒数（已被源时长截断）。 */
  duration: number;
  /** 需要从源媒体读取的秒数；变速片段 = duration × speed。 */
  sourceDuration: number;
  fade: number;
  dipToBlack: boolean;
  /** crossfade/slide/wipe 的合成参数；fade/dipToBlack 走上面的 fade/dipToBlack 字段。 */
  transition?: ResolvedTransition;
  /** 轨道不透明度；片段不透明度在 transform.opacity 里，动画时两者在表达式中相乘。 */
  trackOpacity: number;
  /** 静态首帧不透明度（轨道 × 片段），用于静态合成与计划证据。 */
  opacity: number;
  /** 接缝转场的渲染窗口；有值时片段自身 transition 让位给接缝转场。 */
  seams?: SeamRenderInfo[];
  /** 实际渲染窗口的时间轴起点（秒）；多机位窗口裁剪时是窗口起点，缺省取 clip.start。 */
  windowStart?: number;
  /** 从源媒体读取的起点（秒）；多机位窗口裁剪时是窗口起点对应的源位置，缺省取 trimIn。 */
  sourceStart?: number;
  /** 速度曲线拆段；有值时每个分段各读一段源再 concat，之后的滤镜链仍按整段片段局部时间工作。 */
  segments?: TimelineExportSegment[];
}

interface TextInput {
  clip: TimelineClip;
  track: TimelineTrack;
  text: string;
  position: { x: number; y: number };
  scale: number;
  opacity: number;
  rotation: number;
}

interface AudioInput {
  clip: TimelineClip;
  track: TimelineTrack;
  asset: TimelineAssetResolution;
  /** 片段在时间轴上占据的秒数（已被源时长截断）。 */
  duration: number;
  /** 需要从源媒体读取的秒数；变速片段 = duration × speed。 */
  sourceDuration: number;
  /** 静态/首帧音量（×轨道音量），供计划证据与静态滤镜使用。 */
  volume: number;
  /** 曲线内最大音量（×轨道音量），交付按它判断是否可听。 */
  maxVolume: number;
  /** 含占位符的局部时间音量表达式；静态音量缺省。 */
  volumeExpression?: string;
  /** 画面转场推导出的淡入淡出；作为 audioFade 缺省时的兼容回退。 */
  fade: number;
  /** 实际音频淡入/淡出（秒），独立于画面转场。 */
  fadeIn: number;
  fadeOut: number;
  source: "native" | "post";
  /** 实际渲染窗口的时间轴起点（秒）；多机位窗口裁剪时是窗口起点，缺省取 clip.start。 */
  windowStart?: number;
  /** 从源媒体读取的起点（秒）；多机位窗口裁剪时是窗口起点对应的源位置，缺省取 trimIn。 */
  sourceStart?: number;
  /** 速度曲线拆段；有值时每个分段各读一段源再 concat，之后的音量/淡变/特效仍按整段片段局部时间工作。 */
  segments?: TimelineExportSegment[];
}

function audioFadeSeconds(clip: TimelineClip, fallback: number) {
  // ACT: 显式 audioFade 存在时未设置的一侧按 0，不再回退画面转场；只有整个字段缺省才回退旧听感。
  const fadeIn = clip.audioFade ? seconds(clip.audioFade.fadeIn ?? createMediaTime(0, clip.start.timebase)) : fallback;
  const fadeOut = clip.audioFade ? seconds(clip.audioFade.fadeOut ?? createMediaTime(0, clip.start.timebase)) : fallback;
  return {
    fadeIn: Math.max(0, Math.min(fadeIn, seconds(clip.duration))),
    fadeOut: Math.max(0, Math.min(fadeOut, seconds(clip.duration))),
  };
}

/** 音频输入的基础链：截取源窗口、倒放、变速归一，再统一采样率/声道；不含音量、效果与淡变。 */
function audioSourceFilters(item: AudioInput): string[] {
  const speed = clipSpeed(item.clip);
  const clipDuration = item.duration;
  return [
    // ACT: 变速先按源时长截取，再用 atempo 链压/伸到时间轴时长；1 倍速不追加 atempo 与二次裁剪。
    `atrim=start=0:end=${(speed === 1 ? clipDuration : item.sourceDuration).toFixed(3)}`,
    // ACT: 倒放先翻转声音，再做 asetpts 与 atempo；定格只冻结画面，声音照旧按源窗口播放。
    ...(item.clip.reverse === true ? ["areverse"] : []),
    "asetpts=PTS-STARTPTS",
    ...(speed !== 1 ? atempoChain(speed) : []),
    ...(speed !== 1 ? [`atrim=start=0:end=${clipDuration.toFixed(3)}`, "asetpts=PTS-STARTPTS"] : []),
    "aformat=sample_rates=48000:channel_layouts=stereo",
  ];
}

/** 把片段局部时间平移到时间轴绝对位置的链尾；windowStart 是实际渲染窗口起点（多机位裁剪时早于/晚于片段起点）。 */
function audioDelayFilters(item: AudioInput, startSeconds = seconds(item.clip.start)): string[] {
  const delayMs = Math.max(0, Math.round(startSeconds * 1000));
  // ACT: adelay 只平移时间戳、不生成前置静音；first_pts=0 显式补出起点静音，保证非零起点片段音画对齐。
  return delayMs > 0 ? [`adelay=${delayMs}:all=1`, "aresample=async=1:first_pts=0"] : [];
}

/**
 * sidechain 输入链：复制触发轨片段的原始音频链并保留时间对齐；音量/淡变/效果不影响触发判定。
 * ACT: sidechaincompress 在 sidechain 输入结束后就停止输出，必须把触发链补静音到成片时长，
 * 否则成片后半段的人声/音乐会被整段截掉。
 */
function audioSidechainTailFilters(item: AudioInput, durationSeconds: number): string[] {
  return [
    ...audioDelayFilters(item, item.windowStart ?? seconds(item.clip.start)),
    `apad=whole_dur=${durationSeconds.toFixed(3)}`,
    `atrim=0:${durationSeconds.toFixed(3)}`,
  ];
}

/**
 * 自动闪避导出参数：阈值从 dBFS 换算成 sidechaincompress 需要的线性幅度（10^(dB/20)），
 * attack/release 直接以毫秒传入，ratio 直接使用。
 * ACT: amountDb 只用于预览近似包络；导出实际压低量由 thresholdDb/ratio 与触发轨真实电平共同决定。
 */
function sidechainCompressFilter(ducking: ReturnType<typeof resolveTimelineDucking>): string {
  // ACT: ffmpeg 的 attack/release 最小 0.01ms；0 在预览里表示“瞬时”，导出夹到最小值，听感等价。
  return [
    `sidechaincompress=threshold=${expressionNumber(10 ** (ducking.thresholdDb / 20))}`,
    `ratio=${expressionNumber(ducking.ratio)}`,
    `attack=${expressionNumber(Math.max(0.01, ducking.attackMs))}`,
    `release=${expressionNumber(Math.max(0.01, ducking.releaseMs))}`,
  ].join(":");
}

/**
 * 限幅器滤镜：ceiling 从 dBFS 换算成 alimiter 的线性峰值，release 直接取毫秒。
 * ACT: 关闭 alimiter 的自动电平（level=0），只做峰值限幅，避免把整体响度抬到 0dB。
 */
function audioLimiterFilter(limiter: Required<TimelineAudioLimiter>): string {
  return `alimiter=limit=${expressionNumber(10 ** (limiter.ceilingDbfs / 20))}:release=${expressionNumber(Math.max(1, limiter.releaseMs))}:level=0`;
}

/** 接缝转场在某一片段上的渲染窗口（秒）；一条片段可同时是前一条接缝的右侧、后一条的左侧。 */
interface SeamRenderInfo {
  kind: TimelineSeamTransition["kind"];
  role: "left" | "right";
  /** 窗口起止（时间轴秒）。 */
  windowStart: number;
  windowEnd: number;
  easing: TimelineEasing;
  direction: TransitionDirection;
  /** 右片段向前延伸的窗口时长（时间轴秒）。 */
  headExtension: number;
  /** 左片段向后延伸的窗口时长（时间轴秒）。 */
  tailExtension: number;
}

/**
 * 解析接缝转场的导出渲染窗口。
 * ACT: 缺少源时长、源余量不足或一侧资产不可用时给明确 warning 并按「无接缝」降级，
 * 不让延伸窗口读到不存在的帧；结构非法（保存校验已拦截）只跳过，不重复告警。
 */
function resolveSeamRenderInfos(
  timeline: Timeline,
  index: ReturnType<typeof buildAssetIndex>,
  warnings: TimelineExportWarning[],
): Map<string, SeamRenderInfo[]> {
  const infos = new Map<string, SeamRenderInfo[]>();
  const seams = timeline.seamTransitions;
  if (!seams?.length) return infos;
  const located = new Map<string, { track: TimelineTrack; clip: TimelineClip }>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) located.set(clip.id, { track, clip });
  }
  const angleGroupIds = multicamAngleGroupIds(timeline);
  const push = (clipId: string, info: SeamRenderInfo) => {
    const list = infos.get(clipId) ?? [];
    list.push(info);
    infos.set(clipId, list);
  };
  for (const seam of seams) {
    const left = located.get(seam.leftClipId);
    const right = located.get(seam.rightClipId);
    if (!left || !right) continue;
    if (left.track.id !== right.track.id || left.track.kind !== "video") continue;
    const leftKind = left.clip.assetRef.kind;
    const rightKind = right.clip.assetRef.kind;
    if ((leftKind !== "video" && leftKind !== "image") || (rightKind !== "video" && rightKind !== "image")) continue;
    if (left.clip.reverse === true || left.clip.freeze === true || right.clip.reverse === true || right.clip.freeze === true) continue;
    const label = `接缝转场「${left.clip.name || left.clip.assetRef.assetId}」与「${right.clip.name || right.clip.assetRef.assetId}」`;
    // ACT: 速度曲线只定义在片段源窗口内、多机位角度片段只在自己的生效窗口内出现，
    // 两者都无法提供接缝所需的窗口外延伸画面；按无转场处理并说明，不静默画出导出无法还原的画面。
    const hasTimeMap = left.clip.timeMap !== undefined || right.clip.timeMap !== undefined;
    const isMulticamAngle = angleGroupIds.has(left.clip.id) || angleGroupIds.has(right.clip.id);
    if (hasTimeMap || isMulticamAngle) {
      warnings.push({
        code: "seam-transition-window-limited",
        message: hasTimeMap
          ? t`${label}一侧片段带速度曲线，接缝延伸超出速度曲线范围，已按无转场处理`
          : t`${label}一侧片段属于多机位角度，接缝延伸超出该角度的生效窗口，已按无转场处理`,
        clipId: left.clip.id,
      });
      continue;
    }
    const seamTicks = left.clip.start.ticks + left.clip.duration.ticks;
    if (seamTicks !== right.clip.start.ticks) continue;
    if (seam.duration.ticks <= 0 || seam.duration.ticks > left.clip.duration.ticks || seam.duration.ticks > right.clip.duration.ticks) continue;
    const leftAsset = resolveClipAsset(left.clip, index);
    const rightAsset = resolveClipAsset(right.clip, index);
    if (!leftAsset || leftAsset.exists === false || !leftAsset.absolutePath || !rightAsset || rightAsset.exists === false || !rightAsset.absolutePath) {
      warnings.push({ code: "seam-transition-degraded", message: t`${label}一侧片段资产不可用，已按无转场处理`, clipId: left.clip.id });
      continue;
    }
    const window = resolveSeamTransitionWindow(seam);
    const leftExtension = window.leftExtensionTicks / timeline.timebase;
    const rightExtension = window.rightExtensionTicks / timeline.timebase;
    const leftSpeed = clipSpeed(left.clip);
    const rightSpeed = clipSpeed(right.clip);
    // ACT: 源时长优先取 ffprobe 回填，其次取片段记录；图片是常量帧，不需要源余量。
    const leftSourceDuration = leftKind === "video"
      ? leftAsset.sourceDurationSeconds ?? (left.clip.assetRef.sourceDuration ? seconds(left.clip.assetRef.sourceDuration) : undefined)
      : undefined;
    const rightSourceDuration = rightKind === "video"
      ? rightAsset.sourceDurationSeconds ?? (right.clip.assetRef.sourceDuration ? seconds(right.clip.assetRef.sourceDuration) : undefined)
      : undefined;
    if (leftKind === "video" && leftSourceDuration === undefined) {
      warnings.push({ code: "seam-transition-no-source-duration", message: t`${label}缺少左侧片段源时长，已按无转场处理`, clipId: left.clip.id });
      continue;
    }
    if (rightKind === "video" && rightSourceDuration === undefined) {
      warnings.push({ code: "seam-transition-no-source-duration", message: t`${label}缺少右侧片段源时长，已按无转场处理`, clipId: right.clip.id });
      continue;
    }
    const leftAvailable = leftSourceDuration === undefined ? undefined : leftSourceDuration - seconds(left.clip.trimOut);
    const leftNeeded = leftExtension * leftSpeed;
    if (leftAvailable !== undefined && leftAvailable + 1e-3 < leftNeeded) {
      warnings.push({
        code: "seam-transition-handles-short",
        message: t`${label}左侧片段尾部源余量不足（需要 ${leftNeeded.toFixed(3)} 秒，实际 ${Math.max(0, leftAvailable).toFixed(3)} 秒），已按无转场处理`,
        clipId: left.clip.id,
      });
      continue;
    }
    const rightAvailable = seconds(right.clip.trimIn);
    const rightNeeded = rightExtension * rightSpeed;
    if (rightAvailable + 1e-3 < rightNeeded) {
      warnings.push({
        code: "seam-transition-handles-short",
        message: t`${label}右侧片段头部源余量不足（需要 ${rightNeeded.toFixed(3)} 秒，实际 ${rightAvailable.toFixed(3)} 秒），已按无转场处理`,
        clipId: right.clip.id,
      });
      continue;
    }
    // 缺省缓动与预览同口径：crossDissolve 用 easeInOut，wipe/slide 用 linear；wipe/slide 缺方向时按 left。
    // 枚举与自定义贝塞尔都按原值编译成表达式；非法缓动回落缺省，与预览的 evaluateEasing 兜底一致。
    const easing: TimelineEasing = isValidEasing(seam.easing)
      ? seam.easing
      : seam.kind === "crossDissolve" ? "easeInOut" : "linear";
    const direction = seam.direction ?? "left";
    const windowStart = (seamTicks + window.startOffsetTicks) / timeline.timebase;
    const windowEnd = (seamTicks + window.endOffsetTicks) / timeline.timebase;
    push(left.clip.id, { kind: seam.kind, role: "left", windowStart, windowEnd, easing, direction, headExtension: 0, tailExtension: leftExtension });
    push(right.clip.id, { kind: seam.kind, role: "right", windowStart, windowEnd, easing, direction, headExtension: rightExtension, tailExtension: 0 });
  }
  return infos;
}

/** 一个渲染窗口换算出的 FFmpeg 输入：时间轴时长、源读取窗口与可选的速度曲线拆段。 */
interface WindowPiece {
  /** 该窗口在成片中的时长（秒），已被源时长截断。 */
  duration: number;
  /** 从源媒体读取的起点（秒）；倒放取窗口终点对应的源位置。 */
  sourceStart: number;
  /** 需要从源读取的秒数。 */
  sourceDuration: number;
  /** 速度曲线拆段；恒定速度窗口缺省。 */
  segments?: TimelineExportSegment[];
}

/**
 * 把渲染窗口换算成 FFmpeg 输入。
 * ACT: 速度曲线按 deriveTimeMapSegments 拆段，每段源窗口独立读取；恒定速度/倒放/定格按窗口边界取源。
 * 源时长不足时截断并给与整段导出同口径的 warning，不静默读到源文件之外。
 */
function resolveWindowPiece(
  clip: TimelineClip,
  asset: TimelineAssetResolution,
  window: { startTicks: number; endTicks: number },
  warnings: TimelineExportWarning[],
): WindowPiece | undefined {
  const timebase = clip.start.timebase;
  const clipStartTicks = clip.start.ticks;
  const localStartTicks = window.startTicks - clipStartTicks;
  const localEndTicks = window.endTicks - clipStartTicks;
  const windowTicks = window.endTicks - window.startTicks;
  if (windowTicks <= 0) return undefined;
  const available = asset.sourceDurationSeconds;
  const label = `片段「${clip.name || clip.assetRef.assetId}」`;
  const clamped = () => warnings.push({
    code: "source-duration-clamped",
    message: t`${label}超出源文件时长，已按源时长截断`,
    clipId: clip.id,
  });

  if (clip.timeMap !== undefined) {
    const rawSegments = timeMapSegmentsInWindow(clip, window, timebase) ?? [];
    const segments: TimelineExportSegment[] = [];
    let truncated = false;
    for (const segment of rawSegments) {
      const sourceEnd = segment.sourceStartSeconds + segment.sourceDurationSeconds;
      if (available !== undefined) {
        if (segment.sourceStartSeconds >= available - 1e-3) {
          truncated = true;
          break;
        }
        if (sourceEnd > available + 1e-3) {
          truncated = true;
          const keptSource = Math.max(0, available - segment.sourceStartSeconds);
          const keptDuration = keptSource / segment.speed;
          if (keptDuration > 1e-3) {
            segments.push({ ...segment, durationSeconds: keptDuration, sourceDurationSeconds: keptSource });
          }
          break;
        }
      }
      segments.push(segment);
    }
    if (!segments.length) return undefined;
    if (truncated) clamped();
    return {
      duration: segments.reduce((total, segment) => total + segment.durationSeconds, 0),
      sourceStart: segments[0]!.sourceStartSeconds,
      sourceDuration: segments.reduce((total, segment) => total + segment.sourceDurationSeconds, 0),
      segments,
    };
  }

  const speed = clipSpeed(clip);
  const windowSeconds = windowTicks / timebase;
  // ACT: 倒放从窗口终点对应的源位置向前读，再交给 reverse/areverse 翻转；定格只读入点一帧。
  const freeze = clip.freeze === true;
  const sourceStartTicks = freeze
    ? clip.trimIn.ticks
    : sampleTimeMapSourceTicks(clip, clip.reverse === true ? localEndTicks : localStartTicks);
  const windowSourceTicks = freeze
    ? windowTicks
    : Math.abs(sampleTimeMapSourceTicks(clip, localEndTicks) - sampleTimeMapSourceTicks(clip, localStartTicks));
  let duration = windowSeconds;
  let sourceDuration = windowSourceTicks / timebase;
  if (available !== undefined) {
    const remaining = Math.max(0, available - sourceStartTicks / timebase);
    if (sourceDuration > remaining + 1e-3) {
      sourceDuration = remaining;
      duration = freeze ? Math.min(duration, remaining) : remaining / speed;
      if (duration <= 1e-3) return undefined;
      clamped();
    }
  }
  return { duration, sourceStart: sourceStartTicks / timebase, sourceDuration };
}

/** 实际进入成片的视觉/文字/音频输入；导出计划与源证据快照只认这一份计算。 */
export type EffectiveExportVisualInput = VisualInput;
export type EffectiveExportTextInput = TextInput;
export type EffectiveExportAudioInput = AudioInput;

export type EffectiveExportInputsInput = {
  timeline: Timeline;
  assets: readonly TimelineAssetResolution[];
  /** 面板/画布归属已判定缺失的 clip id；服务端仍会独立检查文件存在性。 */
  missingClipIds?: readonly string[];
  preSkippedClipIds?: readonly string[];
  soundMode?: "native" | "post" | "none";
};

/** 未进入成片的片段/轨道及原因（审计用；不进入源证据条目）。 */
export type EffectiveExportSkipReason =
  | "preSkipped"
  | "disabled"
  | "hidden"
  | "muted"
  | "silent"
  | "missingAsset"
  | "sourceOutOfRange"
  | "noAudioStream"
  | "emptyText"
  | "effectTrack";

export type EffectiveExportSkip = { reason: EffectiveExportSkipReason; clipId?: string; trackId?: string };

export type EffectiveExportInputs = {
  visualInputs: EffectiveExportVisualInput[];
  textInputs: EffectiveExportTextInput[];
  audioInputs: EffectiveExportAudioInput[];
  warnings: TimelineExportWarning[];
  skippedClipIds: string[];
  /** 结构化跳过原因：hidden/disabled/muted/silent/missing/effect 轨等与计划的判定一致。 */
  skipped: EffectiveExportSkip[];
  /** 缺失/静音占位在成片中的结束时间（秒）；占位不产生源证据，但仍占据成片时长。 */
  placeholderEnds: number[];
  silent: boolean;
  soundMode?: "native" | "post" | "none";
};

/**
 * ACT: 唯一“有效导出输入”计算。hidden/disabled/missing 视觉片段被跳过，effect 轨整体排除，
 * solo 收窄同类轨道，muted/soundMode=silent 不产生音频输入，视频轨原声按 native 进入混音，音频轨按 post 进入混音。
 * buildTimelineExportPlan 与 exportSourceSnapshot 必须共用本函数，禁止再写第二套筛选规则。
 */
export function computeEffectiveExportInputs(input: EffectiveExportInputsInput): EffectiveExportInputs {
  const warnings: TimelineExportWarning[] = [];
  const skippedClipIds: string[] = [...(input.preSkippedClipIds ?? [])];
  const silent = input.soundMode === "none";
  const index = buildAssetIndex(input.assets);
  const seamRenderInfos = resolveSeamRenderInfos(input.timeline, index, warnings);
  // ACT: 音频暂不做接缝交叉淡化，必须显式告警，不能静默按硬切出片。
  if (input.timeline.seamTransitions?.length) {
    warnings.push({ code: "seam-audio-hard-cut", message: t`接缝转场未改音频，音频仍是硬切` });
  }
  // ACT: 多机位按切换点决定哪个角度进入成片；没有切换点时只有第一个角度生效，必须说明，不能静默丢掉其它角度。
  const angleGroupIds = multicamAngleGroupIds(input.timeline);
  for (const group of input.timeline.multicamGroups ?? []) {
    const switches = input.timeline.multicamSwitches?.find(entry => entry.groupId === group.id)?.switches ?? [];
    const groupName = group.name || group.id;
    if (!switches.length) {
      warnings.push({ code: "multicam-no-switches", message: t`多机位组「${groupName}」没有切换点，成片只使用第一个角度` });
      continue;
    }
    const activeClipIds = new Set(multicamWindows(input.timeline, group.id).map(window => window.clipId));
    const inactiveCount = group.angles.filter(angle => !activeClipIds.has(angle.clipId)).length;
    if (inactiveCount > 0) {
      warnings.push({ code: "multicam-angle-inactive", message: t`多机位组「${groupName}」有 ${inactiveCount} 个角度没有生效窗口，已不进入成片` });
    }
  }
  // ACT: 速度曲线片段按段拼接后转场仍作用于整段片段局部时间，但拆段边界处的帧精度受帧率取整影响，需要说明。
  for (const track of input.timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.timeMap === undefined || !clip.transition) continue;
      warnings.push({
        code: "time-map-transition-segmented",
        message: t`片段「${clip.name || clip.assetRef.assetId}」带速度曲线与转场，转场按拆段后的时间轴合成，拆段边界处的帧精度受帧率取整影响`,
        clipId: clip.id,
      });
    }
  }
  const declaredMissing = new Set(input.missingClipIds ?? []);
  const visualInputs: VisualInput[] = [];
  const textInputs: TextInput[] = [];
  const audioInputs: AudioInput[] = [];
  const seenEffectTracks = new Set<string>();
  // ACT: 动画表达式有字符预算；超出预算的属性静态降级并 warning，避免单条命令被撑过 FFmpeg 上限。
  const animationBudget: AnimationBudget = { remaining: MAX_ANIMATION_EXPRESSION_BUDGET };
  // ACT: 缺失/静音占位仍占据时间轴时长；只有真实源被截短才需要缩短成片，占位不能被当成“空尾”删掉。
  const placeholderEnds: number[] = [];

  // 视觉层：预览以 0 号轨为最上层；overlay 后执行者在上，因此按轨道倒序生成。
  for (const track of [...input.timeline.tracks].reverse()) {
    if (track.kind === "effect") {
      if (!seenEffectTracks.has(track.id)) {
        seenEffectTracks.add(track.id);
        warnings.push({
          code: "effect-track-unsupported",
          message: t`effect 轨道没有滤镜/特效参数，已跳过该轨道`,
          trackId: track.id,
        });
      }
      continue;
    }
    if (track.kind !== "video" || track.hidden || !isTrackVisibleUnderSolo(input.timeline, track)) continue;
    for (const clip of track.clips) {
      if (!isRenderableClip(clip)) {
        skippedClipIds.push(clip.id);
        continue;
      }
      if (declaredMissing.has(clip.id)) {
        warnings.push({ code: "clip-missing", message: t`片段「${clip.name || clip.assetRef.assetId}」资产缺失，已用黑场占位`, clipId: clip.id });
        placeholderEnds.push(seconds(clip.start) + seconds(clip.duration));
        skippedClipIds.push(clip.id);
        continue;
      }
      const asset = resolveClipAsset(clip, index);
      if (clip.assetRef.kind !== "video" && clip.assetRef.kind !== "image") continue;
      if (!asset || asset.exists === false || !asset.absolutePath) {
        warnings.push({ code: "clip-missing", message: t`片段「${clip.name || clip.assetRef.assetId}」资产缺失，已用黑场占位`, clipId: clip.id });
        placeholderEnds.push(seconds(clip.start) + seconds(clip.duration));
        skippedClipIds.push(clip.id);
        continue;
      }
      const angleGroupId = angleGroupIds.get(clip.id);
      // ACT: 速度曲线片段按控制点拆段、多机位角度片段按生效窗口裁剪；普通片段保持下面的单输入路径逐字节不变。
      if (clip.timeMap !== undefined || angleGroupId !== undefined) {
        const windows = resolveClipRenderWindows(input.timeline, clip);
        // ACT: 角度片段没有任何生效窗口是多机位语义（该角度未被切到），不是源越界，不产生误导性 warning。
        if (!windows.length && angleGroupId !== undefined) continue;
        const transform = resolveTransform(clip, warnings, animationBudget);
        const seams = seamRenderInfos.get(clip.id);
        const transition = seams ? { fade: 0, dipToBlack: false } : resolveTransitionSettings(clip, warnings);
        const trackOpacity = Math.min(1, Math.max(0, track.opacity ?? 1));
        for (const window of windows) {
          const piece = resolveWindowPiece(clip, asset, window, warnings);
          if (!piece) continue;
          if (piece.segments && piece.segments.length > MAX_TIME_MAP_EXPORT_SEGMENTS) {
            warnings.push({
              code: "time-map-too-many-segments",
              message: t`片段「${clip.name || clip.assetRef.assetId}」速度曲线拆成 ${piece.segments.length} 段，导出命令较长，建议减少控制点`,
              clipId: clip.id,
            });
          }
          visualInputs.push({
            clip,
            track,
            asset,
            transform,
            duration: piece.duration,
            sourceDuration: piece.sourceDuration,
            fade: transition.fade,
            dipToBlack: transition.dipToBlack,
            ...(transition.transition ? { transition: transition.transition } : {}),
            ...(seams ? { seams } : {}),
            trackOpacity,
            opacity: Math.min(1, Math.max(0, trackOpacity * transform.opacity.value)),
            windowStart: window.startTicks / clip.start.timebase,
            sourceStart: piece.sourceStart,
            ...(piece.segments ? { segments: piece.segments } : {}),
          });
        }
        if (!visualInputs.some(item => item.clip.id === clip.id)) {
          warnings.push({ code: "clip-source-out-of-range", message: t`片段「${clip.name || clip.assetRef.assetId}」入点超出源文件时长，已跳过`, clipId: clip.id });
          skippedClipIds.push(clip.id);
        }
        continue;
      }
      const { duration, sourceDuration } = sourceLimitedDuration(clip, asset, warnings);
      if (duration <= 0) {
        warnings.push({ code: "clip-source-out-of-range", message: t`片段「${clip.name || clip.assetRef.assetId}」入点超出源文件时长，已跳过`, clipId: clip.id });
        skippedClipIds.push(clip.id);
        continue;
      }
      const transform = resolveTransform(clip, warnings, animationBudget);
      const seams = seamRenderInfos.get(clip.id);
      // ACT: 接缝转场接管该片段在接缝一侧的边界，片段自身 transition 在接缝窗口内让位，避免双重淡变。
      const transition = seams ? { fade: 0, dipToBlack: false } : resolveTransitionSettings(clip, warnings);
      const trackOpacity = Math.min(1, Math.max(0, track.opacity ?? 1));
      visualInputs.push({
        clip,
        track,
        asset,
        transform,
        duration,
        sourceDuration,
        fade: transition.fade,
        dipToBlack: transition.dipToBlack,
        ...(transition.transition ? { transition: transition.transition } : {}),
        ...(seams ? { seams } : {}),
        trackOpacity,
        opacity: Math.min(1, Math.max(0, trackOpacity * transform.opacity.value)),
      });
    }
  }
  if (visualInputs.length > 200) {
    warnings.push({ code: "timeline-layers-deep", message: t`视觉层超过 200 层，导出可能较慢` });
  }

  // 文字层正文读 clip.text，缺省回退 name；资产解析表不提供文字真源。
  for (const track of input.timeline.tracks) {
    if (track.kind !== "text" || track.hidden) continue;
    for (const clip of track.clips) {
      if (!isRenderableClip(clip)) {
        skippedClipIds.push(clip.id);
        continue;
      }
      const text = clipText(clip).trim();
      if (!text) {
        warnings.push({ code: "text-empty", message: t`文字片段没有可用正文，已跳过`, clipId: clip.id });
        skippedClipIds.push(clip.id);
        continue;
      }
      // ACT: 文字烧录无法逐帧改位置/字号/透明度，关键帧在这里只能静态降级，必须留 warning。
      if (clip.animations?.some(curve => curve.keyframes.length > 1)) {
        warnings.push({
          code: "animation-static-frame",
          message: t`文字片段关键帧动画暂不支持，已按首帧静态合成`,
          clipId: clip.id,
        });
      }
      const transform = resolveTransform(clip, warnings, animationBudget, { animation: false });
      if (clip.transition) {
        warnings.push({ code: "text-transition-unsupported", message: t`文字片段转场暂不支持，导出将直接出现或消失`, clipId: clip.id });
      }
      const trackOpacity = Math.min(1, Math.max(0, track.opacity ?? 1));
      const rotation = transform.rotation.value;
      if (Math.abs(rotation) > 1e-6) {
        warnings.push({ code: "text-rotation-unsupported", message: t`文字片段暂不支持旋转，已忽略旋转角度`, clipId: clip.id });
      }
      textInputs.push({
        clip,
        track,
        text,
        position: { x: transform.position.x.value, y: transform.position.y.value },
        scale: transform.scale.x.value,
        opacity: Math.min(1, Math.max(0, trackOpacity * transform.opacity.value)),
        rotation,
      });
    }
  }

  // 音频层：可见且未静音的视频轨原声与独立音频轨共同混音。
  // ACT: 交付合同 sound.mode=none 时根本不构建音频输入，并在输出加 -an；不能只靠前端静音状态。
  if (!silent) {
    for (const item of visualInputs) {
      // ACT: 画面仍按 solo 收窄；声音再单独过一遍 solo 判定，音频独奏时视频原声也静音。
      if (item.asset.kind !== "video" || item.track.muted || !isTrackAudibleUnderSolo(input.timeline, item.track)) continue;
      if (item.asset.hasAudio === false) {
        warnings.push({ code: "audio-stream-missing", message: t`视频片段「${item.clip.name || item.clip.assetRef.assetId}」没有音频流，仅导出画面`, clipId: item.clip.id });
        continue;
      }
      const resolvedVolume = resolveClipVolume(item.clip, item.track.volume ?? 1, warnings, animationBudget);
      audioInputs.push({
        clip: item.clip,
        track: item.track,
        asset: item.asset,
        duration: item.duration,
        sourceDuration: item.sourceDuration,
        volume: resolvedVolume.value,
        maxVolume: resolvedVolume.max,
        ...(resolvedVolume.expression ? { volumeExpression: resolvedVolume.expression } : {}),
        fade: item.fade,
        ...audioFadeSeconds(item.clip, item.fade),
        source: "native",
        // ACT: 画面按窗口/拆段生成输入时，原声沿用同一窗口与拆段，保证音画同口径。
        ...(item.windowStart !== undefined ? { windowStart: item.windowStart } : {}),
        ...(item.sourceStart !== undefined ? { sourceStart: item.sourceStart } : {}),
        ...(item.segments ? { segments: item.segments } : {}),
      });
    }
  }

  if (!silent) {
    // ACT: 总线分配只作用于音频轨；静音总线整条不进成片，未知总线按直接混音处理并告警，不静默丢声音。
    const warnedMissingBusIds = new Set<string>();
    const warnedMutedBusIds = new Set<string>();
    for (const track of input.timeline.tracks) {
      if (track.kind !== "audio" || track.hidden || track.muted || !isTrackAudibleUnderSolo(input.timeline, track)) continue;
      const trackBus = resolveTrackBus(input.timeline, track);
      if (trackBus?.muted) {
        if (!warnedMutedBusIds.has(trackBus.id)) {
          warnedMutedBusIds.add(trackBus.id);
          warnings.push({
            code: "audio-bus-muted",
            message: t`音频总线「${trackBus.name || trackBus.id}」已静音，分配到的轨道未进入成片`,
          });
        }
        continue;
      }
      if (track.busId !== undefined && !trackBus && !warnedMissingBusIds.has(track.busId)) {
        warnedMissingBusIds.add(track.busId);
        warnings.push({
          code: "audio-bus-missing",
          message: t`音频总线「${track.busId}」不存在，所属轨道已按直接混音处理`,
          trackId: track.id,
        });
      }
      for (const clip of track.clips) {
        if (!isRenderableClip(clip)) {
          skippedClipIds.push(clip.id);
          continue;
        }
        if (declaredMissing.has(clip.id)) {
          warnings.push({ code: "clip-missing", message: t`片段「${clip.name || clip.assetRef.assetId}」资产缺失，已用静音占位`, clipId: clip.id });
          placeholderEnds.push(seconds(clip.start) + seconds(clip.duration));
          skippedClipIds.push(clip.id);
          continue;
        }
        const asset = resolveClipAsset(clip, index);
        if (!asset || asset.exists === false || !asset.absolutePath) {
          warnings.push({ code: "clip-missing", message: t`片段「${clip.name || clip.assetRef.assetId}」资产缺失，已用静音占位`, clipId: clip.id });
          placeholderEnds.push(seconds(clip.start) + seconds(clip.duration));
          skippedClipIds.push(clip.id);
          continue;
        }
        if (asset.hasAudio === false) {
          warnings.push({ code: "audio-stream-missing", message: t`片段「${clip.name || clip.assetRef.assetId}」没有音频流，已跳过`, clipId: clip.id });
          placeholderEnds.push(seconds(clip.start) + seconds(clip.duration));
          skippedClipIds.push(clip.id);
          continue;
        }
        // ACT: 速度曲线音频片段与画面同样按控制点拆段，音量/淡变/效果在拼接后按整段片段局部时间生效。
        if (clip.timeMap !== undefined) {
          const windows = resolveClipRenderWindows(input.timeline, clip);
          const fallbackFade = fadeDurationSeconds(clip, warnings);
          const resolvedVolume = resolveClipVolume(clip, track.volume ?? 1, warnings, animationBudget);
          for (const window of windows) {
            const piece = resolveWindowPiece(clip, asset, window, warnings);
            if (!piece) continue;
            audioInputs.push({
              clip,
              track,
              asset,
              duration: piece.duration,
              sourceDuration: piece.sourceDuration,
              volume: resolvedVolume.value,
              maxVolume: resolvedVolume.max,
              ...(resolvedVolume.expression ? { volumeExpression: resolvedVolume.expression } : {}),
              fade: fallbackFade,
              ...audioFadeSeconds(clip, fallbackFade),
              source: "post",
              windowStart: window.startTicks / clip.start.timebase,
              sourceStart: piece.sourceStart,
              ...(piece.segments ? { segments: piece.segments } : {}),
            });
          }
          if (!windows.length) skippedClipIds.push(clip.id);
          continue;
        }
        const { duration, sourceDuration } = sourceLimitedDuration(clip, asset, warnings);
        if (duration <= 0) {
          warnings.push({ code: "clip-source-out-of-range", message: t`片段「${clip.name || clip.assetRef.assetId}」入点超出源文件时长，已跳过`, clipId: clip.id });
          skippedClipIds.push(clip.id);
          continue;
        }
        const fallbackFade = fadeDurationSeconds(clip, warnings);
        const resolvedVolume = resolveClipVolume(clip, track.volume ?? 1, warnings, animationBudget);
        audioInputs.push({
          clip,
          track,
          asset,
          duration,
          sourceDuration,
          volume: resolvedVolume.value,
          maxVolume: resolvedVolume.max,
          ...(resolvedVolume.expression ? { volumeExpression: resolvedVolume.expression } : {}),
          fade: fallbackFade,
          ...audioFadeSeconds(clip, fallbackFade),
          source: "post",
        });
      }
    }
  }

  // ACT: 把“为什么没进片”结构化返回（hidden/disabled/muted/silent/missing/effect），
  // 与上面唯一的筛选过程同源；源证据快照只取 visualInputs/textInputs/audioInputs，不把跳过的文件当证据。
  const warningReasonByCode: Record<string, EffectiveExportSkipReason> = {
    "clip-missing": "missingAsset",
    "clip-source-out-of-range": "sourceOutOfRange",
    "audio-stream-missing": "noAudioStream",
    "text-empty": "emptyText",
  };
  const warningByClip = new Map<string, string>();
  for (const warning of warnings) {
    if (warning.clipId && !warningByClip.has(warning.clipId)) warningByClip.set(warning.clipId, warning.code);
  }
  const preSkipped = new Set(input.preSkippedClipIds ?? []);
  const skipped: EffectiveExportSkip[] = [...preSkipped].map(clipId => ({ clipId, reason: "preSkipped" as const }));
  for (const track of input.timeline.tracks) {
    if (track.kind === "effect") {
      skipped.push({ trackId: track.id, reason: "effectTrack" });
      continue;
    }
    if (track.hidden) {
      skipped.push({ trackId: track.id, reason: "hidden" });
      continue;
    }
    if ((track.kind === "audio" || track.kind === "video") && track.muted) skipped.push({ trackId: track.id, reason: "muted" });
    for (const clip of track.clips) {
      if (preSkipped.has(clip.id)) continue;
      if (clip.enabled === false) {
        skipped.push({ clipId: clip.id, trackId: track.id, reason: "disabled" });
        continue;
      }
      if (!skippedClipIds.includes(clip.id)) continue;
      const code = warningByClip.get(clip.id);
      skipped.push({ clipId: clip.id, trackId: track.id, reason: code ? warningReasonByCode[code] ?? "missingAsset" : "missingAsset" });
    }
  }
  if (silent) skipped.push({ reason: "silent" });

  return {
    visualInputs,
    textInputs,
    audioInputs,
    warnings,
    skippedClipIds,
    skipped,
    placeholderEnds,
    silent,
    ...(input.soundMode ? { soundMode: input.soundMode } : {}),
  };
}

function isRenderableClip(clip: TimelineClip): boolean {
  return clip.enabled !== false;
}

function estimateCommandLength(calls: readonly TimelineFfmpegCall[], operation: TimelineFfmpegCall): number {
  const estimateArguments = (value: unknown): number => {
    if (typeof value === "string") return value.length + 3;
    if (Array.isArray(value)) return value.reduce<number>((total, item) => total + estimateArguments(item), 0);
    return 0;
  };
  return 256 + [...calls, operation].reduce((total, call) => total + call.args.reduce<number>((sum, value) => sum + estimateArguments(value), 0), 0);
}

/** FFmpeg 命令行长度上限。Windows CreateProcess 与 Unix 单参数上限普遍按 32768 计，留出余量取 30720。 */
const MAX_COMMAND_LENGTH = 30720;

/** 批量字幕阈值：达到该条数后逐条 drawtext 的滤镜串会逼近命令行上限，整体交给 libass 一次烧录。 */
const ASS_SUBTITLE_BATCH_THRESHOLD = 100;

/**
 * 单条 drawtext 滤镜的命令行长度估算。
 * ACT: 正文走临时文件后单条滤镜约 250–350 字符（文本文件路径、字体文件路径、enable 区间与标签），
 * 按 400 保守取值，宁可提前转 ASS，也不要在真实导出时被命令行长度截断。
 */
const DRAWTEXT_FILTER_ESTIMATED_LENGTH = 400;

export type TimelineTextRenderMode = "none" | "drawtext" | "subtitles";

export interface SelectTimelineTextRenderModeInput {
  textInputs: readonly EffectiveExportTextInput[];
  /** undefined 表示能力查询失败：沿用旧的 drawtext 行为，命令行超限时由长度预检给出明确报错。 */
  capabilities?: { drawtext: boolean; subtitles: boolean };
  /** 文字滤镜之外、已经确定会进入命令行的字符数（其它 filter 与输入参数）。 */
  baseCommandLength?: number;
}

/**
 * 选择文字烧录方式：小批量保留 drawtext 的逐段定位/字号/透明度，批量字幕整体交给 ASS。
 * ACT: ASS 能渲染每条字幕的 position/scale/opacity/字号，只有 rotation 会被忽略并在文字输入构建时给出 warning，
 * 因此批量转 ASS 不额外报错；这样也能避免上千条 drawtext 把命令行撑过 FFmpeg 上限。
 */
export function selectTimelineTextRenderMode(input: SelectTimelineTextRenderModeInput): TimelineTextRenderMode {
  if (!input.textInputs.length) return "none";
  const capabilities = input.capabilities ?? { drawtext: true, subtitles: false };
  const baseCommandLength = Math.max(0, input.baseCommandLength ?? 0);
  const drawtextCommandLength = baseCommandLength + input.textInputs.length * DRAWTEXT_FILTER_ESTIMATED_LENGTH;
  const subtitlesPreferred = input.textInputs.length >= ASS_SUBTITLE_BATCH_THRESHOLD
    || drawtextCommandLength > MAX_COMMAND_LENGTH
    || !capabilities.drawtext;
  if (capabilities.subtitles && subtitlesPreferred) return "subtitles";
  return capabilities.drawtext ? "drawtext" : "none";
}

/**
 * ffprobe 回填源时长后按源窗口截断，避免 trimOut 超出实际媒体导致尾部黑场/定格。
 * 返回时间轴时长与需要从源读取的秒数：变速片段两者相差 speed 倍。
 */
function sourceLimitedDuration(
  clip: TimelineClip,
  asset: TimelineAssetResolution,
  warnings: TimelineExportWarning[],
): { duration: number; sourceDuration: number } {
  const speed = clipSpeed(clip);
  const duration = seconds(clip.duration);
  // ACT: 默认按片段的自然时长导出；requestedDurationSeconds 只记录授权，不再截断完整产物。
  if (asset.sourceDurationSeconds === undefined) return { duration, sourceDuration: duration * speed };
  const sourceWindow = Math.max(0, seconds(clip.trimOut) - seconds(clip.trimIn));
  const available = Math.max(0, asset.sourceDurationSeconds - seconds(clip.trimIn));
  const usedSource = Math.min(sourceWindow, available);
  const limited = Math.min(duration, usedSource / speed);
  // ACT: 1 倍速沿用旧计划的读取时长（与时间轴时长一致）；变速读完整源窗口，再由 setpts/atempo 压伸到位。
  if (limited + 1e-3 >= duration) return { duration, sourceDuration: speed === 1 ? duration : usedSource };
  if (limited > 0) {
    warnings.push({
      code: "source-duration-clamped",
      message: t`片段「${clip.name || clip.assetRef.assetId}」超出源文件时长，已按源时长截断`,
      clipId: clip.id,
    });
  }
  return { duration: limited, sourceDuration: usedSource };
}

/** 按 key 去重并保留首次出现顺序；供同一片段产生多个输入时生成不重复的计划证据。 */
function uniqueByClipId<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter(item => {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 生成 fluent-ffmpeg 链描述。
 *
 * 合成语义：
 * - 黑色画布铺满整条时间轴，视频/图片按轨道数组顺序叠加，文字轨始终在最上层；
 * - 视频轨原声与音频轨共同混音；hidden 不输出，muted 只屏蔽该轨声音；
 * - dipToBlack 在全部视觉层合成后执行，与预览的全画幅黑遮罩一致；
 * - 缺失片段在 allowMissing 时按占位规则跳过，留出黑场/静音。
 */
export function buildTimelineExportPlan(input: BuildTimelineExportPlanInput): TimelineExportPlan {
  const warnings: TimelineExportWarning[] = [];
  // ACT: preSkipped 由 computeEffectiveExportInputs 统一并入 skippedClipIds，这里不再重复追加。
  const skippedClipIds: string[] = [];
  const soundMode = input.soundMode;
  const silent = soundMode === "none";
  const declaredDurationSeconds = Math.max(0.1, timelineDurationSeconds(input.timeline));
  if (declaredDurationSeconds > 14400) {
    throw new TimelineExportLimitError(
      "TIMELINE_EXPORT_TOO_LONG", 14400, declaredDurationSeconds, "duration",
      t`时间轴总时长超过 4 小时限制（实际 ${declaredDurationSeconds} 秒）`,
    );
  }
  const clipCount = input.timeline.tracks.reduce((total, track) => total + track.clips.length, 0);
  if (clipCount > 2000) {
    throw new TimelineExportLimitError(
      "TIMELINE_EXPORT_TOO_MANY_CLIPS", 2000, clipCount, "clipCount",
      t`时间轴片段数超过 2000 个限制（实际 ${clipCount} 个）`,
    );
  }
  const index = buildAssetIndex(input.assets);
  const firstVisual = input.timeline.tracks
    .filter(track => track.kind === "video" && !track.hidden && isTrackVisibleUnderSolo(input.timeline, track))
    .flatMap(track => track.clips)
    .filter(clip => isRenderableClip(clip) && (clip.assetRef.kind === "video" || clip.assetRef.kind === "image"))
    .map(clip => resolveClipAsset(clip, index))
    .find(asset => asset && (asset.kind === "video" || asset.kind === "image") && asset.exists !== false && asset.absolutePath);
  const sourceAspect = firstVisual?.displayAspectRatioValue
    ?? (firstVisual?.width && firstVisual?.height ? firstVisual.width / firstVisual.height : undefined);
  const displayWidth = sourceAspect && firstVisual?.height ? Math.round(firstVisual.height * sourceAspect) : firstVisual?.width;
  const displayLongEdge = Math.max(displayWidth ?? firstVisual?.width ?? 0, firstVisual?.height ?? 0) || undefined;
  const targetAspect = parseAspectRatio(input.targetRatio);
  // ACT: 只有明确目标画幅才写入计划；adaptive/非法值在 resolveTimelineTargetRatio 已被拒绝，这里再做一次口径兜底。
  const targetRatio = targetAspect && input.targetRatio ? input.targetRatio.trim() : undefined;
  let width = evenDimension(input.width ?? displayWidth, 1920);
  let height = evenDimension(input.height ?? firstVisual?.height, 1080);
  if (input.width === undefined && input.height === undefined) {
    if (targetAspect) {
      if (firstVisual?.height && sourceAspect && Math.abs(sourceAspect - targetAspect) / targetAspect <= 0.005) {
        height = evenDimension(firstVisual.height, 1080);
        width = evenDimension(Math.round(height * targetAspect), 1920);
      } else if (targetAspect >= 1) {
        width = evenDimension(displayLongEdge, 1920);
        height = evenDimension(Math.round(width / targetAspect), 1080);
      } else {
        height = evenDimension(displayLongEdge, 1920);
        width = evenDimension(Math.round(height * targetAspect), 1080);
      }
    } else {
      if (sourceAspect && firstVisual?.height && Math.abs(width / height - sourceAspect) / sourceAspect > 0.005) {
        height = evenDimension(firstVisual.height, 1080);
        width = evenDimension(Math.round(height * sourceAspect), 1920);
      }
    }
  }
  const fps = `${input.timeline.fps.numerator}/${input.timeline.fps.denominator}`;
  const fpsNumber = frameRateToNumber(input.timeline.fps);

  // ACT: 导出计划与源证据快照共用同一份“有效输入”计算，禁止两套筛选规则。
  const effective = input.effectiveInputs ?? computeEffectiveExportInputs({
    timeline: input.timeline,
    assets: input.assets,
    missingClipIds: input.missingClipIds,
    preSkippedClipIds: input.preSkippedClipIds,
    soundMode,
  });
  const { visualInputs, textInputs, audioInputs, placeholderEnds } = effective;
  warnings.push(...effective.warnings);
  // ACT: 逐条字幕样式的生效值由 resolveClipSubtitleStyle 统一合并；只有时间轴与实际参与渲染的字幕片段
  // 都没有样式记录时才走旧的逐字节导出路径（an5+pos、44px、默认样式行）。
  // 只看 textInputs：禁用/空正文/隐藏轨上的片段不会出现在成片里，不能因为它们的残留样式翻转整份导出的样式模式。
  const legacyTextStyle = input.timeline.subtitleStyle === undefined
    && textInputs.every(item => item.clip.textStyle === undefined);
  skippedClipIds.push(...effective.skippedClipIds);

  // ACT: 输出总时长按实际采用片段重新计算：源时长截短后不能留下黑场/静音尾；
  // 缺失占位仍按原片段结束时间计入，保证“界面说占位、导出也占位”。
  const occupiedEnd = Math.max(
    0,
    ...visualInputs.map(item => (item.windowStart ?? seconds(item.clip.start)) + item.duration),
    ...textInputs.map(item => seconds(item.clip.start) + seconds(item.clip.duration)),
    ...audioInputs.map(item => (item.windowStart ?? seconds(item.clip.start)) + item.duration),
    ...placeholderEnds,
  );
  const durationSeconds = Math.max(0.1, Math.min(declaredDurationSeconds, occupiedEnd > 0 ? occupiedEnd : declaredDurationSeconds));

  const allClips = input.timeline.tracks.flatMap(track => track.clips);
  if (!allClips.length) throw Object.assign(new Error(t`时间轴没有片段，无法导出成片`), { status: 400, code: "TIMELINE_EXPORT_EMPTY" });
  // ACT: 空轴守卫必须按“真的会被渲染的片段”判断；隐藏轨/禁用片段会计入上面的总数，导致后续构建拿到零输入。
  // 用户已批准缺失占位时，全部片段缺失仍要导出一段黑场/静音，而不是报“没有可渲染片段”。
  if (!visualInputs.length && !textInputs.length && !audioInputs.length && !placeholderEnds.length) {
    throw Object.assign(new Error(t`时间轴没有可渲染的片段（可见轨道为空、被隐藏或被静音总线排除），无法导出成片；请检查轨道隐藏/静音与音频总线静音设置`), { status: 400, code: "TIMELINE_EXPORT_EMPTY" });
  }

  const missingClipIds = findMissingClipIds({ timeline: input.timeline, assets: input.assets, missingClipIds: input.missingClipIds });
  if (missingClipIds.length && !input.allowMissing) throw new TimelineExportMissingError(describeMissingClips(input.timeline, input.assets, missingClipIds));

  const calls: TimelineFfmpegCall[] = [];
  const parts: string[] = [];
  let inputIndex = 0;
  const addInput = (absolutePath: string, options?: string[]) => {
    const index = inputIndex++;
    calls.push({ method: "input", args: [absolutePath] });
    if (options?.length) calls.push({ method: "inputOptions", args: [options] });
    return index;
  };

  /**
   * 音频读源链：读源窗口并把时间轴时间归零，不含音量/效果/淡变/平移。
   * ACT: 速度曲线片段逐段读取源窗口，用 atempo 压伸到时间轴时长后 concat 成整段音频流；
   * 其它片段沿用原来的单输入链，返回值直接拼到同一个滤镜串里，保证无新字段时逐字节不变。
   */
  const addAudioSourceChain = (item: AudioInput, label: string): { prefix: string; filters: string[] } => {
    if (item.segments?.length) {
      const segmentLabels = item.segments.map((segment, segmentIndex) => {
        const segmentInput = addInput(item.asset.absolutePath!, [
          ...(segment.sourceStartSeconds > 0 ? ["-ss", segment.sourceStartSeconds.toFixed(3)] : []),
          "-t", segment.sourceDurationSeconds.toFixed(3),
        ]);
        const segmentLabel = `${label}seg${segmentIndex}`;
        parts.push(`[${segmentInput}:a:0]${[
          `atrim=start=0:end=${segment.sourceDurationSeconds.toFixed(3)}`,
          "asetpts=PTS-STARTPTS",
          ...(segment.speed !== 1 ? atempoChain(segment.speed) : []),
          `atrim=start=0:end=${segment.durationSeconds.toFixed(3)}`,
          "asetpts=PTS-STARTPTS",
          "aformat=sample_rates=48000:channel_layouts=stereo",
        ].join(",")}[${segmentLabel}]`);
        return segmentLabel;
      });
      parts.push(`${segmentLabels.map(segmentLabel => `[${segmentLabel}]`).join("")}concat=n=${segmentLabels.length}:v=0:a=1[${label}]`);
      return { prefix: `[${label}]`, filters: [] };
    }
    // ACT: 定格只冻结画面，原声从片段起点照常前进；多机位裁窗时按窗口局部时间把源起点一起后移。
    const trimIn = item.clip.freeze === true && item.windowStart !== undefined
      ? seconds(item.clip.trimIn) + Math.max(0, item.windowStart - seconds(item.clip.start))
      : item.sourceStart ?? seconds(item.clip.trimIn);
    const sourceInput = addInput(item.asset.absolutePath!, [
      ...(trimIn > 0 ? ["-ss", trimIn.toFixed(3)] : []),
      "-t", item.sourceDuration.toFixed(3),
    ]);
    return { prefix: `[${sourceInput}:a:0]`, filters: audioSourceFilters(item) };
  };

  parts.push(`color=c=black:s=${width}x${height}:r=${fps}:d=${durationSeconds.toFixed(3)}[canvas0]`);
  let videoLabel = "canvas0";
  let layerIndex = 0;

  for (const item of visualInputs) {
    const speed = clipSpeed(item.clip);
    // ACT: 接缝窗口会把片段的有效渲染窗口向源内延伸；left 只用尾部余量、right 只用头部余量。
    const seamHead = item.seams?.find(seam => seam.role === "right");
    const seamTail = item.seams?.find(seam => seam.role === "left");
    const headExtension = seamHead?.headExtension ?? 0;
    const tailExtension = seamTail?.tailExtension ?? 0;
    const clipDuration = item.duration;
    const clipStart = seconds(item.clip.start);
    // ACT: 多机位窗口把片段裁成子窗口；渲染起点、片段局部时间偏移与淡变窗口都按窗口起点换算。
    const start = item.windowStart ?? clipStart;
    const pieceLocalStart = start - clipStart;
    const localOffset = Math.max(0, pieceLocalStart);
    // ACT: 转场参数按整段片段时长定义；裁窗/拆段后仍以片段局部时间求值，转场窗口不随窗口漂移。
    const transitionDuration = localOffset > 0 || item.segments ? seconds(item.clip.duration) : clipDuration;
    const renderStart = start - headExtension;
    const renderDuration = clipDuration + headExtension + tailExtension;
    // ACT: 头部延伸把滤镜局部时间 0 前移到更早的源位置，多机位窗口把局部时间后移；动画/转场表达式按同一偏移回正。
    const timeShiftSeconds = localOffset - headExtension;
    const filterTimeToken = offsetTimeToken("t", timeShiftSeconds);
    const localTimeToken = offsetTimeToken("T", timeShiftSeconds);
    // ACT: 先把非方形像素归一化为方形像素，再按“片段布框”等比缩放并 pad；
    // 否则 scale 按存储像素计算、末尾 setsar=1 会把 anamorphic 源改成错误 DAR。
    const sourceSample = parseAspectRatio(item.asset.sampleAspectRatio);
    const sourceDisplay = parseAspectRatio(item.asset.displayAspectRatio) ?? item.asset.displayAspectRatioValue;
    const pixelAspectFilters: string[] = [];
    if (sourceSample && Math.abs(sourceSample - 1) > 0.001) {
      pixelAspectFilters.push(`scale=trunc(iw*${sourceSample.toFixed(9)}/2)*2:ih`, "setsar=1");
    } else if (!sourceSample && sourceDisplay && item.asset.width && item.asset.height
      && Math.abs(sourceDisplay - item.asset.width / item.asset.height) / sourceDisplay > 0.005) {
      pixelAspectFilters.push(`scale=trunc(ih*${sourceDisplay.toFixed(9)}/2)*2:ih`, "setsar=1");
    }
    // ACT: 速度曲线片段逐段读取源窗口，段内归一到时间轴时间与目标帧率后 concat 成整段片段流；
    // 之后的缩放/动画/转场/透明度仍按整段片段的局部时间求值，与不拆段时的语义一致。
    let chainInputLabel: string;
    if (item.segments?.length) {
      const segmentLabels = item.segments.map((segment, segmentIndex) => {
        const segmentInput = addInput(item.asset.absolutePath!, [
          ...(segment.sourceStartSeconds > 0 ? ["-ss", segment.sourceStartSeconds.toFixed(3)] : []),
          "-t", segment.sourceDurationSeconds.toFixed(3),
        ]);
        const segmentLabel = `tm${layerIndex}s${segmentIndex}`;
        parts.push(`[${segmentInput}:v:0]${[
          `setpts=(PTS-STARTPTS)/${expressionNumber(segment.speed)}`,
          ...pixelAspectFilters,
          `fps=${fps}`,
        ].join(",")}[${segmentLabel}]`);
        return segmentLabel;
      });
      chainInputLabel = `tm${layerIndex}`;
      parts.push(`${segmentLabels.map(label => `[${label}]`).join("")}concat=n=${segmentLabels.length}:v=1:a=0[${chainInputLabel}]`);
    } else {
      const sourceTrimStart = (item.sourceStart ?? seconds(item.clip.trimIn)) - headExtension * speed;
      const sourceReadDuration = item.sourceDuration + (headExtension + tailExtension) * speed;
      // ACT: 延伸后不能读到源文件末尾之外；有 ffprobe 源时长时按可用长度夹一次，保持尾部帧时间戳稳定。
      const sourceReadEnd = item.asset.sourceDurationSeconds !== undefined && item.seams
        ? Math.min(sourceReadDuration, Math.max(0, item.asset.sourceDurationSeconds - sourceTrimStart))
        : sourceReadDuration;
      const sourceIndex = addInput(item.asset.absolutePath!, item.asset.kind === "image"
        ? ["-loop", "1", "-t", (clipDuration + headExtension + tailExtension).toFixed(3)]
        : [
          ...(sourceTrimStart > 0 ? ["-ss", sourceTrimStart.toFixed(3)] : []),
          "-t", sourceReadEnd.toFixed(3),
        ]);
      chainInputLabel = `${sourceIndex}:v:0`;
    }
    const scaleX = item.transform.scale.x;
    const scaleY = item.transform.scale.y;
    const rotation = item.transform.rotation;
    const scaleAnimated = Boolean(scaleX.expression || scaleY.expression);
    const rotationAnimated = Boolean(rotation.expression);
    const staticRotation = Math.abs(rotation.value) > 1e-6;
    const rotationInvolved = rotationAnimated || staticRotation;
    const proportionalScale = scaleAnimated && rotationInvolved && proportionalScaleAnimation(item.clip);
    // ACT: 旋转要求输入尺寸固定，只能先旋转再逐帧缩放，且只对等比缩放等价；不等比缩放与旋转冲突时
    // 保留缩放动画、旋转按 0 度合成并 warning，不静默输出错误画面。
    const degradeRotation = rotationInvolved && scaleAnimated && !proportionalScale;
    if (degradeRotation) {
      warnings.push({
        code: "animation-combination-degraded",
        message: t`旋转与不等比缩放动画同时存在，导出无法同时逐帧实现，旋转已按 0 度合成`,
        clipId: item.clip.id,
      });
    }
    const useRotation = rotationInvolved && !degradeRotation;
    const animatedGeometry = scaleAnimated || rotationAnimated;
    const scaleLimitsX = scalarExtremes(scaleX, scaleX.value);
    const scaleLimitsY = scalarExtremes(scaleY, scaleY.value);
    // ACT: 逐帧缩放表达式把比例夹在 0.01–64 倍，避免异常关键帧把中间帧撑到无法分配；越界必须 warning。
    if (scaleAnimated && (scaleLimitsX.min < 0.01 || scaleLimitsY.min < 0.01 || scaleLimitsX.max > 64 || scaleLimitsY.max > 64)) {
      warnings.push({
        code: "animation-scale-clamped",
        message: t`关键帧缩放超出可导出范围（0.01–64 倍），成片按边界值合成`,
        clipId: item.clip.id,
      });
    }
    const scaleMaxX = scaleLimitsX.max;
    const scaleMaxY = scaleLimitsY.max;
    const targetWidth = Math.max(2, Math.round(width * Math.max(0.01, scaleX.value)));
    const targetHeight = Math.max(2, Math.round(height * Math.max(0.01, scaleY.value)));
    const baseWidth = Math.min(8192, Math.max(2, Math.round(width * Math.max(0.01, Math.min(64, scaleMaxX)))));
    const baseHeight = Math.min(8192, Math.max(2, Math.round(height * Math.max(0.01, Math.min(64, scaleMaxY)))));
    const rotationStage = useRotation ? buildRotationStage(item, baseWidth, baseHeight, filterTimeToken) : undefined;
    const filters: string[] = [];
    // ACT: 速度曲线拆段时源时间换算已在各段完成，这里只保留拆段外的原有链；
    // 倒放先翻转源窗口帧序，定格只留入点一帧再用 tpad 克隆补齐片段时长；图片是常量帧，不需要翻转或定格。
    if (!item.segments?.length) {
      if (item.asset.kind === "video" && item.clip.reverse === true) filters.push("reverse");
      if (item.asset.kind === "video" && item.clip.freeze === true) {
        filters.push("trim=end_frame=1", "setpts=PTS-STARTPTS", `tpad=stop_mode=clone:stop_duration=${clipDuration.toFixed(3)}`);
      }
      // ACT: 变速先把源时间戳压/伸到时间轴时间，后续 fps、淡入淡出与关键帧表达式看到的 t 就是
      // 时间轴局部秒，因此动画与淡变语义与 1 倍速一致；图片是常量帧，直接按时间轴时长循环即可。
      if (item.asset.kind === "video" && speed !== 1) filters.push(`setpts=PTS/${expressionNumber(speed)}`);
      filters.push(...pixelAspectFilters);
    }
    if (!animatedGeometry) {
      // 位置/不透明度动画不改布框：沿用静态 scale+pad，保证无几何动画时与旧导出逐项一致。
      filters.push(
        `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease`,
        `pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
      );
    } else if (rotationStage) {
      filters.push(`scale=${baseWidth}:${baseHeight}:force_original_aspect_ratio=decrease`);
    } else {
      filters.push(dynamicScaleFilter(item, width, height, filterTimeToken));
    }
    // ACT: 拆段路径已在各段做过 fps 归一；其余路径保持原来的 fps 位置。
    if (!item.segments?.length) filters.push(`fps=${fps}`);
    // ACT: 片段效果只作用于该片段画面，放在缩放/补边之后、format=rgba 与淡变/转场之前；
    // 无效果时不追加任何滤镜，保持原有滤镜串逐字不变。
    filters.push(...clipEffectVideoFilters(item.clip, warnings, timelineEffectFilterOptions(input)));
    filters.push("format=rgba");
    // ACT: 淡变窗口按整段片段局部时间定义；头部延伸把窗口起点后移、多机位裁窗可能切在淡变窗口内。
    // 切在窗口内时从窗口起点重新起淡并给 warning，不静默丢掉转场也不画出不存在的渐变。
    const fadeWindowFilters = (fadeIn: number, fadeOut: number): string[] => {
      const result: string[] = [];
      const fadeInStart = -pieceLocalStart;
      if (fadeIn > 0 && fadeInStart + fadeIn > 1e-3) {
        const startSeconds = Math.max(0, fadeInStart);
        const duration = fadeInStart >= 0 ? fadeIn : fadeIn + fadeInStart;
        if (fadeInStart < 0) {
          warnings.push({
            code: "transition-window-cutting",
            message: t`片段「${item.clip.name || item.clip.assetRef.assetId}」的淡入被多机位窗口切开，淡入已按窗口起点重新开始`,
            clipId: item.clip.id,
          });
        }
        result.push(`fade=t=in:st=${startSeconds > 0 ? startSeconds.toFixed(3) : "0"}:d=${Math.max(1e-3, duration).toFixed(3)}:alpha=1`);
      }
      const fadeOutStart = transitionDuration - fadeOut - pieceLocalStart;
      if (fadeOut > 0 && fadeOutStart + fadeOut > 1e-3) {
        const startSeconds = Math.max(0, fadeOutStart);
        const duration = fadeOutStart >= 0 ? fadeOut : transitionDuration - pieceLocalStart;
        if (fadeOutStart < 0) {
          warnings.push({
            code: "transition-window-cutting",
            message: t`片段「${item.clip.name || item.clip.assetRef.assetId}」的淡出被多机位窗口切开，淡出已按窗口起点重新开始`,
            clipId: item.clip.id,
          });
        }
        result.push(`fade=t=out:st=${startSeconds.toFixed(3)}:d=${Math.max(1e-3, duration).toFixed(3)}:alpha=1`);
      }
      return result;
    };
    if (item.fade > 0 && !item.dipToBlack) filters.push(...fadeWindowFilters(item.fade, item.fade));
    const opacityExpression = item.transform.opacity.expression;
    const opacityPixelFrames = width * height * Math.max(1, Math.ceil(clipDuration * fpsNumber));
    const opacityAnimated = Boolean(opacityExpression) && opacityPixelFrames <= MAX_OPACITY_ANIMATION_PIXEL_FRAMES;
    if (opacityExpression && !opacityAnimated) {
      warnings.push({
        code: "animation-opacity-degraded",
        message: t`不透明度动画按逐像素计算，片段过长/画幅过大，已按首帧静态合成`,
        clipId: item.clip.id,
      });
    }
    // ACT: crossfade/wipe 只改 alpha，与不透明度动画共用同一次 geq 逐像素计算；
    // 超出“画幅像素 × 帧数”预算时按线性淡变近似并 warning，避免把导出拖到不可用。
    const transitionAlpha = item.transition?.kind === "crossfade"
      ? crossfadeAlphaExpression(item.transition, transitionDuration, localTimeToken)
      : item.transition?.kind === "wipe"
        ? wipeAlphaExpression(item.transition, transitionDuration, localTimeToken)
        : undefined;
    // ACT: 接缝转场的 alpha 只加在 right 侧片段上，left 保持不透明；right 的渲染窗口起点就是窗口起点，
    // 因此窗口在滤镜局部时间里从 0 秒开始。
    let seamAlpha = seamHead ? seamAlphaExpression(seamHead, 0) : undefined;
    let maskAlpha = transitionAlpha;
    if (seamAlpha && opacityPixelFrames > MAX_OPACITY_ANIMATION_PIXEL_FRAMES) {
      warnings.push({
        code: "seam-transition-degraded",
        message: t`接缝转场逐像素遮罩计算量过大（画幅或片段过长），已按线性淡变近似`,
        clipId: item.clip.id,
      });
      filters.push(`fade=t=in:st=0:d=${Math.max(0, seamHead!.windowEnd - seamHead!.windowStart).toFixed(3)}:alpha=1`);
      seamAlpha = undefined;
    }
    if (seamAlpha) maskAlpha = maskAlpha ? `(${maskAlpha})*(${seamAlpha})` : seamAlpha;
    if (transitionAlpha && opacityPixelFrames > MAX_OPACITY_ANIMATION_PIXEL_FRAMES) {
      warnings.push({
        code: "transition-degraded",
        message: t`转场逐像素遮罩计算量过大（画幅或片段过长），已按线性淡变近似`,
        clipId: item.clip.id,
      });
      const span = item.transition!.span;
      filters.push(...fadeWindowFilters(span, span));
      maskAlpha = undefined;
    }
    if (maskAlpha) {
      const opacityFactor = opacityAnimated && opacityExpression
        ? `min(1,max(0,(${opacityExpression})))*${expressionNumber(item.trackOpacity)}`
        : expressionNumber(item.opacity);
      const alpha = `alpha(X,Y)*min(1,max(0,(${maskAlpha})))*${opacityFactor}`;
      filters.push(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${materializeExpression(alpha, localTimeToken)}'`);
    } else if (opacityAnimated && opacityExpression) {
      // ACT: colorchannelmixer 不支持逐帧表达式，不透明度动画用 geq 只改 alpha；alpha(X,Y) 保留
      // 已有的转场淡化与源透明度，再乘动画曲线与轨道不透明度。
      const alpha = `alpha(X,Y)*min(1,max(0,(${opacityExpression})))*${expressionNumber(item.trackOpacity)}`;
      filters.push(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${materializeExpression(alpha, localTimeToken)}'`);
    } else if (item.opacity < 0.999) {
      filters.push(`colorchannelmixer=aa=${item.opacity.toFixed(3)}`);
    }
    if (rotationStage) filters.push(rotationStage.filter);
    else if (!animatedGeometry && staticRotation) {
      filters.push(`rotate=${(rotation.value * Math.PI / 180).toFixed(6)}:ow=rotw(iw):oh=roth(ih):c=none`);
    }
    if (rotationStage && scaleAnimated) {
      const exactScale = scaleX.expression ? scaleX : scaleY;
      const maxScale = scaleX.expression ? scaleMaxX : scaleMaxY;
      const postFilter = postRotationScaleFilter(exactScale, maxScale, rotationStage.width, rotationStage.height, filterTimeToken);
      if (postFilter) filters.push(postFilter);
    }
    filters.push(`setpts=PTS-STARTPTS+${renderStart.toFixed(3)}/TB`);
    const layerLabel = `layer${layerIndex}`;
    const inputLabel = `vl${layerIndex}`;
    // ACT: slide 的位移叠加在 position 表达式上，不改写已有 position 关键帧曲线；方向决定落在 x 还是 y 轴。
    const slide = item.transition?.kind === "slide" ? item.transition : undefined;
    const slideOffset = slide ? slideOffsetExpression(slide, transitionDuration, clipStart > 0 ? `(t-${expressionNumber(clipStart)})` : "t") : undefined;
    const slideOnX = slide?.direction === "left" || slide?.direction === "right";
    const slideOnY = slide?.direction === "up" || slide?.direction === "down";
    // 接缝 slide 用全局时间 t 表达窗口进度；不带接缝时保持原有 x/y 表达式逐字节不变。
    const seamSlideOffsets = (item.seams ?? []).filter(seam => seam.kind === "slide").map(seam => seamSlideOffsetExpression(seam));
    const ownXOffset = slideOnX ? slideOffset : undefined;
    const ownYOffset = slideOnY ? slideOffset : undefined;
    const seamXOffsets = seamSlideOffsets.filter(offset => offset.axis === "x").map(offset => offset.expression);
    const seamYOffsets = seamSlideOffsets.filter(offset => offset.axis === "y").map(offset => offset.expression);
    const overlayXOffset = seamXOffsets.length
      ? [...(ownXOffset ? [ownXOffset] : []), ...seamXOffsets].map(part => `(${part})`).join("+")
      : ownXOffset;
    const overlayYOffset = seamYOffsets.length
      ? [...(ownYOffset ? [ownYOffset] : []), ...seamYOffsets].map(part => `(${part})`).join("+")
      : ownYOffset;
    const overlayX = overlayPositionExpression(item.transform.position.x, "x", width, clipStart, overlayXOffset);
    const overlayY = overlayPositionExpression(item.transform.position.y, "y", height, clipStart, overlayYOffset);
    parts.push(`[${chainInputLabel}]${filters.join(",")}[${inputLabel}]`);
    parts.push(`[${videoLabel}][${inputLabel}]overlay=x='${overlayX}':y='${overlayY}':enable='${enableBetween(renderStart, renderStart + renderDuration)}':shortest=0:format=auto[${layerLabel}]`);
    videoLabel = layerLabel;
    layerIndex += 1;
  }

  // ACT: 文字滤镜追加在视觉合成之后，估算基数取已生成的输入参数与滤镜串，用于判断是否整体转 ASS。
  const textCommandBaseLength = estimateCommandLength(calls, { method: "run", args: [] }) + parts.join(";").length;
  const textMode = selectTimelineTextRenderMode({
    textInputs,
    capabilities: input.capabilities,
    baseCommandLength: textCommandBaseLength,
  });
  let subtitleFile: TimelineExportPlan["subtitleFile"];
  let textFiles: TimelineExportPlan["textFiles"];
  const renderedTextInputs: TextInput[] = [];
  if (textInputs.length && textMode === "none") {
    // ACT: 文字不可渲染不能静默出片；只有调用方拿到用户明确同意（allowTextUnavailable）才允许跳过。
    if (!input.allowTextUnavailable) throw new TimelineTextUnavailableError(textInputs.map(item => item.clip.id));
    warnings.push({ code: "text-unavailable", message: t`当前 FFmpeg 缺少 drawtext/subtitles 滤镜，文字片段已跳过` });
    for (const item of textInputs) skippedClipIds.push(item.clip.id);
  } else if (textInputs.length && textMode === "subtitles") {
    if (input.subtitleAbsolutePath) {
      subtitleFile = { path: input.subtitleAbsolutePath, content: buildAssSubtitles(textInputs, width, height, input.timeline.subtitleStyle, legacyTextStyle) };
      parts.push(`[${videoLabel}]subtitles='${escapeFontPath(input.subtitleAbsolutePath)}'[txtass]`);
      videoLabel = "txtass";
      renderedTextInputs.push(...textInputs);
    } else {
      warnings.push({ code: "text-unavailable", message: t`缺少字幕临时文件路径，文字片段已跳过` });
      for (const item of textInputs) skippedClipIds.push(item.clip.id);
    }
  } else if (textInputs.length) {
    const written: NonNullable<TimelineExportPlan["textFiles"]> = [];
    textInputs.forEach((item, textIndex) => {
      const style = resolveClipSubtitleStyle(input.timeline.subtitleStyle, item.clip.textStyle);
      const start = seconds(item.clip.start);
      const end = start + seconds(item.clip.duration);
      // ACT: 字体文件按主文案与副行合并判断，副行含 CJK 时不能落到 Arial。
      const textValue = resolveRenderedText(item.text, style.secondaryLine);
      const fontFile = systemFontFile(textValue, style.bold);
      const fontSize = Math.max(8, Math.round(style.fontSizePx * Math.max(0.01, item.scale)));
      const nextLabel = `txt${textIndex}`;
      // ACT: 文本走临时文件；命令行内联只保留滤镜参数，避免引号/反斜杠/百分号触发解析歧义。
      const textFile = input.textFileBaseAbsolute ? `${input.textFileBaseAbsolute}-${textIndex}.txt` : undefined;
      if (textFile) written.push({ path: textFile, content: textValue });
      // ACT: 与 ASS 分支同源：逐条按生效样式取 marginVPx/alignment；marginVPx > 0 才贴底，否则保持 transform.position 定位。
      const anchored = style.marginVPx > 0;
      const marginV = Math.round(Math.min(style.marginVPx, height * 0.3));
      const x = anchored
        ? style.alignment === "left" ? "0" : style.alignment === "right" ? "(w-text_w)" : "(w-text_w)/2"
        : `(w-text_w)*${item.position.x.toFixed(6)}`;
      const y = anchored ? `h-text_h-${marginV}` : `(h-text_h)*${item.position.y.toFixed(6)}`;
      const lineSpacing = legacyTextStyle ? undefined : Math.max(0, Math.round((style.lineHeight - 1) * fontSize));
      const filter = [
        textFile ? `drawtext=textfile='${escapeFontPath(textFile)}'` : `drawtext=text='${escapeFilterText(textValue)}'`,
        `expansion=none`,
        `x='${x}'`,
        `y='${y}'`,
        `fontsize=${fontSize}`,
        `fontcolor=white`,
        `alpha=${item.opacity.toFixed(3)}`,
        ...(lineSpacing !== undefined ? [`line_spacing=${lineSpacing}`] : []),
        ...(style.outlinePx > 0 ? [`borderw=${Math.round(style.outlinePx)}`, `bordercolor=black`] : []),
        `box=1`,
        `boxcolor=black@0.35`,
        `boxborderw=12`,
        ...(fontFile ? [`fontfile='${escapeFontPath(fontFile)}'`] : []),
        `enable='${enableBetween(start, end)}'`,
      ].join(":");
      parts.push(`[${videoLabel}]${filter}[${nextLabel}]`);
      videoLabel = nextLabel;
    });
    if (written.length) textFiles = written;
    renderedTextInputs.push(...textInputs);
  }

  // dipToBlack 是全画幅转场：必须在所有视频、图片和文字层合成后执行。
  // enable 将每次 fade 限制在对应转场窗口，避免 fade=out 把后续时间轴持续压黑。
  // ACT: dipToBlack 是全画幅转场，按片段整段定义；同一片段拆成多个窗口/分段时只加一次，避免重复压黑。
  const dipFilters: string[] = [];
  const seenDipClipIds = new Set<string>();
  for (const item of visualInputs) {
    if (!item.dipToBlack || item.fade <= 0 || seenDipClipIds.has(item.clip.id)) continue;
    seenDipClipIds.add(item.clip.id);
    const start = seconds(item.clip.start);
    const end = start + (item.windowStart !== undefined || item.segments ? seconds(item.clip.duration) : item.duration);
    const exitStart = Math.max(start, end - item.fade);
    dipFilters.push(
      `fade=t=in:st=${start.toFixed(3)}:d=${item.fade.toFixed(3)}:enable='${enableBetween(start, start + item.fade)}'`,
      `fade=t=out:st=${exitStart.toFixed(3)}:d=${item.fade.toFixed(3)}:enable='${enableBetween(exitStart, end)}'`,
    );
  }
  if (dipFilters.length) {
    parts.push(`[${videoLabel}]${dipFilters.join(",")}[dip]`);
    videoLabel = "dip";
  }

  // ACT: 自动闪避按音频轨配置；sidechaincompress 需要触发轨的独立音频输入，因此先构建 sidechain 总线。
  // 能力查询失败（undefined）按支持处理，只有探测明确报告缺失时才回退，避免探测失败把正常导出降级。
  const sidechainSupported = input.capabilities?.sidechainCompress !== false;
  const duckingByTrackId = new Map<string, ReturnType<typeof resolveTimelineDucking>>();
  for (const track of input.timeline.tracks) {
    if (track.kind !== "audio" || !track.ducking) continue;
    // 没有进入混音的轨道（静音/隐藏/空轨）不需要压缩器。
    if (!audioInputs.some(item => item.track.id === track.id)) continue;
    duckingByTrackId.set(track.id, resolveTimelineDucking(track.ducking));
  }
  const sidechainBusByTrackId = new Map<string, string>();
  let sidechainIndex = 0;
  for (const [trackId, ducking] of duckingByTrackId) {
    const duckedTrack = input.timeline.tracks.find(track => track.id === trackId)!;
    if (!sidechainSupported) {
      warnings.push({
        code: "ducking-unsupported",
        message: t`当前 FFmpeg 缺少 sidechaincompress 滤镜，自动闪避已回退为普通音量`,
        trackId,
      });
      continue;
    }
    // ACT: 触发轨的音频链复制一份作为 sidechain；缺失（静音/隐藏/无片段）时不能静默按已闪避出片。
    const triggerInputs = audioInputs.filter(item => item.track.id === ducking.triggerTrackId);
    if (!triggerInputs.length) {
      warnings.push({
        code: "ducking-trigger-missing",
        message: t`轨道「${duckedTrack.name || duckedTrack.id}」的自动闪避触发轨没有可用音频，已回退为普通音量`,
        trackId,
      });
      continue;
    }
    const labels: string[] = [];
    triggerInputs.forEach(item => {
      const label = `duck${sidechainIndex}a${labels.length}`;
      const source = addAudioSourceChain(item, `${label}src`);
      parts.push(`${source.prefix}${[...source.filters, ...audioSidechainTailFilters(item, durationSeconds)].join(",")}[${label}]`);
      labels.push(label);
    });
    if (labels.length === 1) {
      // 单片段时镜像链本身就是总线，省掉一次 amix。
      sidechainBusByTrackId.set(trackId, labels[0]!);
    } else {
      const busLabel = `duckbus${sidechainIndex}`;
      parts.push(`${labels.map(label => `[${label}]`).join("")}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0[${busLabel}]`);
      sidechainBusByTrackId.set(trackId, busLabel);
    }
    sidechainIndex += 1;
  }

  // ACT: 音频总线在片段链之后单独汇总：每条 bus 的输入先 amix，再套总线音量/限幅，最后进主混音。
  // 没有分配总线的输入保持原顺序；没有 bus 的工程完全不生成额外滤镜，complexFilter 逐字节不变。
  const audioMixLabels: string[] = [];
  const audioMixLabelBusIds: (string | undefined)[] = [];
  const busMixLabels = new Map<string, string[]>();
  const pushAudioMixLabel = (label: string, bus: TimelineAudioBus | undefined) => {
    audioMixLabels.push(label);
    audioMixLabelBusIds.push(bus?.id);
    if (!bus) return;
    const labels = busMixLabels.get(bus.id);
    if (labels) labels.push(label);
    else busMixLabels.set(bus.id, [label]);
  };
  audioInputs.forEach((item, audioIndex) => {
    // ACT: 总线只对独立音频轨生效；视频轨原声没有 busId，始终直接进主混音。
    const trackBus = item.track.kind === "audio" ? resolveTrackBus(input.timeline, item.track) : undefined;
    const clipDuration = item.duration;
    const clipStart = seconds(item.clip.start);
    const start = item.windowStart ?? clipStart;
    const pieceLocalStart = start - clipStart;
    const localOffset = Math.max(0, pieceLocalStart);
    // ACT: 音量/淡变按整段片段局部时间定义；裁窗/拆段后按窗口局部时间换算，转场窗口不随窗口漂移。
    const transitionDuration = localOffset > 0 || item.segments ? seconds(item.clip.duration) : clipDuration;
    const filterTimeToken = localOffset > 0 ? `(t+${expressionNumber(localOffset)})` : "t";
    const label = `aud${audioIndex}`;
    // ACT: 轨道声像/限幅按片段链尾应用；同一轨道片段在时间上互不重叠，逐片段限幅等价于轨道总线限幅。
    const trackPan = resolveTrackPan(item.track);
    const panFilter = trackPan !== 0 ? audioPanFilter(trackPan) : undefined;
    const trackLimiter = item.track.limiter ? resolveAudioLimiter(item.track.limiter) : undefined;
    const trackMixFilters = [
      ...(panFilter ? [panFilter] : []),
      ...(trackLimiter ? [audioLimiterFilter(trackLimiter)] : []),
    ];
    const source = addAudioSourceChain(item, `${label}base`);
    const filters = [
      // ACT: 音量关键帧用 volume eval=frame；asetpts 已把片段局部时间归零，表达式里的 t 就是局部秒。
      ...(item.volumeExpression
        ? [`volume=volume='${materializeExpression(`max(0,(${item.volumeExpression}))`, filterTimeToken)}':eval=frame`]
        : [`volume=${item.volume.toFixed(3)}`]),
    ];
    // ACT: 片段音频效果（增益）叠加在片段自身音量之后、淡入淡出之前；无音频效果时不追加滤镜。
    filters.push(...clipEffectAudioFilters(item.clip, warnings));
    // ACT: 音频淡入/淡出独立于画面转场，未设置 audioFade 时回退旧转场时长；afade 按片段局部时间作用，
    // 必须排在 adelay 之前，否则非零起点片段淡化的是延迟后的静音，起点仍然突变。
    // 多机位窗口切在淡变窗口内时从窗口起点重新起淡并给 warning，不静默丢淡变。
    if (item.fadeIn > 0 && localOffset < item.fadeIn) {
      const duration = localOffset > 0 ? item.fadeIn - localOffset : item.fadeIn;
      if (localOffset > 0) {
        warnings.push({
          code: "transition-window-cutting",
          message: t`片段「${item.clip.name || item.clip.assetRef.assetId}」的音频淡入被多机位窗口切开，淡入已按窗口起点重新开始`,
          clipId: item.clip.id,
        });
      }
      filters.push(`afade=t=in:st=0:d=${Math.max(1e-3, duration).toFixed(3)}`);
    }
    if (item.fadeOut > 0 && transitionDuration - localOffset > 1e-3) {
      const fadeOutStart = transitionDuration - item.fadeOut - localOffset;
      if (fadeOutStart >= 0) {
        filters.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${item.fadeOut.toFixed(3)}`);
      } else {
        warnings.push({
          code: "transition-window-cutting",
          message: t`片段「${item.clip.name || item.clip.assetRef.assetId}」的音频淡出被多机位窗口切开，淡出已按窗口起点重新开始`,
          clipId: item.clip.id,
        });
        filters.push(`afade=t=out:st=0:d=${Math.max(1e-3, transitionDuration - localOffset).toFixed(3)}`);
      }
    }
    // ACT: 时间平移最后执行；线性增益/淡化与平移可交换，先后不影响听感。
    filters.push(...audioDelayFilters(item, start));
    const sidechainBus = sidechainBusByTrackId.get(item.track.id);
    const ducking = sidechainBus ? duckingByTrackId.get(item.track.id) : undefined;
    // ACT: 没有闪避时声像/限幅直接接在片段链尾；有闪避时放在压缩器之后，避免压缩器看到已被声像改写的电平。
    if (!(sidechainBus && ducking)) filters.push(...trackMixFilters);
    parts.push(`${source.prefix}${[...source.filters, ...filters].join(",")}[${label}]`);
    if (sidechainBus && ducking) {
      // ACT: 压缩器排在主链音量/淡变/平移之后，两条链都已在时间轴绝对时间上对齐；没有触发总线时保持普通音量。
      const duckedLabel = `audsc${audioIndex}`;
      parts.push(`[${label}][${sidechainBus}]${sidechainCompressFilter(ducking)}[${duckedLabel}]`);
      if (trackMixFilters.length) {
        const mixedLabel = `audmix${audioIndex}`;
        parts.push(`[${duckedLabel}]${trackMixFilters.join(",")}[${mixedLabel}]`);
        pushAudioMixLabel(`[${mixedLabel}]`, trackBus);
      } else {
        pushAudioMixLabel(`[${duckedLabel}]`, trackBus);
      }
    } else {
      pushAudioMixLabel(`[${label}]`, trackBus);
    }
  });
  // ACT: 每条 bus 首次出现的位置生成汇总链，保证输出顺序只由音频输入顺序决定，重复导出结果稳定。
  const audioLabels: string[] = [];
  const busLabelByBusId = new Map<string, string>();
  audioMixLabels.forEach((label, index) => {
    const busId = audioMixLabelBusIds[index];
    if (busId === undefined) {
      audioLabels.push(label);
      return;
    }
    if (busLabelByBusId.has(busId)) return;
    const bus = (input.timeline.audioBuses ?? []).find(entry => entry.id === busId);
    // 校验通过的时间轴不会走到这里；真出现悬空引用时按直接混音处理，不能让整条导出失败。
    if (!bus) {
      audioLabels.push(label);
      return;
    }
    const labels = busMixLabels.get(busId)!;
    const busLabel = `audbus${busLabelByBusId.size}`;
    const amix = `${labels.join("")}amix=inputs=${labels.length}:duration=longest:dropout_transition=0:normalize=0`;
    const busFilters = [
      ...(Math.abs(audioBusGain(bus) - 1) > 1e-9 ? [`volume=${expressionNumber(audioBusGain(bus))}`] : []),
      ...(bus.limiter !== undefined ? [audioLimiterFilter(resolveAudioLimiter(bus.limiter))] : []),
    ];
    if (busFilters.length) {
      parts.push(`${amix}[${busLabel}mix]`);
      parts.push(`[${busLabel}mix]${busFilters.join(",")}[${busLabel}]`);
    } else {
      parts.push(`${amix}[${busLabel}]`);
    }
    busLabelByBusId.set(busId, busLabel);
    audioLabels.push(`[${busLabel}]`);
  });
  if (duckingByTrackId.size) {
    warnings.push({
      code: "ducking-approximate",
      message: t`自动闪避在预览中是近似包络，导出使用 sidechain 压缩，两者听感会略有差异`,
    });
  }

  // ACT: 主效果总线接在所有画面/文字/黑场转场之后、输出格式之前，顺序与 masterEffectOrder 一致。
  const masterFilters = masterEffectVideoFilters(input.timeline, warnings, timelineEffectFilterOptions(input));
  if (masterFilters.length) {
    parts.push(`[${videoLabel}]${masterFilters.join(",")}[masterfx]`);
    videoLabel = "masterfx";
  }

  parts.push(`[${videoLabel}]format=yuv420p,setsar=1[v]`);
  if (audioLabels.length) {
    parts.push(`${audioLabels.join("")}amix=inputs=${audioLabels.length}:duration=longest:dropout_transition=0:normalize=0[a-mix]`);
    // ACT: 主音量按 dB→线性增益作用在混音之后；主限幅用 alimiter 限峰值，响度目标用单遍 loudnorm 近似。
    const masterAudio = input.timeline.masterAudio;
    const masterGain = masterAudioGain(input.timeline);
    const masterLimiter = masterAudio?.limiter ? resolveAudioLimiter(masterAudio.limiter) : undefined;
    const loudnormSupported = input.capabilities?.loudnorm !== false;
    const loudnessTarget = masterAudio?.loudnessTargetLufs;
    const masterAudioFilters = [
      ...(Math.abs(masterGain - 1) > 1e-9 ? [`volume=${expressionNumber(masterGain)}`] : []),
      ...(masterLimiter ? [audioLimiterFilter(masterLimiter)] : []),
      ...(loudnessTarget !== undefined && loudnormSupported ? [`loudnorm=I=${expressionNumber(loudnessTarget)}:TP=-1.5:LRA=11`] : []),
    ];
    if (loudnessTarget !== undefined) {
      // ACT: 缺 loudnorm 时不能假装已按目标归一化；跳过滤镜并明确告警，由用户决定换 FFmpeg 还是移除目标。
      if (!loudnormSupported) {
        warnings.push({
          code: "loudness-unsupported",
          message: t`当前 FFmpeg 缺少响度归一化滤镜，响度目标 ${loudnessTarget} LUFS 没有应用；请安装完整版 FFmpeg 后重新导出，或移除响度目标。`,
        });
      } else {
        warnings.push({
          code: "loudness-single-pass",
          message: t`响度目标 ${loudnessTarget} LUFS 按单遍 loudnorm 近似，导出端无法先测量再校正；成片响度可能有偏差`,
        });
      }
    }
    parts.push(`[a-mix]apad,atrim=0:${durationSeconds.toFixed(3)},asetpts=PTS-STARTPTS${masterAudioFilters.map(filter => `,${filter}`).join("")},alimiter=limit=1[a]`);
  }

  const hasAudio = audioLabels.length > 0;
  if (!silent && !hasAudio && input.timeline.tracks.some(track => track.kind === "audio" && !track.hidden && !track.muted)) {
    warnings.push({ code: "audio-silent", message: t`音频轨没有可混音的片段，成片为静音` });
  }

  calls.push({ method: "complexFilter", args: [parts.join(";")] });
  const outputOptions = [
    "-map", "[v]",
    ...(hasAudio ? ["-map", "[a]"] : []),
    ...(silent ? ["-an"] : []),
    "-t", durationSeconds.toFixed(3),
    "-c:v", "libx264",
    "-preset", "medium",
    "-crf", "20",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "192k"] : []),
  ];
  calls.push({ method: "outputOptions", args: [outputOptions] });
  calls.push({ method: "output", args: [input.outputAbsolutePath] });

  const operation = { method: "run", args: [] };
  const commandLength = estimateCommandLength(calls, operation);
  if (commandLength > MAX_COMMAND_LENGTH) {
    // ACT: 文字逐条 drawtext 是命令超长最常见的原因；报错要直接给出可替换路径，而不只是字符数。
    const textHint = textMode === "drawtext" && renderedTextInputs.length
      ? t`；其中 ${renderedTextInputs.length} 段文字按逐条 drawtext 烧录，是命令过长的主要来源：请改用支持 libass 的 FFmpeg（subtitles 滤镜）整体烧录字幕，或减少文字条数后分批导出`
      : "";
    throw new TimelineExportLimitError(
      "TIMELINE_EXPORT_TOO_COMPLEX", MAX_COMMAND_LENGTH, commandLength, "commandLength",
      t`时间轴导出命令过于复杂（估算 ${commandLength} 字符，限制 ${MAX_COMMAND_LENGTH}）${textHint}`,
    );
  }

  const visualClipIds = new Set(visualInputs.map(item => item.clip.id));
  // ACT: 以实际渲染计划为准；visualInputs 的顺序是叠加顺序，这里按时间轴轨道/片段顺序重建来源序列，
  // 同一节点被多个片段复用时逐片保留，不能按 nodeId 折叠。缺少 nodeId 的片段只保留路径供审计。
  const visualSources = input.timeline.tracks
    .flatMap(track => track.clips)
    .filter(clip => visualClipIds.has(clip.id))
    .map(clip => ({
      clipId: clip.id,
      ...(clip.assetRef.nodeId ? { nodeId: clip.assetRef.nodeId } : {}),
      ...(clip.assetRef.canvasPath ? { canvasPath: clip.assetRef.canvasPath } : {}),
      ...(clip.assetRef.path ? { path: clip.assetRef.path } : {}),
    }));

  // ACT: 逐条真实视觉输入判断是否补边；任一源画幅未知且未发现不匹配时保持 undefined，不能宣称“未补边”。
  const sourceAspects = visualInputs.map(item => item.asset.displayAspectRatioValue
    ?? (item.asset.width && item.asset.height ? item.asset.width / item.asset.height : undefined));
  const aspectAdapted = targetAspect
    ? sourceAspects.some(value => value !== undefined && Math.abs(value - targetAspect) / targetAspect > 0.005)
      ? true
      : sourceAspects.some(value => value === undefined) ? undefined : false
    : undefined;

  return {
    calls,
    operation,
    outputPath: input.outputRelativePath,
    durationSeconds,
    width,
    height,
    fps,
    fpsNumber,
    warnings,
    missingClipIds,
    skippedClipIds,
    // ACT: 速度曲线拆段/多机位裁窗会让同一片段产生多个输入；镜头血缘与音频清单按片段去重，不重复计镜头。
    visualClipCount: new Set(visualInputs.map(item => item.clip.id)).size,
    textClipCount: textInputs.length,
    audioClipCount: new Set(audioInputs.map(item => item.clip.id)).size,
    hasAudio,
    ...(targetRatio ? { targetRatio, ...(aspectAdapted !== undefined ? { aspectAdapted } : {}) } : {}),
    ...(soundMode ? { soundMode } : {}),
    silent,
    visualShots: uniqueByClipId(visualInputs, item => item.clip.id).map(item => ({
      clipId: item.clip.id,
      ...(item.clip.assetRef.shotId ? { shotId: item.clip.assetRef.shotId } : {}),
    })),
    visualSources,
    audioPaths: uniqueByClipId(audioInputs, item => item.clip.id).map(item => ({ clipId: item.clip.id, path: item.asset.path ?? "", volume: item.maxVolume, source: item.source })),
    renderedTexts: renderedTextInputs.map(item => ({
      clipId: item.clip.id,
      ...(item.clip.name ? { name: item.clip.name } : {}),
      text: resolveRenderedText(item.text, resolveClipSubtitleStyle(input.timeline.subtitleStyle, item.clip.textStyle).secondaryLine),
    })),
    allowTextUnavailable: input.allowTextUnavailable === true,
    ...(subtitleFile ? { subtitleFile } : {}),
    ...(textFiles ? { textFiles } : {}),
  };
}

/**
 * ACT: 把导出计划里 ffmpeg 的 input 参数从原始源文件路径重写为本次导出的冻结副本路径，
 * 使导出读取的字节固定（源文件在导出期间被替换/改写不影响本次导出）。
 * 只改 `method === "input"` 的 args[0]；output / complexFilter / 字幕与文字临时文件路径不受影响，
 * 未登记的路径保持原样（非源输入或冻结失败的输入由调用方按 gap 处理）。
 */
export function rewriteTimelineExportPlanInputPaths(plan: TimelineExportPlan, replacements: ReadonlyMap<string, string>): number {
  if (!replacements.size) return 0;
  let rewritten = 0;
  for (const call of plan.calls) {
    if (call.method !== "input") continue;
    const path = call.args[0];
    if (typeof path !== "string") continue;
    const frozenPath = replacements.get(path);
    if (!frozenPath) continue;
    call.args[0] = frozenPath;
    rewritten += 1;
  }
  return rewritten;
}
