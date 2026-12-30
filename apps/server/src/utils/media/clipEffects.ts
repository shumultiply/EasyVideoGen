// ACT: 时间轴效果 → FFmpeg 滤镜映射。
// 效果 id 与参数定义来自 nodeShared 注册表；本文件只维护“某个效果在 FFmpeg 里怎么实现”，
// timelineExport 负责把返回的滤镜串接到片段的视频/音频链上。
import { join } from "node:path";
import {
  findTimelineEffect,
  normalizeTimelineEffectParams,
  type TimelineClip,
  type TimelineEffectParams,
} from "@easyvideogen/node-shared/timeline";
import { t } from "@/lib/i18n";

/** 效果映射产生的警告；结构与 TimelineExportWarning 兼容，避免两处类型互相依赖。 */
export interface ClipEffectWarning {
  code: string;
  message: string;
  clipId?: string;
}

function numberParam(params: TimelineEffectParams, key: string): number {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function textParam(params: TimelineEffectParams, key: string): string {
  const value = params[key];
  return typeof value === "string" ? value : "";
}

function ffmpegNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

/** 滤镜参数里的单引号路径转义：反斜杠、冒号、单引号都要转义，文件名才能原样传给 FFmpeg。 */
function escapeFilterPath(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll(":", "\\:").replaceAll("'", "\\'");
}

/** 复古效果使用的 sepia 混色矩阵；按强度与原图单位矩阵线性插值。 */
const sepiaMatrix = {
  rr: 0.393, rg: 0.769, rb: 0.189,
  gr: 0.349, gg: 0.686, gb: 0.168,
  br: 0.272, bg: 0.534, bb: 0.131,
} as const;

/** 按强度把单位矩阵与 sepia 矩阵插值，得到 colorchannelmixer 滤镜串。 */
function sepiaMixFilter(amount: number): string {
  const mix = (identity: number, sepia: number) => ffmpegNumber(identity * (1 - amount) + sepia * amount);
  const pairs = [
    `rr=${mix(1, sepiaMatrix.rr)}`,
    `rg=${mix(0, sepiaMatrix.rg)}`,
    `rb=${mix(0, sepiaMatrix.rb)}`,
    `gr=${mix(0, sepiaMatrix.gr)}`,
    `gg=${mix(1, sepiaMatrix.gg)}`,
    `gb=${mix(0, sepiaMatrix.gb)}`,
    `br=${mix(0, sepiaMatrix.br)}`,
    `bg=${mix(0, sepiaMatrix.bg)}`,
    `bb=${mix(1, sepiaMatrix.bb)}`,
  ];
  return `colorchannelmixer=${pairs.join(":")}`;
}

/** 万花筒 pattern 选项到滤镜数字编号的映射。 */
const kaleidoscopePatterns: Record<string, number> = { mirror: 0, rotate: 1, tile: 2 };

/** 单个效果实例的上下文：给需要独立标签名的多输入滤镜（分屏）生成不冲突的标签，并携带工作区根目录与 warning 收集器。 */
export interface ClipEffectFilterContext {
  clipId?: string;
  instanceId?: string;
  /** 工作区根目录绝对路径；LUT 用它把效果参数里的工作区相对路径解析成绝对路径。 */
  workspaceRoot?: string;
  /** builder 产生的警告（例如 LUT 缺少工作区根目录）；由调用方统一追加。 */
  warnings?: ClipEffectWarning[];
}

/**
 * 生成滤镜内部标签：标签必须全局唯一，同一时间轴上不同片段/效果实例的 id 唯一，
 * 因此按两者拼接并替换掉非字母数字字符。前缀固定小写字母，保证标签合法。
 */
function effectFilterLabel(prefix: string, context?: ClipEffectFilterContext): string {
  const raw = `${context?.clipId ?? ""}_${context?.instanceId ?? ""}`;
  return `${prefix}${raw.replace(/[^0-9a-zA-Z]/g, "_")}`;
}

type FilterBuilder = (params: TimelineEffectParams, context?: ClipEffectFilterContext) => string | undefined;

/** 片段效果导出能力；缺省按可用处理，由 FFmpeg 渲染失败兜底。 */
export interface ClipEffectCapabilities {
  /** 自写万花筒构图依赖 geq 与 format；缺任一项时跳过并给出中文提示。 */
  geq?: boolean;
  format?: boolean;
  /** 旧调用方按原生 kaleidoscope 探测的结果；未声明 geq/format 时 false 仍视为整链不可用。 */
  kaleidoscope?: boolean;
}

/** 万花筒实际由 format=rgb24 + geq 折叠实现，按构图滤镜的真实能力判断是否可用。 */
function kaleidoscopeChainAvailable(capabilities: ClipEffectCapabilities | undefined) {
  if (!capabilities) return true;
  if (capabilities.geq === false || capabilities.format === false) return false;
  if (capabilities.geq === undefined && capabilities.format === undefined && capabilities.kaleidoscope === false) return false;
  return true;
}

/** 片段视频滤镜的导出选项：滤镜能力与需要读取工作区文件的效果（LUT）用的根目录。 */
export interface ClipEffectVideoFilterOptions {
  capabilities?: ClipEffectCapabilities;
  /** 工作区根目录绝对路径；缺省时 LUT 无法解析相对路径，会跳过并给 warning。 */
  workspaceRoot?: string;
}

/** ACT: 第三参同时接受旧的 capabilities 直传写法，既有调用方不改也能继续工作。 */
function resolveVideoFilterOptions(
  options?: ClipEffectVideoFilterOptions | ClipEffectCapabilities,
): ClipEffectVideoFilterOptions {
  if (!options) return {};
  return "capabilities" in options || "workspaceRoot" in options
    ? options as ClipEffectVideoFilterOptions
    : { capabilities: options as ClipEffectCapabilities };
}

const videoFilterBuilders: Record<string, FilterBuilder> = {
  brightness: params => {
    const amount = numberParam(params, "amount");
    return Math.abs(amount) < 0.001 ? undefined : `eq=brightness=${ffmpegNumber(amount)}`;
  },
  contrast: params => {
    const amount = numberParam(params, "amount");
    return Math.abs(amount - 1) < 0.001 ? undefined : `eq=contrast=${ffmpegNumber(amount)}`;
  },
  saturation: params => {
    const amount = numberParam(params, "amount");
    return Math.abs(amount - 1) < 0.001 ? undefined : `eq=saturation=${ffmpegNumber(amount)}`;
  },
  vignette: params => {
    const amount = numberParam(params, "amount");
    if (amount <= 0) return undefined;
    // ACT: vignette 的 angle 越大暗角越强；强度 0..1 映射到 0.2..1.4 弧度，避开默认 PI/5 的固定观感。
    return `vignette=angle=${ffmpegNumber(0.2 + amount * 1.2)}`;
  },
  grayscale: params => {
    const amount = numberParam(params, "amount");
    if (amount <= 0) return undefined;
    return `hue=s=${ffmpegNumber(1 - amount)}`;
  },
  vintage: params => {
    const amount = numberParam(params, "amount");
    return amount <= 0 ? undefined : sepiaMixFilter(amount);
  },
  invert: () => "negate",
  temperature: params => {
    const amount = numberParam(params, "amount");
    if (Math.abs(amount) < 0.001) return undefined;
    const shift = amount * 0.4;
    return `colorbalance=rs=${ffmpegNumber(shift)}:bs=${ffmpegNumber(-shift)}`;
  },
  blur: params => {
    const radius = numberParam(params, "radius");
    return radius <= 0 ? undefined : `gblur=sigma=${ffmpegNumber(radius)}`;
  },
  mosaic: params => {
    const block = Math.max(2, Math.round(numberParam(params, "size")));
    // ACT: 先把宽高裁成块大小整数倍，再降采样 + 最近邻放大，保证还原后的尺寸与裁切后一致。
    return [
      `scale=w='max(2,trunc(iw/${block})*${block})':h='max(2,trunc(ih/${block})*${block})'`,
      `scale=w='iw/${block}':h='ih/${block}':flags=neighbor`,
      `scale=w='iw*${block}':h='ih*${block}':flags=neighbor`,
    ].join(",");
  },
  mirror: params => textParam(params, "axis") === "vertical" ? "vflip" : "hflip",
  grain: params => {
    const strength = Math.round(numberParam(params, "strength"));
    return strength <= 0 ? undefined : `noise=alls=${Math.min(100, strength)}:allf=t+u`;
  },
  scanlines: params => {
    const spacing = Math.max(2, Math.round(numberParam(params, "spacing")));
    return `drawgrid=w=iw:h=${spacing}:t=1:c=black@0.35`;
  },
  glitch: params => {
    const amount = numberParam(params, "amount");
    if (amount <= 0) return undefined;
    const strength = Math.max(3, Math.round(3 + amount * 25));
    const shift = Math.max(1, Math.round(1 + amount * 5));
    return `noise=alls=${strength}:allf=t+u,chromashift=cbh=${shift}:crh=${-shift}`;
  },
  strobe: params => {
    const frequency = Math.max(1, numberParam(params, "frequency"));
    return `eq=brightness='0.25*sin(2*PI*${ffmpegNumber(frequency)}*t)':eval=frame`;
  },
  chromatic: params => {
    const offset = Math.round(numberParam(params, "offset"));
    return offset <= 0 ? undefined : `chromashift=cbh=${offset}:crh=${-offset}`;
  },
  colorBalance: params => {
    const shadows = numberParam(params, "shadows");
    const midtones = numberParam(params, "midtones");
    const highlights = numberParam(params, "highlights");
    if (Math.abs(shadows) < 0.001 && Math.abs(midtones) < 0.001 && Math.abs(highlights) < 0.001) return undefined;
    // ACT: 单个参数表示该明暗段的冷暖偏移：红通道加、蓝通道减，绿通道保持不动。
    return `colorbalance=rs=${ffmpegNumber(shadows)}:gs=0:bs=${ffmpegNumber(-shadows)}:rm=${ffmpegNumber(midtones)}:gm=0:bm=${ffmpegNumber(-midtones)}:rh=${ffmpegNumber(highlights)}:gh=0:bh=${ffmpegNumber(-highlights)}`;
  },
  vibrance: params => {
    const intensity = numberParam(params, "amount");
    return Math.abs(intensity) < 0.001 ? undefined : `vibrance=intensity=${ffmpegNumber(intensity)}`;
  },
  sharpen: params => {
    const amount = numberParam(params, "amount");
    return amount <= 0 ? undefined : `unsharp=5:5:${ffmpegNumber(amount * 2)}`;
  },
  exposure: params => {
    const stops = numberParam(params, "stops");
    // ACT: eq brightness 是加性偏移，按曝光每档 0.1 近似（-2EV → -0.2，+2EV → +0.2）。
    return Math.abs(stops) < 0.001 ? undefined : `eq=brightness=${ffmpegNumber(stops * 0.1)}`;
  },
  liftGammaGain: params => {
    const lift = numberParam(params, "lift");
    const gamma = numberParam(params, "gamma");
    const gain = numberParam(params, "gain");
    const levels: string[] = [];
    // ACT: lift/gamma/gain 用 colorlevels 近似：lift 正向抬输出黑位、负向压输入黑位；gain 正向压输入白位、
    // 负向压输出白位；伽马没有对应色阶参数，改接 eq=gamma=1+gamma。
    if (lift > 0.001) levels.push(`romin=${ffmpegNumber(lift)}`, `gomin=${ffmpegNumber(lift)}`, `bomin=${ffmpegNumber(lift)}`);
    if (lift < -0.001) levels.push(`rimin=${ffmpegNumber(-lift)}`, `gimin=${ffmpegNumber(-lift)}`, `bimin=${ffmpegNumber(-lift)}`);
    if (gain > 0.001) levels.push(`rimax=${ffmpegNumber(1 - gain)}`, `gimax=${ffmpegNumber(1 - gain)}`, `bimax=${ffmpegNumber(1 - gain)}`);
    if (gain < -0.001) levels.push(`romax=${ffmpegNumber(1 + gain)}`, `gomax=${ffmpegNumber(1 + gain)}`, `bomax=${ffmpegNumber(1 + gain)}`);
    const filters: string[] = [];
    if (levels.length) filters.push(`colorlevels=${levels.join(":")}`);
    if (Math.abs(gamma) >= 0.001) filters.push(`eq=gamma=${ffmpegNumber(1 + gamma)}`);
    return filters.length ? filters.join(",") : undefined;
  },
  contrastEnhance: params => {
    const contrast = numberParam(params, "contrast");
    const saturation = numberParam(params, "saturation");
    const gamma = numberParam(params, "gamma");
    if (Math.abs(contrast - 1) < 0.001 && Math.abs(saturation - 1) < 0.001 && Math.abs(gamma - 1) < 0.001) return undefined;
    return `eq=contrast=${ffmpegNumber(contrast)}:saturation=${ffmpegNumber(saturation)}:gamma=${ffmpegNumber(gamma)}`;
  },
  shake: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    // ACT: FFmpeg 没有抖动滤镜；裁掉偶数边距后在边距内做正弦平移，再放大回原尺寸，
    // 相当于让画面在固定画框内晃动，幅度由强度决定、频率由 Hz 决定。
    const margin = 2 * Math.max(1, Math.round(strength * 4));
    const amplitude = margin / 2;
    const frequency = Math.max(1, numberParam(params, "frequency"));
    return [
      `crop=w='iw-${margin * 2}':h='ih-${margin * 2}':x='${margin}+${amplitude}*sin(2*PI*${ffmpegNumber(frequency)}*t)':y='${margin}+${amplitude}*cos(2*PI*${ffmpegNumber(frequency)}*t)'`,
      `scale=w='iw+${margin * 2}':h='ih+${margin * 2}'`,
    ].join(",");
  },
  flash: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    // ACT: 次数决定总脉冲数量：每次亮 duration 秒、间隔 duration 秒，播完 times 次后回到原亮度。
    const times = Math.max(1, Math.round(numberParam(params, "times")));
    const duration = Math.max(0.02, numberParam(params, "duration"));
    const period = duration * 2;
    const total = times * period;
    return `eq=brightness='if(lt(t,${ffmpegNumber(total)}),${ffmpegNumber(strength)}*gt(${ffmpegNumber(duration)},mod(t,${ffmpegNumber(period)})),0)':eval=frame`;
  },
  rgbFlash: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    // ACT: chromashift 的参数是整数，闪烁靠 enable 时间线开关：半个周期开启错位、半个周期关闭。
    const offset = Math.max(1, Math.round(strength * 12));
    const period = 1 / Math.max(1, numberParam(params, "frequency"));
    return `chromashift=cbh=${offset}:crh=${-offset}:enable='lt(mod(t,${ffmpegNumber(period)}),${ffmpegNumber(period / 2)})'`;
  },
  vhs: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    const shift = Math.max(1, Math.round(2 + strength * 8));
    const noise = Math.max(4, Math.round(8 + strength * 32));
    const lineHeight = Math.max(2, Math.round(8 - strength * 5));
    return `chromashift=cbh=${shift}:crh=${-shift},noise=alls=${noise}:allf=t+u,drawgrid=w=iw:h=${lineHeight}:t=1:c=black@0.35`;
  },
  crt: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    // ACT: 负 k1/k2 近似 CRT 的桶形畸变；扫描线用 drawgrid，再补一点对比度与饱和度。
    const k1 = -(0.08 + strength * 0.22);
    const k2 = -(strength * 0.08);
    const lineHeight = Math.max(2, Math.round(6 - strength * 3));
    return [
      `lenscorrection=k1=${ffmpegNumber(k1)}:k2=${ffmpegNumber(k2)}:i=bilinear`,
      `drawgrid=w=iw:h=${lineHeight}:t=1:c=black@0.35`,
      "eq=contrast=1.08:saturation=1.1",
    ].join(",");
  },
  oldFilm: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    const noise = Math.max(4, Math.round(6 + strength * 16));
    const angle = 0.2 + strength;
    const flickerAmplitude = strength * 0.06;
    return [
      sepiaMixFilter(strength),
      `noise=alls=${noise}:allf=t+u`,
      `vignette=angle=${ffmpegNumber(angle)}`,
      `eq=brightness='${ffmpegNumber(flickerAmplitude)}*sin(2*PI*4*t)':eval=frame`,
    ].join(",");
  },
  kaleidoscope: params => {
    const slices = Math.min(32, Math.round(numberParam(params, "slices")));
    if (slices <= 1) return undefined;
    // ACT: 标准 FFmpeg 构建不一定带 kaleidoscope 滤镜；这里用 geq 按切片数自写镜像折叠，任何构建都能真实出画。
    // pattern：mirror 双向折叠、rotate 仅横向重复、tile 仅纵向重复。
    const pattern = kaleidoscopePatterns[textParam(params, "pattern")] ?? kaleidoscopePatterns.mirror!;
    const wedge = ffmpegNumber(2 / slices);
    const halfWedge = ffmpegNumber(1 / slices);
    // ACT: geq 表达式里函数参数逗号必须转义；坐标按输出像素与画面宽高计算。
    const folded = (axis: "X" | "Y") => `abs(mod(${axis}\\,${wedge}*${axis === "X" ? "W" : "H"})-${halfWedge}*${axis === "X" ? "W" : "H"})*${slices}`;
    const xExpr = pattern === 1 ? "X" : folded("X");
    const yExpr = pattern === 2 ? "Y" : folded("Y");
    return `format=rgb24,geq=r='r(${xExpr}\\,${yExpr})':g='g(${xExpr}\\,${yExpr})':b='b(${xExpr}\\,${yExpr})'`;
  },
  splitScreen: (params, context) => {
    const ratio = numberParam(params, "ratio");
    // ACT: 比例 0.5 时两段各自缩回原尺寸并排，结果与原画面一致，按“无操作”不产出滤镜。
    if (Math.abs(ratio - 0.5) < 0.001) return undefined;
    const horizontal = textParam(params, "direction") !== "vertical";
    const ratioText = ffmpegNumber(ratio);
    const firstScale = ffmpegNumber(0.5 / ratio);
    const secondScale = ffmpegNumber(0.5 / (1 - ratio));
    const label = effectFilterLabel("ss", context);
    // ACT: hstack/vstack 需要独立标签，标签按片段 id + 效果实例 id 生成，保证同一 filter_complex 内不冲突。
    const firstCrop = horizontal
      ? `crop=w='trunc(iw*${ratioText})':h=ih:x=0:y=0,scale=w='round(iw*${firstScale})':h=ih`
      : `crop=w=iw:h='trunc(ih*${ratioText})':x=0:y=0,scale=w=iw:h='round(ih*${firstScale})'`;
    const secondCrop = horizontal
      ? `crop=w='iw-trunc(iw*${ratioText})':h=ih:x='trunc(iw*${ratioText})':y=0,scale=w='round(iw*${secondScale})':h=ih`
      : `crop=w=iw:h='ih-trunc(ih*${ratioText})':x=0:y='trunc(ih*${ratioText})',scale=w=iw:h='round(ih*${secondScale})'`;
    const stack = horizontal ? "hstack=inputs=2" : "vstack=inputs=2";
    return `format=rgba,split=2[${label}a][${label}b];[${label}a]${firstCrop}[${label}l];[${label}b]${secondCrop}[${label}r];[${label}l][${label}r]${stack}`;
  },
  impact: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    // ACT: FFmpeg 没有可逐帧取值的缩放入口；冲击波按“固定推近 + 起幅对比度脉冲”近似。
    const margin = 2 * Math.max(1, Math.round(strength * 8));
    return [
      `crop=w='iw-${margin * 2}':h='ih-${margin * 2}':x=${margin}:y=${margin}`,
      `scale=w='iw+${margin * 2}':h='ih+${margin * 2}'`,
      `eq=contrast='1+${ffmpegNumber(strength * 0.8)}*exp(-6*t)':eval=frame`,
    ].join(",");
  },
  flicker: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    // ACT: random(0) 每帧返回 0..1 的伪随机值，转换成 -0.5..0.5 的亮度抖动。
    return `eq=brightness='${ffmpegNumber(strength * 0.3)}*(random(0)-0.5)':eval=frame`;
  },
  beatPulse: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    // ACT: 按 BPM 换算节拍周期，每个节拍只亮 1/4 周期，和正弦明暗的 strobe 区分开。
    const period = 60 / Math.max(40, numberParam(params, "bpm"));
    const duty = period * 0.25;
    return `eq=brightness='${ffmpegNumber(strength * 0.5)}*gt(${ffmpegNumber(duty)},mod(t,${ffmpegNumber(period)}))':eval=frame`;
  },
  curvePreset: params => {
    const preset = textParam(params, "preset");
    const curves: Record<string, string> = {
      cinematic: "0/0.02 0.25/0.18 0.75/0.85 1/1",
      highContrast: "0/0 0.25/0.13 0.75/0.9 1/1",
      soft: "0/0.06 0.5/0.5 1/0.94",
    };
    const points = curves[preset];
    return points ? `curves=all='${points}'` : undefined;
  },
  lut: (params, context) => {
    const file = textParam(params, "file");
    if (!file) return undefined;
    if (!context?.workspaceRoot) {
      context?.warnings?.push({
        code: "lut-workspace-missing",
        message: t`LUT 需要工作区根目录，已跳过`,
        ...(context.clipId ? { clipId: context.clipId } : {}),
      });
      return undefined;
    }
    // ACT: lut3d 的 file 参数是单引号包裹的滤镜参数，绝对路径必须按滤镜规则转义；.cube 默认用三线性插值。
    return `lut3d=file='${escapeFilterPath(join(context.workspaceRoot, file))}':interp=trilinear`;
  },
};

