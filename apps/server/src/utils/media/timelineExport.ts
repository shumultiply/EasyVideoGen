// ACT: 时间轴→成片导出适配层。
// 本文件只把已经通过 validateTimeline 的 Timeline 映射为 fluent-ffmpeg 调用计划，
// 不启动进程、不读写工作区文件，也不依赖 data/tools 下的 videoComposer 插件。
import { existsSync } from "@easyvideogen/file";
import {
  createMediaTime,
  frameRateToNumber,
  mediaTimeToSeconds,
  evaluateAnimationCurve,
  resolveSubtitleStyle,
  type MediaTime,
  type Timeline,
  type TimelineAssetKind,
  type TimelineClip,
  type TimelineTrack,
  type TimelineTransform,
} from "@easyvideogen/node-shared/timeline";
import { t } from "@/lib/i18n";
import { deliveryContractSchema, type DeliveryContract } from "./deliveryCheck";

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
  /** 面板 T4 生命周期检查已判定缺失的 clip id；服务端仍会独立做文件存在性检查。 */
  missingClipIds?: readonly string[];
  allowMissing: boolean;
  outputAbsolutePath: string;
  outputRelativePath: string;
  width?: number;
  height?: number;
  /** 文字烧录能力：drawtext 优先，缺失时回退 libass subtitles；undefined 表示查询失败按 drawtext 处理。 */
  capabilities?: { drawtext: boolean; subtitles: boolean };
  /** 回退 libass 时写入 ASS 字幕的工作区绝对路径。 */
  subtitleAbsolutePath?: string;
  /** drawtext 分支：每段文字写入独立文件时的路径前缀，实际文件名为 `<前缀>-<序号>.txt`。 */
  textFileBaseAbsolute?: string;
  /** 用户已明确同意“移除无法渲染的文字后导出”；false/省略时文字不可用直接失败。 */
  allowTextUnavailable?: boolean;
  /** 导出前已按画布归属排除的片段，只用于回传跳过清单。 */
  preSkippedClipIds?: readonly string[];
  /** 目标画幅（如 9:16）；有值时按 contain 适配源媒体，不拉伸。 */
  targetRatio?: string;
  /** 交付合同声音模式；none 跳过全部音频输入并在输出显式 -an。 */
  soundMode?: "native" | "post" | "none";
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
  /** 实际渲染到成片的文字输入；被 allowTextUnavailable 等规则跳过的不在这里。 */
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

