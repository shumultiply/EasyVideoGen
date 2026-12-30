// ACT: 字幕跟随源片段：文字片段的起点恒等于「源片段起点 + 偏移」，源片段变化后由这里统一同步。
import { compareMediaTime, createMediaTime } from "./types.ts";
import type { Timeline, TimelineClip, TimelineTrack } from "./types.ts";

interface LocatedClip {
  track: TimelineTrack;
  clip: TimelineClip;
}

function indexClips(timeline: Timeline): Map<string, LocatedClip> {
  const index = new Map<string, LocatedClip>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) index.set(clip.id, { track, clip });
  }
  return index;
}

function clipEndTicks(clip: Pick<TimelineClip, "start" | "duration">): number {
  return clip.start.ticks + clip.duration.ticks;
}

function clipLabel(clip: TimelineClip): string {
  const text = (clip.text ?? clip.name ?? "").trim();
  if (!text) return "一条字幕";
  return `字幕「${text.length > 12 ? `${text.slice(0, 12)}…` : text}」`;
}

function bindFollow(clip: TimelineClip, targetId: string, offsetTicks: number): void {
  clip.followsClipId = targetId;
  if (offsetTicks === 0) delete clip.followOffsetTicks;
  else clip.followOffsetTicks = offsetTicks;
}

function unbind(clip: TimelineClip): void {
  delete clip.followsClipId;
  delete clip.followOffsetTicks;
}

/**
 * 源片段本身与本次切分新生成的右段链：同轨、同资产、严格相邻。
 * ACT: 只把 before 里不存在的片段算作新段，避免把原本就相邻的另一段同素材误当成本次切分结果。
 */
function collectFollowSegments(source: LocatedClip, beforeIndex: Map<string, LocatedClip>): LocatedClip[] {
  const segments = [source];
  let cursor = clipEndTicks(source.clip);
  while (true) {
    const next = source.track.clips.find(item => item.start.ticks === cursor
      && item.assetRef.assetId === source.clip.assetRef.assetId
      && !beforeIndex.has(item.id));
    if (!next) break;
    segments.push({ track: source.track, clip: next });
    cursor = clipEndTicks(next);
  }
  return segments;
}

/**
 * 把字幕放到目标起点；与同轨其他片段重叠时从重叠处整体右移推挤，返回被推挤的片段数。
 * ACT: 推挤只改同轨片段的 start，不删除任何片段，避免跟随移动造成字幕丢失。
 */
function placeFollowingClip(track: TimelineTrack, clip: TimelineClip, startTicks: number): number {
  if (clip.start.ticks === startTicks) return 0;
  const timebase = clip.start.timebase;
  const others = track.clips
    .filter(item => item.id !== clip.id)
    .sort((left, right) => compareMediaTime(left.start, right.start));
  clip.start = createMediaTime(startTicks, timebase);
  let cursor = startTicks + clip.duration.ticks;
  let pushed = 0;
  for (const other of others) {
    if (other.start.ticks >= cursor) break;
    if (clipEndTicks(other) <= startTicks) continue;
    other.start = createMediaTime(cursor, timebase);
    cursor = other.start.ticks + other.duration.ticks;
    pushed += 1;
  }
  if (pushed > 0) track.clips.sort((left, right) => compareMediaTime(left.start, right.start));
  return pushed;
}

