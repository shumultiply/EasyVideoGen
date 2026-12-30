// ACT: 嵌套序列展开：把引用其他画布时间轴的片段替换成内部片段，供导出与一次性预览使用。
// 只做纯数据推导：画布由调用方通过 resolveNested 提供，不读盘、不修改入参。
import {
  clipSpeed,
  compareMediaTime,
  createMediaTime,
  deriveTimeMapSegments,
  maxClipSpeed,
  maxNestedTimelineDepth,
  minClipSpeed,
  rescaleMediaTime,
  sampleTimeMapSourceTicks,
  type Timeline,
  type TimelineClip,
  type TimelineMulticamAngle,
  type TimelineMulticamGroup,
  type TimelineMulticamSwitches,
  type TimelineTrack,
} from "./types.ts";
import { clampAudioFade } from "./ops.ts";
import { computeTimelineDuration } from "./serialize.ts";
import { TimelineValidationError, validateTimeline } from "./validate.ts";

/** 一个嵌套画布的解析结果；画布不存在时标 missing。 */
export interface NestedTimelineResolution {
  timeline?: Timeline;
  /** 画布不存在或没有可读时间轴。 */
  missing?: boolean;
}

export interface FlattenNestedTimelinesOptions {
  /** 最大展开层数，根时间轴算第 1 层；缺省 maxNestedTimelineDepth。 */
  maxDepth?: number;
}

export interface FlattenNestedTimelinesResult {
  timeline: Timeline;
  warnings: string[];
  /** 实际展开的嵌套片段数；缺失画布或超出层数而保留原片段的项不计入。 */
  nestedClipCount: number;
}

/** 嵌套片段的源窗口长度（tick）：嵌套时间轴上被播放的区间。 */
export function nestedClipSourceDuration(clip: Pick<TimelineClip, "trimIn" | "trimOut">): number {
  return clip.trimOut.ticks - clip.trimIn.ticks;
}

/**
 * 展开时间轴里的嵌套序列片段，返回不含嵌套片段（超出层数而保留的除外）的新时间轴。
 * 缺失画布与超过层数的片段会保留/删除并写入 warnings；结果保证通过 validateTimeline。
 */
export function flattenNestedTimelines(
  timeline: Timeline,
  resolveNested: (canvasPath: string) => NestedTimelineResolution,
  options: FlattenNestedTimelinesOptions = {},
): FlattenNestedTimelinesResult {
  const requestedDepth = options.maxDepth ?? maxNestedTimelineDepth;
  const maxDepth = Number.isSafeInteger(requestedDepth)
    ? Math.min(Math.max(1, requestedDepth), maxNestedTimelineDepth)
    : maxNestedTimelineDepth;
  const context: FlattenContext = {
    resolveNested,
    maxDepth,
    warnings: [],
    nestedClipCount: 0,
  };
  const flat = flattenAtDepth(timeline, 1, context);
  flat.duration = computeTimelineDuration(flat);
  const result = validateTimeline(flat);
  if (!result.ok) throw new TimelineValidationError(result.issues);
  return { timeline: result.timeline!, warnings: context.warnings, nestedClipCount: context.nestedClipCount };
}

interface FlattenContext {
  resolveNested: (canvasPath: string) => NestedTimelineResolution;
  maxDepth: number;
  warnings: string[];
  nestedClipCount: number;
}

/** 片段轨道内的线性映射段：时间轴局部区间 ↔ 源（嵌套时间轴）区间。 */
interface MappingSegment {
  localStart: number;
  localEnd: number;
  sourceStart: number;
  sourceEnd: number;
}

/** 一个嵌套片段展开后的一段输出时间窗口。 */
interface NestedPiece {
  startTicks: number;
  durationTicks: number;
  trimInTicks: number;
  trimOutTicks: number;
  reverse?: boolean;
  freeze?: boolean;
}

function nestedLabel(clip: TimelineClip): string {
  const name = clip.name ?? clip.assetRef.timelineName ?? clip.assetRef.canvasPath ?? "嵌套序列";
  return `嵌套序列「${name.length > 24 ? `${name.slice(0, 24)}…` : name}」`;
}

