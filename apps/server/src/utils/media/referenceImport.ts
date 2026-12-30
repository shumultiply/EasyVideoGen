// ACT: 参考片/参考工程只读导入适配层。
// 本文件只读取显式给出的工作区相对文件，解析成镜头结构并生成候选时间轴；
// 不写盘、不创建素材、不依赖 Agent 工具或前端。
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "@easyvideogen/file";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  DEFAULT_TIMELINE_TIMEBASE,
  FRAME_RATE_30,
  TIMELINE_SCHEMA_VERSION,
  createMediaTime,
  isMediaTime,
  rescaleMediaTime,
  secondsToMediaTime,
  subtractMediaTime,
  validateTimeline,
  type FrameRate,
  type MediaTime,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAssetRef,
  type TimelineClip,
  type TimelineTrack,
  type TimelineTrackKind,
} from "@easyvideogen/node-shared/timeline";

/** 通用镜头清单的 schema 版本；版本变化时新增字段而不是静默改语义。 */
export const REFERENCE_SHOT_LIST_VERSION = 1;

/** 一次导入允许的最大文件数；防止误传整个目录造成长时间 IO。 */
const maxReferenceFiles = 64;
/** 单个参考工程文件大小上限。 */
const maxReferenceFileBytes = 8 * 1024 * 1024;
/** 一次导入允许的最大镜头数。 */
const maxReferenceShots = 1000;
const maxAdapterIdLength = 64;
const maxShotIdLength = 128;
const maxDescriptionLength = 2000;
const maxPromptLength = 8000;
const maxAssetPathLength = 1024;
const maxTagCount = 20;
const maxTagLength = 64;
const maxTimelineNameLength = 200;

const timelineTrackKinds: readonly TimelineTrackKind[] = ["video", "audio", "text", "effect"];

/**
 * NTSC 小数帧率吸附表：29.97 → 30000/1001 等。
 * 通用 JSON 里允许写数值帧率，但时间轴统一存有理数，避免累计误差。
 */
const ntscFrameRates: readonly FrameRate[] = [
  { numerator: 24_000, denominator: 1_001 },
  { numerator: 30_000, denominator: 1_001 },
  { numerator: 48_000, denominator: 1_001 },
  { numerator: 60_000, denominator: 1_001 },
  { numerator: 120_000, denominator: 1_001 },
];
/** 半百分之一帧/秒，足以吸收 23.976/29.97 等小数写法，又不会碰到相邻整数帧率。 */
const frameRateSnapTolerance = 0.01;

export const referenceImportErrorCodes = {
  invalid: "REFERENCE_IMPORT_INVALID",
  unsupported: "REFERENCE_IMPORT_UNSUPPORTED",
} as const;

export type ReferenceImportErrorCode = (typeof referenceImportErrorCodes)[keyof typeof referenceImportErrorCodes];

/** 参考工程导入的可读错误；`code` 供路由/Agent 映射到稳定契约。 */
export class ReferenceImportError extends Error {
  readonly status = 400;
  readonly code: ReferenceImportErrorCode;

  constructor(code: ReferenceImportErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReferenceImportError";
    this.code = code;
  }
}

function invalid(message: string, cause?: unknown): ReferenceImportError {
  return new ReferenceImportError(referenceImportErrorCodes.invalid, message, cause === undefined ? undefined : { cause });
}

function unsupported(message: string): ReferenceImportError {
  return new ReferenceImportError(referenceImportErrorCodes.unsupported, message);
}

/** 导入输入：`cwd` 是已授权的工作区根目录，`files` 是相对它的文件路径；整份导入只读。 */
export interface ReferenceImportInput {
  cwd: string;
  files: string[];
}

export interface ReferenceImportOptions {
  /** 目标时间基；默认 90000。 */
  timebase?: number;
  /** 目标帧率；缺省用工程里的 fps，再缺省 30fps。支持有理数与 29.97 等 NTSC 小数。 */
  fps?: FrameRate | number;
  /** 占位片段所在轨道类型；默认 video。 */
  trackKind?: TimelineTrackKind;
  /** 候选时间轴显示名；缺省用工程名。 */
  name?: string;
}

/** 归一化后的镜头：时间一律使用候选时间轴的 timebase。 */
export interface ReferenceShot {
  /** 镜头标识；输入没有 id 时按排序位置补 `shot-N`。 */
  id: string;
  /** 排序后序号，从 1 开始。 */
  index: number;
  start: MediaTime;
  end: MediaTime;
  duration: MediaTime;
  description?: string;
  prompt?: string;
  assetPath?: string;
  tags: string[];
  /** 输入使用的时间单位；审计与调试用，导入后统一为 tick。 */
  sourceUnit: "seconds" | "milliseconds";
}

/**
 * 单个镜头在候选时间轴上的落位建议；不含可执行编辑命令，也尚未落盘。
 * `clipId`/`trackId` 是用同一组镜头调用 `buildReferenceTimeline` 时的候选 id，
 * 导入返回的空时间轴里还没有这些片段。
 */
