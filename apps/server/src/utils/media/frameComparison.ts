import { createHash } from "node:crypto";

/**
 * 截图与实际导出对比：同一份计划、同一尺寸的两帧应高度接近。
 * ACT: 计划散列不同说明两个入口不是同一次合成，直接判失败；RGB 平均绝对误差给客观阈值。
 */
export type FrameBuffer = {
  width: number;
  height: number;
  /** RGB24 原始像素。 */
  rgb: Uint8Array;
  plan?: unknown;
};

export type FrameComparison = {
  ok: boolean;
  planHashMatched: boolean;
  sizeMatched: boolean;
  meanAbsoluteError: number;
  planHash: string;
  currentPlanHash: string;
  tolerance: number;
};

export const frameComparisonTolerance = 5;

export function planHashOf(plan: unknown) {
  return createHash("sha256").update(JSON.stringify(plan ?? null)).digest("hex");
}

/** 两入口计划比较视图：预览与导出写不同输出目标文件，比较时只把 output 目标归一成占位符。 */
export function comparisonPlanView(plan: unknown): unknown {
  if (!plan || typeof plan !== "object") return plan ?? null;
  const cloned = structuredClone(plan) as { calls?: { method?: string; args?: unknown[] }[] };
  for (const call of cloned.calls ?? []) {
    if (call?.method === "output" && Array.isArray(call.args)) call.args = ["<output>"];
  }
  return cloned;
}

export function compareFrames(preview: FrameBuffer, encoded: FrameBuffer, tolerance = frameComparisonTolerance): FrameComparison {
  const planHash = planHashOf(preview.plan);
  const currentPlanHash = planHashOf(encoded.plan);
  const planHashMatched = planHash === currentPlanHash;
  const sizeMatched = preview.width === encoded.width && preview.height === encoded.height;
  // 尺寸或样本数不一致时给最大误差，避免拿部分像素算出“很像”的假结论。
  const expectedBytes = preview.width * preview.height * 3;
  if (!sizeMatched || preview.rgb.length !== expectedBytes || encoded.rgb.length !== expectedBytes) {
    return { ok: false, planHashMatched, sizeMatched, meanAbsoluteError: Number.POSITIVE_INFINITY, planHash, currentPlanHash, tolerance };
  }
  let sum = 0;
  for (let index = 0; index < expectedBytes; index += 1) sum += Math.abs(preview.rgb[index]! - encoded.rgb[index]!);
  const meanAbsoluteError = sum / expectedBytes;
  return {
    ok: planHashMatched && sizeMatched && meanAbsoluteError <= tolerance,
    planHashMatched,
    sizeMatched,
    meanAbsoluteError,
    planHash,
    currentPlanHash,
    tolerance,
  };
}

/** 对比回执：写入计划散列与实测误差，便于事后复算。 */
export function frameComparisonReceipt(comparison: FrameComparison) {
  return {
    ok: comparison.ok,
    planHash: comparison.planHash,
    encodedPlanHash: comparison.currentPlanHash,
    sizeMatched: comparison.sizeMatched,
    meanAbsoluteError: Number.isFinite(comparison.meanAbsoluteError) ? Number(comparison.meanAbsoluteError.toFixed(3)) : null,
    tolerance: comparison.tolerance,
  };
}

/** 预览/成片抽帧对比记录：缺帧只能是未核验，失败记录带 tick 与时间点便于定位。 */
export type FrameComparisonRecord = {
  ok: boolean;
  status: "passed" | "failed" | "unverified";
  tick: number;
  atSeconds: number;
  tolerance: number;
  planHashMatched?: boolean;
  sizeMatched?: boolean;
  meanAbsoluteError?: number | null;
  planHash?: string;
  encodedPlanHash?: string;
  detail?: string;
};

/** 记录同一计划同一 tick 的预览帧与成片解码帧对比；任一侧缺帧标未核验，不能当成通过。 */
export function compareFramesAtTick(input: {
  tick: number;
  atSeconds: number;
  preview?: FrameBuffer | null;
  encoded?: FrameBuffer | null;
  expectedPlanHash?: string;
  tolerance?: number;
}): FrameComparisonRecord {
  const tolerance = input.tolerance ?? frameComparisonTolerance;
  const base = { tick: input.tick, atSeconds: input.atSeconds, tolerance };
  if (!input.preview || !input.encoded) {
    return {
      ...base,
      ok: false,
      status: "unverified",
      detail: !input.preview && !input.encoded
        ? "预览帧与成片解码帧都缺失，未核验"
        : !input.preview ? "预览帧缺失，未核验" : "成片解码帧缺失，未核验",
    };
  }
  if (input.expectedPlanHash) {
    const previewPlanHash = planHashOf(input.preview.plan);
    if (previewPlanHash !== input.expectedPlanHash) {
      return {
        ...base,
        ok: false,
        status: "failed",
        planHashMatched: false,
        meanAbsoluteError: null,
        planHash: previewPlanHash,
        encodedPlanHash: input.expectedPlanHash,
        detail: "预览帧与成片不是同一份导出计划",
      };
    }
  }
  const comparison = compareFrames(input.preview, input.encoded, tolerance);
  const receipt = frameComparisonReceipt(comparison);
  return {
    ...base,
    ok: comparison.ok,
    status: comparison.ok ? "passed" : "failed",
    planHashMatched: comparison.planHashMatched,
    sizeMatched: comparison.sizeMatched,
    meanAbsoluteError: receipt.meanAbsoluteError,
    planHash: comparison.planHash,
    encodedPlanHash: comparison.currentPlanHash,
  };
}