function formatAspectRatio(value: number, raw?: string) {
  if (raw && raw !== "N/A") return raw;
  return value.toFixed(3);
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

function applyScalarAnimation(
  clip: TimelineClip,
  property: "position.x" | "position.y" | "scale.x" | "scale.y" | "rotation" | "opacity",
  fallback: number,
): number {
  const curve = clip.animations?.find(item => item.property === property);
  if (!curve) return fallback;
  // ACT: 降保真：动画曲线取与播放头无关的静态首帧值。
  return evaluateAnimationCurve(curve, createMediaTime(0, clip.start.timebase));
}

function resolveTransform(clip: TimelineClip, warnings: TimelineExportWarning[]): Required<Pick<TimelineTransform, "position" | "scale">> & {
  rotation: number;
  opacity: number;
} {
  const transform = clip.transform ?? {};
  const position = {
    x: applyScalarAnimation(clip, "position.x", transform.position?.x ?? 0.5),
    y: applyScalarAnimation(clip, "position.y", transform.position?.y ?? 0.5),
  };
  const scale = {
    x: applyScalarAnimation(clip, "scale.x", transform.scale?.x ?? 1),
    y: applyScalarAnimation(clip, "scale.y", transform.scale?.y ?? 1),
  };
  const rotation = applyScalarAnimation(clip, "rotation", transform.rotation ?? 0);
  const opacity = applyScalarAnimation(clip, "opacity", transform.opacity ?? 1);
  if (clip.animations?.length) {
    warnings.push({
      code: "animation-static-frame",
      message: t`关键帧动画属性按首帧合成，成片不包含动画过程`,
      clipId: clip.id,
    });
  }
  if (transform.anchor && (Math.abs(transform.anchor.x - 0.5) > 1e-6 || Math.abs(transform.anchor.y - 0.5) > 1e-6)) {
    warnings.push({
      code: "anchor-unsupported",
      message: t`变换锚点暂不支持，已按画面中心锚点合成`,
      clipId: clip.id,
    });
  }
  return { position, scale, rotation, opacity: Math.min(1, Math.max(0, opacity)) };
}

function resolveClipVolume(clip: TimelineClip, trackVolume: number, warnings: TimelineExportWarning[]): number {
  let volume = Math.max(0, clip.volume ?? 1) * Math.max(0, trackVolume);
  const curve = clip.animations?.find(item => item.property === "volume");
  if (curve) {
    // 与预览一致：音量曲线覆盖片段基础音量，只再乘轨道音量。
    volume = Math.max(0, evaluateAnimationCurve(curve, createMediaTime(0, clip.start.timebase))) * Math.max(0, trackVolume);
    warnings.push({
      code: "volume-static-frame",
      message: t`音量关键帧属性按首帧合成`,
      clipId: clip.id,
    });
  }
  return volume;
}

function fadeDurationSeconds(clip: TimelineClip, warnings: TimelineExportWarning[]): number {
  const transition = clip.transition;
  if (!transition) return 0;
  if (transition.kind !== "fade" && transition.kind !== "dipToBlack") {
    warnings.push({
      code: "transition-unsupported",
      message: t`转场 ${transition.kind} 暂不支持，已跳过并直接切换`,
      clipId: clip.id,
    });
    return 0;
  }
  return Math.min(seconds(transition.duration), seconds(clip.duration) / 2);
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
  style: ReturnType<typeof resolveSubtitleStyle>,
  legacy: boolean,
): string {
  // ACT: 未写 subtitleStyle 的旧工程必须与改动前逐字节一致：沿用 an5+pos、44px、默认样式行（Outline 2/Shadow 1）。
  // 只有显式设置过样式才启用贴底/对齐/加粗/描边，安全区最多占画幅 30%。
  const anchored = !legacy && style.marginVPx > 0;
  const alignment = style.alignment === "left" ? 1 : style.alignment === "right" ? 3 : 2;
  const marginV = Math.round(Math.min(style.marginVPx, height * 0.3));
  const styleTags = legacy ? "" : `\\b${style.bold ? 1 : 0}\\bord${Math.round(style.outlinePx)}`;
  const events = texts.map(item => {
    const start = seconds(item.clip.start);
    const end = start + seconds(item.clip.duration);
    const x = Math.round(width * item.position.x);
    const y = Math.round(height * item.position.y);
    const fontSize = Math.max(8, Math.round((legacy ? 44 : style.fontSizePx) * Math.max(0.01, item.scale)));
    const alpha = Math.round((1 - Math.min(1, Math.max(0, item.opacity))) * 255).toString(16).padStart(2, "0").toUpperCase();
    const placement = anchored
      ? `\\an${alignment}\\marginV${marginV}\\marginL0\\marginR0`
      : `\\an5\\pos(${x},${y})`;
    // ACT: lineHeight 无 ASS 对应属性（由 libass 的行距决定），两分支只保证字号/描边/加粗/位置一致。
    // ACT: 字体族按主文案与副行合并判断，副行含 CJK 时也必须选 CJK 字体。
    const rawText = style.secondaryLine ? `${item.text}\n${style.secondaryLine}` : item.text;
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

interface VisualInput {
  clip: TimelineClip;
  track: TimelineTrack;
  asset: TimelineAssetResolution;
  transform: ReturnType<typeof resolveTransform>;
  duration: number;
  fade: number;
  dipToBlack: boolean;
  opacity: number;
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
  duration: number;
  volume: number;
  fade: number;
  source: "native" | "post";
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

/** ffprobe 回填源时长后按源窗口截断，避免 trimOut 超出实际媒体导致尾部黑场/定格。 */
function sourceLimitedDuration(clip: TimelineClip, asset: TimelineAssetResolution, warnings: TimelineExportWarning[]): number {
  const duration = seconds(clip.duration);
  // ACT: 默认按片段的自然时长导出；requestedDurationSeconds 只记录授权，不再截断完整产物。
  if (asset.sourceDurationSeconds === undefined) return duration;
  const available = Math.max(0, asset.sourceDurationSeconds - seconds(clip.trimIn));
  if (available + 1e-3 >= duration) return duration;
  if (available > 0) {
    warnings.push({
      code: "source-duration-clamped",
      message: t`片段「${clip.name || clip.assetRef.assetId}」超出源文件时长，已按源时长截断`,
      clipId: clip.id,
    });
  }
  return available;
}

/**
 * 生成 fluent-ffmpeg 链描述。
 *
 * 合成语义：
 * - 黑色画布铺满整条时间轴，视频/图片按轨道数组顺序叠加，文字轨始终在最上层；
 * - 视频轨原声与音频轨共同混音；hidden 不输出，muted 只屏蔽该轨声音；
 * - dipToBlack 在全部视觉层合成后执行，与预览的全画幅黑遮罩一致；
 * - 缺失片段在 allowMissing 时按 T4 占位规则跳过，留出黑场/静音。
 */
export function buildTimelineExportPlan(input: BuildTimelineExportPlanInput): TimelineExportPlan {
  const warnings: TimelineExportWarning[] = [];
  const skippedClipIds: string[] = [...(input.preSkippedClipIds ?? [])];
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
  const declaredMissing = new Set(input.missingClipIds ?? []);
  const firstVisual = input.timeline.tracks
    .filter(track => track.kind === "video" && !track.hidden)
    .flatMap(track => track.clips)
    .filter(clip => isRenderableClip(clip) && (clip.assetRef.kind === "video" || clip.assetRef.kind === "image"))
    .map(clip => resolveClipAsset(clip, index))
    .find(asset => asset && (asset.kind === "video" || asset.kind === "image") && asset.exists !== false && asset.absolutePath);
  const sourceAspect = firstVisual?.displayAspectRatioValue
    ?? (firstVisual?.width && firstVisual?.height ? firstVisual.width / firstVisual.height : undefined);
  // ACT: 图片按方形像素处理；视频只有 ffprobe 明确给出 SAR/DAR 才算确认。
  const sourceAspectConfirmed = firstVisual?.kind === "image"
    || (firstVisual?.displayAspectRatioSource !== undefined && firstVisual.displayAspectRatioSource !== "unknown");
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
      if (sourceAspect && Math.abs(sourceAspect - targetAspect) / targetAspect > 0.005) {
        warnings.push({
          code: "timeline-aspect-adapted",
          message: t`目标画幅 ${input.targetRatio} 与源媒体画幅 ${formatAspectRatio(sourceAspect, firstVisual?.displayAspectRatio)} 不一致，已按 contain 适配并留边；请复核成片画幅。`,
        });
      }
      if (!sourceAspectConfirmed) {
        warnings.push({
          code: "timeline-source-aspect-unknown",
          message: t`源媒体 SAR/DAR 不可读，源画幅未确认；成片按目标 ${input.targetRatio} 输出，请复核画幅与留边。`,
        });
      }
    } else {
      if (sourceAspect && firstVisual?.height && Math.abs(width / height - sourceAspect) / sourceAspect > 0.005) {
        height = evenDimension(firstVisual.height, 1080);
        width = evenDimension(Math.round(height * sourceAspect), 1920);
        warnings.push({
          code: "timeline-aspect-corrected",
          message: t`已按源媒体 DAR ${formatAspectRatio(sourceAspect, firstVisual.displayAspectRatio)} 修正时间轴输出画幅；请复核成片。`,
        });
      }
      if (firstVisual && !sourceAspectConfirmed) {
        warnings.push({
          code: "timeline-source-aspect-unknown",
          message: t`源媒体 SAR/DAR 不可读，成片按像素尺寸 ${width}×${height} 输出；画幅未确认，请复核。`,
        });
      }
    }
  }
  const subtitleStyle = resolveSubtitleStyle(input.timeline.subtitleStyle);
  const legacyTextStyle = input.timeline.subtitleStyle === undefined;
  const fps = `${input.timeline.fps.numerator}/${input.timeline.fps.denominator}`;
  const fpsNumber = frameRateToNumber(input.timeline.fps);

  const visualInputs: VisualInput[] = [];
  const textInputs: TextInput[] = [];
  const audioInputs: AudioInput[] = [];
  const seenEffectTracks = new Set<string>();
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
    if (track.kind !== "video" || track.hidden) continue;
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
      const duration = sourceLimitedDuration(clip, asset, warnings);
      if (duration <= 0) {
        warnings.push({ code: "clip-source-out-of-range", message: t`片段「${clip.name || clip.assetRef.assetId}」入点超出源文件时长，已跳过`, clipId: clip.id });
        skippedClipIds.push(clip.id);
        continue;
      }
      const transform = resolveTransform(clip, warnings);
      visualInputs.push({
        clip,
        track,
        asset,
        transform,
        duration,
        fade: fadeDurationSeconds(clip, warnings),
        dipToBlack: clip.transition?.kind === "dipToBlack",
        opacity: Math.min(1, Math.max(0, (track.opacity ?? 1) * transform.opacity)),
      });
    }
  }
  if (visualInputs.length > 200) {
    warnings.push({ code: "timeline-layers-deep", message: t`视觉层超过 200 层，导出可能较慢` });
  }

  // 文字层正文只取 clip.name；资产解析表不提供文字真源。
  for (const track of input.timeline.tracks) {
    if (track.kind !== "text" || track.hidden) continue;
    for (const clip of track.clips) {
      if (!isRenderableClip(clip)) {
        skippedClipIds.push(clip.id);
        continue;
      }
      const text = (clip.name ?? "").trim();
      if (!text) {
        warnings.push({ code: "text-empty", message: t`文字片段没有可用正文，已跳过`, clipId: clip.id });
        skippedClipIds.push(clip.id);
        continue;
      }
      const transform = resolveTransform(clip, warnings);
      if (clip.transition) {
        warnings.push({ code: "text-transition-unsupported", message: t`文字片段转场暂不支持，导出将直接出现或消失`, clipId: clip.id });
      }
      if (Math.abs(transform.rotation) > 1e-6) {
        warnings.push({ code: "text-rotation-unsupported", message: t`文字片段暂不支持旋转，已忽略旋转角度`, clipId: clip.id });
      }
      textInputs.push({
        clip,
        track,
        text,
        position: transform.position,
        scale: transform.scale.x,
        opacity: Math.min(1, Math.max(0, (track.opacity ?? 1) * transform.opacity)),
        rotation: transform.rotation,
      });
    }
  }

  // 音频层：可见且未静音的视频轨原声与独立音频轨共同混音。
  // ACT: 交付合同 sound.mode=none 时根本不构建音频输入，并在输出加 -an；不能只靠前端静音状态。
  if (!silent) {
    for (const item of visualInputs) {
      if (item.asset.kind !== "video" || item.track.muted) continue;
      if (item.asset.hasAudio === false) {
        warnings.push({ code: "audio-stream-missing", message: t`视频片段「${item.clip.name || item.clip.assetRef.assetId}」没有音频流，仅导出画面`, clipId: item.clip.id });
        continue;
      }
      audioInputs.push({
        clip: item.clip,
        track: item.track,
        asset: item.asset,
        duration: item.duration,
        volume: resolveClipVolume(item.clip, item.track.volume ?? 1, warnings),
        fade: item.fade,
        source: "native",
      });
    }
  }

  if (!silent) {
    for (const track of input.timeline.tracks) {
      if (track.kind !== "audio" || track.hidden || track.muted) continue;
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
      const duration = sourceLimitedDuration(clip, asset, warnings);
      if (duration <= 0) {
        warnings.push({ code: "clip-source-out-of-range", message: t`片段「${clip.name || clip.assetRef.assetId}」入点超出源文件时长，已跳过`, clipId: clip.id });
        skippedClipIds.push(clip.id);
        continue;
      }
        audioInputs.push({
          clip,
          track,
          asset,
          duration,
          volume: resolveClipVolume(clip, track.volume ?? 1, warnings),
          fade: fadeDurationSeconds(clip, warnings),
          source: "post",
        });
      }
    }
  }

  // ACT: 输出总时长按实际采用片段重新计算：源时长截短后不能留下黑场/静音尾；
  // 缺失占位仍按原片段结束时间计入，保证“界面说占位、导出也占位”。
  const occupiedEnd = Math.max(
    0,
    ...visualInputs.map(item => seconds(item.clip.start) + item.duration),
    ...textInputs.map(item => seconds(item.clip.start) + seconds(item.clip.duration)),
    ...audioInputs.map(item => seconds(item.clip.start) + item.duration),
    ...placeholderEnds,
  );
  const durationSeconds = Math.max(0.1, Math.min(declaredDurationSeconds, occupiedEnd > 0 ? occupiedEnd : declaredDurationSeconds));

  const allClips = input.timeline.tracks.flatMap(track => track.clips);
  if (!allClips.length) throw Object.assign(new Error(t`时间轴没有片段，无法导出成片`), { status: 400, code: "TIMELINE_EXPORT_EMPTY" });
  // ACT: 空轴守卫必须按“真的会被渲染的片段”判断；隐藏轨/禁用片段会计入上面的总数，导致后续构建拿到零输入。
  // 用户已批准缺失占位时，全部片段缺失仍要导出一段黑场/静音，而不是报“没有可渲染片段”。
  if (!visualInputs.length && !textInputs.length && !audioInputs.length && !placeholderEnds.length) {
    throw Object.assign(new Error(t`时间轴没有可渲染的片段（可见轨道为空或被全部隐藏），无法导出成片`), { status: 400, code: "TIMELINE_EXPORT_EMPTY" });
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

  parts.push(`color=c=black:s=${width}x${height}:r=${fps}:d=${durationSeconds.toFixed(3)}[canvas0]`);
  let videoLabel = "canvas0";
  let layerIndex = 0;

  for (const item of visualInputs) {
    const sourceIndex = addInput(item.asset.absolutePath!, item.asset.kind === "image"
      ? ["-loop", "1", "-t", item.duration.toFixed(3)]
      : [
        ...(seconds(item.clip.trimIn) > 0 ? ["-ss", seconds(item.clip.trimIn).toFixed(3)] : []),
        "-t", item.duration.toFixed(3),
      ]);
    const clipDuration = item.duration;
    const start = seconds(item.clip.start);
    const targetWidth = Math.max(2, Math.round(width * Math.max(0.01, item.transform.scale.x)));
    const targetHeight = Math.max(2, Math.round(height * Math.max(0.01, item.transform.scale.y)));
    // ACT: 先把非方形像素归一化为方形像素，再按“片段布框”等比缩放并 pad；
    // 否则 scale 按存储像素计算、末尾 setsar=1 会把 anamorphic 源改成错误 DAR。
    const sourceSample = parseAspectRatio(item.asset.sampleAspectRatio);
    const sourceDisplay = parseAspectRatio(item.asset.displayAspectRatio) ?? item.asset.displayAspectRatioValue;
    const filters: string[] = [];
    if (sourceSample && Math.abs(sourceSample - 1) > 0.001) {
      filters.push(`scale=trunc(iw*${sourceSample.toFixed(9)}/2)*2:ih`, "setsar=1");
    } else if (!sourceSample && sourceDisplay && item.asset.width && item.asset.height
      && Math.abs(sourceDisplay - item.asset.width / item.asset.height) / sourceDisplay > 0.005) {
      filters.push(`scale=trunc(ih*${sourceDisplay.toFixed(9)}/2)*2:ih`, "setsar=1");
    }
    filters.push(
      `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease`,
      `pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
      `fps=${fps}`,
      "format=rgba",
    );
    if (item.fade > 0 && !item.dipToBlack) {
      filters.push(`fade=t=in:st=0:d=${item.fade.toFixed(3)}:alpha=1`);
      filters.push(`fade=t=out:st=${Math.max(0, clipDuration - item.fade).toFixed(3)}:d=${item.fade.toFixed(3)}:alpha=1`);
    }
    if (item.opacity < 0.999) filters.push(`colorchannelmixer=aa=${item.opacity.toFixed(3)}`);
    if (Math.abs(item.transform.rotation) > 1e-6) {
      filters.push(`rotate=${(item.transform.rotation * Math.PI / 180).toFixed(6)}:ow=rotw(iw):oh=roth(ih):c=none`);
    }
    filters.push(`setpts=PTS-STARTPTS+${start.toFixed(3)}/TB`);
    const layerLabel = `layer${layerIndex}`;
    const inputLabel = `vl${layerIndex}`;
    parts.push(`[${sourceIndex}:v:0]${filters.join(",")}[${inputLabel}]`);
    parts.push(`[${videoLabel}][${inputLabel}]overlay=x='W*${item.transform.position.x.toFixed(6)}-w/2':y='H*${item.transform.position.y.toFixed(6)}-h/2':enable='${enableBetween(start, start + clipDuration)}':shortest=0:format=auto[${layerLabel}]`);
    videoLabel = layerLabel;
    layerIndex += 1;
  }

  const capabilities = input.capabilities;
  const textMode = capabilities ? (capabilities.drawtext ? "drawtext" : capabilities.subtitles ? "subtitles" : "none") : "drawtext";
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
      subtitleFile = { path: input.subtitleAbsolutePath, content: buildAssSubtitles(textInputs, width, height, subtitleStyle, input.timeline.subtitleStyle === undefined) };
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
      const start = seconds(item.clip.start);
      const end = start + seconds(item.clip.duration);
      // ACT: 字体文件按主文案与副行合并判断，副行含 CJK 时不能落到 Arial。
      const textValue = subtitleStyle.secondaryLine ? `${item.text}\n${subtitleStyle.secondaryLine}` : item.text;
      const fontFile = systemFontFile(textValue, subtitleStyle.bold);
      const fontSize = Math.max(8, Math.round(subtitleStyle.fontSizePx * Math.max(0.01, item.scale)));
      const nextLabel = `txt${textIndex}`;
      // ACT: 文本走临时文件；命令行内联只保留滤镜参数，避免引号/反斜杠/百分号触发解析歧义。
      const textFile = input.textFileBaseAbsolute ? `${input.textFileBaseAbsolute}-${textIndex}.txt` : undefined;
      if (textFile) written.push({ path: textFile, content: textValue });
      // ACT: 与 ASS 分支同源：marginVPx > 0 才贴底，按 alignment 取横向位置；否则保持旧的 transform.position 定位。
      const anchored = subtitleStyle.marginVPx > 0;
      const marginV = Math.round(Math.min(subtitleStyle.marginVPx, height * 0.3));
      const x = anchored
        ? subtitleStyle.alignment === "left" ? "0" : subtitleStyle.alignment === "right" ? "(w-text_w)" : "(w-text_w)/2"
        : `(w-text_w)*${item.position.x.toFixed(6)}`;
      const y = anchored ? `h-text_h-${marginV}` : `(h-text_h)*${item.position.y.toFixed(6)}`;
      const lineSpacing = legacyTextStyle ? undefined : Math.max(0, Math.round((subtitleStyle.lineHeight - 1) * fontSize));
      const filter = [
        textFile ? `drawtext=textfile='${escapeFontPath(textFile)}'` : `drawtext=text='${escapeFilterText(textValue)}'`,
        `expansion=none`,
        `x='${x}'`,
        `y='${y}'`,
        `fontsize=${fontSize}`,
        `fontcolor=white`,
        `alpha=${item.opacity.toFixed(3)}`,
        ...(lineSpacing !== undefined ? [`line_spacing=${lineSpacing}`] : []),
        ...(subtitleStyle.outlinePx > 0 ? [`borderw=${Math.round(subtitleStyle.outlinePx)}`, `bordercolor=black`] : []),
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
  const dipFilters = visualInputs.flatMap(item => {
    if (!item.dipToBlack || item.fade <= 0) return [];
    const start = seconds(item.clip.start);
    const end = start + item.duration;
    const exitStart = Math.max(start, end - item.fade);
    return [
      `fade=t=in:st=${start.toFixed(3)}:d=${item.fade.toFixed(3)}:enable='${enableBetween(start, start + item.fade)}'`,
      `fade=t=out:st=${exitStart.toFixed(3)}:d=${item.fade.toFixed(3)}:enable='${enableBetween(exitStart, end)}'`,
    ];
  });
  if (dipFilters.length) {
    parts.push(`[${videoLabel}]${dipFilters.join(",")}[dip]`);
    videoLabel = "dip";
  }

  const audioLabels: string[] = [];
  audioInputs.forEach((item, audioIndex) => {
    const clipDuration = item.duration;
    const trimIn = seconds(item.clip.trimIn);
    const delayMs = Math.max(0, Math.round(seconds(item.clip.start) * 1000));
    const filters = [
      `atrim=start=0:end=${clipDuration.toFixed(3)}`,
      "asetpts=PTS-STARTPTS",
      "aformat=sample_rates=48000:channel_layouts=stereo",
      `volume=${item.volume.toFixed(3)}`,
    ];
    if (delayMs > 0) filters.push(`adelay=${delayMs}:all=1`);
    if (item.fade > 0) {
      filters.push(`afade=t=in:st=0:d=${item.fade.toFixed(3)}`);
      filters.push(`afade=t=out:st=${Math.max(0, clipDuration - item.fade).toFixed(3)}:d=${item.fade.toFixed(3)}`);
    }
    const sourceIndex = addInput(item.asset.absolutePath!, [
      ...(trimIn > 0 ? ["-ss", trimIn.toFixed(3)] : []),
      "-t", clipDuration.toFixed(3),
    ]);
    const label = `aud${audioIndex}`;
    parts.push(`[${sourceIndex}:a:0]${filters.join(",")}[${label}]`);
    audioLabels.push(`[${label}]`);
  });

  parts.push(`[${videoLabel}]format=yuv420p,setsar=1[v]`);
  if (audioLabels.length) {
    parts.push(`${audioLabels.join("")}amix=inputs=${audioLabels.length}:duration=longest:dropout_transition=0:normalize=0[a-mix]`);
    parts.push(`[a-mix]apad,atrim=0:${durationSeconds.toFixed(3)},asetpts=PTS-STARTPTS,alimiter=limit=1[a]`);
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
  if (commandLength > 30720) {
    throw new TimelineExportLimitError(
      "TIMELINE_EXPORT_TOO_COMPLEX", 30720, commandLength, "commandLength",
      t`时间轴导出命令过于复杂（估算 ${commandLength} 字符，限制 30720）`,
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
    visualClipCount: visualInputs.length,
    textClipCount: textInputs.length,
    audioClipCount: audioInputs.length,
    hasAudio,
    ...(targetRatio ? { targetRatio, ...(aspectAdapted !== undefined ? { aspectAdapted } : {}) } : {}),
    ...(soundMode ? { soundMode } : {}),
    silent,
    visualShots: visualInputs.map(item => ({
      clipId: item.clip.id,
      ...(item.clip.assetRef.shotId ? { shotId: item.clip.assetRef.shotId } : {}),
    })),
    visualSources,
    audioPaths: audioInputs.map(item => ({ clipId: item.clip.id, path: item.asset.path ?? "", volume: item.volume, source: item.source })),
    renderedTexts: renderedTextInputs.map(item => ({
      clipId: item.clip.id,
      ...(item.clip.name ? { name: item.clip.name } : {}),
      text: item.text,
    })),
    allowTextUnavailable: input.allowTextUnavailable === true,
    ...(subtitleFile ? { subtitleFile } : {}),
    ...(textFiles ? { textFiles } : {}),
  };
}
