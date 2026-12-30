import {
  composeAssetPlacements, normalizeTimeline, secondsToMediaTime,
  type ComposeOptions, type ComposeResult, type Timeline, type TimelineAssetRef,
  type TimelineTrack,
} from "@easyvideogen/node-shared/timeline";
import { cloneTimeline, insertClips, locateClip, type InsertClipInput } from "./timelineOps";

export interface CompositionPreview extends ComposeResult {
  candidateTimeline: Timeline;
}

export interface CompositionPreviewState {
  basis: string;
  hash: string;
  preview: CompositionPreview;
}

export type CompositionSubmitResult<T> =
  | { status: "stale"; currentBasis: string }
  | { status: "submitted"; basis: string; result: T };

/** ACT: 保留数组顺序，轨道层级和勾选顺序都是编排输入；对象属性书写顺序不应让预览失效。 */
export function stableCompositionText(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).filter(([, child]) => child !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, normalize(child)]));
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

/**
 * ACT: 编排依据覆盖工程目录、画布、v3 草稿版本与内容、素材版本及顺序；
 * 任一输入变化都必须让旧预览失效，不能把旧落位计划套到新草稿上。
 */
export function compositionBasis(projectDirectory: string, options: ComposeOptions, draftRevision = 0): string {
  const timeline = normalizeTimeline(options.timeline);
  return stableCompositionText({
    projectDirectory,
    canvasPath: options.canvasPath,
    draftVersion: timeline.version,
    draftRevision,
    timeline,
    assets: options.assets,
    canvasAssets: options.canvasAssets,
    order: options.order,
    defaultClipSeconds: options.defaultClipSeconds,
    musicStartTicks: options.musicStartTicks ?? 0,
  });
}

export function compositionHash(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  return (hash >>> 0).toString(16);
}

/** 预览摘要只保留可复现的落位语义，不把随机轨/片段标识算进去。 */
export function compositionPreviewSummary(preview: CompositionPreview): string {
  return stableCompositionText({
    placements: preview.placements.map(placement => ({
      key: placement.asset.key,
      assetId: placement.asset.assetId,
      kind: placement.asset.kind,
      purpose: placement.asset.purpose,
      versionAt: placement.asset.versionAt,
      trackKind: placement.trackKind,
      plannedStartTicks: placement.plannedStartTicks,
      durationTicks: placement.durationTicks,
      actualStartTicks: placement.actualStartTicks,
      actualDurationTicks: placement.actualDurationTicks,
      alignment: placement.alignment,
      matchedShotId: placement.matchedShotId,
      note: placement.note,
    })),
    skipped: preview.skipped.map(item => ({ key: item.asset.key, reason: item.reason })),
    mainlineEndTicks: preview.mainlineEndTicks,
  });
}

export function compositionPreviewDigest(preview: CompositionPreview): string {
  return compositionHash(compositionPreviewSummary(preview));
}

export function buildCompositionState(projectDirectory: string, options: ComposeOptions, draftRevision = 0): CompositionPreviewState {
  const basis = compositionBasis(projectDirectory, options, draftRevision);
  return { basis, hash: compositionHash(basis), preview: buildCompositionPreview(options) };
}

/** ACT: 提交旧预览前复核完整依据；不一致就返回 stale，写回调一次都不执行。 */
export async function submitCompositionPreview<T>(
  state: { basis: string },
  currentBasis: string,
  commit: () => Promise<T> | T,
): Promise<CompositionSubmitResult<T>> {
  if (!state.basis || state.basis !== currentBasis) return { status: "stale", currentBasis };
  return { status: "submitted", basis: state.basis, result: await commit() };
}

export function buildCompositionPreview(options: ComposeOptions): CompositionPreview {
  const result = composeAssetPlacements(options);
  const draft = cloneTimeline(options.timeline);
  const inputs: InsertClipInput[] = [];
  const reserved = new Map<string, { start: number; end: number }[]>();
  const audioRoles = new Map<string, string>();
  for (const track of draft.tracks) reserved.set(track.id, track.clips.map(clip => ({
    start: clip.start.ticks, end: clip.start.ticks + clip.duration.ticks,
  })));
  for (const placement of result.placements) {
    const { asset, trackKind, plannedStartTicks: start, durationTicks } = placement;
    const end = start + durationTicks;
    const firstVisual = draft.tracks.findIndex(track => track.kind === "video" || track.kind === "effect");
    let track = draft.tracks.find((item, index) => {
      if (item.kind !== trackKind || item.locked || item.hidden) return false;
      // ACT: 旧音频轨没有持久化用途，无法证明是配音还是配乐，本批只复用角色明确的新音频轨。
      if (trackKind === "audio" && (item.muted || item.volume === 0 || audioRoles.get(item.id) !== asset.purpose)) return false;
      if (trackKind === "text" && firstVisual >= 0 && index > firstVisual) return false;
      return !(reserved.get(item.id) ?? []).some(range => start < range.end && end > range.start);
    });
    if (!track) {
      track = {
        id: `track-${trackKind}-${crypto.randomUUID()}`, kind: trackKind, clips: [],
        name: trackKind === "audio" ? (asset.purpose === "music" ? "配乐" : "配音")
          : trackKind === "text" ? "字幕" : "视频轨",
      } satisfies TimelineTrack;
      if (trackKind === "text") draft.tracks.splice(firstVisual < 0 ? 0 : firstVisual, 0, track);
      else draft.tracks.push(track);
      reserved.set(track.id, []);
      if (trackKind === "audio") audioRoles.set(track.id, asset.purpose);
    }
    reserved.get(track.id)!.push({ start, end });
    const ref: TimelineAssetRef = {
      assetId: asset.assetId, kind: asset.kind,
      ...(asset.canvasPath ? { canvasPath: asset.canvasPath } : {}),
      ...(asset.nodeId ? { nodeId: asset.nodeId } : {}),
      ...(placement.matchedShotId ? { shotId: placement.matchedShotId } : {}),
      ...(asset.path ? { path: asset.path } : {}),
      ...(asset.mimeType ? { mimeType: asset.mimeType } : {}),
      ...((asset.kind === "audio" || asset.kind === "video") && asset.sourceDurationSeconds !== undefined
        ? { sourceDuration: secondsToMediaTime(asset.sourceDurationSeconds, draft.timebase, "floor") } : {}),
      ...(asset.requestedDurationSeconds !== undefined ? { requestedDurationSeconds: asset.requestedDurationSeconds } : {}),
    };
    inputs.push({ targetTrackId: track.id, trackKind, assetRef: ref,
      name: asset.purpose === "subtitle" ? asset.subtitleText!.trim() : asset.name,
      startTicks: start, durationTicks });
  }
  const inserted = insertClips(draft, inputs);
  const placements = result.placements.map((placement, index) => {
    const actual = inserted.results[index]!;
    const clip = locateClip(inserted.timeline, actual.clipId)!.clip;
    if (clip.start.ticks !== placement.plannedStartTicks || clip.duration.ticks !== placement.durationTicks) {
      throw new Error("轨道落位改变了编排时间，请重新生成预览");
    }
    return { ...placement, ...actual, actualStartTicks: clip.start.ticks, actualDurationTicks: clip.duration.ticks };
  });
  return { ...result, placements, candidateTimeline: inserted.timeline };
}
