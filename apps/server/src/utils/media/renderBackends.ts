// ACT: 第二渲染后端的适配器接口与能力协商。
// 本模块不执行编码：FFmpeg 仍由现有 execute 导出管线渲染，这里只回答“选哪个后端、缺哪些能力、哪些片段要先烘焙”。
import type { AnimationProperty, FrameRate, TimelineClip } from "@easyvideogen/node-shared/timeline";
import { createHash } from "node:crypto";
import { readFile } from "@easyvideogen/file";
import { isAbsolute, relative, resolve } from "node:path";
import { t } from "@/lib/i18n";
import { renderFrameJob, type RenderJobResult } from "@easyvideogen/node-shared/renderJobFrames";
import type { TimelineExportPlan, TimelineExportWarning } from "./timelineExport";

/** 后端能力名；true 表示该后端能处理这类效果。 */
export type RenderBackendCapability = "transition" | "speed" | "animatedTransform" | "textAsVector";

export interface RenderBackendCapabilities {
  /** 转场：FFmpeg 侧已支持 fade/crossfade/slide/wipe/dipToBlack 五种。 */
  transition?: boolean;
  speed?: boolean;
  animatedTransform?: boolean;
  textAsVector?: boolean;
}

export interface RenderBackendInput {
  /** 工作区根目录。 */
  cwd: string;
  /** 只读导出计划；后端不得回写。 */
  plan: TimelineExportPlan;
}

export interface RenderBackendResult {
  /** 输出文件路径，工作区相对或绝对路径由具体后端约定。 */
  outputPath: string;
  backendId: string;
  warnings: TimelineExportWarning[];
}

export interface RenderBackend {
  id: string;
  label: string;
  capabilities: RenderBackendCapabilities;
  available(): Promise<boolean>;
  render(input: RenderBackendInput): Promise<RenderBackendResult>;
}

const capabilityLabels: Record<RenderBackendCapability, string> = {
  transition: "转场",
  speed: "变速",
  animatedTransform: "动画变换",
  textAsVector: "向量文字",
};

function capabilityLabel(capability: RenderBackendCapability): string {
  return capabilityLabels[capability];
}

/** 默认后端：现有 execute 管线就是 FFmpeg 导出。 */
export const DEFAULT_RENDER_BACKEND_ID = "ffmpeg";

/** FFmpeg 后端不做本模块内编码，渲染由现有导出管线执行；选中它代表“按 FFmpeg 能力协商后交给 execute”。 */
export const FFMPEG_EXECUTION_DELEGATED_REASON = "FFmpeg 编码由现有 execute 导出管线负责；本模块只做后端选择与能力协商，不重复实现渲染";

/** 运行时未安装时不可静默成功，必须把原因抛给调用方。 */
export const HYPER_FRAMES_UNAVAILABLE_REASON = "未安装 HyperFrames 运行时";

export class RenderBackendUnavailableError extends Error {
  readonly backendId: string;
  readonly reason: string;
  readonly code = "RENDER_BACKEND_UNAVAILABLE";
  readonly status = 424;
  readonly data: { code: string; backendId: string; reason: string };

  constructor(backend: Pick<RenderBackend, "id" | "label">, reason: string) {
    super(t`渲染后端「${backend.label}」不可用：${reason}`);
    this.name = "RenderBackendUnavailableError";
    this.backendId = backend.id;
    this.reason = reason;
    this.data = { code: this.code, backendId: backend.id, reason };
  }
}

// ACT: 动态导入避免模块加载即初始化 conf/工具探测；测试与 CLI 直接引用本模块时保持无副作用。
async function detectFfmpeg(): Promise<boolean> {
  try {
    const { getStatus } = await import("@/utils/ffmpeg");
    const { tools } = await getStatus();
    return Boolean(tools.ffmpeg.path && !tools.ffmpeg.error);
  } catch {
    return false;
  }
}

/**
 * 创建 FFmpeg 后端适配器。probe 只用于可用性探测，便于测试注入；编码仍由现有 execute 管线负责。
 * 能力声明只描述现有管线真实能处理的范围：变速与向量文字尚不支持。
 */
