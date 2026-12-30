/**
 * 作业化导出的紧凑读模型：状态、进度、取消与重放结果都从同一份账本投影。
 * ACT: 人工端与代理端读同一份冻结目标得到相同字段；不存在的标识返回结构化失败；读不写源文件。
 */
export type ExportJobStatus = "queued" | "running" | "cancelRequested" | "cancelled" | "ready" | "failed" | "reconcileRequired";

export type ExportJobRecord = {
  jobId: string;
  opId: string;
  requestHash: string;
  status: ExportJobStatus;
  progress: number;
  updatedAt: number;
  outputPath?: string;
  error?: string;
};

export type ExportJobView = {
  jobId: string;
  opId: string;
  requestHash: string;
  status: ExportJobStatus;
  progress: number;
  cancellable: boolean;
  outputPath?: string;
  error?: string;
};

const terminalStatuses = new Set<ExportJobStatus>(["cancelled", "ready", "failed"]);

/** 投影：只暴露只读字段；进度夹到 0–100；终态不可取消。 */
export function projectExportJob(job: ExportJobRecord): ExportJobView {
  return {
    jobId: job.jobId,
    opId: job.opId,
    requestHash: job.requestHash,
    status: job.status,
    progress: Math.min(100, Math.max(0, Math.round(job.progress))),
    cancellable: !terminalStatuses.has(job.status) && job.status !== "cancelRequested",
    ...(job.outputPath ? { outputPath: job.outputPath } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}

export type JobReadResult =
  | { ok: true; view: ExportJobView; writes: 0; sourceRevisionUnchanged: true }
  | { ok: false; code: "jobNotFound"; message: string; writes: 0; sourceRevisionUnchanged: true };

/** 读作业：人工端与代理端共用同一投影；未知标识结构化失败。 */
export function readExportJob(ledger: readonly ExportJobRecord[], input: { jobId: string; requester: "manual" | "agent" }): JobReadResult {
  const job = ledger.find(item => item.jobId === input.jobId);
  if (!job) return { ok: false, code: "jobNotFound", message: `作业 ${input.jobId} 不存在；请核对 jobId 后重试`, writes: 0, sourceRevisionUnchanged: true };
  // ACT: 两个入口只是调用者不同，返回字段完全一致。
  return { ok: true, view: projectExportJob(job), writes: 0, sourceRevisionUnchanged: true };
}

/** 重放：同 opId + 同请求散列返回原结果，不新增产物。 */
export function replayExportJob(ledger: readonly ExportJobRecord[], input: { opId: string; requestHash: string }): { replayed: true; jobId?: string; artifactsCreated: 0 } | { replayed: false; artifactsCreated: 0 } {
  const existing = ledger.find(item => item.opId === input.opId);
  if (!existing) return { replayed: false, artifactsCreated: 0 };
  if (existing.requestHash !== input.requestHash) throw Object.assign(new Error("同一 opId 的请求已变化，拒绝复用旧作业"), { code: "EXPORT_JOB_ID_CONFLICT" });
  return { replayed: true, jobId: existing.jobId, artifactsCreated: 0 };
}

/** 紧凑 timeline read：只回项目需要的最小字段，避免工具清单与读取口径漂移。 */
export function compactTimelineRead(timeline: { id: string; timebase: number; tracks: readonly { id: string; kind: string; clips: readonly { id: string; start: { ticks: number }; duration: { ticks: number } }[] }[] }) {
  return {
    id: timeline.id,
    timebase: timeline.timebase,
    trackCount: timeline.tracks.length,
    clipCount: timeline.tracks.reduce((sum, track) => sum + track.clips.length, 0),
    durationTicks: timeline.tracks.reduce((max, track) => Math.max(max, ...track.clips.map(clip => clip.start.ticks + clip.duration.ticks), 0), 0),
    tracks: timeline.tracks.map(track => ({ id: track.id, kind: track.kind, clipIds: track.clips.map(clip => clip.id) })),
  };
}