function flattenAtDepth(timeline: Timeline, depth: number, context: FlattenContext): Timeline {
  const draft = structuredClone(timeline);
  const targets: { track: TimelineTrack; clip: TimelineClip }[] = [];
  for (const track of draft.tracks) {
    if (track.kind !== "video") continue;
    for (const clip of track.clips) {
      if (clip.assetRef.kind === "timeline") targets.push({ track, clip });
    }
  }
  const removed = new Set<string>();
  for (const { track, clip } of targets) {
    const label = nestedLabel(clip);
    if (depth + 1 > context.maxDepth) {
      context.warnings.push(`${label}的嵌套超过 ${context.maxDepth} 层，已保留原嵌套片段未展开`);
      continue;
    }
    if (clip.freeze === true) {
      context.warnings.push(`${label}使用了定格，已保留原嵌套片段未展开`);
      continue;
    }
    const canvasPath = clip.assetRef.canvasPath;
    if (!canvasPath) {
      context.warnings.push(`${label}缺少画布路径，已移除该片段`);
      removed.add(clip.id);
      continue;
    }
    const resolution = context.resolveNested(canvasPath);
    if (resolution.missing || !resolution.timeline) {
      context.warnings.push(`${label}引用的画布不存在，已移除该片段`);
      removed.add(clip.id);
      continue;
    }
    const childFlat = flattenAtDepth(resolution.timeline, depth + 1, context);
    expandNestedClip(draft, track, clip, childFlat, context);
    removed.add(clip.id);
    context.nestedClipCount += 1;
  }
  if (removed.size) {
    for (const track of draft.tracks) track.clips = track.clips.filter(clip => !removed.has(clip.id));
    cleanupExpandedReferences(draft, removed, context);
  }
  for (const track of draft.tracks) track.clips.sort((left, right) => compareMediaTime(left.start, right.start));
  return draft;
}

/**
 * 把一个嵌套片段的内部轨道摊平到外层：首条同类轨道复用外层片段所在轨，其余追加在它后面。
 */
function expandNestedClip(
  draft: Timeline,
  parentTrack: TimelineTrack,
  nestedClip: TimelineClip,
  childTimeline: Timeline,
  context: FlattenContext,
): void {
  const label = nestedLabel(nestedClip);
  const child = rescaleTimeline(childTimeline, draft.timebase);
  if (child.seamTransitions?.length) {
    context.warnings.push(`${label}内的 ${child.seamTransitions.length} 条接缝转场在展开时未保留`);
  }
  if (child.multicamGroups?.length) {
    context.warnings.push(`${label}内的 ${child.multicamGroups.length} 个多机位组在展开时未保留`);
  }
  if (child.markers?.length) {
    context.warnings.push(`${label}内的 ${child.markers.length} 个标记在展开时未保留`);
  }
  if (nestedClip.transform !== undefined || nestedClip.animations?.length || nestedClip.transition !== undefined || nestedClip.audioFade !== undefined) {
    context.warnings.push(`${label}的画面变换/动画/转场/淡变在展开时未保留`);
  }

  const created: TimelineClip[] = [];
  const followMap = new Map<string, string>();
  let insertIndex = draft.tracks.indexOf(parentTrack);
  child.tracks.forEach((childTrack, trackIndex) => {
    if (childTrack.ducking) {
      context.warnings.push(`${label}内轨道「${childTrack.name ?? childTrack.id}」的自动闪避在展开时未保留`);
    }
    let targetTrack: TimelineTrack;
    if (trackIndex === 0 && childTrack.kind === parentTrack.kind) {
      targetTrack = parentTrack;
    } else {
      insertIndex += 1;
      targetTrack = createNestedTrack(nestedClip, child, childTrack, trackIndex, child.tracks.length, draft);
      draft.tracks.splice(insertIndex, 0, targetTrack);
    }
    childTrack.clips.forEach(childClip => {
      const pieces = mapNestedClipWindows(nestedClip, childClip);
      pieces.forEach((piece, pieceIndex) => {
        const clip = buildExpandedClip(nestedClip, childClip, piece, draft.timebase, context, label);
        const suffix = pieces.length > 1 ? `-${pieceIndex + 1}` : "";
        clip.id = uniqueClipId(`nested-${nestedClip.id}-${childClip.id}${suffix}`, draft);
        targetTrack.clips.push(clip);
        created.push(clip);
        if (pieceIndex === 0 && !followMap.has(childClip.id)) followMap.set(childClip.id, clip.id);
      });
    });
  });

  // ACT: 内部字幕跟随的片段被展平后 id 变化，跟随改指到该片段的第一个输出窗口；目标没展开则解除跟随。
  for (const clip of created) {
    if (clip.followsClipId === undefined) continue;
    const target = followMap.get(clip.followsClipId);
    if (target !== undefined) {
      clip.followsClipId = target;
    } else {
      delete clip.followsClipId;
      delete clip.followOffsetTicks;
      context.warnings.push(`${label}内的一条字幕跟随的片段未展开，已解除跟随`);
    }
  }
}

