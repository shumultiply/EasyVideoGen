import type { DeliveryContract, DeliveryIssue, DeliveryReceipt } from "./deliveryPanelHelpers";
import type { TimelineExportFormat } from "./timelineEncoding";

export interface TimelineExportWarning {
  code: string;
  message: string;
  clipId?: string;
  trackId?: string;
}

export interface TimelineExportStart {
  outputPath: string;
  assetPath: string;
  durationSeconds: number;
  width: number;
  height: number;
  warnings: TimelineExportWarning[];
  missingClipIds: string[];
  skippedClipIds: string[];
  canvasPath?: string;
  /** 本次实际导出的时间轴快照 revision；用于确认导出绑定的是哪一个确认版本。 */
  timelineRevision: string;
  /** 服务端最终采用的目标画幅；范围导出且未显式指定时由 scoped 片段推断。 */
  targetRatio?: string;
  /** 入出点范围导出时的范围（tick）。 */
  rangeStartTicks?: number;
  rangeEndTicks?: number;
}

export interface TimelineOtioExportResult {
  path: string;
  clipCount: number;
  markerCount: number;
  warnings: string[];
  timelineRevision: string;
}

export interface TimelineFcpxmlExportResult {
  path: string;
  clipCount: number;
  warnings: string[];
  timelineRevision: string;
}

export interface TimelineEdlExportResult {
  path: string;
  fileName: string;
  format: "edl";
  content: string;
  eventCount: number;
  warnings: string[];
  timelineRevision: string;
}

export interface TimelineMltExportResult {
  path: string;
  fileName: string;
  format: "mlt";
  content: string;
  clipCount: number;
  warnings: string[];
  timelineRevision: string;
}

