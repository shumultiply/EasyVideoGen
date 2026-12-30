/**
 * 抽帧的叶子服务：只放快照与计划输入类型和可纯算参数边界。
 * ACT: 不导入 routes 层，也不导入 utils 聚合入口，避免抽帧逻辑与路由/全局工具互相依赖。
 */
export type FrameRenderSnapshotInput = {
  /** 时间轴快照 revision；抽帧只能基于这一份内容。 */
  timelineRevision: string;
  /** 画布归属；抽帧不能跨画布读片段。 */
  canvasPath: string;
};

export type FrameRenderPlanInput = {
  targetRatio?: string;
  width?: number;
  height?: number;
};

export type FrameRenderRequest = FrameRenderSnapshotInput & FrameRenderPlanInput & {
  atTicks: number;
};

/** 抽帧时间点：非负整数 tick，且不超过时间轴时长。 */
export function resolveFrameRenderTicks(input: { atTicks: number; durationTicks: number }) {
  if (!Number.isSafeInteger(input.atTicks) || input.atTicks < 0) {
    throw Object.assign(new Error("抽帧时间点必须是非负整数 tick"), { status: 400, code: "TIMELINE_FRAME_INVALID" });
  }
  const maxTicks = Math.max(0, input.durationTicks);
  return Math.min(input.atTicks, maxTicks);
}

/** 抽帧秒数：把 tick 换算成秒并容忍末帧边界。 */
export function resolveFrameRenderSeconds(input: { atTicks: number; timebase: number; durationSeconds: number }) {
  if (!Number.isFinite(input.timebase) || input.timebase <= 0) throw Object.assign(new Error("时间基无效"), { status: 400, code: "TIMELINE_FRAME_INVALID" });
  const seconds = input.atTicks / input.timebase;
  return Math.max(0, Math.min(seconds, Math.max(0, input.durationSeconds - 0.001)));
}

/** 抽帧输出路径：固定落在 assets/timeline/frames 下，不接受任意路径。 */
export function frameRenderOutputPath(input: { now: number; token: string }) {
  if (!/^[0-9a-zA-Z-]{1,64}$/.test(input.token)) throw Object.assign(new Error("抽帧输出标识无效"), { status: 400, code: "TIMELINE_FRAME_INVALID" });
  return `assets/timeline/frames/frame-${input.now}-${input.token.slice(0, 8)}.png`;
}
