import type { Timeline, TimelineClip, TimelineClipEffect, TimelineTrack } from "./types.ts";
import type { TimelineClipFieldGroup } from "./transaction.ts";
import { timelineClipFieldGroup, timelineClipGroupKey, timelineClipRemovalGroupKey } from "./transaction.ts";

/**
 * 时间轴差异：预览、回执与审阅共用同一份结构。
 *
 * 差异按“目标 + 字段”扁平列出，轨道与顶层字段同样覆盖，避免只比较片段导致
 * “新增空轨/隐藏轨道返回成功但 diff 为空”；新增/删除带对象快照，新增片段携带
 * 预览阶段生成的真实 id，提交后可以直接按 id 读回。
 */

export type TimelineDiffTarget = "timeline" | "track" | "clip";

export interface TimelineDiffChange {
  target: TimelineDiffTarget;
  /** timeline id / track id / clip id。 */
  id: string;
  /** 片段所属轨道 id。 */
  parentId?: string;
  kind: "added" | "removed" | "changed";
  field?: string;
  before?: unknown;
  after?: unknown;
}

export interface TimelineClipSnapshot {
  id: string;
  trackId: string;
  startTicks: number;
  durationTicks: number;
  trimInTicks: number;
  trimOutTicks: number;
  speed?: number;
  assetId: string;
  assetKind: string;
  text?: string;
  name?: string;
  enabled?: boolean;
  volume?: number;
  effects?: TimelineClipEffect[];
}

export interface TimelineTrackSnapshot {
  id: string;
  kind: string;
  name?: string;
  index: number;
}

export interface TimelineDiff {
  changes: TimelineDiffChange[];
  durationDeltaTicks: number;
  affectedClipIds: string[];
  affectedTrackIds: string[];
}

export function timelineClipSnapshot(clip: TimelineClip, trackId: string): TimelineClipSnapshot {
  return {
    id: clip.id,
    trackId,
    startTicks: clip.start.ticks,
    durationTicks: clip.duration.ticks,
    trimInTicks: clip.trimIn.ticks,
    trimOutTicks: clip.trimOut.ticks,
    ...(clip.speed !== undefined && clip.speed !== 1 ? { speed: clip.speed } : {}),
    assetId: clip.assetRef.assetId,
    assetKind: clip.assetRef.kind,
    ...(clip.text !== undefined ? { text: clip.text } : {}),
    ...(clip.name !== undefined ? { name: clip.name } : {}),
    ...(clip.enabled !== undefined ? { enabled: clip.enabled } : {}),
    ...(clip.volume !== undefined ? { volume: clip.volume } : {}),
    ...(clip.effects !== undefined ? { effects: clip.effects } : {}),
  };
}

function trackSnapshot(track: TimelineTrack, index: number): TimelineTrackSnapshot {
  return {
    id: track.id,
    kind: track.kind,
    ...(track.name !== undefined ? { name: track.name } : {}),
    index,
  };
}

/** JSON 文本里等同 null 的值：null/undefined/函数/符号与非有限数字。 */
function isJsonNull(value: unknown): boolean {
  return value === null
    || value === undefined
    || typeof value === "function"
    || typeof value === "symbol"
    || (typeof value === "number" && !Number.isFinite(value));
}

/** JSON 会写出的对象成员键：值不是 undefined/函数/符号，且保持对象自身的键顺序。 */
function jsonMemberKeys(value: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const key of Object.keys(value)) {
    const member = value[key];
    if (member !== undefined && typeof member !== "function" && typeof member !== "symbol") keys.push(key);
  }
  return keys;
}

