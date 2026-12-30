import { z } from "zod";
import { t } from "@/lib/i18n";
import type { TimelineExportPlan, TimelineExportWarning } from "./timelineExport";

/**
 * 交付编码预设：H.264 保持现有默认导出，HEVC/ProRes 按专业交付选择，HDR 只写色彩元数据或按需映射到 SDR。
 * 本文件只把编码描述映射为 ffmpeg 输出参数，不做 I/O；编码器与滤镜可用性由路由层探测后决定是否放行。
 */
const codecSchema = z.enum(["h264", "hevc", "prores"]);
const proresProfileSchema = z.enum(["proxy", "lt", "standard", "hq", "4444"]);
const colorPrimariesSchema = z.enum(["bt709", "bt2020"]);
const transferSchema = z.enum(["bt709", "pq", "hlg"]);
const matrixSchema = z.enum(["bt709", "bt2020nc"]);
const hdrModeSchema = z.enum(["passthrough", "tonemap", "colorspace"]);
const tonemapSchema = z.object({
  algorithm: z.enum(["hable", "mobius", "reinhard", "bt2390"]).optional(),
  /** 输入峰值亮度（nits）；缺省按 100 走 ffmpeg 官方 HDR→SDR 示例口径。 */
  peakNits: z.number().int().min(1).max(10000).optional(),
}).strict();

export const encodingFormatSchema = z.object({
  codec: codecSchema,
  proresProfile: proresProfileSchema.optional(),
  crf: z.number().int().min(0).max(51).optional(),
  bitrateKbps: z.number().int().min(100).max(200000).optional(),
  pixelFormat: z.string().regex(/^[a-z][a-z0-9]{0,31}$/).optional(),
  colorPrimaries: colorPrimariesSchema.optional(),
  transfer: transferSchema.optional(),
  matrix: matrixSchema.optional(),
  /** ACT: passthrough 只写 HDR 元数据（原行为），tonemap 在滤镜链末尾把 HDR 像素映射到 SDR。 */
  hdrMode: hdrModeSchema.optional(),
  /** 色调映射参数；只在 hdrMode 为 tonemap 时生效。 */
  tonemap: tonemapSchema.optional(),
}).strict()
  .refine(value => value.codec === "prores" || value.proresProfile === undefined, {
    message: "proresProfile 只适用于 ProRes 编码",
    path: ["proresProfile"],
  })
  .refine(value => value.codec !== "prores" || (value.crf === undefined && value.bitrateKbps === undefined), {
    message: "ProRes 按档位固定码率，不能同时指定 crf 或 bitrateKbps",
    path: ["crf"],
  })
  .refine(value => value.tonemap === undefined || value.hdrMode === "tonemap", {
    message: "tonemap 只用于 HDR 转 SDR；请把 hdrMode 设为 tonemap，或移除 tonemap 参数",
    path: ["tonemap"],
  })
  // ACT: 色调映射与显式色彩转换都输出固定 SDR（BT.709），同时指定 HDR 色彩标记会写出元数据与像素不一致的成片，入口直接拒绝。
  .refine(value => (value.hdrMode !== "tonemap" && value.hdrMode !== "colorspace")
    || (value.colorPrimaries !== "bt2020" && value.transfer !== "pq" && value.transfer !== "hlg" && value.matrix !== "bt2020nc"), {
    message: "映射或转换输出为 SDR（BT.709），不能同时指定 HDR 色彩标记；请移除 colorPrimaries/transfer/matrix 中的 HDR 值，或改用 hdrMode: passthrough 保留 HDR 元数据",
    path: ["hdrMode"],
  });

export type EncodingFormat = z.infer<typeof encodingFormatSchema>;

/** Apple ProRes 的 ffmpeg profile 序号。 */
const proresProfileNumbers = {
  proxy: 0,
  lt: 1,
  standard: 2,
  hq: 3,
  "4444": 4,
} as const;

const encoderByCodec = {
  h264: "libx264",
  hevc: "libx265",
  prores: "prores_ks",
} as const;

