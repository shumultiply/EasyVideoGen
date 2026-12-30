import { DirectorJobs } from "./directorJobs";

/**
 * 视频导出作业：提交短回执返回 jobId，按 seq 查询；未知作业按 reconcileRequired 处理。
 * ACT: 没有显式方案时不创建作业；30fps 逐帧模式是默认，原生录制仅人工明确选择。
 */
export type VideoJobSubmitReceipt = { jobId: string; opId: string; status: string; seq: number; created: boolean };
/** 对外查询投影：只带状态、序号、0–100 百分比与终态产物，从会话组件之外的插件查询层读取。 */
export type VideoJobQuery = { status: string; seq: number; progress: number; result?: { videoPath: string; sha256: string } } | { status: "reconcileRequired"; jobId: string };

function clampPercent(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export class DirectorVideoJobs {
  private readonly jobs: DirectorJobs;
  private readonly now: () => number;

  constructor(options: { jobs?: DirectorJobs; now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    this.jobs = options.jobs ?? new DirectorJobs(this.now);
  }

  async submit(input: {
    nodeId: string;
    session: string;
    opId: string;
    planId?: string;
    mode?: "frames" | "realtime";
    jobId?: string;
    /** 稳定逻辑请求身份：同一请求的更新派发沿用；缺省时由调用方作业标识兜底。 */
    requestId?: string;
    /** 授权意图摘要：凭据与人工代次变化时不能复用旧作业。 */
    authorization?: string;
  }): Promise<VideoJobSubmitReceipt> {
    if (!input.planId) throw Object.assign(new Error("导出视频前需要显式选择方案"), { code: "planRequired", status: 400 });
    const job = await this.jobs.create({
      nodeId: input.nodeId,
      session: input.session,
      opId: input.opId,
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.authorization !== undefined ? { authorization: input.authorization } : {}),
      payload: { planId: input.planId, mode: input.mode ?? "frames" },
    });
    return { jobId: job.jobId, opId: job.opId, status: job.status, seq: job.seq, created: job.created };
  }

  /** 绑定取消回调：取消时只触发一次作业级 abort。 */
  bindAbort(jobId: string, abort: () => void) {
    this.jobs.bindAbort(jobId, abort);
  }

  /** 开始渲染：先切入 running 并递增 seq；进度从 0 起算。 */
  start(jobId: string) {
    this.jobs.update(jobId, { status: "running", progress: 0 });
    return this.query(jobId);
  }

  /**
   * 渲染中逐帧/录制回执推进进度：只投影 0–99 百分比，running 与 seq 随实际推进递增；
   * 终态 100 只由成片散列读回后的 complete 写入，避免未成片就显示完成。
   */
  progress(jobId: string, percent: number) {
    // ACT: 内部保留小数进度，连续帧逐帧递增才能让 seq 每帧前进；对外投影时再收敛成整数百分比。
    const bounded = Number.isFinite(percent) ? Math.min(99, Math.max(0, percent)) : 0;
    this.jobs.update(jobId, { status: "running", progress: bounded });
    return this.query(jobId);
  }

  complete(jobId: string, input: { videoPath: string; sha256: string }) {
    this.jobs.update(jobId, { status: "ready", progress: 100, result: { videoPath: input.videoPath, sha256: input.sha256 } });
    return this.query(jobId);
  }

  fail(jobId: string, error: string) {
    this.jobs.update(jobId, { status: "failed", error });
    return this.query(jobId);
  }

  /** 作业被取消且没有任何副作用发出：进入 cancelled 终态。 */
  markCancelled(jobId: string, error?: string) {
    this.jobs.update(jobId, { status: "cancelled", ...(error ? { error } : {}) });
    return this.query(jobId);
  }

  /** 已发出上传或编码后取消：结果未知，进入 reconcileRequired，不能自动发布。 */
  markReconcileRequired(jobId: string, error: string) {
    this.jobs.update(jobId, { status: "reconcileRequired", error });
    return this.query(jobId);
  }

  query(jobId: string): VideoJobQuery {
    const job = this.jobs.get(jobId);
    if (!job) return { status: "reconcileRequired", jobId };
    return this.project(job);
  }

  /** 只按可信当前会话与节点查询；未知、跨会话、跨节点一律不可见。 */
  queryFor(jobId: string, input: { session: string; nodeId: string }): VideoJobQuery | undefined {
    const job = this.jobs.get(jobId, input.session);
    if (!job || job.nodeId !== input.nodeId) return undefined;
    return this.project(job);
  }

  /** 去敏投影：只暴露状态、序号、百分比与终态成片摘要，不带凭据、派发编号或内部错误细节。 */
  private project(job: { status: string; seq: number; progress: number; result?: unknown }): VideoJobQuery {
    return {
      status: job.status,
      seq: job.seq,
      progress: clampPercent(job.progress),
      ...(job.result !== undefined ? { result: job.result as { videoPath: string; sha256: string } } : {}),
    };
  }

  /** 只取消本人会话在本节点上的作业；跨会话/跨节点按不存在拒绝。 */
  cancel(jobId: string, input: { session: string; nodeId: string }) {
    const job = this.jobs.get(jobId, input.session);
    if (!job || job.nodeId !== input.nodeId) throw Object.assign(new Error("作业不存在或不属于当前会话"), { code: "DIRECTOR_JOB_NOT_FOUND", status: 404 });
    return this.jobs.cancel(jobId, { session: input.session });
  }
}
