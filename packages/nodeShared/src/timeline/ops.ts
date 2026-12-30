import { TimelineValidationError, validateTimeline } from "./validate.ts";
import { findTimelineEffect, clipSupportsEffectScope, maxClipEffects, normalizeTimelineEffectParams, timelineEffectPreviewStyle } from "./effects.ts";
import type { TimelineEffectDefinition, TimelineEffectPreviewStyle } from "./effects.ts";
import {
  addMediaTime,
  audioLimiterBounds,
  clipSpeed,
  compareMediaTime,
  createMediaTime,
  evaluateAnimationCurve,
  isMarkerColor,
  loudnessTargetLufsBounds,
  masterAudioVolumeDbBounds,
  maxClipSpeed,
  maxMarkerLabelLength,
  maxMasterEffects,
  minClipSpeed,
  sortTimelineMarkers,
  sourceWindowToTimelineTicks,
  timelineTicksToSourceTicks,
  type AnimationCurve,
  type AnimationProperty,
  type Keyframe,
  type MediaTime,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAssetRef,
  type TimelineAudioBus,
  type TimelineAudioLimiter,
  type TimelineClip,
  type TimelineClipEffect,
  type TimelineDucking,
  type TimelineEasing,
  type TimelineEffectParams,
  type TimelineMarker,
  type TimelineMasterAudio,
  type TimelineMulticamAngle,
  type TimelineMulticamGroup,
  type TimelineMulticamSwitch,
  type TimelineMulticamSwitches,
  type TimelineSeamTransition,
  type TimelineSeamTransitionKind,
  type TimelineTimeMapPoint,
  type TimelineTrack,
  type TimelineTrackKind,
  type TimelineTransform,
  type TimelineTransition,
  type TimelineSubtitleStyle,
} from "./types.ts";
import { computeTimelineDuration } from "./serialize.ts";
import { applyPlacementShifts, resolveOverwrites, resolvePlacementPlan, resolveTrimBounds, type PlacementMode, type PlacementOverwrite, type PlacementPlan, type TrimBounds } from "./plan.ts";
import { syncFollowedClips } from "./follow.ts";

/**
 * 时间轴编辑操作。
 *
 * 所有操作都是“克隆 → 变更 → 重算派生 duration → validateTimeline → 返回新对象”：
 * - 任何调用方都拿不到未通过 validateTimeline 契约的时间轴；
 * - 失败时抛 TimelineValidationError（或带中文原因的 Error），原时间轴不被修改；
 * - 保存仍走 timelineProject 的画布文档写入二次校验。
 */

export interface InsertClipInput {
  /** 显式指定轨道；指定后不再自动换轨。 */
  targetTrackId?: string;
  trackKind: TimelineTrackKind;
  assetRef: TimelineAssetRef;
  name?: string;
  /** 期望起点（timeline tick）。缺省轨道时会优先选区间空闲的同类型轨，全部占用则新建轨道。 */
  startTicks: number;
  /** 时间轴时长；必须 > 0，且由 trimOut - trimIn 决定。 */
  durationTicks: number;
  trimInTicks?: number;
  /** 文字/字幕正文；缺省回退 name，供字幕批量导入直接写入。 */
  text?: string;
  /** 落位模式：auto 碰撞时插入后推，fit 只放空位，free 夹到最近合法位。 */
  mode?: PlacementMode;
  /** 未指定轨道且现有轨都放不下时是否新建同类型轨；仅字幕批量/占位/显式 Agent 创建使用。 */
  allowNewTrack?: boolean;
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
  readonly code: string;

  constructor(message?: string, code = "no-space") {
    super(message ?? "这个位置已有片段，请拖到空白位置或换一条同类型轨道");
    this.name = "TimelineOverlapError";
    this.code = code;
  }
}

const trackKindLabels: Record<TimelineTrackKind, string> = {
  video: "视频",
  audio: "音频",
  text: "文字",
  effect: "效果",
};

const compatibleAssets: Record<TimelineTrackKind, readonly TimelineAssetKind[]> = {
  video: ["video", "image", "timeline"],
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

/** 源窗口按片段速度换算成时间轴时长（tick）；所有重算 duration 的入口共用这一条公式。 */
export function clipTimelineDurationTicks(clip: TimelineClip): number {
  return sourceWindowToTimelineTicks(clip.trimOut.ticks - clip.trimIn.ticks, clipSpeed(clip));
}

/** 时间轴至少一帧对应的源窗口 tick；快放时更长、慢放时更短。 */
function minimumSourceWindowTicks(timeline: Timeline, speed: number): number {
  return Math.max(1, Math.round(frameTicks(timeline) * speed));
}

/** 按源窗口与速度重写 duration；调用方负责边界校验与淡变夹取。 */
/** 多机位角度片段被组内切换引用：单独移动/裁剪/切分会破坏角度窗口语义，命令层直接拒绝。 */
function assertNotMulticamAngleClip(draft: Timeline, clipId: string, action: string): void {
  const group = (draft.multicamGroups ?? []).find(item => item.angles.some(angle => angle.clipId === clipId));
  if (!group) return;
  throw new Error(`片段属于多机位组「${group.name ?? group.id}」，不能单独${action}；请先在多机位面板移除该角度或删除组`);
}

function resyncClipDuration(clip: TimelineClip): void {
  // ACT: 速度曲线片段的时长由曲线末点定义，裁剪/改源时长会让曲线与源窗口脱钩；统一在入口拒绝并要求先清曲线。
  if (clip.timeMap !== undefined) throw new Error("该片段使用速度曲线，不支持按源窗口重算时长；请先清除速度曲线再调整裁剪或源时长");
  clip.duration = createMediaTime(clipTimelineDurationTicks(clip), clip.start.timebase);
}

export function locateClip(timeline: Timeline, clipId: string): ClipLocation | undefined {
  for (const track of timeline.tracks) {
    const index = track.clips.findIndex(clip => clip.id === clipId);
    if (index >= 0) return { track, clip: track.clips[index]!, index };
  }
}

/**
 * 级联清理引用已删除片段的接缝转场。
 * ACT: 任何删除片段的入口（removeClip/removeTrack/覆盖落位/波纹删除）都只在这一处收口，
 * 避免时间轴里留下引用不存在片段的接缝；剩余接缝若不再严格相邻，由 validateTimeline 明确报错。
 */
function pruneDanglingSeamTransitions(draft: Timeline): void {
  const seams = draft.seamTransitions;
  if (!seams?.length) {
    if (seams !== undefined) delete draft.seamTransitions;
    return;
  }
  const clipIds = new Set<string>();
  for (const track of draft.tracks) {
    for (const clip of track.clips) clipIds.add(clip.id);
  }
  const kept = seams.filter(seam => clipIds.has(seam.leftClipId) && clipIds.has(seam.rightClipId));
  if (kept.length === seams.length) return;
  if (kept.length) draft.seamTransitions = kept;
  else delete draft.seamTransitions;
}

/**
 * 级联清理引用已删除轨道的自动闪避。
 * ACT: 删除轨道（removeTrack/波纹删除回收空轨）都走 finalizeTimelineDraft，
 * 这里统一清掉指向不存在触发轨的 ducking，避免整份时间轴因悬挂引用校验失败。
 */
function pruneDanglingDucking(draft: Timeline): void {
  const trackIds = new Set(draft.tracks.map(track => track.id));
  for (const track of draft.tracks) {
    if (track.ducking && !trackIds.has(track.ducking.triggerTrackId)) delete track.ducking;
  }
}

/**
 * 级联清理引用已删除片段的多机位角度。
 * ACT: 删除片段/轨道的入口很多（removeClip/removeTrack/覆盖落位/波纹删除），统一在这里收口：
 * 把不存在的角度移出组，剩余角度的序号随之收敛；组不足 2 个角度时整组删除并清掉切换列表，
 * 不留下指向不存在片段或组的多机位数据。
 */
function pruneDanglingMulticam(draft: Timeline): void {
  // ACT: 空数组与缺省等价，先删字段，避免命令结果里留下没有意义的空多机位字段。
  if (!draft.multicamGroups?.length) delete draft.multicamGroups;
  if (!draft.multicamSwitches?.length) delete draft.multicamSwitches;
  const entries = draft.multicamSwitches;
  const groups = draft.multicamGroups;
  if (!groups && !entries) return;
  const clipIds = new Set<string>();
  for (const track of draft.tracks) {
    for (const clip of track.clips) clipIds.add(clip.id);
  }
  const keptGroups: TimelineMulticamGroup[] = [];
  const groupInfo = new Map<string, { mapping: number[]; startTicks: number; endTicks: number; anglesRemoved: boolean }>();
  for (const group of groups ?? []) {
    const keptAngles: TimelineMulticamAngle[] = [];
    const mapping: number[] = [];
    let startTicks: number | undefined;
    let endTicks: number | undefined;
    group.angles.forEach((angle, index) => {
      if (!clipIds.has(angle.clipId)) {
        mapping[index] = -1;
        return;
      }
      mapping[index] = keptAngles.length;
      keptAngles.push(angle);
      const located = locateClip(draft, angle.clipId);
      if (!located) return;
      const clipStart = located.clip.start.ticks;
      const clipEnd = clipStart + located.clip.duration.ticks;
      startTicks = startTicks === undefined ? clipStart : Math.min(startTicks, clipStart);
      endTicks = endTicks === undefined ? clipEnd : Math.max(endTicks, clipEnd);
    });
    if (keptAngles.length < 2 || startTicks === undefined || endTicks === undefined) continue;
    keptGroups.push({ ...group, angles: keptAngles });
    groupInfo.set(group.id, { mapping, startTicks, endTicks, anglesRemoved: keptAngles.length !== group.angles.length });
  }
  if (keptGroups.length) draft.multicamGroups = keptGroups;
  else delete draft.multicamGroups;
  if (!entries?.length) {
    if (entries !== undefined) delete draft.multicamSwitches;
    return;
  }
  const keptEntries: TimelineMulticamSwitches[] = [];
  for (const entry of entries) {
    const info = groupInfo.get(entry.groupId);
    if (!info) continue;
    const group = keptGroups.find(item => item.id === entry.groupId)!;
    const switches: TimelineMulticamSwitch[] = entry.switches.map(point => {
      const oldIndex = point.angleIndex ?? 0;
      const mapped = info.mapping[oldIndex];
      const angleIndex = mapped !== undefined && mapped >= 0
        ? mapped
        : Math.min(Math.max(0, oldIndex), group.angles.length - 1);
      return { atTicks: point.atTicks, ...(angleIndex !== 0 ? { angleIndex } : {}) };
    });
    if (!info.anglesRemoved) {
      keptEntries.push({ groupId: entry.groupId, switches });
      continue;
    }
    // ACT: 角度减少后覆盖区间可能收缩，切换点收进新区间并把首个切换点钉在组起点，避免残留越界数据。
    const adjusted = switches.filter(point => point.atTicks >= info.startTicks && point.atTicks <= info.endTicks);
    if (!adjusted.length || adjusted[0]!.atTicks !== info.startTicks) adjusted.unshift({ atTicks: info.startTicks });
    const normalized: TimelineMulticamSwitch[] = [];
    for (const point of adjusted) {
      const last = normalized[normalized.length - 1];
      // 同一 tick 只保留后写入的角度，维持严格升序。
      if (last && point.atTicks <= last.atTicks) normalized[normalized.length - 1] = point;
      else normalized.push(point);
    }
    keptEntries.push({ groupId: entry.groupId, switches: normalized });
  }
  if (keptEntries.length) draft.multicamSwitches = keptEntries;
  else delete draft.multicamSwitches;
}

export interface FinalizeTimelineOptions {
  /** 本次编辑前的时间轴；给出后按差异同步跟随字幕（移动/裁剪/切分/删除源片段）。 */
  before?: Timeline;
  /** 收集跟随同步产生的面向用户提示；不传时提示被丢弃。 */
  warnings?: string[];
}

/**
 * 对整份 draft 重算派生时长并做契约校验。
 * 单条入口与批量入口都只在最后调用一次，批量内不再逐条 clone/validate。
 * 给出 before 时先按差异同步跟随字幕，再清理悬挂引用并校验。
 */
export function finalizeTimelineDraft(draft: Timeline, options: FinalizeTimelineOptions = {}): Timeline {
  if (options.before) {
    // ACT: 同步必须无条件执行；可选收集器只决定提示是否保留。
    const warnings = syncFollowedClips(options.before, draft);
    options.warnings?.push(...warnings);
  }
  pruneDanglingSeamTransitions(draft);
  pruneDanglingDucking(draft);
  pruneDanglingMulticam(draft);
  draft.duration = computeTimelineDuration(draft);
  const result = validateTimeline(draft);
  if (!result.ok) throw new TimelineValidationError(result.issues);
  return result.timeline!;
}

/** 片段时长变化后统一夹取音频淡变：每侧不超过 duration，双侧之和不超过 duration。 */
export function clampAudioFade(clip: TimelineClip): void {
  const fade = clip.audioFade;
  if (!fade) return;
  const duration = clip.duration.ticks;
  const clampSide = (value?: MediaTime) => value ? Math.min(Math.max(0, value.ticks), duration) : undefined;
  let fadeIn = clampSide(fade.fadeIn);
  let fadeOut = clampSide(fade.fadeOut);
  if (fadeIn !== undefined && fadeOut !== undefined && fadeIn + fadeOut > duration) {
    // 优先保留淡入；把淡出压到剩余时长，避免任一侧越界导致整笔编辑失败。
    fadeOut = Math.max(0, duration - fadeIn);
  }
  if (fadeIn === undefined && fadeOut === undefined) {
    delete clip.audioFade;
  } else {
    clip.audioFade = {
      fadeIn: createMediaTime(fadeIn ?? 0, clip.start.timebase),
      fadeOut: createMediaTime(fadeOut ?? 0, clip.start.timebase),
    };
  }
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

function assertTrackUnlocked(track: TimelineTrack): void {
  if (track.locked) throw new Error(`轨道「${track.name || track.id}」已锁定`);
}

function sortClips(track: TimelineTrack): void {
  track.clips.sort((left, right) => compareMediaTime(left.start, right.start));
}

function newTrackId(kind: TimelineTrackKind): string {
  return `track-${kind}-${crypto.randomUUID().slice(0, 8)}`;
}

function trackName(kind: TimelineTrackKind, index: number): string {
  if (kind === "audio") return `音频轨 ${index}`;
  if (kind === "text") return `文字轨 ${index}`;
  if (kind === "effect") return `效果轨 ${index}`;
  return `视频轨 ${index}`;
}

function newClipId(): string {
  return `clip-${crypto.randomUUID()}`;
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
  const result = insertClips(timeline, [input]);
  return { ...result.results[0]!, timeline: result.timeline };
}

export interface InsertClipPlacement {
  trackId: string;
  clipId: string;
}

export interface InsertClipsResult {
  timeline: Timeline;
  results: InsertClipPlacement[];
}

/**
 * 批量插入：整批只克隆、排序与契约校验一次，失败时原时间轴不变。
 * 单条语义与 insertClip 相同（同一落点规则、同一自动建轨规则）。
 */
export function insertClips(timeline: Timeline, inputs: readonly InsertClipInput[]): InsertClipsResult {
  if (!inputs.length) return { timeline, results: [] };
  const draft = cloneTimeline(timeline);
  const results = inputs.map(input => insertClipIntoDraft(draft, input));
  // 只在整批结束后排序一次，避免每条插入都重排整条轨道。
  for (const trackId of new Set(results.map(result => result.trackId))) {
    const track = draft.tracks.find(item => item.id === trackId);
    if (track) sortClips(track);
  }
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), results };
}

/** 在已克隆的 draft 上插入单个片段并立即重排目标轨；与 insertClips 的单条语义一致。 */
function insertClipInDraft(draft: Timeline, input: InsertClipInput): InsertClipPlacement {
  const placement = insertClipIntoDraft(draft, input);
  const track = draft.tracks.find(item => item.id === placement.trackId);
  if (track) sortClips(track);
  return placement;
}

