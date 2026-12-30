import { normalizeCanvasPath } from "./canvasTimelines.ts";
import { createMediaTime, framesToMediaTime, mediaTimeToFrames, type RoundingMode, type Timeline, type TimelineAssetKind, type TimelineTrackKind } from "./types.ts";

export type AssetArrangeOrder = "shot" | "picked" | "name";
export type AssetPurpose = "mainline" | "voiceover" | "music" | "subtitle" | "skip";
export type DurationSource = "known" | "probed" | "default";

export interface ComposableAsset {
  key: string;
  assetId: string;
  kind: TimelineAssetKind;
  name?: string;
  purpose: AssetPurpose;
  purposeOrder?: number;
  shotId?: string;
  shotNumber?: number;
  candidateShotNumber?: number;
  sourceDurationSeconds?: number;
  durationSource: DurationSource;
  durationProbeFailed?: boolean;
  requestedDurationSeconds?: number;
  canvasPath?: string;
  nodeId?: string;
  path?: string;
  mimeType?: string;
  versionAt?: number;
  subtitleText?: string;
}

export type PlacementAlignment = "mainline" | "shot-new" | "shot-existing" | "bed";
export interface ComposedPlacement {
  asset: ComposableAsset;
  trackKind: TimelineTrackKind;
  plannedStartTicks: number;
  durationTicks: number;
  alignment: PlacementAlignment;
  matchedShotId?: string;
  trackId?: string;
  clipId?: string;
  actualStartTicks?: number;
  actualDurationTicks?: number;
  note?: string;
}
export interface SkippedAsset { asset: ComposableAsset; reason: string }
export interface ComposeResult {
  placements: ComposedPlacement[];
  skipped: SkippedAsset[];
  mainlineEndTicks: number;
}
export interface CanvasShotIdentity {
  shotId?: string;
  shotNumber?: number;
  nodeId?: string;
  canvasPath?: string;
}
export interface ComposeOptions {
  assets: readonly ComposableAsset[];
  timeline: Timeline;
  canvasAssets: readonly CanvasShotIdentity[];
  canvasPath: string;
  order: AssetArrangeOrder;
  defaultClipSeconds: number;
  musicStartTicks?: number;
}
type ShotRange = { startTicks: number; endTicks: number };

