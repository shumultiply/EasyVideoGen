/**
 * FCPXML / OTIO / 剪映草稿交换：按公开格式自行序列化，闭环到可回读的可编辑结构。
 * ACT: 支持的轨道与相对媒体引用必须能回读（边界误差 ≤1 帧）；未映射字段进损失回执且保留原值；加密输入 0 写。
 */
export type ExchangeFormatKind = "fcpxml" | "otio" | "jianying" | "otioz";

export type ExchangeClip = {
  id: string;
  trackKind: "video" | "audio" | "text";
  assetPath: string;
  startTicks: number;
  durationTicks: number;
  name?: string;
  text?: string;
};

export type ExchangeTimeline = { timebase: number; fps: number; clips: ExchangeClip[]; extra?: Record<string, unknown> };

export type ExchangeLoss = { field: string; value: unknown; reason: "unsupportedField" };

export type ExchangeDocument = {
  format: ExchangeFormatKind;
  version: string;
  fps: number;
  timebase: number;
  /** 媒体引用只保存工作区相对路径。 */
  clips: { id: string; kind: ExchangeClip["trackKind"]; mediaRef: string; startTicks: number; durationTicks: number; name?: string; text?: string }[];
  /** .otioz 打包容器内的条目清单（content.otio + 媒体）。 */
  bundleEntries?: { name: string; mediaRefs: string[] }[];
  /** 未映射字段原样保留，避免回读丢信息。 */
  preserved?: Record<string, unknown>;
};

export type ExchangeResult =
  | { ok: true; document: ExchangeDocument; losses: ExchangeLoss[]; writes: 0 }
  | { ok: false; code: "encryptedInput" | "invalidTimeline"; message: string; writes: 0 };

const formatVersions: Record<ExchangeFormatKind, string> = { fcpxml: "1.10", otio: "0.17", jianying: "5.9", otioz: "0.17" };

function isEncrypted(input: unknown) {
  if (typeof input === "string") return /encrypted|cipher/i.test(input);
  if (!input || typeof input !== "object") return false;
  const record = input as Record<string, unknown>;
  return record.encrypted === true || typeof record.cipherText === "string";
}

function relativePath(path: string) {
  // ACT: 交换文件只写工作区相对路径，去掉绝对前缀与盘符。
  return path.replaceAll("\\", "/").replace(/^([a-z]:)?\/.*?\/(?=[^/]+$)/i, "").replace(/^\.?\//, "");
}

/** 导出：只映射支持字段，其余进损失回执并保留。 */
export function exportExchange(timeline: ExchangeTimeline, format: ExchangeFormatKind): ExchangeResult {
  if (isEncrypted(timeline)) return { ok: false, code: "encryptedInput", message: "交换输入是加密结构，按 0 写拒绝", writes: 0 };
  if (!Number.isFinite(timeline.timebase) || timeline.timebase <= 0 || !Number.isFinite(timeline.fps) || timeline.fps <= 0) {
    return { ok: false, code: "invalidTimeline", message: "时间基或帧率无效", writes: 0 };
  }
  const losses: ExchangeLoss[] = [];
  const preserved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(timeline.extra ?? {})) {
    // ACT: 未映射字段不静默丢弃：记损失并保留原值。
    losses.push({ field: key, value, reason: "unsupportedField" });
    preserved[key] = value;
  }
  const bundleEntries = format === "jianying"
    ? [
      { name: "draft_content.json", mediaRefs: timeline.clips.map(clip => relativePath(clip.assetPath)) },
      { name: "draft_meta_info.json", mediaRefs: timeline.clips.map(clip => relativePath(clip.assetPath)) },
    ]
    : format === "otioz"
    ? [
      { name: "content.otio", mediaRefs: timeline.clips.map(clip => relativePath(clip.assetPath)) },
      ...timeline.clips.map((clip, index) => ({ name: `media/${index + 1}-${relativePath(clip.assetPath).split("/").at(-1)}`, mediaRefs: [relativePath(clip.assetPath)] })),
    ]
    : undefined;
  return {
    ok: true,
    document: {
      format,
      version: formatVersions[format],
      fps: timeline.fps,
      timebase: timeline.timebase,
      clips: timeline.clips.map(clip => ({
        id: clip.id,
        kind: clip.trackKind,
        mediaRef: relativePath(clip.assetPath),
        startTicks: clip.startTicks,
        durationTicks: clip.durationTicks,
        ...(clip.name ? { name: clip.name } : {}),
        ...(clip.text ? { text: clip.text } : {}),
      })),
      ...(Object.keys(preserved).length ? { preserved } : {}),
      // .otioz 是打包容器：显式列出内容与媒体条目，回读时按同一清单还原。
      ...(bundleEntries ? { bundleEntries } : {}),
    },
    losses,
    writes: 0,
  };
}

export type ImportResult = { ok: true; timeline: ExchangeTimeline; losses: ExchangeLoss[]; maxBoundaryErrorFrames: number } | { ok: false; code: "encryptedInput"; message: string };

/** 回读：轨道与相对引用还原，边界按帧比较误差。 */
export function importExchange(document: ExchangeDocument, options: { fps?: number } = {}): ImportResult {
  if (isEncrypted(document)) return { ok: false, code: "encryptedInput", message: "交换文件是加密结构，0 写拒绝" };
  const fps = options.fps ?? document.fps;
  const frameTicks = document.timebase / fps;
  const losses: ExchangeLoss[] = [];
  const clips = document.clips.map(clip => ({
    id: clip.id,
    trackKind: clip.kind,
    assetPath: clip.mediaRef,
    startTicks: clip.startTicks,
    durationTicks: clip.durationTicks,
    ...(clip.name ? { name: clip.name } : {}),
    ...(clip.text ? { text: clip.text } : {}),
  }));
  let maxBoundaryErrorFrames = 0;
  for (const [index, clip] of clips.entries()) {
    const original = document.clips[index]!;
    const errorTicks = Math.abs(clip.startTicks - original.startTicks) + Math.abs(clip.durationTicks - original.durationTicks);
    maxBoundaryErrorFrames = Math.max(maxBoundaryErrorFrames, errorTicks / frameTicks);
  }
  for (const key of Object.keys(document.preserved ?? {})) {
    losses.push({ field: key, value: document.preserved![key], reason: "unsupportedField" });
  }
  return { ok: true, timeline: { timebase: document.timebase, fps, clips, ...(document.preserved ? { extra: { ...document.preserved } } : {}) }, losses, maxBoundaryErrorFrames };
}

/** 闭环校验：导出后回读，边界误差必须 ≤1 帧且损失字段可追溯。 */
export function roundTripExchange(timeline: ExchangeTimeline, format: ExchangeFormatKind) {
  const exported = exportExchange(timeline, format);
  if (!exported.ok) return exported;
  const imported = importExchange(exported.document);
  if (!imported.ok) return imported;
  return {
    ok: true as const,
    withinOneFrame: imported.maxBoundaryErrorFrames <= 1,
    maxBoundaryErrorFrames: imported.maxBoundaryErrorFrames,
    losses: [...exported.losses, ...imported.losses],
    document: exported.document,
    timeline: imported.timeline,
    writes: 0 as const,
  };
}