function syncOneClip(
  track: TimelineTrack,
  clip: TimelineClip,
  beforeIndex: Map<string, LocatedClip>,
  afterIndex: Map<string, LocatedClip>,
  warnings: string[],
): void {
  const followedId = clip.followsClipId!;
  const source = afterIndex.get(followedId);
  if (!source) {
    unbind(clip);
    warnings.push(`${clipLabel(clip)}跟随的片段已删除，已解除跟随并保留当前显示时间`);
    return;
  }
  // ACT: 被跟随片段只能是非文字片段且自己不再跟随；手工改坏的数据在这里解除，避免留下非法绑定。
  if (source.clip.assetRef.kind === "text" || source.clip.followsClipId !== undefined) {
    unbind(clip);
    warnings.push(`${clipLabel(clip)}跟随的片段不能再跟随其他片段，已解除跟随`);
    return;
  }
  if (track.locked) {
    warnings.push(`${clipLabel(clip)}所在轨道已锁定，本次未跟随源片段移动`);
    return;
  }
  const offset = clip.followOffsetTicks ?? 0;
  const segments = collectFollowSegments(source, beforeIndex);
  const expected = source.clip.start.ticks + offset;
  // ACT: 偏移理论上非负；安全整数越界属于脏数据，解除绑定而不是让整笔编辑在校验前崩掉。
  if (!Number.isSafeInteger(expected) || expected < 0) {
    unbind(clip);
    warnings.push(`${clipLabel(clip)}跟随偏移超出时间轴可表示范围，已解除跟随并保留当前显示时间`);
    return;
  }
  const beforeClip = beforeIndex.get(clip.id);
  const beforeSource = beforeIndex.get(followedId);
  const containing = segments.find(segment => expected >= segment.clip.start.ticks && expected < clipEndTicks(segment.clip));
  // 字幕跨越切分点：按切点拆成左右两段（两端点各自取整到 tick），分别跟随包含各自起点的源段。
  // ACT: 只对编辑前已存在的字幕拆分；复制/粘贴的新字幕仍按原落点换算偏移，避免把用户刚摆好的字幕又拆开。
  const clipEnd = clipEndTicks(clip);
  const crossedSegment = segments.length > 1
    ? segments.find(segment => segment.clip.id !== containing?.clip.id && segment.clip.start.ticks > clip.start.ticks && segment.clip.start.ticks < clipEnd)
    : undefined;
  if (beforeClip !== undefined && containing && crossedSegment) {
    const cut = Math.round(crossedSegment.clip.start.ticks);
    const start = Math.round(clip.start.ticks);
    const end = Math.round(clipEnd);
    if (cut > start && cut < end) {
      const leftDuration = cut - start;
      const rightDuration = end - cut;
      const timebase = clip.start.timebase;
      const trimIn = clip.trimIn.ticks;
      const trimOut = clip.trimOut.ticks;
      // 文本片段的 trim 窗口与 duration 同步拆分，保证两端各自通过时间轴校验且不重叠。
      const right: TimelineClip = {
        ...structuredClone(clip),
        id: `${clip.id}-follow-${cut}`,
        start: createMediaTime(cut, timebase),
        duration: createMediaTime(rightDuration, timebase),
        trimIn: createMediaTime(trimIn + leftDuration, timebase),
        trimOut: createMediaTime(trimOut, timebase),
      };
      bindFollow(clip, containing.clip.id, start - containing.clip.start.ticks);
      clip.duration = createMediaTime(leftDuration, timebase);
      clip.trimOut = createMediaTime(trimIn + leftDuration, timebase);
      bindFollow(right, crossedSegment.clip.id, cut - crossedSegment.clip.start.ticks);
      track.clips.push(right);
      track.clips.sort((left, rightClip) => compareMediaTime(left.start, rightClip.start));
      warnings.push(`${clipLabel(clip)}跨越切分点，已拆成左右两段跟随字幕（${start}–${cut} / ${cut}–${end}）`);
      return;
    }
  }
  // 源片段被切分后，字幕跟随包含其时间点的段；落在所有段之外时解除绑定。
  if (segments.length > 1 && !containing) {
    unbind(clip);
    warnings.push(`${clipLabel(clip)}跟随的源片段已切分，字幕落在切分后的片段之外，已解除跟随并保留当前显示时间`);
    return;
  }
  const target = containing ?? source;
  const sourceMoved = beforeSource === undefined || compareMediaTime(source.clip.start, beforeSource.clip.start) !== 0;
  const ownMoved = beforeClip !== undefined && compareMediaTime(clip.start, beforeClip.clip.start) !== 0;
  // 字幕被单独移动时把落点当成新的相对偏移；源片段同时移动则说明是联动，仍按原偏移同步。
  if (beforeClip !== undefined && ownMoved && !sourceMoved) {
    const nextOffset = clip.start.ticks - target.clip.start.ticks;
    if (nextOffset < 0) {
      unbind(clip);
      warnings.push(`${clipLabel(clip)}被移到源片段起点之前，已解除跟随并保留当前显示时间`);
      return;
    }
    bindFollow(clip, target.clip.id, nextOffset);
    return;
  }
  if (beforeClip === undefined) {
    // 复制/粘贴出的新字幕：按落点换算偏移，保留用户的摆放位置。
    const nextOffset = clip.start.ticks - target.clip.start.ticks;
    if (nextOffset < 0) {
      unbind(clip);
      warnings.push(`${clipLabel(clip)}被移到源片段起点之前，已解除跟随并保留当前显示时间`);
      return;
    }
    bindFollow(clip, target.clip.id, nextOffset);
    return;
  }
  const pushed = placeFollowingClip(track, clip, expected);
  bindFollow(clip, target.clip.id, expected - target.clip.start.ticks);
  if (pushed > 0) warnings.push(`${clipLabel(clip)}跟随后与同轨片段重叠，已把后面 ${pushed} 个片段右移`);
  // 源片段缩短到字幕窗口之外：保留绑定，只提示一次变化；切分出的右段不算缩短。
  if (segments.length === 1 && beforeSource && beforeClip && expected >= clipEndTicks(source.clip)) {
    const beforeExpected = beforeSource.clip.start.ticks + offset;
    if (beforeExpected < clipEndTicks(beforeSource.clip)) {
      warnings.push(`源片段变短后${clipLabel(clip)}已位于片段之外，跟随绑定保留`);
    }
  }
}

