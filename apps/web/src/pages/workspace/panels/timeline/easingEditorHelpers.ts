/**
 * 缓动编辑器的纯辅助函数：内置枚举与自定义贝塞尔的互转、控制点校验与曲线采样。
 * 关键帧、片段转场与接缝转场共用这一份口径，避免三处下拉各写一套。
 */

import {
  bezierEasingBounds,
  easingKinds,
  isTimelineBezierEasing,
  normalizeEasing,
  type Easing,
  type TimelineBezierEasing,
  type TimelineEasing,
  type TimelineSeamTransitionKind,
  type TimelineTransitionKind,
} from "@easyvideogen/node-shared/timeline";

/** 可选缓动：内置枚举或自定义贝塞尔。 */
export type EasingKindChoice = Easing | "bezier";

/** 下拉清单：内置枚举沿用 nodeShared 的顺序，自定义贝塞尔排在最后。 */
export const easingKindChoices: readonly EasingKindChoice[] = [...easingKinds, "bezier"];

export const easingKindLabels: Record<EasingKindChoice, string> = {
  linear: "线性",
  easeIn: "缓入",
  easeOut: "缓出",
  easeInOut: "缓入缓出",
  step: "阶跃",
  bezier: "自定义贝塞尔",
};

/** 默认自定义曲线：缓入缓出手感，切换后不至于是一条直线。 */
export const defaultBezierEasing: TimelineBezierEasing = { type: "bezier", x1: 0.42, y1: 0, x2: 0.58, y2: 1 };

export interface BezierControlPoints {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 当前缓动属于哪一档；未设置按线性显示。 */
export function easingKindOf(easing: TimelineEasing | undefined): EasingKindChoice {
  if (easing === undefined) return "linear";
  return typeof easing === "object" ? "bezier" : easing;
}

/** 编辑器里的控制点：非贝塞尔缓动回退默认曲线，切到自定义时不出现空输入框。 */
export function bezierOf(easing: TimelineEasing | undefined): TimelineBezierEasing {
  if (easing !== undefined && isTimelineBezierEasing(easing)) {
    const normalized = normalizeEasing(easing);
    if (typeof normalized === "object") return normalized;
  }
  return { ...defaultBezierEasing };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** 控制点夹取到允许区间；输入框已带区间，这里兜住键入、粘贴与旧数据。 */
export function clampBezierControl(points: BezierControlPoints): TimelineBezierEasing {
  return {
    type: "bezier",
    x1: clamp(points.x1, bezierEasingBounds.xMin, bezierEasingBounds.xMax),
    y1: clamp(points.y1, bezierEasingBounds.yMin, bezierEasingBounds.yMax),
    x2: clamp(points.x2, bezierEasingBounds.xMin, bezierEasingBounds.xMax),
    y2: clamp(points.y2, bezierEasingBounds.yMin, bezierEasingBounds.yMax),
  };
}

/** 只改一个控制点，其余沿用当前曲线。 */
export function withBezierControl(
  easing: TimelineEasing | undefined,
  key: keyof BezierControlPoints,
  value: number,
): TimelineBezierEasing {
  return clampBezierControl({ ...bezierOf(easing), [key]: value });
}

/** 控制点校验：返回中文原因，undefined 表示可以提交。 */
export function bezierControlError(points: BezierControlPoints): string | undefined {
  for (const key of ["x1", "y1", "x2", "y2"] as const) {
    if (!Number.isFinite(points[key])) return `控制点 ${key.toUpperCase()} 必须是数值`;
  }
  for (const key of ["x1", "x2"] as const) {
    if (points[key] < bezierEasingBounds.xMin || points[key] > bezierEasingBounds.xMax) {
      return `控制点 ${key.toUpperCase()} 需在 ${bezierEasingBounds.xMin} 到 ${bezierEasingBounds.xMax} 之间，横向越界会让时间不再单调`;
    }
  }
  for (const key of ["y1", "y2"] as const) {
    if (points[key] < bezierEasingBounds.yMin || points[key] > bezierEasingBounds.yMax) {
      return `控制点 ${key.toUpperCase()} 需在 ${bezierEasingBounds.yMin} 到 ${bezierEasingBounds.yMax} 之间，纵向越界会画出超出画面的过冲`;
    }
  }
  return undefined;
}

/** 缓动是否等价；用于避免没有改动也提交一次撤销记录。 */
export function sameEasing(left: TimelineEasing | undefined, right: TimelineEasing | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  if (typeof left === "string" || typeof right === "string") return false;
  if (!isTimelineBezierEasing(left) || !isTimelineBezierEasing(right)) return false;
  const a = bezierOf(left);
  const b = bezierOf(right);
  return a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2;
}

/** 三次贝塞尔单轴求值；端点固定 0/1。 */
function bezierAxis(t: number, first: number, second: number): number {
  const inverse = 1 - t;
  return 3 * inverse * inverse * t * first + 3 * inverse * t * t * second + t * t * t;
}

export interface EasingCurvePoint {
  x: number;
  y: number;
}

/** 曲线采样：按参数 t 等分 samples 段，返回 samples + 1 个点；y 不夹取，过冲/回弹要能看见。 */
export function sampleBezierCurve(points: BezierControlPoints, samples = 32): EasingCurvePoint[] {
  const count = Math.max(1, Math.floor(samples));
  const normalized = clampBezierControl(points);
  return Array.from({ length: count + 1 }, (_, index) => {
    const t = index / count;
    return {
      x: bezierAxis(t, normalized.x1, normalized.x2),
      y: bezierAxis(t, normalized.y1, normalized.y2),
    };
  });
}

/**
 * SVG path：坐标系 x 0..1、y -1..2 映射到 viewBox "0 0 1 3"（y 轴向下翻转），
 * 过冲段会画出 0..1 之外，用户能直接看到回弹幅度。
 */
export function bezierCurvePath(points: BezierControlPoints, samples = 32): string {
  return sampleBezierCurve(points, samples)
    .map((point, index) => {
      const x = point.x.toFixed(4);
      const y = (bezierEasingBounds.yMax - point.y).toFixed(4);
      return `${index === 0 ? "M" : "L"}${x} ${y}`;
    })
    .join(" ");
}

/** 转场缓动缺省：淡入淡出/叠化用 easeInOut，滑入/擦除用 linear；与预览、导出一致。 */
export function defaultTransitionEasing(kind: TimelineTransitionKind): Easing {
  return kind === "fade" || kind === "crossfade" || kind === "dipToBlack" ? "easeInOut" : "linear";
}

/** 接缝转场缓动缺省：交叉溶解用 easeInOut，擦除/滑动用 linear；与预览、导出一致。 */
export function defaultSeamEasing(kind: TimelineSeamTransitionKind): Easing {
  return kind === "crossDissolve" ? "easeInOut" : "linear";
}
