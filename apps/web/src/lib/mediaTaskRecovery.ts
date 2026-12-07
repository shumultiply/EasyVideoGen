/**
 * 任务中心“应用回节点”的稳定输入。
 * ACT: 只有 node 来源且 outputDirectory 严格等于 assets/<nodeId> 的任务允许恢复；
 * 这里只承载任务表已有的真实产物、请求快照与落点目录，不引入新的任务框架。
 */
export type MediaTaskRecoveryResult = {
  path: string;
  mimeType: string;
  mediaType?: "image" | "video" | "audio";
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