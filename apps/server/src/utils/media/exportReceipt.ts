import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { mkdir, readFile, writeAtomic } from "@easyvideogen/file";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { verifyDeliveryBytesAtPath } from "./qualitySignals";
import type { DeliveryMetrics } from "./qualityEvidence";
import type { FrameComparisonRecord } from "./frameComparison";
import type { NumericDeliveryResult } from "./numericDelivery";

/**
 * 导出交付回执：成功任务冻结输出/计划/输入散列、工具版本、去敏参数与探测值，
 * 并记录绑定实际输出散列的质量证据、抽帧对比与数值交付结果。
 * ACT: 同一任务重复回调只留一份回执；参数变化拒绝覆盖；正文不含令牌等凭据。
 */
export type ExportReceipt = {
  taskId: string;
  outputHash: string;
  planHash: string;
  inputHashes: string[];
  toolVersion: string;
  /** 去敏后的参数：不包含令牌、密钥与绝对路径。 */
  parameters: Record<string, unknown>;
  probe: { durationSeconds?: number; width?: number; height?: number; hasAudio?: boolean; frameCount?: number };
  createdAt: string;
  /** 成片的工作区相对路径；加载回执时据此复核实际输出散列。 */
  outputPath?: string;
  /** 成片离线质量证据（每项绑定输出散列）。 */
  quality?: DeliveryMetrics;
  /** 同一计划同一 tick 的预览与成片解码对比结果。 */
  frameComparison?: FrameComparisonRecord;
  /** 成片探测与完整解码证据上的数值交付合同结果。 */
  numericDelivery?: NumericDeliveryResult;
  /** 写入前对真实输出字节的交付核对：帧数、散列、损失与测量项。 */
  delivery?: { expectedFrameCount: number; frameCount: number; losses: string[]; measurements: Record<string, number | string | boolean> };
};

const sensitiveKey = /token|secret|password|credential|apiKey|authorization/i;

export function sanitizeReceiptParameters(input: Record<string, unknown>) {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (sensitiveKey.test(key)) continue;
    // ACT: 只保留相对路径/普通标量；绝对路径不进入回执正文。
    if (typeof value === "string") {
      if (value.startsWith("/") && !value.startsWith("/api/")) {
        output[key] = value.replace(/^\/.*?\/(?=[^/]+$)/, "");
        continue;
      }
      output[key] = value;
      continue;
    }
    output[key] = value;
  }
  return output;
}

export function buildExportReceipt(input: {
  taskId: string;
  outputBytes: Uint8Array;
  plan: unknown;
  /** 输入字节；生产侧已冻结并算好散列时可改用 inputHashes。 */
  inputs?: readonly Uint8Array[];
  inputHashes?: readonly string[];
  toolVersion: string;
  parameters: Record<string, unknown>;
  probe: ExportReceipt["probe"];
  outputPath?: string;
  quality?: DeliveryMetrics;
  frameComparison?: FrameComparisonRecord;
  numericDelivery?: NumericDeliveryResult;
  delivery?: ExportReceipt["delivery"];
  now?: () => number;
}): ExportReceipt {
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  return {
    taskId: input.taskId,
    outputHash: hash(input.outputBytes),
    planHash: createHash("sha256").update(JSON.stringify(input.plan)).digest("hex"),
    inputHashes: input.inputHashes ? [...input.inputHashes] : (input.inputs ?? []).map(hash),
    toolVersion: input.toolVersion,
    parameters: sanitizeReceiptParameters(input.parameters),
    probe: { ...input.probe },
    createdAt: new Date((input.now ?? Date.now)()).toISOString(),
    ...(input.outputPath ? { outputPath: input.outputPath } : {}),
    ...(input.quality ? { quality: input.quality } : {}),
    ...(input.frameComparison ? { frameComparison: input.frameComparison } : {}),
    ...(input.numericDelivery ? { numericDelivery: input.numericDelivery } : {}),
    ...(input.delivery ? { delivery: input.delivery } : {}),
  };
}