export function createFfmpegRenderBackend(probe: () => Promise<boolean> = detectFfmpeg): RenderBackend {
  return {
    id: DEFAULT_RENDER_BACKEND_ID,
    label: "FFmpeg",
    capabilities: {
      transition: true,
      speed: false,
      animatedTransform: true,
      textAsVector: false,
    },
    available: probe,
    async render() {
      throw Object.assign(new Error(FFMPEG_EXECUTION_DELEGATED_REASON), {
        name: "RenderBackendDelegatedError",
        code: "RENDER_BACKEND_DELEGATED",
        status: 501,
      });
    },
  };
}

export const ffmpegBackend = createFfmpegRenderBackend();

// ACT: HyperFrames 接入点（运行时未安装，不伪造实现）：
// 1. 外部进程：安装后由本适配器 spawn 运行时 CLI，把 plan / 烘焙描述写入临时目录并读取输出文件；
// 2. 或 HTTP：本地渲染服务接收同一份输入，同步返回输出路径与 warnings；
// 3. 输出契约：与 RenderBackendResult 一致，产物写工作区相对路径（烘焙素材约定见 bakeAnimationDescriptor），
//    MP4/H.264、目标帧率与画幅必须与导出计划一致；运行时缺失或渲染失败必须抛出明确错误。
// 4. 在这些步骤完成前 available() 恒为 false，绝不允许静默成功。
export const hyperFramesBackend: RenderBackend = {
  id: "hyperframes",
  label: "HyperFrames",
  capabilities: {
    transition: true,
    speed: true,
    animatedTransform: true,
    textAsVector: true,
  },
  async available() {
    return false;
  },
  async render() {
    throw new RenderBackendUnavailableError(hyperFramesBackend, HYPER_FRAMES_UNAVAILABLE_REASON);
  },
};

const registry = new Map<string, RenderBackend>();

/** 注册后端；同一 id 重复注册时保留首个实现并返回 false。 */
export function registerRenderBackend(backend: RenderBackend): boolean {
  if (!backend || typeof backend.id !== "string" || !backend.id.trim()) {
    throw new TypeError("渲染后端 id 不能为空");
  }
  if (registry.has(backend.id)) return false;
  registry.set(backend.id, backend);
  return true;
}

/** 按注册顺序返回后端列表的副本。 */
export function listRenderBackends(): readonly RenderBackend[] {
  return [...registry.values()];
}

/** 按 id 查找后端；缺省 id 解析默认 FFmpeg 后端，未注册时返回 undefined。 */
export function resolveRenderBackend(id?: string): RenderBackend | undefined {
  const backendId = id?.trim() || DEFAULT_RENDER_BACKEND_ID;
  return registry.get(backendId);
}

export interface SelectRenderBackendInput {
  /** 需要的后端能力；只有 true 的字段参与筛选，false/缺省表示不要求。 */
  capabilities: RenderBackendCapabilities;
  /** 首选后端 id；可用且满足全部所需能力时优先。 */
  preferredId?: string;
  /** 候选后端；缺省取注册表。 */
  candidates?: readonly RenderBackend[];
}

export interface RenderBackendSelection {
  /** 选中的可用后端；没有可用后端时 undefined。 */
  backend?: RenderBackend;
  /** 是否满足全部所需能力。 */
  exact: boolean;
  /** 选中后端仍缺少的能力；exact 时为空。 */
  missingCapabilities: RenderBackendCapability[];
  warnings: TimelineExportWarning[];
}

/**
 * 按能力筛选可用后端并回退：
 * 1. 可用且满足全部所需能力 → 精确命中，首选优先，其余按候选顺序；
 * 2. 没有精确命中 → 选缺失能力最少的可用后端，并给出 fallback 与逐项缺失 warning；
 * 3. 一个可用后端都没有 → 返回 undefined 与明确 warning，不假装成功。
 */
