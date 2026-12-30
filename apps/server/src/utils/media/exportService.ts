/**
 * 导出与看帧服务：路由只在装配点登记实现，Agent 工具通过服务调用。
 * ACT: 工具不再导入 routes；两个入口走同一份实现，同一快照同一 tick 的输出必须一致。
 */
import { readFile } from "@easyvideogen/file";
import type { Timeline } from "@easyvideogen/node-shared/timeline";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { readExportReceiptFile, type ExportReceipt } from "./exportReceipt";
import {
  evidenceStillValid,
  invalidateEvidenceOnOutputChange,
  outputHashOf,
  unknownMetric,
  type DeliveryMetrics,
  type MetricEvidence,
} from "./qualityEvidence";
/** 导出启动选项与 Agent 导出回执都沿用路由既有类型（仅类型引用，不产生运行时导入）。 */
export type TimelineExportStartOptions = Parameters<Awaited<typeof import("@/routes/ffmpeg/execute")>["exportTimelineFromAgent"]>[2];

export type FrameRenderOptions = {
  timelineRevision: string;
  canvasPath: string;
  targetRatio?: string;
  width?: number;
  height?: number;
  signal: AbortSignal;
};

export type FrameRenderResult = {
  framePath: string;
  planHash?: string;
  atSeconds: number;
  width: number;
  height: number;
  sha256: string;
  timelineRevision: string;
};

/** Agent 导出回执：与路由导出同形，保留原有字段类型供工具消费。 */
export type ExportStartResult = Awaited<ReturnType<Awaited<typeof import("@/routes/ffmpeg/execute")>["exportTimelineFromAgent"]>>;

type FrameRenderer = (cwd: string, timeline: Timeline, atTicks: number, options: FrameRenderOptions) => Promise<FrameRenderResult>;
type AgentExporter = (cwd: string, signal?: AbortSignal, options?: TimelineExportStartOptions) => Promise<ExportStartResult>;

let frameRenderer: FrameRenderer | undefined;
let agentExporter: AgentExporter | undefined;

export function registerFrameRenderer(renderer: FrameRenderer) {
  frameRenderer = renderer;
}

export function registerAgentExporter(exporter: AgentExporter) {
  agentExporter = exporter;
}

/** 看帧：优先用装配点登记的实现；未登记时按需从实现模块取一次（仍是同一份实现）。 */
export async function renderFrameViaService(cwd: string, timeline: Timeline, atTicks: number, options: FrameRenderOptions) {
  const renderer = frameRenderer ?? await loadDefaultFrameRenderer();
  return renderer(cwd, timeline, atTicks, options);
}

async function loadDefaultFrameRenderer(): Promise<FrameRenderer> {
  const module = await import("@/routes/ffmpeg/execute");
  frameRenderer ??= module.renderTimelineFrame;
  return frameRenderer;
}

/** 加载交付回执时对出的质量证据结论：输出散列变了旧指标全部失效，重新测量前不能作为通过依据。 */
export type DeliveryQualityLoad = {
  receipt?: ExportReceipt;
  outputPath?: string;
  actualOutputHash?: string;
  /** 回执存在且成片实际散列与回执一致。 */
  receiptValid: boolean;
  /** 已按成片实际散列校验后的质量证据；失效项替换为 unknown。 */
  evidence: DeliveryMetrics;
  stale: string[];
  validMetricCount: number;
  allValid: boolean;
  /** 只有全部指标仍绑定当前成片且都实测通过时才为真；缺测或失效时没有通过结论。 */
  canPass: boolean;
  reason?: "receiptMissing" | "outputMissing" | "outputChanged";
};

function emptyEvidence(): DeliveryMetrics {
  return {};
}

