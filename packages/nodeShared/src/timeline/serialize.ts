// ACT: 序列化/反序列化与派生时长。
import { addMediaTime, compareMediaTime, createMediaTime, TIMELINE_SCHEMA_VERSION } from "./types.ts";
import type {
  AnimationCurve,
  Keyframe,
  MediaTime,
  Timeline,
  TimelineAssetRef,
  TimelineClip,
  TimelinePoint,
  TimelineSubtitleStyle,
  TimelineTrack,
  TimelineTransform,
  TimelineTransition,
} from "./types.ts";
import { assertValidTimeline, TimelineValidationError } from "./validate.ts";
import { migrateTimeline } from "./migrate.ts";

/** 由参与渲染的 clip 的最大结束时间派生时间轴总时长；隐藏轨与禁用片段不计入，空时间轴为 0。 */
export function computeTimelineDuration(timeline: Timeline): MediaTime {
  let end = createMediaTime(0, timeline.timebase);
  for (const track of timeline.tracks) {
    if (track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const clipEnd = addMediaTime(clip.start, clip.duration);
      if (compareMediaTime(clipEnd, end) > 0) end = clipEnd;
    }
  }
  return end;
}

function normalizeTime(time: MediaTime): MediaTime {
  return { ticks: time.ticks, timebase: time.timebase };
}

function normalizePoint(point: TimelinePoint): TimelinePoint {
  return { x: point.x, y: point.y };
}

function normalizeAssetRef(ref: TimelineAssetRef): TimelineAssetRef {
  return {
    assetId: ref.assetId,
    kind: ref.kind,
    ...(ref.canvasPath !== undefined ? { canvasPath: ref.canvasPath } : {}),
    ...(ref.nodeId !== undefined ? { nodeId: ref.nodeId } : {}),
    ...(ref.shotId !== undefined ? { shotId: ref.shotId } : {}),
    ...(ref.path !== undefined ? { path: ref.path } : {}),
    ...(ref.mimeType !== undefined ? { mimeType: ref.mimeType } : {}),
    ...(ref.sourceDuration !== undefined ? { sourceDuration: normalizeTime(ref.sourceDuration) } : {}),
    ...(ref.requestedDurationSeconds !== undefined ? { requestedDurationSeconds: ref.requestedDurationSeconds } : {}),
  };
}

function normalizeTransform(transform: TimelineTransform): TimelineTransform {
  return {
    ...(transform.position !== undefined ? { position: normalizePoint(transform.position) } : {}),
    ...(transform.scale !== undefined ? { scale: normalizePoint(transform.scale) } : {}),
    ...(transform.rotation !== undefined ? { rotation: transform.rotation } : {}),
    ...(transform.opacity !== undefined ? { opacity: transform.opacity } : {}),
    ...(transform.anchor !== undefined ? { anchor: normalizePoint(transform.anchor) } : {}),
  };
}

function normalizeTransition(transition: TimelineTransition): TimelineTransition {
  return {
    kind: transition.kind,
    duration: normalizeTime(transition.duration),
    ...(transition.easing !== undefined ? { easing: transition.easing } : {}),
    ...(transition.direction !== undefined ? { direction: transition.direction } : {}),
  };
}

function normalizeKeyframe(keyframe: Keyframe): Keyframe {
  return {
    time: normalizeTime(keyframe.time),
    value: keyframe.value,
    ...(keyframe.easing !== undefined ? { easing: keyframe.easing } : {}),
  };
}

function normalizeCurve(curve: AnimationCurve): AnimationCurve {
  return { property: curve.property, keyframes: curve.keyframes.map(normalizeKeyframe) };
}