function createNestedTrack(
  nestedClip: TimelineClip,
  childTimeline: Timeline,
  childTrack: TimelineTrack,
  index: number,
  trackCount: number,
  draft: Timeline,
): TimelineTrack {
  const name = nestedTrackName(nestedClip, childTimeline, childTrack, index, trackCount);
  return {
    id: uniqueTrackId(`nested-${nestedClip.id}-${childTrack.id}`, draft),
    kind: childTrack.kind,
    name,
    clips: [],
    ...(childTrack.muted !== undefined ? { muted: childTrack.muted } : {}),
    ...(childTrack.locked !== undefined ? { locked: childTrack.locked } : {}),
    ...(childTrack.hidden !== undefined ? { hidden: childTrack.hidden } : {}),
    ...(childTrack.volume !== undefined ? { volume: childTrack.volume } : {}),
    ...(childTrack.opacity !== undefined ? { opacity: childTrack.opacity } : {}),
    ...(childTrack.solo !== undefined ? { solo: childTrack.solo } : {}),
    ...(childTrack.metadata !== undefined ? { metadata: { ...childTrack.metadata } } : {}),
  };
}

function nestedTrackName(
  nestedClip: TimelineClip,
  childTimeline: Timeline,
  childTrack: TimelineTrack,
  index: number,
  trackCount: number,
): string {
  const label = nestedClip.name ?? nestedClip.assetRef.timelineName ?? childTimeline.name
    ?? nestedClip.assetRef.canvasPath ?? "嵌套序列";
  const suffix = childTrack.name ? ` · ${childTrack.name}` : trackCount > 1 ? ` ${index + 1}` : "";
  return `嵌套：${label}${suffix}`;
}

/** 片段时间轴局部 tick → 源 tick 的分段线性映射；与 sampleTimeMapSourceTicks 同一套语义。 */
function mappingSegments(clip: TimelineClip): MappingSegment[] {
  const duration = clip.duration.ticks;
  if (clip.timeMap && clip.timeMap.length >= 2) {
    return deriveTimeMapSegments(clip).map(segment => ({
      localStart: segment.startTicks,
      localEnd: segment.startTicks + segment.durationTicks,
      sourceStart: segment.sourceStartTicks,
      sourceEnd: segment.sourceEndTicks,
    }));
  }
  if (clip.freeze === true) {
    return [{ localStart: 0, localEnd: duration, sourceStart: clip.trimIn.ticks, sourceEnd: clip.trimIn.ticks }];
  }
  if (clip.reverse === true) {
    return [{ localStart: 0, localEnd: duration, sourceStart: clip.trimOut.ticks, sourceEnd: clip.trimIn.ticks }];
  }
  return [{ localStart: 0, localEnd: duration, sourceStart: clip.trimIn.ticks, sourceEnd: clip.trimOut.ticks }];
}

