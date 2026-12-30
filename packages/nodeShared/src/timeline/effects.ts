// ACT: 时间轴效果注册表单一导出：类目、参数定义与 Web 预览样式都由本文件提供。
// 服务端 FFmpeg 映射见 apps/server/src/utils/media/clipEffects.ts，两边只按 effect id 对齐，
// 不在 Web/命令层各维护一份效果清单。
import type {
  TimelineAssetKind,
  TimelineClipEffect,
  TimelineEffectParamValue,
  TimelineEffectParams,
  TimelineTrackKind,
} from "./types.ts";

export type TimelineEffectScope = "video" | "audio";

export type TimelineEffectCategory = "基础" | "颜色" | "模糊" | "风格" | "故障" | "音频";

export interface TimelineEffectParamOption {
  value: string;
  label: string;
}

/** 单个可调参数；`kind` 决定 Web 控件与导出映射读取的字段。`file` 是工作区相对路径字符串，不校验文件是否存在。 */
export interface TimelineEffectParam {
  key: string;
  label: string;
  kind: "number" | "select" | "boolean" | "file";
  default: TimelineEffectParamValue;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: TimelineEffectParamOption[];
  /** `file` 类型的最大字符数；缺省 4096。 */
  maxLength?: number;
}

export interface TimelineEffectDefinition {
  id: string;
  name: string;
  category: TimelineEffectCategory;
  description: string;
  scope: TimelineEffectScope;
  params: TimelineEffectParam[];
  tags?: string[];
  /** 片段预览的 CSS filter 片段；无法用 CSS 还原的效果省略。 */
  previewFilter?: (params: TimelineEffectParams) => string;
  /** 片段预览的 CSS transform 片段；目前只有镜像使用。 */
  previewTransform?: (params: TimelineEffectParams) => string;
  /**
   * 预览无法还原时给用户的一句说明（例如「预览不还原颗粒噪点，导出时叠加」）。
   * 有值时界面必须显示导出条件标识；省略表示预览与导出一致。
   */
  previewNote?: string;
}

export interface TimelineEffectCategoryInfo {
  id: TimelineEffectCategory;
  label: string;
}

/** 每个片段最多应用的效果实例数；校验、编辑命令与 Web 面板共用。 */
export const maxClipEffects = 8;

export const timelineEffectCategories: readonly TimelineEffectCategoryInfo[] = [
  { id: "基础", label: "基础" },
  { id: "颜色", label: "颜色" },
  { id: "模糊", label: "模糊" },
  { id: "风格", label: "风格" },
  { id: "故障", label: "故障" },
  { id: "音频", label: "音频" },
];