function isPlainObject(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * 按 JSON 文本语义比较两个值：键顺序敏感，对象里 undefined/函数/符号成员视为不存在，
 * 数组里这类元素与非有限数字等同 null。省掉每个对象字段两次 JSON.stringify 的字符串分配。
 */
function jsonValueEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  const leftNull = isJsonNull(left);
  const rightNull = isJsonNull(right);
  if (leftNull || rightNull) return leftNull && rightNull;
  if (typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (!jsonValueEqual(left[index], right[index])) return false;
    }
    return true;
  }
  // toJSON 或非纯对象（如 Date）按 JSON 文本比较，语义与 JSON.stringify 完全一致。
  if (!isPlainObject(left) || !isPlainObject(right)) return JSON.stringify(left) === JSON.stringify(right);
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = jsonMemberKeys(leftRecord);
  const rightKeys = jsonMemberKeys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index++) {
    const key = leftKeys[index]!;
    if (key !== rightKeys[index] || !jsonValueEqual(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

function sameValue(left: unknown, right: unknown) {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (typeof left === "object" && typeof right === "object") return jsonValueEqual(left, right);
  return false;
}

function pushField(
  changes: TimelineDiffChange[],
  target: TimelineDiffTarget,
  id: string,
  field: string,
  before: unknown,
  after: unknown,
  parentId?: string,
) {
  if (sameValue(before, after)) return;
  changes.push({
    target,
    id,
    kind: "changed",
    field,
    before: before === undefined ? null : before,
    after: after === undefined ? null : after,
    ...(parentId ? { parentId } : {}),
  });
}

function clipIndex(timeline: Timeline) {
  const map = new Map<string, { clip: TimelineClip; trackId: string }>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) map.set(clip.id, { clip, trackId: track.id });
  }
  return map;
}

/**
 * 比较两份时间轴。只读取入参，不修改任何对象；
 * 字段级 before/after 已转成可 JSON 序列化的值，直接作为预览与回执返回。
 */
export function diffTimeline(before: Timeline, after: Timeline): TimelineDiff {
  const changes: TimelineDiffChange[] = [];
  const affectedClipIds = new Set<string>();
  const affectedTrackIds = new Set<string>();

  pushField(changes, "timeline", after.id, "name", before.name, after.name);
  pushField(changes, "timeline", after.id, "timebase", before.timebase, after.timebase);
  pushField(changes, "timeline", after.id, "fps.numerator", before.fps?.numerator, after.fps?.numerator);
  pushField(changes, "timeline", after.id, "fps.denominator", before.fps?.denominator, after.fps?.denominator);
  pushField(changes, "timeline", after.id, "subtitleStyle", before.subtitleStyle, after.subtitleStyle);
  pushField(changes, "timeline", after.id, "markers", before.markers, after.markers);
  pushField(changes, "timeline", after.id, "seamTransitions", before.seamTransitions, after.seamTransitions);
  pushField(changes, "timeline", after.id, "masterAudio", before.masterAudio, after.masterAudio);
  pushField(changes, "timeline", after.id, "audioBuses", before.audioBuses, after.audioBuses);
  pushField(changes, "timeline", after.id, "masterEffects", before.masterEffects, after.masterEffects);

  const beforeTracks = new Map(before.tracks.map(track => [track.id, track]));
  const beforeTrackIndexes = new Map<string, number>();
  for (let index = 0; index < before.tracks.length; index++) {
    const trackId = before.tracks[index]!.id;
    if (!beforeTrackIndexes.has(trackId)) beforeTrackIndexes.set(trackId, index);
  }
  const afterTracks = new Map(after.tracks.map(track => [track.id, track]));
  for (let index = 0; index < after.tracks.length; index++) {
    const track = after.tracks[index]!;
    const previous = beforeTracks.get(track.id);
    if (!previous) {
      changes.push({ target: "track", id: track.id, kind: "added", after: trackSnapshot(track, index) });
      affectedTrackIds.add(track.id);
      continue;
    }
    const changesBeforeTrack = changes.length;
    pushField(changes, "track", track.id, "order", beforeTrackIndexes.get(track.id), index);
    pushField(changes, "track", track.id, "kind", previous.kind, track.kind);
    pushField(changes, "track", track.id, "name", previous.name, track.name);
    pushField(changes, "track", track.id, "muted", previous.muted, track.muted);
    pushField(changes, "track", track.id, "hidden", previous.hidden, track.hidden);
    pushField(changes, "track", track.id, "locked", previous.locked, track.locked);
    pushField(changes, "track", track.id, "solo", previous.solo, track.solo);
    pushField(changes, "track", track.id, "pan", previous.pan, track.pan);
    pushField(changes, "track", track.id, "limiter", previous.limiter, track.limiter);
    pushField(changes, "track", track.id, "busId", previous.busId, track.busId);
    pushField(changes, "track", track.id, "volume", previous.volume, track.volume);
    pushField(changes, "track", track.id, "opacity", previous.opacity, track.opacity);
    if (changes.length > changesBeforeTrack) affectedTrackIds.add(track.id);
  }
  for (const track of before.tracks) {
    if (afterTracks.has(track.id)) continue;
    changes.push({ target: "track", id: track.id, kind: "removed", before: trackSnapshot(track, beforeTrackIndexes.get(track.id) ?? 0) });
    affectedTrackIds.add(track.id);
  }

  const beforeClips = clipIndex(before);
  const afterClips = clipIndex(after);
  for (const [clipId, entry] of afterClips) {
    const previous = beforeClips.get(clipId);
    if (!previous) {
      changes.push({
        target: "clip",
        id: clipId,
        parentId: entry.trackId,
        kind: "added",
        after: timelineClipSnapshot(entry.clip, entry.trackId),
      });
      affectedClipIds.add(clipId);
      affectedTrackIds.add(entry.trackId);
      continue;
    }
    if (previous.trackId !== entry.trackId) {
      changes.push({ target: "clip", id: clipId, parentId: entry.trackId, kind: "changed", field: "track", before: previous.trackId, after: entry.trackId });
      affectedClipIds.add(clipId);
      // 换轨时新旧轨道都受影响：旧轨少了片段，新轨多了片段。
      affectedTrackIds.add(previous.trackId);
      affectedTrackIds.add(entry.trackId);
    }
    const left = previous.clip;
    const right = entry.clip;
    const changesBeforeClip = changes.length;
    pushField(changes, "clip", clipId, "startTicks", left.start.ticks, right.start.ticks, entry.trackId);
    pushField(changes, "clip", clipId, "durationTicks", left.duration.ticks, right.duration.ticks, entry.trackId);
    pushField(changes, "clip", clipId, "trimInTicks", left.trimIn.ticks, right.trimIn.ticks, entry.trackId);
    pushField(changes, "clip", clipId, "trimOutTicks", left.trimOut.ticks, right.trimOut.ticks, entry.trackId);
    pushField(changes, "clip", clipId, "speed", left.speed, right.speed, entry.trackId);
    pushField(changes, "clip", clipId, "text", left.text, right.text, entry.trackId);
    pushField(changes, "clip", clipId, "name", left.name, right.name, entry.trackId);
    pushField(changes, "clip", clipId, "enabled", left.enabled, right.enabled, entry.trackId);
    pushField(changes, "clip", clipId, "volume", left.volume, right.volume, entry.trackId);
    pushField(changes, "clip", clipId, "audioFade", left.audioFade, right.audioFade, entry.trackId);
    pushField(changes, "clip", clipId, "transform", left.transform, right.transform, entry.trackId);
    pushField(changes, "clip", clipId, "transition", left.transition, right.transition, entry.trackId);
    pushField(changes, "clip", clipId, "animations", left.animations, right.animations, entry.trackId);
    pushField(changes, "clip", clipId, "effects", left.effects, right.effects, entry.trackId);
    pushField(changes, "clip", clipId, "textStyle", left.textStyle, right.textStyle, entry.trackId);
    pushField(changes, "clip", clipId, "reverse", left.reverse, right.reverse, entry.trackId);
    pushField(changes, "clip", clipId, "freeze", left.freeze, right.freeze, entry.trackId);
    pushField(changes, "clip", clipId, "assetRef", left.assetRef, right.assetRef, entry.trackId);
    if (changes.length > changesBeforeClip) {
      affectedClipIds.add(clipId);
      affectedTrackIds.add(entry.trackId);
    }
  }
  for (const [clipId, entry] of beforeClips) {
    if (afterClips.has(clipId)) continue;
    changes.push({
      target: "clip",
      id: clipId,
      parentId: entry.trackId,
      kind: "removed",
      before: timelineClipSnapshot(entry.clip, entry.trackId),
    });
    affectedClipIds.add(clipId);
    affectedTrackIds.add(entry.trackId);
  }

  return {
    changes,
    durationDeltaTicks: (after.duration?.ticks ?? 0) - (before.duration?.ticks ?? 0),
    affectedClipIds: [...affectedClipIds],
    affectedTrackIds: [...affectedTrackIds],
  };
}


type TimelineClipEntry = { clip: TimelineClip; trackId: string };

function timelineClipEntries(timeline: Timeline) {
  const entries = new Map<string, TimelineClipEntry>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) entries.set(clip.id, { clip, trackId: track.id });
  }
  return entries;
}