/**
 * 线性声像滤镜：先把左右声道折叠成同一路，再分别乘左右增益；-1 只剩左路、1 只剩右路。
 * 轨道声像与片段效果「声像」共用同一公式，预览侧按等功率声像近似。
 */
export function audioPanFilter(pan: number): string | undefined {
  if (Math.abs(pan) < 0.001) return undefined;
  const left = (1 - pan) / 2;
  const right = (1 + pan) / 2;
  return `pan=stereo|c0=${ffmpegNumber(left)}*c0+${ffmpegNumber(left)}*c1|c1=${ffmpegNumber(right)}*c0+${ffmpegNumber(right)}*c1`;
}

const audioFilterBuilders: Record<string, FilterBuilder> = {
  gain: params => {
    const gain = numberParam(params, "gain");
    return Math.abs(gain) < 0.001 ? undefined : `volume=${ffmpegNumber(10 ** (gain / 20))}`;
  },
  noiseReduction: params => {
    const strength = numberParam(params, "strength");
    if (strength <= 0) return undefined;
    // ACT: afftdn 的 nr 是降噪量（dB）；强度 0..1 线性映射到 0..40dB，不贴近上限 97 的过度削噪。
    return `afftdn=nr=${ffmpegNumber(strength * 40)}`;
  },
  highPass: params => {
    const frequency = numberParam(params, "frequency");
    // ACT: 20Hz 在可听下限，视作不启用，避免添加效果立刻改变音色。
    return frequency <= 20 ? undefined : `highpass=f=${ffmpegNumber(frequency)}`;
  },
  lowPass: params => {
    const frequency = numberParam(params, "frequency");
    // ACT: 20000Hz 覆盖可听上限，视作不启用；低通只在用户把截止频率调低后生效。
    return frequency >= 20000 ? undefined : `lowpass=f=${ffmpegNumber(frequency)}`;
  },
  compressor: params => {
    const threshold = numberParam(params, "threshold");
    const ratio = numberParam(params, "ratio");
    // ACT: 阈值 0dB 或压缩比 1 都是无变化；两者都调开才产生 acompressor。
    if (threshold >= 0 || ratio <= 1) return undefined;
    // ACT: acompressor 的 threshold 是线性幅度而非 dB；按滤镜下限 -60dB 夹到 0.001。
    const amplitude = Math.max(0.001, 10 ** (threshold / 20));
    return `acompressor=threshold=${ffmpegNumber(amplitude)}:ratio=${ffmpegNumber(ratio)}`;
  },
  pan: params => audioPanFilter(numberParam(params, "pan")),
  eq: params => {
    // ACT: 低频/高频用 low shelf / high shelf（bass、treble），中频用单点 peaking equalizer，三者均缺省不产出。
    const bands: string[] = [];
    const low = numberParam(params, "lowGain");
    if (Math.abs(low) >= 0.001) bands.push(`bass=g=${ffmpegNumber(low)}:f=100`);
    const mid = numberParam(params, "midGain");
    if (Math.abs(mid) >= 0.001) bands.push(`equalizer=f=1000:t=q:w=1:g=${ffmpegNumber(mid)}`);
    const high = numberParam(params, "highGain");
    if (Math.abs(high) >= 0.001) bands.push(`treble=g=${ffmpegNumber(high)}:f=8000`);
    return bands.length ? bands.join(",") : undefined;
  },
};