/**
 * 按编辑前后的差异同步跟随字幕：文字片段的起点对齐到「源片段起点 + 偏移」。
 *
 * - 源片段移动/裁剪：字幕起点同步，偏移不变；
 * - 源片段切分：字幕跟随包含其时间点的那一段，偏移相对新段重算，落在所有段之外则解除绑定；
 * - 源片段删除：解除绑定并保留字幕当前显示时间，不删除字幕；
 * - 字幕被单独移动：把落点记成新的偏移；移到源片段起点之前则解除绑定；
 * - 同轨冲突：把重叠的后续字幕整体右移并给出提示，不删除任何片段。
 *
 * 纯函数：只改 after，不改 before；同步本身不抛错，异常数据通过解除绑定收口。
 */
export function syncFollowedClips(before: Timeline, after: Timeline): string[] {
  const beforeIndex = indexClips(before);
  const afterIndex = indexClips(after);
  const warnings: string[] = [];
  for (const track of after.tracks) {
    const followed = track.clips
      .filter(clip => clip.followsClipId !== undefined)
      .sort((left, right) => compareMediaTime(left.start, right.start));
    for (const clip of followed) syncOneClip(track, clip, beforeIndex, afterIndex, warnings);
  }
  return warnings;
}


export type FollowedClipsTransaction = {
  warnings: string[];
  /** 本次编辑是否改动了时间轴（含跟随同步）。 */
  changed: boolean;
  /** 撤销：恢复编辑前的整份时间轴（切分前的一段字幕）。 */
  undo: () => Timeline;
  /** 重做：恢复本次事务完成后的时间轴。 */
  redo: () => Timeline;
};

/**
 * 原子事务入口：以 before/after 差异执行跟随同步，并返回撤销/重做闭包。
 * ACT: 撤销恢复的是编辑前的整份时间轴；切分跨越字幕产生的两段随撤销一起回到一段，不留下半截拆分。
 */
export function runFollowedClipsTransaction(before: Timeline, after: Timeline): FollowedClipsTransaction {
  const warnings = syncFollowedClips(before, after);
  const previous = structuredClone(before);
  const next = structuredClone(after);
  return {
    warnings,
    changed: JSON.stringify(before) !== JSON.stringify(after),
    undo: () => previous,
    redo: () => next,
  };
}