const clipGroupFields: Record<Exclude<TimelineClipFieldGroup, "clip">, readonly string[]> = {
  placement: ["start", "duration", "trimIn", "trimOut", "speed", "reverse", "freeze", "assetRef"],
  text: ["text", "name", "textStyle"],
  audio: ["volume", "audioFade"],
  visual: ["transform", "transition", "animations", "effects", "enabled"],
};

function clipGroupValue(entry: TimelineClipEntry | undefined, group: TimelineClipFieldGroup): unknown {
  if (!entry) return undefined;
  const clip = entry.clip as unknown as Record<string, unknown>;
  if (group === "clip") return { trackId: entry.trackId, ...clip };
  const value: Record<string, unknown> = {};
  for (const field of clipGroupFields[group]) value[field] = clip[field] ?? (field === "speed" ? 1 : null);
  // ACT: 定位组把轨道一起算进分组值，换轨与同轨移动必须走同一条补偿。
  if (group === "placement") value.trackId = entry.trackId;
  return value;
}

function sameClipValue(left: unknown, right: unknown) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function copyClipGroupFields(target: TimelineClip, source: TimelineClip, group: Exclude<TimelineClipFieldGroup, "clip">) {
  const targetRecord = target as unknown as Record<string, unknown>;
  const sourceRecord = source as unknown as Record<string, unknown>;
  for (const field of clipGroupFields[group]) {
    const value = sourceRecord[field];
    if (value === undefined) delete targetRecord[field];
    else targetRecord[field] = structuredClone(value);
  }
}

