// ACT: 序列化/反序列化与派生时长。
import { addMediaTime, compareMediaTime, createMediaTime, normalizeEasing, sortTimelineMarkers, TIMELINE_SCHEMA_VERSION } from "./types.ts";
import type {
  AnimationCurve,
  Keyframe,
  MediaTime,
  Timeline,
  TimelineAssetRef,
  TimelineAudioBus,
  TimelineAudioLimiter,
  TimelineClip,
  TimelineClipEffect,
  TimelineDucking,
  TimelineMarker,
  TimelineMasterAudio,
  TimelineMulticamAngle,
  TimelineMulticamGroup,
  TimelineMulticamSwitches,
  TimelinePoint,
  TimelineSeamTransition,
  TimelineSubtitleStyle,
  TimelineTimeMapPoint,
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
    ...(ref.timelineName !== undefined ? { timelineName: ref.timelineName } : {}),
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

function normalizeAudioFade(fade: NonNullable<TimelineClip["audioFade"]>): NonNullable<TimelineClip["audioFade"]> {
  return {
    ...(fade.fadeIn !== undefined ? { fadeIn: normalizeTime(fade.fadeIn) } : {}),
    ...(fade.fadeOut !== undefined ? { fadeOut: normalizeTime(fade.fadeOut) } : {}),
  };
}

/** 限幅器归一化：固定字段顺序、丢弃未知字段；空对象由调用方省略。 */
function normalizeAudioLimiter(limiter: TimelineAudioLimiter): TimelineAudioLimiter {
  return {
    ...(limiter.ceilingDbfs !== undefined ? { ceilingDbfs: limiter.ceilingDbfs } : {}),
    ...(limiter.releaseMs !== undefined ? { releaseMs: limiter.releaseMs } : {}),
  };
}

/** 主音频总线归一化：固定字段顺序；没有生效字段时由调用方省略整个字段。 */
function normalizeMasterAudio(audio: TimelineMasterAudio): TimelineMasterAudio {
  const limiter = audio.limiter && Object.keys(audio.limiter).length ? normalizeAudioLimiter(audio.limiter) : undefined;
  return {
    ...(audio.volume !== undefined ? { volume: audio.volume } : {}),
    ...(limiter !== undefined ? { limiter } : {}),
    ...(audio.loudnessTargetLufs !== undefined ? { loudnessTargetLufs: audio.loudnessTargetLufs } : {}),
  };
}

/** 音频总线归一化：固定字段顺序；没有 bus 的旧文档不写该字段，重写结果逐字节不变。 */
function normalizeAudioBus(bus: TimelineAudioBus): TimelineAudioBus {
  const limiter = bus.limiter && Object.keys(bus.limiter).length ? normalizeAudioLimiter(bus.limiter) : undefined;
  return {
    id: bus.id,
    ...(bus.name !== undefined ? { name: bus.name } : {}),
    ...(bus.volumeDb !== undefined ? { volumeDb: bus.volumeDb } : {}),
    ...(limiter !== undefined ? { limiter } : {}),
    ...(bus.muted !== undefined ? { muted: bus.muted } : {}),
  };
}

function normalizeTransition(transition: TimelineTransition): TimelineTransition {
  return {
    kind: transition.kind,
    duration: normalizeTime(transition.duration),
    ...(transition.easing !== undefined ? { easing: normalizeEasing(transition.easing) } : {}),
    ...(transition.direction !== undefined ? { direction: transition.direction } : {}),
  };
}

function normalizeKeyframe(keyframe: Keyframe): Keyframe {
  return {
    time: normalizeTime(keyframe.time),
    value: keyframe.value,
    ...(keyframe.easing !== undefined ? { easing: normalizeEasing(keyframe.easing) } : {}),
  };
}

function normalizeCurve(curve: AnimationCurve): AnimationCurve {
  return { property: curve.property, keyframes: curve.keyframes.map(normalizeKeyframe) };
}

function normalizeEffect(effect: TimelineClipEffect): TimelineClipEffect {
  return {
    id: effect.id,
    effectId: effect.effectId,
    ...(effect.enabled !== undefined ? { enabled: effect.enabled } : {}),
    ...(effect.params !== undefined ? { params: { ...effect.params } } : {}),
  };
}

/** 速度曲线控制点：固定字段顺序并丢弃未知字段；没有曲线时不写 timeMap，旧文档逐字节不变。 */
function normalizeTimeMap(points: readonly TimelineTimeMapPoint[]): TimelineTimeMapPoint[] {
  return points.map(point => ({ atTicks: point.atTicks, sourceTicks: point.sourceTicks }));
}

function normalizeClip(clip: TimelineClip): TimelineClip {
  return {
    id: clip.id,
    ...(clip.name !== undefined ? { name: clip.name } : {}),
    ...(clip.text !== undefined ? { text: clip.text } : {}),
    ...(clip.textStyle !== undefined ? { textStyle: normalizeSubtitleStyle(clip.textStyle) } : {}),
    ...(clip.followsClipId !== undefined && clip.followsClipId !== "" ? { followsClipId: clip.followsClipId } : {}),
    ...(clip.followsClipId !== undefined && clip.followOffsetTicks !== undefined && clip.followOffsetTicks !== 0
      ? { followOffsetTicks: clip.followOffsetTicks }
      : {}),
    assetRef: normalizeAssetRef(clip.assetRef),
    start: normalizeTime(clip.start),
    duration: normalizeTime(clip.duration),
    trimIn: normalizeTime(clip.trimIn),
    trimOut: normalizeTime(clip.trimOut),
    ...(clip.speed !== undefined && clip.speed !== 1 ? { speed: clip.speed } : {}),
    ...(clip.reverse === true ? { reverse: true } : {}),
    ...(clip.freeze === true ? { freeze: true } : {}),
    ...(clip.timeMap !== undefined ? { timeMap: normalizeTimeMap(clip.timeMap) } : {}),
    ...(clip.transform !== undefined ? { transform: normalizeTransform(clip.transform) } : {}),
    ...(clip.volume !== undefined ? { volume: clip.volume } : {}),
    ...(clip.audioFade !== undefined ? { audioFade: normalizeAudioFade(clip.audioFade) } : {}),
    ...(clip.transition !== undefined ? { transition: normalizeTransition(clip.transition) } : {}),
    ...(clip.animations !== undefined ? { animations: clip.animations.map(normalizeCurve) } : {}),
    ...(clip.effects !== undefined ? { effects: clip.effects.map(normalizeEffect) } : {}),
    ...(clip.enabled !== undefined ? { enabled: clip.enabled } : {}),
    ...(clip.metadata !== undefined ? { metadata: { ...clip.metadata } } : {}),
  };
}

/** 自动闪避归一化：固定字段顺序并丢弃未知字段；没有 ducking 的旧文档不写该字段。 */
function normalizeDucking(ducking: TimelineDucking): TimelineDucking {
  return {
    triggerTrackId: ducking.triggerTrackId,
    ...(ducking.amountDb !== undefined ? { amountDb: ducking.amountDb } : {}),
    ...(ducking.thresholdDb !== undefined ? { thresholdDb: ducking.thresholdDb } : {}),
    ...(ducking.ratio !== undefined ? { ratio: ducking.ratio } : {}),
    ...(ducking.attackMs !== undefined ? { attackMs: ducking.attackMs } : {}),
    ...(ducking.releaseMs !== undefined ? { releaseMs: ducking.releaseMs } : {}),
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
    ...(track.solo !== undefined ? { solo: track.solo } : {}),
    ...(track.ducking !== undefined ? { ducking: normalizeDucking(track.ducking) } : {}),
    ...(track.pan !== undefined ? { pan: track.pan } : {}),
    ...(track.limiter !== undefined && Object.keys(track.limiter).length
      ? { limiter: normalizeAudioLimiter(track.limiter) }
      : {}),
    ...(track.busId !== undefined ? { busId: track.busId } : {}),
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
 * 标记归一化：按 tick 升序、同 tick 按 id 排序；颜色统一小写，丢弃未知字段。
 * 旧文档没有 markers 时不会写入该字段，序列化结果逐字节不变。
 */
function normalizeMarker(marker: TimelineMarker): TimelineMarker {
  return {
    id: marker.id,
    ticks: normalizeTime(marker.ticks),
    ...(marker.label !== undefined ? { label: marker.label } : {}),
    ...(marker.color !== undefined ? { color: marker.color.toLowerCase() } : {}),
  };
}

/**
 * 接缝转场归一化：固定字段顺序并丢弃未知字段。
 * 旧文档没有 seamTransitions 时不会写入该字段，序列化结果逐字节不变。
 */
function normalizeSeamTransition(seam: TimelineSeamTransition): TimelineSeamTransition {
  return {
    id: seam.id,
    leftClipId: seam.leftClipId,
    rightClipId: seam.rightClipId,
    kind: seam.kind,
    duration: normalizeTime(seam.duration),
    ...(seam.alignment !== undefined ? { alignment: seam.alignment } : {}),
    ...(seam.easing !== undefined ? { easing: normalizeEasing(seam.easing) } : {}),
    ...(seam.direction !== undefined ? { direction: seam.direction } : {}),
  };
}

function normalizeMulticamAngle(angle: TimelineMulticamAngle): TimelineMulticamAngle {
  return {
    clipId: angle.clipId,
    ...(angle.label !== undefined ? { label: angle.label } : {}),
  };
}

/** 多机位组归一化：固定字段顺序并丢弃未知字段；没有组时不写该字段，旧文档逐字节不变。 */
function normalizeMulticamGroup(group: TimelineMulticamGroup): TimelineMulticamGroup {
  return {
    id: group.id,
    ...(group.name !== undefined ? { name: group.name } : {}),
    angles: group.angles.map(normalizeMulticamAngle),
  };
}

/** 切换点归一化：按 atTicks 升序，角度序号 0 不写（缺省即 0）。 */
function normalizeMulticamSwitches(entry: TimelineMulticamSwitches): TimelineMulticamSwitches {
  const switches = [...entry.switches].sort((left, right) => left.atTicks - right.atTicks);
  return {
    groupId: entry.groupId,
    switches: switches.map(point => ({
      atTicks: point.atTicks,
      ...(point.angleIndex !== undefined && point.angleIndex !== 0 ? { angleIndex: point.angleIndex } : {}),
    })),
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
  const masterAudio = valid.masterAudio ? normalizeMasterAudio(valid.masterAudio) : undefined;
  return {
    version: TIMELINE_SCHEMA_VERSION,
    id: valid.id,
    ...(valid.name !== undefined ? { name: valid.name } : {}),
    timebase: valid.timebase,
    fps: { numerator: valid.fps.numerator, denominator: valid.fps.denominator },
    tracks: valid.tracks.map(normalizeTrack),
    ...(valid.subtitleStyle !== undefined ? { subtitleStyle: normalizeSubtitleStyle(valid.subtitleStyle) } : {}),
    ...(valid.markers?.length ? { markers: sortTimelineMarkers(valid.markers.map(normalizeMarker)) } : {}),
    ...(valid.seamTransitions?.length ? { seamTransitions: valid.seamTransitions.map(normalizeSeamTransition) } : {}),
    ...(valid.multicamGroups?.length ? { multicamGroups: valid.multicamGroups.map(normalizeMulticamGroup) } : {}),
    ...(valid.multicamSwitches?.length ? { multicamSwitches: valid.multicamSwitches.map(normalizeMulticamSwitches) } : {}),
    ...(masterAudio && Object.keys(masterAudio).length ? { masterAudio } : {}),
    ...(valid.audioBuses?.length ? { audioBuses: valid.audioBuses.map(normalizeAudioBus) } : {}),
    ...(valid.masterEffects?.length ? { masterEffects: valid.masterEffects.map(normalizeEffect) } : {}),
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

// ACT: 工程交换统一从这里导出：FCPXML/OTIO/剪映共用同一份序列化与回读，不新增同义入口。
export { exportExchange, importExchange, roundTripExchange } from "./exchangeFormat.ts";
export { assertIntervalsValid, isOnFrameBoundary, splitClipAtFrame, undoSplit } from "./fcpxmlEdit.ts";
export { exportMlt, importMlt, roundTripMlt } from "./mltExchange.ts";
export type { MltDocument, MltProject } from "./mltExchange.ts";
export type { ExchangeDocument, ExchangeFormatKind, ExchangeTimeline, ExchangeLoss } from "./exchangeFormat.ts";
