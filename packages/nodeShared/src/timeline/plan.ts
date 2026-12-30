import { clipSpeed, createMediaTime, sourceWindowToTimelineTicks, timelineTicksToSourceTicks } from "./types.ts";
import type { Timeline, TimelineClip, TimelineTrack } from "./types.ts";

/**
 * 时间轴落位与裁剪的纯计划函数。
 *
 * 这里只回答“如果放到这里，会发生什么”：不改时间轴、不读 DOM、不抛几何错误。
 * UI 用手势预览计划，提交时再把计划应用到 draft；Agent 与手动共用同一套规则。
 */

export type PlacementMode = "auto" | "fit" | "free" | "overwrite";
export type ResolvedPlacementMode = "fit" | "insert" | "free" | "overwrite";
export type PlacementInvalidCode = "locked" | "incompatible" | "no-space" | "outside" | "unsupported";

export interface PlacementShift {
  clipId: string;
  deltaTicks: number;
}

/** 覆盖后保留下来的片段：绝对起点与源窗口都按计划值写回，duration 由源窗口按速度重算。 */
export interface PlacementOverwriteSpan {
  startTicks: number;
  durationTicks: number;
  trimInTicks: number;
  trimOutTicks: number;
}

/**
 * 覆盖计划：被新区间影响的既有片段怎么改。
 * split 的左段保留原片段 id，右段是新片段、id 由执行层生成，所以计划里只给时间字段。
 */
export type PlacementOverwrite =
  | { action: "remove"; clipId: string }
  | { action: "trimEnd"; clipId: string; span: PlacementOverwriteSpan }
  | { action: "trimStart"; clipId: string; span: PlacementOverwriteSpan }
  | { action: "split"; clipId: string; left: PlacementOverwriteSpan; right: PlacementOverwriteSpan };

/** 覆盖用的时间区间；endTicks 不含。 */
export interface PlacementInterval {
  startTicks: number;
  endTicks: number;
}

export interface PlacementPlan {
  kind: "place" | "move";
  trackId: string;
  startTicks: number;
  durationTicks: number;
  mode: ResolvedPlacementMode;
  shifts: PlacementShift[];
  /** 覆盖动作；非 overwrite 模式恒为空数组。 */
  overwrites: PlacementOverwrite[];
  insertAtTicks?: number;
  affectedClipIds: string[];
  invalid?: { code: PlacementInvalidCode; message: string };
}

export interface PlacementRequest {
  trackId: string;
  startTicks: number;
  durationTicks: number;
  mode?: PlacementMode;
  /** 移动已有片段时排除自身。 */
  movingClipId?: string;
  /** 覆盖时额外排除的片段，供整组移动排除整组。 */
  excludeClipIds?: readonly string[];
  /** 调用方已判定轨道与资产类型不兼容时传 false；纯函数不重复维护兼容表。 */
  compatible?: boolean;
}

export interface TrimBounds {
  trimInMin: number;
  trimInMax: number;
  trimOutMin: number;
  trimOutMax: number;
  previousClipId?: string;
  nextClipId?: string;
}

export function timelineFrameTicks(timeline: Timeline): number {
  return Math.max(1, Math.round((timeline.timebase * timeline.fps.denominator) / timeline.fps.numerator));
}

export function clipEndTicks(clip: TimelineClip): number {
  return clip.start.ticks + clip.duration.ticks;
}

function locateClip(timeline: Timeline, clipId: string): { track: TimelineTrack; clip: TimelineClip; index: number } | undefined {
  for (const track of timeline.tracks) {
    const index = track.clips.findIndex(clip => clip.id === clipId);
    if (index >= 0) return { track, clip: track.clips[index]!, index };
  }
}

function sortedStationary(track: TimelineTrack, movingClipId?: string): TimelineClip[] {
  return track.clips
    .filter(clip => clip.id !== movingClipId)
    .sort((left, right) => left.start.ticks - right.start.ticks);
}

function overlaps(start: number, end: number, clip: TimelineClip): boolean {
  return start < clipEndTicks(clip) && end > clip.start.ticks;
}

function invalidPlan(
  request: PlacementRequest,
  code: PlacementInvalidCode,
  message: string,
): PlacementPlan {
  return {
    kind: request.movingClipId ? "move" : "place",
    trackId: request.trackId,
    startTicks: Math.max(0, request.startTicks),
    durationTicks: Math.max(0, request.durationTicks),
    mode: "free",
    shifts: [],
    overwrites: [],
    affectedClipIds: [],
    invalid: { code, message },
  };
}