export type TimelineMergeResult = {
  timeline: Timeline;
  /** 冲突分组键；冲突时保留人工值，调用方据此提示并允许人工重新预览。 */
  conflicts: string[];
};

/**
 * 三方合并：B 是基线，H 是人工现状，A 是 Agent 候选。
 * 每个冲突组按 A=B 或 A=H 保留 H、H=B 采用 A、其余留 H 并记冲突；新增/删除按整片段与跟随项处理。
 */
export function mergeTimelineEdit(input: { base: Timeline; current: Timeline; agent: Timeline }): TimelineMergeResult {
  const baseEntries = timelineClipEntries(input.base);
  const currentEntries = timelineClipEntries(input.current);
  const agentEntries = timelineClipEntries(input.agent);
  const result = structuredClone(input.current);
  const conflicts: string[] = [];
  const groups: Exclude<TimelineClipFieldGroup, "clip">[] = ["placement", "text", "audio", "visual"];

  const locate = (clipId: string) => {
    for (const track of result.tracks) {
      const index = track.clips.findIndex(clip => clip.id === clipId);
      if (index >= 0) return { track, index, clip: track.clips[index]! };
    }
    return undefined;
  };

  const ids = new Set<string>([...baseEntries.keys(), ...currentEntries.keys(), ...agentEntries.keys()]);
  for (const clipId of ids) {
    const base = baseEntries.get(clipId);
    const human = currentEntries.get(clipId);
    const agent = agentEntries.get(clipId);
    // ACT: Agent 新增的片段只有在人工也没有改动同一 id 时才并入。
    if (!base && agent) {
      if (human) continue;
      const target = result.tracks.find(track => track.id === agent.trackId);
      if (!target) {
        conflicts.push(timelineClipRemovalGroupKey({ id: clipId }));
        continue;
      }
      target.clips.push(structuredClone(agent.clip));
      continue;
    }
    // ACT: Agent 删除的片段在人工未改过时删除；人工改过或人工也删除时留人工现状。
    if (base && !agent) {
      if (!human) continue;
      if (sameClipValue(clipGroupValue(base, "clip"), clipGroupValue(human, "clip"))) {
        const found = locate(clipId);
        if (found) found.track.clips.splice(found.index, 1);
      } else {
        conflicts.push(timelineClipRemovalGroupKey(human.clip));
      }
      continue;
    }
    if (!base || !human || !agent) continue;
    for (const group of groups) {
      const baseValue = clipGroupValue(base, group);
      const humanValue = clipGroupValue(human, group);
      const agentValue = clipGroupValue(agent, group);
      if (sameClipValue(agentValue, baseValue)) continue;
      if (sameClipValue(humanValue, baseValue) || sameClipValue(humanValue, agentValue)) {
        const found = locate(clipId);
        if (!found) continue;
        if (group === "placement" && human.trackId !== agent.trackId) {
          const target = result.tracks.find(track => track.id === agent.trackId);
          if (!target) {
            conflicts.push(timelineClipGroupKey(clipId, "startTicks"));
            continue;
          }
          found.track.clips.splice(found.index, 1);
          const moved = structuredClone(found.clip);
          copyClipGroupFields(moved, agent.clip, "placement");
          target.clips.push(moved);
          continue;
        }
        copyClipGroupFields(found.clip, agent.clip, group);
        continue;
      }
      conflicts.push(timelineClipGroupKey(clipId, group === "placement" ? "startTicks" : group === "text" ? "text" : group === "audio" ? "volume" : "effects"));
    }
  }
  return { timeline: result, conflicts };
}