export function requiredEncoder(format: EncodingFormat): string {
  return encoderByCodec[format.codec];
}

/** 编码器缺失时的中文结论：说清缺什么、下一步怎么走；具体编码器名放技术细节，不直接怼给用户。 */
export function encodingUnavailableError(format: EncodingFormat): Error & { status: number; code: string; data: { code: string; encoder: string } } {
  const encoder = requiredEncoder(format);
  const label = format.codec === "prores" ? "ProRes" : format.codec === "hevc" ? "HEVC" : "H.264";
  return Object.assign(new Error(t`当前 FFmpeg 缺少 ${label} 编码器，无法按所选编码导出；请改用 H.264 导出，或在 FFmpeg 设置中安装完整版本后重试`), {
    status: 424,
    code: "ENCODER_UNAVAILABLE",
    data: { code: "ENCODER_UNAVAILABLE", encoder },
  });
}

/**
 * 色调映射/色彩转换的实际能力：zscale 与 tonemap 同时具备才走按峰值的映射链；
 * colorspace 只能做显式普通转换，不能满足映射算法。inputTransfer 与 tonemapAlgorithms 用于按实际输入和实现选链。
 */
export type TonemapCapabilities = {
  zscale?: boolean;
  tonemap?: boolean;
  colorspace?: boolean;
  /** 实际首段视觉输入的传递特性；已知时按实际输入（PQ/HLG）组装映射链。 */
  inputTransfer?: "pq" | "hlg";
  /** 探测到的 tonemap 滤镜支持算法；缺省表示未探测，不据此拦截。 */
  tonemapAlgorithms?: readonly string[];
};

export type TonemapResolution =
  | { kind: "mapping"; chain: string; algorithm: string; peakNits: number }
  | { kind: "conversion"; chain: string }
  | { kind: "unavailable"; missingFilters: string[]; unsupportedAlgorithm?: string };

const defaultTonemapAlgorithm = "hable";
const defaultPeakNits = 100;

/**
 * 预检与组装共用同一份滤镜组合判定：
 * - tonemap：只认 zscale + tonemap（且所选算法被该实现支持），缺一即不可用；
 * - colorspace：显式普通色彩转换，只换色彩空间，不宣称按峰值映射；
 * - 未传能力表（探测失败）时按可用处理，由 FFmpeg 报出可定位错误。
 */
export function resolveTonemapFormat(format: EncodingFormat, capabilities?: TonemapCapabilities): TonemapResolution {
  if (format.hdrMode === "colorspace") {
    if (capabilities && capabilities.colorspace === false) return { kind: "unavailable", missingFilters: ["colorspace"] };
    // ACT: 普通色彩转换保留为显式选项，只做 BT.2020→BT.709 空间转换，不按峰值做亮度映射。
    return { kind: "conversion", chain: "format=gbrpf32le,colorspace=all=bt709:iall=bt2020:fast=0" };
  }
  if (format.hdrMode !== "tonemap") return { kind: "unavailable", missingFilters: [] };
  const missing: string[] = [];
  if (capabilities?.zscale === false) missing.push("zscale");
  if (capabilities?.tonemap === false) missing.push("tonemap");
  if (capabilities && missing.length) return { kind: "unavailable", missingFilters: missing };
  const algorithm = format.tonemap?.algorithm ?? defaultTonemapAlgorithm;
  // ACT: 其他实现必须真正提供所选算法；能力表未列出该算法时明确阻断，不编译一个跑不通的命令。
  if (capabilities?.tonemapAlgorithms && !capabilities.tonemapAlgorithms.includes(algorithm)) {
    return { kind: "unavailable", missingFilters: [], unsupportedAlgorithm: algorithm };
  }
  const peakNits = format.tonemap?.peakNits ?? defaultPeakNits;
  const inputHint = capabilities?.inputTransfer === "pq"
    ? "tin=smpte2084:min=bt2020nc:pin=bt2020:rin=tv:"
    : capabilities?.inputTransfer === "hlg"
    ? "tin=arib-std-b67:min=bt2020nc:pin=bt2020:rin=tv:"
    : "";
  return {
    kind: "mapping",
    chain: `zscale=${inputHint}t=linear:npl=${peakNits},format=gbrpf32le,zscale=p=bt709,tonemap=${algorithm}:desat=0,zscale=t=bt709:m=bt709:r=tv`,
    algorithm,
    peakNits,
  };
}

