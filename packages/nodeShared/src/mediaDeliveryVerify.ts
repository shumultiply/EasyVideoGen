import { createHash } from "node:crypto";

/**
 * DeliverySpec 字节级核验：零模型调用，按容器结构与探测值挡住坏片、静音与规格不符。
 * ACT: 截断/半截文件不能按“抽样通过”放过；观测值绑定输入字节与规格散列，异常定位到区间。
 */
export type DeliverySpec = {
  container: "mp4" | "mov";
  minDurationSeconds: number;
  maxDurationSeconds: number;
  width: number;
  height: number;
  requireAudio: boolean;
  /** 全解码证据：只有真正解完整条流才算通过，抽样不能替代。 */
  decode: "full" | "sampled" | "failed";
};

export type DeliveryProbe = { durationSeconds?: number; width?: number; height?: number; hasAudio?: boolean; videoCodec?: string };

export type DeliveryVerifyIssue = {
  code: "containerMissing" | "truncated" | "durationOutOfRange" | "sizeMismatch" | "audioMissing" | "decodeNotFull";
  field?: string;
  anomalyRange?: { startSeconds: number; endSeconds: number };
  message: string;
};

export type DeliveryVerifyResult = {
  ok: boolean;
  inputHash: string;
  specHash: string;
  observations: Record<string, number | string | boolean>;
  issues: DeliveryVerifyIssue[];
  /** 字节级核验不写任何产物。 */
  artifactWrites: 0;
};

/** 容器结构检查：MP4/MOV 需有 ftyp 头与 moov/mdat 结构；8 字节截断件直接判坏。 */
export function containerStructureIssues(bytes: Uint8Array, container: DeliverySpec["container"]): DeliveryVerifyIssue[] {
  const issues: DeliveryVerifyIssue[] = [];
  if (bytes.length < 16) {
    issues.push({ code: "truncated", message: `文件仅 ${bytes.length} 字节，不足以构成 ${container.toUpperCase()} 容器` });
    return issues;
  }
  const ascii = (from: number, to: number) => new TextDecoder().decode(bytes.slice(from, Math.min(to, bytes.length)));
  if (ascii(4, 8) !== "ftyp") issues.push({ code: "containerMissing", field: "ftyp", message: "缺少 ftyp 头，不是合法容器" });
  const text = new TextDecoder("latin1").decode(bytes);
  const hasMoov = text.includes("moov");
  const hasMdat = text.includes("mdat");
  // ACT: 只有 ftyp、没有 moov/mdat 属于半截文件，不能按可播放处理。
  if (!hasMoov && !hasMdat) issues.push({ code: "truncated", field: "moov/mdat", message: "缺少 moov/mdat 结构，文件被截断" });
  return issues;
}

export function hashBytes(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function hashSpec(spec: DeliverySpec) {
  return createHash("sha256").update(JSON.stringify(spec)).digest("hex");
}

/** 字节级核验：结构 + 探测 + 全解码证据一起判定。 */
export function verifyDeliveryBytes(input: { bytes: Uint8Array; spec: DeliverySpec; probe: DeliveryProbe }): DeliveryVerifyResult {
  const issues = containerStructureIssues(input.bytes, input.spec.container);
  const observations: Record<string, number | string | boolean> = {
    byteLength: input.bytes.length,
    container: input.spec.container,
  };
  const duration = input.probe.durationSeconds;
  if (duration !== undefined) {
    observations.durationSeconds = duration;
    if (duration < input.spec.minDurationSeconds || duration > input.spec.maxDurationSeconds) {
      issues.push({
        code: "durationOutOfRange",
        field: "durationSeconds",
        anomalyRange: { startSeconds: duration, endSeconds: duration },
        message: `时长 ${duration}s 超出规格 ${input.spec.minDurationSeconds}–${input.spec.maxDurationSeconds}s`,
      });
    }
  }
  if (input.probe.width !== undefined && input.probe.height !== undefined) {
    observations.width = input.probe.width;
    observations.height = input.probe.height;
    if (input.probe.width !== input.spec.width || input.probe.height !== input.spec.height) {
      issues.push({ code: "sizeMismatch", field: "width/height", message: `尺寸 ${input.probe.width}×${input.probe.height} 与规格 ${input.spec.width}×${input.spec.height} 不符` });
    }
  }
  if (input.spec.requireAudio) {
    const hasAudio = input.probe.hasAudio === true;
    observations.hasAudio = hasAudio;
    if (!hasAudio) issues.push({ code: "audioMissing", field: "hasAudio", message: "规格要求音轨，探测未发现音频流" });
  }
  // 全解码证据：采样不算全解码。
  observations.decode = input.spec.decode;
  if (input.spec.decode !== "full") issues.push({ code: "decodeNotFull", field: "decode", message: input.spec.decode === "failed" ? "全解码失败，文件不可完整播放" : "只有抽样证据，不能替代全解码" });
  return {
    ok: issues.length === 0,
    inputHash: hashBytes(input.bytes),
    specHash: hashSpec(input.spec),
    observations,
    issues,
    artifactWrites: 0,
  };
}