export const assetPurposeLabels: Record<AssetPurpose, string> = {
  mainline: "主线", voiceover: "配音", music: "配乐", subtitle: "字幕", skip: "跳过",
};
export const assetPurposeOptions: Record<TimelineAssetKind, readonly AssetPurpose[]> = {
  video: ["mainline", "skip"], image: ["mainline", "skip"],
  audio: ["voiceover", "music", "skip"], text: ["subtitle", "skip"], timeline: ["skip"],
};
export function defaultAssetPurpose(kind: TimelineAssetKind): AssetPurpose {
  return kind === "video" ? "mainline" : "skip";
}
export function candidateShotNumber(name: string, kind: TimelineAssetKind): number | undefined {
  if (kind === "text") return;
  const matched = /^shot[-_ ]*(\d+)(?=[-_. ]|$)/i.exec(name);
  const value = matched ? Number(matched[1]) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function positive(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}
function validNumber(value: number | undefined): value is number {
  return positive(value) && Number.isSafeInteger(value);
}
function sameCanvas(left: string, right: string): boolean {
  return normalizeCanvasPath(left) === normalizeCanvasPath(right);
}
function validMainlineClips(timeline: Timeline, canvasPath: string) {
  return timeline.tracks.filter(track => track.kind === "video" && !track.hidden)
    .flatMap(track => track.clips)
    .filter(clip => clip.enabled !== false && (!clip.assetRef.canvasPath || sameCanvas(clip.assetRef.canvasPath, canvasPath)));
}
function addRange(map: Map<string, ShotRange[]>, shotId: string, range: ShotRange) {
  const list = map.get(shotId) ?? [];
  // ACT: 节点身份重复和同镜头的多处剪辑不同；只去掉完全相同的位置，不合并相邻或重叠区间。
  if (!list.some(item => item.startTicks === range.startTicks && item.endTicks === range.endTicks)) list.push(range);
  map.set(shotId, list);
}
export function mainlineShotRanges(timeline: Timeline, canvasPath: string): Map<string, ShotRange[]> {
  const ranges = new Map<string, ShotRange[]>();
  for (const clip of validMainlineClips(timeline, canvasPath)) {
    if (clip.assetRef.shotId) addRange(ranges, clip.assetRef.shotId, {
      startTicks: clip.start.ticks, endTicks: clip.start.ticks + clip.duration.ticks,
    });
  }
  return ranges;
}

export function composeAssetPlacements(options: ComposeOptions): ComposeResult {
  const { assets, timeline, canvasPath, canvasAssets, order, defaultClipSeconds } = options;
  if (!Number.isFinite(defaultClipSeconds) || defaultClipSeconds < 0.5 || defaultClipSeconds > 60) {
    throw new Error("默认展示时长必须在 0.5–60 秒之间");
  }
  if (!Number.isFinite(options.musicStartTicks ?? 0) || (options.musicStartTicks ?? 0) < 0) {
    throw new Error("配乐起点必须是非负数");
  }
  // ACT: 先落到绝对整数帧号再换 tick，分数帧率下按累计边界相减，不逐段累加取整帧长。
  const frameTicks = (frame: number) => framesToMediaTime(frame, timeline.fps, timeline.timebase).ticks;
  const frameIndex = (ticks: number, mode: RoundingMode) => mediaTimeToFrames(createMediaTime(ticks, timeline.timebase), timeline.fps, mode);
  const maxFrameCount = Math.floor(Number.MAX_SAFE_INTEGER / Math.max(1, Math.ceil(timeline.timebase * timeline.fps.denominator / timeline.fps.numerator)));
  const existing = mainlineShotRanges(timeline, canvasPath);
  const added = new Map<string, ShotRange[]>();
  const identities = new Map<number, Set<string>>();
  for (const item of canvasAssets) {
    if (!item.canvasPath || !sameCanvas(item.canvasPath, canvasPath) || !item.shotId || !validNumber(item.shotNumber)) continue;
    const ids = identities.get(item.shotNumber) ?? new Set<string>();
    ids.add(item.shotId);
    identities.set(item.shotNumber, ids);
  }
  const identify = (asset: ComposableAsset): { id?: string; reason?: string } => {
    if (asset.shotId) return { id: asset.shotId };
    const number = validNumber(asset.shotNumber) ? asset.shotNumber : asset.candidateShotNumber;
    const ids = number === undefined ? undefined : identities.get(number);
    if (!ids?.size) return { reason: "未匹配镜头" };
    if (ids.size > 1) return { reason: "镜头编号匹配多个镜头，无法自动对齐" };
    return { id: [...ids][0] };
  };
  const placements: ComposedPlacement[] = [];
  const skipped: SkippedAsset[] = [];
  const usable: ComposableAsset[] = [];
  const frameCounts = new Map<ComposableAsset, number>();
  const music = assets.filter(asset => asset.kind === "audio" && asset.purpose === "music")
    .map((asset, index) => ({ asset, index }))
    .sort((a, b) => (a.asset.purposeOrder ?? a.index) - (b.asset.purposeOrder ?? b.index))[0]?.asset;
  for (const asset of assets) {
    let reason: string | undefined;
    if (!assetPurposeOptions[asset.kind]?.includes(asset.purpose)) reason = "素材类型不支持此用途";
    else if (asset.purpose === "skip") reason = "用途为跳过（参考图、文档等不默认参与编排）";
    else if (asset.purpose === "subtitle" && !asset.subtitleText?.trim()) reason = "未提供字幕正文";
    else if (asset.purpose === "music" && asset !== music) reason = "多条配乐，仅编排第一条";
    const media = asset.kind === "video" || asset.kind === "audio";
    const seconds = media && positive(asset.sourceDurationSeconds) ? asset.sourceDurationSeconds : defaultClipSeconds;
    const durationFrames = Math.floor((seconds * timeline.fps.numerator) / timeline.fps.denominator + 1e-9);
    if (!reason && (!Number.isSafeInteger(durationFrames) || durationFrames < 1 || durationFrames > maxFrameCount)) reason = "素材短于一帧，无法入轴";
    if (reason) skipped.push({ asset, reason });
    else { usable.push(asset); frameCounts.set(asset, durationFrames); }
  }
  const numbered = (asset: ComposableAsset) => validNumber(asset.shotNumber) ? asset.shotNumber
    : validNumber(asset.candidateShotNumber) ? asset.candidateShotNumber : Infinity;
  const ordered = [...usable].sort((left, right) => {
    if (order === "name") return (left.name ?? "").localeCompare(right.name ?? "", "zh-CN");
    if (order === "shot") {
      const a = numbered(left), b = numbered(right);
      return a === b ? 0 : a < b ? -1 : 1;
    }
    return 0;
  });
  let mainlineEndTicks = validMainlineClips(timeline, canvasPath)
    .reduce((end, clip) => Math.max(end, clip.start.ticks + clip.duration.ticks), 0);
  let mainlineEndFrame = frameIndex(mainlineEndTicks, "ceil");
  const notes = (asset: ComposableAsset) => asset.durationProbeFailed
    && (asset.kind === "video" || asset.kind === "audio") ? ["探测失败，使用默认时长"] : [];
  for (const asset of ordered.filter(asset => asset.purpose === "mainline")) {
    // ACT: 旧片段可能不在整帧边界；新主线从下一个绝对帧号开始。
    const startFrame = mainlineEndFrame;
    const endFrame = startFrame + frameCounts.get(asset)!;
    const start = frameTicks(startFrame);
    const end = frameTicks(endFrame);
    const durationTicks = end - start;
    const identity = identify(asset);
    const note = notes(asset);
    if (!identity.id && identity.reason !== "未匹配镜头") note.push(identity.reason!);
    placements.push({ asset, trackKind: "video", plannedStartTicks: start, durationTicks,
      alignment: "mainline", matchedShotId: identity.id, note: note.join("；") || undefined });
    mainlineEndFrame = endFrame;
    mainlineEndTicks = end;
    if (identity.id) addRange(added, identity.id, { startTicks: start, endTicks: end });
  }
  for (const asset of ordered.filter(asset => asset.purpose !== "mainline")) {
    const frameCount = frameCounts.get(asset)!;
    const note = notes(asset);
    if (asset.purpose === "music") {
      const startFrame = frameIndex(options.musicStartTicks ?? 0, "round");
      const start = frameTicks(startFrame);
      const durationTicks = frameTicks(startFrame + frameCount) - start;
      if (start + durationTicks > mainlineEndTicks) note.push("配乐超出主线末尾，未截断");
      placements.push({ asset, trackKind: "audio", plannedStartTicks: start, durationTicks,
        alignment: "bed", note: note.join("；") || undefined });
      continue;
    }
    const identity = identify(asset);
    if (!identity.id) { skipped.push({ asset, reason: identity.reason! }); continue; }
    const newRanges = added.get(identity.id);
    const ranges = newRanges?.length ? newRanges : existing.get(identity.id);
    if (!ranges?.length) { skipped.push({ asset, reason: "未匹配镜头" }); continue; }
    if (ranges.length > 1) { skipped.push({ asset, reason: "同一镜头存在多个时间位置，无法自动对齐" }); continue; }
    const range = ranges[0]!;
    const startFrame = frameIndex(range.startTicks, "round");
    const start = frameTicks(startFrame);
    const end = frameTicks(startFrame + frameCount);
    const durationTicks = end - start;
    if (end > range.endTicks) note.push("超出镜头，未截断");
    placements.push({ asset, trackKind: asset.purpose === "subtitle" ? "text" : "audio",
      plannedStartTicks: start, durationTicks, matchedShotId: identity.id,
      alignment: newRanges?.length ? "shot-new" : "shot-existing", note: note.join("；") || undefined });
  }
  return { placements, skipped, mainlineEndTicks };
}