export interface ReferenceTimelineSuggestion {
  shotId: string;
  clipId: string;
  trackId: string;
  start: MediaTime;
  duration: MediaTime;
  label: string;
  /** true 表示只是结构占位，必须换成真实资产后才有画面。 */
  placeholder: boolean;
  assetPath?: string;
}

export interface BuildReferenceTimelineOptions {
  /** 目标时间基；默认 90000。镜头时间会按需换算。 */
  timebase?: number;
  /** 时间轴帧率；默认 30fps。 */
  fps?: FrameRate | number;
  /** 占位片段所在轨道类型；默认 video。 */
  trackKind?: TimelineTrackKind;
  /** 时间轴显示名。 */
  name?: string;
}

export interface ReferenceTimelineBuildResult {
  /** 通过 validateTimeline 校验的候选时间轴；只有占位片段，没有真实媒体。 */
  timeline: Timeline;
  /** 每个镜头对应的占位片段落位；调用方据此换入真实资产或交给 Agent。 */
  timelineSuggestions: ReferenceTimelineSuggestion[];
  warnings: string[];
}

export interface ReferenceImportResult {
  /** 实际命中的适配器 id。 */
  adapterId: string;
  name?: string;
  fps: FrameRate;
  timebase: number;
  shots: ReferenceShot[];
  /** 已换算到 timebase/fps 的空时间轴；导入不替用户伪造片段。 */
  timeline: Timeline;
  /** 每个镜头的占位落位建议；需要真实片段时再调用 buildReferenceTimeline。 */
  timelineSuggestions: ReferenceTimelineSuggestion[];
  warnings: string[];
}

/**
 * 参考工程适配器扩展点。
 *
 * 内置 `genericShotListAdapter` 兜底所有 .json。真实 rea-video `breakdown.json` 与
 * vdeconstruct `result.json` 的格式样本到位后，新增一个实现 `detect/import` 的适配器并调用
 * `registerReferenceAdapter` 即可，调用方 `importReferenceProject` 不用改：
 *
 * ```ts
 * registerReferenceAdapter({
 *   id: "reaVideo",
 *   label: "rea-video 拆解工程",
 *   detect: ({ files }) => files.some(file => file.endsWith(".rea.json")),
 *   import: async (input, options) => ({ adapterId: "reaVideo", ... }),
 * });
 * ```
 *
 * 自定义适配器先于内置适配器检测；命中后由它负责解析。`import` 只读 `input.files`，不许写盘。
 */
export interface ReferenceProjectAdapter {
  /** 稳定标识，小驼峰；同一进程内唯一。 */
  id: string;
  /** 展示名，中文可读。 */
  label: string;
  detect(input: ReferenceImportInput): boolean | Promise<boolean>;
  import(input: ReferenceImportInput, options: ReferenceImportOptions): Promise<ReferenceImportResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonFile(file: string): boolean {
  return /\.json$/i.test(file);
}

function isPathInside(root: string, target: string): boolean {
  const offset = relative(root, target);
  return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

/** 校验导入输入本身；路径只接受工作区内的相对路径，越界和重复都直接拒绝。 */
function assertImportInput(input: ReferenceImportInput): void {
  if (!isRecord(input)) throw invalid("参考工程导入参数无效");
  if (typeof input.cwd !== "string" || !input.cwd.trim()) throw invalid("参考工程目录不能为空");
  if (!Array.isArray(input.files) || input.files.length === 0) throw invalid("请至少选择一个参考工程文件");
  if (input.files.length > maxReferenceFiles) throw invalid(`一次最多导入 ${maxReferenceFiles} 个参考工程文件`);
  const seen = new Set<string>();
  for (const file of input.files) {
    if (typeof file !== "string" || !file.trim()) throw invalid("参考工程文件路径不能为空");
    if (isAbsolute(file) || /^[a-zA-Z]:[\\/]/.test(file) || file.split(/[\\/]/).some(part => part === ".." || /[\x00-\x1f]/.test(part))) {
      throw invalid(`参考工程文件路径必须是工作区内的相对路径：「${file}」`);
    }
    const normalized = file.replaceAll("\\", "/");
    if (seen.has(normalized)) throw invalid(`参考工程文件重复：${file}`);
    seen.add(normalized);
  }
}

/** 解析并确认 cwd 是存在的目录；后续所有读取都限制在它的真实路径内。 */
async function resolveReferenceRoot(cwd: string): Promise<string> {
  let root: string;
  try {
    root = await realpath(resolve(cwd));
  } catch (error) {
    throw invalid("参考工程目录不存在或无法访问，请重新选择", error);
  }
  const info = await stat(root).catch(error => {
    throw invalid("参考工程目录无法访问，请检查权限", error);
  });
  if (!info.isDirectory()) throw invalid("参考工程目录不是文件夹，请重新选择");
  return root;
}

async function readReferenceFile(root: string, file: string): Promise<string> {
  const target = resolve(root, file);
  if (!isPathInside(root, target)) throw invalid(`参考工程文件「${file}」不在所选目录内，已拒绝读取`);
  let absolute: string;
  try {
    absolute = await realpath(target);
  } catch (error) {
    throw invalid(`参考工程文件「${file}」不存在或无法访问`, error);
  }
  if (!isPathInside(root, absolute)) throw invalid(`参考工程文件「${file}」不在所选目录内，已拒绝读取`);
  const info = await stat(absolute).catch(error => {
    throw invalid(`参考工程文件「${file}」无法访问，请检查权限`, error);
  });
  if (!info.isFile()) throw invalid(`参考工程路径「${file}」不是文件`);
  if (info.size > maxReferenceFileBytes) {
    throw invalid(`参考工程文件「${file}」超过 ${Math.round(maxReferenceFileBytes / 1024 / 1024)} MB，无法导入`);
  }
  try {
    return await readFile(absolute, "utf8");
  } catch (error) {
    throw invalid(`参考工程文件「${file}」无法读取，请检查文件权限`, error);
  }
}

function resolveTimebase(value: number | undefined, label: string): number {
  if (value === undefined) return DEFAULT_TIMELINE_TIMEBASE;
  if (!Number.isSafeInteger(value) || value <= 0) throw invalid(`${label}的时间基必须是正整数`);
  return value;
}

/** 统一帧率解析：有理数原样保留，数值吸附到精确 NTSC 分数或转成整数帧率。 */
function resolveFrameRate(value: FrameRate | number | undefined, label: string): FrameRate {
  if (value === undefined) return { ...FRAME_RATE_30 };
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0 || value > 1000) throw invalid(`${label}的帧率必须大于 0 且不超过 1000`);
    const ntsc = ntscFrameRates.find(rate => Math.abs(value - rate.numerator / rate.denominator) <= frameRateSnapTolerance);
    if (ntsc) return { ...ntsc };
    if (Number.isInteger(value)) return { numerator: value, denominator: 1 };
    throw invalid(`${label}的帧率只支持整数或 23.976/29.97/59.94 等 NTSC 小数，收到 ${value}`);
  }
  if (!isRecord(value)) throw invalid(`${label}的帧率必须是 { numerator, denominator } 对象或帧率数值`);
  const { numerator, denominator } = value;
  if (!Number.isSafeInteger(numerator) || (numerator as number) <= 0) throw invalid(`${label}的帧率分子必须是正整数`);
  if (!Number.isSafeInteger(denominator) || (denominator as number) <= 0) throw invalid(`${label}的帧率分母必须是正整数`);
  const ratio = (numerator as number) / (denominator as number);
  if (ratio > 1000) throw invalid(`${label}的帧率不能超过 1000`);
  return { numerator: numerator as number, denominator: denominator as number };
}