/** 色调映射/转换能力缺失时的中文结论：说清缺什么能力、下一步怎么走；具体滤镜名放技术详情。 */
export function tonemapUnavailableError(
  missingFilters: readonly string[],
  unsupportedAlgorithm?: string,
): Error & { status: number; code: string; data: { code: string; missingFilters: string[]; unsupportedAlgorithm?: string } } {
  const message = unsupportedAlgorithm
    ? t`当前 FFmpeg 的色调映射实现不支持所选算法，无法按所选设置导出；请改用其他映射算法或普通 SDR 导出，或安装完整版 FFmpeg 后重试`
    : t`当前 FFmpeg 缺少 HDR 转 SDR 所需的色彩处理滤镜，无法按所选设置导出；请改用普通 SDR 导出，或安装完整版 FFmpeg 后重试`;
  return Object.assign(new Error(message), {
    status: 424,
    code: "TONEMAP_UNAVAILABLE",
    data: { code: "TONEMAP_UNAVAILABLE", missingFilters: [...missingFilters], ...(unsupportedAlgorithm ? { unsupportedAlgorithm } : {}) },
  });
}

/** 预检：与组装共用 resolveTonemapFormat；探测失败（能力表缺省）时按可用处理，让 FFmpeg 报可定位错误。 */
export function ensureTonemapCapabilities(format: EncodingFormat | undefined, capabilities: TonemapCapabilities | undefined) {
  if (!format || !capabilities || (format.hdrMode !== "tonemap" && format.hdrMode !== "colorspace")) return;
  const resolution = resolveTonemapFormat(format, capabilities);
  if (resolution.kind === "unavailable") throw tonemapUnavailableError(resolution.missingFilters, resolution.unsupportedAlgorithm);
}

function isTonemap(format: EncodingFormat) {
  return format.hdrMode === "tonemap";
}

function isColorConvert(format: EncodingFormat) {
  return format.hdrMode === "colorspace";
}

/** 只有保留 HDR 像素（passthrough）时才写 HDR 元数据；tonemap 与 colorspace 转换输出都是 SDR。 */
function isHdr(format: EncodingFormat) {
  return !isTonemap(format) && !isColorConvert(format) && (format.transfer === "pq" || format.transfer === "hlg");
}

/** ProRes 走 mov 容器，其余沿用现有 mp4。 */
export function encodingContainer(format: EncodingFormat | undefined): "mp4" | "mov" {
  return format?.codec === "prores" ? "mov" : "mp4";
}

function colorTrc(format: EncodingFormat) {
  return format.transfer === "pq" ? "smpte2084" : format.transfer === "hlg" ? "arib-std-b67" : format.transfer === "bt709" ? "bt709" : undefined;
}

function colorPrimariesName(format: EncodingFormat) {
  if (format.colorPrimaries) return format.colorPrimaries;
  return isHdr(format) ? "bt2020" : undefined;
}

function colorspaceName(format: EncodingFormat) {
  if (format.matrix) return format.matrix;
  return isHdr(format) ? "bt2020nc" : undefined;
}

export interface EncodingOutput {
  /** 视频编码参数；追加在现有输出参数之后，覆盖同名旧参数。 */
  videoArgs: string[];
  /** 音频编码参数；仅成片有音轨时追加。 */
  audioArgs: string[];
  /** 成片最终像素格式，同时替换滤镜链末尾的中间格式。 */
  pixelFormat: string;
  container: "mp4" | "mov";
  hdr: boolean;
}

