import {
  addMediaTime,
  computeTimelineDuration,
  createMediaTime,
  formatTimecode,
  type Timeline,
  type TimelineClip,
  type TimelineTrack,
  type TimelineTrackKind,
} from "@easyvideogen/node-shared/timeline";

const kindLabels: Record<TimelineTrackKind, string> = {
  video: "视频",
  audio: "音频",
  text: "文字",
  effect: "效果",
};

const rulerDivisions = 10;

export interface TimelineClipLayout {
  clip: TimelineClip;
  leftPercent: number;
  widthPercent: number;
  startLabel: string;
  endLabel: string;
  durationLabel: string;
}

export interface TimelineTrackLayout {
  track: TimelineTrack;
  kindLabel: string;
  clips: TimelineClipLayout[];
}

export interface TimelineLayout {
  durationSeconds: number;
  /** 用于百分比定位的视觉跨度，空轴或极短轴至少保留 1 秒。 */
  spanTicks: number;
  tracks: TimelineTrackLayout[];
  ruler: { leftPercent: number; label: string }[];
}

/**
 * 只读布局：clip 的 left/width 完全按 tick 比例计算，不做像素吸附。
 * `spanOverride` 用于拖动期间冻结视觉跨度，避免片段越界后总时长变化导致位置抖动。
 */
export function layoutTimeline(timeline: Timeline, spanOverride?: number): TimelineLayout {
  const duration = computeTimelineDuration(timeline);
  const spanTicks = spanOverride && spanOverride > 0 ? spanOverride : Math.max(duration.ticks, timeline.timebase, 1);
  return {
    durationSeconds: duration.ticks / timeline.timebase,
    spanTicks,
    tracks: timeline.tracks.map(track => ({
      track,
      kindLabel: kindLabels[track.kind],
      clips: track.clips.map(clip => {
        const end = addMediaTime(clip.start, clip.duration);
        return {
          clip,
          leftPercent: toPercent(clip.start.ticks, spanTicks),
          widthPercent: toPercent(clip.duration.ticks, spanTicks),
          startLabel: formatTimecode(clip.start, timeline.fps),
          endLabel: formatTimecode(end, timeline.fps),
          durationLabel: formatTimecode(clip.duration, timeline.fps),
        };
      }),
    })),
    ruler: Array.from({ length: rulerDivisions + 1 }, (_, index) => {
      const ticks = Math.round((spanTicks * index) / rulerDivisions);
      return {
        leftPercent: toPercent(ticks, spanTicks),
        label: formatTimecode(createMediaTime(ticks, timeline.timebase), timeline.fps),
      };
    }),
  };
}

function toPercent(value: number, total: number) {
  return Math.min(100, Math.max(0, (value / total) * 100));
}