function insertClipIntoDraft(draft: Timeline, input: InsertClipInput): InsertClipPlacement {
  // ACT: 效果轨不参与合成与导出，不允许再往效果轨（或按效果轨类型）插入片段。
  if (input.trackKind === "effect") throw new Error("效果轨不参与合成，不能插入片段；请改用视频轨或文字轨");
  // ACT: 嵌套序列整体是一段画面，只能放视频轨；正文、效果与定格都由嵌套内部处理。
  if (input.assetRef.kind === "timeline") {
    if (input.trackKind !== "video") throw new Error("嵌套序列只能插入视频轨，音频/文字/效果轨不支持");
    if (!input.assetRef.canvasPath) throw new Error("嵌套序列资产必须提供 canvasPath（相对工作区的画布路径）");
    if (input.text !== undefined) throw new Error("嵌套序列片段不支持文字正文，请进入嵌套序列内部添加文字");
  }
  const duration = safeTicks(input.durationTicks, "duration");
  if (duration <= 0) throw new Error("片段时长必须大于 0");
  const trimIn = safeTicks(input.trimInTicks ?? 0, "trimIn");
  if (trimIn < 0) throw new Error("trimIn 不得为负");
  if (input.assetRef.sourceDuration && trimIn + duration > input.assetRef.sourceDuration.ticks) {
    throw new Error("trimOut 超出资产时长");
  }
  const start = Math.max(0, safeTicks(input.startTicks, "start"));
  const timebase = draft.timebase;
  const mode = input.mode ?? "auto";
  let track: TimelineTrack | undefined;
  let plan: PlacementPlan | undefined;
  if (input.targetTrackId) {
    track = draft.tracks.find(item => item.id === input.targetTrackId);
    if (!track) throw new Error("目标轨道不存在");
    if (track.kind === "effect") throw new Error("效果轨不参与合成，不能插入片段；请改用视频轨或文字轨");
    if (track.locked) throw new Error(`轨道「${track.name || track.id}」已锁定`);
    if (!isAssetCompatible(track.kind, input.assetRef.kind)) {
      throw new Error(input.assetRef.kind === "timeline" && track.kind !== "video"
        ? "嵌套序列只能放到视频轨上，音频/文字/效果轨不支持"
        : `${trackKindLabels[track.kind]}轨不接受${input.assetRef.kind}资产`);
    }
    plan = resolvePlacementPlan(draft, {
      trackId: track.id,
      startTicks: start,
      durationTicks: duration,
      mode,
      compatible: true,
    });
    if (plan.invalid) throw new TimelineOverlapError(plan.invalid.message, plan.invalid.code);
  } else {
    // ACT: 未指定轨道时只在已有轨道里找空位；没有任何轨道或显式 allowNewTrack 才建轨，避免碰撞时静默加轨。
    // 覆盖模式没有指定轨道可覆盖，落到第一条可用的同类型轨。
    for (const item of draft.tracks) {
      if (item.kind !== input.trackKind || item.locked || !isAssetCompatible(item.kind, input.assetRef.kind)) continue;
      const candidate = resolvePlacementPlan(draft, {
        trackId: item.id,
        startTicks: start,
        durationTicks: duration,
        mode: mode === "overwrite" ? "overwrite" : mode === "free" ? "free" : "fit",
        compatible: true,
      });
      if (candidate.invalid) continue;
      track = item;
      plan = candidate;
      break;
    }
    if (!track) {
      if (!draft.tracks.length || input.allowNewTrack) track = createTrack(draft, input.trackKind);
      else throw new TimelineOverlapError("没有可放下的轨道，请拖到具体轨道或新建轨道", "no-space");
    }
  }
  const placedStart = plan ? plan.startTicks : start;
  if (plan) {
    applyPlacementOverwrites(draft, plan.overwrites);
    applyPlacementShifts(draft, plan);
  }
  const id = newClipId();
  track.clips.push({
    id,
    ...(input.name ? { name: input.name } : {}),
    ...(input.text !== undefined ? { text: input.text } : {}),
    assetRef: input.assetRef,
    start: createMediaTime(placedStart, timebase),
    duration: createMediaTime(duration, timebase),
    trimIn: createMediaTime(trimIn, timebase),
    trimOut: createMediaTime(trimIn + duration, timebase),
  });
  return { trackId: track.id, clipId: id };
}

export interface AddTrackResult {
  timeline: Timeline;
  trackId: string;
}

/** 显式新增一条指定类型的空轨道，供面板「添加轨道」使用。 */
export function addTrack(timeline: Timeline, kind: TimelineTrackKind): AddTrackResult {
  const draft = cloneTimeline(timeline);
  const trackId = addTrackInDraft(draft, kind);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), trackId };
}

function addTrackInDraft(draft: Timeline, kind: TimelineTrackKind): string {
  // ACT: 效果轨合成尚未完成，导出会整条跳过；先关闭新建入口，旧工程里的效果轨仍按只读保留。
  if (kind === "effect") throw new Error("效果轨合成尚未完成，暂不支持新建；请把效果加到视频轨的视频或图片片段上");
  return createTrack(draft, kind).id;
}

/** 移动片段到指定轨道/起点；跨轨时校验轨道与资产类型兼容。 */
export function moveClip(
  timeline: Timeline,
  clipId: string,
  targetTrackId: string,
  startTicks: number,
  mode: PlacementMode = "auto",
): Timeline {
  const draft = cloneTimeline(timeline);
  moveClipInDraft(draft, clipId, targetTrackId, startTicks, mode);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function moveClipInDraft(
  draft: Timeline,
  clipId: string,
  targetTrackId: string,
  startTicks: number,
  mode: PlacementMode = "auto",
): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  assertNotMulticamAngleClip(draft, clipId, "移动");
  const target = draft.tracks.find(track => track.id === targetTrackId);
  if (!target) throw new Error("目标轨道不存在");
  if (target.locked) throw new Error(`轨道「${target.name || target.id}」已锁定`);
  if (!isAssetCompatible(target.kind, found.clip.assetRef.kind)) {
    throw new Error(`${trackKindLabels[target.kind]}轨不接受${found.clip.assetRef.kind}资产`);
  }
  const start = Math.max(0, safeTicks(startTicks, "start"));
  // ACT: 预览与提交共用同一份计划，避免拖动时显示“能放”、松手才校验失败。
  const plan = resolvePlacementPlan(draft, {
    trackId: target.id,
    startTicks: start,
    durationTicks: found.clip.duration.ticks,
    mode,
    movingClipId: clipId,
    compatible: true,
  });
  if (plan.invalid) throw new TimelineOverlapError(plan.invalid.message, plan.invalid.code);
  const sourceTrackId = found.track.id;
  found.track.clips.splice(found.index, 1);
  // ACT: 覆盖计划里的片段 id 都是静止片段；先摘掉被移动片段再套用，避免同轨移动把自己旧的副本算进去。
  applyPlacementOverwrites(draft, plan.overwrites);
  applyPlacementShifts(draft, plan);
  found.clip.start = createMediaTime(plan.startTicks, draft.timebase);
  target.clips.push(found.clip);
  sortClips(target);
  if (sourceTrackId !== targetTrackId) dropEmptyTracks(draft, [sourceTrackId]);
}

export interface MoveClipsResult {
  timeline: Timeline;
  affectedClipIds: string[];
  affectedTrackIds: string[];
  /** 跟随字幕同步产生的面向用户提示，例如同轨推挤。 */
  warnings: string[];
}

/**
 * 多选整组移动：组内相对位置不变，碰到已有片段时从组尾整体后推。
 * 只有被按住的那一段可以换轨；其余片段留在原轨，随整组作刚性时间位移。
 */
export function moveClips(
  timeline: Timeline,
  clipIds: readonly string[],
  targetTrackId: string,
  anchorClipId: string,
  anchorStartTicks: number,
  mode: PlacementMode = "auto",
): MoveClipsResult {
  const draft = cloneTimeline(timeline);
  const warnings: string[] = [];
  const affected = moveClipsInDraft(draft, clipIds, targetTrackId, anchorClipId, anchorStartTicks, mode);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline, warnings }), ...affected, warnings };
}

/**
 * 在 draft 上直接执行整组移动并返回受影响对象；预览也走这里，保证“预览即提交”。
 * 只改传入 draft，不单独做契约校验（预览不需要，提交由 moveClips 统一 finalize）。
 */
export function moveClipsInDraft(
  draft: Timeline,
  clipIds: readonly string[],
  targetTrackId: string,
  anchorClipId: string,
  anchorStartTicks: number,
  mode: PlacementMode = "auto",
): { affectedClipIds: string[]; affectedTrackIds: string[] } {
  const uniqueIds = [...new Set(clipIds)];
  if (!uniqueIds.includes(anchorClipId)) throw new Error("被拖动的片段不在多选范围内");
  const locations = uniqueIds.map(clipId => {
    const found = locateClip(draft, clipId);
    if (!found) throw new Error("片段不存在，可能已被删除");
    assertTrackUnlocked(found.track);
    assertNotMulticamAngleClip(draft, clipId, "移动");
    return found;
  });
  const anchor = locations.find(item => item.clip.id === anchorClipId)!;
  const target = draft.tracks.find(track => track.id === targetTrackId);
  if (!target) throw new Error("目标轨道不存在");
  if (target.locked) throw new Error(`轨道「${target.name || target.id}」已锁定`);
  if (!isAssetCompatible(target.kind, anchor.clip.assetRef.kind)) {
    throw new Error(`${trackKindLabels[target.kind]}轨不接受${anchor.clip.assetRef.kind}资产`);
  }
  const requestedDelta = safeTicks(anchorStartTicks, "start") - anchor.clip.start.ticks;
  // 整组不能推到负时间：按组内最早起点夹住位移量，组内相对位置保持不变。
  const minStart = Math.min(...locations.map(item => item.clip.start.ticks));
  const delta = Math.max(requestedDelta, -minStart);
  const moving = locations.map(({ clip, track }) => ({
    clip: structuredClone(clip),
    sourceTrackId: track.id,
    desiredStart: clip.start.ticks + delta,
  }));
  const movingIds = new Set(uniqueIds);
  const groups = new Map<string, typeof moving>();
  for (const item of moving) {
    const destination = item.clip.id === anchorClipId ? targetTrackId : item.sourceTrackId;
    const group = groups.get(destination);
    if (group) group.push(item);
    else groups.set(destination, [item]);
  }
  // 先按目标轨生成落位计划；free 需要跨轨合并禁止位移区间后才能统一落位，所以此时只算不改。
  const plans = [...groups].map(([trackId, group]) => {
    const track = draft.tracks.find(item => item.id === trackId);
    if (!track) throw new Error("目标轨道不存在");
    const desired = group
      .map(item => ({ item, startTicks: item.desiredStart, endTicks: item.desiredStart + item.clip.duration.ticks }))
      .sort((left, right) => left.startTicks - right.startTicks);
    const boxStart = desired[0]!.startTicks;
    const boxEnd = Math.max(...desired.map(entry => entry.endTicks));
    const stationary = track.clips
      .filter(clip => !movingIds.has(clip.id))
      .sort((left, right) => left.start.ticks - right.start.ticks);
    const firstConflict = mode === "overwrite"
      ? undefined
      : stationary.find(item => item.start.ticks < boxEnd && item.start.ticks + item.duration.ticks > boxStart);
    // ACT: 覆盖按组内每段实际区间算，不拿整组包围盒；组内空隙里的静止片段保持不动。
    const overwrites = mode === "overwrite"
      ? resolveOverwrites(draft, trackId, desired.map(entry => ({ startTicks: entry.startTicks, endTicks: entry.endTicks })), uniqueIds)
      : [];
    return { track, desired, stationary, boxEnd, firstConflict, overwrites };
  });
  // ACT: 整组按请求位置刚性落位，组内相对位置与空隙不变；碰撞时从组尾把已有片段整体右推，
  // 不再按连续段分别投影——那会改变组内间距，也不是“整组移动”。
  if (mode === "fit") {
    if (plans.some(plan => plan.firstConflict)) throw new TimelineOverlapError("目标位置已被占用，且当前只允许放在空位", "no-space");
  } else if (mode === "free") {
    // ACT: 关闭后推时整组投影到最近合法位置；组内空隙可以容纳别的片段，所以按每个片段的碰撞区间求并集，
    // 而不是拿整组包围盒当一块实心区域。整组可能跨多条轨，所有目标轨的禁止位移区间必须合并后求同一个
    // adjust，否则只有冲突轨被夹取、其他轨不动，跨轨相对位置会被拆开。
    const blocked: { min: number; max: number }[] = [];
    for (const plan of plans) {
      for (const entry of plan.desired) {
        for (const item of plan.stationary) {
          const min = item.start.ticks - entry.endTicks;
          const max = item.start.ticks + item.duration.ticks - entry.startTicks;
          if (min < max) blocked.push({ min, max });
        }
      }
    }
    const merged = [...blocked].sort((left, right) => left.min - right.min).reduce<{ min: number; max: number }[]>((list, current) => {
      const last = list[list.length - 1];
      if (last && current.min <= last.max) last.max = Math.max(last.max, current.max);
      else list.push({ ...current });
      return list;
    }, []);
    const minAdjust = -Math.min(...plans.flatMap(plan => plan.desired.map(entry => entry.startTicks)));
    const candidates = [0, minAdjust, ...merged.flatMap(interval => [interval.min, interval.max])]
      .filter(value => value >= minAdjust)
      .sort((left, right) => Math.abs(left) - Math.abs(right) || left - right);
    const adjust = candidates.find(value => !merged.some(interval => value > interval.min && value < interval.max));
    if (adjust === undefined) throw new TimelineOverlapError("目标轨没有能放下整组的位置", "no-space");
    if (adjust !== 0) {
      for (const plan of plans) {
        for (const entry of plan.desired) {
          entry.startTicks += adjust;
          entry.endTicks += adjust;
        }
      }
    }
  } else if (mode !== "overwrite") {
    for (const plan of plans) {
      if (!plan.firstConflict) continue;
      const pushFrom = plan.firstConflict.start.ticks;
      const delta = plan.boxEnd - pushFrom;
      if (delta > 0) {
        for (const item of plan.stationary) {
          if (item.start.ticks >= pushFrom) item.start = createMediaTime(item.start.ticks + delta, draft.timebase);
        }
      }
    }
  }
  // 计划全部成功后再改 draft：预览复用本函数，失败时不能留下“片段已被摘除”的中间态。
  if (mode === "overwrite") {
    for (const plan of plans) applyPlacementOverwrites(draft, plan.overwrites);
  }
  for (const track of draft.tracks) {
    track.clips = track.clips.filter(clip => !movingIds.has(clip.id));
  }
  for (const plan of plans) {
    for (const entry of plan.desired) {
      const clip = entry.item.clip;
      clip.start = createMediaTime(entry.startTicks, draft.timebase);
      plan.track.clips.push(clip);
    }
    sortClips(plan.track);
  }
  const emptied = locations
    .map(item => item.track.id)
    .filter((trackId, index, list) => trackId !== targetTrackId && list.indexOf(trackId) === index)
    .filter(trackId => draft.tracks.find(track => track.id === trackId)?.clips.length === 0);
  if (emptied.length) dropEmptyTracks(draft, emptied);
  return {
    affectedClipIds: uniqueIds,
    affectedTrackIds: [...new Set([...locations.map(item => item.track.id), targetTrackId])],
  };
}

