import { combineDirectorSignals } from "./directorGeneration";

/**
 * 导演取景导出：严格比例、按 opId 去重的并发闸、双信号停止与发布前复核。
 * ACT: 导帧会写输出与磁盘，任何一项复核失败都不发布新输出；已上传产物列入待核对，不自动重放。
 */
export const exportFrameAspects = ["16:9", "9:16", "1:1"] as const;
export type ExportFrameAspect = (typeof exportFrameAspects)[number];

export function parseExportAspect(value: string | undefined): { aspect: ExportFrameAspect; width: number; height: number } {
  const aspect = (value ?? "16:9") as ExportFrameAspect;
  if (!(exportFrameAspects as readonly string[]).includes(aspect)) {
    throw Object.assign(new Error(`不支持的比例：${value}；可用比例：${exportFrameAspects.join("、")}`), {
      code: "invalidArgs",
      status: 400,
      fieldPath: "aspect",
      allowed: [...exportFrameAspects],
    });
  }
  const [width, height] = aspect.split(":").map(Number);
  return { aspect, width: width!, height: height! };
}

/** 发现结果里回传可用比例与取景采样入口，Agent 不必猜参数枚举或动作名。 */
export function exportFrameDiscovery() {
  return {
    aspects: [...exportFrameAspects],
    requiresAnchorId: true,
    listAction: "node:listAnchors",
    captureAction: "node:captureAnchor",
    // ACT: 导出同时改输出与磁盘，发现结果直接列出实际需要的权限。
    requiredCapabilities: ["canvasWrite", "fileWrite"] as const,
  };
}

export type ExportRunState = { opId: string; state: "rendering" | "uploading"; startedAt: number };

/** 导出并发闸：同一 opId 只允许一份进行中；不同 opId 返回忙并保留首项。 */
export class DirectorExportRuns {
  private readonly runs = new Map<string, ExportRunState>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  begin(opId: string): { started: true; run: ExportRunState } | { started: false; duplicate: boolean; activeOpId: string } {
    const existing = this.runs.get(opId);
    if (existing) return { started: false, duplicate: true, activeOpId: existing.opId };
    const active = [...this.runs.values()][0];
    if (active) return { started: false, duplicate: false, activeOpId: active.opId };
    const run: ExportRunState = { opId, state: "rendering", startedAt: this.now() };
    this.runs.set(opId, run);
    return { started: true, run };
  }

  update(opId: string, state: "rendering" | "uploading") {
    const run = this.runs.get(opId);
    if (run) run.state = state;
    return run;
  }

  finish(opId: string) {
    return this.runs.delete(opId);
  }

  get size() {
    return this.runs.size;
  }
}

export function exportStopSignal(hostSignal: AbortSignal | undefined, nodeSignal: AbortSignal) {
  return combineDirectorSignals(hostSignal, nodeSignal);
}

export type ExportPublishReceipt = {
  status: "reconcileRequired" | "sourceChanged";
  reason: string;
  artifact: { path: string; mimeType: string };
};

/** 上传完成后、写输出之前复核：任一条件失配都只保留待核对回执，不改原输出。 */
export function publishExportResult(input: {
  opId: string;
  signal: AbortSignal;
  disposed: boolean;
  nodeId: string;
  leaseNodeId: string;
  revision: number;
  expectedRevision: number;
  sourcePlanId?: string;
  currentPlanId?: string;
  sourceModelHash?: string;
  currentModelHash?: string;
  uploaded: { path: string; mimeType: string } | undefined;
}): { published: true; artifact: { path: string; mimeType: string } } | { published: false; receipt: ExportPublishReceipt } {
  const artifact = input.uploaded;
  // ACT: 导出绑定源方案与模型散列；中途切换方案时结果按 sourceChanged 隔离，不写进 B 的输出。
  const sourceChanged = (input.sourcePlanId !== undefined && input.currentPlanId !== undefined && input.sourcePlanId !== input.currentPlanId)
    || (input.sourceModelHash !== undefined && input.currentModelHash !== undefined && input.sourceModelHash !== input.currentModelHash);
  if (sourceChanged && artifact) {
    return { published: false, receipt: { status: "sourceChanged", reason: "方案或模型在导出期间已切换，本次产物已隔离", artifact } };
  }
  const reason = input.disposed
    ? "节点已卸载"
    : input.signal.aborted
    ? "导出已取消"
    : input.nodeId !== input.leaseNodeId
    ? "节点身份已变化"
    : input.revision !== input.expectedRevision
    ? "文档修订已变化"
    : !artifact
    ? "上传没有返回产物"
    : undefined;
  if (!reason && artifact) return { published: true, artifact };
  return {
    published: false,
    receipt: {
      status: "reconcileRequired",
      reason: reason ?? "导出结果未确认",
      artifact: artifact ?? { path: "", mimeType: "image/png" },
    },
  };
}