function numberParam(params: TimelineEffectParams, key: string): number {
  const value = params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function textParam(params: TimelineEffectParams, key: string): string {
  const value = params[key];
  return typeof value === "string" ? value : "";
}

/** CSS 数值最多保留三位小数，避免 1 + 0.30000000000000004 这类浮点尾巴进入样式。 */
function cssNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

const amount = (label: string, fallback: number, min: number, max: number): TimelineEffectParam => ({
  key: "amount",
  label,
  kind: "number",
  default: fallback,
  min,
  max,
  step: 0.01,
});

/** 0..1 的强度参数；默认 0 表示不改变画面。 */
const strengthParam = (label: string, fallback = 0): TimelineEffectParam => ({
  key: "strength",
  label,
  kind: "number",
  default: fallback,
  min: 0,
  max: 1,
  step: 0.01,
});

export const timelineEffectDefinitions: readonly TimelineEffectDefinition[] = [
  {
    id: "brightness",
    name: "亮度",
    category: "基础",
    description: "整体提亮或压暗画面。",
    scope: "video",
    params: [amount("亮度", 0, -1, 1)],
    tags: ["曝光", "提亮"],
    previewFilter: params => `brightness(${cssNumber(1 + numberParam(params, "amount"))})`,
  },
  {
    id: "contrast",
    name: "对比度",
    category: "基础",
    description: "拉开或压平明暗差异。",
    scope: "video",
    params: [amount("对比度", 1, 0, 2)],
    tags: ["层次"],
    previewFilter: params => `contrast(${cssNumber(numberParam(params, "amount"))})`,
  },
  {
    id: "saturation",
    name: "饱和度",
    category: "基础",
    description: "增强或降低画面的色彩浓度。",
    scope: "video",
    params: [amount("饱和度", 1, 0, 2)],
    tags: ["鲜艳", "灰"],
    previewFilter: params => `saturate(${cssNumber(numberParam(params, "amount"))})`,
  },
  {
    id: "vignette",
    name: "暗角",
    category: "基础",
    description: "压暗画面四周，把视线收到中心。",
    scope: "video",
    params: [amount("强度", 0.5, 0, 1)],
    tags: ["氛围"],
  },
  {
    id: "grayscale",
    name: "黑白",
    category: "颜色",
    description: "抽掉颜色，保留明暗层次。",
    scope: "video",
    params: [amount("强度", 1, 0, 1)],
    tags: ["去色", "单色"],
    previewFilter: params => `grayscale(${cssNumber(numberParam(params, "amount"))})`,
  },
  {
    id: "vintage",
    name: "复古",
    category: "颜色",
    description: "偏暖的旧胶片色调。",
    scope: "video",
    params: [amount("强度", 0.6, 0, 1)],
    tags: ["胶片", "怀旧"],
    previewFilter: params => `sepia(${cssNumber(numberParam(params, "amount"))})`,
  },
  {
    id: "invert",
    name: "反色",
    category: "颜色",
    description: "反转画面颜色，得到负片效果。",
    scope: "video",
    params: [],
    tags: ["负片"],
    previewFilter: () => "invert(1)",
  },
  {
    id: "temperature",
    name: "色温",
    category: "颜色",
    description: "向暖（正值）或冷（负值）偏移色温。",
    scope: "video",
    params: [amount("色温", 0, -1, 1)],
    tags: ["白平衡", "冷暖"],
    // ACT: CSS 没有白平衡，正向用 sepia 近似暖调，负向用 hue-rotate 近似冷调；导出按 colorbalance 精确映射。
    previewFilter: params => {
      const value = numberParam(params, "amount");
      return value >= 0 ? `sepia(${cssNumber(value)})` : `hue-rotate(${cssNumber(value * 30)}deg)`;
    },
  },
  {
    id: "blur",
    name: "高斯模糊",
    category: "模糊",
    description: "按半径柔化画面。",
    scope: "video",
    params: [{ key: "radius", label: "半径", kind: "number", default: 4, min: 0, max: 20, step: 0.5, unit: "px" }],
    tags: ["柔化", "虚化"],
    previewFilter: params => `blur(${cssNumber(numberParam(params, "radius"))}px)`,
  },
  {
    id: "mosaic",
    name: "马赛克",
    category: "模糊",
    description: "把画面拆成像素块。",
    scope: "video",
    params: [{ key: "size", label: "块大小", kind: "number", default: 12, min: 2, max: 60, step: 1, unit: "px" }],
    tags: ["像素化", "打码"],
    previewNote: "预览不还原像素块，导出时才生效",
  },
  {
    id: "mirror",
    name: "镜像",
    category: "风格",
    description: "水平或垂直翻转画面。",
    scope: "video",
    params: [{
      key: "axis",
      label: "方向",
      kind: "select",
      default: "horizontal",
      options: [{ value: "horizontal", label: "水平" }, { value: "vertical", label: "垂直" }],
    }],
    tags: ["翻转", "倒影"],
    previewTransform: params => textParam(params, "axis") === "vertical" ? "scaleY(-1)" : "scaleX(-1)",
  },
  {
    id: "grain",
    name: "胶片颗粒",
    category: "风格",
    description: "叠加细碎噪点，模拟胶片颗粒。",
    scope: "video",
    params: [{ key: "strength", label: "颗粒强度", kind: "number", default: 30, min: 0, max: 100, step: 1, unit: "%" }],
    tags: ["噪点", "胶片"],
    previewNote: "预览不还原颗粒噪点，导出时才叠加",
  },
  {
    id: "scanlines",
    name: "扫描线",
    category: "风格",
    description: "叠加等距横线，模拟 CRT 屏幕。",
    scope: "video",
    params: [{ key: "spacing", label: "行距", kind: "number", default: 4, min: 2, max: 20, step: 1, unit: "px" }],
    tags: ["CRT", "显像管"],
  },
  {
    id: "glitch",
    name: "故障",
    category: "故障",
    description: "噪点与色偏叠加，制造信号故障感。",
    scope: "video",
    params: [amount("强度", 0.5, 0, 1)],
    tags: ["故障艺术", "错位"],
    previewNote: "预览不还原故障噪点与色偏，导出时才生效",
  },
  {
    id: "strobe",
    name: "频闪",
    category: "故障",
    description: "按固定频率明暗闪烁。",
    scope: "video",
    params: [{ key: "frequency", label: "频率", kind: "number", default: 8, min: 1, max: 20, step: 0.5, unit: "Hz" }],
    tags: ["闪烁", "节奏"],
    previewNote: "预览不还原频闪明暗，导出时才生效",
  },
  {
    id: "chromatic",
    name: "色差",
    category: "故障",
    description: "红蓝通道横向错位，形成色边。",
    scope: "video",
    params: [{ key: "offset", label: "偏移", kind: "number", default: 4, min: 0, max: 20, step: 1, unit: "px" }],
    tags: ["色边", "RGB"],
    previewFilter: params => {
      const offset = numberParam(params, "offset");
      if (offset <= 0) return "";
      return `drop-shadow(${cssNumber(offset)}px 0 0 rgba(255,64,64,0.55)) drop-shadow(${cssNumber(-offset)}px 0 0 rgba(64,255,255,0.55))`;
    },
  },
  {
    id: "colorBalance",
    name: "色彩平衡",
    category: "颜色",
    description: "分别把阴影、中间调、高光往暖（正值）或冷（负值）偏移。",
    scope: "video",
    params: [
      { key: "shadows", label: "阴影", kind: "number", default: 0, min: -1, max: 1, step: 0.01 },
      { key: "midtones", label: "中间调", kind: "number", default: 0, min: -1, max: 1, step: 0.01 },
      { key: "highlights", label: "高光", kind: "number", default: 0, min: -1, max: 1, step: 0.01 },
    ],
    tags: ["色偏", "冷暖"],
    previewNote: "预览不还原分区域色彩平衡，导出时才生效",
  },
  {
    id: "vibrance",
    name: "自然饱和度",
    category: "颜色",
    description: "优先增强低饱和区域的颜色，避免肤色过艳。",
    scope: "video",
    params: [amount("强度", 0, -1, 1)],
    tags: ["肤色", "鲜艳"],
    // ACT: CSS 没有 vibrance，用整体饱和度近似；负值按同一比例降饱和。
    previewFilter: params => `saturate(${cssNumber(1 + numberParam(params, "amount") * 0.6)})`,
    previewNote: "预览用整体饱和度近似，导出时才按自然饱和度生效",
  },
  {
    id: "sharpen",
    name: "锐化",
    category: "基础",
    description: "增强边缘细节，让画面更清晰。",
    scope: "video",
    params: [amount("强度", 0, 0, 1)],
    tags: ["清晰", "边缘"],
    previewNote: "预览不还原锐化细节，导出时才生效",
  },
  {
    id: "exposure",
    name: "曝光",
    category: "基础",
    description: "按曝光档位整体提亮或压暗画面。",
    scope: "video",
    params: [{ key: "stops", label: "曝光", kind: "number", default: 0, min: -2, max: 2, step: 0.1, unit: "EV" }],
    tags: ["明暗", "曝光"],
    // ACT: CSS brightness 是乘性、eq brightness 是加性；预览按每档 0.2 的乘性偏移近似中间调变化。
    previewFilter: params => `brightness(${cssNumber(1 + numberParam(params, "stops") * 0.2)})`,
  },
  {
    id: "liftGammaGain",
    name: "三段色阶",
    category: "颜色",
    description: "分别调整黑位、中间调与高光的明暗。",
    scope: "video",
    params: [
      { key: "lift", label: "黑位", kind: "number", default: 0, min: -0.5, max: 0.5, step: 0.01 },
      { key: "gamma", label: "伽马", kind: "number", default: 0, min: -0.5, max: 0.5, step: 0.01 },
      { key: "gain", label: "高光", kind: "number", default: 0, min: -0.5, max: 0.5, step: 0.01 },
    ],
    tags: ["黑位", "伽马"],
    previewNote: "预览不还原色阶与伽马，导出时才生效",
  },
  {
    id: "contrastEnhance",
    name: "电影感",
    category: "风格",
    description: "合成对比度、饱和度与中间调调整，做出电影质感。",
    scope: "video",
    params: [
      { key: "contrast", label: "对比度", kind: "number", default: 1, min: 0.5, max: 1.5, step: 0.01 },
      { key: "saturation", label: "饱和度", kind: "number", default: 1, min: 0, max: 2, step: 0.01 },
      { key: "gamma", label: "中间调", kind: "number", default: 1, min: 0.5, max: 2, step: 0.01 },
    ],
    tags: ["电影", "质感"],
    // ACT: CSS 没有伽马，预览只还原对比度与饱和度，中间调差异靠 previewNote 说明。
    previewFilter: params => `contrast(${cssNumber(numberParam(params, "contrast"))}) saturate(${cssNumber(numberParam(params, "saturation"))})`,
    previewNote: "预览只还原对比度与饱和度，中间调伽马导出时才生效",
  },
  // ACT: 逐帧动画类效果无法用 CSS filter 还原，统一只给 previewNote；静态滤镜组合给可近似的 previewFilter。
  {
    id: "shake",
    name: "抖动",
    category: "风格",
    description: "让画面按设定频率左右上下晃动，模拟手持或撞击。",
    scope: "video",
    params: [
      strengthParam("强度"),
      { key: "frequency", label: "频率", kind: "number", default: 8, min: 1, max: 20, step: 0.5, unit: "Hz" },
    ],
    tags: ["晃动", "手持"],
    previewNote: "预览不还原画面抖动，导出时才生效",
  },
  {
    id: "flash",
    name: "闪光",
    category: "故障",
    description: "按次数与单次时长打出亮度闪光，像相机灯或转场爆闪。",
    scope: "video",
    params: [
      strengthParam("强度"),
      { key: "times", label: "次数", kind: "number", default: 3, min: 1, max: 10, step: 1, unit: "次" },
      { key: "duration", label: "单次时长", kind: "number", default: 0.1, min: 0.02, max: 0.5, step: 0.01, unit: "秒" },
    ],
    tags: ["爆闪", "鼓点"],
    previewNote: "预览不还原闪光脉冲，导出时才生效",
  },
  {
    id: "rgbFlash",
    name: "RGB 错位闪烁",
    category: "故障",
    description: "红蓝通道错位按频率忽隐忽现，做出信号跳变的闪烁。",
    scope: "video",
    params: [
      strengthParam("强度"),
      { key: "frequency", label: "频率", kind: "number", default: 6, min: 1, max: 20, step: 0.5, unit: "Hz" },
    ],
    tags: ["色边", "RGB"],
    previewFilter: params => {
      const offset = Math.round(numberParam(params, "strength") * 12);
      if (offset <= 0) return "";
      return `drop-shadow(${cssNumber(offset)}px 0 0 rgba(255,64,64,0.55)) drop-shadow(${cssNumber(-offset)}px 0 0 rgba(64,255,255,0.55))`;
    },
    previewNote: "预览只显示静态色边，错位闪烁导出时才生效",
  },
  {
    id: "vhs",
    name: "录像带",
    category: "故障",
    description: "叠加色差、噪点与扫描线，还原旧录像带的失真画质。",
    scope: "video",
    params: [strengthParam("强度")],
    tags: ["怀旧", "噪点"],
    // ACT: CSS 没有噪点与扫描线，预览用降对比、提饱和近似旧磁带的褪色偏色。
    previewFilter: params => {
      const strength = numberParam(params, "strength");
      return strength <= 0 ? "" : `contrast(${cssNumber(1 - strength * 0.15)}) saturate(${cssNumber(1 + strength * 0.4)})`;
    },
    previewNote: "预览不还原色差、噪点与扫描线，导出时才生效",
  },
  {
    id: "crt",
    name: "显像管",
    category: "风格",
    description: "叠加扫描线与桶形畸变，做出老式 CRT 屏幕的观感。",
    scope: "video",
    params: [strengthParam("强度")],
    tags: ["CRT", "显像管"],
    previewFilter: params => {
      const strength = numberParam(params, "strength");
      return strength <= 0 ? "" : `contrast(${cssNumber(1 + strength * 0.12)}) saturate(${cssNumber(1 + strength * 0.15)})`;
    },
    previewNote: "预览不还原扫描线与桶形畸变，导出时才生效",
  },
  {
    id: "oldFilm",
    name: "老电影",
    category: "风格",
    description: "棕褐色调叠上噪点、暗角与明暗闪烁，模拟老胶片放映。",
    scope: "video",
    params: [strengthParam("强度")],
    tags: ["胶片", "棕褐"],
    // ACT: 预览只还原棕褐色调，噪点/暗角/闪烁靠 previewNote 说明。
    previewFilter: params => {
      const strength = numberParam(params, "strength");
      return strength <= 0 ? "" : `sepia(${cssNumber(strength)}) brightness(${cssNumber(1 - strength * 0.08)})`;
    },
    previewNote: "预览不还原噪点、暗角与闪烁，导出时才叠加",
  },
  {
    id: "kaleidoscope",
    name: "万花筒",
    category: "风格",
    description: "把画面沿中心折叠成对称的扇形图案。",
    scope: "video",
    params: [
      {
        key: "pattern",
        label: "图案",
        kind: "select",
        default: "mirror",
        options: [
          { value: "mirror", label: "镜像" },
          { value: "rotate", label: "旋转" },
          { value: "tile", label: "平铺" },
        ],
      },
      { key: "slices", label: "瓣数", kind: "number", default: 1, min: 1, max: 12, step: 1, unit: "瓣" },
    ],
    tags: ["对称", "镜像"],
    previewNote: "预览不还原万花筒，需要 FFmpeg 提供该滤镜，导出时才生效",
  },
  {
    id: "splitScreen",
    name: "分屏",
    category: "风格",
    description: "把画面按比例切成两段，各自缩放后并排显示。",
    scope: "video",
    params: [
      {
        key: "direction",
        label: "方向",
        kind: "select",
        default: "horizontal",
        options: [{ value: "horizontal", label: "左右" }, { value: "vertical", label: "上下" }],
      },
      { key: "ratio", label: "分割比例", kind: "number", default: 0.5, min: 0.2, max: 0.8, step: 0.01 },
    ],
    tags: ["并排", "分割"],
    previewNote: "预览不还原分屏，导出时才生效",
  },
  {
    id: "impact",
    name: "冲击",
    category: "风格",
    description: "画面突然推近并收紧对比度，模拟撞击的冲击波。",
    scope: "video",
    params: [strengthParam("强度")],
    tags: ["撞击", "推近"],
    previewNote: "预览不还原推近与明暗脉冲，导出时才生效",
  },
  {
    id: "flicker",
    name: "随机闪烁",
    category: "故障",
    description: "逐帧随机改变亮度，做出老片放映的明暗跳动。",
    scope: "video",
    params: [strengthParam("强度")],
    tags: ["闪烁", "老片"],
    previewNote: "预览不还原随机闪烁，导出时才生效",
  },
  {
    id: "beatPulse",
    name: "节拍脉冲",
    category: "风格",
    description: "按固定 BPM 打出短促的亮度脉冲，脉冲只占节拍的一小段。",
    scope: "video",
    params: [
      { key: "bpm", label: "速度", kind: "number", default: 120, min: 40, max: 200, step: 1, unit: "BPM" },
      strengthParam("强度"),
    ],
    tags: ["节拍", "鼓点"],
    previewNote: "预览不还原节拍脉冲，导出时才生效",
  },
  {
    id: "curvePreset",
    name: "曲线预设",
    category: "颜色",
    description: "用一条预设色调曲线统一调整明暗，快速得到电影、高对比或柔和质感。",
    scope: "video",
    params: [
      {
        key: "preset",
        label: "预设",
        kind: "select",
        default: "none",
        options: [
          { value: "none", label: "无" },
          { value: "cinematic", label: "电影" },
          { value: "highContrast", label: "高对比" },
          { value: "soft", label: "柔和" },
        ],
      },
    ],
    tags: ["曲线", "质感"],
    // ACT: CSS 没有曲线滤镜，预览按预设用对比度/亮度近似。
    previewFilter: params => {
      const preset = textParam(params, "preset");
      if (preset === "cinematic") return "contrast(1.06) brightness(0.98)";
      if (preset === "highContrast") return "contrast(1.25)";
      if (preset === "soft") return "contrast(0.88) brightness(1.04)";
      return "";
    },
    previewNote: "预览用对比度近似，导出时才按曲线生效",
  },
  {
    id: "lut",
    name: "3D LUT 调色",
    category: "颜色",
    description: "加载 .cube 3D LUT 文件，把画面套用电影级调色。",
    scope: "video",
    params: [{ key: "file", label: "LUT 文件（.cube）", kind: "file", default: "", maxLength: 4096 }],
    tags: ["LUT", "调色"],
    previewNote: "预览不还原 3D LUT，导出时生效",
  },
  {
    id: "gain",
    name: "增益",
    category: "音频",
    description: "调整片段音频音量。",
    scope: "audio",
    params: [{ key: "gain", label: "增益", kind: "number", default: 0, min: -24, max: 24, step: 0.5, unit: "dB" }],
    tags: ["音量", "响度"],
  },
  // ACT: 音频效果没有 CSS 预览实现，统一标注导出生效；默认值取“不改变原声”的点，添加后调参才开始起作用。
  {
    id: "noiseReduction",
    name: "降噪",
    category: "音频",
    description: "抑制持续底噪，保留人声与音乐主体。",
    scope: "audio",
    params: [{ key: "strength", label: "强度", kind: "number", default: 0, min: 0, max: 1, step: 0.05 }],
    tags: ["底噪", "人声"],
    previewNote: "预览不还原降噪，导出时才生效",
  },
  {
    id: "highPass",
    name: "高通",
    category: "音频",
    description: "切掉低频轰鸣，让声音更干净。",
    scope: "audio",
    params: [{ key: "frequency", label: "频率", kind: "number", default: 20, min: 20, max: 2000, step: 10, unit: "Hz" }],
    tags: ["低切", "轰鸣"],
    previewNote: "预览不还原高通滤波，导出时才生效",
  },
  {
    id: "lowPass",
    name: "低通",
    category: "音频",
    description: "切掉高频嘶声，让声音更闷更远。",
    scope: "audio",
    params: [{ key: "frequency", label: "频率", kind: "number", default: 20000, min: 1000, max: 20000, step: 100, unit: "Hz" }],
    tags: ["高切", "嘶声"],
    previewNote: "预览不还原低通滤波，导出时才生效",
  },
  {
    id: "compressor",
    name: "压缩",
    category: "音频",
    description: "压低超过阈值的峰值，收紧声音动态。",
    scope: "audio",
    params: [
      { key: "threshold", label: "阈值", kind: "number", default: 0, min: -60, max: 0, step: 1, unit: "dB" },
      { key: "ratio", label: "压缩比", kind: "number", default: 1, min: 1, max: 20, step: 0.5 },
    ],
    tags: ["动态", "峰值"],
    previewNote: "预览不还原压缩，导出时才生效",
  },
  {
    id: "pan",
    name: "声像",
    category: "音频",
    description: "把片段声音偏向左（负值）或右（正值）。",
    scope: "audio",
    params: [{ key: "pan", label: "声像", kind: "number", default: 0, min: -1, max: 1, step: 0.05 }],
    tags: ["左右", "立体声"],
    previewNote: "预览不还原声像，导出时才生效",
  },
  {
    id: "eq",
    name: "三段均衡",
    category: "音频",
    description: "分别调整低频、中频、高频的增益。",
    scope: "audio",
    params: [
      { key: "lowGain", label: "低频", kind: "number", default: 0, min: -12, max: 12, step: 0.5, unit: "dB" },
      { key: "midGain", label: "中频", kind: "number", default: 0, min: -12, max: 12, step: 0.5, unit: "dB" },
      { key: "highGain", label: "高频", kind: "number", default: 0, min: -12, max: 12, step: 0.5, unit: "dB" },
    ],
    tags: ["均衡", "低频"],
    previewNote: "预览不还原均衡，导出时才生效",
  },
];

const timelineEffectById = new Map(timelineEffectDefinitions.map(definition => [definition.id, definition]));

/** 按 id 查询效果定义；未知 id 返回 undefined，调用方负责给出中文提示或 warning。 */
export function findTimelineEffect(effectId: string): TimelineEffectDefinition | undefined {
  return timelineEffectById.get(effectId);
}

/**
 * 片段能否承载某个 scope 的效果：命令校验与时间轴校验共用这一份判定。
 * 画面效果要求视频轨的视频/图片片段；音频效果要求片段带音轨（音频轨的音频/视频片段，
 * 或视频轨上同时承载原声的视频片段），图片与文字片段没有可处理的音轨。
 */
export function clipSupportsEffectScope(
  trackKind: TimelineTrackKind,
  assetKind: TimelineAssetKind,
  scope: TimelineEffectScope,
): boolean {
  if (scope === "audio") {
    if (trackKind === "audio") return assetKind === "audio" || assetKind === "video";
    return trackKind === "video" && assetKind === "video";
  }
  return trackKind === "video" && (assetKind === "video" || assetKind === "image");
}

function normalizeParamValue(param: TimelineEffectParam, value: TimelineEffectParamValue | undefined): TimelineEffectParamValue {
  if (param.kind === "number") {
    const fallback = typeof param.default === "number" ? param.default : 0;
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    const min = param.min ?? Number.NEGATIVE_INFINITY;
    const max = param.max ?? Number.POSITIVE_INFINITY;
    return Math.min(max, Math.max(min, value));
  }
  if (param.kind === "select") {
    const fallback = typeof param.default === "string" ? param.default : "";
    const allowed = param.options?.map(option => option.value) ?? [];
    return typeof value === "string" && allowed.includes(value) ? value : fallback;
  }
  if (param.kind === "file") {
    const fallback = typeof param.default === "string" ? param.default : "";
    if (typeof value !== "string") return fallback;
    const file = value.trim();
    // ACT: 文件参数只接受工作区相对路径：空值表示未设置，绝对路径与 .. 段一律回落默认，避免读到工作区外的文件。
    if (!file || file.length > (param.maxLength ?? 4096)) return fallback;
    if (file.startsWith("/") || file.startsWith("\\") || /^[a-zA-Z]:/.test(file)) return fallback;
    if (file.split(/[\\/]/).some(segment => segment === "..")) return fallback;
    return file;
  }
  return typeof value === "boolean" ? value : param.default === true;
}

/** 补默认值、number 夹取 min/max、类型不符回落默认、select 非法值回落默认、file 非法路径回落默认、未知 key 丢弃。 */
export function normalizeTimelineEffectParams(def: TimelineEffectDefinition, params?: TimelineEffectParams): TimelineEffectParams {
  const normalized: TimelineEffectParams = {};
  for (const param of def.params) normalized[param.key] = normalizeParamValue(param, params?.[param.key]);
  return normalized;
}

export interface TimelineEffectPreviewStyle {
  filter?: string;
  transform?: string;
}

/**
 * 把片段效果合成一份 CSS 预览样式：跳过 `enabled: false` 与音频效果，未知 effectId 忽略。
 * 返回的 filter/transform 已拼好，可直接写入元素的 style。
 */
export function timelineEffectPreviewStyle(effects?: readonly TimelineClipEffect[]): TimelineEffectPreviewStyle {
  const filters: string[] = [];
  const transforms: string[] = [];
  for (const instance of effects ?? []) {
    if (instance.enabled === false) continue;
    const def = findTimelineEffect(instance.effectId);
    if (!def || def.scope !== "video") continue;
    const params = normalizeTimelineEffectParams(def, instance.params);
    const filter = def.previewFilter?.(params);
    if (filter) filters.push(filter);
    const transform = def.previewTransform?.(params);
    if (transform) transforms.push(transform);
  }
  return {
    ...(filters.length ? { filter: filters.join(" ") } : {}),
    ...(transforms.length ? { transform: transforms.join(" ") } : {}),
  };
}