export async function selectRenderBackend(input: SelectRenderBackendInput): Promise<RenderBackendSelection> {
  const warnings: TimelineExportWarning[] = [];
  const required = (Object.keys(capabilityLabels) as RenderBackendCapability[])
    .filter(capability => input.capabilities[capability] === true);
  const candidates = [...(input.candidates ?? listRenderBackends())];
  const preferredId = input.preferredId?.trim();
  const preferred = preferredId ? candidates.find(backend => backend.id === preferredId) : undefined;

  if (preferredId && !preferred) {
    warnings.push({
      code: "render-backend-preferred-unknown",
      message: t`首选渲染后端「${preferredId}」未注册，已按能力重新选择`,
    });
  }

  const available: { backend: RenderBackend; missing: RenderBackendCapability[] }[] = [];
  for (const backend of candidates) {
    let usable = false;
    try {
      usable = await backend.available();
    } catch {
      warnings.push({
        code: "render-backend-availability-failed",
        message: t`无法探测渲染后端「${backend.label}」是否可用，已跳过该后端`,
      });
    }
    if (usable) available.push({ backend, missing: required.filter(capability => backend.capabilities[capability] !== true) });
  }

  if (preferred && !available.some(item => item.backend.id === preferred.id)) {
    warnings.push({
      code: "render-backend-preferred-fallback",
      message: t`首选渲染后端「${preferred.label}」当前不可用，已改选其他后端`,
    });
  }

  if (!available.length) {
    warnings.push({
      code: "render-backend-unavailable",
      message: t`没有可用的渲染后端（需要 ${required.map(capabilityLabel).join("、") || "基础渲染能力"}），无法渲染`,
    });
    return { exact: false, missingCapabilities: [...required], warnings };
  }

  const exact = available.filter(item => item.missing.length === 0);
  if (exact.length) {
    const chosen = exact.find(item => item.backend.id === preferredId) ?? exact[0]!;
    if (preferredId && chosen.backend.id !== preferredId && preferred && available.some(item => item.backend.id === preferred.id)) {
      warnings.push({
        code: "render-backend-preferred-fallback",
        message: t`首选渲染后端「${preferred.label}」缺少所需能力，已改选「${chosen.backend.label}」`,
      });
    }
    return { backend: chosen.backend, exact: true, missingCapabilities: [], warnings };
  }

  const fallbackCount = Math.min(...available.map(item => item.missing.length));
  const closest = available.filter(item => item.missing.length === fallbackCount);
  const chosen = closest.find(item => item.backend.id === preferredId) ?? closest[0]!;
  warnings.push({
    code: "render-backend-fallback",
    message: t`没有可用渲染后端同时支持所需能力（${required.map(capabilityLabel).join("、")}），已回退到「${chosen.backend.label}」，缺少：${chosen.missing.map(capabilityLabel).join("、")}`,
  });
  for (const capability of chosen.missing) {
    warnings.push({
      code: "render-backend-capability-missing",
      message: t`渲染后端「${chosen.backend.label}」缺少能力「${capabilityLabel(capability)}」，相关效果可能降级`,
    });
  }
  if (preferredId && chosen.backend.id !== preferredId && preferred && available.some(item => item.backend.id === preferred.id)) {
    warnings.push({
      code: "render-backend-preferred-fallback",
      message: t`首选渲染后端「${preferred.label}」缺少所需能力，已改选「${chosen.backend.label}」`,
    });
  }
  return { backend: chosen.backend, exact: false, missingCapabilities: [...chosen.missing], warnings };
}

/** 烘焙素材默认放置目录（工作区相对路径）。 */
export const DEFAULT_BAKED_ANIMATION_DIRECTORY = "assets/timeline/baked";