/** HDR 元数据参数：passthrough 写 HDR 色彩信息，tonemap/colorspace 写 SDR（BT.709）标记；像素处理见 tonemapFilterChain。 */
function colorMetadataArgs(format: EncodingFormat): string[] {
  if (isTonemap(format) || isColorConvert(format)) return ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"];
  const primaries = colorPrimariesName(format);
  const trc = colorTrc(format);
  const colorspace = colorspaceName(format);
  return [
    ...(primaries ? ["-color_primaries", primaries] : []),
    ...(trc ? ["-color_trc", trc] : []),
    ...(colorspace ? ["-colorspace", colorspace] : []),
  ];
}

/**
 * HDR→SDR 滤镜链（插在最终 format 之前）：
 * - tonemap：线性光 → 浮点 → 按算法与峰值映射到 BT.709 → BT.709 TV range；
 * - colorspace：显式普通色彩转换，只换色彩空间，不按峰值映射。
 * 与最终 format=<pixelFormat>,setsar=1[v] 共同构成滤镜链尾，像素格式仍由编码预设决定。
 */
export function tonemapFilterChain(format: EncodingFormat, capabilities?: TonemapCapabilities): string | undefined {
  if (!isTonemap(format) && !isColorConvert(format)) return undefined;
  const resolution = resolveTonemapFormat(format, capabilities);
  return resolution.kind === "unavailable" ? undefined : resolution.chain;
}

export function buildEncodingOutput(format: EncodingFormat): EncodingOutput {
  const hdr = isHdr(format);
  // ACT: HDR 元数据配 8-bit 没有实际意义，未显式指定时默认 10-bit 4:2:0；显式 pixelFormat 优先。
  const defaultPixelFormat = format.codec === "prores"
    ? (format.proresProfile ?? "hq") === "4444" ? "yuva444p10le" : "yuv422p10le"
    : hdr ? "yuv420p10le" : "yuv420p";
  const pixelFormat = format.pixelFormat ?? defaultPixelFormat;
  const rateArgs = format.bitrateKbps !== undefined
    ? ["-b:v", `${format.bitrateKbps}k`]
    : ["-crf", String(format.crf ?? 20)];
  const videoArgs = format.codec === "prores"
    ? [
      "-c:v", "prores_ks",
      "-profile:v", String(proresProfileNumbers[format.proresProfile ?? "hq"]),
      "-pix_fmt", pixelFormat,
      ...colorMetadataArgs(format),
    ]
    : format.codec === "hevc"
    ? [
      "-c:v", "libx265",
      "-preset", "medium",
      ...rateArgs,
      "-pix_fmt", pixelFormat,
      "-tag:v", "hvc1",
      ...colorMetadataArgs(format),
    ]
    : [
      "-c:v", "libx264",
      "-preset", "medium",
      ...rateArgs,
      "-pix_fmt", pixelFormat,
      ...colorMetadataArgs(format),
    ];
  const audioArgs = format.codec === "prores" ? ["-c:a", "pcm_s24le"] : ["-c:a", "aac", "-b:a", "192k"];
  return { videoArgs, audioArgs, pixelFormat, container: encodingContainer(format), hdr };
}

export function encodingWarnings(format: EncodingFormat, resolution?: TonemapResolution): TimelineExportWarning[] {
  if (isTonemap(format)) {
    // ACT: 只有真正按峰值完成映射才发映射成功回执；缺能力或未映射时不冒充已映射。
    if (resolution && resolution.kind !== "mapping") return [];
    return [{
      code: "hdr-tonemap-sdr",
      message: t`已从 HDR 映射到 SDR（BT.709）；成片按 SDR 色彩标记写入，HDR 播放器不会按 HDR 显示。`,
    }];
  }
  if (isColorConvert(format)) {
    // ACT: 普通色彩转换明确说明未按峰值映射，避免把直转结果当成完成的 HDR 映射。
    if (resolution && resolution.kind !== "conversion") return [];
    return [{
      code: "hdr-colorspace-converted",
      message: t`已按普通色彩空间转换输出 SDR（BT.709），但没有按输入峰值做 HDR 亮度映射；高光可能截至或偏色。需要 HDR 映射时请安装含色调映射能力的 FFmpeg 后改用 HDR 映射导出。`,
    }];
  }
  if (!isHdr(format)) return [];
  const transfer = format.transfer === "hlg" ? "HLG" : "PQ";
  return [{
    code: "hdr-metadata",
    message: t`已写入 HDR 色彩元数据（BT.2020 / ${transfer}）；成片需要支持 HDR 的播放器与显示器才能正确显示，普通播放器可能偏色。`,
  }];
}

