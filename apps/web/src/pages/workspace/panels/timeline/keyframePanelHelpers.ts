/**
 * 关键帧编辑器的纯辅助函数：属性元数据、静态值回退、时间换算与输入校验。
 * 组件只负责渲染控件并 emit 命令；真正的时间轴改动由父级按命令名应用。
 */

import {
  sampleClipProperty,
  type AnimationProperty,
  type PropertyKeyframes,
  type Timeline,
  type TimelineClip,
} from "@easyvideogen/node-shared/timeline";

/** 属性声明顺序与 nodeShared 的 listKeyframes 排序一致。 */
export const animationProperties: readonly AnimationProperty[] = [
  "position.x",
  "position.y",
  "scale.x",
  "scale.y",
  "rotation",
  "opacity",
  "volume",
];

export const propertyLabels: Record<AnimationProperty, string> = {
  "position.x": "位置 X",
  "position.y": "位置 Y",
  "scale.x": "缩放 X",
  "scale.y": "缩放 Y",
  rotation: "旋转（度）",
  opacity: "不透明度",
  volume: "音量",
};

/** 输入控件范围与小数位；与契约的取值约束保持一致。 */
export interface PropertyFieldConfig {
  /** 最小值；未给出表示不限制。 */
  min?: number;
  /** 最大值；未给出表示不限制。 */
  max?: number;
  step: number;
  precision: number;
}

export const propertyFields: Record<AnimationProperty, PropertyFieldConfig> = {
  "position.x": { step: 0.01, precision: 3 },
  "position.y": { step: 0.01, precision: 3 },
  "scale.x": { min: 0, step: 0.01, precision: 3 },
  "scale.y": { min: 0, step: 0.01, precision: 3 },
  rotation: { step: 1, precision: 1 },
  opacity: { min: 0, max: 1, step: 0.01, precision: 2 },
  volume: { min: 0, step: 0.05, precision: 2 },
};

/**
 * 无动画曲线时属性的实际静态值。
 * sampleClipProperty 无曲线只返回契约缺省值，所以显示“当前采样”时必须回退到片段本身的 transform/volume。
 */
export function staticPropertyValue(clip: TimelineClip, property: AnimationProperty): number {
  switch (property) {
    case "position.x": return clip.transform?.position?.x ?? 0.5;
    case "position.y": return clip.transform?.position?.y ?? 0.5;
    case "scale.x": return clip.transform?.scale?.x ?? 1;
    case "scale.y": return clip.transform?.scale?.y ?? 1;
    case "rotation": return clip.transform?.rotation ?? 0;
    case "opacity": return clip.transform?.opacity ?? 1;
    case "volume": return clip.volume ?? 1;
  }
}

/** 片段是否已有该属性的动画曲线。 */
export function hasAnimationCurve(clip: TimelineClip, property: AnimationProperty): boolean {
  return clip.animations?.some(curve => curve.property === property) ?? false;
}

/** 播放头处用于显示/新增关键帧的初始值：有曲线走采样，无曲线回退静态实际值。 */
export function propertyValueAt(timeline: Timeline, clip: TimelineClip, property: AnimationProperty, localTicks: number): number {
  if (!hasAnimationCurve(clip, property)) return staticPropertyValue(clip, property);
  return sampleClipProperty(timeline, clip.id, property, localTicks);
}

/** 播放头落在片段内时的局部 tick；在片段外或未提供播放头时返回 undefined。 */
export function playheadLocalTicks(clip: TimelineClip, playheadTicks: number | undefined): number | undefined {
  if (playheadTicks === undefined || !Number.isSafeInteger(playheadTicks)) return undefined;
  if (playheadTicks < clip.start.ticks || playheadTicks > clip.start.ticks + clip.duration.ticks) return undefined;
  return playheadTicks - clip.start.ticks;
}

/** 局部 tick → 秒；显示统一保留 3 位小数。 */
export function localTicksToSeconds(ticks: number, timebase: number): number {
  return ticks / timebase;
}

/** 秒 → 局部 tick；落在最近整数 tick 上。 */
export function secondsToLocalTicks(seconds: number, timebase: number): number {
  return Math.round(seconds * timebase);
}

export function formatKeyframeSeconds(atTicks: number, timebase: number): string {
  return (atTicks / timebase).toFixed(3);
}

/** 按属性精度取整，避免采样出的浮点噪声写回关键帧。 */
export function roundPropertyValue(property: AnimationProperty, value: number): number {
  const factor = 10 ** propertyFields[property].precision;
  return Math.round(value * factor) / factor;
}

/** 按属性精度格式化展示值。 */
export function formatPropertyValue(property: AnimationProperty, value: number): string {
  return value.toFixed(propertyFields[property].precision);
}

/** 关键帧时间输入校验；occupiedTicks 为同属性其他关键帧的局部时间。 */
export function keyframeTimeError(
  clip: TimelineClip,
  atTicks: number,
  occupiedTicks: readonly number[],
  timebase: number,
): string | undefined {
  if (!Number.isSafeInteger(atTicks)) return "关键帧时间必须是整数 tick";
  if (atTicks < 0 || atTicks > clip.duration.ticks) {
    return `时间需在 0 到 ${(clip.duration.ticks / timebase).toFixed(3)} 秒之间`;
  }
  if (occupiedTicks.includes(atTicks)) return "该时间已有关键帧，请换一个时间或先删除已有帧";
  return undefined;
}

/** 关键帧值输入校验；区间约束与 nodeShared 的写入校验一致。 */
export function keyframeValueError(property: AnimationProperty, value: number): string | undefined {
  if (!Number.isFinite(value)) return "关键帧值必须是有限数值";
  if (property === "opacity" && (value < 0 || value > 1)) return "不透明度需在 0 到 1 之间";
  if (property === "volume" && value < 0) return "音量不得为负";
  return undefined;
}

export interface PropertyOption {
  property: AnimationProperty;
  label: string;
  keyframeCount: number;
}

/** 属性下拉项：全部属性可选，已有曲线的属性在标签后标出关键帧数量。 */
export function buildPropertyOptions(curves: readonly PropertyKeyframes[]): PropertyOption[] {
  const counts = new Map<AnimationProperty, number>();
  for (const curve of curves) counts.set(curve.property, curve.keyframes.length);
  return animationProperties.map(property => {
    const keyframeCount = counts.get(property) ?? 0;
    return {
      property,
      label: keyframeCount > 0 ? `${propertyLabels[property]}（${keyframeCount}）` : propertyLabels[property],
      keyframeCount,
    };
  });
}