export interface BakeAnimationDescriptorInput {
  /** 带关键帧的源片段；只读取 id/起点/时长/素材引用/动画。 */
  clip: Pick<TimelineClip, "id" | "start" | "duration" | "assetRef" | "animations">;
  /** 目标帧率（有理数），避免 29.97/23.976 用浮点表示时产生累计误差。 */
  fps: FrameRate;
  /** 导出计划（只读）；有值时沿用目标画幅，保证烘焙素材与成片一致。 */
  plan?: Pick<TimelineExportPlan, "width" | "height">;
  /** 烘焙输出目录（工作区相对路径）；缺省 assets/timeline/baked。 */
  outputDirectory?: string;
}

/** “先烘焙为普通素材再入轨”的中间描述；本函数只产出描述，不执行渲染。 */
export interface BakedAnimationDescriptor {
  /** 固定标记，供后续独立渲染器识别烘焙中间产物。 */
  kind: "bakedAnimation";
  clipId: string;
  source: {
    assetId: string;
    assetKind: TimelineClip["assetRef"]["kind"];
    /** 源素材工作区相对路径；文字/独立渲染片段可能没有。 */
    path?: string;
    startTicks: number;
    durationTicks: number;
    timebase: number;
    animatedProperties: AnimationProperty[];
    keyframeCount: number;
  };
  target: {
    /** 烘焙输出路径（工作区相对路径），按片段 id/帧数/帧率约定，便于重复烘焙时命中同一文件。 */
    path: string;
    container: "mp4";
    videoCodec: "h264";
    width: number;
    height: number;
    fps: FrameRate;
    durationSeconds: number;
    frameCount: number;
  };
  warnings: TimelineExportWarning[];
}

function assertFrameRate(fps: FrameRate): void {
  if (!Number.isSafeInteger(fps.numerator) || fps.numerator <= 0 || !Number.isSafeInteger(fps.denominator) || fps.denominator <= 0) {
    throw new TypeError("烘焙目标帧率必须是有理数（分子/分母均为正整数）");
  }
}

function normalizeBakedOutputDirectory(value: string | undefined): string {
  const directory = (value ?? DEFAULT_BAKED_ANIMATION_DIRECTORY).replaceAll("\\", "/").replace(/\/+$/, "");
  if (!directory || directory.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(directory) || directory.split("/").some(part => part === "" || part === "." || part === "..")) {
    throw new TypeError(`烘焙输出目录必须是工作区相对路径：${value ?? ""}`);
  }
  return directory;
}

function safePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 64) || "clip";
}

/**
 * 把“带关键帧的片段”转换成“先烘焙为普通素材再入轨”的中间描述。
 * 只计算目标路径、帧率/帧数与警告，不写文件、不调用渲染器。
 */
