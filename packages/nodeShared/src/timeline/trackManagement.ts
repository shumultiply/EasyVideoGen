import type { Timeline, TimelineTrack } from "./types.ts";
import { cloneTimeline, finalizeTimelineDraft, updateTrackSettings } from "./ops.ts";

/**
 * 轨道头管理：改名、删除、排序。
 *
 * 与其他编辑入口一样「克隆 → 变更 → 重算派生时长 → 校验 → 返回新对象」，
 * 失败时抛错且原时间轴不变。轨道锁与 ops.ts 一致：锁定轨拒绝删除与排序，
 * 但允许改名、音量与不透明度等轨道自身属性修改。
 */

function locateTrack(draft: Timeline, trackId: string): TimelineTrack {
  const track = draft.tracks.find(item => item.id === trackId);
  if (!track) throw new Error("轨道不存在，可能已被删除");
  return track;
}

function assertTrackUnlocked(track: TimelineTrack): void {
  if (track.locked) throw new Error(`轨道「${track.name || track.id}」已锁定`);
}

/**
 * 轨道改名；与 updateTrackSettings(timeline, trackId, { name }) 等价。
 * 传 null 或纯空白移除名称，前后空白会被裁剪。
 */
export function renameTrack(timeline: Timeline, trackId: string, name: string | null): Timeline {
  return updateTrackSettings(timeline, trackId, { name });
}

export interface RemoveTrackResult {
  timeline: Timeline;
  /** 随轨道一起删除的片段 id，按原轨道内顺序。 */
  removedClipIds: string[];
}

/**
 * 删除整条轨道及其全部片段；锁定轨拒绝。
 * 允许删到没有任何轨道，空状态由调用方展示；其他轨道的片段不受影响。
 */
export function removeTrack(timeline: Timeline, trackId: string): RemoveTrackResult {
  const draft = cloneTimeline(timeline);
  const track = locateTrack(draft, trackId);
  assertTrackUnlocked(track);
  const removedClipIds = track.clips.map(clip => clip.id);
  draft.tracks = draft.tracks.filter(item => item.id !== trackId);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), removedClipIds };
}

/** 把轨道移动到目标下标，越界夹到 0..tracks.length-1；轨道 id 与片段保持不变。 */
export function moveTrackTo(timeline: Timeline, trackId: string, toIndex: number): Timeline {
  const draft = cloneTimeline(timeline);
  const track = locateTrack(draft, trackId);
  assertTrackUnlocked(track);
  if (!Number.isInteger(toIndex)) throw new Error("轨道目标序号必须是整数");
  const fromIndex = draft.tracks.indexOf(track);
  const targetIndex = Math.min(Math.max(toIndex, 0), draft.tracks.length - 1);
  if (targetIndex !== fromIndex) {
    draft.tracks.splice(fromIndex, 1);
    draft.tracks.splice(targetIndex, 0, track);
  }
  return finalizeTimelineDraft(draft);
}

/** 按相对步数移动轨道；正数向下、负数向上，越界由 moveTrackTo 夹取。 */
export function moveTrackBy(timeline: Timeline, trackId: string, delta: number): Timeline {
  if (!Number.isInteger(delta)) throw new Error("轨道移动步数必须是整数");
  const index = timeline.tracks.findIndex(item => item.id === trackId);
  if (index < 0) throw new Error("轨道不存在，可能已被删除");
  return moveTrackTo(timeline, trackId, index + delta);
}