/** 更新 trimIn/trimOut，并同步 start/duration；负值/越界由本函数与契约共同拦截。 */
export function updateClipTrim(
  timeline: Timeline,
  clipId: string,
  patch: { startTicks: number; trimInTicks: number; trimOutTicks: number },
): Timeline {
  const draft = cloneTimeline(timeline);
  updateClipTrimInDraft(draft, clipId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function updateClipTrimInDraft(
  draft: Timeline,
  clipId: string,
  patch: { startTicks: number; trimInTicks: number; trimOutTicks: number },
): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  assertNotMulticamAngleClip(draft, clipId, "裁剪");
  const { clip } = found;
  const speed = clipSpeed(clip);
  const minSourceWindow = minimumSourceWindowTicks(draft, speed);
  const bounds = resolveTrimBounds(draft, clipId);
  const requestedStart = safeTicks(patch.startTicks, "start");
  const requestedIn = safeTicks(patch.trimInTicks, "trimIn");
  const requestedOut = safeTicks(patch.trimOutTicks, "trimOut");
  // ACT: 提交与预览共用同一组邻居/源边界，松手不再因重叠失败。
  // 先按请求出点夹出入点，再按入点夹出点，支持“头尾同时裁”。
  const requestedOutClamped = Math.min(Math.max(requestedOut, bounds.trimOutMin), bounds.trimOutMax);
  const trimInMax = requestedOutClamped - minSourceWindow;
  const trimIn = Math.min(Math.max(requestedIn, bounds.trimInMin), Math.max(bounds.trimInMin, trimInMax));
  let trimOut = Math.min(Math.max(requestedOut, Math.max(bounds.trimOutMin, trimIn + minSourceWindow)), bounds.trimOutMax);
  const start = requestedStart;
  if (start < 0) throw new Error("片段起点不得为负");
  // ACT: 同一次请求可能同时改起点与入点，出点上界要按最终起点/入点重算，不能只用旧边界。
  const next = found.track.clips
    .filter(item => item.id !== clipId && item.start.ticks >= start)
    .sort((left, right) => left.start.ticks - right.start.ticks)[0];
  if (next) trimOut = Math.min(trimOut, trimIn + timelineTicksToSourceTicks(next.start.ticks - start, speed));
  if (clip.assetRef.sourceDuration) trimOut = Math.min(trimOut, clip.assetRef.sourceDuration.ticks);
  if (trimOut <= trimIn) throw new Error("入点/出点超出相邻片段或源时长");
  clip.start = createMediaTime(start, draft.timebase);
  clip.trimIn = createMediaTime(trimIn, draft.timebase);
  clip.trimOut = createMediaTime(trimOut, draft.timebase);
  resyncClipDuration(clip);
  clampTransition(clip);
  clampAudioFade(clip);
}

export interface ClipTrimPreview {
  startTicks: number;
  trimInTicks: number;
  trimOutTicks: number;
  /** 预览得到的播放时长（tick）；变速片段不等于 trimOut - trimIn。 */
  durationTicks: number;
  /** 请求值超出可调范围的边界与边界值；松手时用它给提示，不阻断预览。 */
  clamp?: "start" | "end";
  limitTicks?: number;
}

/**
 * 裁剪手势的纯预览：只按 updateClipTrim 的约束算出收拢后的入点/出点与起点，不修改时间轴。
 * 手势拖动期间只更新预览，松手才用 updateClipTrim 提交一次，取消则没有任何时间轴变更。
 */
export function resolveClipTrim(
  clip: TimelineClip,
  mode: "trimIn" | "trimOut",
  rawTicks: number,
  frame: number,
  timebase: number,
  bounds?: TrimBounds,
): ClipTrimPreview {
  const speed = clipSpeed(clip);
  const minSourceWindow = Math.max(1, Math.round(frame * speed));
  const previewOf = (startTicks: number, trimIn: number, trimOut: number): ClipTrimPreview => ({
    startTicks,
    trimInTicks: trimIn,
    trimOutTicks: trimOut,
    durationTicks: sourceWindowToTimelineTicks(trimOut - trimIn, speed),
  });
  if (mode === "trimIn") {
    const lower = bounds ? bounds.trimInMin : Math.max(0, clip.trimIn.ticks - timelineTicksToSourceTicks(clip.start.ticks, speed));
    const upper = bounds ? bounds.trimInMax : clip.trimOut.ticks - minSourceWindow;
    const min = Math.min(lower, upper);
    const max = Math.max(lower, upper);
    const clamped = Math.min(Math.max(rawTicks, min), max);
    const trimIn = Math.min(Math.max(roundTicksToFrame(clamped, frame), min), max);
    // ACT: 时间轴起点跟随源入点移动，位移也要按速度换算；否则快放片段裁剪会跳帧。
    const startTicks = clip.start.ticks + Math.round((trimIn - clip.trimIn.ticks) / speed);
    return {
      ...previewOf(startTicks, trimIn, clip.trimOut.ticks),
      ...(rawTicks < lower - 0.5
        ? { clamp: "start" as const, limitTicks: lower }
        : rawTicks > upper + 0.5 ? { clamp: "end" as const, limitTicks: upper } : {}),
    };
  }
  const sourceTicks = clip.assetRef.sourceDuration?.ticks;
  const upper = bounds ? bounds.trimOutMax : sourceTicks ?? clip.trimOut.ticks + timebase * 3600;
  const lower = bounds ? bounds.trimOutMin : clip.trimIn.ticks + minSourceWindow;
  const min = Math.min(lower, upper);
  const max = Math.max(lower, upper);
  const clamped = Math.min(Math.max(rawTicks, min), max);
  const trimOut = Math.min(Math.max(roundTicksToFrame(clamped, frame), min), max);
  return {
    ...previewOf(clip.start.ticks, clip.trimIn.ticks, trimOut),
    ...(rawTicks > upper + 0.5
      ? { clamp: "end" as const, limitTicks: upper }
      : rawTicks < lower - 0.5 ? { clamp: "start" as const, limitTicks: lower } : {}),
  };
}

export interface ClipTimingPatch {
  startTicks?: number;
  trimInTicks?: number;
  trimOutTicks?: number;
}

export interface ClipAudioFadePatch {
  /** 淡入 tick；0 或 null 移除该侧，省略则保持现有值。 */
  fadeInTicks?: number | null;
  /** 淡出 tick；0 或 null 移除该侧，省略则保持现有值。 */
  fadeOutTicks?: number | null;
}

export interface ClipSettingsPatch {
  /** null 表示移除字段，空字符串同样按移除处理。 */
  name?: string | null;
  /** 文字/字幕正文；null 移除并回退 name，空字符串表示空正文占位。 */
  text?: string | null;
  enabled?: boolean;
  /** true 整段源窗口倒放；false/null 清除。文字片段拒绝，与 freeze 互斥。 */
  reverse?: boolean | null;
  /** true 画面定格在 trimIn 那一帧；false/null 清除。文字片段拒绝，与 reverse 互斥，只允许 1 倍速。 */
  freeze?: boolean | null;
  /** null 表示回到默认音量 1；其余按契约校验 >= 0。 */
  volume?: number | null;
  /** null 表示移除静态变换；传入对象时整体替换，不保留未提供的键。 */
  transform?: TimelineTransform | null;
  /** 独立音频淡入/淡出；null 移除，对象按字段合并。 */
  audioFade?: ClipAudioFadePatch | null;
  /** null 表示移除转场；duration 不得超过当前 clip.duration。 */
  transition?: TimelineTransition | null;
  /** 逐条字幕样式：对象整体替换，null 或空对象移除并回落到时间轴级样式。 */
  textStyle?: TimelineSubtitleStyle | null;
  /** 跟随的源片段 id；null 或空字符串解除跟随。只允许文字片段，源片段必须是视频/音频/图片片段且不能已跟随。 */
  followsClipId?: string | null;
  /** 相对被跟随片段起点的偏移 tick（>= 0），0 表示起点对齐；缺省沿用当前偏移。 */
  followOffsetTicks?: number;
}

/**
 * 检查器的时间编辑：只改 start/trim，不改变轨道归属。
 * 与拖动 trim 的区别是这里允许用户分别编辑起点与入/出点，因此可能出现“入点后移但起点不动”的合法结果。
 */
export function updateClipTiming(timeline: Timeline, clipId: string, patch: ClipTimingPatch): Timeline {
  const draft = cloneTimeline(timeline);
  updateClipTimingInDraft(draft, clipId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function updateClipTimingInDraft(draft: Timeline, clipId: string, patch: ClipTimingPatch): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  assertNotMulticamAngleClip(draft, clipId, "调整时间");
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
  resyncClipDuration(clip);
  clampTransition(clip);
  clampAudioFade(clip);
}

/**
 * 设置片段播放速度：源窗口 trimIn/trimOut 不变，时间轴 duration 按 round(源窗口 / 速度) 重算。
 * 文字/字幕片段没有可变速的画面内容，直接拒绝；放慢导致与后续片段重叠时同样拒绝，
 * 不静默移动其他片段（调用方可以先把后段移开再重试）。
 * 速度回到 1 时移除 speed 字段，保持旧数据与旧导出逐项一致。
 */
export function updateClipSpeed(timeline: Timeline, clipId: string, speed: number): Timeline {
  const draft = cloneTimeline(timeline);
  updateClipSpeedInDraft(draft, clipId, speed);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function updateClipSpeedInDraft(draft: Timeline, clipId: string, speed: number): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  if (!Number.isFinite(speed) || speed < minClipSpeed || speed > maxClipSpeed) {
    throw new Error(`速度必须在 ${minClipSpeed} 到 ${maxClipSpeed} 倍之间`);
  }
  const { clip } = found;
  if (clip.assetRef.kind === "text" || found.track.kind === "text") {
    throw new Error("文字/字幕片段不支持变速，请只对视频、图片或音频片段设置速度");
  }
  if (clip.freeze === true && speed !== 1) {
    throw new Error("定格片段只能使用 1 倍速，请先关闭定格");
  }
  if (clip.timeMap !== undefined) {
    throw new Error("该片段已使用速度曲线，请先清除速度曲线再设置恒定速度");
  }
  const duration = sourceWindowToTimelineTicks(clip.trimOut.ticks - clip.trimIn.ticks, speed);
  const next = found.track.clips
    .filter(item => item.id !== clipId && item.start.ticks >= clip.start.ticks)
    .sort((left, right) => left.start.ticks - right.start.ticks)[0];
  if (next && clip.start.ticks + duration > next.start.ticks) {
    throw new Error("放慢后片段会与后续片段重叠，请先移开或缩短后一片段，或改用更快的速度");
  }
  // ACT: 关键帧时间按时间轴局部时间解释，不随速度缩放；提速后超出新时长的关键帧会违反契约，
  // 这里明确拒绝并指向操作，而不是留给最终校验报一条生硬的错误。
  if (duration < clip.duration.ticks
    && clip.animations?.some(curve => curve.keyframes.some(keyframe => keyframe.time.ticks > duration))) {
    throw new Error("变速后片段时长不足以容纳现有键帧，请先删除或移动超出新时长的关键帧");
  }
  if (speed === 1) delete clip.speed;
  else clip.speed = speed;
  clip.duration = createMediaTime(duration, draft.timebase);
  clampTransition(clip);
  clampAudioFade(clip);
}

export interface ClipTimeMapPointInput {
  atTicks: number;
  sourceTicks: number;
}

/** 速度曲线控制点入参校验：整数 tick、双轴严格递增、首点 0；末点决定片段时长。 */
function normalizeTimeMapInput(points: readonly ClipTimeMapPointInput[]): TimelineTimeMapPoint[] {
  if (!Array.isArray(points)) throw new Error("速度曲线 points 必须是控制点数组；清除请传 null");
  if (points.length < 2) throw new Error("速度曲线至少需要 2 个控制点");
  const normalized = points.map((point, index) => {
    if (typeof point !== "object" || point === null) throw new Error(`第 ${index + 1} 个控制点必须是 { atTicks, sourceTicks } 对象`);
    if (!Number.isSafeInteger(point.atTicks) || point.atTicks < 0) throw new Error(`第 ${index + 1} 个控制点的 atTicks 必须是不小于 0 的整数 tick`);
    if (!Number.isSafeInteger(point.sourceTicks) || point.sourceTicks < 0) throw new Error(`第 ${index + 1} 个控制点的 sourceTicks 必须是不小于 0 的整数 tick`);
    return { atTicks: point.atTicks, sourceTicks: point.sourceTicks };
  });
  normalized.forEach((point, index) => {
    const previous = normalized[index - 1];
    if (!previous) return;
    if (point.atTicks <= previous.atTicks) throw new Error("控制点 atTicks 必须严格递增");
    if (point.sourceTicks <= previous.sourceTicks) throw new Error("控制点 sourceTicks 必须严格递增");
  });
  if (normalized[0]!.atTicks !== 0) throw new Error("速度曲线首点必须是 0（相对片段起点）");
  return normalized;
}

/**
 * 设置/清除片段速度曲线。
 *
 * 设置时末点 atTicks 即新的时间轴时长，start 保持不变；与同轨后续片段重叠时直接失败，
 * 不隐式移动其他片段。清除时回到 1 倍速，时长恢复为源窗口长度。
 */
export function updateClipTimeMap(timeline: Timeline, clipId: string, points: readonly ClipTimeMapPointInput[] | null): Timeline {
  const draft = cloneTimeline(timeline);
  updateClipTimeMapInDraft(draft, clipId, points);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function updateClipTimeMapInDraft(draft: Timeline, clipId: string, points: readonly ClipTimeMapPointInput[] | null): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  const { clip } = found;
  if (clip.assetRef.kind !== "video" && clip.assetRef.kind !== "audio" && clip.assetRef.kind !== "timeline") {
    throw new Error("速度曲线只支持视频或音频片段，以及嵌套序列片段；图片/文字片段不支持");
  }
  if (points === null) {
    // ACT: 清除曲线即回到 1 倍速，时长按源窗口重算；不写 speed 字段，与旧数据语义一致。
    const duration = clip.trimOut.ticks - clip.trimIn.ticks;
    if (clip.animations?.some(curve => curve.keyframes.some(keyframe => keyframe.time.ticks > duration))) {
      throw new Error("清除速度曲线后片段时长不足以容纳现有键帧，请先删除或移动超出新时长的关键帧");
    }
    delete clip.timeMap;
    delete clip.speed;
    clip.duration = createMediaTime(duration, draft.timebase);
    clampTransition(clip);
    clampAudioFade(clip);
    return;
  }
  if (clip.reverse === true || clip.freeze === true) {
    throw new Error("倒放或定格片段不支持速度曲线，请先关闭倒放/定格");
  }
  const normalized = normalizeTimeMapInput(points);
  if (normalized[0]!.sourceTicks !== clip.trimIn.ticks
    || normalized[normalized.length - 1]!.sourceTicks !== clip.trimOut.ticks) {
    throw new Error(`速度曲线的首末源点必须等于片段当前的源入点/出点（${clip.trimIn.ticks}/${clip.trimOut.ticks} tick），请先调整裁剪`);
  }
  const duration = normalized[normalized.length - 1]!.atTicks;
  if (duration <= 0) throw new Error("速度曲线末点必须大于 0");
  // ACT: 与 updateClipSpeed 同一策略：不隐式移动后续片段，重叠时直接失败。
  const next = found.track.clips
    .filter(item => item.id !== clipId && item.start.ticks >= clip.start.ticks)
    .sort((left, right) => left.start.ticks - right.start.ticks)[0];
  if (next && clip.start.ticks + duration > next.start.ticks) {
    throw new Error("设置速度曲线后片段会与后续片段重叠，请先移开或缩短后一片段");
  }
  if (duration < clip.duration.ticks
    && clip.animations?.some(curve => curve.keyframes.some(keyframe => keyframe.time.ticks > duration))) {
    throw new Error("设置速度曲线后片段时长不足以容纳现有键帧，请先删除或移动超出新时长的关键帧");
  }
  delete clip.speed;
  clip.timeMap = normalized;
  clip.duration = createMediaTime(duration, draft.timebase);
  clampTransition(clip);
  clampAudioFade(clip);
}

/** 检查器的非时间属性编辑；空对象同样走契约校验，避免写入非法 transform/transition。 */
export function updateClipSettings(timeline: Timeline, clipId: string, patch: ClipSettingsPatch): Timeline {  const draft = cloneTimeline(timeline);
  updateClipSettingsInDraft(draft, clipId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

/** 倒放/定格只改变画面的读取方式，文字/字幕片段没有可翻转或定格的画面内容。 */
function assertClipTimeEffectAllowed(track: TimelineTrack, clip: TimelineClip, feature: string): void {
  if (clip.assetRef.kind === "text" || track.kind === "text") {
    throw new Error(`文字/字幕片段不支持${feature}`);
  }
}

function updateClipSettingsInDraft(draft: Timeline, clipId: string, patch: ClipSettingsPatch): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  const { clip } = found;

  if (patch.name !== undefined) {
    if (patch.name === null || !patch.name.trim()) delete clip.name;
    else clip.name = patch.name.trim();
  }
  if (patch.text !== undefined) {
    if (patch.text === null) delete clip.text;
    else {
      if (clip.assetRef.kind === "timeline") throw new Error("嵌套序列片段不支持文字正文，请进入嵌套序列内部添加文字");
      const text = patch.text.trim();
      if (text.length > 2000) throw new Error("文字正文去空白后不得超过 2000 个字符");
      // ACT: 空字符串是“空正文占位”，不删除字段；预览/导出跳过空正文，不再回退 name。
      clip.text = text;
    }
  }
  if (patch.enabled !== undefined) clip.enabled = patch.enabled;
  if (patch.reverse !== undefined) {
    if (patch.reverse !== true) delete clip.reverse;
    else {
      assertClipTimeEffectAllowed(found.track, clip, "倒放");
      if (clip.timeMap !== undefined) throw new Error("该片段已使用速度曲线，请先清除速度曲线再设置倒放");
      if (clip.freeze === true) throw new Error("倒放与定格不能同时设置，请先关闭定格");
      clip.reverse = true;
    }
  }
  if (patch.freeze !== undefined) {
    if (patch.freeze !== true) delete clip.freeze;
    else {
      if (clip.assetRef.kind === "timeline") throw new Error("嵌套序列片段不支持定格，请进入嵌套序列内部处理");
      assertClipTimeEffectAllowed(found.track, clip, "定格");
      if (clip.timeMap !== undefined) throw new Error("该片段已使用速度曲线，请先清除速度曲线再设置定格");
      if (clip.reverse === true) throw new Error("倒放与定格不能同时设置，请先关闭倒放");
      // ACT: 定格只保留一帧，变速会改变定格段时长与语义；这里明确拒绝，避免写入含糊数据。
      if (clipSpeed(clip) !== 1) throw new Error("定格片段只能使用 1 倍速，请先恢复原速");
      clip.freeze = true;
    }
  }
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
  if (patch.audioFade !== undefined) {
    if (patch.audioFade === null) delete clip.audioFade;
    else {
      const duration = clip.duration.ticks;
      const current = clip.audioFade;
      const resolve = (value: number | null | undefined, existing: number | undefined) => {
        if (value === undefined) return existing;
        if (value === null) return 0;
        if (!Number.isSafeInteger(value) || value < 0) throw new Error("音频淡入淡出时长必须是非负整数 tick");
        return value;
      };
      const fadeIn = resolve(patch.audioFade.fadeInTicks, current?.fadeIn?.ticks);
      const fadeOut = resolve(patch.audioFade.fadeOutTicks, current?.fadeOut?.ticks);
      const explicit = patch.audioFade.fadeInTicks !== undefined || patch.audioFade.fadeOutTicks !== undefined;
      if (fadeIn !== undefined && fadeIn > duration) throw new Error("音频淡入时长不得超过片段时长");
      if (fadeOut !== undefined && fadeOut > duration) throw new Error("音频淡出时长不得超过片段时长");
      if (fadeIn !== undefined && fadeOut !== undefined && fadeIn + fadeOut > duration) throw new Error("音频淡入与淡出时长之和不得超过片段时长");
      if (fadeIn === undefined && fadeOut === undefined) {
        if (explicit) clip.audioFade = { fadeIn: createMediaTime(0, draft.timebase), fadeOut: createMediaTime(0, draft.timebase) };
        else delete clip.audioFade;
      } else {
        // ACT: 只要显式设置过 audioFade，未设置的一侧按 0 处理，不再回退画面转场。
        clip.audioFade = {
          fadeIn: createMediaTime(fadeIn ?? 0, draft.timebase),
          fadeOut: createMediaTime(fadeOut ?? 0, draft.timebase),
        };
      }
    }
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
  if (patch.textStyle !== undefined) {
    if (patch.textStyle !== null && clip.assetRef.kind !== "text") {
      throw new Error("只有文字片段可以设置逐条字幕样式");
    }
    // ACT: 整体替换；空对象与 null 等价于没有逐条样式，不留下“空样式记录”影响导出判定。
    if (patch.textStyle === null || Object.keys(patch.textStyle).length === 0) delete clip.textStyle;
    else clip.textStyle = structuredClone(patch.textStyle);
  }
  if (patch.followsClipId !== undefined) {
    if (clip.assetRef.kind !== "text") throw new Error("只有文字片段可以跟随源片段");
    const targetId = patch.followsClipId === null ? "" : patch.followsClipId.trim();
    if (!targetId) {
      delete clip.followsClipId;
      delete clip.followOffsetTicks;
    } else {
      if (targetId === clip.id) throw new Error("片段不能跟随自己");
      const target = locateClip(draft, targetId);
      if (!target) throw new Error(`跟随的片段 ${targetId} 不存在，可能已被删除`);
      if (target.clip.assetRef.kind === "text") throw new Error("只能跟随视频、音频或图片片段，不能跟随文字片段");
      if (target.clip.followsClipId !== undefined) throw new Error("跟随只支持单层：被跟随的片段不能自己再跟随其他片段");
      clip.followsClipId = targetId;
    }
  }
  if (patch.followOffsetTicks !== undefined) {
    if (!Number.isSafeInteger(patch.followOffsetTicks) || patch.followOffsetTicks < 0) {
      throw new Error("跟随偏移必须是不小于 0 的整数 tick");
    }
    if (clip.followsClipId === undefined) throw new Error("请先设置要跟随的片段，再设置跟随偏移");
    // ACT: 0 是缺省值，不落字段；起点由编辑入口结束时按「源片段起点 + 偏移」统一同步。
    if (patch.followOffsetTicks === 0) delete clip.followOffsetTicks;
    else clip.followOffsetTicks = patch.followOffsetTicks;
  }
}

/** 字幕统一样式是时间轴级字段，片段级 `textStyle` 可逐条覆盖；空值删除该字段，回落到旧导出效果。 */
export function updateSubtitleStyle(timeline: Timeline, patch: Partial<TimelineSubtitleStyle>): Timeline {
  const draft = cloneTimeline(timeline);
  const style: TimelineSubtitleStyle = { ...(draft.subtitleStyle ?? {}) };
  for (const [key, value] of Object.entries(patch) as [keyof TimelineSubtitleStyle, unknown][]) {
    if (value === undefined || value === "") delete style[key];
    else (style as Record<string, unknown>)[key] = value;
  }
  if (Object.keys(style).length) draft.subtitleStyle = style;
  else delete draft.subtitleStyle;
  return finalizeTimelineDraft(draft, { before: timeline });
}

export interface AddMarkerInput {
  /** 标记位置（timeline tick），必须 >= 0。 */
  atTicks: number;
  /** 标记说明，最多 200 字；空串视为不写说明。 */
  label?: string;
  /** 十六进制颜色 #rrggbb；省略时界面使用默认色。 */
  color?: string;
}

export interface AddMarkerResult {
  timeline: Timeline;
  markerId: string;
}

export interface MarkerPatch {
  atTicks?: number;
  /** 标记说明；null 或空串移除说明。 */
  label?: string | null;
  /** 十六进制颜色 #rrggbb；null 移除并回到默认色。 */
  color?: string | null;
}

function readMarkerTicks(draft: Timeline, ticks: number): MediaTime {
  if (!Number.isSafeInteger(ticks) || ticks < 0) throw new Error("标记位置必须是不小于 0 的整数 tick");
  return createMediaTime(ticks, draft.timebase);
}

function normalizeMarkerLabel(label: string | null | undefined): string | undefined {
  if (label === null || label === undefined) return undefined;
  const text = label.trim();
  if (text.length > maxMarkerLabelLength) throw new Error(`标记说明不得超过 ${maxMarkerLabelLength} 个字符`);
  return text || undefined;
}

function normalizeMarkerColor(color: string | null | undefined): string | undefined {
  if (color === null || color === undefined) return undefined;
  const value = color.trim();
  if (!isMarkerColor(value)) throw new Error("标记颜色必须是 #rrggbb 十六进制格式（例如 #f59e0b）");
  return value.toLowerCase();
}

function newMarkerId(): string {
  return `marker-${crypto.randomUUID().slice(0, 8)}`;
}

function locateMarker(draft: Timeline, markerId: string): TimelineMarker {
  const marker = draft.markers?.find(item => item.id === markerId);
  if (!marker) throw new Error("标记不存在，可能已被删除");
  return marker;
}

function addMarkerInDraft(draft: Timeline, input: AddMarkerInput): string {
  const label = normalizeMarkerLabel(input.label);
  const color = normalizeMarkerColor(input.color);
  const marker: TimelineMarker = {
    id: newMarkerId(),
    ticks: readMarkerTicks(draft, input.atTicks),
    ...(label !== undefined ? { label } : {}),
    ...(color !== undefined ? { color } : {}),
  };
  draft.markers = sortTimelineMarkers([...(draft.markers ?? []), marker]);
  return marker.id;
}

/** 标记只用于定位与协作标注，不参与预览合成与 FFmpeg 导出。 */
export function addMarker(timeline: Timeline, input: AddMarkerInput): AddMarkerResult {
  const draft = cloneTimeline(timeline);
  const markerId = addMarkerInDraft(draft, input);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), markerId };
}

function updateMarkerInDraft(draft: Timeline, markerId: string, patch: MarkerPatch): void {
  const marker = locateMarker(draft, markerId);
  if (patch.atTicks === undefined && patch.label === undefined && patch.color === undefined) {
    throw new Error("至少提供 atTicks、label 或 color 之一");
  }
  if (patch.atTicks !== undefined) marker.ticks = readMarkerTicks(draft, patch.atTicks);
  if (patch.label !== undefined) {
    const label = normalizeMarkerLabel(patch.label);
    if (label === undefined) delete marker.label;
    else marker.label = label;
  }
  if (patch.color !== undefined) {
    const color = normalizeMarkerColor(patch.color);
    if (color === undefined) delete marker.color;
    else marker.color = color;
  }
  // ACT: 移动标记后重新排序，保证任何入口读到的 markers 都是时间升序。
  draft.markers = sortTimelineMarkers(draft.markers!);
}

export function updateMarker(timeline: Timeline, markerId: string, patch: MarkerPatch): Timeline {
  const draft = cloneTimeline(timeline);
  updateMarkerInDraft(draft, markerId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function removeMarkerInDraft(draft: Timeline, markerId: string): void {
  const markers = draft.markers;
  const index = markers?.findIndex(item => item.id === markerId) ?? -1;
  if (!markers || index < 0) throw new Error("标记不存在，可能已被删除");
  markers.splice(index, 1);
  // ACT: 删到 0 条时移除顶层字段，与 effects 空数组一致，避免留下空 markers。
  if (!markers.length) delete draft.markers;
}

export function removeMarker(timeline: Timeline, markerId: string): Timeline {
  const draft = cloneTimeline(timeline);
  removeMarkerInDraft(draft, markerId);
  return finalizeTimelineDraft(draft, { before: timeline });
}

export interface SeamTransitionInput {
  leftClipId: string;
  rightClipId: string;
  kind: TimelineSeamTransitionKind;
  /** 转场窗口时长（timeline tick），必须大于 0。 */
  durationTicks: number;
  alignment?: NonNullable<TimelineSeamTransition["alignment"]>;
  direction?: NonNullable<TimelineSeamTransition["direction"]>;
  easing?: TimelineEasing;
}

export interface SeamTransitionPatch {
  leftClipId?: string;
  rightClipId?: string;
  kind?: TimelineSeamTransitionKind;
  durationTicks?: number;
  alignment?: NonNullable<TimelineSeamTransition["alignment"]>;
  direction?: NonNullable<TimelineSeamTransition["direction"]>;
  easing?: TimelineEasing;
}

export interface AddSeamTransitionResult {
  timeline: Timeline;
  seamTransitionId: string;
}

function newSeamTransitionId(): string {
  return `seam-${crypto.randomUUID().slice(0, 8)}`;
}

function readSeamDuration(draft: Timeline, ticks: number): MediaTime {
  if (!Number.isSafeInteger(ticks) || ticks <= 0) throw new Error("接缝转场时长必须是不小于 1 的整数 tick");
  return createMediaTime(ticks, draft.timebase);
}

function locateSeamTransition(draft: Timeline, seamTransitionId: string): TimelineSeamTransition {
  const seam = draft.seamTransitions?.find(item => item.id === seamTransitionId);
  if (!seam) throw new Error("接缝转场不存在，可能已被删除");
  return seam;
}

function addSeamTransitionInDraft(draft: Timeline, input: SeamTransitionInput): string {
  const seam: TimelineSeamTransition = {
    id: newSeamTransitionId(),
    leftClipId: input.leftClipId,
    rightClipId: input.rightClipId,
    kind: input.kind,
    duration: readSeamDuration(draft, input.durationTicks),
    ...(input.alignment !== undefined ? { alignment: input.alignment } : {}),
    ...(input.easing !== undefined ? { easing: input.easing } : {}),
    ...(input.direction !== undefined ? { direction: input.direction } : {}),
  };
  draft.seamTransitions = [...(draft.seamTransitions ?? []), seam];
  return seam.id;
}

/** 添加 A/B 接缝转场；同轨相邻、片段类型、时长与源余量都由 validateTimeline 统一收口。 */
export function addSeamTransition(timeline: Timeline, input: SeamTransitionInput): AddSeamTransitionResult {
  const draft = cloneTimeline(timeline);
  const seamTransitionId = addSeamTransitionInDraft(draft, input);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), seamTransitionId };
}

function updateSeamTransitionInDraft(draft: Timeline, seamTransitionId: string, patch: SeamTransitionPatch): void {
  const seam = locateSeamTransition(draft, seamTransitionId);
  if (Object.keys(patch).length === 0) throw new Error("至少提供一个要修改的字段");
  if (patch.leftClipId !== undefined) seam.leftClipId = patch.leftClipId;
  if (patch.rightClipId !== undefined) seam.rightClipId = patch.rightClipId;
  if (patch.kind !== undefined) seam.kind = patch.kind;
  if (patch.durationTicks !== undefined) seam.duration = readSeamDuration(draft, patch.durationTicks);
  if (patch.alignment !== undefined) seam.alignment = patch.alignment;
  if (patch.direction !== undefined) seam.direction = patch.direction;
  if (patch.easing !== undefined) seam.easing = patch.easing;
}

export function updateSeamTransition(timeline: Timeline, seamTransitionId: string, patch: SeamTransitionPatch): Timeline {
  const draft = cloneTimeline(timeline);
  updateSeamTransitionInDraft(draft, seamTransitionId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function removeSeamTransitionInDraft(draft: Timeline, seamTransitionId: string): void {
  const seams = draft.seamTransitions;
  const index = seams?.findIndex(item => item.id === seamTransitionId) ?? -1;
  if (!seams || index < 0) throw new Error("接缝转场不存在，可能已被删除");
  seams.splice(index, 1);
  // ACT: 删到 0 条时移除顶层字段，与 markers/effects 一致，避免留下空数组。
  if (!seams.length) delete draft.seamTransitions;
}

export function removeSeamTransition(timeline: Timeline, seamTransitionId: string): Timeline {
  const draft = cloneTimeline(timeline);
  removeSeamTransitionInDraft(draft, seamTransitionId);
  return finalizeTimelineDraft(draft, { before: timeline });
}

export interface MulticamAngleInput {
  clipId: string;
  label?: string;
}

export interface AddMulticamGroupInput {
  name?: string;
  angles: readonly MulticamAngleInput[];
}

export interface AddMulticamGroupResult {
  timeline: Timeline;
  groupId: string;
}

export interface MulticamGroupPatch {
  /** null 或空串移除组名。 */
  name?: string | null;
  /** 角度列表整体替换；至少 2 个，且片段不能跨组重复引用。 */
  angles?: readonly MulticamAngleInput[];
}

export interface MulticamSwitchInput {
  atTicks: number;
  /** 角度序号；缺省 0。 */
  angleIndex?: number;
}

function newMulticamGroupId(): string {
  return `multicam-${crypto.randomUUID().slice(0, 8)}`;
}

function normalizeMulticamName(name: string | null | undefined): string | undefined {
  if (name === null || name === undefined) return undefined;
  const value = name.trim();
  if (value.length > 500) throw new Error("多机位组名称不得超过 500 个字符");
  return value || undefined;
}

function locateMulticamGroup(draft: Timeline, groupId: string): TimelineMulticamGroup {
  const group = draft.multicamGroups?.find(item => item.id === groupId);
  if (!group) throw new Error("多机位组不存在，可能已被删除");
  return group;
}

/** 校验并归一化角度列表：至少 2 个、片段存在且是视频轨视频/图片/嵌套序列片段、不跨组重复引用。 */
function normalizeMulticamAngles(
  draft: Timeline,
  angles: readonly MulticamAngleInput[],
  ignoreGroupId?: string,
): TimelineMulticamAngle[] {
  if (!Array.isArray(angles)) throw new Error("多机位角度必须是数组");
  if (angles.length < 2) throw new Error("多机位组至少需要 2 个角度");
  const seen = new Set<string>();
  for (const group of draft.multicamGroups ?? []) {
    if (group.id === ignoreGroupId) continue;
    for (const angle of group.angles) seen.add(angle.clipId);
  }
  return angles.map((angle, index) => {
    const clipId = typeof angle?.clipId === "string" ? angle.clipId.trim() : "";
    if (!clipId) throw new Error(`第 ${index + 1} 个多机位角度缺少 clipId`);
    const located = locateClip(draft, clipId);
    if (!located) throw new Error(`多机位角度引用的片段 ${clipId} 不存在，可能已被删除`);
    if (located.track.kind !== "video") throw new Error("多机位角度必须引用视频轨上的片段");
    if (located.clip.assetRef.kind !== "video" && located.clip.assetRef.kind !== "image"
      && located.clip.assetRef.kind !== "timeline") {
      throw new Error("多机位角度必须是视频、图片或嵌套序列片段，文字/音频片段不支持");
    }
    if (seen.has(clipId)) throw new Error(`片段 ${clipId} 已经属于另一个多机位组`);
    seen.add(clipId);
    const label = typeof angle.label === "string" ? angle.label.trim() : "";
    return { clipId, ...(label ? { label } : {}) };
  });
}

/** 组覆盖区间：角度片段的最早起点到最晚结束点（时间轴绝对 tick）。 */
function multicamCoverage(draft: Timeline, group: TimelineMulticamGroup): { startTicks: number; endTicks: number } {
  let startTicks: number | undefined;
  let endTicks: number | undefined;
  for (const angle of group.angles) {
    const located = locateClip(draft, angle.clipId);
    if (!located) continue;
    const clipStart = located.clip.start.ticks;
    const clipEnd = clipStart + located.clip.duration.ticks;
    startTicks = startTicks === undefined ? clipStart : Math.min(startTicks, clipStart);
    endTicks = endTicks === undefined ? clipEnd : Math.max(endTicks, clipEnd);
  }
  if (startTicks === undefined || endTicks === undefined) throw new Error("多机位组没有可用的角度片段");
  return { startTicks, endTicks };
}

function addMulticamGroupInDraft(draft: Timeline, input: AddMulticamGroupInput): string {
  const name = normalizeMulticamName(input.name);
  const group: TimelineMulticamGroup = {
    id: newMulticamGroupId(),
    ...(name !== undefined ? { name } : {}),
    angles: normalizeMulticamAngles(draft, input.angles),
  };
  draft.multicamGroups = [...(draft.multicamGroups ?? []), group];
  return group.id;
}

/** 把同一时段的多条视频轨片段组成多机位组，返回 groupId。 */
export function addMulticamGroup(timeline: Timeline, input: AddMulticamGroupInput): AddMulticamGroupResult {
  const draft = cloneTimeline(timeline);
  const groupId = addMulticamGroupInDraft(draft, input);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), groupId };
}

function updateMulticamGroupInDraft(draft: Timeline, groupId: string, patch: MulticamGroupPatch): void {
  const group = locateMulticamGroup(draft, groupId);
  if (patch.name !== undefined) {
    const name = normalizeMulticamName(patch.name);
    if (name === undefined) delete group.name;
    else group.name = name;
  }
  if (patch.angles !== undefined) {
    group.angles = normalizeMulticamAngles(draft, patch.angles, groupId);
    // ACT: 角度减少后越界的切换点夹到最后一个角度，避免下一次校验因旧序号直接失败。
    const entry = draft.multicamSwitches?.find(item => item.groupId === groupId);
    if (entry) {
      for (const point of entry.switches) {
        if ((point.angleIndex ?? 0) >= group.angles.length) point.angleIndex = group.angles.length - 1;
      }
    }
  }
}

/** 修改多机位组名称或角度列表；省略的字段保持当前值。 */
export function updateMulticamGroup(timeline: Timeline, groupId: string, patch: MulticamGroupPatch): Timeline {
  const draft = cloneTimeline(timeline);
  updateMulticamGroupInDraft(draft, groupId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function removeMulticamGroupInDraft(draft: Timeline, groupId: string): void {
  const groups = draft.multicamGroups;
  const index = groups?.findIndex(item => item.id === groupId) ?? -1;
  if (!groups || index < 0) throw new Error("多机位组不存在，可能已被删除");
  groups.splice(index, 1);
  if (!groups.length) delete draft.multicamGroups;
  const entries = draft.multicamSwitches?.filter(item => item.groupId !== groupId);
  if (!entries?.length) delete draft.multicamSwitches;
  else draft.multicamSwitches = entries;
}

/** 删除多机位组及其切换点；角度片段本身保留。 */
export function removeMulticamGroup(timeline: Timeline, groupId: string): Timeline {
  const draft = cloneTimeline(timeline);
  removeMulticamGroupInDraft(draft, groupId);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function setMulticamSwitchesInDraft(draft: Timeline, groupId: string, switches: readonly MulticamSwitchInput[]): void {
  const group = locateMulticamGroup(draft, groupId);
  const without = draft.multicamSwitches?.filter(item => item.groupId !== groupId) ?? [];
  if (!Array.isArray(switches)) throw new Error("切换点必须是数组；清除请传空数组");
  if (!switches.length) {
    if (without.length) draft.multicamSwitches = without;
    else delete draft.multicamSwitches;
    return;
  }
  const coverage = multicamCoverage(draft, group);
  const normalized: TimelineMulticamSwitch[] = switches.map((point, index) => {
    if (!Number.isSafeInteger(point?.atTicks) || point.atTicks < 0) {
      throw new Error(`第 ${index + 1} 个切换点的 atTicks 必须是不小于 0 的整数 tick`);
    }
    const angleIndex = point.angleIndex ?? 0;
    if (!Number.isSafeInteger(angleIndex) || angleIndex < 0 || angleIndex >= group.angles.length) {
      throw new Error(`第 ${index + 1} 个切换点的角度序号必须在 0 到 ${group.angles.length - 1} 之间`);
    }
    return { atTicks: point.atTicks, ...(angleIndex !== 0 ? { angleIndex } : {}) };
  });
  normalized.forEach((point, index) => {
    const previous = normalized[index - 1];
    if (previous && point.atTicks <= previous.atTicks) throw new Error("切换点必须按时间严格升序");
  });
  if (normalized[0]!.atTicks !== coverage.startTicks) {
    throw new Error(`首个切换点必须等于多机位组起点（${coverage.startTicks} tick）`);
  }
  if (normalized.some(point => point.atTicks > coverage.endTicks)) {
    throw new Error("切换点超出多机位组覆盖范围");
  }
  draft.multicamSwitches = [...without, { groupId, switches: normalized }];
}

/** 整体替换多机位切换点；空数组清除切换并回到默认显示第一个角度。 */
export function setMulticamSwitches(timeline: Timeline, groupId: string, switches: readonly MulticamSwitchInput[]): Timeline {
  const draft = cloneTimeline(timeline);
  setMulticamSwitchesInDraft(draft, groupId, switches);
  return finalizeTimelineDraft(draft, { before: timeline });
}

/** 限幅器写入参数：省略保持当前值，null 清除该字段；数值在写入时夹到允许区间。 */
export interface AudioLimiterInput {
  /** 峰值上限（dBFS），-12..0。 */
  ceilingDbfs?: number | null;
  /** 释放时间（毫秒），0..1000。 */
  releaseMs?: number | null;
}

export interface TrackSettingsPatch {
  /** 轨道名称；传 null 或纯空白移除名称，前后空白会被裁剪，最长 500 字符。 */
  name?: string | null;
  hidden?: boolean;
  muted?: boolean;
  /** true 锁定轨道；锁定后所有片段写入口都会被 assertTrackUnlocked 拒绝。 */
  locked?: boolean;
  /** 轨道级音量倍数，>= 0；缺省 1。 */
  volume?: number;
  /** 轨道级不透明度，写入口夹到 0..1；缺省 1。 */
  opacity?: number;
  /** true 独奏：只显示/播放同类轨道中 solo 的轨道；缺省 false。 */
  solo?: boolean;
  /** 自动闪避设置整体替换；null 清除。只有音频轨接受该字段。 */
  ducking?: TimelineDucking | null;
  /** 声像 -1..1，写入时夹取；null 清除。只有音频轨接受该字段。 */
  pan?: number | null;
  /** 轨道限幅器，写入时按字段合并并夹取；null 清除。只有音频轨接受该字段。 */
  limiter?: AudioLimiterInput | null;
  /** 所属音频总线 id；null 清除。只有音频轨接受该字段，且 bus 必须已存在。 */
  busId?: string | null;
}

/** 把数值夹到允许区间；非有限值直接拒绝，避免把 NaN 写进文档。 */
function clampAudioSetting(value: number, min: number, max: number, label: string): number {
  if (!Number.isFinite(value)) throw new Error(`${label}必须是 ${min} 到 ${max} 的数值`);
  return Math.min(max, Math.max(min, value));
}

/**
 * 限幅器写入：给出的字段按夹取后覆盖，null 清除单字段，未给出的字段保持当前值。
 * ACT: 两侧都被清空时移除整个 limiter 字段，避免留下空对象。
 */
function mergeAudioLimiter(current: TimelineAudioLimiter | undefined, patch: AudioLimiterInput): TimelineAudioLimiter | undefined {
  const next: TimelineAudioLimiter = { ...current };
  if (patch.ceilingDbfs !== undefined) {
    if (patch.ceilingDbfs === null) delete next.ceilingDbfs;
    else {
      next.ceilingDbfs = clampAudioSetting(
        patch.ceilingDbfs,
        audioLimiterBounds.ceilingDbfs.min,
        audioLimiterBounds.ceilingDbfs.max,
        "限幅器峰值上限（dBFS）",
      );
    }
  }
  if (patch.releaseMs !== undefined) {
    if (patch.releaseMs === null) delete next.releaseMs;
    else {
      next.releaseMs = clampAudioSetting(
        patch.releaseMs,
        audioLimiterBounds.releaseMs.min,
        audioLimiterBounds.releaseMs.max,
        "限幅器释放时间（毫秒）",
      );
    }
  }
  return Object.keys(next).length ? next : undefined;
}

export function updateTrackSettings(timeline: Timeline, trackId: string, patch: TrackSettingsPatch): Timeline {
  const draft = cloneTimeline(timeline);
  updateTrackSettingsInDraft(draft, trackId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function updateTrackSettingsInDraft(draft: Timeline, trackId: string, patch: TrackSettingsPatch): void {
  const track = draft.tracks.find(item => item.id === trackId);
  if (!track) throw new Error("轨道不存在，可能已被删除");
  // ACT: 轨道锁是轨道级属性，允许在已锁定轨道上写入（否则无法解锁）；片段写入口仍由 assertTrackUnlocked 拒绝。
  if (patch.name !== undefined) {
    if (patch.name === null) delete track.name;
    else {
      const name = patch.name.trim();
      if (name.length > 500) throw new Error("轨道名称不得超过 500 个字符");
      if (name) track.name = name;
      else delete track.name;
    }
  }
  if (patch.hidden !== undefined) track.hidden = patch.hidden;
  if (patch.muted !== undefined) track.muted = patch.muted;
  // ACT: 独奏只对画面/声音轨有意义；文字/效果轨写 solo 是无效数据，直接拒绝而不是静默持久化。
  if (patch.solo !== undefined) {
    if (track.kind !== "video" && track.kind !== "audio") throw new Error("只有视频轨或音频轨支持独奏");
    track.solo = patch.solo;
  }
  if (patch.locked !== undefined) track.locked = patch.locked;
  if (patch.volume !== undefined) {
    if (!Number.isFinite(patch.volume) || patch.volume < 0) throw new Error("轨道音量必须是不小于 0 的数值");
    track.volume = patch.volume;
  }
  if (patch.opacity !== undefined) {
    if (!Number.isFinite(patch.opacity)) throw new Error("轨道不透明度必须是 0 到 1 的数值");
    track.opacity = Math.min(1, Math.max(0, patch.opacity));
  }
  // ACT: 声像与限幅器只对声音有意义；文字/效果/视频轨写入是无效数据，直接拒绝而不是静默持久化。
  if (patch.pan !== undefined) {
    if (track.kind !== "audio") throw new Error("只有音频轨支持声像");
    if (patch.pan === null) delete track.pan;
    else track.pan = clampAudioSetting(patch.pan, -1, 1, "轨道声像");
  }
  if (patch.limiter !== undefined) {
    if (track.kind !== "audio") throw new Error("只有音频轨支持轨道限幅器");
    if (patch.limiter === null) delete track.limiter;
    else {
      const limiter = mergeAudioLimiter(track.limiter, patch.limiter);
      if (limiter) track.limiter = limiter;
      else delete track.limiter;
    }
  }
  // ACT: 总线分配只对声音有意义；写入时立即校验 bus 存在，避免留下指向不存在总线的数据。
  if (patch.busId !== undefined) {
    if (track.kind !== "audio") throw new Error("只有音频轨可以分配音频总线");
    if (patch.busId === null) delete track.busId;
    else {
      const busId = patch.busId.trim();
      if (!busId) throw new Error("音频总线 id 不能为空；取消分配请传 null");
      if (!draft.audioBuses?.some(bus => bus.id === busId)) throw new Error(`音频总线 ${busId} 不存在，请先在混音面板创建`);
      track.busId = busId;
    }
  }
  // ACT: ducking 语义是“本轨被别的轨压低”，只有音频轨有意义；触发轨存在性与类型在写入时立即报错，
  // 避免被 finalize 的悬挂引用清理静默吞掉用户传错的 id。
  if (patch.ducking !== undefined) {
    if (patch.ducking === null) delete track.ducking;
    else {
      if (track.kind !== "audio") throw new Error("只有音频轨支持自动闪避");
      if (!patch.ducking.triggerTrackId) throw new Error("自动闪避必须指定触发轨");
      const trigger = draft.tracks.find(item => item.id === patch.ducking!.triggerTrackId);
      if (!trigger) throw new Error(`自动闪避的触发轨 ${patch.ducking.triggerTrackId} 不存在`);
      if (trigger.id === track.id) throw new Error("自动闪避不能由本轨触发");
      const nativeAudioVideo = trigger.kind === "video" && trigger.clips.some(clip => clip.assetRef.kind === "video");
      if (trigger.kind !== "audio" && !nativeAudioVideo) throw new Error("自动闪避的触发轨必须是音频轨或带原声的视频轨");
      track.ducking = { ...patch.ducking };
    }
  }
}

/** 轨道锁快捷入口；与 updateTrackSettings(timeline, trackId, { locked }) 等价。 */
export function setTrackLocked(timeline: Timeline, trackId: string, locked: boolean): Timeline {
  return updateTrackSettings(timeline, trackId, { locked });
}

/** 音频总线写入参数：省略的字段不写入；name 为 null 或空串表示不写名称。 */
export interface AudioBusInput {
  id: string;
  name?: string | null;
  /** 总线音量（dB），写入时夹取；null 清除。 */
  volumeDb?: number | null;
  /** 总线限幅器，按字段夹取；null 清除。 */
  limiter?: AudioLimiterInput | null;
  muted?: boolean;
}

/** 主音频总线写入参数：省略保持当前值，null 清除该字段；所有字段清空后移除 masterAudio。 */
export interface MasterAudioPatch {
  /** 主音量（dB），-60..12；null 清除。 */
  volume?: number | null;
  /** 主总线限幅器，按字段合并；null 清除。 */
  limiter?: AudioLimiterInput | null;
  /** 交付响度目标（LUFS），-40..0；null 清除。 */
  loudnessTargetLufs?: number | null;
  /** 音频总线列表整体替换；null 或空数组清除全部总线。 */
  buses?: readonly AudioBusInput[] | null;
}

/**
 * 总线列表归一化：固定字段顺序、夹取与去重；空数组由调用方按清除处理。
 * ACT: 整体替换语义下不合并旧值——调用方传什么就是什么，避免 UI 删除操作被旧值复活。
 */
function normalizeAudioBusInputs(buses: readonly AudioBusInput[]): TimelineAudioBus[] {
  const seenIds = new Set<string>();
  return buses.map(input => {
    const id = input.id.trim();
    if (!id) throw new Error("音频总线 id 不能为空");
    if (id.length > 256) throw new Error("音频总线 id 不得超过 256 个字符");
    if (seenIds.has(id)) throw new Error(`音频总线 id ${id} 重复`);
    seenIds.add(id);
    const name = input.name === undefined || input.name === null ? undefined : input.name.trim();
    if (name !== undefined && name.length > 500) throw new Error("音频总线名称不得超过 500 个字符");
    const volumeDb = input.volumeDb === undefined || input.volumeDb === null
      ? undefined
      : clampAudioSetting(input.volumeDb, masterAudioVolumeDbBounds.min, masterAudioVolumeDbBounds.max, "总线音量（dB）");
    const limiter = input.limiter === undefined || input.limiter === null
      ? undefined
      : mergeAudioLimiter(undefined, input.limiter);
    return {
      id,
      ...(name ? { name } : {}),
      ...(volumeDb !== undefined ? { volumeDb } : {}),
      ...(limiter ? { limiter } : {}),
      ...(input.muted !== undefined ? { muted: input.muted } : {}),
    };
  });
}

/**
 * 主音频总线写入：
 * ACT: 写入只改变主音量/限幅/响度目标与音频总线列表，不改轨道电平；缺省（旧工程）不写该字段，
 * 因此旧文档序列化逐字节不变。删除总线时才一并清掉轨道上的总线分配，避免留下指向不存在总线的数据。
 */
function updateMasterAudioInDraft(draft: Timeline, patch: MasterAudioPatch, warnings: string[] = []): void {
  if (
    patch.volume === undefined
    && patch.limiter === undefined
    && patch.loudnessTargetLufs === undefined
    && patch.buses === undefined
  ) {
    throw new Error("至少提供 volume、limiter、loudnessTargetLufs 或 buses 之一");
  }
  if (patch.buses !== undefined) {
    const nextBuses = patch.buses === null ? [] : normalizeAudioBusInputs(patch.buses);
    if (nextBuses.length) draft.audioBuses = nextBuses;
    else delete draft.audioBuses;
    const keptBusIds = new Set(nextBuses.map(bus => bus.id));
    let clearedTracks = 0;
    for (const track of draft.tracks) {
      if (track.busId === undefined || keptBusIds.has(track.busId)) continue;
      delete track.busId;
      clearedTracks += 1;
    }
    if (clearedTracks) {
      warnings.push(`音频总线已删除，${clearedTracks} 条轨道的总线分配已取消，改为直接进入主总线`);
    }
  }
  const next: TimelineMasterAudio = { ...draft.masterAudio };
  if (patch.volume !== undefined) {
    if (patch.volume === null) delete next.volume;
    else {
      next.volume = clampAudioSetting(
        patch.volume,
        masterAudioVolumeDbBounds.min,
        masterAudioVolumeDbBounds.max,
        "主音量（dB）",
      );
    }
  }
  if (patch.limiter !== undefined) {
    if (patch.limiter === null) delete next.limiter;
    else {
      const limiter = mergeAudioLimiter(next.limiter, patch.limiter);
      if (limiter) next.limiter = limiter;
      else delete next.limiter;
    }
  }
  if (patch.loudnessTargetLufs !== undefined) {
    if (patch.loudnessTargetLufs === null) delete next.loudnessTargetLufs;
    else {
      next.loudnessTargetLufs = clampAudioSetting(
        patch.loudnessTargetLufs,
        loudnessTargetLufsBounds.min,
        loudnessTargetLufsBounds.max,
        "交付响度目标（LUFS）",
      );
    }
  }
  if (Object.keys(next).length) draft.masterAudio = next;
  else delete draft.masterAudio;
}

export function updateMasterAudio(timeline: Timeline, patch: MasterAudioPatch): Timeline {
  const draft = cloneTimeline(timeline);
  updateMasterAudioInDraft(draft, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

/** 删除片段；轨道因此变空且不是最后一条时一并回收，避免越编辑空轨越多。 */
export function removeClip(timeline: Timeline, clipId: string): Timeline {
  return removeClips(timeline, [clipId], "lift").timeline;
}

export type ClipRemovalMode = "lift" | "ripple";

export interface TrackRemovalShift {
  trackId: string;
  /** 该轨被删片段总时长，也是剩余片段整体左移的 tick 数。 */
  deltaTicks: number;
}

export interface RemoveClipsResult {
  timeline: Timeline;
  /** 实际删除的片段 id，按入参去重后的顺序。 */
  removedClipIds: string[];
  /** 发生片段删除的轨道 id；波纹删除不会联动其他轨道。 */
  affectedTrackIds: string[];
  /** 因波纹收拢而左移的片段 id。 */
  shiftedClipIds: string[];
  /** 波纹模式下各轨实际左移量；lift 为空数组。 */
  shifts: TrackRemovalShift[];
  /** 所有发生左移的轨道位移量一致时的公共值；无位移或多轨不同时缺省。 */
  deltaTicks?: number;
  /** 跟随字幕同步产生的面向用户提示，例如解除跟随或同轨推挤。 */
  warnings: string[];
}

/**
 * 批量删除片段。
 * - lift：逐个删除并保留空隙，与 removeClip 结果等价。
 * - ripple：只收拢被删片段所在的轨道；同一轨道按被删总时长，把最早被删起点之后的剩余片段整体左移，不跨轨联动。
 * 任一片段不存在或位于锁定轨时整体失败，原时间轴不变。
 */
export function removeClips(timeline: Timeline, clipIds: readonly string[], mode: ClipRemovalMode = "lift"): RemoveClipsResult {
  if (!clipIds.length) {
    return { timeline, removedClipIds: [], affectedTrackIds: [], shiftedClipIds: [], shifts: [], warnings: [] };
  }
  if (mode !== "lift" && mode !== "ripple") throw new Error("未知的删除模式");
  const draft = cloneTimeline(timeline);
  const warnings: string[] = [];
  const result = removeClipsInDraft(draft, clipIds, mode);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline, warnings }), ...result, warnings };
}

function removeClipsInDraft(
  draft: Timeline,
  clipIds: readonly string[],
  mode: ClipRemovalMode,
): Omit<RemoveClipsResult, "timeline" | "warnings"> {
  const uniqueIds = [...new Set(clipIds)];
  const removedSet = new Set(uniqueIds);
  const locations = uniqueIds.map(clipId => {
    const found = locateClip(draft, clipId);
    if (!found) throw new Error("片段不存在，可能已被删除");
    return found;
  });
  for (const found of locations) assertTrackUnlocked(found.track);
  const affectedTrackIds = [...new Set(locations.map(found => found.track.id))];

  if (mode === "lift") {
    for (const track of draft.tracks) {
      if (!affectedTrackIds.includes(track.id)) continue;
      track.clips = track.clips.filter(clip => !removedSet.has(clip.id));
    }
    dropEmptyTracks(draft, affectedTrackIds);
    return { removedClipIds: uniqueIds, affectedTrackIds, shiftedClipIds: [], shifts: [] };
  }

  // ACT: 按每个被删片段做前缀收拢，支持不连续多选；不能拿总时长统一左移。
  const groups = new Map<string, { removed: { startTicks: number; durationTicks: number }[] }>();
  for (const found of locations) {
    const group = groups.get(found.track.id) ?? { removed: [] };
    group.removed.push({ startTicks: found.clip.start.ticks, durationTicks: found.clip.duration.ticks });
    groups.set(found.track.id, group);
  }
  const shifts: TrackRemovalShift[] = [];
  const shiftedClipIds: string[] = [];
  for (const [trackId, group] of groups) {
    const track = draft.tracks.find(item => item.id === trackId);
    if (!track) continue;
    const removed = [...group.removed].sort((left, right) => left.startTicks - right.startTicks);
    const removedTicks = removed.reduce((sum, item) => sum + item.durationTicks, 0);
    track.clips = track.clips.filter(clip => !removedSet.has(clip.id));
    const movedClipIds: string[] = [];
    for (const clip of track.clips) {
      const delta = removed
        .filter(item => item.startTicks < clip.start.ticks)
        .reduce((sum, item) => sum + item.durationTicks, 0);
      if (!delta) continue;
      const nextStart = clip.start.ticks - delta;
      if (nextStart < 0) throw new Error("波纹删除后片段起点为负，请减少一次删除的片段数量");
      clip.start = createMediaTime(nextStart, draft.timebase);
      movedClipIds.push(clip.id);
    }
    sortClips(track);
    if (movedClipIds.length) {
      shifts.push({ trackId, deltaTicks: removedTicks });
      shiftedClipIds.push(...movedClipIds);
    }
  }
  dropEmptyTracks(draft, affectedTrackIds);
  const uniqueDeltas = new Set(shifts.map(shift => shift.deltaTicks));
  return {
    removedClipIds: uniqueIds,
    affectedTrackIds,
    shiftedClipIds,
    shifts,
    ...(uniqueDeltas.size === 1 ? { deltaTicks: shifts[0]!.deltaTicks } : {}),
  };
}

// ACT: 只回收本次操作变空的源轨道，不碰用户刚手动新建、还没放素材的轨道。
function dropEmptyTracks(draft: Timeline, candidates: string[]): void {
  if (draft.tracks.length <= 1) return;
  draft.tracks = draft.tracks.filter(track => track.clips.length > 0 || !candidates.includes(track.id));
}

/** 剪贴板快照：保存片段内容而不是只存 id，源片段被删除后仍能粘贴。 */
export interface ClipboardClipSnapshot {
  clip: TimelineClip;
  sourceTrackId: string;
}

export interface PasteClipsResult {
  timeline: Timeline;
  clipIds: string[];
  affectedTrackIds: string[];
}

function trackKindForAssetKind(kind: TimelineAssetKind): TimelineTrackKind {
  if (kind === "audio") return "audio";
  if (kind === "text") return "text";
  return "video";
}

/**
 * 从内容快照粘贴片段：每条都生成新 id，按内容找可用的同类型轨道；
 * 源轨道已删除时新建同类型轨，不再依赖源片段仍然存在。
 * 连续片段按组落位，组内相对位置与空隙保持不变，占用时从组尾后推。
 */
export function pasteClipSnapshots(
  timeline: Timeline,
  snapshots: readonly ClipboardClipSnapshot[],
  offsetTicks: number,
): PasteClipsResult {
  if (!snapshots.length) return { timeline, clipIds: [], affectedTrackIds: [] };
  const draft = cloneTimeline(timeline);
  const offset = safeTicks(offsetTicks, "offset");
  const groups = new Map<string, { snapshot: ClipboardClipSnapshot; desiredStart: number }[]>();
  const destBySnapshot = new Map<ClipboardClipSnapshot, string>();
  for (const snapshot of snapshots) {
    const kind = snapshot.clip.assetRef.kind;
    const wantedKind = trackKindForAssetKind(kind);
    const track = draft.tracks.find(item => item.id === snapshot.sourceTrackId && !item.locked && isAssetCompatible(item.kind, kind))
      ?? draft.tracks.find(item => item.kind === wantedKind && !item.locked && isAssetCompatible(item.kind, kind))
      ?? createTrack(draft, wantedKind);
    const desiredStart = Math.max(0, snapshot.clip.start.ticks + offset);
    const group = groups.get(track.id);
    if (group) group.push({ snapshot, desiredStart });
    else groups.set(track.id, [{ snapshot, desiredStart }]);
    destBySnapshot.set(snapshot, track.id);
  }
  const created = new Map<ClipboardClipSnapshot, string>();
  for (const [trackId, entries] of groups) {
    const track = draft.tracks.find(item => item.id === trackId)!;
    const desired = entries
      .map(entry => ({ entry, startTicks: entry.desiredStart, endTicks: entry.desiredStart + entry.snapshot.clip.duration.ticks }))
      .sort((left, right) => left.startTicks - right.startTicks);
    const runs: typeof desired[] = [];
    for (const entry of desired) {
      const run = runs[runs.length - 1];
      if (run && entry.startTicks <= run[run.length - 1]!.endTicks) run.push(entry);
      else runs.push([entry]);
    }
    for (const run of runs) {
      const boxStart = run[0]!.startTicks;
      const boxEnd = Math.max(...run.map(entry => entry.endTicks));
      const plan = resolvePlacementPlan(draft, {
        trackId,
        startTicks: boxStart,
        durationTicks: boxEnd - boxStart,
        mode: "auto",
        compatible: true,
      });
      if (plan.invalid) throw new TimelineOverlapError(plan.invalid.message, plan.invalid.code);
      applyPlacementShifts(draft, plan);
      const shift = plan.startTicks - boxStart;
      for (const entry of run) {
        const copy = structuredClone(entry.entry.snapshot.clip);
        copy.id = newClipId();
        copy.start = createMediaTime(entry.startTicks + shift, draft.timebase);
        track.clips.push(copy);
        created.set(entry.entry.snapshot, copy.id);
      }
    }
    sortClips(track);
  }
  return {
    timeline: finalizeTimelineDraft(draft, { before: timeline }),
    clipIds: snapshots.map(snapshot => created.get(snapshot)!),
    affectedTrackIds: [...new Set(destBySnapshot.values())],
  };
}

export interface DuplicateClipsResult {
  timeline: Timeline;
  /** 新片段 id，顺序与入参去重后的顺序一致。 */
  clipIds: string[];
}

/**
 * 把选中片段复制到同轨偏移位置。
 *
 * 同一轨道的选中片段视为一组刚性位移，组内相对位置不变；落位复用 resolvePlacementPlan 的插入语义，
 * 与已有片段冲突时从碰撞点起把后续片段右推，不产生重叠。任一片段不存在或位于锁定轨时整体失败。
 */
export function duplicateClips(timeline: Timeline, clipIds: readonly string[], offsetTicks: number): DuplicateClipsResult {
  if (!clipIds.length) return { timeline, clipIds: [] };
  const draft = cloneTimeline(timeline);
  const newClipIds = duplicateClipsInDraft(draft, clipIds, offsetTicks);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), clipIds: newClipIds };
}

function duplicateClipsInDraft(draft: Timeline, clipIds: readonly string[], offsetTicks: number): string[] {
  const offset = safeTicks(offsetTicks, "offset");
  const uniqueIds = [...new Set(clipIds)];
  const locations = uniqueIds.map(clipId => {
    const found = locateClip(draft, clipId);
    if (!found) throw new Error("片段不存在，可能已被删除");
    return found;
  });
  for (const found of locations) assertTrackUnlocked(found.track);
  // ACT: 复制默认落在整组之后；否则小偏移会压住源片段，插入后推会把源片段推到副本后面。
  const sourceStart = Math.min(...locations.map(found => found.clip.start.ticks));
  const sourceEnd = Math.max(...locations.map(found => found.clip.start.ticks + found.clip.duration.ticks));
  const effectiveOffset = Math.max(offset, sourceEnd - sourceStart);
  const groups = new Map<string, ClipLocation[]>();
  for (const found of locations) {
    const group = groups.get(found.track.id);
    if (group) group.push(found);
    else groups.set(found.track.id, [found]);
  }
  const copies = new Map<string, TimelineClip>();
  for (const [trackId, group] of groups) {
    const track = draft.tracks.find(item => item.id === trackId);
    if (!track) throw new Error("目标轨道不存在");
    const requested = group
      .map(({ clip }) => {
        const startTicks = clip.start.ticks + effectiveOffset;
        return { clip, startTicks, endTicks: startTicks + clip.duration.ticks };
      })
      .sort((left, right) => left.startTicks - right.startTicks);
    // ACT: 按连续段分别落位，组内空隙原样保留，不拿包围盒跨度推开无关片段。
    const runs: typeof requested[] = [];
    for (const item of requested) {
      const run = runs[runs.length - 1];
      if (run && item.startTicks <= run[run.length - 1]!.endTicks) run.push(item);
      else runs.push([item]);
    }
    for (const run of runs) {
      const boxStartTicks = run[0]!.startTicks;
      const boxEndTicks = Math.max(...run.map(item => item.endTicks));
      const plan = resolvePlacementPlan(draft, {
        trackId,
        startTicks: boxStartTicks,
        durationTicks: boxEndTicks - boxStartTicks,
        mode: "auto",
      });
      if (plan.invalid) throw new TimelineOverlapError(plan.invalid.message, plan.invalid.code);
      applyPlacementShifts(draft, plan);
      const deltaTicks = plan.startTicks - boxStartTicks;
      for (const item of run) {
        const copy = structuredClone(item.clip);
        copy.id = newClipId();
        copy.start = createMediaTime(item.startTicks + deltaTicks, draft.timebase);
        track.clips.push(copy);
        copies.set(item.clip.id, copy);
      }
    }
    sortClips(track);
  }
  return uniqueIds.map(clipId => copies.get(clipId)!.id);
}

/** 新建一个无源文件的文字占位片段，供「新建片段」命令在没有画布资产选择时使用。 */
export function createPlaceholderClip(timeline: Timeline, startTicks: number): InsertClipResult {
  const draft = cloneTimeline(timeline);
  const placement = createPlaceholderClipInDraft(draft, startTicks);
  return { ...placement, timeline: finalizeTimelineDraft(draft, { before: timeline }) };
}

function createPlaceholderClipInDraft(draft: Timeline, startTicks: number): InsertClipPlacement {
  const durationTicks = Math.max(frameTicks(draft), Math.round(draft.timebase * 3));
  return insertClipInDraft(draft, {
    trackKind: "text",
    assetRef: { assetId: `text-${crypto.randomUUID().slice(0, 8)}`, kind: "text" },
    name: "文字片段",
    startTicks,
    durationTicks,
    // ACT: 「新建片段」是显式创建命令，没有文字轨或播放头压在旧字幕上时允许新建文字轨。
    allowNewTrack: true,
  });
}

/**
 * 在播放头位置切分片段；UI 与 Agent 共用同一规则：切点吸附到帧边界，左右至少各保留一帧。
 * 公共实现保证不会产生零帧片段，调用方不再各自补判断。
 */
export function splitClipAt(
  timeline: Timeline,
  clipId: string,
  atTicks: number,
): { timeline: Timeline; leftId: string; rightId: string; warnings: string[] } {
  const draft = cloneTimeline(timeline);
  const warnings: string[] = [];
  const result = splitClipAtInDraft(draft, clipId, atTicks);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline, warnings }), ...result, warnings };
}

/**
 * 按切点把动画曲线拆成左右两段：切点处补一个插值关键帧，右段关键帧整体前移。
 * easing 归属区间起点关键帧（求值器用 from.easing 插值到下一帧），所以切口两侧新增的关键帧
 * 都继承切点所在区间起点关键帧的 easing；右段首个关键帧若回落到默认 linear，切点后的插值语义会改变。
 */
export function splitAnimationCurves(curves: readonly AnimationCurve[], cutTicks: number, timebase: number): {
  left: AnimationCurve[];
  right: AnimationCurve[];
} {
  const left: AnimationCurve[] = [];
  const right: AnimationCurve[] = [];
  for (const curve of curves) {
    if (!curve.keyframes.length) continue;
    const cutTime = createMediaTime(cutTicks, timebase);
    const cutValue = evaluateAnimationCurve(curve, cutTime);
    const previousKeys = curve.keyframes.filter(keyframe => keyframe.time.ticks < cutTicks);
    const cutEasing = previousKeys.length ? previousKeys[previousKeys.length - 1]!.easing : undefined;
    const cutKeyframe: Keyframe = { time: cutTime, value: cutValue, ...(cutEasing !== undefined ? { easing: cutEasing } : {}) };
    const leftKeys = curve.keyframes
      .filter(keyframe => keyframe.time.ticks <= cutTicks)
      .map(keyframe => structuredClone(keyframe));
    if (!leftKeys.length || leftKeys[leftKeys.length - 1]!.time.ticks !== cutTicks) {
      leftKeys.push(structuredClone(cutKeyframe));
    }
    const rightKeys = curve.keyframes
      .filter(keyframe => keyframe.time.ticks >= cutTicks)
      .map(keyframe => ({ ...structuredClone(keyframe), time: createMediaTime(keyframe.time.ticks - cutTicks, timebase) }));
    if (!rightKeys.length || rightKeys[0]!.time.ticks !== 0) {
      rightKeys.unshift({ ...structuredClone(cutKeyframe), time: createMediaTime(0, timebase) });
    }
    if (leftKeys.length) left.push({ property: curve.property, keyframes: leftKeys });
    if (rightKeys.length) right.push({ property: curve.property, keyframes: rightKeys });
  }
  return { left, right };
}

/**
 * 按源切点把片段拆成左右两段：左段就地改写（保留 id），右段是复制全部字段的新片段。
 * splitClipAt 与覆盖切分共用这一份文本/动画/淡变规则，避免出现两套裁剪语义。
 */
function splitClipContent(clip: TimelineClip, leftDurationTicks: number, sourceCutTicks: number, timebase: number): TimelineClip {
  // ACT: 左段时长由调用方的源窗口分配决定，这里只按切点算源窗口；参数位置保留以维持调用形状。
  void leftDurationTicks;
  const speed = clipSpeed(clip);
  // ACT: 倒放片段的左半在时间轴前段却对应源窗口后半段，切分必须把源窗口反向分配；
  // 定格片段两侧都用同一帧，不改源窗口（由 tpad 按 duration 补齐）。
  const reverse = clip.reverse === true;
  const freeze = clip.freeze === true;
  const leftTrimIn = freeze ? clip.trimIn.ticks : reverse ? sourceCutTicks : clip.trimIn.ticks;
  const leftTrimOut = freeze ? clip.trimOut.ticks : reverse ? clip.trimOut.ticks : sourceCutTicks;
  const rightTrimIn = freeze ? clip.trimIn.ticks : reverse ? clip.trimIn.ticks : sourceCutTicks;
  const rightTrimOut = freeze ? clip.trimOut.ticks : reverse ? sourceCutTicks : clip.trimOut.ticks;
  const leftDuration = sourceWindowToTimelineTicks(leftTrimOut - leftTrimIn, speed);
  const rightDuration = sourceWindowToTimelineTicks(rightTrimOut - rightTrimIn, speed);
  const right: TimelineClip = {
    ...structuredClone(clip),
    id: newClipId(),
    start: createMediaTime(clip.start.ticks + leftDuration, timebase),
    duration: createMediaTime(rightDuration, timebase),
    trimIn: createMediaTime(rightTrimIn, timebase),
    trimOut: createMediaTime(rightTrimOut, timebase),
  };
  // ACT: 只拆 text 正文；name 是显示标签（占位名如“文字片段”不能当正文切开），也不再追加“（后段）”。
  const content = clip.text;
  if (content !== undefined) {
    const cut = Math.max(0, Math.min(content.length, Math.round(content.length * (leftDuration / Math.max(1, leftDuration + rightDuration)))));
    clip.text = content.slice(0, cut);
    right.text = content.slice(cut);
  }
  // ACT: 关键帧时间相对片段起点；切分时按切点插值重建两侧曲线，保证动画在切口连续。
  if (clip.animations?.length) {
    const splitCurves = splitAnimationCurves(clip.animations, leftDuration, timebase);
    if (splitCurves.left.length) clip.animations = splitCurves.left;
    else delete clip.animations;
    if (splitCurves.right.length) right.animations = splitCurves.right;
    else delete right.animations;
  }
  clip.trimIn = createMediaTime(leftTrimIn, timebase);
  clip.trimOut = createMediaTime(leftTrimOut, timebase);
  clip.duration = createMediaTime(leftDuration, timebase);
  // ACT: 切分后的左右段各自只保留朝向切口外侧的淡变：左段留淡入，右段留淡出。
  if (clip.audioFade) {
    const fadeIn = clip.audioFade.fadeIn;
    const fadeOut = clip.audioFade.fadeOut;
    clip.audioFade = fadeIn
      ? { fadeIn: createMediaTime(Math.min(fadeIn.ticks, leftDuration), timebase), fadeOut: createMediaTime(0, timebase) }
      : { fadeIn: createMediaTime(0, timebase), fadeOut: createMediaTime(0, timebase) };
    right.audioFade = fadeOut
      ? { fadeIn: createMediaTime(0, timebase), fadeOut: createMediaTime(Math.min(fadeOut.ticks, rightDuration), timebase) }
      : { fadeIn: createMediaTime(0, timebase), fadeOut: createMediaTime(0, timebase) };
  }
  clampTransition(clip);
  clampTransition(right);
  clampAudioFade(clip);
  clampAudioFade(right);
  return right;
}

function splitClipAtInDraft(draft: Timeline, clipId: string, atTicks: number): { leftId: string; rightId: string } {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  const { clip, track, index } = found;
  if (clip.timeMap !== undefined) throw new Error("速度曲线片段不支持切分，请先清除速度曲线");
  assertNotMulticamAngleClip(draft, clip.id, "切分");
  const frame = frameTicks(draft);
  const at = roundTicksToFrame(safeTicks(atTicks, "播放头"), frame);
  const end = clipEnd(clip).ticks;
  const speed = clipSpeed(clip);
  const cutTimeline = at - clip.start.ticks;
  const rightTimeline = end - at;
  if (cutTimeline <= 0 || rightTimeline <= 0) throw new Error("播放头必须位于片段内部才能切分");
  if (cutTimeline < frame || rightTimeline < frame) throw new Error("切分后左右两侧都必须至少保留一帧");
  // ACT: 切点按“时间轴 tick × 速度”落到源 tick；倒放片段的时间轴前段对应源窗口后段，
  // 切点必须从 trimOut 反向扣减，否则切出的两段源内容会错位。
  const cutSourceTicks = timelineTicksToSourceTicks(cutTimeline, speed);
  const sourceCut = clip.reverse === true
    ? clip.trimOut.ticks - cutSourceTicks
    : clip.trimIn.ticks + cutSourceTicks;
  const minSourceWindow = minimumSourceWindowTicks(draft, speed);
  const leftSource = sourceCut - clip.trimIn.ticks;
  const rightSource = clip.trimOut.ticks - sourceCut;
  if (leftSource < minSourceWindow || rightSource < minSourceWindow) throw new Error("切分后左右两侧都必须至少保留一帧");
  const leftDuration = sourceWindowToTimelineTicks(leftSource, speed);
  const right = splitClipContent(clip, leftDuration, sourceCut, draft.timebase);
  track.clips.splice(index + 1, 0, right);
  sortClips(track);
  return { leftId: clip.id, rightId: right.id };
}

export interface PlacementOverwriteResult {
  removedClipIds: string[];
  createdClipIds: string[];
}

/**
 * 把覆盖计划落到 draft：删除、裁头、裁尾或切分被区间压住的片段。
 * 切分右段复制原片段全部字段（文本、变换、效果、转场、动画、淡变），并沿用 splitClipAt 的切分规则。
 */
export function applyPlacementOverwrites(draft: Timeline, overwrites: readonly PlacementOverwrite[]): PlacementOverwriteResult {
  const removedClipIds: string[] = [];
  const createdClipIds: string[] = [];
  for (const overwrite of overwrites) {
    const found = locateClip(draft, overwrite.clipId);
    if (!found) throw new Error("被覆盖的片段不存在，可能已被删除");
    assertTrackUnlocked(found.track);
    if (overwrite.action !== "remove" && found.clip.timeMap !== undefined) {
      throw new Error("被覆盖的片段使用速度曲线，不支持裁剪或切分，请先清除速度曲线");
    }
    if (overwrite.action === "remove") {
      found.track.clips.splice(found.index, 1);
      removedClipIds.push(overwrite.clipId);
      continue;
    }
    if (overwrite.action === "trimEnd" || overwrite.action === "trimStart") {
      const { clip } = found;
      clip.start = createMediaTime(overwrite.span.startTicks, draft.timebase);
      clip.trimIn = createMediaTime(overwrite.span.trimInTicks, draft.timebase);
      clip.trimOut = createMediaTime(overwrite.span.trimOutTicks, draft.timebase);
      clip.duration = createMediaTime(overwrite.span.durationTicks, draft.timebase);
      clampTransition(clip);
      clampAudioFade(clip);
      continue;
    }
    // ACT: 切分用两次公共切分实现：先切出左段，再从右段切掉被覆盖的中间段；右段起点按计划对齐到新区间终点。
    const { clip, track, index } = found;
    const left = overwrite.left;
    const right = overwrite.right;
    if (right.startTicks <= clip.start.ticks + left.durationTicks) throw new Error("覆盖切分点不合法，请重新放置");
    const middle = splitClipContent(clip, left.durationTicks, left.trimOutTicks, draft.timebase);
    const middleDuration = Math.min(right.startTicks - clip.start.ticks - left.durationTicks, middle.duration.ticks);
    if (middleDuration <= 0) throw new Error("覆盖切分点不合法，请重新放置");
    const tail = splitClipContent(middle, middleDuration, right.trimInTicks, draft.timebase);
    tail.start = createMediaTime(right.startTicks, draft.timebase);
    tail.duration = createMediaTime(right.durationTicks, draft.timebase);
    tail.trimIn = createMediaTime(right.trimInTicks, draft.timebase);
    tail.trimOut = createMediaTime(right.trimOutTicks, draft.timebase);
    track.clips.splice(index + 1, 0, tail);
    sortClips(track);
    createdClipIds.push(tail.id);
  }
  return { removedClipIds, createdClipIds };
}

/**
 * 重新链接缺失片段到新资产：只替换 assetRef，保留片段位置与入点。
 * 新资产源时长已知且比当前 trimOut 短时同步收缩 trimOut，避免产生越界数据。
 */
export function relinkClipAsset(timeline: Timeline, clipId: string, assetRef: TimelineAssetRef): Timeline {
  const draft = cloneTimeline(timeline);
  relinkClipAssetInDraft(draft, clipId, assetRef);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function relinkClipAssetInDraft(draft: Timeline, clipId: string, assetRef: TimelineAssetRef): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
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
      resyncClipDuration(clip);
      clampAudioFade(clip);
      clampTransition(clip);
    }
  }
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
  const location = locateClip(draft, clipId);
  if (!location) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(location.track);
  const { clip } = location;
  if (classifyClipTrim(clip, frameTicks(draft)) !== "default") throw new Error("该片段不是默认裁剪，未自动恢复完整片长");
  const source = clip.assetRef.sourceDuration!.ticks;
  // ACT: 恢复完整片长也要受下一片段限制，不能靠 finalize 报重叠。
  const bounds = resolveTrimBounds(draft, clipId);
  if (clip.trimIn.ticks + (source - clip.trimIn.ticks) > bounds.trimOutMax) {
    throw new Error("后一片段挡住了完整片长，请先移开或缩短后面的片段");
  }
  clip.trimOut = createMediaTime(source, draft.timebase);
  resyncClipDuration(clip);
  clampAudioFade(clip);
  clampTransition(clip);
  return finalizeTimelineDraft(draft, { before: timeline });
}