/** 回执重新核验：以成片实际字节散列为准，改变则失效所有旧指标（缺测值保持 unknown）。 */
export async function loadDeliveryQuality(cwd: string, taskId: string): Promise<DeliveryQualityLoad> {
  const receipt = await readExportReceiptFile(cwd, taskId).catch(() => undefined);
  if (!receipt || !receipt.outputPath) {
    return { ...(receipt ? { receipt } : {}), receiptValid: false, evidence: emptyEvidence(), stale: [], validMetricCount: 0, allValid: false, canPass: false, reason: "receiptMissing" };
  }
  let actualOutputHash: string | undefined;
  try {
    const absolute = (await resolveWorkspacePath(cwd, receipt.outputPath)).path;
    actualOutputHash = outputHashOf(new Uint8Array(await readFile(absolute)));
  } catch {
    actualOutputHash = undefined;
  }
  if (!actualOutputHash) {
    const metrics = receipt.quality ?? {};
    const evidence: DeliveryMetrics = {};
    for (const [key, metric] of Object.entries(metrics) as [keyof DeliveryMetrics, MetricEvidence<unknown> | undefined][]) {
      if (metric) (evidence as Record<string, unknown>)[key] = unknownMetric(actualOutputHash ?? receipt.outputHash, "成片文件缺失，旧指标失效；重新测量前不能作为通过依据");
    }
    return {
      receipt,
      outputPath: receipt.outputPath,
      receiptValid: false,
      evidence,
      stale: Object.keys(metrics),
      validMetricCount: 0,
      allValid: false,
      canPass: false,
      reason: "outputMissing",
    };
  }
  const metrics = receipt.quality ?? {};
  const invalidation = invalidateEvidenceOnOutputChange(metrics, actualOutputHash);
  const stale = new Set(invalidation.stale);
  const evidence: DeliveryMetrics = {};
  let validMetricCount = 0;
  for (const [key, metric] of Object.entries(metrics) as [keyof DeliveryMetrics, MetricEvidence<unknown> | undefined][]) {
    if (!metric) continue;
    if (stale.has(key)) {
      // ACT: 成片被换过字节，旧指标立刻失效并保持 unknown；必须重新测量才有新结论。
      (evidence as Record<string, unknown>)[key] = unknownMetric(actualOutputHash, "成片输出散列已变化，旧指标失效；重新测量前不能作为通过依据");
    } else {
      (evidence as Record<string, unknown>)[key] = metric;
      if (evidenceStillValid(metric, actualOutputHash)) validMetricCount += 1;
    }
  }
  const changed = actualOutputHash !== receipt.outputHash;
  const allValid = !changed && invalidation.allValid;
  const entries = Object.values(evidence) as (MetricEvidence<unknown> | undefined)[];
  const canPass = allValid && validMetricCount > 0 && entries.every(metric => !!metric && metric.status === "ok" && evidenceStillValid(metric, actualOutputHash));
  return {
    receipt,
    outputPath: receipt.outputPath,
    actualOutputHash,
    receiptValid: !changed,
    evidence,
    stale: invalidation.stale,
    validMetricCount,
    allValid,
    canPass,
    ...(changed ? { reason: "outputChanged" as const } : {}),
  };
}

/** Agent 导出：同样优先用装配点登记的实现，未登记时按需取一次；返回前按成片实际散列核验回执与质量证据。 */
export async function exportTimelineViaService(cwd: string, signal?: AbortSignal, options?: TimelineExportStartOptions) {
  const exporter = agentExporter ?? await loadDefaultAgentExporter();
  const result = await exporter(cwd, signal, options);
  // ACT: 回执读取一律以成片实际输出散列复核；换过字节的旧指标在加载时即失效。
  const deliveryQuality = await loadDeliveryQuality(cwd, result.exportTaskId).catch(() => undefined);
  return { ...result, ...(deliveryQuality ? { deliveryQuality } : {}) };
}

async function loadDefaultAgentExporter(): Promise<AgentExporter> {
  const module = await import("@/routes/ffmpeg/execute");
  agentExporter ??= module.exportTimelineFromAgent;
  return agentExporter;
}

export function resetMediaServicesForTests() {
  frameRenderer = undefined;
  agentExporter = undefined;
}