export type TimelineCompensationResult = {
  timeline: Timeline;
  /** 无法安全逆向的分组键；有冲突时调用方必须拒绝补偿并保留人工现状。 */
  conflicts: string[];
};

/**
 * 非栈顶事务的逆向补偿：只把 before→after 改动过的分组还原到 before 值。
 * 当前值必须仍等于该笔事务的 after 值；之后有人改过同组则整体拒绝，不能覆盖人工结果。
 */
export function compensateTimelineGroups(input: { before: Timeline; after: Timeline; current: Timeline }): TimelineCompensationResult {
  const beforeEntries = timelineClipEntries(input.before);
  const afterEntries = timelineClipEntries(input.after);
  const currentEntries = timelineClipEntries(input.current);
  const result = structuredClone(input.current);
  const conflicts: string[] = [];
  const changedGroups = new Map<string, { clipId: string; group: TimelineClipFieldGroup }>();
  for (const change of diffTimeline(input.before, input.after).changes) {
    if (change.target !== "clip") continue;
    if (change.kind !== "changed" || !change.field) {
      const entry = afterEntries.get(change.id) ?? beforeEntries.get(change.id);
      changedGroups.set(timelineClipRemovalGroupKey({ id: change.id, ...(entry?.clip.followsClipId ? { followsClipId: entry.clip.followsClipId } : {}) }), { clipId: change.id, group: "clip" });
      continue;
    }
    changedGroups.set(timelineClipGroupKey(change.id, change.field), { clipId: change.id, group: timelineClipFieldGroup(change.field) });
  }

  const locate = (clipId: string) => {
    for (const track of result.tracks) {
      const index = track.clips.findIndex(clip => clip.id === clipId);
      if (index >= 0) return { track, index, clip: track.clips[index]! };
    }
    return undefined;
  };

  for (const [groupKey, { clipId, group }] of changedGroups) {
    const before = beforeEntries.get(clipId);
    const after = afterEntries.get(clipId);
    const human = currentEntries.get(clipId);
    if (group === "clip") {
      // ACT: 整片段增删的逆向动作：after 有而 before 无 → 删；after 无而 before 有 → 补回。
      if (after && !before) {
        if (!human) continue;
        if (!sameClipValue(clipGroupValue(after, "clip"), clipGroupValue(human, "clip"))) {
          conflicts.push(groupKey);
          continue;
        }
        const found = locate(clipId);
        if (found) found.track.clips.splice(found.index, 1);
        continue;
      }
      if (!after && before) {
        if (human) {
          conflicts.push(groupKey);
          continue;
        }
        const target = result.tracks.find(track => track.id === before.trackId);
        if (!target) {
          conflicts.push(groupKey);
          continue;
        }
        target.clips.push(structuredClone(before.clip));
        continue;
      }
      conflicts.push(groupKey);
      continue;
    }
    if (!before || !after || !human) {
      conflicts.push(groupKey);
      continue;
    }
    if (!sameClipValue(clipGroupValue(after, group), clipGroupValue(human, group))) {
      conflicts.push(groupKey);
      continue;
    }
    const found = locate(clipId);
    if (!found) {
      conflicts.push(groupKey);
      continue;
    }
    if (group === "placement" && human.trackId !== before.trackId) {
      const target = result.tracks.find(track => track.id === before.trackId);
      if (!target) {
        conflicts.push(groupKey);
        continue;
      }
      found.track.clips.splice(found.index, 1);
      const moved = structuredClone(found.clip);
      copyClipGroupFields(moved, before.clip, "placement");
      target.clips.push(moved);
      continue;
    }
    copyClipGroupFields(found.clip, before.clip, group);
  }
  return { timeline: result, conflicts };
}


