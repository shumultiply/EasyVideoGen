import { normalizeTimeline } from "./serialize.ts";
import { computeTimelineDuration } from "./serialize.ts";
import { clampAudioFade, splitAnimationCurves } from "./ops.ts";
import { clipSpeed, createMediaTime, sourceWindowToTimelineTicks, timelineTicksToSourceTicks, type Timeline, type TimelineClip } from "./types.ts";

/**
 * 入出点范围导出：把时间轴裁到 [startTicks, endTicks) 并平移到 0 起点。
 *
 * 只做纯数据变换，不改源素材：片段按交集裁剪入出点，关键帧在切口插值重建，音频淡入淡出
 * 按被裁掉的两侧缩短，转场时长夹到新片段时长内。调用方仍用原文档 revision 作为快照证据。
 */

export class TimelineRangeError extends Error {
  readonly code = "TIMELINE_RANGE_INVALID";
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "TimelineRangeError";
  }
}

function scopedAnimations(clip: TimelineClip, leftTrim: number, rightTrim: number, duration: number, timebase: number) {
  // ACT: 动画只按入点与区间时长收敛；右裁剪量由调用方先应用到 trimOut，不在此重复扣减。
  void rightTrim;
  if (!clip.animations?.length) return undefined;
  const first = splitAnimationCurves(clip.animations, leftTrim, timebase).right;
  if (!first.length) return undefined;
  const ranged = splitAnimationCurves(first, duration, timebase).left;
  return ranged.length ? ranged : undefined;
}

function scopedClip(clip: TimelineClip, rangeStart: number, rangeEnd: number, timebase: number): TimelineClip | undefined {
  const clipStart = clip.start.ticks;
  const clipEnd = clipStart + clip.duration.ticks;
  const intersectStart = Math.max(rangeStart, clipStart);
  const intersectEnd = Math.min(rangeEnd, clipEnd);
  const duration = intersectEnd - intersectStart;
  if (duration <= 0) return undefined;
  const leftTrim = intersectStart - clipStart;
  const rightTrim = clipEnd - intersectEnd;
  const speed = clipSpeed(clip);
  // ACT: 裁掉的左右两侧是时间轴 tick，先换算成源 tick 再缩源窗口；duration 仍由源窗口/速度重算，
  // 因此变速片段的范围裁剪结果可能比交集多/少 1 tick 的取整误差，但始终满足 duration 公式。
  const trimIn = clip.trimIn.ticks + timelineTicksToSourceTicks(leftTrim, speed);
  const trimOut = clip.trimOut.ticks - timelineTicksToSourceTicks(rightTrim, speed);
  const scopedDuration = sourceWindowToTimelineTicks(Math.max(1, trimOut - trimIn), speed);
  const next: TimelineClip = {
    ...structuredClone(clip),
    start: createMediaTime(intersectStart - rangeStart, timebase),
    duration: createMediaTime(scopedDuration, timebase),
    trimIn: createMediaTime(trimIn, timebase),
    trimOut: createMediaTime(Math.max(trimOut, trimIn + 1), timebase),
  };
  const animations = scopedAnimations(clip, leftTrim, rightTrim, scopedDuration, timebase);
  if (animations) next.animations = animations;
  else delete next.animations;
  if (clip.audioFade) {
    // ACT: 显式 audioFade 存在时按“未设置的一侧为 0”处理；裁掉的两侧缩短后交给统一夹取。
    next.audioFade = {
      fadeIn: createMediaTime(Math.max(0, (clip.audioFade.fadeIn?.ticks ?? 0) - leftTrim), timebase),
      fadeOut: createMediaTime(Math.max(0, (clip.audioFade.fadeOut?.ticks ?? 0) - rightTrim), timebase),
    };
    clampAudioFade(next);
  }
  if (clip.transition) {
    next.transition = {
      ...structuredClone(clip.transition),
      duration: createMediaTime(Math.min(clip.transition.duration.ticks, scopedDuration), timebase),
    };
  }
  return next;
}

/** 把时间轴裁到指定范围；范围必须落在时间轴总时长内且非空。 */
export function scopeTimelineToRange(timeline: Timeline, startTicks: number, endTicks: number): Timeline {
  if (!Number.isSafeInteger(startTicks) || !Number.isSafeInteger(endTicks)) throw new TimelineRangeError("导出范围必须是整数 tick");
  const total = computeTimelineDuration(timeline).ticks;
  if (startTicks < 0) throw new TimelineRangeError("导出范围起点不得为负");
  if (endTicks <= startTicks) throw new TimelineRangeError("导出范围终点必须大于起点");
  if (endTicks > total) throw new TimelineRangeError(`导出范围终点超过时间轴总时长（${(total / timeline.timebase).toFixed(2)}s）`);
  const base = structuredClone(timeline);
  // ACT: duration 是派生字段；裁切后必须让 normalizeTimeline 重算，不能带着原时长去校验。
  delete base.duration;
  const scoped: Timeline = {
    ...base,
    tracks: timeline.tracks.map(track => ({
      ...structuredClone(track),
      clips: track.clips
        .map(clip => scopedClip(clip, startTicks, endTicks, timeline.timebase))
        .filter((clip): clip is TimelineClip => clip !== undefined),
    })),
  };
  if (scoped.seamTransitions?.length) {
    const clips = new Map(scoped.tracks.flatMap(track => track.clips.map(clip => [clip.id, clip] as const)));
    scoped.seamTransitions = scoped.seamTransitions.flatMap(seam => {
      const left = clips.get(seam.leftClipId);
      const right = clips.get(seam.rightClipId);
      if (!left || !right) return [];
      return [{
        ...seam,
        duration: createMediaTime(Math.min(seam.duration.ticks, left.duration.ticks, right.duration.ticks), timeline.timebase),
      }];
    });
  }
  return normalizeTimeline(scoped);
}
