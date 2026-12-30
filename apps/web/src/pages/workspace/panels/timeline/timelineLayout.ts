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

/** 默认缩放：24px/s，1 秒约 24 像素。 */
export const defaultPxPerSecond = 24;

const defaultMinContentSeconds = 1;
/** 标尺刻度间距下限；候选步长里挑第一个不小于它的。 */
const rulerMinStepPx = 80;
/** 长片最多渲染的标尺数量，避免 DOM 过大。 */
const rulerMaxMarks = 200;
/** 标尺候选步长（秒），按固定 px/s 选能保持可读间距的最小值。 */
const rulerStepCandidates = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

const kindLabels: Record<TimelineTrackKind, string> = {
  video: "视频",
  audio: "音频",
  text: "文字",
  effect: "效果",
};

export interface TimelineClipLayout {
  clip: TimelineClip;
  leftPx: number;
  widthPx: number;
  startLabel: string;
  endLabel: string;
  durationLabel: string;
}

export interface TimelineTrackLayout {
  track: TimelineTrack;
  kindLabel: string;
  clips: TimelineClipLayout[];
}

export interface TimelineRulerMark {
  leftPx: number;
  label: string;
}

export interface TimelineLayout {
  durationSeconds: number;
  /** 布局内容跨度（tick），空轴或极短轴至少保留 minContentSeconds。 */
  contentTicks: number;
  /** 内容跨度对应的像素宽度，横向滚动宽度取它。 */
  contentWidthPx: number;
  pxPerSecond: number;
  tracks: TimelineTrackLayout[];
  ruler: TimelineRulerMark[];
}

export interface TimelineLayoutOptions {
  /** 缩放比例；缺省或非法时回落到 defaultPxPerSecond。 */
  pxPerSecond?: number;
  /** 可视区起点（tick）；与 viewportEndTicks 同时给出时才裁剪片段。 */
  viewportStartTicks?: number;
  /** 可视区终点（tick，半开区间）。 */
  viewportEndTicks?: number;
  /** 选中/拖动中的片段，即使不在可视区也保留，避免手势中途消失。 */
  keepClipIds?: ReadonlySet<string>;
  /** 空轴或极短轴的最小内容秒数；缺省 1 秒。 */
  minContentSeconds?: number;
}

interface TimelineViewport {
  startTicks: number;
  endTicks: number;
}

/**
 * 只读布局：leftPx/widthPx 完全按固定 px/s 换算，不做像素吸附。
 * 传入 viewport 时只布置与可视区相交的片段；keepClipIds 用于手势期间兜底。
 */
export function layoutTimeline(timeline: Timeline, options: TimelineLayoutOptions = {}): TimelineLayout {
  const pxPerSecond = resolvePxPerSecond(options.pxPerSecond);
  const duration = computeTimelineDuration(timeline);
  const minContentTicks = Math.max(0, options.minContentSeconds ?? defaultMinContentSeconds) * timeline.timebase;
  const contentTicks = Math.max(duration.ticks, Math.round(minContentTicks), 1);
  const viewport = resolveViewport(options);
  const keepClipIds = options.keepClipIds;
  return {
    durationSeconds: duration.ticks / timeline.timebase,
    contentTicks,
    contentWidthPx: ticksToPx(contentTicks, timeline.timebase, pxPerSecond),
    pxPerSecond,
    tracks: timeline.tracks.map(track => ({
      track,
      kindLabel: kindLabels[track.kind],
      clips: track.clips
        .filter(clip => viewport === undefined || keepClipIds?.has(clip.id) === true || intersectsViewport(clip, viewport))
        .map(clip => toClipLayout(clip, timeline, pxPerSecond)),
    })),
    ruler: buildRuler(timeline, contentTicks, pxPerSecond),
  };
}

function resolvePxPerSecond(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : defaultPxPerSecond;
}

/** ACT: 非法或零宽视口按"不裁剪"处理，避免布局抖动期间整条时间轴空白。 */
function resolveViewport(options: TimelineLayoutOptions): TimelineViewport | undefined {
  const startTicks = options.viewportStartTicks;
  const endTicks = options.viewportEndTicks;
  if (startTicks === undefined || endTicks === undefined) return undefined;
  if (!Number.isFinite(startTicks) || !Number.isFinite(endTicks) || endTicks <= startTicks) return undefined;
  return { startTicks, endTicks };
}

/** 半开区间相交：片段终点正好落在视口起点、或起点正好落在视口终点都不算相交。 */
function intersectsViewport(clip: TimelineClip, viewport: TimelineViewport): boolean {
  return clip.start.ticks < viewport.endTicks && clip.start.ticks + clip.duration.ticks > viewport.startTicks;
}

function toClipLayout(clip: TimelineClip, timeline: Timeline, pxPerSecond: number): TimelineClipLayout {
  const end = addMediaTime(clip.start, clip.duration);
  return {
    clip,
    leftPx: ticksToPx(clip.start.ticks, timeline.timebase, pxPerSecond),
    widthPx: ticksToPx(clip.duration.ticks, timeline.timebase, pxPerSecond),
    startLabel: formatTimecode(clip.start, timeline.fps),
    endLabel: formatTimecode(end, timeline.fps),
    durationLabel: formatTimecode(clip.duration, timeline.fps),
  };
}

/** ACT: 标尺按固定 px/s 自适应步长；超出数量上限时继续放大，长片也不让刻度挤成一片。 */
function buildRuler(timeline: Timeline, contentTicks: number, pxPerSecond: number): TimelineRulerMark[] {
  let stepSeconds = rulerStepCandidates.find(candidate => candidate * pxPerSecond >= rulerMinStepPx)
    ?? rulerStepCandidates[rulerStepCandidates.length - 1]!;
  while (stepSeconds * pxPerSecond < rulerMinStepPx) stepSeconds *= 2;
  let stepTicks = Math.max(1, Math.round(stepSeconds * timeline.timebase));
  while (Math.floor(contentTicks / stepTicks) + 1 > rulerMaxMarks) {
    stepSeconds = nextRulerStepSeconds(stepSeconds);
    stepTicks = Math.max(1, Math.round(stepSeconds * timeline.timebase));
  }
  const markCount = Math.floor(contentTicks / stepTicks) + 1;
  return Array.from({ length: markCount }, (_, index) => {
    const ticks = index * stepTicks;
    return {
      leftPx: ticksToPx(ticks, timeline.timebase, pxPerSecond),
      label: formatTimecode(createMediaTime(ticks, timeline.timebase), timeline.fps),
    };
  });
}

function nextRulerStepSeconds(stepSeconds: number): number {
  return rulerStepCandidates.find(candidate => candidate > stepSeconds) ?? stepSeconds * 2;
}

function ticksToPx(ticks: number, timebase: number, pxPerSecond: number): number {
  return (ticks / timebase) * pxPerSecond;
}
