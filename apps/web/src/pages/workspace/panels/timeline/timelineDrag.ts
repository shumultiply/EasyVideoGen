import type { TimelineAssetKind } from "@easyvideogen/node-shared/timeline";

/**
 * 时间轴专用 HTML5 拖放载荷。
 *
 * 刻意不复用画布的 `application/easyvideogen-asset`：
 * - 画布 drop 只认 canvasDrop.ts 的 MIME / Files；
 * - 时间轴 drop 只认本 MIME，避免把素材拖到画布时被时间轴误接，反之亦然。
 */
export const timelineAssetDragType = "application/x-easyvideogen-timeline-asset";

export interface TimelineAssetDragPayload {
  /** 画布节点 id 或工作区 assets/<id> 的目录名；契约要求非空。 */
  assetId: string;
  kind: TimelineAssetKind;
  name?: string;
  /** 画布相对路径，例如 `画布1.json`。 */
  canvasPath?: string;
  /** 产出该资产的画布节点 id。 */
  nodeId?: string;
  /** 归属镜头 id；缺省表示旧资产或未关联分镜。 */
  shotId?: string;
  /** 工作区相对媒体路径，例如 `assets/<id>/video.mp4`。 */
  path?: string;
  mimeType?: string;
  /** 已知源时长（秒）；拖放时若未知会在面板内探测。不得把默认编辑时长写进这里。 */
  sourceDurationSeconds?: number;
  /** 用户已授权的请求时长（秒），只记录授权；插轴默认使用完整源时长，不按它截断。 */
  requestedDurationSeconds?: number;
}

const assetKinds: readonly TimelineAssetKind[] = ["video", "audio", "image", "text"];

export function isTimelineAssetDrag(event: DragEvent): boolean {
  return event.dataTransfer?.types.includes(timelineAssetDragType) ?? false;
}

/** 写入时间轴 payload；不写画布 MIME，保持拖放通道隔离。 */
export function startTimelineAssetDrag(event: DragEvent, payload: TimelineAssetDragPayload): void {
  const transfer = event.dataTransfer;
  if (!transfer) return;
  transfer.effectAllowed = "copy";
  transfer.setData(timelineAssetDragType, JSON.stringify(payload));
  // text/plain 仅用于浏览器原生拖拽反馈，不承载跨面板协议。
  transfer.setData("text/plain", payload.name || payload.assetId);
}

/** 在已有画布拖拽上附加时间轴 payload；两个 MIME 可并存，各自 drop 端互不识别对方。 */
export function attachTimelineAssetDrag(event: DragEvent, payload: TimelineAssetDragPayload): void {
  const transfer = event.dataTransfer;
  if (!transfer) return;
  transfer.setData(timelineAssetDragType, JSON.stringify(payload));
}

export function readTimelineAssetDrag(event: DragEvent): TimelineAssetDragPayload | undefined {
  const raw = event.dataTransfer?.getData(timelineAssetDragType);
  if (!raw) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  return normalizePayload(parsed);
}

export function normalizePayload(value: unknown): TimelineAssetDragPayload | undefined {
  if (typeof value !== "object" || value === null) return;
  const item = value as Partial<TimelineAssetDragPayload>;
  if (typeof item.assetId !== "string" || !item.assetId.trim()) return;
  if (!assetKinds.includes(item.kind as TimelineAssetKind)) return;
  const optionalString = (field: unknown) => typeof field === "string" && field.trim() ? field : undefined;
  const duration = typeof item.sourceDurationSeconds === "number" && Number.isFinite(item.sourceDurationSeconds) && item.sourceDurationSeconds > 0
    ? item.sourceDurationSeconds
    : undefined;
  const requestedDuration = typeof item.requestedDurationSeconds === "number" && Number.isFinite(item.requestedDurationSeconds) && item.requestedDurationSeconds > 0
    ? item.requestedDurationSeconds
    : undefined;
  return {
    assetId: item.assetId.trim(),
    kind: item.kind as TimelineAssetKind,
    ...(optionalString(item.name) ? { name: optionalString(item.name)! } : {}),
    ...(optionalString(item.canvasPath) ? { canvasPath: optionalString(item.canvasPath)! } : {}),
    ...(optionalString(item.nodeId) ? { nodeId: optionalString(item.nodeId)! } : {}),
    ...(optionalString(item.shotId) ? { shotId: optionalString(item.shotId)! } : {}),
    ...(optionalString(item.path) ? { path: optionalString(item.path)! } : {}),
    ...(optionalString(item.mimeType) ? { mimeType: optionalString(item.mimeType)! } : {}),
    ...(duration !== undefined ? { sourceDurationSeconds: duration } : {}),
    ...(requestedDuration !== undefined ? { requestedDurationSeconds: requestedDuration } : {}),
  };
}

// ACT: 这些目录是多个任务共用的输出目录，不能把目录名当资产身份。
const sharedAssetDirs = new Set(["timeline", "generated"]);

/**
 * 从画布输出/素材路径推断资产 id。
 * `assets/<nodeId>/<file>` 用节点目录名，保持旧时间轴兼容；
 * `assets/timeline/`、`assets/generated/` 等共享目录使用完整相对路径（含文件名），
 * 避免 `a.mp4` 与 `b.mp4` 都得到 assetId `generated` 后在导出时互相覆盖。
 */
export function inferAssetId(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\.?\//, "");
  const match = normalized.match(/^assets\/([^/]+)(?:\/(.+))?$/);
  if (match?.[1] && sharedAssetDirs.has(match[1]) && match[2]) {
    return normalized.slice("assets/".length);
  }
  return match?.[1] || normalized.split("/").pop() || normalized;
}