/** 源 tick 反解为片段局部时间轴 tick；越界夹到片段两端，非曲线片段按恒定速度换算。 */
function inverseLocalTicks(clip: TimelineClip, sourceTicks: number): number {
  const duration = clip.duration.ticks;
  const clampLocal = (value: number) => Math.min(duration, Math.max(0, value));
  const points = clip.timeMap;
  if (points && points.length >= 2) {
    const first = points[0]!;
    if (sourceTicks <= first.sourceTicks) return first.atTicks;
    const last = points[points.length - 1]!;
    if (sourceTicks >= last.sourceTicks) return last.atTicks;
    for (let index = 0; index < points.length - 1; index++) {
      const from = points[index]!;
      const to = points[index + 1]!;
      if (sourceTicks < from.sourceTicks || sourceTicks > to.sourceTicks) continue;
      const span = to.sourceTicks - from.sourceTicks;
      if (span <= 0) return from.atTicks;
      return clampLocal(from.atTicks + (to.atTicks - from.atTicks) * ((sourceTicks - from.sourceTicks) / span));
    }
    return last.atTicks;
  }
  if (clip.freeze === true) return 0;
  const speed = clipSpeed(clip);
  const local = clip.reverse === true
    ? (clip.trimOut.ticks - sourceTicks) / speed
    : (sourceTicks - clip.trimIn.ticks) / speed;
  return clampLocal(local);
}

/**
 * 把嵌套片段的源窗口映射到外层：先用外层映射反解时间轴窗口，再按内外两侧的分段边界切段，
 * 保证每一段在内外两侧都是线性的，展开后用恒定速度或两点曲线精确表达。
 */
function mapNestedClipWindows(parentClip: TimelineClip, childClip: TimelineClip): NestedPiece[] {
  const childStart = childClip.start.ticks;
  const childEnd = childStart + childClip.duration.ticks;
  const windowStart = Math.max(parentClip.trimIn.ticks, childStart);
  const windowEnd = Math.min(parentClip.trimOut.ticks, childEnd);
  if (windowEnd <= windowStart) return [];

  if (childClip.freeze === true) {
    const localA = inverseLocalTicks(parentClip, windowStart);
    const localB = inverseLocalTicks(parentClip, windowEnd);
    return [{
      startTicks: parentClip.start.ticks + Math.round(Math.min(localA, localB)),
      durationTicks: Math.max(1, Math.round(Math.abs(localB - localA))),
      trimInTicks: childClip.trimIn.ticks,
      trimOutTicks: childClip.trimIn.ticks,
      freeze: true,
    }];
  }

  const breakpoints = new Set<number>([windowStart, windowEnd]);
  for (const segment of mappingSegments(parentClip)) {
    for (const source of [segment.sourceStart, segment.sourceEnd]) {
      if (source > windowStart && source < windowEnd) breakpoints.add(source);
    }
  }
  for (const segment of mappingSegments(childClip)) {
    for (const local of [segment.localStart, segment.localEnd]) {
      const source = childStart + local;
      if (source > windowStart && source < windowEnd) breakpoints.add(source);
    }
  }
  const sorted = [...breakpoints].sort((left, right) => left - right);
  const pieces: NestedPiece[] = [];
  for (let index = 0; index < sorted.length - 1; index++) {
    const sourceFrom = sorted[index]!;
    const sourceTo = sorted[index + 1]!;
    if (sourceTo <= sourceFrom) continue;
    const localA = inverseLocalTicks(parentClip, sourceFrom);
    const localB = inverseLocalTicks(parentClip, sourceTo);
    // ACT: 外层倒放时源区间起点落在时间轴终点；按时间轴先后取源采样，才能得到正确的倒放输出。
    const startSource = localA <= localB ? sourceFrom : sourceTo;
    const endSource = localA <= localB ? sourceTo : sourceFrom;
    const startTicks = parentClip.start.ticks + Math.round(Math.min(localA, localB));
    const durationTicks = Math.max(1, Math.round(Math.abs(localB - localA)));
    const sourceA = Math.round(sampleTimeMapSourceTicks(childClip, startSource - childStart));
    const sourceB = Math.round(sampleTimeMapSourceTicks(childClip, endSource - childStart));
    const low = Math.min(sourceA, sourceB);
    const high = Math.max(sourceA, sourceB);
    if (high <= low) continue;
    pieces.push({
      startTicks,
      durationTicks,
      trimInTicks: low,
      trimOutTicks: high,
      reverse: sourceB < sourceA,
    });
  }
  // ACT: 逐段四舍五入可能让相邻窗口差 1 tick，这里按时间顺序收拢成首尾相接。
  pieces.sort((left, right) => left.startTicks - right.startTicks);
  let cursor = -1;
  for (const piece of pieces) {
    const start = Math.max(piece.startTicks, cursor);
    const end = Math.max(start + 1, piece.startTicks + piece.durationTicks);
    piece.startTicks = start;
    piece.durationTicks = end - start;
    cursor = end;
  }
  return pieces;
}

