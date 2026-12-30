/**
 * 任务中心“应用回节点”的稳定输入。
 * 只承载任务表已有的真实产物、请求快照与落点目录。节点优先按提交时保存的
 * targetNodeId 精确定位；旧 node 任务兼容 assets/<nodeId> 目录约定。
 */
export type MediaTaskRecoveryResult = {
  path: string;
  mimeType: string;
  mediaType?: "image" | "video" | "audio";
  /** 产物文件字节的 sha256；用于核对复用时文件未被同路径替换。 */
  sha256?: string;
  /** 供应商真实交付时长；缺省表示未探测，不能用请求时长冒充。 */
  durationSeconds?: number;
  /** 请求时长，仅作为版本审计字段。 */
  requestedDurationSeconds?: number;
  width?: number;
  height?: number;
};

export type MediaTaskRecoveryTarget = {
  taskId: string;
  mediaType: "image" | "video" | "audio";
  nodeId: string;
  outputDirectory: string;
  result: MediaTaskRecoveryResult[];
  request?: Record<string, unknown>;
};

export type MediaTaskRecoveryNodeState = {
  nodeId: string;
  nodeType: string;
  canvasPath: string;
  paths: string[];
  taskIds?: string[];
  maxVersion?: number;
  outputPath?: string;
};

/** 任务中心一行与恢复目标判断所需的最小字段；媒体任务列表行和待对账任务都能提供。 */
export type MediaTaskRecoveryRow = {
  id: string;
  mediaType: "image" | "video" | "audio";
  status: string;
  origin?: string;
  outputDirectory?: string;
  result?: MediaTaskRecoveryResult[];
  request?: Record<string, unknown>;
};

const mediaMimeTypes: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  tiff: "image/tiff",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  opus: "audio/opus",
  pcm: "audio/pcm",
};

/** 认领文件按扩展名补真实 MIME，供回填目标节点使用；未知扩展名交给服务端/节点拒绝。 */
export function mediaTaskRecoveryMimeType(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return mediaMimeTypes[extension] ?? "application/octet-stream";
}

/**
 * 目标节点只认请求快照里显式保存的 targetNodeId；旧 node 任务再按 assets/<nodeId>
 * 目录约定兼容。没有可信目标时返回 undefined，由调用方保持“不提前写业务节点”。
 */
export function mediaTaskRecoveryNodeId(row: Pick<MediaTaskRecoveryRow, "origin" | "outputDirectory" | "request">): string | undefined {
  const explicitNodeId = typeof row.request?.targetNodeId === "string" ? row.request.targetNodeId.trim() : "";
  const legacyMatch = row.origin === "node" ? row.outputDirectory?.match(/^assets\/([^/]+)$/) : undefined;
  return explicitNodeId || legacyMatch?.[1];
}

/**
 * 只有已成功且有真实产物的任务才允许恢复；日志回放和实时推送拿到同一任务时，
 * 都解析到同一 taskId 与 nodeId，后续追加版本由节点现有幂等检查去重。
 */
export function mediaTaskRecoveryTarget(row: MediaTaskRecoveryRow): MediaTaskRecoveryTarget | undefined {
  if (row.status !== "succeeded" || row.result?.length !== 1) return;
  const media = row.result[0];
  if (!media || typeof media.path !== "string" || !media.path.trim()) return;
  if (typeof media.mimeType !== "string" || !media.mimeType.trim()) return;
  if (media.mediaType && media.mediaType !== row.mediaType) return;
  const nodeId = mediaTaskRecoveryNodeId(row);
  if (!nodeId) return;
  return {
    taskId: row.id,
    mediaType: row.mediaType,
    nodeId,
    outputDirectory: row.outputDirectory ?? "",
    result: row.result,
    ...(row.request ? { request: row.request } : {}),
  };
}

/**
 * 同一任务可能同时出现在任务日志与实时推送里（重复行或重复刷新），
 * 任务中心按业务主键只保留最新一条，避免出现两行或两个恢复入口。
 */
export function dedupeMediaTaskRows<T extends object>(rows: readonly T[], keyOf: (row: T) => string): T[] {
  const byKey = new Map<string, T>();
  const updatedAt = (row: T) => {
    const value = (row as { updatedAt?: unknown }).updatedAt;
    return typeof value === "number" ? value : 0;
  };
  for (const row of rows) {
    const key = keyOf(row);
    const existing = byKey.get(key);
    if (!existing || updatedAt(row) >= updatedAt(existing)) byKey.set(key, row);
  }
  return [...byKey.values()];
}