/** 导出 EDL（CMX 3600）/ MLT XML 交换工程；与 OTIO/FCPXML 同一条只读快照与 CAS 基线。 */
async function postInterchangeExport<T>(endpoint: string, label: string, options: {
  directory: string;
  canvasPath: string;
  expectedTimelineRevision?: string;
  signal?: AbortSignal;
}): Promise<T> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({
      directory: options.directory,
      canvasPath: options.canvasPath,
      ...(options.expectedTimelineRevision ? { expectedTimelineRevision: options.expectedTimelineRevision } : {}),
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const body = await response.json().catch(() => undefined) as { code?: number; data?: T; message?: string } | undefined;
  if (!response.ok || body?.code !== 200 || !body.data) {
    throw new TimelineExportError(body?.message || `${label} 导出失败`, response.status);
  }
  return body.data;
}

export function exportTimelineEdlFile(options: { directory: string; canvasPath: string; expectedTimelineRevision?: string; signal?: AbortSignal }) {
  return postInterchangeExport<TimelineEdlExportResult>("/api/timeline/exportEdl", "EDL", options);
}

export function exportTimelineMltFile(options: { directory: string; canvasPath: string; expectedTimelineRevision?: string; signal?: AbortSignal }) {
  return postInterchangeExport<TimelineMltExportResult>("/api/timeline/exportMlt", "MLT", options);
}

/** 导出 FCPXML 交换工程（有限子集）；服务端只读固定画布快照，不触碰时间轴编辑。 */
export async function exportTimelineFcpxmlFile(options: {
  directory: string;
  canvasPath: string;
  expectedTimelineRevision?: string;
  signal?: AbortSignal;
}): Promise<TimelineFcpxmlExportResult> {
  const response = await fetch("/api/timeline/exportFcpxml", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({
      directory: options.directory,
      canvasPath: options.canvasPath,
      ...(options.expectedTimelineRevision ? { expectedTimelineRevision: options.expectedTimelineRevision } : {}),
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const body = await response.json().catch(() => undefined) as { code?: number; data?: TimelineFcpxmlExportResult; message?: string } | undefined;
  if (!response.ok || body?.code !== 200 || !body.data) {
    throw new TimelineExportError(body?.message || "FCPXML 导出失败", response.status);
  }
  return body.data;
}

/** 导出 OTIO 交换工程；服务端只读固定画布快照，不触碰时间轴编辑。 */
export async function exportTimelineOtioFile(options: {
  directory: string;
  canvasPath: string;
  expectedTimelineRevision?: string;
  signal?: AbortSignal;
}): Promise<TimelineOtioExportResult> {
  const response = await fetch("/api/timeline/exportOtio", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({
      directory: options.directory,
      canvasPath: options.canvasPath,
      ...(options.expectedTimelineRevision ? { expectedTimelineRevision: options.expectedTimelineRevision } : {}),
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const body = await response.json().catch(() => undefined) as { code?: number; data?: TimelineOtioExportResult; message?: string } | undefined;
  if (!response.ok || body?.code !== 200 || !body.data) {
    throw new TimelineExportError(body?.message || "OTIO 导出失败", response.status);
  }
  return body.data;
}

/** SSE 完成事件与任务表 completed 共用的回执载荷。 */
export interface TimelineExportCompletedPayload {
  outputPath?: string;
  assetPath: string | null;
  durationSeconds?: number;
  hasAudio?: boolean;
  warnings: TimelineExportWarning[];
  reviewPath?: string;
  decodeVerified?: boolean;
  targetRatio?: string;
  delivery?: DeliveryReceipt;
}

export interface TimelineExportResult extends TimelineExportStart {
  assetRegistered: boolean;
  hasAudio?: boolean;
  /** 本次导出已通过全解码技术核验。 */
  decodeVerified?: boolean;
  /** 审片对照页（工作区相对路径）；生成失败时缺省。 */
  reviewPath?: string;
  /** 本次导出的交付合同核验回执；未带交付合同时缺省。 */
  delivery?: DeliveryReceipt;
}

export type TimelineExportMissing = { clipId: string; assetPath: string };

export class TimelineExportError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly missing?: TimelineExportMissing[];
  /** 交付合同核验失败时的回执；面板据此展示阻断项。 */
  readonly delivery?: DeliveryReceipt;

  constructor(message: string, status = 0, code?: string, missing?: TimelineExportMissing[], delivery?: DeliveryReceipt) {
    super(message);
    this.name = "TimelineExportError";
    this.status = status;
    this.code = code;
    this.missing = missing;
    this.delivery = delivery;
  }
}

export class TimelineExportCancelledError extends Error {
  constructor() {
    super("已取消导出");
    this.name = "TimelineExportCancelledError";
  }
}

interface ExportOptions {
  directory: string;
  /** 当前画布工作区相对路径；导出只使用该画布的时间轴。 */
  canvasPath?: string;
  /** ACT: 用户确认导出时的时间轴 revision；服务端读取时不一致即拒绝本次导出。面板导出必须传，不允许不绑定版本。 */
  expectedTimelineRevision: string;
  /** 第一个可导出视频片段的请求画幅（例如 9:16）；无法确认时省略。 */
  targetRatio?: string;
  requestId: string;
  exportTaskId: string;
  missingClipIds?: readonly string[];
  allowMissing?: boolean;
  /** 用户已明确选择“移除无法渲染的文字并导出”。 */
  allowTextUnavailable?: boolean;
  rangeStartTicks?: number;
  rangeEndTicks?: number;
  width?: number;
  height?: number;
  /** 交付编码预设；缺省时服务端保持现有 H.264 导出。 */
  format?: TimelineExportFormat;
  /** 手动导出的可选交付合同；不传时保持旧行为。 */
  delivery?: DeliveryContract;
  signal: AbortSignal;
  onStart?: (start: TimelineExportStart) => void;
  onProgress?: (percent: number) => void;
}

function parseTimemark(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (!match) return undefined;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

/** 交付核验失败的 data.issues 转成面板可直接展示的回执；零阻断项时视为没有回执。 */
function deliveryReceiptOf(value: unknown): DeliveryReceipt | undefined {
  if (!Array.isArray(value)) return undefined;
  const issues = value.flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const record = item as { code?: unknown; severity?: unknown; message?: unknown; shotId?: unknown; path?: unknown };
    if (typeof record.code !== "string" || typeof record.message !== "string") return [];
    return [{
      code: record.code,
      severity: record.severity === "warning" ? "warning" : "error",
      message: record.message,
      ...(typeof record.shotId === "string" ? { shotId: record.shotId } : {}),
      ...(typeof record.path === "string" ? { path: record.path } : {}),
    } satisfies DeliveryIssue];
  });
  return issues.length ? { ok: false, issues } : undefined;
}

function errorPayload(value: unknown) {
  const payload = value as { message?: unknown; data?: { code?: unknown; missing?: unknown; issues?: unknown } } | null;
  const code = typeof payload?.data?.code === "string" ? payload.data.code : undefined;
  const missing = Array.isArray(payload?.data?.missing)
    ? payload.data.missing.flatMap(item => {
        if (!item || typeof item !== "object") return [];
        const record = item as { clipId?: unknown; assetPath?: unknown };
        if (typeof record.clipId !== "string") return [];
        return [{ clipId: record.clipId, assetPath: typeof record.assetPath === "string" ? record.assetPath : "" }];
      })
    : undefined;
  return {
    message: typeof payload?.message === "string" ? payload.message : "导出成片失败",
    code,
    missing,
    delivery: code === "DELIVERY_VALIDATION_FAILED" ? deliveryReceiptOf(payload?.data?.issues) : undefined,
  };
}

/**
 * 通过 /api/ffmpeg/execute 的 timelineExport 参数发起导出。
 * SSE 断开后按 exportTaskId 轮询持久任务；取消使用独立任务接口。
 */
export async function exportTimeline(options: ExportOptions): Promise<TimelineExportResult> {
  let response: Response;
  try {
    response = await fetch("/api/ffmpeg/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({
        directory: options.directory,
        requestId: options.requestId,
        exportTaskId: options.exportTaskId,
        options: {},
        calls: [],
        operation: { method: "run", args: [] },
        timelineExport: {
          ...(options.canvasPath ? { canvasPath: options.canvasPath } : {}),
          ...(options.expectedTimelineRevision ? { expectedTimelineRevision: options.expectedTimelineRevision } : {}),
          ...(options.targetRatio ? { targetRatio: options.targetRatio } : {}),
          missingClipIds: options.missingClipIds,
          allowMissing: options.allowMissing,
          allowTextUnavailable: options.allowTextUnavailable,
          rangeStartTicks: options.rangeStartTicks,
          rangeEndTicks: options.rangeEndTicks,
          width: options.width,
          height: options.height,
          ...(options.format ? { format: options.format } : {}),
          ...(options.delivery ? { delivery: options.delivery } : {}),
        },
      }),
      signal: options.signal,
    });
  } catch (error) {
    if (options.signal.aborted) throw new TimelineExportCancelledError();
    try {
      return await waitForExportTask(options);
    } catch (taskError) {
      if (taskError instanceof TimelineExportError && taskError.status === 404) throw error;
      throw taskError;
    }
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const parsed = errorPayload(payload);
    throw new TimelineExportError(parsed.message, response.status, parsed.code, parsed.missing, parsed.delivery);
  }
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    throw new TimelineExportError("导出响应不是事件流", response.status);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let start: TimelineExportStart | undefined;
  let completed: TimelineExportCompletedPayload | undefined;
  let failure: string | undefined;
  let done = false;

  const handle = (event: string, args: unknown[]) => {
    if (event === "timeline-export") {
      start = args[0] as TimelineExportStart;
      options.onStart?.(start);
      options.onProgress?.(0);
    } else if (event === "timeline-export-done") {
      completed = args[0] as TimelineExportCompletedPayload;
      done = true;
    } else if (event === "progress") {
      const progress = args[0] as { percent?: unknown; timemark?: unknown } | undefined;
      const percent = typeof progress?.percent === "number" && Number.isFinite(progress.percent)
        ? progress.percent
        : (() => {
          const elapsed = parseTimemark(progress?.timemark);
          if (elapsed === undefined || !start?.durationSeconds) return undefined;
          return (elapsed / start.durationSeconds) * 100;
        })();
      if (percent !== undefined) options.onProgress?.(Math.min(99, Math.max(0, percent)));
    } else if (event === "error") {
      const error = args[0] as { message?: unknown } | undefined;
      failure = typeof error?.message === "string" ? error.message : "FFmpeg 执行失败";
    }
  };

  try {
    while (true) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = chunk.split("\n").filter(line => line.startsWith("data:"));
        if (lines.length) {
          const data = lines.map(line => line.slice(5).trim()).join("\n");
          try {
            const parsed = JSON.parse(data) as { event: string; args: unknown[] };
            handle(parsed.event, parsed.args ?? []);
          } catch {
            // 心跳或半包不能中断导出；完整事件会在后续分片到达。
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
    }
  } catch {
    if (options.signal.aborted) throw new TimelineExportCancelledError();
    // ACT: SSE 可能因网络断流结束，但服务端任务继续运行；改由持久任务状态收敛结果。
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (options.signal.aborted) throw new TimelineExportCancelledError();
  if (failure) throw new TimelineExportError(failure);
  if (!done || !completed) return waitForExportTask(options);
  if (!start) throw new TimelineExportError("导出未返回合成计划");
  options.onProgress?.(100);
  return {
    ...start,
    assetPath: completed.assetPath ?? "",
    durationSeconds: completed.durationSeconds ?? start.durationSeconds,
    hasAudio: completed.hasAudio,
    ...(completed.decodeVerified !== undefined ? { decodeVerified: completed.decodeVerified } : {}),
    ...(completed.targetRatio ? { targetRatio: completed.targetRatio } : {}),
    warnings: completed.warnings ?? start.warnings,
    assetRegistered: completed.assetPath !== null,
    ...(completed.reviewPath ? { reviewPath: completed.reviewPath } : {}),
    ...(completed.delivery ? { delivery: completed.delivery } : {}),
  };
}

export interface ExportTaskSnapshot {
  id: string;
  status: "pending" | "running" | "succeeded" | "failed" | "canceled";
  progress: number;
  error: string | null;
  result: {
    /** 准备阶段先落合同，探测/合成开始后才补 start；恢复必须两处都能拿到画布归属。 */
    contract?: { canvasPath?: string; expectedTimelineRevision?: string; targetRatio?: string; allowMissing?: boolean; allowTextUnavailable?: boolean };
    start?: TimelineExportStart;
    completed?: TimelineExportCompletedPayload & { outputPath: string; assetPath: string | null; durationSeconds: number; hasAudio: boolean };
  } | null;
}

export async function getActiveExportTask(directory: string): Promise<ExportTaskSnapshot | null> {
  const query = new URLSearchParams({ directory });
  const response = await fetch(`/api/ffmpeg/exportTask/active?${query}`, {
    headers: { "x-easyvideogen-workspace": "1" },
    cache: "no-store",
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const parsed = errorPayload(payload);
    throw new TimelineExportError(parsed.message, response.status, parsed.code);
  }
  const payload = await response.json() as { data?: ExportTaskSnapshot | null };
  return payload.data ?? null;
}

export async function waitForExportTask(options: Pick<ExportOptions, "directory" | "exportTaskId" | "signal" | "onStart" | "onProgress">): Promise<TimelineExportResult> {
  let start: TimelineExportStart | undefined;
  while (!options.signal.aborted) {
    let response: Response;
    try {
      const query = new URLSearchParams({ directory: options.directory, exportTaskId: options.exportTaskId });
      response = await fetch(`/api/ffmpeg/exportTask/get?${query}`, {
        headers: { "x-easyvideogen-workspace": "1" },
        cache: "no-store",
        signal: options.signal,
      });
    } catch {
      if (options.signal.aborted) throw new TimelineExportCancelledError();
      await new Promise(resolve => window.setTimeout(resolve, 1000));
      continue;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const parsed = errorPayload(payload);
      if (response.status >= 500) {
        await new Promise(resolve => window.setTimeout(resolve, 1000));
        continue;
      }
      throw new TimelineExportError(parsed.message, response.status, parsed.code);
    }
    const payload = await response.json() as { data?: ExportTaskSnapshot };
    const task = payload.data;
    if (!task) throw new TimelineExportError("导出任务状态为空");
    if (!start && task.result?.start) {
      start = task.result.start;
      options.onStart?.(start);
    }
    options.onProgress?.(Math.min(99, Math.max(0, task.progress)));
    if (task.status === "succeeded") {
      const completed = task.result?.completed;
      if (!start || !completed) throw new TimelineExportError("导出任务缺少最终产物信息");
      options.onProgress?.(100);
      return {
        ...start,
        outputPath: completed.outputPath,
        assetPath: completed.assetPath ?? "",
        durationSeconds: completed.durationSeconds,
        hasAudio: completed.hasAudio,
        ...(completed.decodeVerified !== undefined ? { decodeVerified: completed.decodeVerified } : {}),
        ...(completed.targetRatio ? { targetRatio: completed.targetRatio } : {}),
        warnings: completed.warnings,
        assetRegistered: completed.assetPath !== null,
        ...(completed.reviewPath ? { reviewPath: completed.reviewPath } : {}),
        ...(completed.delivery ? { delivery: completed.delivery } : {}),
      };
    }
    if (task.status === "failed") throw new TimelineExportError(task.error || "导出成片失败");
    if (task.status === "canceled") throw new TimelineExportCancelledError();
    await new Promise(resolve => window.setTimeout(resolve, 1000));
  }
  throw new TimelineExportCancelledError();
}

/** 显式取消持久化导出任务；中断 SSE 不会停止服务端任务。 */
export async function cancelExportTask(directory: string, exportTaskId: string): Promise<void> {
  const response = await fetch("/api/ffmpeg/exportTask/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({
      directory,
      exportTaskId,
    }),
  });
  if (!response.ok) {
    // ACT: 任务在预检通过后才会登记；预检期间取消时任务中心必然查不到这条任务，按“已取消”处理而不是报失败。
    if (response.status === 404) return;
    throw new Error(`取消导出失败（HTTP ${response.status}）`);
  }
}

/** 交付 finding 定向复检：服务端只读快照重建导出计划并做交付核验，不渲染、不写盘。 */
export async function recheckDeliveryFindings(options: {
  directory: string;
  canvasPath: string;
  delivery: DeliveryContract;
  code: string;
  signal?: AbortSignal;
}): Promise<{ issues: DeliveryIssue[]; checkedAt: string }> {
  const response = await fetch("/api/timeline/deliveryFindings", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({
      directory: options.directory,
      canvasPath: options.canvasPath,
      delivery: options.delivery,
      code: options.code,
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const body = await response.json().catch(() => undefined) as { code?: number; data?: { issues?: unknown; checkedAt?: unknown }; message?: string } | undefined;
  if (!response.ok || body?.code !== 200 || !body.data) {
    throw new TimelineExportError(typeof body?.message === "string" ? body.message : "复检交付问题失败", response.status);
  }
  return {
    issues: deliveryReceiptOf(body.data.issues)?.issues ?? [],
    checkedAt: typeof body.data.checkedAt === "string" ? body.data.checkedAt : new Date().toISOString(),
  };
}