export function bakeAnimationDescriptor(input: BakeAnimationDescriptorInput): BakedAnimationDescriptor {
  const { clip, fps } = input;
  assertFrameRate(fps);
  const { start, duration } = clip;
  if (start.timebase !== duration.timebase) throw new TypeError("片段起点与时长必须使用同一时间基");
  if (!Number.isSafeInteger(start.ticks) || start.ticks < 0) throw new TypeError("片段起点必须是非负整数 tick");
  if (!Number.isSafeInteger(duration.ticks) || duration.ticks <= 0) throw new TypeError("片段时长必须是正整数 tick");

  const width = input.plan?.width ?? 1920;
  const height = input.plan?.height ?? 1080;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new TypeError("烘焙目标画幅必须是正整数");
  }

  const timebase = start.timebase;
  const durationSeconds = duration.ticks / timebase;
  const exactFrameCount = (duration.ticks * fps.numerator) / (timebase * fps.denominator);
  const frameCount = Math.max(1, Math.round(exactFrameCount));
  const animatedProperties = [...new Set((clip.animations ?? []).map(curve => curve.property))];
  const keyframeCount = (clip.animations ?? []).reduce((total, curve) => total + curve.keyframes.length, 0);

  const warnings: TimelineExportWarning[] = [];
  if (!keyframeCount) {
    warnings.push({
      code: "baked-animation-no-keyframes",
      message: t`片段「${clip.id}」没有关键帧动画，无需烘焙为普通素材`,
    });
  } else if (animatedProperties.length && animatedProperties.every(property => property === "volume")) {
    warnings.push({
      code: "baked-animation-audio-only",
      message: t`片段「${clip.id}」只有音量关键帧，画面本身无需烘焙`,
    });
  }
  if (!clip.assetRef.path) {
    warnings.push({
      code: "baked-animation-source-missing",
      message: t`片段「${clip.id}」没有源素材路径，烘焙需要由独立渲染器生成画面`,
    });
  }
  if (!input.plan) {
    warnings.push({
      code: "baked-animation-target-size-defaulted",
      message: t`未提供导出计划画幅，烘焙素材按 1920×1080 约定输出`,
    });
  }
  if (!Number.isInteger(exactFrameCount)) {
    const halfFrameMilliseconds = (1000 * fps.denominator) / (2 * fps.numerator);
    warnings.push({
      code: "baked-animation-duration-not-frame-aligned",
      message: t`片段「${clip.id}」时长 ${durationSeconds.toFixed(3)} 秒在 ${fps.numerator}/${fps.denominator} fps 下不是整数帧，将烘焙 ${frameCount} 帧，末帧与时间轴最多相差 ${halfFrameMilliseconds.toFixed(1)} 毫秒`,
    });
  }

  const path = `${normalizeBakedOutputDirectory(input.outputDirectory)}/${safePathSegment(clip.id)}-${frameCount}f-${fps.numerator}_${fps.denominator}.mp4`;
  return {
    kind: "bakedAnimation",
    clipId: clip.id,
    source: {
      assetId: clip.assetRef.assetId,
      assetKind: clip.assetRef.kind,
      ...(clip.assetRef.path ? { path: clip.assetRef.path } : {}),
      startTicks: start.ticks,
      durationTicks: duration.ticks,
      timebase,
      animatedProperties,
      keyframeCount,
    },
    target: {
      path,
      container: "mp4",
      videoCodec: "h264",
      width,
      height,
      fps: { numerator: fps.numerator, denominator: fps.denominator },
      durationSeconds,
      frameCount,
    },
    warnings,
  };
}

registerRenderBackend(ffmpegBackend);
registerRenderBackend(hyperFramesBackend);

/**
 * 帧号驱动渲染入口：按后端能力分派隔离作业，冻结参数后渲染；乱序/重复请求同样支持。
 * ACT: 只渲原创几何，不执行输入携带的脚本；同一帧两次结果一致，烘焙后不依赖插件。
 */
export { renderFrameJob } from "@easyvideogen/node-shared/renderJobFrames";
export type { RenderJobResult, RenderedFrame } from "@easyvideogen/node-shared/renderJobFrames";

// ── 声明式动效隔离输入：只接受冻结参数与授权素材，拒绝脚本/网络资源；帧渲染确定性、无外链 ──

export const ISOLATED_ANIMATION_BACKEND_ID = "isolated-animation";

/** 声明式动效隔离后端：按帧号渲染原创几何，不执行输入携带的脚本，也不访问网络。 */
export const isolatedAnimationBackend: RenderBackend = {
  id: ISOLATED_ANIMATION_BACKEND_ID,
  label: "隔离声明式动效",
  capabilities: { transition: false, speed: false, animatedTransform: true, textAsVector: true },
  async available() { return true; },
  async render() {
    throw new RenderBackendUnavailableError(isolatedAnimationBackend, "声明式动效按帧作业渲染，不通过成片后端执行");
  },
};

export type IsolatedAnimationSpec = {
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
  /** 冻结参数；只允许标量，禁止脚本/URL/路径字段。 */
  parameters: Record<string, string | number | boolean>;
  /** 授权素材清单：仅工作区相对路径。 */
  assets?: readonly string[];
};

