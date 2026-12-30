import { cloneTimeline, finalizeTimelineDraft, locateClip } from "./ops.ts";
import {
  compareMediaTime,
  createMediaTime,
  easingKinds,
  evaluateAnimationCurve,
  isValidEasing,
  type AnimationCurve,
  type AnimationProperty,
  type Timeline,
  type TimelineClip,
  type TimelineEasing,
  type TimelineTrack,
} from "./types.ts";

/**
 * 关键帧编辑纯函数。
 *
 * 写入口与 ops.ts 一致：克隆 → 修改 → finalizeTimelineDraft（重算派生 duration + 契约校验）→ 返回新时间轴。
 * 入参 timeline 不被修改；拒绝时抛带中文原因的 Error，原时间轴保持可用。
 * 时间参数统一是相对 clip.start 的局部 tick。
 */

/** 属性通道的声明顺序，列表接口按它稳定排序。 */
const animationProperties: readonly AnimationProperty[] = [
  "position.x",
  "position.y",
  "scale.x",
  "scale.y",
  "rotation",
  "opacity",
  "volume",
];

/** 无动画曲线时各属性的采样值。 */
const propertyDefaults: Record<AnimationProperty, number> = {
  "position.x": 0.5,
  "position.y": 0.5,
  "scale.x": 1,
  "scale.y": 1,
  rotation: 0,
  opacity: 1,
  volume: 1,
};

/** updateKeyframe 的可选变更；未给出的字段保持原值。 */
export interface KeyframePatch {
  value?: number;
  easing?: TimelineEasing;
  /** 新的局部 tick；与 atTicks 相同表示不改时间。 */
  timeTicks?: number;
}

/** 单个关键帧的只读快照。 */
export interface KeyframeSnapshot {
  atTicks: number;
  value: number;
  easing?: TimelineEasing;
}

/** 单条属性的关键帧快照。 */
export interface PropertyKeyframes {
  property: AnimationProperty;
  keyframes: KeyframeSnapshot[];
}

function assertProperty(property: AnimationProperty): void {
  if (!animationProperties.includes(property)) {
    throw new Error(`属性「${property}」不支持关键帧动画，可用：${animationProperties.join("/")}`);
  }
}

function assertEasing(easing: TimelineEasing | undefined): void {
  if (easing !== undefined && !isValidEasing(easing)) {
    throw new Error(`缓动方式不支持，可用：${easingKinds.join("/")}，或自定义 { type: "bezier", x1, y1, x2, y2 }（x 0..1，y -1..2）`);
  }
}

/** 关键帧值必须是有限数；opacity/volume 额外受 validate 的区间约束，提前拒绝以给出明确原因。 */
function assertValue(property: AnimationProperty, value: number): void {
  if (!Number.isFinite(value)) throw new Error("关键帧值必须是有限数值");
  if (property === "opacity" && (value < 0 || value > 1)) throw new Error("opacity 关键帧必须在 0..1");
  if (property === "volume" && value < 0) throw new Error("volume 关键帧不得为负");
}

function assertLocalTicks(ticks: number, clip: TimelineClip, label = "关键帧时间"): void {
  if (!Number.isSafeInteger(ticks)) throw new Error(`${label}必须是整数 tick`);
  if (ticks < 0 || ticks > clip.duration.ticks) {
    throw new Error(`${label}必须在 0 到片段时长的 ${clip.duration.ticks} tick 之间`);
  }
}

function findClip(timeline: Timeline, clipId: string): { track: TimelineTrack; clip: TimelineClip } {
  const found = locateClip(timeline, clipId);
  if (!found) throw new Error("片段不存在，可能已被删除");
  return found;
}

function assertTrackUnlocked(track: TimelineTrack): void {
  if (track.locked) throw new Error(`轨道「${track.name || track.id}」已锁定`);
}

function findCurve(clip: TimelineClip, property: AnimationProperty): AnimationCurve | undefined {
  return clip.animations?.find(curve => curve.property === property);
}

function keyframeIndexAt(curve: AnimationCurve, atTicks: number): number {
  return curve.keyframes.findIndex(keyframe => keyframe.time.ticks === atTicks);
}

/**
 * 写入一个关键帧。
 * 已有同时间关键帧时替换其值与缓动（未给 easing 则保留原缓动），不重复插入；
 * 该属性还没有曲线时新建曲线。结果按时间严格递增。
 */
export function insertKeyframe(
  timeline: Timeline,
  clipId: string,
  property: AnimationProperty,
  atTicks: number,
  value: number,
  easing?: TimelineEasing,
): Timeline {
  assertProperty(property);
  assertValue(property, value);
  assertEasing(easing);
  const draft = cloneTimeline(timeline);
  const { track, clip } = findClip(draft, clipId);
  assertTrackUnlocked(track);
  assertLocalTicks(atTicks, clip);
  const curves = clip.animations ?? (clip.animations = []);
  const curve = curves.find(item => item.property === property);
  const index = curve ? keyframeIndexAt(curve, atTicks) : -1;
  if (curve && index >= 0) {
    const existing = curve.keyframes[index]!;
    existing.value = value;
    if (easing !== undefined) existing.easing = easing;
  } else {
    const keyframe = { time: createMediaTime(atTicks, draft.timebase), value, ...(easing !== undefined ? { easing } : {}) };
    if (curve) {
      curve.keyframes.push(keyframe);
      curve.keyframes.sort((left, right) => compareMediaTime(left.time, right.time));
    } else {
      curves.push({ property, keyframes: [keyframe] });
    }
  }
  return finalizeTimelineDraft(draft);
}

