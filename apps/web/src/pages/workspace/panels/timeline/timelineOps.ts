import {
  TimelineValidationError,
  addMediaTime,
  compareMediaTime,
  computeTimelineDuration,
  createMediaTime,
  validateTimeline,
  type MediaTime,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAssetRef,
  type TimelineClip,
  type TimelineTrack,
  type TimelineTrackKind,
  type TimelineTransform,
  type TimelineTransition,
  type TimelineSubtitleStyle,
} from "@easyvideogen/node-shared/timeline";
import { translate } from "@easyvideogen/i18n/vue";

/**
 * 时间轴编辑操作。
 *
 * 所有操作都是“克隆 → 变更 → 重算派生 duration → validateTimeline → 返回新对象”：
 * - 任何调用方都拿不到未通过 validateTimeline 契约的时间轴；
 * - 失败时抛 TimelineValidationError（或带中文原因的 Error），原时间轴不被修改；
 * - 保存仍走 timelineProject 的画布文档写入二次校验。
 */

export interface InsertClipInput {
  /** 显式指定轨道；指定后不再自动换轨，落点被占用时抛出 TimelineOverlapError。 */
  targetTrackId?: string;
  trackKind: TimelineTrackKind;
  assetRef: TimelineAssetRef;
  name?: string;
  /** 期望起点（timeline tick）。缺省轨道时会优先选区间空闲的同类型轨，全部占用则新建轨道。 */
  startTicks: number;
  /** 时间轴时长；必须 > 0，且由 trimOut - trimIn 决定。 */
  durationTicks: number;
  trimInTicks?: number;
}

export interface InsertClipResult {
  timeline: Timeline;
  trackId: string;
  clipId: string;
}

export interface ClipLocation {
  track: TimelineTrack;
  clip: TimelineClip;
  index: number;
}

export class TimelineOverlapError extends Error {
  constructor(message?: string) {
    super(message ?? translate("这个位置已有片段，请拖到空白位置或换一条同类型轨道"));
    this.name = "TimelineOverlapError";
  }
}

const trackKindLabels: Record<TimelineTrackKind, string> = {
  video: "视频",
  audio: "音频",
  text: "文字",
  effect: "效果",
};

const compatibleAssets: Record<TimelineTrackKind, readonly TimelineAssetKind[]> = {
  video: ["video", "image"],
  audio: ["audio", "video"],
  text: ["text"],
  effect: ["video", "image", "text"],
};

export function cloneTimeline(timeline: Timeline): Timeline {
  return structuredClone(timeline);
}

export function frameTicks(timeline: Timeline): number {
  return Math.max(1, Math.round((timeline.timebase * timeline.fps.denominator) / timeline.fps.numerator));
}

export function roundTicksToFrame(ticks: number, frame: number): number {
  return Math.round(ticks / frame) * frame;
}

export function trackKindForAsset(kind: TimelineAssetKind): TimelineTrackKind {
  if (kind === "audio") return "audio";
  if (kind === "text") return "text";
  return "video";
}

export function isAssetCompatible(trackKind: TimelineTrackKind, assetKind: TimelineAssetKind): boolean {
  return compatibleAssets[trackKind].includes(assetKind);
}

export function clipEnd(clip: TimelineClip): MediaTime {
  return addMediaTime(clip.start, clip.duration);
}

export function locateClip(timeline: Timeline, clipId: string): ClipLocation | undefined {
  for (const track of timeline.tracks) {
    const index = track.clips.findIndex(clip => clip.id === clipId);
    if (index >= 0) return { track, clip: track.clips[index]!, index };
  }
}

function finalize(draft: Timeline): Timeline {
  draft.duration = computeTimelineDuration(draft);
  const result = validateTimeline(draft);
  if (!result.ok) throw new TimelineValidationError(result.issues);
  return result.timeline!;
}

function clampTransition(clip: TimelineClip): void {
  if (!clip.transition) return;
  const duration = Math.min(clip.transition.duration.ticks, clip.duration.ticks);
  if (duration <= 0) delete clip.transition;
  else if (duration !== clip.transition.duration.ticks) clip.transition.duration = createMediaTime(duration, clip.start.timebase);
}