function unsupportedWarning(warnings: ClipEffectWarning[], clip: TimelineClip, message: string): void {
  warnings.push({ code: "effect-unsupported", message, clipId: clip.id });
}

/**
 * 把片段的视频效果映射为 FFmpeg 视频滤镜串。
 * 未知 effectId 与没有滤镜实现的效果都会追加 `effect-unsupported` warning，不静默丢弃；
 * 音频效果不进入视频链（图片片段上的音频效果在此明确提示跳过）。
 * `options.capabilities` 用于提前跳过当前 FFmpeg 缺少的滤镜；缺省按可用处理，由渲染失败兜底。
 * `options.workspaceRoot` 是 LUT 等需要读取工作区文件的效果的工作区根目录。
 */
export function clipEffectVideoFilters(
  clip: TimelineClip,
  warnings: ClipEffectWarning[],
  options?: ClipEffectVideoFilterOptions | ClipEffectCapabilities,
): string[] {
  const resolved = resolveVideoFilterOptions(options);
  const filters: string[] = [];
  for (const instance of clip.effects ?? []) {
    if (instance.enabled === false) continue;
    const def = findTimelineEffect(instance.effectId);
    if (!def) {
      unsupportedWarning(warnings, clip, t`片段效果「${instance.effectId}」不受支持，已跳过`);
      continue;
    }
    if (def.scope === "audio") {
      if (clip.assetRef.kind === "image") {
        unsupportedWarning(warnings, clip, t`片段是图片，音频效果「${def.name}」已跳过`);
      }
      continue;
    }
    if (def.id === "kaleidoscope" && !kaleidoscopeChainAvailable(resolved.capabilities)) {
      unsupportedWarning(warnings, clip, t`当前 FFmpeg 不支持万花筒，效果「${def.name}」已跳过`);
      continue;
    }
    const builder = videoFilterBuilders[def.id];
    if (!builder) {
      unsupportedWarning(warnings, clip, t`效果「${def.name}」暂不支持导出，已跳过`);
      continue;
    }
    const filter = builder(normalizeTimelineEffectParams(def, instance.params), {
      clipId: clip.id,
      instanceId: instance.id,
      ...(resolved.workspaceRoot ? { workspaceRoot: resolved.workspaceRoot } : {}),
      warnings,
    });
    if (filter) filters.push(filter);
  }
  return filters;
}

/**
 * 把片段的音频效果映射为 FFmpeg 音频滤镜，输出顺序与 clip.effects 一致（效果栈顺序有意义）。
 * 未知 effectId 由视频链统一报 warning，这里只处理已知的音频效果，避免同一片段报两次。
 */
export function clipEffectAudioFilters(clip: TimelineClip, warnings: ClipEffectWarning[]): string[] {
  const filters: string[] = [];
  for (const instance of clip.effects ?? []) {
    if (instance.enabled === false) continue;
    const def = findTimelineEffect(instance.effectId);
    if (!def || def.scope !== "audio") continue;
    const builder = audioFilterBuilders[def.id];
    if (!builder) {
      unsupportedWarning(warnings, clip, t`效果「${def.name}」暂不支持导出，已跳过`);
      continue;
    }
    const filter = builder(normalizeTimelineEffectParams(def, instance.params));
    if (filter) filters.push(filter);
  }
  return filters;
}