/** 两份时间轴之间改动过的片段分组键；用于判断后续事务是否碰过同一组属性。 */
export function timelineChangedGroupKeys(before: Timeline, after: Timeline): string[] {
  const beforeEntries = timelineClipEntries(before);
  const afterEntries = timelineClipEntries(after);
  const keys = new Set<string>();
  for (const change of diffTimeline(before, after).changes) {
    if (change.target !== "clip") continue;
    if (change.kind !== "changed" || !change.field) {
      const entry = afterEntries.get(change.id) ?? beforeEntries.get(change.id);
      keys.add(timelineClipRemovalGroupKey({ id: change.id, ...(entry?.clip.followsClipId ? { followsClipId: entry.clip.followsClipId } : {}) }));
      continue;
    }
    keys.add(timelineClipGroupKey(change.id, change.field));
  }
  return [...keys];
}

/** 后续事务是否改过目标事务涉及的组：有交集就说明当前值相同也不能安全补偿。 */
export function timelineLaterGroupOverlap(before: Timeline, after: Timeline, later: readonly Timeline[]): string[] {
  const target = new Set(timelineChangedGroupKeys(before, after));
  const overlap = new Set<string>();
  let previous = after;
  for (const next of later) {
    for (const key of timelineChangedGroupKeys(previous, next)) if (target.has(key)) overlap.add(key);
    previous = next;
  }
  return [...overlap];
}

export function isTimelineDiffEmpty(diff: Pick<TimelineDiff, "changes">) {
  return diff.changes.length === 0;
}
