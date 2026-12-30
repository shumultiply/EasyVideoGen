import { createHash } from "node:crypto";

/**
 * 编辑前质检 preflight 与回执：观测量绑定输入/输出 SHA-256，异常定位到区间。
 * ACT: 同一计划执行两次回执一致且不新增产物；换输出字节后旧证据不能通过。
 */
export type QualityThresholds = { maxDuplicateRatio: number; maxSilenceSeconds: number; requireAudio: boolean };

export type QualityObservation = {
  field: string;
  value: number | string | boolean;
  /** 异常区间（秒）；正常项缺省。 */
  anomalyRange?: { startSeconds: number; endSeconds: number };
};

export type QualityPreflightInput = {
  planHash: string;
  outputBytes: Uint8Array;
  inputHashes: readonly string[];
  thresholds: QualityThresholds;
  measurements: {
    duplicateRatio?: number;
    longestSilenceSeconds?: number;
    hasAudio?: boolean;
    durationSeconds?: number;
  };
};

export type QualityPreflightReceipt = {
  receiptId: string;
  planHash: string;
  outputHash: string;
  inputHashes: string[];
  thresholds: QualityThresholds;
  observations: QualityObservation[];
  verdict: "pass" | "blocked";
  artifactWrites: 0;
};

export function sha256Hex(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function receiptIdOf(input: QualityPreflightInput, outputHash: string) {
  return createHash("sha256").update(JSON.stringify({ planHash: input.planHash, outputHash, inputHashes: input.inputHashes, thresholds: input.thresholds })).digest("hex");
}

/** 编辑前 preflight：只读测量 + 阈值判定，不写任何产物。 */
export const buildQualityPreflight = inspectQualityPreflight;

export function inspectQualityPreflight(input: QualityPreflightInput): QualityPreflightReceipt {
  const outputHash = sha256Hex(input.outputBytes);
  const observations: QualityObservation[] = [];
  const { measurements, thresholds } = input;
  if (measurements.duplicateRatio !== undefined) {
    const over = measurements.duplicateRatio > thresholds.maxDuplicateRatio;
    observations.push({
      field: "duplicateRatio",
      value: measurements.duplicateRatio,
      // ACT: 异常定位到观测区间（整片），便于审片表跳转。
      ...(over ? { anomalyRange: { startSeconds: 0, endSeconds: measurements.durationSeconds ?? 0 } } : {}),
    });
  }
  if (measurements.longestSilenceSeconds !== undefined) {
    const over = measurements.longestSilenceSeconds > thresholds.maxSilenceSeconds;
    observations.push({
      field: "longestSilenceSeconds",
      value: measurements.longestSilenceSeconds,
      ...(over ? { anomalyRange: { startSeconds: 0, endSeconds: measurements.longestSilenceSeconds } } : {}),
    });
  }
  if (thresholds.requireAudio) {
    const hasAudio = measurements.hasAudio === true;
    observations.push({ field: "hasAudio", value: hasAudio, ...(hasAudio ? {} : { anomalyRange: { startSeconds: 0, endSeconds: measurements.durationSeconds ?? 0 } }) });
  }
  const blocked = observations.some(observation => {
    if (observation.field === "duplicateRatio") return Number(observation.value) > thresholds.maxDuplicateRatio;
    if (observation.field === "longestSilenceSeconds") return Number(observation.value) > thresholds.maxSilenceSeconds;
    if (observation.field === "hasAudio") return observation.value !== true;
    return false;
  });
  return {
    receiptId: receiptIdOf(input, outputHash),
    planHash: input.planHash,
    outputHash,
    inputHashes: [...input.inputHashes],
    thresholds: { ...input.thresholds },
    observations,
    verdict: blocked ? "blocked" : "pass",
    artifactWrites: 0,
  };
}

export type ReplayResult = { replayed: true; sameReceipt: boolean; artifactsCreated: 0; receipt: QualityPreflightReceipt };

/** 重放同一操作：回执一致且不新增产物。 */
export function replayQualityPreflight(previous: QualityPreflightReceipt, input: QualityPreflightInput): ReplayResult {
  const next = inspectQualityPreflight(input);
  return { replayed: true, sameReceipt: next.receiptId === previous.receiptId && next.outputHash === previous.outputHash, artifactsCreated: 0, receipt: next };
}

/** 换输出字节后旧证据失效。 */
export function qualityEvidenceStillValid(receipt: QualityPreflightReceipt, outputBytes: Uint8Array) {
  return receipt.outputHash === sha256Hex(outputBytes);
}

/** 审片表：异常区间逐条列出，独立阈值可复核。 */
export function qualityReviewSheet(receipt: QualityPreflightReceipt) {
  return receipt.observations
    .filter(observation => observation.anomalyRange)
    .map((observation, index) => ({
      index: index + 1,
      field: observation.field,
      range: observation.anomalyRange!,
      threshold: observation.field === "duplicateRatio" ? receipt.thresholds.maxDuplicateRatio : observation.field === "longestSilenceSeconds" ? receipt.thresholds.maxSilenceSeconds : "requireAudio",
    }));
}