const SCRIPT_FIELD = /^(script|scripts|code|eval|function|fn|callback|onload|import|module|source|sourcecode)$/i;
const NETWORK_FIELD = /^(url|uri|href|src|endpoint|remote|external|network|fetch|host|origin|cdn)$/i;
const NETWORK_VALUE = /^(https?:)?\/\/|^(data|javascript|file|blob):|<script\b/i;
const SCRIPT_VALUE = /(<\/?script\b|javascript:|\beval\s*\(|\bnew\s+Function\b)/i;

export type IsolatedAnimationValidation =
  | { ok: true; spec: IsolatedAnimationSpec }
  | { ok: false; code: "ANIMATION_SCRIPT_REJECTED" | "ANIMATION_EXTERNAL_RESOURCE_REJECTED" | "ANIMATION_PARAM_INVALID"; reason: string };

/** 校验声明式动效输入：拒绝任意脚本与网络资源，资产只允许工作区相对路径。 */
export function validateIsolatedAnimationSpec(raw: unknown): IsolatedAnimationValidation {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, code: "ANIMATION_PARAM_INVALID", reason: "动效输入必须是对象" };
  const record = raw as Record<string, unknown>;
  const visit = (value: unknown, path: string): IsolatedAnimationValidation | undefined => {
    if (typeof value === "string") {
      if (SCRIPT_VALUE.test(value)) return { ok: false, code: "ANIMATION_SCRIPT_REJECTED", reason: `动效输入包含可执行脚本：${path}` };
      if (NETWORK_VALUE.test(value.trim())) return { ok: false, code: "ANIMATION_EXTERNAL_RESOURCE_REJECTED", reason: `动效输入引用外部网络资源：${path}` };
      return undefined;
    }
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) {
        const rejected = visit(item, `${path}[${index}]`);
        if (rejected) return rejected;
      }
      return undefined;
    }
    if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        const childPath = path ? `${path}.${key}` : key;
        if (SCRIPT_FIELD.test(key)) return { ok: false, code: "ANIMATION_SCRIPT_REJECTED", reason: `动效输入包含脚本字段：${childPath}` };
        if (NETWORK_FIELD.test(key)) return { ok: false, code: "ANIMATION_EXTERNAL_RESOURCE_REJECTED", reason: `动效输入包含网络资源字段：${childPath}` };
        const rejected = visit(item, childPath);
        if (rejected) return rejected;
      }
      return undefined;
    }
    return undefined;
  };
  // 顶层脚本/网络字段也拒绝；冻结参数里禁止任何脚本或 URL。
  for (const key of Object.keys(record)) {
    if (SCRIPT_FIELD.test(key)) return { ok: false, code: "ANIMATION_SCRIPT_REJECTED", reason: `动效输入包含脚本字段：${key}` };
    if (NETWORK_FIELD.test(key)) return { ok: false, code: "ANIMATION_EXTERNAL_RESOURCE_REJECTED", reason: `动效输入包含网络资源字段：${key}` };
  }
  const width = record.width;
  const height = record.height;
  const fps = record.fps;
  const durationSeconds = record.durationSeconds;
  if (!Number.isSafeInteger(width) || (width as number) <= 0 || (width as number) > 8192 || !Number.isSafeInteger(height) || (height as number) <= 0 || (height as number) > 8192) {
    return { ok: false, code: "ANIMATION_PARAM_INVALID", reason: "动效宽高必须是 1–8192 的整数" };
  }
  if (typeof fps !== "number" || !Number.isFinite(fps) || fps <= 0 || fps > 240) return { ok: false, code: "ANIMATION_PARAM_INVALID", reason: "动效帧率必须在 (0,240]" };
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 3600) return { ok: false, code: "ANIMATION_PARAM_INVALID", reason: "动效时长必须在 (0,3600] 秒" };
  const parameters = record.parameters;
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return { ok: false, code: "ANIMATION_PARAM_INVALID", reason: "动效参数必须是冻结标量对象" };
  for (const [key, value] of Object.entries(parameters as Record<string, unknown>)) {
    if (SCRIPT_FIELD.test(key)) return { ok: false, code: "ANIMATION_SCRIPT_REJECTED", reason: `动效参数包含脚本字段：parameters.${key}` };
    if (NETWORK_FIELD.test(key)) return { ok: false, code: "ANIMATION_EXTERNAL_RESOURCE_REJECTED", reason: `动效参数包含网络资源字段：parameters.${key}` };
    if (!["string", "number", "boolean"].includes(typeof value)) return { ok: false, code: "ANIMATION_PARAM_INVALID", reason: `动效参数 ${key} 必须是标量` };
    const rejected = visit(value, `parameters.${key}`);
    if (rejected) return rejected;
  }
  const assets = record.assets;
  if (assets !== undefined && (!Array.isArray(assets) || assets.some(item => typeof item !== "string"))) return { ok: false, code: "ANIMATION_PARAM_INVALID", reason: "动效资产清单必须是工作区相对路径数组" };
  for (const asset of (assets ?? []) as string[]) {
    const normalized = asset.replaceAll("\\", "/");
    if (!normalized || isAbsolute(asset) || /^[a-z][a-z\d+.-]*:/i.test(asset) || normalized.split("/").some(part => part === "..") || NETWORK_VALUE.test(normalized.trim())) {
      return { ok: false, code: "ANIMATION_EXTERNAL_RESOURCE_REJECTED", reason: `动效资产必须是工作区相对路径：${asset}` };
    }
    const rejected = visit(asset, "assets");
    if (rejected) return rejected;
  }
  return {
    ok: true,
    spec: {
      width: width as number,
      height: height as number,
      fps: fps as number,
      durationSeconds: durationSeconds as number,
      parameters: { ...(parameters as Record<string, string | number | boolean>) },
      ...(assets ? { assets: [...(assets as string[])] } : {}),
    },
  };
}