function buildExpandedClip(
  parentClip: TimelineClip,
  childClip: TimelineClip,
  piece: NestedPiece,
  timebase: number,
  context: FlattenContext,
  label: string,
): TimelineClip {
  const clip = structuredClone(childClip);
  clip.start = createMediaTime(piece.startTicks, timebase);
  clip.duration = createMediaTime(piece.durationTicks, timebase);
  if (parentClip.enabled === false) clip.enabled = false;
  if (parentClip.volume !== undefined) clip.volume = (clip.volume ?? 1) * parentClip.volume;
  if (piece.freeze === true) {
    delete clip.timeMap;
    delete clip.speed;
    delete clip.reverse;
    clip.freeze = true;
    const trimIn = childClip.trimIn.ticks;
    clip.trimIn = createMediaTime(trimIn, timebase);
    let duration = piece.durationTicks;
    const sourceDuration = clip.assetRef.sourceDuration?.ticks;
    if (sourceDuration !== undefined) duration = Math.min(duration, Math.max(1, sourceDuration - trimIn));
    clip.duration = createMediaTime(duration, timebase);
    clip.trimOut = createMediaTime(trimIn + duration, timebase);
  } else if (clip.assetRef.kind === "text") {
    // ACT: 文字片段没有变速语义，展平只改显示窗口；正文来源与样式保持原样。
    delete clip.timeMap;
    delete clip.speed;
    delete clip.reverse;
    delete clip.freeze;
    const trimIn = childClip.trimIn.ticks;
    clip.trimIn = createMediaTime(trimIn, timebase);
    clip.trimOut = createMediaTime(trimIn + piece.durationTicks, timebase);
    delete clip.assetRef.sourceDuration;
  } else {
    delete clip.timeMap;
    delete clip.freeze;
    if (piece.reverse === true) {
      let speed = (piece.trimOutTicks - piece.trimInTicks) / piece.durationTicks;
      clip.reverse = true;
      if (speed < minClipSpeed || speed > maxClipSpeed) {
        speed = Math.min(maxClipSpeed, Math.max(minClipSpeed, speed));
        context.warnings.push(`${label}内的片段叠加速度后超出支持范围，已按 ${speed} 倍展开`);
      }
      clip.trimIn = createMediaTime(piece.trimInTicks, timebase);
      clip.trimOut = createMediaTime(piece.trimOutTicks, timebase);
      if (speed === 1) delete clip.speed;
      else clip.speed = speed;
    } else {
      delete clip.reverse;
      clip.trimIn = createMediaTime(piece.trimInTicks, timebase);
      clip.trimOut = createMediaTime(piece.trimOutTicks, timebase);
      const speed = (piece.trimOutTicks - piece.trimInTicks) / piece.durationTicks;
      if (speed < minClipSpeed || speed > maxClipSpeed) {
        if (clip.assetRef.kind === "video" || clip.assetRef.kind === "audio" || clip.assetRef.kind === "timeline") {
          delete clip.speed;
          clip.timeMap = [
            { atTicks: 0, sourceTicks: piece.trimInTicks },
            { atTicks: piece.durationTicks, sourceTicks: piece.trimOutTicks },
          ];
        } else {
          const clamped = Math.min(maxClipSpeed, Math.max(minClipSpeed, speed));
          if (clamped === 1) delete clip.speed;
          else clip.speed = clamped;
          context.warnings.push(`${label}内的片段叠加速度后超出支持范围，已按 ${clamped} 倍展开`);
        }
      } else if (speed === 1) {
        delete clip.speed;
      } else {
        clip.speed = speed;
      }
    }
  }
  clampExpandedClipTail(clip);
  return clip;
}