/** 覆盖保留下来的最短片段：不足一个源 tick 的碎片表示不出来，整段并入覆盖。 */
function minimumOverwritePieceTicks(speed: number): number {
  return sourceWindowToTimelineTicks(1, speed);
}

/**
 * 在不超过边界的源 tick 偏移里取最接近请求的一格。
 * ACT: 按边界换算会因速度取整略微越过时间轴边界，向片段内侧退一格避免与新区间重叠。
 */
function fittingSourceOffset(availableTicks: number, speed: number): number | undefined {
  if (availableTicks < minimumOverwritePieceTicks(speed)) return undefined;
  const requested = Math.max(1, timelineTicksToSourceTicks(availableTicks, speed));
  for (let offset = requested; offset >= 1; offset--) {
    if (sourceWindowToTimelineTicks(offset, speed) <= availableTicks) return offset;
  }
  return undefined;
}

function makeOverwriteSpan(startTicks: number, trimInTicks: number, trimOutTicks: number, speed: number): PlacementOverwriteSpan {
  return {
    startTicks,
    durationTicks: sourceWindowToTimelineTicks(trimOutTicks - trimInTicks, speed),
    trimInTicks,
    trimOutTicks,
  };
}

/** 扣除覆盖区间后片段还剩下的时间段；按时间升序且互不相接。 */
function remainingSpans(clipStart: number, clipEnd: number, intervals: readonly PlacementInterval[]): PlacementInterval[] {
  const spans: PlacementInterval[] = [];
  let cursor = clipStart;
  for (const interval of intervals) {
    if (interval.endTicks <= cursor) continue;
    if (interval.startTicks > cursor) spans.push({ startTicks: cursor, endTicks: Math.min(interval.startTicks, clipEnd) });
    cursor = Math.max(cursor, interval.endTicks);
    if (cursor >= clipEnd) break;
  }
  if (cursor < clipEnd) spans.push({ startTicks: cursor, endTicks: clipEnd });
  return spans;
}

/** 单个片段与一个覆盖区间的相交结果；无交集返回 undefined。 */
function resolveClipOverwrite(clip: TimelineClip, interval: PlacementInterval): PlacementOverwrite | undefined {
  const clipStart = clip.start.ticks;
  const clipEnd = clipEndTicks(clip);
  if (interval.startTicks >= clipEnd || interval.endTicks <= clipStart) return undefined;
  if (interval.startTicks <= clipStart && interval.endTicks >= clipEnd) return { action: "remove", clipId: clip.id };
  const speed = clipSpeed(clip);
  const trimIn = clip.trimIn.ticks;
  const trimOut = clip.trimOut.ticks;
  if (interval.startTicks > clipStart) {
    const head = fittingSourceOffset(interval.startTicks - clipStart, speed);
    if (head === undefined) return { action: "remove", clipId: clip.id };
    const left = makeOverwriteSpan(clipStart, trimIn, trimIn + head, speed);
    // 压住尾部：只保留头部。
    if (interval.endTicks >= clipEnd) return { action: "trimEnd", clipId: clip.id, span: left };
    // 横跨整个新区间：切成左右两段。
    const tail = fittingSourceOffset(clipEnd - interval.endTicks, speed);
    if (tail === undefined) return { action: "trimEnd", clipId: clip.id, span: left };
    const right = makeOverwriteSpan(interval.endTicks, trimOut - tail, trimOut, speed);
    // ACT: 量化后中间源窗口可能不足一格；宁可把较短一侧并入覆盖，也不切出零源窗口片段。
    if (right.trimInTicks <= left.trimOutTicks) {
      return left.durationTicks <= right.durationTicks
        ? { action: "trimStart", clipId: clip.id, span: right }
        : { action: "trimEnd", clipId: clip.id, span: left };
    }
    return { action: "split", clipId: clip.id, left, right };
  }
  // 只压住头部：起点改到新区间终点。
  const tail = fittingSourceOffset(clipEnd - interval.endTicks, speed);
  if (tail === undefined) return { action: "remove", clipId: clip.id };
  return { action: "trimStart", clipId: clip.id, span: makeOverwriteSpan(interval.endTicks, trimOut - tail, trimOut, speed) };
}