function safeTicks(value: number, field: string): number {
  if (!Number.isSafeInteger(value)) throw new Error(`${field} 必须是整数 tick`);
  return value;
}

function sortClips(track: TimelineTrack): void {
  track.clips.sort((left, right) => compareMediaTime(left.start, right.start));
}

function newTrackId(kind: TimelineTrackKind): string {
  return `track-${kind}-${crypto.randomUUID().slice(0, 8)}`;
}

function trackName(kind: TimelineTrackKind, index: number): string {
  if (kind === "audio") return translate("音频轨 {0}", { 0: index });
  if (kind === "text") return translate("文字轨 {0}", { 0: index });
  if (kind === "effect") return translate("效果轨 {0}", { 0: index });
  return translate("视频轨 {0}", { 0: index });
}

function newClipId(): string {
  return `clip-${crypto.randomUUID()}`;
}

export interface ClipDropResolution {
  /** 实际落点；起点落在能放下的空位里时向空位内收，保证片段完整放进空位。 */
  startTicks: number;
  /** 无法落下时为可直接展示的原因。 */
  error?: string;
}

function clipLabel(clip: TimelineClip): string {
  return clip.name?.trim() || translate("未命名片段");
}

function secondsText(ticks: number, timebase: number): string {
  return (Math.max(ticks, 1) / timebase).toFixed(2);
}

/**
 * 解析片段在目标轨道上的实际落点。
 * 起点落在空位里且空位放得下时，向空位内收（最多收到空位末端），
 * 避免“差几帧就提示已有片段”；起点压在片段上或空位不够长时给出可读原因。
 */
export function resolveClipDrop(
  track: TimelineTrack,
  startTicks: number,
  durationTicks: number,
  timebase: number,
  clipId?: string,
): ClipDropResolution {
  const start = Math.max(0, startTicks);
  const clips = clipId ? track.clips.filter(clip => clip.id !== clipId) : track.clips;
  const sorted = [...clips].sort((left, right) => compareMediaTime(left.start, right.start));
  const blocker = sorted.find(clip => start >= clip.start.ticks && start < clipEnd(clip).ticks);
  if (blocker) {
    return {
      startTicks: start,
      error: translate("这个位置被「{0}」占用，请拖到它前后的空白处，或换一条{1}轨", { 0: clipLabel(blocker), 1: trackKindLabels[track.kind] }),
    };
  }
  let gapStart = 0;
  let gapEnd = Number.MAX_SAFE_INTEGER;
  for (const clip of sorted) {
    if (clipEnd(clip).ticks <= start) gapStart = Math.max(gapStart, clipEnd(clip).ticks);
    else if (clip.start.ticks > start) {
      gapEnd = clip.start.ticks;
      break;
    }
  }
  const gapTicks = gapEnd - gapStart;
  if (gapTicks < durationTicks) {
    return {
      startTicks: start,
      error: translate("这个空位只有 {0} 秒，放不下 {1} 秒的片段；请拖到更长的空白处，或换一条{2}轨", { 0: secondsText(gapTicks, timebase), 1: secondsText(durationTicks, timebase), 2: trackKindLabels[track.kind] }),
    };
  }
  return { startTicks: Math.min(start, gapEnd - durationTicks) };
}

export interface FreeMoveTarget {
  /** 命中的同类型轨道；所有轨道都放不下时省略，由调用方新建轨道。 */
  trackId?: string;
  startTicks: number;
}