/** 展平后片段时长可能变化：转场/淡变夹到新时长，超出时长的关键帧丢弃。 */
function clampExpandedClipTail(clip: TimelineClip): void {
  if (clip.transition && clip.transition.duration.ticks > clip.duration.ticks) {
    clip.transition.duration = createMediaTime(clip.duration.ticks, clip.start.timebase);
    if (clip.transition.duration.ticks <= 0) delete clip.transition;
  }
  clampAudioFade(clip);
  if (clip.animations) {
    const curves = clip.animations
      .map(curve => ({ ...curve, keyframes: curve.keyframes.filter(keyframe => keyframe.time.ticks <= clip.duration.ticks) }))
      .filter(curve => curve.keyframes.length > 0);
    if (curves.length) clip.animations = curves;
    else delete clip.animations;
  }
}

/** 嵌套时间轴换算到外层时间基；时间基相同时直接返回。 */
function rescaleTimeline(timeline: Timeline, targetTimebase: number): Timeline {
  if (timeline.timebase === targetTimebase) return timeline;
  const ratio = targetTimebase / timeline.timebase;
  const scale = (ticks: number) => Math.round(ticks * ratio);
  const clone = structuredClone(timeline);
  clone.timebase = targetTimebase;
  for (const track of clone.tracks) {
    for (const clip of track.clips) {
      clip.start = createMediaTime(scale(clip.start.ticks), targetTimebase);
      clip.duration = createMediaTime(scale(clip.duration.ticks), targetTimebase);
      clip.trimIn = createMediaTime(scale(clip.trimIn.ticks), targetTimebase);
      clip.trimOut = createMediaTime(scale(clip.trimOut.ticks), targetTimebase);
      if (clip.assetRef.sourceDuration) {
        clip.assetRef.sourceDuration = rescaleMediaTime(clip.assetRef.sourceDuration, targetTimebase);
      }
      if (clip.timeMap) {
        clip.timeMap = clip.timeMap.map(point => ({ atTicks: scale(point.atTicks), sourceTicks: scale(point.sourceTicks) }));
      }
      if (clip.transition) clip.transition.duration = rescaleMediaTime(clip.transition.duration, targetTimebase);
      if (clip.audioFade) {
        if (clip.audioFade.fadeIn) clip.audioFade.fadeIn = rescaleMediaTime(clip.audioFade.fadeIn, targetTimebase);
        if (clip.audioFade.fadeOut) clip.audioFade.fadeOut = rescaleMediaTime(clip.audioFade.fadeOut, targetTimebase);
      }
      for (const curve of clip.animations ?? []) {
        curve.keyframes = curve.keyframes.map(keyframe => ({
          ...keyframe,
          time: rescaleMediaTime(keyframe.time, targetTimebase),
        }));
      }
    }
  }
  return clone;
}

/**
 * 展平后清理外层对已移除嵌套片段的引用：接缝转场删除、多机位角度移除、字幕跟随解除。
 * ACT: 嵌套片段整体被内部片段替换后原 id 不再存在，任何残留引用都会让整份时间轴校验失败。
 */
function cleanupExpandedReferences(draft: Timeline, removed: Set<string>, context: FlattenContext): void {
  for (const track of draft.tracks) {
    for (const clip of track.clips) {
      if (clip.followsClipId !== undefined && removed.has(clip.followsClipId)) {
        delete clip.followsClipId;
        delete clip.followOffsetTicks;
        context.warnings.push("字幕跟随的嵌套片段已展开，已解除跟随");
      }
    }
  }
  const seams = draft.seamTransitions;
  if (seams?.length) {
    const kept = seams.filter(seam => !removed.has(seam.leftClipId) && !removed.has(seam.rightClipId));
    if (kept.length !== seams.length) {
      context.warnings.push(`${seams.length - kept.length} 条接缝转场引用了已展开的嵌套片段，已移除`);
      if (kept.length) draft.seamTransitions = kept;
      else delete draft.seamTransitions;
    }
  }
  pruneExpandedMulticam(draft, removed, context);
}