export function applySourceDuration(
  timeline: Timeline,
  clipId: string,
  sourceTicks: number,
  untrimmedTrimOutTicks?: number,
): Timeline {
  const draft = cloneTimeline(timeline);
  applySourceDurationInDraft(draft, clipId, sourceTicks, untrimmedTrimOutTicks);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function applySourceDurationInDraft(
  draft: Timeline,
  clipId: string,
  sourceTicks: number,
  untrimmedTrimOutTicks?: number,
): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  const { clip } = found;
  const source = safeTicks(sourceTicks, "sourceDuration");
  if (source <= 0) throw new Error("资产时长必须大于 0");
  if (source <= clip.trimIn.ticks) return; // 探测值不可信时不写入，避免制造非法 trim。
  clip.assetRef.sourceDuration = createMediaTime(source, draft.timebase);
  if (clip.trimOut.ticks > source) {
    clip.trimOut = createMediaTime(source, draft.timebase);
    resyncClipDuration(clip);
    clampAudioFade(clip);
    clampTransition(clip);
  } else if (
    untrimmedTrimOutTicks !== undefined
    && clip.trimIn.ticks === 0
    && clip.trimOut.ticks === untrimmedTrimOutTicks
    && clip.duration.ticks === clipTimelineDurationTicks(clip)
    && source > untrimmedTrimOutTicks
  ) {
    clip.trimOut = createMediaTime(source, draft.timebase);
    resyncClipDuration(clip);
    clampAudioFade(clip);
    clampTransition(clip);
  }
}