/**
 * 解析覆盖计划：列出轨道上被这些区间影响、且不在排除列表里的片段的改法。
 * 纯函数：不修改时间轴；同一片段被切成多于两段（多个覆盖区间夹击）时无法用单条计划表达，直接报错。
 */
export function resolveOverwrites(
  timeline: Timeline,
  trackId: string,
  intervals: readonly PlacementInterval[],
  excludeClipIds: readonly string[] = [],
): PlacementOverwrite[] {
  const track = timeline.tracks.find(item => item.id === trackId);
  if (!track) throw new Error("目标轨道不存在");
  const excluded = new Set(excludeClipIds);
  const sorted = intervals
    .filter(interval => interval.endTicks > interval.startTicks)
    .sort((left, right) => left.startTicks - right.startTicks);
  if (!sorted.length) return [];
  const overwrites: PlacementOverwrite[] = [];
  for (const clip of [...track.clips].sort((left, right) => left.start.ticks - right.start.ticks)) {
    if (excluded.has(clip.id)) continue;
    const clipStart = clip.start.ticks;
    const clipEnd = clipEndTicks(clip);
    const intersecting = sorted.filter(interval => interval.startTicks < clipEnd && interval.endTicks > clipStart);
    if (!intersecting.length) continue;
    if (intersecting.length === 1) {
      const overwrite = resolveClipOverwrite(clip, intersecting[0]!);
      if (overwrite) overwrites.push(overwrite);
      continue;
    }
    const spans = remainingSpans(clipStart, clipEnd, intersecting);
    if (!spans.length) {
      overwrites.push({ action: "remove", clipId: clip.id });
      continue;
    }
    if (spans.length > 2) throw new Error("多个覆盖区间把同一片段切成多段，请先分开移动");
    const head = spans[0]!;
    const tail = spans[1];
    if (tail) {
      const overwrite = resolveClipOverwrite(clip, { startTicks: head.endTicks, endTicks: tail.startTicks });
      if (overwrite) overwrites.push(overwrite);
      continue;
    }
    if (head.startTicks === clipStart) {
      const overwrite = resolveClipOverwrite(clip, { startTicks: head.endTicks, endTicks: clipEnd });
      if (overwrite) overwrites.push(overwrite);
    } else if (head.endTicks === clipEnd) {
      const overwrite = resolveClipOverwrite(clip, { startTicks: clipStart, endTicks: head.startTicks });
      if (overwrite) overwrites.push(overwrite);
    } else {
      throw new Error("多个覆盖区间把片段两端都切掉，请先分开移动");
    }
  }
  return overwrites;
}

/** 把请求的 delta 投影到最近的合法值；用于“关闭后推”时夹到最近合法位。 */
function projectDelta(requested: number, blocked: { min: number; max: number }[], minDelta: number): number | undefined {
  const clamped = Math.max(requested, minDelta);
  const blockedAt = (value: number) => blocked.some(item => value >= item.min && value <= item.max);
  if (!blockedAt(clamped)) return clamped;
  const candidates: number[] = [];
  for (const item of blocked) {
    candidates.push(item.min - 1, item.max + 1);
  }
  let best: number | undefined;
  for (const candidate of candidates) {
    if (candidate < minDelta || blockedAt(candidate)) continue;
    if (best === undefined || Math.abs(candidate - requested) < Math.abs(best - requested)) best = candidate;
  }
  return best;
}

function nearestGapStart(clips: TimelineClip[], requested: number, duration: number): number | undefined {
  const sorted = [...clips].sort((left, right) => left.start.ticks - right.start.ticks);
  const gaps: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const clip of sorted) {
    if (clip.start.ticks > cursor) gaps.push({ start: cursor, end: clip.start.ticks });
    cursor = Math.max(cursor, clipEndTicks(clip));
  }
  gaps.push({ start: cursor, end: Number.MAX_SAFE_INTEGER });
  let best: number | undefined;
  for (const gap of gaps) {
    if (gap.end - gap.start < duration) continue;
    const candidate = Math.min(Math.max(requested, gap.start), gap.end - duration);
    if (best === undefined || Math.abs(candidate - requested) < Math.abs(best - requested)) best = candidate;
  }
  return best;
}