/**
 * 修改指定时间的关键帧：值、缓动、时间任选。
 * 改时间后重新排序；目标时间已被其他关键帧占用时拒绝，避免静默覆盖。
 */
export function updateKeyframe(
  timeline: Timeline,
  clipId: string,
  property: AnimationProperty,
  atTicks: number,
  patch: KeyframePatch,
): Timeline {
  assertProperty(property);
  if (patch.value !== undefined) assertValue(property, patch.value);
  assertEasing(patch.easing);
  const draft = cloneTimeline(timeline);
  const { track, clip } = findClip(draft, clipId);
  assertTrackUnlocked(track);
  assertLocalTicks(atTicks, clip);
  if (patch.timeTicks !== undefined) assertLocalTicks(patch.timeTicks, clip, "目标时间");
  const curve = findCurve(clip, property);
  const index = curve ? keyframeIndexAt(curve, atTicks) : -1;
  if (!curve || index < 0) throw new Error(`属性「${property}」在该时间没有关键帧`);
  const keyframe = curve.keyframes[index]!;
  if (patch.value !== undefined) keyframe.value = patch.value;
  if (patch.easing !== undefined) keyframe.easing = patch.easing;
  if (patch.timeTicks !== undefined && patch.timeTicks !== atTicks) {
    if (keyframeIndexAt(curve, patch.timeTicks) >= 0) {
      throw new Error("目标时间已存在其他关键帧，请先删除或换一个时间");
    }
    keyframe.time = createMediaTime(patch.timeTicks, draft.timebase);
    curve.keyframes.sort((left, right) => compareMediaTime(left.time, right.time));
  }
  return finalizeTimelineDraft(draft);
}

/** 删除指定时间的关键帧；属性曲线因此变空时整条移除。关键帧不存在时拒绝。 */
export function removeKeyframe(timeline: Timeline, clipId: string, property: AnimationProperty, atTicks: number): Timeline {
  assertProperty(property);
  const draft = cloneTimeline(timeline);
  const { track, clip } = findClip(draft, clipId);
  assertTrackUnlocked(track);
  assertLocalTicks(atTicks, clip);
  const curves = clip.animations;
  const curve = findCurve(clip, property);
  const index = curve ? keyframeIndexAt(curve, atTicks) : -1;
  if (!curves || !curve || index < 0) throw new Error(`属性「${property}」在该时间没有关键帧`);
  curve.keyframes.splice(index, 1);
  if (!curve.keyframes.length) {
    curves.splice(curves.indexOf(curve), 1);
    if (!curves.length) delete clip.animations;
  }
  return finalizeTimelineDraft(draft);
}

/** 平移关键帧时间；等价于 updateKeyframe 只改 timeTicks。 */
export function moveKeyframe(
  timeline: Timeline,
  clipId: string,
  property: AnimationProperty,
  fromTicks: number,
  toTicks: number,
): Timeline {
  return updateKeyframe(timeline, clipId, property, fromTicks, { timeTicks: toTicks });
}

/** 列出片段所有关键帧，按属性声明顺序排序；返回快照，不暴露内部对象。 */
export function listKeyframes(timeline: Timeline, clipId: string): PropertyKeyframes[] {
  const { clip } = findClip(timeline, clipId);
  const curves = clip.animations ?? [];
  return curves
    .map(curve => ({
      property: curve.property,
      keyframes: curve.keyframes.map(keyframe => ({
        atTicks: keyframe.time.ticks,
        value: keyframe.value,
        ...(keyframe.easing !== undefined ? { easing: keyframe.easing } : {}),
      })),
    }))
    .sort((left, right) => animationProperties.indexOf(left.property) - animationProperties.indexOf(right.property));
}

/**
 * 采样片段属性在局部时刻的值：有曲线走 evaluateAnimationCurve（曲线首尾之外取端点值），
 * 无曲线返回属性缺省值。
 */
export function sampleClipProperty(
  timeline: Timeline,
  clipId: string,
  property: AnimationProperty,
  localTicks: number,
): number {
  assertProperty(property);
  if (!Number.isSafeInteger(localTicks)) throw new Error("采样时间必须是整数 tick");
  const { clip } = findClip(timeline, clipId);
  const curve = findCurve(clip, property);
  if (!curve) return propertyDefaults[property];
  return evaluateAnimationCurve(curve, createMediaTime(localTicks, timeline.timebase));
}

// ACT: 效果栈按属性关键点取值；关闭效果恢复基线，改单一属性不动其他轨。
export { createEffectStack, effectPixelHash, effectPreview, sampleEffectStack, setEffectEnabled, setEffectKeyframe } from "../effectStack.ts";