interface AssetRefInput extends Omit<TimelineAssetRef, "sourceDuration"> {
  sourceDurationTicks?: number;
}

interface TransitionInput {
  kind: "fade" | "crossfade" | "slide" | "wipe" | "dipToBlack";
  durationTicks: number;
  easing?: TimelineEasing;
  direction?: "left" | "right" | "up" | "down";
}

interface ClipSettingsInput extends Omit<ClipSettingsPatch, "transition"> {
  transition?: TransitionInput | null;
}

function toAssetRef(input: AssetRefInput, timebase: number): TimelineAssetRef {
  const { sourceDurationTicks, ...rest } = input;
  return {
    ...rest,
    ...(sourceDurationTicks !== undefined ? { sourceDuration: createMediaTime(sourceDurationTicks, timebase) } : {}),
  };
}

function toSettings(input: ClipSettingsInput, timebase: number): ClipSettingsPatch {
  const { transition, ...rest } = input;
  if (transition === undefined) return rest;
  if (transition === null) return { ...rest, transition: null };
  const { durationTicks, ...settings } = transition;
  return { ...rest, transition: { ...settings, duration: createMediaTime(durationTicks, timebase) } };
}

function draftDurationTicks(draft: Timeline): number {
  return computeTimelineDuration(draft).ticks;
}