/**
 * 解析落位计划。
 *
 * - auto/insert：能放就放；空隙不够只推差值；压在片段上按左右半区插到边界。
 * - free：只放到最近合法位置，不推其他片段。
 * - fit：只接受完全不重叠的落点。
 * - overwrite：不推其他片段，按区间改写压住的片段（删除/裁头/裁尾/切分），改法见 overwrites。
 *
 * 不修改时间轴；锁定/类型错误通过 invalid 返回，不抛异常。
 */
export function resolvePlacementPlan(timeline: Timeline, request: PlacementRequest): PlacementPlan {
  const track = timeline.tracks.find(item => item.id === request.trackId);
  if (!track) return invalidPlan(request, "outside", "目标轨道不存在");
  if (track.locked) return invalidPlan(request, "locked", `轨道「${track.name || track.id}」已锁定`);
  if (request.compatible === false) return invalidPlan(request, "incompatible", `${track.name || track.id} 不接受这类素材`);

  const duration = Math.floor(request.durationTicks);
  if (!Number.isSafeInteger(duration) || duration <= 0) return invalidPlan(request, "no-space", "片段时长必须大于 0");
  // ACT: 计划只接受整数 tick，不在这里做帧对齐；帧对齐由 UI 吸附负责，避免把非帧对齐的邻接边界改出重叠。
  const start = Math.floor(Math.max(0, request.startTicks));
  if (!Number.isSafeInteger(start)) return invalidPlan(request, "outside", "片段起点必须是整数 tick");
  const mode = request.mode ?? "auto";

  const moving = request.movingClipId ? locateClip(timeline, request.movingClipId) : undefined;
  const excluded = new Set(request.excludeClipIds ?? []);
  const stationary = sortedStationary(track, request.movingClipId).filter(clip => !excluded.has(clip.id));
  const hasOverlap = stationary.some(clip => overlaps(start, start + duration, clip));

  if (!hasOverlap) {
    return {
      kind: moving ? "move" : "place",
      trackId: track.id,
      startTicks: start,
      durationTicks: duration,
      mode: "fit",
      shifts: [],
      overwrites: [],
      affectedClipIds: [],
    };
  }

  if (mode === "overwrite") {
    const overwrites = resolveOverwrites(timeline, track.id, [{ startTicks: start, endTicks: start + duration }], [
      ...(request.movingClipId ? [request.movingClipId] : []),
      ...(request.excludeClipIds ?? []),
    ]);
    return {
      kind: moving ? "move" : "place",
      trackId: track.id,
      startTicks: start,
      durationTicks: duration,
      mode: "overwrite",
      shifts: [],
      overwrites,
      affectedClipIds: [...overwrites.map(overwrite => overwrite.clipId), ...(moving ? [moving.clip.id] : [])],
    };
  }

  if (mode === "fit") {
    return invalidPlan(request, "no-space", "目标位置已被占用，且当前只允许放在空位");
  }

  if (mode === "free") {
    if (moving) {
      const originalStart = moving.clip.start.ticks;
      const requestedDelta = start - originalStart;
      const blocked = stationary.map(clip => ({
        min: clip.start.ticks - originalStart - duration + 1,
        max: clipEndTicks(clip) - originalStart - 1,
      }));
      const delta = projectDelta(requestedDelta, blocked, -originalStart);
      if (delta === undefined) {
        return invalidPlan(request, "no-space", "目标轨没有能放下这个片段的位置");
      }
      const adjusted = originalStart + delta;
      return {
        kind: "move",
        trackId: track.id,
        startTicks: Math.max(0, adjusted),
        durationTicks: duration,
        mode: "free",
        shifts: [],
        overwrites: [],
        affectedClipIds: [moving.clip.id],
      };
    }
    const adjusted = nearestGapStart(stationary, start, duration);
    if (adjusted === undefined) {
      return invalidPlan(request, "no-space", "目标轨没有能放下这个片段的空位");
    }
    return {
      kind: "place",
      trackId: track.id,
      startTicks: adjusted,
      durationTicks: duration,
      mode: "fit",
      shifts: [],
      overwrites: [],
      affectedClipIds: [],
    };
  }

  // auto / insert：先决定插入边界，再把边界之后的片段整体右移。
  // ACT: 起点正好落在片段起点时按“插到该片段前”处理，否则会被误判成空隙起点并压住该片段。
  const containing = stationary.find(clip => start >= clip.start.ticks && start < clipEndTicks(clip));
  let newStart = start;
  let insertAt = start;
  let pushFrom = start;
  let delta = 0;
  if (containing) {
    const leftDistance = start - containing.start.ticks;
    const rightDistance = clipEndTicks(containing) - start;
    const boundary = leftDistance <= rightDistance ? containing.start.ticks : clipEndTicks(containing);
    newStart = boundary;
    insertAt = boundary;
    pushFrom = boundary;
    delta = duration;
  } else {
    const next = stationary.find(clip => clip.start.ticks > start);
    const gapEnd = next ? next.start.ticks : Number.MAX_SAFE_INTEGER;
    if (gapEnd - start >= duration) {
      return {
        kind: moving ? "move" : "place",
        trackId: track.id,
        startTicks: start,
        durationTicks: duration,
        mode: "fit",
        shifts: [],
        overwrites: [],
        affectedClipIds: [],
      };
    }
    insertAt = start;
    pushFrom = gapEnd;
    delta = duration - (gapEnd - start);
  }

  const shifts = stationary
    .filter(clip => clip.start.ticks >= pushFrom)
    .map(clip => ({ clipId: clip.id, deltaTicks: delta }));
  return {
    kind: moving ? "move" : "place",
    trackId: track.id,
    startTicks: Math.max(0, newStart),
    durationTicks: duration,
    mode: "insert",
    shifts,
    overwrites: [],
    insertAtTicks: insertAt,
    affectedClipIds: shifts.map(shift => shift.clipId),
  };
}

