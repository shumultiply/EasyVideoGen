/**
 * 交付编码预设：默认 H.264 保持现有导出；HEVC / ProRes 面向专业交付，HDR 只写色彩元数据、不做色调映射。
 * 这里只做选择、持久化与请求参数映射，真实编码参数由服务端编码预设生成。
 */
export type TimelineEncodingPreset = "h264" | "hevc" | "proresLt" | "proresHq" | "prores4444";

export interface TimelineEncodingSettings {
  preset: TimelineEncodingPreset;
  /** 写入 BT.2020 / PQ 的 HDR 色彩元数据。 */
  hdr: boolean;
}

/** 与服务端 format 参数一致的最小请求结构；默认 H.264 时不传。 */
export interface TimelineExportFormat {
  codec: "h264" | "hevc" | "prores";
  proresProfile?: "lt" | "hq" | "4444";
  colorPrimaries?: "bt2020";
  transfer?: "pq";
  matrix?: "bt2020nc";
}

interface EncodingPresetOption {
  value: TimelineEncodingPreset;
  label: string;
  codec: TimelineExportFormat["codec"];
  proresProfile?: NonNullable<TimelineExportFormat["proresProfile"]>;
  /** ProRes 档位的画面规格说明。 */
  detail?: string;
}

export const encodingPresetOptions: readonly EncodingPresetOption[] = [
  { value: "h264", label: "H.264（默认）", codec: "h264", detail: "MP4 · 兼容性最好" },
  { value: "hevc", label: "HEVC（H.265）", codec: "hevc", detail: "MP4 · 同画质体积更小" },
  { value: "proresLt", label: "ProRes LT", codec: "prores", proresProfile: "lt", detail: "MOV · 4:2:2 10-bit" },
  { value: "proresHq", label: "ProRes HQ", codec: "prores", proresProfile: "hq", detail: "MOV · 4:2:2 10-bit 高码率" },
  { value: "prores4444", label: "ProRes 4444", codec: "prores", proresProfile: "4444", detail: "MOV · 4:4:4 10-bit 带 alpha" },
];

export const defaultEncodingSettings: TimelineEncodingSettings = { preset: "h264", hdr: false };

const presetStorageKey = "easyvideogen.timelineEncodingPreset";
const hdrStorageKey = "easyvideogen.timelineEncodingHdr";

interface EncodingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function isEncodingPreset(value: unknown): value is TimelineEncodingPreset {
  return typeof value === "string" && encodingPresetOptions.some(option => option.value === value);
}

export function encodingPresetOption(preset: TimelineEncodingPreset): EncodingPresetOption {
  return encodingPresetOptions.find(option => option.value === preset) ?? encodingPresetOptions[0]!;
}

export function isDefaultEncoding(settings: TimelineEncodingSettings): boolean {
  return settings.preset === "h264" && !settings.hdr;
}

export function loadEncodingSettings(storage: EncodingStorage = window.localStorage): TimelineEncodingSettings {
  try {
    const preset = storage.getItem(presetStorageKey);
    return {
      preset: isEncodingPreset(preset) ? preset : defaultEncodingSettings.preset,
      hdr: storage.getItem(hdrStorageKey) === "true",
    };
  } catch {
    // ACT: 隐私模式读不到存储时按默认编码，不影响导出。
    return { ...defaultEncodingSettings };
  }
}

export function saveEncodingSettings(settings: TimelineEncodingSettings, storage: EncodingStorage = window.localStorage) {
  try {
    storage.setItem(presetStorageKey, settings.preset);
    storage.setItem(hdrStorageKey, String(settings.hdr));
  } catch {
    // ACT: 隐私模式只影响持久化，本次选择仍然生效。
  }
}

/** 默认 H.264 且未开 HDR 时返回 undefined，让服务端保持原有导出参数逐字节不变。 */
export function buildEncodingFormat(settings: TimelineEncodingSettings): TimelineExportFormat | undefined {
  if (isDefaultEncoding(settings)) return undefined;
  const option = encodingPresetOption(settings.preset);
  return {
    codec: option.codec,
    ...(option.proresProfile ? { proresProfile: option.proresProfile } : {}),
    ...(settings.hdr ? { colorPrimaries: "bt2020" as const, transfer: "pq" as const, matrix: "bt2020nc" as const } : {}),
  };
}

/** 工具栏按钮与导出确认共用的编码名称。 */
export function encodingPresetLabel(settings: TimelineEncodingSettings): string {
  const option = encodingPresetOption(settings.preset);
  return settings.hdr ? `${option.label} + HDR` : option.label;
}

export function encodingPresetHint(settings: TimelineEncodingSettings): string {
  const option = encodingPresetOption(settings.preset);
  const base = option.codec === "prores"
    ? "ProRes 输出 .mov 容器，体积明显增大，适合后期剪辑；HDR 元数据需播放器支持。"
    : option.codec === "hevc"
    ? "HEVC 输出 .mp4 容器，同画质体积更小，但部分旧设备与浏览器无法直接播放。"
    : "H.264 保持现有 .mp4 输出与体积，兼容性最好。";
  return settings.hdr ? `${base} 已开启 HDR 元数据（BT.2020 / PQ）。` : base;
}

/** 非默认编码在导出前的确认文案：一次说清容器、体积与 HDR 兼容性，避免成片静默变化。 */
export function encodingExportConfirm(settings: TimelineEncodingSettings): string | undefined {
  if (isDefaultEncoding(settings)) return undefined;
  const option = encodingPresetOption(settings.preset);
  const lines: string[] = [];
  if (option.codec === "prores") {
    const spec = option.proresProfile === "4444" ? "4:4:4 10-bit" : "4:2:2 10-bit";
    lines.push(`将输出 MOV 容器与 ProRes ${option.proresProfile?.toUpperCase() ?? "HQ"}（${spec}）编码；成片体积约为 H.264 的 5–10 倍（1080p 每分钟约 1 GB 以上），适合后期剪辑而不是直接分发。`);
  } else if (option.codec === "hevc") {
    lines.push("将输出 HEVC（H.265）MP4；同等画质下体积约为 H.264 的 50%–70%，但部分旧设备与浏览器不能直接播放。");
  }
  if (settings.hdr) {
    lines.push("会写入 BT.2020 / PQ 的 HDR 色彩元数据；成片需要支持 HDR 的播放器与显示器才能正确显示，普通播放器可能偏色。");
  }
  return lines.join("\n");
}