export interface AddClipEffectInput {
  clipId: string;
  effectId: string;
  /** 只传要覆盖的参数；缺省/未知 key 由 normalizeTimelineEffectParams 补齐与丢弃。 */
  params?: TimelineEffectParams;
}

export interface AddClipEffectResult {
  timeline: Timeline;
  effectInstanceId: string;
}

function newEffectInstanceId(): string {
  return `effect-${crypto.randomUUID().slice(0, 8)}`;
}

/** 效果按 scope 匹配片段：画面效果只挂视频轨视频/图片，音频效果只挂带音轨的片段；与 validateTimeline 同一判定。 */
function assertClipSupportsEffect(track: TimelineTrack, clip: TimelineClip, def: TimelineEffectDefinition): void {
  if (clip.assetRef.kind === "timeline") {
    throw new Error("嵌套序列片段不能直接添加效果，请进入嵌套序列内部添加效果");
  }
  if (clipSupportsEffectScope(track.kind, clip.assetRef.kind, def.scope)) return;
  throw new Error(def.scope === "audio"
    ? `「${def.name}」只作用于片段声音：请加到音频轨的音频片段或带原声的视频片段上`
    : `「${def.name}」只作用于画面：请加到视频轨的视频或图片片段上`);
}

function locateClipEffect(clip: TimelineClip, effectInstanceId: string): TimelineClipEffect | undefined {
  return clip.effects?.find(instance => instance.id === effectInstanceId);
}

