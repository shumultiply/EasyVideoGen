/**
 * 数值交付合同：把 probe 与全解码证据送进同一份最终判定，逐字段标出不符项。
 * ACT: 合同缺省字段不新增要求；只有显式声明的规格才判定。
 */
export type NumericContract = {
  width?: number;
  height?: number;
  fps?: number;
  minDurationSeconds?: number;
  maxDurationSeconds?: number;
  requireAudio?: boolean;
};

export type ProbeEvidence = { width?: number; height?: number; fps?: number; durationSeconds?: number; hasAudio?: boolean };
export type DecodeEvidence = { ok: boolean; detail?: string; silentAudio?: boolean };

export type FieldVerdict = { field: string; ok: boolean; expected?: unknown; actual?: unknown };

export type NumericDeliveryResult = { ok: boolean; fields: FieldVerdict[] };

export function validateNumericDelivery(input: { contract: NumericContract; probe: ProbeEvidence; decode?: DecodeEvidence }): NumericDeliveryResult {
  const fields: FieldVerdict[] = [];
  const { contract, probe } = input;
  if (contract.width !== undefined) fields.push({ field: "width", ok: probe.width === contract.width, expected: contract.width, actual: probe.width });
  if (contract.height !== undefined) fields.push({ field: "height", ok: probe.height === contract.height, expected: contract.height, actual: probe.height });
  if (contract.fps !== undefined) {
    // 30fps 允许 29.97 抖动，按 0.05 容差比较。
    fields.push({ field: "fps", ok: probe.fps !== undefined && Math.abs(probe.fps - contract.fps) <= 0.05, expected: contract.fps, actual: probe.fps });
  }
  if (contract.minDurationSeconds !== undefined) {
    fields.push({ field: "minDurationSeconds", ok: (probe.durationSeconds ?? 0) >= contract.minDurationSeconds, expected: contract.minDurationSeconds, actual: probe.durationSeconds });
  }
  if (contract.maxDurationSeconds !== undefined) {
    fields.push({ field: "maxDurationSeconds", ok: (probe.durationSeconds ?? Number.POSITIVE_INFINITY) <= contract.maxDurationSeconds, expected: contract.maxDurationSeconds, actual: probe.durationSeconds });
  }
  if (contract.requireAudio !== undefined) {
    fields.push({ field: "hasAudio", ok: (probe.hasAudio ?? false) === contract.requireAudio, expected: contract.requireAudio, actual: probe.hasAudio });
  }
  // 全解码失败本身就是不符项。
  if (input.decode) {
    fields.push({ field: "decode", ok: input.decode.ok, expected: "完整解码", actual: input.decode.ok ? "通过" : input.decode.detail ?? "失败" });
    if (input.decode.silentAudio !== undefined) {
      fields.push({ field: "audioNotSilent", ok: !input.decode.silentAudio, expected: "有声", actual: input.decode.silentAudio ? "全静音" : "有声" });
    }
  }
  return { ok: fields.every(field => field.ok), fields };
}