/** 空白处松手时的落点选择：优先回到能放下片段的同类型轨道空位，都放不下才新建轨道。 */
export function resolveFreeMoveTarget(timeline: Timeline, clipId: string, startTicks: number): FreeMoveTarget {
  const found = locateClip(timeline, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const start = Math.max(0, safeTicks(startTicks, "start"));
  const duration = found.clip.duration.ticks;
  const candidates: { trackId: string; startTicks: number; index: number }[] = [];
  for (const [index, track] of timeline.tracks.entries()) {
    if (track.kind !== found.track.kind || track.locked) continue;
    const drop = resolveClipDrop(track, start, duration, timeline.timebase, clipId);
    if (drop.error) continue;
    candidates.push({ trackId: track.id, startTicks: drop.startTicks, index });
  }
  // ACT: 优先精确保留请求起点；没有精确落点时再选位移最小的收拢落点，最后才由调用方新建轨道。
  const exact = candidates.find(item => item.startTicks === start);
  if (exact) return { trackId: exact.trackId, startTicks: exact.startTicks };
  const collapsed = [...candidates].sort((left, right) =>
    Math.abs(left.startTicks - start) - Math.abs(right.startTicks - start) || left.index - right.index)[0];
  if (collapsed) return { trackId: collapsed.trackId, startTicks: collapsed.startTicks };
  return { startTicks: start };
}

/** 在同类型轨道末尾追加一条空轨，名称按该类型已有轨道数量递增。 */
function createTrack(draft: Timeline, kind: TimelineTrackKind): TimelineTrack {
  const track: TimelineTrack = {
    id: newTrackId(kind),
    kind,
    name: trackName(kind, draft.tracks.filter(item => item.kind === kind).length + 1),
    clips: [],
  };
  draft.tracks.push(track);
  return track;
}

/**
 * 拖入资产：按 kind 选择/创建轨道，落点被占用时拒绝，生成合法 Clip。
 * assetRef 由调用方提供（指向画布资产），本函数只负责时间与轨道合法性。
 * 未指定 targetTrackId 时先找同类型、未锁定且区间空闲的轨道，全部被占用则新建一条同类型轨道。
 */
export function insertClip(timeline: Timeline, input: InsertClipInput): InsertClipResult {
  const duration = safeTicks(input.durationTicks, "duration");
  if (duration <= 0) throw new Error("片段时长必须大于 0");
  const trimIn = safeTicks(input.trimInTicks ?? 0, "trimIn");
  if (trimIn < 0) throw new Error("trimIn 不得为负");
  if (input.assetRef.sourceDuration && trimIn + duration > input.assetRef.sourceDuration.ticks) {
    throw new Error("trimOut 超出资产时长");
  }
  let start = Math.max(0, safeTicks(input.startTicks, "start"));
  const draft = cloneTimeline(timeline);
  const timebase = draft.timebase;
  let track: TimelineTrack | undefined;
  if (input.targetTrackId) {
    track = draft.tracks.find(item => item.id === input.targetTrackId);
    if (!track) throw new Error("目标轨道不存在");
    if (track.locked) throw new Error(`轨道「${track.name || track.id}」已锁定`);
    if (!isAssetCompatible(track.kind, input.assetRef.kind)) {
      throw new Error(`${trackKindLabels[track.kind]}轨不接受${input.assetRef.kind}资产`);
    }
    const drop = resolveClipDrop(track, start, duration, timebase);
    if (drop.error) throw new TimelineOverlapError(drop.error);
    start = drop.startTicks;
  } else {
    for (const item of draft.tracks) {
      if (item.kind !== input.trackKind || item.locked || !isAssetCompatible(item.kind, input.assetRef.kind)) continue;
      const drop = resolveClipDrop(item, start, duration, timebase);
      if (drop.error) continue;
      track = item;
      start = drop.startTicks;
      break;
    }
    if (!track) track = createTrack(draft, input.trackKind);
  }
  const id = newClipId();
  track.clips.push({
    id,
    ...(input.name ? { name: input.name } : {}),
    assetRef: input.assetRef,
    start: createMediaTime(start, timebase),
    duration: createMediaTime(duration, timebase),
    trimIn: createMediaTime(trimIn, timebase),
    trimOut: createMediaTime(trimIn + duration, timebase),
  });
  sortClips(track);
  return { timeline: finalize(draft), trackId: track.id, clipId: id };
}

export interface AddTrackResult {
  timeline: Timeline;
  trackId: string;
}

/** 显式新增一条指定类型的空轨道，供面板「添加轨道」使用。 */
export function addTrack(timeline: Timeline, kind: TimelineTrackKind): AddTrackResult {
  const draft = cloneTimeline(timeline);
  const track = createTrack(draft, kind);
  return { timeline: finalize(draft), trackId: track.id };
}

/** 移动片段到指定轨道/起点；跨轨时校验轨道与资产类型兼容。冲突由契约校验拒绝。 */
export function moveClip(timeline: Timeline, clipId: string, targetTrackId: string, startTicks: number): Timeline {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const target = draft.tracks.find(track => track.id === targetTrackId);
  if (!target) throw new Error("目标轨道不存在");
  if (target.locked) throw new Error(`轨道「${target.name || target.id}」已锁定`);
  if (!isAssetCompatible(target.kind, found.clip.assetRef.kind)) {
    throw new Error(`${trackKindLabels[target.kind]}轨不接受${found.clip.assetRef.kind}资产`);
  }
  const start = Math.max(0, safeTicks(startTicks, "start"));
  // ACT: 预览与提交共用 resolveClipDrop，落点向空位内收；只有起点压在片段上或空位不够长才拒绝。
  const drop = resolveClipDrop(target, start, found.clip.duration.ticks, draft.timebase, clipId);
  if (drop.error) throw new TimelineOverlapError(drop.error);
  const sourceTrackId = found.track.id;
  found.track.clips.splice(found.index, 1);
  found.clip.start = createMediaTime(drop.startTicks, draft.timebase);
  target.clips.push(found.clip);
  sortClips(target);
  if (sourceTrackId !== targetTrackId) dropEmptyTracks(draft, [sourceTrackId]);
  return finalize(draft);
}

/**
 * 拖到时间轴空白：按片段类型选择同类型、未锁定、目标区间空闲的轨道；
 * 没有可用轨道时新建一条同类型轨道。选择规则与 insertClip 保持一致。
 */
export function moveClipToFreeSpace(timeline: Timeline, clipId: string, startTicks: number): Timeline {
  const selection = resolveFreeMoveTarget(timeline, clipId, startTicks);
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const target = (selection.trackId ? draft.tracks.find(track => track.id === selection.trackId) : undefined)
    ?? createTrack(draft, found.track.kind);
  const sourceTrackId = found.track.id;
  found.track.clips.splice(found.index, 1);
  found.clip.start = createMediaTime(selection.startTicks, draft.timebase);
  target.clips.push(found.clip);
  sortClips(target);
  if (sourceTrackId !== target.id) dropEmptyTracks(draft, [sourceTrackId]);
  return finalize(draft);
}

/** 更新 trimIn/trimOut，并同步 start/duration；负值/越界由本函数与契约共同拦截。 */
export function updateClipTrim(
  timeline: Timeline,
  clipId: string,
  patch: { startTicks: number; trimInTicks: number; trimOutTicks: number },
): Timeline {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const { clip } = found;
  const start = safeTicks(patch.startTicks, "start");
  const trimIn = safeTicks(patch.trimInTicks, "trimIn");
  const trimOut = safeTicks(patch.trimOutTicks, "trimOut");
  if (start < 0) throw new Error("片段起点不得为负");
  if (trimIn < 0) throw new Error("trimIn 不得为负");
  if (trimOut <= trimIn) throw new Error("trimOut 必须大于 trimIn");
  if (clip.assetRef.sourceDuration && trimOut > clip.assetRef.sourceDuration.ticks) {
    throw new Error(`trimOut 不能超过资产时长 ${(clip.assetRef.sourceDuration.ticks / draft.timebase).toFixed(2)}s`);
  }
  clip.start = createMediaTime(start, draft.timebase);
  clip.trimIn = createMediaTime(trimIn, draft.timebase);
  clip.trimOut = createMediaTime(trimOut, draft.timebase);
  clip.duration = createMediaTime(trimOut - trimIn, draft.timebase);
  clampTransition(clip);
  return finalize(draft);
}

export interface ClipTimingPatch {
  startTicks?: number;
  trimInTicks?: number;
  trimOutTicks?: number;
}

export interface ClipSettingsPatch {
  /** null 表示移除字段，空字符串同样按移除处理。 */
  name?: string | null;
  enabled?: boolean;
  /** null 表示回到默认音量 1；其余按契约校验 >= 0。 */
  volume?: number | null;
  /** null 表示移除静态变换；传入对象时整体替换，不保留未提供的键。 */
  transform?: TimelineTransform | null;
  /** null 表示移除转场；duration 不得超过当前 clip.duration。 */
  transition?: TimelineTransition | null;
}

/**
 * 检查器的时间编辑：只改 start/trim，不改变轨道归属。
 * 与拖动 trim 的区别是这里允许用户分别编辑起点与入/出点，因此可能出现“入点后移但起点不动”的合法结果。
 */
export function updateClipTiming(timeline: Timeline, clipId: string, patch: ClipTimingPatch): Timeline {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const { clip } = found;
  const start = safeTicks(patch.startTicks ?? clip.start.ticks, "start");
  const trimIn = safeTicks(patch.trimInTicks ?? clip.trimIn.ticks, "trimIn");
  const trimOut = safeTicks(patch.trimOutTicks ?? clip.trimOut.ticks, "trimOut");
  if (start < 0) throw new Error("片段起点不得为负");
  if (trimIn < 0) throw new Error("trimIn 不得为负");
  if (trimOut <= trimIn) throw new Error("trimOut 必须大于 trimIn");
  if (clip.assetRef.sourceDuration && trimOut > clip.assetRef.sourceDuration.ticks) {
    throw new Error(`trimOut 不能超过资产时长 ${(clip.assetRef.sourceDuration.ticks / draft.timebase).toFixed(2)}s`);
  }
  clip.start = createMediaTime(start, draft.timebase);
  clip.trimIn = createMediaTime(trimIn, draft.timebase);
  clip.trimOut = createMediaTime(trimOut, draft.timebase);
  clip.duration = createMediaTime(trimOut - trimIn, draft.timebase);
  clampTransition(clip);
  return finalize(draft);
}

/** 检查器的非时间属性编辑；空对象同样走契约校验，避免写入非法 transform/transition。 */
export function updateClipSettings(timeline: Timeline, clipId: string, patch: ClipSettingsPatch): Timeline {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const { clip } = found;

  if (patch.name !== undefined) {
    if (patch.name === null || !patch.name.trim()) delete clip.name;
    else clip.name = patch.name.trim();
  }
  if (patch.enabled !== undefined) clip.enabled = patch.enabled;
  if (patch.volume !== undefined) {
    if (patch.volume === null) delete clip.volume;
    else {
      if (!Number.isFinite(patch.volume) || patch.volume < 0) throw new Error("音量必须是不小于 0 的数值");
      clip.volume = patch.volume;
    }
  }
  if (patch.transform !== undefined) {
    if (patch.transform === null) delete clip.transform;
    else clip.transform = structuredClone(patch.transform);
  }
  if (patch.transition !== undefined) {
    if (patch.transition === null) delete clip.transition;
    else {
      const transition = structuredClone(patch.transition);
      if (transition.duration.ticks <= 0) throw new Error("转场时长必须大于 0");
      if (transition.duration.ticks > clip.duration.ticks) throw new Error("转场时长不得超过片段时长");
      clip.transition = transition;
    }
  }
  return finalize(draft);
}

/** 字幕样式是时间轴级字段；空值删除该字段，回落到旧导出效果。 */
export function updateSubtitleStyle(timeline: Timeline, patch: Partial<TimelineSubtitleStyle>): Timeline {
  const draft = cloneTimeline(timeline);
  const style: TimelineSubtitleStyle = { ...(draft.subtitleStyle ?? {}) };
  for (const [key, value] of Object.entries(patch) as [keyof TimelineSubtitleStyle, unknown][]) {
    if (value === undefined || value === "") delete style[key];
    else (style as Record<string, unknown>)[key] = value;
  }
  if (Object.keys(style).length) draft.subtitleStyle = style;
  else delete draft.subtitleStyle;
  return finalize(draft);
}

export interface TrackSettingsPatch {
  hidden?: boolean;
  muted?: boolean;
}

export function updateTrackSettings(timeline: Timeline, trackId: string, patch: TrackSettingsPatch): Timeline {
  const draft = cloneTimeline(timeline);
  const track = draft.tracks.find(item => item.id === trackId);
  if (!track) throw new Error("轨道不存在，可能已被删除");
  if (patch.hidden !== undefined) track.hidden = patch.hidden;
  if (patch.muted !== undefined) track.muted = patch.muted;
  return finalize(draft);
}

/** 删除片段；轨道因此变空且不是最后一条时一并回收，避免越编辑空轨越多。 */
export function removeClip(timeline: Timeline, clipId: string): Timeline {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  found.track.clips.splice(found.index, 1);
  dropEmptyTracks(draft, [found.track.id]);
  return finalize(draft);
}

// ACT: 只回收本次操作变空的源轨道，不碰用户刚手动新建、还没放素材的轨道。
function dropEmptyTracks(draft: Timeline, candidates: string[]): void {
  if (draft.tracks.length <= 1) return;
  draft.tracks = draft.tracks.filter(track => track.clips.length > 0 || !candidates.includes(track.id));
}

/** 新建一个无源文件的文字占位片段，供「新建片段」命令在没有画布资产选择时使用。 */
export function createPlaceholderClip(timeline: Timeline, startTicks: number): InsertClipResult {
  const durationTicks = Math.max(frameTicks(timeline), Math.round(timeline.timebase * 3));
  return insertClip(timeline, {
    trackKind: "text",
    assetRef: { assetId: `text-${crypto.randomUUID().slice(0, 8)}`, kind: "text" },
    name: translate("文字片段"),
    startTicks,
    durationTicks,
  });
}

/**
 * 在播放头位置切分片段；UI 与 Agent 共用同一规则：切点吸附到帧边界，左右至少各保留一帧。
 * 公共实现保证不会产生零帧片段，调用方不再各自补判断。
 */
export function splitClipAt(timeline: Timeline, clipId: string, atTicks: number): { timeline: Timeline; leftId: string; rightId: string } {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const { clip, track, index } = found;
  const frame = frameTicks(draft);
  const at = roundTicksToFrame(safeTicks(atTicks, "播放头"), frame);
  const end = clipEnd(clip).ticks;
  const leftDuration = at - clip.start.ticks;
  const rightDuration = end - at;
  if (leftDuration <= 0 || rightDuration <= 0) throw new Error("播放头必须位于片段内部才能切分");
  if (leftDuration < frame || rightDuration < frame) throw new Error("切分后左右两侧都必须至少保留一帧");
  const rightTrimIn = clip.trimIn.ticks + leftDuration;
  const originalTrimOut = clip.trimOut;
  const right: TimelineClip = {
    ...structuredClone(clip),
    id: newClipId(),
    ...(clip.name ? { name: translate("{0}（后段）", { 0: clip.name }) } : {}),
    start: createMediaTime(at, draft.timebase),
    duration: createMediaTime(rightDuration, draft.timebase),
    trimIn: createMediaTime(rightTrimIn, draft.timebase),
    trimOut: createMediaTime(originalTrimOut.ticks, draft.timebase),
  };
  clip.trimOut = createMediaTime(clip.trimIn.ticks + leftDuration, draft.timebase);
  clip.duration = createMediaTime(leftDuration, draft.timebase);
  clampTransition(clip);
  clampTransition(right);
  track.clips.splice(index + 1, 0, right);
  sortClips(track);
  return { timeline: finalize(draft), leftId: clip.id, rightId: right.id };
}

/**
 * 重新链接缺失片段到新资产：只替换 assetRef，保留片段位置与入点。
 * 新资产源时长已知且比当前 trimOut 短时同步收缩 trimOut，避免产生越界数据。
 */
export function relinkClipAsset(timeline: Timeline, clipId: string, assetRef: TimelineAssetRef): Timeline {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  if (!isAssetCompatible(found.track.kind, assetRef.kind)) {
    throw new Error(`${trackKindLabels[found.track.kind]}轨不接受${assetRef.kind}资产`);
  }
  const { clip } = found;
  clip.assetRef = structuredClone(assetRef);
  const source = assetRef.sourceDuration?.ticks;
  if (source !== undefined) {
    if (source <= clip.trimIn.ticks) throw new Error("新资产时长不足以容纳当前入点");
    if (clip.trimOut.ticks > source) {
      clip.trimOut = createMediaTime(source, draft.timebase);
      clip.duration = createMediaTime(source - clip.trimIn.ticks, draft.timebase);
      clampTransition(clip);
    }
  }
  return finalize(draft);
}

/**
 * 探测到真实源时长后回填 assetRef.sourceDuration。
 * 若真实时长比当前 trimOut 短，同步收缩 trimOut，保证不出现“越界但内存里能过”的中间态。
 * `untrimmedTrimOutTicks` 为拖入时的默认出点；用户尚未调整入/出点时把片段延长到完整源时长。
 */
export type ClipTrimOrigin = "full" | "default" | "manual" | "unknown";

/**
 * 识别旧片段的裁剪来源，只用于提示和用户主动恢复，不自动改时间轴：
 * - full：当前引用已经覆盖完整源时长；
 * - default：入点为 0 且出点正好等于当时请求时长，属于生成时为凑时长做的默认裁剪；
 * - manual：入点后移或出点与请求时长不一致，视为用户主动裁剪；
 * - unknown：缺少请求时长或源时长，无法判断。
 */
export function classifyClipTrim(clip: TimelineClip, frame: number): ClipTrimOrigin {
  const source = clip.assetRef.sourceDuration?.ticks;
  if (source === undefined || source <= 0) return "unknown";
  if (clip.trimOut.ticks >= source) return "full";
  if (clip.trimIn.ticks > 0) return "manual";
  const requested = clip.assetRef.requestedDurationSeconds;
  if (requested === undefined) return "unknown";
  const requestedTicks = roundTicksToFrame(Math.round(requested * clip.start.timebase), frame);
  // ACT: 只有出点精确等于请求时长才认定为默认裁剪；其他更短值可能来自用户微调，归入无法判断，不能自动恢复。
  if (Math.abs(clip.trimOut.ticks - requestedTicks) <= 1) return "default";
  return "unknown";
}

/** 用户确认恢复完整源时长；只允许 default 裁剪，manual/unknown 不自动改动。 */
export function restoreNaturalClipDuration(timeline: Timeline, clipId: string): Timeline {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const { clip } = found;
  if (classifyClipTrim(clip, frameTicks(draft)) !== "default") throw new Error("该片段不是默认裁剪，未自动恢复完整片长");
  const source = clip.assetRef.sourceDuration!.ticks;
  clip.trimOut = createMediaTime(source, draft.timebase);
  clip.duration = createMediaTime(source - clip.trimIn.ticks, draft.timebase);
  clampTransition(clip);
  return finalize(draft);
}

export function applySourceDuration(
  timeline: Timeline,
  clipId: string,
  sourceTicks: number,
  untrimmedTrimOutTicks?: number,
): Timeline {
  const draft = cloneTimeline(timeline);
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const { clip } = found;
  const source = safeTicks(sourceTicks, "sourceDuration");
  if (source <= 0) throw new Error("资产时长必须大于 0");
  if (source <= clip.trimIn.ticks) return cloneTimeline(timeline); // 探测值不可信时不写入，避免制造非法 trim。
  clip.assetRef.sourceDuration = createMediaTime(source, draft.timebase);
  if (clip.trimOut.ticks > source) {
    clip.trimOut = createMediaTime(source, draft.timebase);
    clip.duration = createMediaTime(source - clip.trimIn.ticks, draft.timebase);
    clampTransition(clip);
  } else if (
    untrimmedTrimOutTicks !== undefined
    && clip.trimIn.ticks === 0
    && clip.trimOut.ticks === untrimmedTrimOutTicks
    && clip.duration.ticks === untrimmedTrimOutTicks
    && source > untrimmedTrimOutTicks
  ) {
    clip.trimOut = createMediaTime(source, draft.timebase);
    clip.duration = createMediaTime(source, draft.timebase);
    clampTransition(clip);
  }
  return finalize(draft);
}
