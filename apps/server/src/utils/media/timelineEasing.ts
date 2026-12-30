// 缓动 → FFmpeg 表达式的数值与近似口径。
//
// ACT: FFmpeg 滤镜表达式没有循环与求根，无法反解三次贝塞尔，因此用分段线性近似：
// 先按参数 t 均匀取 16 段，再对中点误差最大的段自适应细分到最多 32 段（误差阈值 0.002）。
// ACT: 可接受的精度取舍是常规曲线（如 (0.42,0,0.58,1)）最大进度误差约 0.002，
// 极端过冲被夹回 0..1 后最多约 0.013（整段动画幅度的 1.3%），差异只在过渡中段可见。
import type { TimelineBezierEasing } from "@easyvideogen/node-shared/timeline";

/** 表达式里的数值只允许来自数值与固定枚举：固定 6 位小数并去掉尾零。 */
export function expressionNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 1e6) / 1e6;
  if (rounded === 0) return "0";
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

/** 分段线性近似的初始段数、上限与细分误差阈值。 */
const bezierInitialSegments = 16;
const bezierMaxSegments = 32;
const bezierTolerance = 0.002;

/** 分段线性近似的一个采样点；progress 与 value 都在 0..1。 */
export interface BezierEasingSample {
  progress: number;
  value: number;
}

interface BezierEasingNode extends BezierEasingSample {
  /** 三次贝塞尔参数 t，自适应细分用它取中点。 */
  parameter: number;
}

/** 三次贝塞尔单轴坐标；端点固定为 0 与 1。 */
function bezierCoordinate(parameter: number, first: number, second: number): number {
  const inverse = 1 - parameter;
  return 3 * inverse * inverse * parameter * first + 3 * inverse * parameter * parameter * second + parameter * parameter * parameter;
}

function bezierEasingNode(easing: TimelineBezierEasing, parameter: number): BezierEasingNode {
  return {
    parameter,
    progress: bezierCoordinate(parameter, easing.x1, easing.x2),
    // ACT: 与 evaluateEasing 同口径，y 的过冲/回弹在求值末尾夹回 0..1。
    value: Math.min(1, Math.max(0, bezierCoordinate(parameter, easing.y1, easing.y2))),
  };
}

function interpolateValue(from: BezierEasingSample, to: BezierEasingSample, progress: number): number {
  const span = to.progress - from.progress;
  if (span <= 1e-9) return from.value;
  return from.value + (to.value - from.value) * ((progress - from.progress) / span);
}

/** 自适应分段线性近似：返回按 progress 严格递增的采样点。 */
export function bezierEasingSamples(easing: TimelineBezierEasing): BezierEasingSample[] {
  const nodes: BezierEasingNode[] = [];
  for (let index = 0; index <= bezierInitialSegments; index += 1) {
    nodes.push(bezierEasingNode(easing, index / bezierInitialSegments));
  }
  while (nodes.length - 1 < bezierMaxSegments) {
    let target = -1;
    let targetError = bezierTolerance;
    for (let index = 0; index < nodes.length - 1; index += 1) {
      const from = nodes[index]!;
      const to = nodes[index + 1]!;
      const middle = bezierEasingNode(easing, (from.parameter + to.parameter) / 2);
      const error = Math.abs(middle.value - interpolateValue(from, to, middle.progress));
      if (error > targetError) {
        target = index;
        targetError = error;
      }
    }
    if (target < 0) break;
    const from = nodes[target]!;
    const to = nodes[target + 1]!;
    nodes.splice(target + 1, 0, bezierEasingNode(easing, (from.parameter + to.parameter) / 2));
  }
  return nodes.map(({ progress, value }) => ({ progress, value }));
}

/** 在已有采样点上求值；测试与表达式生成共用同一份近似数据。 */
export function evaluateBezierEasingSamples(samples: readonly BezierEasingSample[], progress: number): number {
  const target = Math.min(1, Math.max(0, Number.isFinite(progress) ? progress : 0));
  for (let index = 0; index < samples.length - 1; index += 1) {
    const from = samples[index]!;
    const to = samples[index + 1]!;
    if (target <= to.progress) return interpolateValue(from, to, target);
  }
  return samples[samples.length - 1]?.value ?? 0;
}

/** 贝塞尔缓动的分段线性近似求值；与预览的 evaluateEasing 共用同一控制点。 */
export function evaluateBezierEasingApproximation(easing: TimelineBezierEasing, progress: number): number {
  return evaluateBezierEasingSamples(bezierEasingSamples(easing), progress);
}

/**
 * 生成贝塞尔缓动的 FFmpeg 表达式：progress 落在 [p_i, p_(i+1)) 时按采样点线性插值，
 * 逐层嵌套 if(lt(...)) 与 buildAnimationExpression 的区间判定同口径。
 */
export function bezierEasingExpression(easing: TimelineBezierEasing, progress: string): string {
  const samples = bezierEasingSamples(easing);
  const value = `(${progress})`;
  let expression = expressionNumber(samples[samples.length - 1]!.value);
  for (let index = samples.length - 2; index >= 0; index -= 1) {
    const from = samples[index]!;
    const to = samples[index + 1]!;
    const segment = `${expressionNumber(from.value)}+${expressionNumber((to.value - from.value) / Math.max(1e-9, to.progress - from.progress))}*((${value})-${expressionNumber(from.progress)})`;
    expression = `if(lt(${value},${expressionNumber(to.progress)}),${segment},${expression})`;
  }
  return expression;
}