/** 多机位组里引用已展开嵌套片段的角度：移除该角度并重映射切换点；不足 2 个角度时整组移除。 */
function pruneExpandedMulticam(draft: Timeline, removed: Set<string>, context: FlattenContext): void {
  const groups = draft.multicamGroups;
  if (!groups?.length) {
    if (groups !== undefined) delete draft.multicamGroups;
    return;
  }
  const remapped = new Map<string, { mapping: number[]; angles: TimelineMulticamAngle[]; startTicks: number; endTicks: number }>();
  const keptGroups: TimelineMulticamGroup[] = [];
  for (const group of groups) {
    const keptAngles: TimelineMulticamAngle[] = [];
    const mapping: number[] = [];
    group.angles.forEach((angle, index) => {
      if (removed.has(angle.clipId)) {
        mapping[index] = -1;
        return;
      }
      mapping[index] = keptAngles.length;
      keptAngles.push(angle);
    });
    if (keptAngles.length === group.angles.length) {
      keptGroups.push(group);
      continue;
    }
    context.warnings.push(`多机位组「${group.name ?? group.id}」引用了已展开的嵌套片段，已移除该角度`);
    if (keptAngles.length < 2) {
      context.warnings.push(`多机位组「${group.name ?? group.id}」展开后不足 2 个角度，已移除该组`);
      continue;
    }
    let startTicks: number | undefined;
    let endTicks: number | undefined;
    for (const angle of keptAngles) {
      const located = locateTrackClip(draft, angle.clipId);
      if (!located) continue;
      startTicks = startTicks === undefined ? located.start.ticks : Math.min(startTicks, located.start.ticks);
      endTicks = endTicks === undefined ? located.start.ticks + located.duration.ticks : Math.max(endTicks, located.start.ticks + located.duration.ticks);
    }
    if (startTicks === undefined || endTicks === undefined) continue;
    keptGroups.push({ ...group, angles: keptAngles });
    remapped.set(group.id, { mapping, angles: keptAngles, startTicks, endTicks });
  }
  if (keptGroups.length) draft.multicamGroups = keptGroups;
  else delete draft.multicamGroups;

  const entries = draft.multicamSwitches;
  if (!entries?.length) {
    if (entries !== undefined) delete draft.multicamSwitches;
    return;
  }
  const keptEntries: TimelineMulticamSwitches[] = [];
  for (const entry of entries) {
    const info = remapped.get(entry.groupId);
    if (!info) {
      if (draft.multicamGroups?.some(group => group.id === entry.groupId)) keptEntries.push(entry);
      continue;
    }
    const switches = entry.switches
      .filter(point => point.atTicks <= info.endTicks)
      .map(point => {
        const oldIndex = point.angleIndex ?? 0;
        const mapped = info.mapping[oldIndex];
        const angleIndex = mapped !== undefined && mapped >= 0
          ? mapped
          : Math.min(Math.max(0, oldIndex), info.angles.length - 1);
        return { atTicks: point.atTicks, ...(angleIndex !== 0 ? { angleIndex } : {}) };
      });
    if (!switches.length || switches[0]!.atTicks > info.startTicks) {
      switches.unshift({ atTicks: info.startTicks });
    }
    const normalized: typeof switches = [];
    for (const point of switches) {
      const last = normalized[normalized.length - 1];
      if (last && point.atTicks <= last.atTicks) normalized[normalized.length - 1] = point;
      else normalized.push(point);
    }
    keptEntries.push({ groupId: entry.groupId, switches: normalized });
  }
  if (keptEntries.length) draft.multicamSwitches = keptEntries;
  else delete draft.multicamSwitches;
}

function locateTrackClip(draft: Timeline, clipId: string): TimelineClip | undefined {
  for (const track of draft.tracks) {
    const clip = track.clips.find(item => item.id === clipId);
    if (clip) return clip;
  }
  return undefined;
}

function uniqueTrackId(base: string, draft: Timeline): string {
  const used = new Set(draft.tracks.map(track => track.id));
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${base}-${suffix++}`;
  return candidate;
}

function uniqueClipId(base: string, draft: Timeline): string {
  const used = new Set<string>();
  for (const track of draft.tracks) {
    for (const clip of track.clips) used.add(clip.id);
  }
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${base}-${suffix++}`;
  return candidate;
}