export type ReceiptWriteResult =
  | { written: true; path: string; receipt: ExportReceipt }
  | { written: false; reason: "duplicate"; path: string }
  | { written: false; reason: "parameterChanged"; path: string };

/** 独占写入回执：已存在时先比散列，同任务同内容视为重复，变参数拒绝覆盖。 */
export async function writeExportReceipt(input: {
  receipt: ExportReceipt;
  readExisting: (path: string) => Promise<string | undefined>;
  writeExclusive: (path: string, content: string) => Promise<void>;
  path: string;
}): Promise<ReceiptWriteResult> {
  const content = `${JSON.stringify(input.receipt, null, 2)}\n`;
  const existing = await input.readExisting(input.path);
  if (existing !== undefined) {
    let parsed: ExportReceipt | undefined;
    try { parsed = JSON.parse(existing) as ExportReceipt; } catch { parsed = undefined; }
    // ACT: 参数也参与幂等判定；同一任务重放但参数被改过时不能当重复而静默保留旧回执。
    if (parsed && parsed.taskId === input.receipt.taskId
      && parsed.outputHash === input.receipt.outputHash
      && parsed.planHash === input.receipt.planHash
      && JSON.stringify(parsed.parameters ?? {}) === JSON.stringify(input.receipt.parameters ?? {})) {
      return { written: false, reason: "duplicate", path: input.path };
    }
    return { written: false, reason: "parameterChanged", path: input.path };
  }
  await input.writeExclusive(input.path, content);
  return { written: true, path: input.path, receipt: input.receipt };
}

/** 回执正文自检：不含令牌等凭据。 */
export function receiptHasNoSecrets(receipt: ExportReceipt) {
  const text = JSON.stringify(receipt);
  return !sensitiveKey.test(text) && !/bearer\s+[a-z0-9._-]+/i.test(text);
}

export function exportReceiptPath(taskId: string, directory = "assets/timeline/receipts") {
  if (!/^[0-9a-z-]{8,64}$/i.test(taskId)) throw Object.assign(new Error("导出任务标识无效"), { code: "EXPORT_TASK_ID_INVALID" });
  return `${directory}/${taskId}.json`;
}

/** 回执落盘适配器：读已有、独占新建；路径固定在导出目录的 receipts 下。 */
async function exportReceiptFileAdapters(cwd: string, path: string) {
  const absolute = (await resolveWorkspacePath(cwd, path, true)).path;
  return {
    absolute,
    readExisting: async (key: string) => {
      const target = (await resolveWorkspacePath(cwd, key, true)).path;
      return readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      });
    },
    writeExclusive: async (key: string, content: string) => {
      const target = (await resolveWorkspacePath(cwd, key, true)).path;
      await mkdir(dirname(target), { recursive: true });
      await writeAtomic(target, content, { exclusive: true });
    },
  };
}

/** 生产写入入口：与幂等/冲突判定共用 writeExportReceipt；写失败由调用方标回执待恢复。 */
export async function writeExportReceiptFile(cwd: string, receipt: ExportReceipt, path = exportReceiptPath(receipt.taskId)): Promise<ReceiptWriteResult> {
  const adapters = await exportReceiptFileAdapters(cwd, path);
  return writeExportReceipt({ receipt, path, readExisting: adapters.readExisting, writeExclusive: adapters.writeExclusive });
}

export type ExportDeliveryCheck = {
  ready: boolean;
  outputHash: string;
  frameCount: number;
  expectedFrameCount: number;
  losses: string[];
  measurements: Record<string, number | string | boolean>;
  receipt?: ExportReceipt;
};

export type ExportDeliveryInput = {
  taskId: string;
  planHash: string;
  outputPath: string;
  expectedFrameCount: number;
  /** 计划时冻结的输出散列；提供时替换/改字节必须校验失败。 */
  expectedOutputHash?: string;
  spec: { container: "mp4" | "mov"; minDurationSeconds: number; maxDurationSeconds: number; width: number; height: number; requireAudio: boolean };
  toolVersion: string;
  parameters: Record<string, unknown>;
  now?: () => number;
};