/** 把计划里的位移应用到已克隆的 draft；只改目标轨，调用方负责插入/移动片段与排序。 */
export function applyPlacementShifts(draft: Timeline, plan: PlacementPlan): void {
  if (!plan.shifts.length) return;
  const track = draft.tracks.find(item => item.id === plan.trackId);
  if (!track) throw new Error("目标轨道不存在");
  // ACT: 一次建 id→clip 映射再套用全部位移；插入后推/复制连续段的 shifts 覆盖整条轨道的后续片段，
  // 逐个 find 会退化成 O(n²)。
  const clipsById = new Map<string, TimelineClip>();
  for (const clip of track.clips) {
    if (!clipsById.has(clip.id)) clipsById.set(clip.id, clip);
  }
  for (const shift of plan.shifts) {
    const clip = clipsById.get(shift.clipId);
    if (!clip) throw new Error("目标片段不存在，可能已被删除");
    const nextStart = clip.start.ticks + shift.deltaTicks;
    if (!Number.isSafeInteger(nextStart) || nextStart < 0) throw new Error("片段位移后起点非法");
    clip.start = createMediaTime(nextStart, draft.timebase);
  }
}

/** 裁剪时允许的入点/出点范围；已扣除源素材、相邻片段与最小一帧。 */
export function resolveTrimBounds(timeline: Timeline, clipId: string): TrimBounds {
  const found = locateClip(timeline, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  const frame = timelineFrameTicks(timeline);
  const sorted = sortedStationary(found.track);
  const index = sorted.findIndex(clip => clip.id === clipId);
  const previous = index > 0 ? sorted[index - 1] : undefined;
  const next = index >= 0 ? sorted[index + 1] : undefined;
  const { clip } = found;
  const speed = clipSpeed(clip);
  // ACT: 时间轴至少一帧对应的源 tick；变速后同一帧在源窗口里更长（快放）或更短（慢放）。
  const minSourceWindow = Math.max(1, Math.round(frame * speed));
  const sourceEnd = clip.assetRef.sourceDuration?.ticks ?? Number.MAX_SAFE_INTEGER;
  // 相邻片段约束在时间轴上量，换算回源 tick 才能与 trimIn/trimOut 比较。
  const trimInMinByPrevious = previous
    ? clip.trimIn.ticks + timelineTicksToSourceTicks(clipEndTicks(previous) - clip.start.ticks, speed)
    : 0;
  const trimOutMaxByNext = next
    ? clip.trimIn.ticks + timelineTicksToSourceTicks(next.start.ticks - clip.start.ticks, speed)
    : sourceEnd;
  return {
    trimInMin: Math.max(0, trimInMinByPrevious),
    trimInMax: clip.trimOut.ticks - minSourceWindow,
    trimOutMin: clip.trimIn.ticks + minSourceWindow,
    trimOutMax: Math.min(sourceEnd, trimOutMaxByNext),
    ...(previous ? { previousClipId: previous.id } : {}),
    ...(next ? { nextClipId: next.id } : {}),
  };
}