/** 输出参数里由编码预设接管的选项，重建时整体覆盖而不是叠加。 */
const encodingOptions = new Set(["-c:v", "-preset", "-crf", "-b:v", "-pix_fmt", "-tag:v", "-c:a", "-b:a"]);

function rewriteOutputOptions(base: readonly string[], output: EncodingOutput, hasAudio: boolean): string[] {
  const kept: string[] = [];
  for (let index = 0; index < base.length; index += 1) {
    const option = base[index]!;
    if (encodingOptions.has(option) && index + 1 < base.length) {
      index += 1;
      continue;
    }
    kept.push(option);
  }
  return [...kept, ...output.videoArgs, ...(hasAudio ? output.audioArgs : [])];
}

/**
 * 滤镜链末尾统一 format=yuv420p；ProRes/HDR 需要按目标像素格式保留 10-bit，否则编码前已降成 8-bit。
 * ACT: 视觉输入在 format=rgba 合成前就完成 HDR→SDR 映射/转换（否则 overlay 已把 10-bit HDR 降成 RGBA 而丢亮度）；
 * 合成后再用 setparams 强制输出 BT.709 色彩标记，末尾像素格式仍按目标编码决定。
 */
function rewriteFinalVideoChain(filter: string, pixelFormat: string, tonemapChain: string | undefined, sdrOutput: boolean): string {
  const colorTag = sdrOutput ? ",setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709" : "";
  const pattern = /([;\]])(format=yuv420p)(,setsar=1\[v\])/;
  if (tonemapChain && filter.includes("format=rgba")) {
    const layered = filter.replaceAll("format=rgba", `${tonemapChain},format=rgba`);
    if (!pattern.test(layered)) return layered;
    return layered.replace(pattern, (_match, prefix: string, _format: string, tail: string) => `${prefix}format=${pixelFormat}${colorTag}${tail}`);
  }
  const finalTail = `${tonemapChain ? `${tonemapChain},` : ""}format=${pixelFormat}${colorTag},setsar=1[v]`;
  if (!pattern.test(filter)) return filter;
  return filter.replace(pattern, (_match, prefix: string) => `${prefix}${finalTail}`);
}

/**
 * 把编码预设应用到已构建的导出计划：只替换视频/音频编码参数、容器由调用方决定输出扩展名。
 * 不传 format 时原样返回，保证默认导出逐字节不变。
 */
export function applyEncodingToPlan(plan: TimelineExportPlan, format: EncodingFormat | undefined, capabilities?: TonemapCapabilities): TimelineExportPlan {
  if (!format) return plan;
  const output = buildEncodingOutput(format);
  // ACT: 滤镜链与回执来自同一份判定；能力不足时不编出映射命令，也不发映射成功回执。
  const sdrOutput = isTonemap(format) || isColorConvert(format);
  const resolution = sdrOutput ? resolveTonemapFormat(format, capabilities) : undefined;
  const tonemapChain = resolution && resolution.kind !== "unavailable" ? resolution.chain : undefined;
  const calls = plan.calls.map(call => {
    if (call.method === "outputOptions") {
      return { ...call, args: [rewriteOutputOptions(call.args[0] as string[], output, plan.hasAudio)] };
    }
    if (call.method === "complexFilter") {
      return { ...call, args: [rewriteFinalVideoChain(call.args[0] as string, output.pixelFormat, tonemapChain, sdrOutput)] };
    }
    return call;
  });
  return { ...plan, calls, warnings: [...plan.warnings, ...encodingWarnings(format, resolution)] };
}