/**
 * 写入交付回执前核对真实输出与原计划：实际解码帧数、字节散列、结构与探测全部通过才产出回执；
 * 失败或截断不发布成功状态，但保留损失清单与测量项。
 */
export async function verifyExportOutputBeforeReceipt(cwd: string, input: ExportDeliveryInput): Promise<ExportDeliveryCheck> {
  const delivery = await verifyDeliveryBytesAtPath(cwd, { outputPath: input.outputPath, spec: input.spec, planHash: input.planHash });
  const losses = [
    ...delivery.issues.map(issue => `${issue.code}: ${issue.message}`),
    ...(delivery.frameCount !== input.expectedFrameCount ? [`帧数不符：实际 ${delivery.frameCount}，计划 ${input.expectedFrameCount}`] : []),
    ...(input.expectedOutputHash && delivery.fileHash !== input.expectedOutputHash ? ["输出散列与计划冻结的原件不一致（输出已被替换或改写）"] : []),
  ];
  const measurements: Record<string, number | string | boolean> = {
    ...delivery.observations,
    frameCount: delivery.frameCount,
    expectedFrameCount: input.expectedFrameCount,
    ready: false,
  };
  const ready = delivery.ready && losses.length === 0;
  if (!ready) return { ready: false, outputHash: delivery.fileHash, frameCount: delivery.frameCount, expectedFrameCount: input.expectedFrameCount, losses, measurements };
  const absolute = (await resolveWorkspacePath(cwd, input.outputPath, true)).path;
  const outputBytes = await readFile(absolute);
  const receipt = buildExportReceipt({
    taskId: input.taskId,
    outputBytes: new Uint8Array(outputBytes),
    plan: { planHash: input.planHash, outputPath: input.outputPath, expectedFrameCount: input.expectedFrameCount, spec: input.spec },
    inputHashes: [input.planHash],
    toolVersion: input.toolVersion,
    parameters: input.parameters,
    probe: {
      ...(typeof delivery.observations.durationSeconds === "number" ? { durationSeconds: delivery.observations.durationSeconds } : {}),
      ...(typeof delivery.observations.width === "number" ? { width: delivery.observations.width } : {}),
      ...(typeof delivery.observations.height === "number" ? { height: delivery.observations.height } : {}),
      ...(typeof delivery.observations.hasAudio === "boolean" ? { hasAudio: delivery.observations.hasAudio } : {}),
      frameCount: delivery.frameCount,
    },
    outputPath: input.outputPath,
    delivery: { expectedFrameCount: input.expectedFrameCount, frameCount: delivery.frameCount, losses, measurements: { ...measurements, ready: true } },
    ...(input.now ? { now: input.now } : {}),
  });
  return { ready: true, outputHash: delivery.fileHash, frameCount: delivery.frameCount, expectedFrameCount: input.expectedFrameCount, losses, measurements: { ...measurements, ready: true }, receipt };
}

/** 只有交付核对 ready 才落盘成功回执；失败/截断不发布成功状态。 */
export async function publishVerifiedExportReceipt(cwd: string, check: ExportDeliveryCheck, path?: string): Promise<{ published: boolean; path?: string; reason?: string }> {
  if (!check.ready || !check.receipt) return { published: false, reason: "deliveryNotReady" };
  const written = await writeExportReceiptFile(cwd, check.receipt, path ?? exportReceiptPath(check.receipt.taskId));
  return written.written ? { published: true, path: written.path } : { published: false, reason: written.reason, path: written.path };
}

/** 生产读取入口：回执缺失或损坏返回 undefined，不猜测内容。 */
export async function readExportReceiptFile(cwd: string, taskId: string): Promise<ExportReceipt | undefined> {
  const path = exportReceiptPath(taskId);
  const adapters = await exportReceiptFileAdapters(cwd, path);
  const content = await adapters.readExisting(path);
  if (content === undefined) return undefined;
  try {
    const parsed = JSON.parse(content) as ExportReceipt;
    return parsed && typeof parsed === "object" && parsed.taskId === taskId ? parsed : undefined;
  } catch {
    return undefined;
  }
}