/** 为声明式动效选择隔离后端（不落到可执行脚本或外部运行时）。 */
export async function selectIsolatedAnimationBackend(): Promise<RenderBackendSelection> {
  return selectRenderBackend({
    capabilities: { animatedTransform: true, textAsVector: true },
    preferredId: ISOLATED_ANIMATION_BACKEND_ID,
    candidates: [isolatedAnimationBackend],
  });
}

/** 按冻结参数渲染声明式动效帧（确定性、无外链、无脚本）：同一帧两次像素摘要相同。 */
export async function renderIsolatedAnimationFrames(input: { spec: IsolatedAnimationSpec; requests: readonly { frameIndex: number }[] }): Promise<RenderJobResult & { backendId: string }> {
  const validated = validateIsolatedAnimationSpec(input.spec);
  if (!validated.ok) throw Object.assign(new Error(validated.reason), { code: validated.code });
  const job = await renderFrameJob({
    fps: validated.spec.fps,
    durationSeconds: validated.spec.durationSeconds,
    requests: input.requests,
    width: validated.spec.width,
    height: validated.spec.height,
  });
  return { ...job, backendId: ISOLATED_ANIMATION_BACKEND_ID };
}

/** 导入已烘焙/离线制作的动效资产：产物只是普通素材文件，动效后端禁用后仍可读可播放。 */
export async function importIsolatedAnimationAsset(cwd: string, relativePath: string, options: { backendEnabled?: boolean } = {}): Promise<{ readable: boolean; pluginsRequired: 0; backendEnabled: boolean; path: string; sha256: string; byteLength: number }> {
  const normalized = relativePath.replaceAll("\\", "/");
  if (!normalized || isAbsolute(relativePath) || /^[a-z][a-z\d+.-]*:/i.test(relativePath) || normalized.split("/").some(part => part === "..")) {
    throw Object.assign(new Error(`导入动效资产必须是工作区相对路径：${relativePath}`), { code: "ANIMATION_ASSET_PATH" });
  }
  const root = resolve(cwd);
  const absolute = resolve(root, normalized);
  const rel = relative(root, absolute);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw Object.assign(new Error(`导入动效资产越出工作区：${relativePath}`), { code: "ANIMATION_ASSET_PATH" });
  const bytes = await readFile(absolute);
  return {
    readable: bytes.length > 0,
    pluginsRequired: 0,
    backendEnabled: options.backendEnabled === true,
    path: normalized,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.length,
  };
}