function addClipEffectInDraft(draft: Timeline, input: AddClipEffectInput): string {
  const found = locateClip(draft, input.clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  const def = findTimelineEffect(input.effectId);
  if (!def) throw new Error(`未知效果「${input.effectId}」`);
  assertClipSupportsEffect(found.track, found.clip, def);
  const effects = found.clip.effects ?? [];
  if (effects.length >= maxClipEffects) throw new Error(`每个片段最多 ${maxClipEffects} 个效果，请先删除一个再添加`);
  const instance: TimelineClipEffect = {
    id: newEffectInstanceId(),
    effectId: def.id,
    params: normalizeTimelineEffectParams(def, input.params),
  };
  found.clip.effects = [...effects, instance];
  return instance.id;
}

export function addClipEffect(timeline: Timeline, input: AddClipEffectInput): AddClipEffectResult {
  const draft = cloneTimeline(timeline);
  const effectInstanceId = addClipEffectInDraft(draft, input);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), effectInstanceId };
}

export interface ClipEffectPatch {
  enabled?: boolean;
  /** 局部覆盖：只改给出的参数 key，其余保持当前归一化值。 */
  params?: TimelineEffectParams;
}

function updateClipEffectInDraft(draft: Timeline, clipId: string, effectInstanceId: string, patch: ClipEffectPatch): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  const instance = locateClipEffect(found.clip, effectInstanceId);
  if (!instance) throw new Error("片段效果不存在，可能已被删除");
  const def = findTimelineEffect(instance.effectId);
  if (!def) throw new Error(`未知效果「${instance.effectId}」`);
  if (patch.enabled === undefined && patch.params === undefined) throw new Error("至少提供 enabled 或 params");
  if (patch.enabled !== undefined) instance.enabled = patch.enabled;
  if (patch.params !== undefined) {
    instance.params = normalizeTimelineEffectParams(def, { ...instance.params, ...patch.params });
  }
}

