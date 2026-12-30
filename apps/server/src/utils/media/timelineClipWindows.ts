// ACT: 时间轴→成片的“渲染窗口”换算层。
// 只做纯数据推导：把速度曲线拆成逐段源窗口、把多机位角度片段裁成活动窗口，
// 不生成 FFmpeg 调用、不做 I/O，供 timelineExport 与测试共用。
import {
  deriveTimeMapSegments,
  multicamWindows,
  sampleTimeMapSourceTicks,
  type Timeline,
  type TimelineClip,
} from "@easyvideogen/node-shared/timeline";

/** 片段在成片中实际占据的时间窗口（时间轴 tick）。 */
export interface TimelineClipWindow {
  startTicks: number;
  endTicks: number;
}

/** 导出拆段：时间轴秒（相对窗口起点）与源媒体秒；speed 为该段的播放倍率。 */
export interface TimelineExportSegment {
  startSeconds: number;
  durationSeconds: number;
  sourceStartSeconds: number;
  sourceDurationSeconds: number;
  speed: number;
}

/** 片段所属的多机位组 id；不是角度片段时没有条目。 */
export function multicamAngleGroupIds(timeline: Pick<Timeline, "multicamGroups">): Map<string, string> {
  const groupByClipId = new Map<string, string>();
  for (const group of timeline.multicamGroups ?? []) {
    for (const angle of group.angles) {
      if (!groupByClipId.has(angle.clipId)) groupByClipId.set(angle.clipId, group.id);
    }
  }
  return groupByClipId;
}

/**
 * 片段在成片中的渲染窗口：普通片段是整段；多机位角度片段只保留活动窗口并夹到片段自身范围。
 * ACT: 角度片段没有生效窗口时返回空数组（不进成片），与预览“同一 tick 只输出活动角度”同一口径。
 */
export function resolveClipRenderWindows(
  timeline: Pick<Timeline, "tracks" | "multicamGroups" | "multicamSwitches">,
  clip: Pick<TimelineClip, "id" | "start" | "duration">,
): TimelineClipWindow[] {
  const clipStart = clip.start.ticks;
  const clipEnd = clipStart + clip.duration.ticks;
  const groupId = multicamAngleGroupIds(timeline).get(clip.id);
  if (groupId === undefined) return clipEnd > clipStart ? [{ startTicks: clipStart, endTicks: clipEnd }] : [];
  const windows: TimelineClipWindow[] = [];
  for (const window of multicamWindows(timeline, groupId)) {
    if (window.clipId !== clip.id) continue;
    const startTicks = Math.max(clipStart, window.startTicks);
    const endTicks = Math.min(clipEnd, window.endTicks);
    if (endTicks <= startTicks) continue;
    // ACT: 同一角度的相邻窗口合并成一个连续输入，避免无意义的重复拆段。
    const previous = windows[windows.length - 1];
    if (previous && startTicks <= previous.endTicks) previous.endTicks = Math.max(previous.endTicks, endTicks);
    else windows.push({ startTicks, endTicks });
  }
  return windows;
}

/**
 * 速度曲线片段在指定渲染窗口内的拆段，局部时间从窗口起点归零；没有速度曲线时返回 undefined。
 * 源窗口边界按 sampleTimeMapSourceTicks 插值，与预览取帧同一函数，不另写一套映射。
 */
export function timeMapSegmentsInWindow(
  clip: TimelineClip,
  window: TimelineClipWindow,
  timebase: number,
): TimelineExportSegment[] | undefined {
  if ((clip.timeMap?.length ?? 0) < 2) return undefined;
  const clipStartTicks = clip.start.ticks;
  const localStart = window.startTicks - clipStartTicks;
  const localEnd = window.endTicks - clipStartTicks;
  const segments: TimelineExportSegment[] = [];
  for (const segment of deriveTimeMapSegments(clip)) {
    const segmentStart = segment.startTicks;
    const segmentEnd = segment.startTicks + segment.durationTicks;
    const startTicks = Math.max(segmentStart, localStart);
    const endTicks = Math.min(segmentEnd, localEnd);
    if (endTicks <= startTicks) continue;
    const sourceStartTicks = sampleTimeMapSourceTicks(clip, startTicks);
    const sourceEndTicks = sampleTimeMapSourceTicks(clip, endTicks);
    const durationTicks = endTicks - startTicks;
    segments.push({
      startSeconds: (startTicks - localStart) / timebase,
      durationSeconds: durationTicks / timebase,
      sourceStartSeconds: sourceStartTicks / timebase,
      sourceDurationSeconds: (sourceEndTicks - sourceStartTicks) / timebase,
      speed: durationTicks > 0 ? (sourceEndTicks - sourceStartTicks) / durationTicks : 1,
    });
  }
  return segments;
}