function resolveTrackKind(value: TimelineTrackKind | undefined): TimelineTrackKind {
  if (value === undefined) return "video";
  if (!timelineTrackKinds.includes(value)) throw invalid("轨道类型必须是 video/audio/text/effect 之一");
  return value;
}

interface ParsedShot {
  id?: string;
  start: number;
  end: number;
  unit: "seconds" | "milliseconds";
  description?: string;
  prompt?: string;
  assetPath?: string;
  tags: string[];
  /** 输入中的位置，用于稳定排序和错误定位。 */
  sourceIndex: number;
}

interface ParsedShotList {
  name?: string;
  fps?: FrameRate;
  shots: ParsedShot[];
}

function readOptionalText(value: unknown, field: string, path: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalid(`${path}的 ${field} 必须是字符串`);
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > maxLength) throw invalid(`${path}的 ${field} 最多 ${maxLength} 个字符`);
  return text;
}

function readFiniteNumber(value: unknown, field: string, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${path}的 ${field} 必须是有限数值`);
  return value;
}

function readShot(value: unknown, index: number, file: string): ParsedShot {
  const path = `「${file}」第 ${index + 1} 个镜头`;
  if (!isRecord(value)) throw invalid(`${path}必须是对象`);
  const id = readOptionalText(value.id, "id", path, maxShotIdLength);
  const description = readOptionalText(value.description, "description", path, maxDescriptionLength);
  const prompt = readOptionalText(value.prompt, "prompt", path, maxPromptLength);
  const assetPath = readOptionalText(value.assetPath, "assetPath", path, maxAssetPathLength);
  let tags: string[] = [];
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags)) throw invalid(`${path}的 tags 必须是字符串数组`);
    if (value.tags.length > maxTagCount) throw invalid(`${path}的 tags 最多 ${maxTagCount} 个`);
    tags = value.tags.map((tag, tagIndex) => {
      if (typeof tag !== "string" || !tag.trim()) throw invalid(`${path}的 tags[${tagIndex}] 必须是非空字符串`);
      const text = tag.trim();
      if (text.length > maxTagLength) throw invalid(`${path}的 tags[${tagIndex}] 最多 ${maxTagLength} 个字符`);
      return text;
    });
  }

  const hasSeconds = value.startSeconds !== undefined || value.endSeconds !== undefined;
  const hasMilliseconds = value.startMs !== undefined || value.endMs !== undefined;
  if (hasSeconds && hasMilliseconds) throw invalid(`${path}不能同时使用秒字段与毫秒字段`);
  if (!hasSeconds && !hasMilliseconds) throw invalid(`${path}缺少 startSeconds/endSeconds（或 startMs/endMs）`);
  const unit = hasSeconds ? "seconds" : "milliseconds";
  const startField = hasSeconds ? "startSeconds" : "startMs";
  const endField = hasSeconds ? "endSeconds" : "endMs";
  const start = readFiniteNumber(hasSeconds ? value.startSeconds : value.startMs, startField, path);
  const end = readFiniteNumber(hasSeconds ? value.endSeconds : value.endMs, endField, path);
  if (start < 0) throw invalid(`${path}的 ${startField} 不能为负`);
  if (end < 0) throw invalid(`${path}的 ${endField} 不能为负`);
  if (end <= start) throw invalid(`${path}的 ${endField}（${end}）必须大于 ${startField}（${start}）`);
  return { ...(id !== undefined ? { id } : {}), start, end, unit, ...(description !== undefined ? { description } : {}), ...(prompt !== undefined ? { prompt } : {}), ...(assetPath !== undefined ? { assetPath } : {}), tags, sourceIndex: index };
}

function parseShotList(raw: unknown, file: string): ParsedShotList {
  if (!isRecord(raw)) throw invalid(`参考工程文件「${file}」的根节点必须是对象`);
  if (raw.version !== REFERENCE_SHOT_LIST_VERSION) throw invalid(`参考工程文件「${file}」的 version 必须为 ${REFERENCE_SHOT_LIST_VERSION}`);
  const name = readOptionalText(raw.name, "name", `参考工程文件「${file}」`, maxTimelineNameLength);
  const fps = raw.fps === undefined ? undefined : resolveFrameRate(raw.fps as FrameRate | number, `参考工程文件「${file}」`);
  if (!Array.isArray(raw.shots)) throw invalid(`参考工程文件「${file}」的 shots 必须是数组`);
  if (raw.shots.length === 0) throw invalid(`参考工程文件「${file}」的 shots 不能为空`);
  if (raw.shots.length > maxReferenceShots) throw invalid(`参考工程文件「${file}」最多支持 ${maxReferenceShots} 个镜头`);
  const shots = raw.shots.map((shot, index) => readShot(shot, index, file));
  const ids = new Set<string>();
  for (const shot of shots) {
    if (!shot.id) continue;
    if (ids.has(shot.id)) throw invalid(`参考工程文件「${file}」的镜头 id「${shot.id}」重复`);
    ids.add(shot.id);
  }
  return { ...(name !== undefined ? { name } : {}), ...(fps !== undefined ? { fps } : {}), shots };
}

function formatSeconds(ticks: number, timebase: number): string {
  return String(Number((ticks / timebase).toFixed(6)));
}

function timeFromUnit(value: number, unit: ParsedShot["unit"], timebase: number): MediaTime {
  return unit === "milliseconds" ? secondsToMediaTime(value / 1000, timebase) : secondsToMediaTime(value, timebase);
}

/**
 * 归一化镜头：按开始时间排序（相同开始时间保持输入顺序），换算到目标时间基，
 * 并为重叠/相接镜头各生成一条中文提示。重叠只告警不丢数据。
 */
function normalizeShots(shots: readonly ParsedShot[], timebase: number): { shots: ReferenceShot[]; warnings: string[] } {
  const sorted = [...shots].sort((left, right) => left.start - right.start || left.sourceIndex - right.sourceIndex);
  const usedIds = new Set(sorted.flatMap(shot => (shot.id ? [shot.id] : [])));
  let autoIndex = 0;
  const normalized = sorted.map((shot, index): ReferenceShot => {
    const label = shot.id ? `镜头「${shot.id}」` : `第 ${shot.sourceIndex + 1} 个镜头`;
    let start: MediaTime;
    let end: MediaTime;
    try {
      start = timeFromUnit(shot.start, shot.unit, timebase);
      end = timeFromUnit(shot.end, shot.unit, timebase);
    } catch (error) {
      throw invalid(`${label}的时间超出可换算范围，请检查秒/毫秒数值`, error);
    }
    if (end.ticks <= start.ticks) throw invalid(`${label}在 ${timebase} 时间基下时长不足 1 tick，请增大时长或降低时间基`);
    let id = shot.id;
    if (!id) {
      do {
        autoIndex++;
        id = `shot-${autoIndex}`;
      } while (usedIds.has(id));
      usedIds.add(id);
    }
    return {
      id,
      index: index + 1,
      start,
      end,
      duration: subtractMediaTime(end, start),
      ...(shot.description !== undefined ? { description: shot.description } : {}),
      ...(shot.prompt !== undefined ? { prompt: shot.prompt } : {}),
      ...(shot.assetPath !== undefined ? { assetPath: shot.assetPath } : {}),
      tags: shot.tags,
      sourceUnit: shot.unit,
    };
  });
  const warnings: string[] = [];
  for (let index = 1; index < normalized.length; index++) {
    const previous = normalized[index - 1]!;
    const current = normalized[index]!;
    if (current.start.ticks < previous.end.ticks) {
      warnings.push(
        `镜头「${previous.id}」与「${current.id}」时间重叠 ${formatSeconds(previous.end.ticks - current.start.ticks, timebase)} 秒，导入后保留各自时间；生成时间轴时会分行放置`,
      );
    } else if (current.start.ticks === previous.end.ticks) {
      warnings.push(`镜头「${previous.id}」与「${current.id}」首尾相接，导入后仍是两个独立片段`);
    }
  }
  return { shots: normalized, warnings };
}

function placeholderAssetKind(trackKind: TimelineTrackKind): TimelineAssetKind {
  switch (trackKind) {
    case "audio": return "audio";
    case "text": return "text";
    // ACT: effect 轨接受 text 资产，占位片段用文字标记而不是伪造视频素材。
    case "effect": return "text";
    default: return "video";
  }
}

function trackKindLabel(trackKind: TimelineTrackKind): string {
  switch (trackKind) {
    case "video": return "视频";
    case "audio": return "音频";
    case "text": return "文字";
    case "effect": return "特效";
  }
}

function shotLabel(shot: ReferenceShot): string {
  return shot.description ?? `镜头 ${shot.id}`;
}

function assertReferenceShots(shots: readonly ReferenceShot[]): void {
  if (!Array.isArray(shots) || shots.length === 0) throw invalid("镜头清单为空，无法生成时间轴");
  if (shots.length > maxReferenceShots) throw invalid(`最多支持 ${maxReferenceShots} 个镜头`);
  const ids = new Set<string>();
  for (const [index, value] of shots.entries()) {
    const label = `第 ${index + 1} 个镜头`;
    if (!isRecord(value)) throw invalid(`${label}结构无效`);
    const shot = value as unknown as ReferenceShot;
    if (typeof shot.id !== "string" || !shot.id.trim()) throw invalid(`${label}缺少 id`);
    if (shot.id.length > maxShotIdLength) throw invalid(`${label}的 id 最多 ${maxShotIdLength} 个字符`);
    if (ids.has(shot.id)) throw invalid(`镜头 id「${shot.id}」重复`);
    ids.add(shot.id);
    if (!Number.isSafeInteger(shot.index) || shot.index <= 0) throw invalid(`镜头「${shot.id}」的序号必须是正整数`);
    for (const field of ["description", "prompt", "assetPath"] as const) {
      const value = shot[field];
      if (value !== undefined && (typeof value !== "string" || !value.trim())) throw invalid(`镜头「${shot.id}」的 ${field} 必须是非空字符串`);
    }
    if (!isMediaTime(shot.start) || !isMediaTime(shot.end)) throw invalid(`镜头「${shot.id}」的时间必须是合法 MediaTime`);
    if (shot.start.ticks < 0) throw invalid(`镜头「${shot.id}」的开始时间不能为负`);
    if (shot.start.timebase !== shot.end.timebase) throw invalid(`镜头「${shot.id}」的开始与结束时间基必须一致`);
    if (shot.end.ticks <= shot.start.ticks) throw invalid(`镜头「${shot.id}」的结束时间必须大于开始时间`);
    if (!Array.isArray(shot.tags) || shot.tags.some(tag => typeof tag !== "string")) throw invalid(`镜头「${shot.id}」的 tags 必须是字符串数组`);
  }
}

interface Placement {
  shot: ReferenceShot;
  startTicks: number;
  durationTicks: number;
  lane: number;
}

/**
 * 为镜头生成占位候选时间轴：每个镜头一个占位片段，不写盘、不产生真实媒体。
 *
 * - 时间先换算到目标 timebase；无法落到 1 tick 时整批拒绝，不静默删镜头。
 * - 同一轨道不允许重叠，重叠镜头按开始时间贪心分到额外轨道，片段时间本身不改。
 * - 占位资产只承载 `shotId` 与描述/prompt/tags；有 `assetPath` 时写入 `assetRef.path`，
 *   但调用方仍应校验文件存在后再提交。
 */
export function buildReferenceTimeline(shots: readonly ReferenceShot[], options: BuildReferenceTimelineOptions = {}): ReferenceTimelineBuildResult {
  assertReferenceShots(shots);
  const timebase = resolveTimebase(options.timebase, "生成时间轴时");
  const fps = resolveFrameRate(options.fps, "生成时间轴时");
  const trackKind = resolveTrackKind(options.trackKind);
  const assetKind = placeholderAssetKind(trackKind);
  const warnings: string[] = [];

  const placements: Placement[] = [...shots]
    .map(shot => {
      try {
        return { shot, start: rescaleMediaTime(shot.start, timebase), end: rescaleMediaTime(shot.end, timebase) };
      } catch (error) {
        throw invalid(`镜头「${shot.id}」的时间换算到 ${timebase} 时间基失败，请检查时间范围`, error);
      }
    })
    .sort((left, right) => left.start.ticks - right.start.ticks || left.shot.index - right.shot.index)
    .map(({ shot, start, end }) => {
      const durationTicks = end.ticks - start.ticks;
      if (durationTicks <= 0) throw invalid(`镜头「${shot.id}」在 ${timebase} 时间基下时长不足 1 tick，请增大时长或降低时间基`);
      return { shot, startTicks: start.ticks, durationTicks, lane: 0 };
    });

  const laneEnds: number[] = [];
  for (const placement of placements) {
    const lane = laneEnds.findIndex(end => end <= placement.startTicks);
    placement.lane = lane === -1 ? laneEnds.length : lane;
    laneEnds[placement.lane] = placement.startTicks + placement.durationTicks;
  }
  const overlapCount = placements.filter(placement => placement.lane > 0).length;
  if (overlapCount > 0) {
    warnings.push(`有 ${overlapCount} 个镜头与前面的镜头时间重叠，已分散到 ${laneEnds.length} 条${trackKindLabel(trackKind)}轨，避免同一轨道片段重叠`);
  }

  const timelineSuggestions: ReferenceTimelineSuggestion[] = [];
  const tracks: TimelineTrack[] = [];
  let clipSequence = 0;
  for (let lane = 0; lane < Math.max(1, laneEnds.length); lane++) {
    const lanePlacements = placements.filter(placement => placement.lane === lane);
    const trackId = `reference-${trackKind}-${lane + 1}`;
    const clips: TimelineClip[] = lanePlacements.map(placement => {
      const { shot, startTicks, durationTicks } = placement;
      clipSequence++;
      const clipId = `reference-clip-${clipSequence}`;
      const label = shotLabel(shot);
      const assetRef: TimelineAssetRef = {
        assetId: shot.assetPath ? `reference-asset-${clipSequence}` : `reference-placeholder-${clipSequence}`,
        kind: assetKind,
        shotId: shot.id,
        ...(shot.assetPath !== undefined ? { path: shot.assetPath } : {}),
      };
      const clip: TimelineClip = {
        id: clipId,
        name: label.slice(0, 200),
        ...(trackKind === "text" ? { text: (shot.description ?? label).slice(0, maxDescriptionLength) } : {}),
        assetRef,
        start: createMediaTime(startTicks, timebase),
        duration: createMediaTime(durationTicks, timebase),
        trimIn: createMediaTime(0, timebase),
        trimOut: createMediaTime(durationTicks, timebase),
        metadata: {
          reference: {
            shotId: shot.id,
            placeholder: shot.assetPath === undefined,
            ...(shot.description !== undefined ? { description: shot.description } : {}),
            ...(shot.prompt !== undefined ? { prompt: shot.prompt } : {}),
            ...(shot.tags.length ? { tags: [...shot.tags] } : {}),
            ...(shot.assetPath !== undefined ? { assetPath: shot.assetPath } : {}),
          },
        },
      };
      timelineSuggestions.push({
        shotId: shot.id,
        clipId,
        trackId,
        start: clip.start,
        duration: clip.duration,
        label: clip.name ?? label,
        placeholder: shot.assetPath === undefined,
        ...(shot.assetPath !== undefined ? { assetPath: shot.assetPath } : {}),
      });
      return clip;
    });
    tracks.push({
      id: trackId,
      kind: trackKind,
      ...(lane === 0 ? {} : { name: `参考镜头 ${lane + 1}` }),
      clips,
    });
  }

  const timeline: Timeline = {
    version: TIMELINE_SCHEMA_VERSION,
    id: "timeline",
    ...(options.name !== undefined ? { name: options.name } : {}),
    timebase,
    fps,
    tracks,
  };
  const validation = validateTimeline(timeline);
  if (!validation.ok) throw invalid(`生成参考时间轴失败：${validation.issues[0]?.message ?? "时间轴结构无效"}`);

  timelineSuggestions.sort((left, right) => left.start.ticks - right.start.ticks);
  return { timeline: validation.timeline!, timelineSuggestions, warnings };
}

/** 只建空时间轴：导入只提供镜头结构，不替用户伪造占位片段。 */
function createEmptyReferenceTimeline(timebase: number, fps: FrameRate, name: string | undefined): Timeline {
  const timeline: Timeline = {
    version: TIMELINE_SCHEMA_VERSION,
    id: "timeline",
    ...(name !== undefined ? { name } : {}),
    timebase,
    fps,
    tracks: [],
  };
  const validation = validateTimeline(timeline);
  if (!validation.ok) throw invalid(`生成空时间轴失败：${validation.issues[0]?.message ?? "时间轴结构无效"}`);
  return validation.timeline!;
}

/**
 * 内置通用镜头清单适配器。
 *
 * 文件格式（`.json`，version 固定为 1）：
 * `{ version: 1, name?, fps?: { numerator, denominator } | number,
 *    shots: [{ id?, startSeconds, endSeconds, description?, prompt?, assetPath?, tags? }] }`
 * 镜头也可以用 `startMs/endMs` 代替秒字段，但同一镜头不能混用两种单位。
 * 导入只读文件、不写盘；镜头按开始时间排序，重叠/相接保留原时间并给 warnings。
 */
export const genericShotListAdapter: ReferenceProjectAdapter = {
  id: "genericShotList",
  label: "通用镜头清单 JSON",
  detect(input) {
    return input.files.some(isJsonFile);
  },
  async import(input, options = {}) {
    assertImportInput(input);
    const root = await resolveReferenceRoot(input.cwd);
    const files = input.files.filter(isJsonFile);
    if (files.length === 0) throw invalid("参考工程文件里没有 .json 镜头清单");
    if (files.length > 1) throw invalid(`一次只能导入一个 JSON 镜头清单，当前包含 ${files.length} 个：${files.join("、")}`);
    const file = files[0]!;
    const text = await readReferenceFile(root, file);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid(`参考工程文件「${file}」不是合法的 JSON，请检查文件内容`);
    }
    const parsed = parseShotList(raw, file);
    const timebase = resolveTimebase(options.timebase, "导入参考工程时");
    const fps = resolveFrameRate(options.fps ?? parsed.fps, "导入参考工程时");
    const normalized = normalizeShots(parsed.shots, timebase);
    const name = options.name ?? parsed.name;
    // ACT: 导入返回空时间轴 + 镜头结构；占位片段由 buildReferenceTimeline 显式生成，导入不替用户伪造片段。
    const built = buildReferenceTimeline(normalized.shots, { timebase, fps, trackKind: options.trackKind, name });
    return {
      adapterId: genericShotListAdapter.id,
      ...(name !== undefined ? { name } : {}),
      fps,
      timebase,
      shots: normalized.shots,
      timeline: createEmptyReferenceTimeline(timebase, fps, name),
      timelineSuggestions: built.timelineSuggestions,
      warnings: [...normalized.warnings, ...built.warnings],
    };
  },
};

const customReferenceAdapters: ReferenceProjectAdapter[] = [];
const builtinReferenceAdapters: readonly ReferenceProjectAdapter[] = [genericShotListAdapter];

function listReferenceAdapters(): ReferenceProjectAdapter[] {
  return [...customReferenceAdapters, ...builtinReferenceAdapters];
}

function assertAdapter(adapter: ReferenceProjectAdapter): void {
  if (!isRecord(adapter)) throw invalid("参考工程适配器必须是对象");
  if (typeof adapter.id !== "string" || !/^[a-z][a-zA-Z0-9]*$/.test(adapter.id) || adapter.id.length > maxAdapterIdLength) {
    throw invalid("参考工程适配器 id 必须以小写字母开头且只含字母数字");
  }
  if (typeof adapter.label !== "string" || !adapter.label.trim()) throw invalid("参考工程适配器缺少展示名");
  if (typeof adapter.detect !== "function") throw invalid(`参考工程适配器「${adapter.id}」缺少 detect`);
  if (typeof adapter.import !== "function") throw invalid(`参考工程适配器「${adapter.id}」缺少 import`);
}

/**
 * 注册自定义参考工程适配器；自定义适配器先于内置 genericShotList 检测。
 * 真实 rea-video/vdeconstruct 适配器只需在这里注册，不用改 importReferenceProject 调用方。
 */
export function registerReferenceAdapter(adapter: ReferenceProjectAdapter): void {
  assertAdapter(adapter);
  if (listReferenceAdapters().some(registered => registered.id === adapter.id)) {
    throw invalid(`参考工程适配器 id「${adapter.id}」已注册`);
  }
  customReferenceAdapters.push(adapter);
}

/**
 * 按文件列表检测适配器；未命中返回 undefined。
 * 只有检测阶段会调用 `detect`，`importReferenceProject` 命中后才会真正读文件。
 */
export async function detectReferenceAdapter(
  files: readonly string[],
  options: { cwd?: string } = {},
): Promise<ReferenceProjectAdapter | undefined> {
  const input: ReferenceImportInput = { cwd: options.cwd ?? process.cwd(), files: [...files] };
  assertImportInput(input);
  let failure: unknown;
  for (const adapter of listReferenceAdapters()) {
    try {
      if (await adapter.detect(input)) return adapter;
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure instanceof ReferenceImportError) throw failure;
  if (failure !== undefined) throw invalid("参考工程格式检测失败，请确认文件可读", failure);
  return undefined;
}

function assertImportResult(result: ReferenceImportResult): void {
  if (!isRecord(result)) throw invalid("参考工程适配器返回结果格式无效");
  if (typeof result.adapterId !== "string" || !result.adapterId) throw invalid("参考工程适配器返回结果缺少 adapterId");
  if (!Array.isArray(result.shots)) throw invalid("参考工程适配器返回结果缺少 shots");
  if (!Array.isArray(result.timelineSuggestions)) throw invalid("参考工程适配器返回结果缺少 timelineSuggestions");
  if (!Array.isArray(result.warnings)) throw invalid("参考工程适配器返回结果缺少 warnings");
  if (!isRecord(result.timeline)) throw invalid("参考工程适配器返回结果缺少 timeline");
}

/**
 * 导入参考工程：检测适配器并委托解析，只读输入文件，不写盘。
 * 未知格式抛 `REFERENCE_IMPORT_UNSUPPORTED`；文件不可读、JSON 非法或结构不合规抛 `REFERENCE_IMPORT_INVALID`。
 */
export async function importReferenceProject(input: ReferenceImportInput, options: ReferenceImportOptions = {}): Promise<ReferenceImportResult> {
  assertImportInput(input);
  const adapter = await detectReferenceAdapter(input.files, { cwd: input.cwd });
  if (!adapter) {
    throw unsupported("无法识别参考工程格式：请提供 .json 镜头清单；rea-video / vdeconstruct 适配器接入后会自动识别它们的产物");
  }
  try {
    const result = await adapter.import(input, options);
    assertImportResult(result);
    return result;
  } catch (error) {
    if (error instanceof ReferenceImportError) throw error;
    throw invalid(`参考工程导入失败（${adapter.label}），请检查文件内容是否完整`, error);
  }
}


// ── 参考片转可编辑镜头：先出差异（0 写），确认时复核输入摘要并落盘 ──

export type ReferenceImportSegmentDiff = {
  shotId: string;
  clipId: string;
  startTicks: number;
  durationTicks: number;
  label: string;
  evidenceHash?: string;
};

export type ReferenceImportDiff = {
  digest: string;
  segments: ReferenceImportSegmentDiff[];
  segmentCount: number;
  totalTicks: number;
  timebase: number;
  warnings: string[];
  /** 差异预览不写盘。 */
  writes: 0;
};

export type ReferenceImportConfirmResult =
  | { ok: true; status: 200; segments: number; totalTicks: number; timeline: Timeline; path: string; writes: 1; digest: string }
  | { ok: false; status: 409; code: "REFERENCE_INPUT_CHANGED"; message: string; writes: 0; segments: 0; totalTicks: 0 };

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export type ReferenceImportProjectionInput = {
  shots: readonly ReferenceShot[];
  /** 镜头证据散列：与时间区间、镜头 ID 一起进入摘要。 */
  evidenceHashes?: Readonly<Record<string, string>>;
  timebase?: number;
  fps?: FrameRate | number;
  name?: string;
};

function projectReferenceImport(input: ReferenceImportProjectionInput): ReferenceImportDiff {
  const built = buildReferenceTimeline(input.shots, {
    ...(input.timebase !== undefined ? { timebase: input.timebase } : {}),
    ...(input.fps !== undefined ? { fps: input.fps } : {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
  });
  const timebase = built.timeline.timebase;
  const segments: ReferenceImportSegmentDiff[] = built.timelineSuggestions.map(suggestion => ({
    shotId: suggestion.shotId,
    clipId: suggestion.clipId,
    startTicks: suggestion.start.ticks,
    durationTicks: suggestion.duration.ticks,
    label: suggestion.label,
    ...(input.evidenceHashes?.[suggestion.shotId] !== undefined ? { evidenceHash: input.evidenceHashes[suggestion.shotId]! } : {}),
  }));
  const totalTicks = Math.max(0, ...segments.map(segment => segment.startTicks + segment.durationTicks));
  const digest = createHash("sha256").update(canonicalJson({
    segments,
    totalTicks,
    timebase,
    fps: built.timeline.fps,
    evidenceHashes: Object.fromEntries(Object.entries(input.evidenceHashes ?? {}).sort(([left], [right]) => left.localeCompare(right))),
  })).digest("hex");
  return { digest, segments, segmentCount: segments.length, totalTicks, timebase, warnings: built.warnings, writes: 0 };
}

/**
 * 参考片差异预览：把时间区间、证据散列与镜头 ID 投影为可编辑镜头差异；只读，不写轨、不写盘。
 */
export function previewReferenceImport(input: ReferenceImportProjectionInput): ReferenceImportDiff {
  return projectReferenceImport(input);
}

/**
 * 确认参考片导入：按当前输入重算摘要并与预览摘要比对，不一致返回 409 且 0 写；
 * 一致时把确认后的时间轴批次写到工作区（1 次写入），供时间轴事务接管。
 */
export async function confirmReferenceImport(input: ReferenceImportProjectionInput & {
  cwd: string;
  plan: ReferenceImportDiff;
  path?: string;
}): Promise<ReferenceImportConfirmResult> {
  const current = projectReferenceImport(input);
  if (current.digest !== input.plan.digest) {
    return {
      ok: false,
      status: 409,
      code: "REFERENCE_INPUT_CHANGED",
      message: "参考片输入（时间区间/镜头/证据散列）在预览后发生变化，请重新预览并确认；本次未写入时间轴",
      writes: 0,
      segments: 0,
      totalTicks: 0,
    };
  }
  const built = buildReferenceTimeline(input.shots, {
    ...(input.timebase !== undefined ? { timebase: input.timebase } : {}),
    ...(input.fps !== undefined ? { fps: input.fps } : {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
  });
  const relativePath = input.path ?? "references/reference-import-batch.json";
  const absolute = resolve(input.cwd, relativePath);
  await mkdir(resolve(input.cwd, "references"), { recursive: true });
  await writeFile(absolute, `${JSON.stringify({ schemaVersion: 1, digest: current.digest, totalTicks: current.totalTicks, segments: current.segments }, null, 2)}\n`, "utf8");
  return {
    ok: true,
    status: 200,
    segments: current.segmentCount,
    totalTicks: current.totalTicks,
    timeline: built.timeline,
    path: relativePath,
    writes: 1,
    digest: current.digest,
  };
}