export function updateClipEffect(timeline: Timeline, clipId: string, effectInstanceId: string, patch: ClipEffectPatch): Timeline {
  const draft = cloneTimeline(timeline);
  updateClipEffectInDraft(draft, clipId, effectInstanceId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

function moveClipEffectInDraft(draft: Timeline, clipId: string, effectInstanceId: string, toIndex: number): number {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  const effects = found.clip.effects;
  if (!effects?.length) throw new Error("片段没有效果，无法调整顺序");
  const index = effects.findIndex(instance => instance.id === effectInstanceId);
  if (index < 0) throw new Error("片段效果不存在，可能已被删除");
  if (!Number.isFinite(toIndex) || toIndex < 0) throw new Error("目标序号必须是非负整数");
  const target = Math.max(0, Math.min(effects.length - 1, Math.round(toIndex)));
  if (target === index) return target;
  const [instance] = effects.splice(index, 1);
  effects.splice(target, 0, instance!);
  return target;
}

function removeClipEffectInDraft(draft: Timeline, clipId: string, effectInstanceId: string): void {
  const found = locateClip(draft, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  assertTrackUnlocked(found.track);
  const effects = found.clip.effects;
  const index = effects?.findIndex(instance => instance.id === effectInstanceId) ?? -1;
  if (!effects || index < 0) throw new Error("片段效果不存在，可能已被删除");
  effects.splice(index, 1);
  if (!effects.length) delete found.clip.effects;
}

export function moveClipEffect(timeline: Timeline, clipId: string, effectInstanceId: string, toIndex: number): Timeline {
  const draft = cloneTimeline(timeline);
  moveClipEffectInDraft(draft, clipId, effectInstanceId, toIndex);
  return finalizeTimelineDraft(draft, { before: timeline });
}

export function removeClipEffect(timeline: Timeline, clipId: string, effectInstanceId: string): Timeline {
  const draft = cloneTimeline(timeline);
  removeClipEffectInDraft(draft, clipId, effectInstanceId);
  return finalizeTimelineDraft(draft, { before: timeline });
}

/**
 * 主效果总线：作用于最终合成画面的整幅叠加，没有轨道级语义（替代「效果轨」的假入口）。
 * 命令与片段效果同构，但只接受画面效果，且上限是 maxMasterEffects。
 */
export interface AddMasterEffectInput {
  effectId: string;
  /** 只传要覆盖的参数；缺省 key 由 normalizeTimelineEffectParams 补齐、未知 key 丢弃。 */
  params?: TimelineEffectParams;
}

export interface AddMasterEffectResult {
  timeline: Timeline;
  masterEffectId: string;
}

/** 主效果只接受画面效果：音频效果必须挂到具体片段的声音链上。 */
function assertMasterEffectDefinition(effectId: string): TimelineEffectDefinition {
  const def = findTimelineEffect(effectId);
  if (!def) throw new Error(`未知效果「${effectId}」`);
  if (def.scope !== "video") {
    throw new Error(`主效果总线只接受画面效果，「${def.name}」是音频效果：请改加到对应片段的声音上`);
  }
  return def;
}

function addMasterEffectInDraft(draft: Timeline, input: AddMasterEffectInput): string {
  const def = assertMasterEffectDefinition(input.effectId);
  const effects = draft.masterEffects ?? [];
  if (effects.length >= maxMasterEffects) {
    throw new Error(`主效果总线最多 ${maxMasterEffects} 个效果，请先删除一个再添加`);
  }
  const instance: TimelineClipEffect = {
    id: newEffectInstanceId(),
    effectId: def.id,
    params: normalizeTimelineEffectParams(def, input.params),
  };
  draft.masterEffects = [...effects, instance];
  return instance.id;
}

function locateMasterEffect(draft: Timeline, masterEffectId: string): TimelineClipEffect {
  const instance = draft.masterEffects?.find(item => item.id === masterEffectId);
  if (!instance) throw new Error("主效果不存在，可能已被删除");
  return instance;
}

function updateMasterEffectInDraft(draft: Timeline, masterEffectId: string, patch: ClipEffectPatch): void {
  const instance = locateMasterEffect(draft, masterEffectId);
  const def = findTimelineEffect(instance.effectId);
  if (!def) throw new Error(`未知效果「${instance.effectId}」`);
  if (patch.enabled === undefined && patch.params === undefined) throw new Error("至少提供 enabled 或 params");
  if (patch.enabled !== undefined) instance.enabled = patch.enabled;
  if (patch.params !== undefined) {
    instance.params = normalizeTimelineEffectParams(def, { ...instance.params, ...patch.params });
  }
}

function removeMasterEffectInDraft(draft: Timeline, masterEffectId: string): void {
  const effects = draft.masterEffects;
  const index = effects?.findIndex(item => item.id === masterEffectId) ?? -1;
  if (!effects || index < 0) throw new Error("主效果不存在，可能已被删除");
  effects.splice(index, 1);
  if (!effects.length) delete draft.masterEffects;
}

export function addMasterEffect(timeline: Timeline, input: AddMasterEffectInput): AddMasterEffectResult {
  const draft = cloneTimeline(timeline);
  const masterEffectId = addMasterEffectInDraft(draft, input);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), masterEffectId };
}

export function updateMasterEffect(timeline: Timeline, masterEffectId: string, patch: ClipEffectPatch): Timeline {
  const draft = cloneTimeline(timeline);
  updateMasterEffectInDraft(draft, masterEffectId, patch);
  return finalizeTimelineDraft(draft, { before: timeline });
}

export function removeMasterEffect(timeline: Timeline, masterEffectId: string): Timeline {
  const draft = cloneTimeline(timeline);
  removeMasterEffectInDraft(draft, masterEffectId);
  return finalizeTimelineDraft(draft, { before: timeline });
}

/** 主效果总线的预览样式：整幅叠加，复用片段效果的 CSS 合成口径。 */
export function masterEffectPreviewStyle(timeline: Pick<Timeline, "masterEffects">): TimelineEffectPreviewStyle {
  return timelineEffectPreviewStyle(timeline.masterEffects);
}

/** 主效果总线的应用顺序：跳过 disabled 与未知效果，返回按顺序生效的实例（导出接在最终画面上）。 */
export function masterEffectOrder(timeline: Pick<Timeline, "masterEffects">): TimelineClipEffect[] {
  return (timeline.masterEffects ?? []).filter(instance =>
    instance.enabled !== false && findTimelineEffect(instance.effectId) !== undefined);
}

/**
 * 对已克隆的 draft 应用单条 Agent 时间轴命令，返回该项 outcome；不 clone、不 finalize。
 *
 * 这是命令语义的唯一实现：
 * - 单条入口 applyTimelineCommand（timelineCommands.ts）= clone 一次 → 本函数 → finalize 一次；
 * - 批量入口 applyTimelineEditBatch = clone 一次 → 逐条本函数（复用同一 draft）→ finalize 一次。
 * draft 上不保证中间态已通过整轴契约校验（例如逐条 updateClipTiming 可能临时乱序），
 * 因此批量不提前校验，只靠最终 finalize 一次收口；任一条命令抛错即整批丢弃 draft。
 */

/**
 * 族处理函数注册表：轨道/字幕/关键帧由 editAssembly 装配，ops 保留纯编辑原语与分派骨架。
 * ACT: 未装配时明确报错，不静默跳过命令；原导出路径保持不变。
 */
type TrackOps = {
  renameTrack(draft: Timeline, trackId: string, name: string | null): Timeline;
  removeTrack(draft: Timeline, trackId: string): { timeline: Timeline; removedClipIds: string[] };
  moveTrackTo(draft: Timeline, trackId: string, toIndex: number): Timeline;
  moveTrackBy(draft: Timeline, trackId: string, delta: number): Timeline;
};
type SubtitleOps = {
  splitTextClip(draft: Timeline, clipId: string, atTicks: number): { timeline: Timeline; leftId: string; rightId: string };
  mergeTextClips(draft: Timeline, leftClipId: string, rightClipId: string): { timeline: Timeline; clipId: string; warnings: string[] };
};
type KeyframeOps = {
  insertKeyframe(draft: Timeline, clipId: string, property: AnimationProperty, atTicks: number, value: number, easing?: TimelineEasing): Timeline;
  updateKeyframe(draft: Timeline, clipId: string, property: AnimationProperty, atTicks: number, patch: { value?: number; easing?: TimelineEasing; timeTicks?: number }): Timeline;
  removeKeyframe(draft: Timeline, clipId: string, property: AnimationProperty, atTicks: number): Timeline;
};

let trackOpsRegistry: TrackOps | undefined;
let subtitleOpsRegistry: SubtitleOps | undefined;
let keyframeOpsRegistry: KeyframeOps | undefined;

export function registerTrackOps(ops: TrackOps) { trackOpsRegistry = ops; }
export function registerSubtitleOps(ops: SubtitleOps) { subtitleOpsRegistry = ops; }
export function registerKeyframeOps(ops: KeyframeOps) { keyframeOpsRegistry = ops; }

function requireTrackOps(): TrackOps {
  if (!trackOpsRegistry) throw Object.assign(new Error("轨道编辑族尚未装配"), { code: "TIMELINE_EDIT_FAMILY_UNMOUNTED" });
  return trackOpsRegistry;
}
function requireSubtitleOps(): SubtitleOps {
  if (!subtitleOpsRegistry) throw Object.assign(new Error("字幕编辑族尚未装配"), { code: "TIMELINE_EDIT_FAMILY_UNMOUNTED" });
  return subtitleOpsRegistry;
}
function requireKeyframeOps(): KeyframeOps {
  if (!keyframeOpsRegistry) throw Object.assign(new Error("关键帧编辑族尚未装配"), { code: "TIMELINE_EDIT_FAMILY_UNMOUNTED" });
  return keyframeOpsRegistry;
}

export function applyTimelineCommandToDraft(
  draft: Timeline,
  name: string,
  args: Record<string, unknown>,
  timebase: number,
): unknown {
  switch (name) {
    case "insertClip": {
      const input = args as {
        targetTrackId?: string; trackKind: TimelineTrackKind; assetRef: AssetRefInput; name?: string; text?: string;
        startTicks: number; durationTicks: number; trimInTicks?: number; mode?: PlacementMode; allowNewTrack?: boolean;
      };
      const result = insertClipInDraft(draft, {
        ...(input.targetTrackId ? { targetTrackId: input.targetTrackId } : {}),
        trackKind: input.trackKind,
        assetRef: toAssetRef(input.assetRef, timebase),
        ...(input.name ? { name: input.name } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
        startTicks: input.startTicks,
        durationTicks: input.durationTicks,
        ...(input.trimInTicks !== undefined ? { trimInTicks: input.trimInTicks } : {}),
        mode: input.mode ?? "auto",
        ...(input.allowNewTrack !== undefined ? { allowNewTrack: input.allowNewTrack } : {}),
      });
      return { trackId: result.trackId, clipId: result.clipId, durationTicks: draftDurationTicks(draft) };
    }
    case "addTrack": {
      const trackId = addTrackInDraft(draft, (args as { kind: TimelineTrackKind }).kind);
      return { trackId };
    }
    case "moveClip": {
      const input = args as { clipId: string; targetTrackId: string; startTicks: number; mode?: PlacementMode };
      moveClipInDraft(draft, input.clipId, input.targetTrackId, input.startTicks, input.mode ?? "auto");
      const moved = draft.tracks.flatMap(track => track.clips).find(clip => clip.id === input.clipId);
      // ACT: 返回移动后的真实起点；调用方传的是请求值，可能被轨道边界或收拢规则改写。
      return { clipId: input.clipId, startTicks: moved?.start.ticks ?? input.startTicks, durationTicks: draftDurationTicks(draft) };
    }
    case "updateClipTrim": {
      const input = args as { clipId: string; startTicks: number; trimInTicks: number; trimOutTicks: number };
      updateClipTrimInDraft(draft, input.clipId, input);
      return { clipId: input.clipId, durationTicks: draftDurationTicks(draft) };
    }
    case "updateClipTiming": {
      const input = args as { clipId: string; startTicks?: number; trimInTicks?: number; trimOutTicks?: number };
      updateClipTimingInDraft(draft, input.clipId, {
        ...(input.startTicks !== undefined ? { startTicks: input.startTicks } : {}),
        ...(input.trimInTicks !== undefined ? { trimInTicks: input.trimInTicks } : {}),
        ...(input.trimOutTicks !== undefined ? { trimOutTicks: input.trimOutTicks } : {}),
      });
      return { clipId: input.clipId, durationTicks: draftDurationTicks(draft) };
    }
    case "updateClipSpeed": {
      const input = args as { clipId: string; speed: number };
      updateClipSpeedInDraft(draft, input.clipId, input.speed);
      return { clipId: input.clipId, speed: input.speed, durationTicks: draftDurationTicks(draft) };
    }
    case "addClipEffect": {
      const input = args as { clipId: string; effectId: string; params?: TimelineEffectParams };
      const effectInstanceId = addClipEffectInDraft(draft, {
        clipId: input.clipId,
        effectId: input.effectId,
        ...(input.params !== undefined ? { params: input.params } : {}),
      });
      return { clipId: input.clipId, effectId: input.effectId, effectInstanceId, durationTicks: draftDurationTicks(draft) };
    }
    case "updateClipEffect": {
      const input = args as { clipId: string; effectInstanceId: string; enabled?: boolean; params?: TimelineEffectParams };
      updateClipEffectInDraft(draft, input.clipId, input.effectInstanceId, {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.params !== undefined ? { params: input.params } : {}),
      });
      return { clipId: input.clipId, effectInstanceId: input.effectInstanceId, durationTicks: draftDurationTicks(draft) };
    }
    case "moveClipEffect": {
      const input = args as { clipId: string; effectInstanceId: string; toIndex: number };
      const toIndex = moveClipEffectInDraft(draft, input.clipId, input.effectInstanceId, input.toIndex);
      return { clipId: input.clipId, effectInstanceId: input.effectInstanceId, toIndex, durationTicks: draftDurationTicks(draft) };
    }
    case "removeClipEffect": {
      const input = args as { clipId: string; effectInstanceId: string };
      removeClipEffectInDraft(draft, input.clipId, input.effectInstanceId);
      return { clipId: input.clipId, effectInstanceId: input.effectInstanceId, removed: true, durationTicks: draftDurationTicks(draft) };
    }
    case "addMasterEffect": {
      const input = args as { effectId: string; params?: TimelineEffectParams };
      const masterEffectId = addMasterEffectInDraft(draft, {
        effectId: input.effectId,
        ...(input.params !== undefined ? { params: input.params } : {}),
      });
      return { effectId: input.effectId, masterEffectId, durationTicks: draftDurationTicks(draft) };
    }
    case "updateMasterEffect": {
      const input = args as { masterEffectId: string; enabled?: boolean; params?: TimelineEffectParams };
      updateMasterEffectInDraft(draft, input.masterEffectId, {
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.params !== undefined ? { params: input.params } : {}),
      });
      return { masterEffectId: input.masterEffectId, durationTicks: draftDurationTicks(draft) };
    }
    case "removeMasterEffect": {
      const { masterEffectId } = args as { masterEffectId: string };
      removeMasterEffectInDraft(draft, masterEffectId);
      return { masterEffectId, removed: true, durationTicks: draftDurationTicks(draft) };
    }
    case "addMarker": {
      const input = args as { atTicks: number; label?: string; color?: string };
      const markerId = addMarkerInDraft(draft, {
        atTicks: input.atTicks,
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
      });
      return { markerId, atTicks: input.atTicks, durationTicks: draftDurationTicks(draft) };
    }
    case "updateMarker": {
      const input = args as { markerId: string; atTicks?: number; label?: string | null; color?: string | null };
      updateMarkerInDraft(draft, input.markerId, {
        ...(input.atTicks !== undefined ? { atTicks: input.atTicks } : {}),
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
      });
      return { markerId: input.markerId, durationTicks: draftDurationTicks(draft) };
    }
    case "removeMarker": {
      const { markerId } = args as { markerId: string };
      removeMarkerInDraft(draft, markerId);
      return { markerId, removed: true, durationTicks: draftDurationTicks(draft) };
    }
    case "addSeamTransition": {
      const input = args as {
        leftClipId: string; rightClipId: string; kind: TimelineSeamTransitionKind; durationTicks: number;
        alignment?: NonNullable<TimelineSeamTransition["alignment"]>;
        direction?: NonNullable<TimelineSeamTransition["direction"]>;
        easing?: TimelineEasing;
      };
      const seamTransitionId = addSeamTransitionInDraft(draft, {
        leftClipId: input.leftClipId,
        rightClipId: input.rightClipId,
        kind: input.kind,
        durationTicks: input.durationTicks,
        ...(input.alignment !== undefined ? { alignment: input.alignment } : {}),
        ...(input.direction !== undefined ? { direction: input.direction } : {}),
        ...(input.easing !== undefined ? { easing: input.easing } : {}),
      });
      return { seamTransitionId, durationTicks: draftDurationTicks(draft) };
    }
    case "updateSeamTransition": {
      const input = args as {
        seamTransitionId: string; leftClipId?: string; rightClipId?: string; kind?: TimelineSeamTransitionKind;
        durationTicks?: number;
        alignment?: NonNullable<TimelineSeamTransition["alignment"]>;
        direction?: NonNullable<TimelineSeamTransition["direction"]>;
        easing?: TimelineEasing;
      };
      updateSeamTransitionInDraft(draft, input.seamTransitionId, {
        ...(input.leftClipId !== undefined ? { leftClipId: input.leftClipId } : {}),
        ...(input.rightClipId !== undefined ? { rightClipId: input.rightClipId } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.durationTicks !== undefined ? { durationTicks: input.durationTicks } : {}),
        ...(input.alignment !== undefined ? { alignment: input.alignment } : {}),
        ...(input.direction !== undefined ? { direction: input.direction } : {}),
        ...(input.easing !== undefined ? { easing: input.easing } : {}),
      });
      return { seamTransitionId: input.seamTransitionId, durationTicks: draftDurationTicks(draft) };
    }
    case "removeSeamTransition": {
      const { seamTransitionId } = args as { seamTransitionId: string };
      removeSeamTransitionInDraft(draft, seamTransitionId);
      return { seamTransitionId, removed: true, durationTicks: draftDurationTicks(draft) };
    }
    case "updateClipTimeMap": {
      const input = args as { clipId: string; points?: readonly ClipTimeMapPointInput[] | null };
      if (input.points === undefined) throw new Error("请提供速度曲线控制点；清除请传 null");
      updateClipTimeMapInDraft(draft, input.clipId, input.points);
      return { clipId: input.clipId, durationTicks: draftDurationTicks(draft) };
    }
    case "addMulticamGroup": {
      const input = args as unknown as AddMulticamGroupInput;
      const groupId = addMulticamGroupInDraft(draft, input);
      return { groupId, durationTicks: draftDurationTicks(draft) };
    }
    case "updateMulticamGroup": {
      const input = args as { groupId: string; name?: string | null; angles?: readonly MulticamAngleInput[] };
      updateMulticamGroupInDraft(draft, input.groupId, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.angles !== undefined ? { angles: input.angles } : {}),
      });
      return { groupId: input.groupId, durationTicks: draftDurationTicks(draft) };
    }
    case "removeMulticamGroup": {
      const { groupId } = args as { groupId: string };
      removeMulticamGroupInDraft(draft, groupId);
      return { groupId, removed: true, durationTicks: draftDurationTicks(draft) };
    }
    case "setMulticamSwitches": {
      const input = args as { groupId: string; switches?: readonly MulticamSwitchInput[] };
      setMulticamSwitchesInDraft(draft, input.groupId, input.switches ?? []);
      return { groupId: input.groupId, switchCount: input.switches?.length ?? 0, durationTicks: draftDurationTicks(draft) };
    }
    case "updateClipSettings": {
      const input = args as { clipId: string; settings: ClipSettingsInput };
      updateClipSettingsInDraft(draft, input.clipId, toSettings(input.settings, timebase));
      return { clipId: input.clipId, durationTicks: draftDurationTicks(draft) };
    }
    case "updateTrackSettings": {
      const input = args as {
        trackId: string; hidden?: boolean; muted?: boolean; locked?: boolean; solo?: boolean; name?: string | null;
        volume?: number; opacity?: number; ducking?: TimelineDucking | null;
        pan?: number | null; limiter?: AudioLimiterInput | null; busId?: string | null;
      };
      updateTrackSettingsInDraft(draft, input.trackId, {
        ...(input.hidden !== undefined ? { hidden: input.hidden } : {}),
        ...(input.muted !== undefined ? { muted: input.muted } : {}),
        ...(input.locked !== undefined ? { locked: input.locked } : {}),
        ...(input.solo !== undefined ? { solo: input.solo } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.volume !== undefined ? { volume: input.volume } : {}),
        ...(input.opacity !== undefined ? { opacity: input.opacity } : {}),
        ...(input.ducking !== undefined ? { ducking: input.ducking } : {}),
        ...(input.pan !== undefined ? { pan: input.pan } : {}),
        ...(input.limiter !== undefined ? { limiter: input.limiter } : {}),
        ...(input.busId !== undefined ? { busId: input.busId } : {}),
      });
      return { trackId: input.trackId, durationTicks: draftDurationTicks(draft) };
    }
    case "updateMasterAudio": {
      const input = args as MasterAudioPatch;
      const warnings: string[] = [];
      updateMasterAudioInDraft(draft, input, warnings);
      return { durationTicks: draftDurationTicks(draft), ...(warnings.length ? { warnings } : {}) };
    }
    case "renameTrack": {
      const input = args as { trackId: string; name: string | null };
      Object.assign(draft, requireTrackOps().renameTrack(draft, input.trackId, input.name));
      return { trackId: input.trackId, name: input.name, durationTicks: draftDurationTicks(draft) };
    }
    case "removeTrack": {
      const { trackId } = args as { trackId: string };
      const result = requireTrackOps().removeTrack(draft, trackId);
      Object.assign(draft, result.timeline);
      return { trackId, removedClipIds: result.removedClipIds, durationTicks: draftDurationTicks(draft) };
    }
    case "moveTrack": {
      const input = args as { trackId: string; toIndex?: number; delta?: number };
      if (input.toIndex === undefined && input.delta === undefined) throw new Error("移动轨道需要 toIndex 或 delta");
      const next = input.toIndex !== undefined
        ? requireTrackOps().moveTrackTo(draft, input.trackId, input.toIndex)
        : requireTrackOps().moveTrackBy(draft, input.trackId, input.delta!);
      Object.assign(draft, next);
      const index = draft.tracks.findIndex(track => track.id === input.trackId);
      return { trackId: input.trackId, index, durationTicks: draftDurationTicks(draft) };
    }
    case "insertKeyframe": {
      const input = args as { clipId: string; property: AnimationProperty; atTicks: number; value: number; easing?: TimelineEasing };
      Object.assign(draft, requireKeyframeOps().insertKeyframe(draft, input.clipId, input.property, input.atTicks, input.value, input.easing));
      return { clipId: input.clipId, property: input.property, atTicks: input.atTicks, durationTicks: draftDurationTicks(draft) };
    }
    case "updateKeyframe": {
      const input = args as { clipId: string; property: AnimationProperty; atTicks: number; value?: number; easing?: TimelineEasing; timeTicks?: number };
      Object.assign(draft, requireKeyframeOps().updateKeyframe(draft, input.clipId, input.property, input.atTicks, {
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.easing !== undefined ? { easing: input.easing } : {}),
        ...(input.timeTicks !== undefined ? { timeTicks: input.timeTicks } : {}),
      }));
      return { clipId: input.clipId, property: input.property, durationTicks: draftDurationTicks(draft) };
    }
    case "removeKeyframe": {
      const input = args as { clipId: string; property: AnimationProperty; atTicks: number };
      Object.assign(draft, requireKeyframeOps().removeKeyframe(draft, input.clipId, input.property, input.atTicks));
      return { clipId: input.clipId, property: input.property, atTicks: input.atTicks, durationTicks: draftDurationTicks(draft) };
    }
    case "splitTextClip": {
      const input = args as { clipId: string; atTicks: number };
      const result = requireSubtitleOps().splitTextClip(draft, input.clipId, input.atTicks);
      Object.assign(draft, result.timeline);
      return { leftId: result.leftId, rightId: result.rightId, durationTicks: draftDurationTicks(draft) };
    }
    case "mergeTextClips": {
      const input = args as { leftClipId: string; rightClipId: string };
      const result = requireSubtitleOps().mergeTextClips(draft, input.leftClipId, input.rightClipId);
      Object.assign(draft, result.timeline);
      return { clipId: result.clipId, warnings: result.warnings, durationTicks: draftDurationTicks(draft) };
    }
    case "removeClip": {
      const { clipId } = args as { clipId: string };
      removeClipsInDraft(draft, [clipId], "lift");
      return { clipId, removed: true, durationTicks: draftDurationTicks(draft) };
    }
    case "splitClipAt": {
      const input = args as { clipId: string; atTicks: number };
      const result = splitClipAtInDraft(draft, input.clipId, input.atTicks);
      return { leftId: result.leftId, rightId: result.rightId, durationTicks: draftDurationTicks(draft) };
    }
    case "relinkClipAsset": {
      const input = args as { clipId: string; assetRef: AssetRefInput };
      relinkClipAssetInDraft(draft, input.clipId, toAssetRef(input.assetRef, timebase));
      return { clipId: input.clipId, durationTicks: draftDurationTicks(draft) };
    }
    case "applySourceDuration": {
      const input = args as { clipId: string; sourceTicks: number; untrimmedTrimOutTicks?: number };
      applySourceDurationInDraft(draft, input.clipId, input.sourceTicks, input.untrimmedTrimOutTicks);
      return { clipId: input.clipId, sourceTicks: input.sourceTicks, durationTicks: draftDurationTicks(draft) };
    }
    case "createPlaceholderClip": {
      const { startTicks } = args as { startTicks: number };
      const result = createPlaceholderClipInDraft(draft, startTicks);
      const location = locateClip(draft, result.clipId);
      return { trackId: result.trackId, clipId: result.clipId, startTicks: location?.clip.start.ticks ?? startTicks };
    }
    default:
      throw new Error(`未知时间轴操作：${name}`);
  }
}
