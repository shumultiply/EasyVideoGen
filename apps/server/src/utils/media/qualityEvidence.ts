import { createHash } from "node:crypto";

/**
 * 质量证据绑定：每项信号都附观测范围与输出散列，换文件旧证据即失效。
 * ACT: 未测（缺滤镜/解码失败）只能是 unknown，不能当成“没有问题”。
 */
export type EvidenceStatus = "ok" | "unknown" | "failed";

export type MetricEvidence<T> = {
  status: EvidenceStatus;
  value?: T;
  /** 观测范围（秒或帧区间）。 */
  observedRange?: { startSeconds: number; endSeconds: number };
  /** 该项证据绑定的输出散列。 */
  outputHash: string;
  detail?: string;
};

export type DeliveryMetrics = {
  duplicateFrames?: MetricEvidence<{ duplicateSamples: number; ratio: number; longestRun: number }>;
  seams?: MetricEvidence<{ count: number }>;
  silence?: MetricEvidence<{ segments: { startSeconds: number; endSeconds: number }[]; totalSeconds: number }>;
  lufs?: MetricEvidence<number>;
  lra?: MetricEvidence<number>;
  truePeakDbfs?: MetricEvidence<number>;
};

export function outputHashOf(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 缺滤镜或未采集：明确 unknown 并保留原因。 */
export function unknownMetric<T>(outputHash: string, detail: string): MetricEvidence<T> {
  return { status: "unknown", outputHash, detail };
}

/** 从原始信号投影成带范围与散列的证据。 */
export function bindQualityEvidence(input: {
  outputHash: string;
  durationSeconds: number;
  duplicateFrames?: { status: EvidenceStatus; duplicateSamples: number; ratio: number; longestRun: number; detail?: string };
  silence?: { status: EvidenceStatus; segments: { startSeconds: number; endSeconds: number }[]; totalSeconds: number; detail?: string };
  seams?: { status: EvidenceStatus; count: number };
  filters?: { loudness: boolean; lra: boolean; truePeak: boolean };
  loudness?: { lufs?: number; lra?: number; truePeakDbfs?: number };
}): DeliveryMetrics {
  const fullRange = { startSeconds: 0, endSeconds: input.durationSeconds };
  const metrics: DeliveryMetrics = {};
  if (input.duplicateFrames) {
    metrics.duplicateFrames = {
      status: input.duplicateFrames.status,
      value: { duplicateSamples: input.duplicateFrames.duplicateSamples, ratio: input.duplicateFrames.ratio, longestRun: input.duplicateFrames.longestRun },
      observedRange: fullRange,
      outputHash: input.outputHash,
      ...(input.duplicateFrames.detail ? { detail: input.duplicateFrames.detail } : {}),
    };
  }
  if (input.seams) {
    metrics.seams = { status: input.seams.status, value: { count: input.seams.count }, observedRange: fullRange, outputHash: input.outputHash };
  }
  if (input.silence) {
    metrics.silence = {
      status: input.silence.status,
      value: { segments: input.silence.segments.map(segment => ({ ...segment })), totalSeconds: input.silence.totalSeconds },
      // ACT: 静音证据的范围取实际检测到的整段区间。
      observedRange: input.silence.segments.length
        ? { startSeconds: Math.min(...input.silence.segments.map(segment => segment.startSeconds)), endSeconds: Math.max(...input.silence.segments.map(segment => segment.endSeconds)) }
        : fullRange,
      outputHash: input.outputHash,
      ...(input.silence.detail ? { detail: input.silence.detail } : {}),
    };
  }
  const filters = input.filters ?? { loudness: true, lra: true, truePeak: true };
  const loudness = input.loudness ?? {};
  metrics.lufs = filters.loudness && loudness.lufs !== undefined
    ? { status: "ok", value: loudness.lufs, observedRange: fullRange, outputHash: input.outputHash }
    : unknownMetric<number>(input.outputHash, filters.loudness ? "响度未实测" : "当前 FFmpeg 缺少响度滤镜（ebur128）");
  metrics.lra = filters.lra && loudness.lra !== undefined
    ? { status: "ok", value: loudness.lra, observedRange: fullRange, outputHash: input.outputHash }
    : unknownMetric<number>(input.outputHash, filters.lra ? "LRA 未实测" : "当前 FFmpeg 缺少 LRA 滤镜");
  metrics.truePeakDbfs = filters.truePeak && loudness.truePeakDbfs !== undefined
    ? { status: "ok", value: loudness.truePeakDbfs, observedRange: fullRange, outputHash: input.outputHash }
    : unknownMetric<number>(input.outputHash, filters.truePeak ? "真峰值未实测" : "当前 FFmpeg 缺少真峰值滤镜");
  return metrics;
}

/** 证据是否仍适用于该输出：散列不同即失效。 */
export function evidenceStillValid(evidence: MetricEvidence<unknown> | undefined, outputHash: string) {
  return evidence !== undefined && evidence.outputHash === outputHash;
}

/** 换文件后旧证据全部失效。 */
export function invalidateEvidenceOnOutputChange(metrics: DeliveryMetrics, nextOutputHash: string) {
  const entries = Object.entries(metrics) as [keyof DeliveryMetrics, MetricEvidence<unknown> | undefined][];
  const stale = entries.filter(([, evidence]) => evidence && !evidenceStillValid(evidence, nextOutputHash)).map(([key]) => key);
  return { stale, allValid: stale.length === 0 };
}