function normalizeClip(clip: TimelineClip): TimelineClip {
  return {
    id: clip.id,
    ...(clip.name !== undefined ? { name: clip.name } : {}),
    assetRef: normalizeAssetRef(clip.assetRef),
    start: normalizeTime(clip.start),
    duration: normalizeTime(clip.duration),
    trimIn: normalizeTime(clip.trimIn),
    trimOut: normalizeTime(clip.trimOut),
    ...(clip.transform !== undefined ? { transform: normalizeTransform(clip.transform) } : {}),
    ...(clip.volume !== undefined ? { volume: clip.volume } : {}),
    ...(clip.transition !== undefined ? { transition: normalizeTransition(clip.transition) } : {}),
    ...(clip.animations !== undefined ? { animations: clip.animations.map(normalizeCurve) } : {}),
    ...(clip.enabled !== undefined ? { enabled: clip.enabled } : {}),
    ...(clip.metadata !== undefined ? { metadata: { ...clip.metadata } } : {}),
  };
}

function normalizeTrack(track: TimelineTrack): TimelineTrack {
  return {
    id: track.id,
    kind: track.kind,
    ...(track.name !== undefined ? { name: track.name } : {}),
    clips: track.clips.map(normalizeClip),
    ...(track.muted !== undefined ? { muted: track.muted } : {}),
    ...(track.locked !== undefined ? { locked: track.locked } : {}),
    ...(track.hidden !== undefined ? { hidden: track.hidden } : {}),
    ...(track.volume !== undefined ? { volume: track.volume } : {}),
    ...(track.opacity !== undefined ? { opacity: track.opacity } : {}),
    ...(track.metadata !== undefined ? { metadata: { ...track.metadata } } : {}),
  };
}

function normalizeSubtitleStyle(style: TimelineSubtitleStyle): TimelineSubtitleStyle {
  return {
    ...(style.fontSizePx !== undefined ? { fontSizePx: style.fontSizePx } : {}),
    ...(style.lineHeight !== undefined ? { lineHeight: style.lineHeight } : {}),
    ...(style.alignment !== undefined ? { alignment: style.alignment } : {}),
    ...(style.marginVPx !== undefined ? { marginVPx: style.marginVPx } : {}),
    ...(style.outlinePx !== undefined ? { outlinePx: style.outlinePx } : {}),
    ...(style.bold !== undefined ? { bold: style.bold } : {}),
    ...(style.secondaryLine !== undefined ? { secondaryLine: style.secondaryLine } : {}),
  };
}

/**
 * 校验并归一化为稳定结构：
 * - 只保留契约内字段，丢弃未知字段；
 * - 写入派生 duration；
 * - 固定字段顺序，保证同一数据多次序列化结果一致。
 */
export function normalizeTimeline(timeline: Timeline): Timeline {
  const valid = assertValidTimeline(timeline);
  return {
    version: TIMELINE_SCHEMA_VERSION,
    id: valid.id,
    ...(valid.name !== undefined ? { name: valid.name } : {}),
    timebase: valid.timebase,
    fps: { numerator: valid.fps.numerator, denominator: valid.fps.denominator },
    tracks: valid.tracks.map(normalizeTrack),
    ...(valid.subtitleStyle !== undefined ? { subtitleStyle: normalizeSubtitleStyle(valid.subtitleStyle) } : {}),
    duration: computeTimelineDuration(valid),
    ...(valid.metadata !== undefined ? { metadata: { ...valid.metadata } } : {}),
  };
}

/** 序列化为 JSON 文本；始终写入派生 duration。 */
export function serializeTimeline(timeline: Timeline): string {
  return JSON.stringify(normalizeTimeline(timeline), null, 2);
}

/**
 * 解析并校验 JSON 文本。
 * 失败时抛出 TimelineValidationError（JSON 语法错误也归一为该类型，便于统一处理）。
 */
export function deserializeTimeline(json: string): Timeline {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new TimelineValidationError([{
      path: "$",
      code: "invalid_json",
      message: error instanceof Error ? error.message : "JSON 解析失败",
    }]);
  }
  const migration = migrateTimeline(parsed);
  return normalizeTimeline(assertValidTimeline(migration.value));
}
