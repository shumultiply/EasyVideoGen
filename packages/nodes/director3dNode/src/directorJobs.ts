import { sha256Hex } from "./modelVersions";

/**
 * 导演台长任务的宿主作业账本：生成与导出共用同一套状态；按 jobId 观察递增 seq。
 * ACT: 只在当前插件内存；服务端另有桥接账本，这里不重复持久化，也不把注册当执行。
 */
export type DirectorJobStatus = "queued" | "running" | "cancelRequested" | "cancelled" | "failed" | "ready" | "reconcileRequired";

export type DirectorJob = {
  jobId: string;
  nodeId: string;
  session: string;
  /** 逻辑请求身份：同一请求重派不变，换意图才换新号。 */
  requestId: string;
  /** 最近一次物理派发编号：重派只更新它，不改变作业身份。 */
  opId: string;
  payloadHash: string;
  /** 授权意图摘要（凭据与人工代次）：换授权不能复用旧作业。 */
  authorizationHash: string;
  status: DirectorJobStatus;
  seq: number;
  progress: number;
  createdAt: number;
  updatedAt: number;
  error?: string;
  result?: unknown;
};

const terminalStatuses: ReadonlySet<DirectorJobStatus> = new Set(["cancelled", "failed", "ready", "reconcileRequired"]);

export function isDirectorJobTerminal(status: DirectorJobStatus) {
  return terminalStatuses.has(status);
}

function jobError(code: string, message: string, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

export class DirectorJobs {
  private readonly jobs = new Map<string, DirectorJob>();
  private readonly byOpId = new Map<string, string>();
  private readonly byRequestId = new Map<string, string>();
  private readonly aborts = new Map<string, () => void>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * 创建或复用作业：同一稳定请求身份且授权意图、节点、会话、载荷一致时复用首作业，更新派发只换 opId；
   * 禁止仅凭 hostJobId 认领，也不允许同一 opId 改绑到另一请求。新意图才创建新作业。
   */
  async create(input: { nodeId: string; session: string; opId: string; payload: unknown; jobId?: string; requestId?: string; authorization?: string }) {
    if (!input.opId) throw jobError("DIRECTOR_JOB_ID_REQUIRED", "作业需要 opId", 400);
    const payloadHash = await sha256Hex(JSON.stringify(input.payload ?? null));
    const authorizationHash = input.authorization ? await sha256Hex(input.authorization) : "";
    const requestId = input.requestId ?? input.jobId ?? input.opId;
    const sameIntent = (job: DirectorJob) => job.nodeId === input.nodeId && job.session === input.session
      && job.payloadHash === payloadHash && job.authorizationHash === authorizationHash;
    const conflict = (message: string) => jobError("DIRECTOR_JOB_ID_CONFLICT", message);

    // 同一物理派发编号只允许同作业、同意图重投，防止把既有编号改绑给另一请求。
    const byOp = this.byOpId.get(input.opId);
    if (byOp) {
      const existing = this.jobs.get(byOp);
      if (!existing) throw conflict("作业身份与账本不一致");
      if (input.jobId && input.jobId !== existing.jobId) throw conflict("同一请求的作业标识与账本不一致，已拒绝");
      if (existing.requestId !== requestId) throw conflict("同一派发编号不能改用于另一逻辑请求，已拒绝");
      if (!sameIntent(existing)) throw conflict("同一 opId 的作业载荷、授权或归属发生了变化，已拒绝");
      return { ...existing, created: false };
    }

    // 稳定请求身份已登记：逐项核对授权、节点、会话与载荷后才复用，只把作业绑到最新一次派发。
    const existingId = input.jobId && this.jobs.has(input.jobId) ? input.jobId : this.byRequestId.get(requestId);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (!existing) throw conflict("作业身份与账本不一致");
      if (input.jobId && existing.jobId !== input.jobId) throw conflict("作业标识与逻辑请求不一致，已拒绝");
      if (existing.requestId !== requestId) throw conflict("作业标识已被另一逻辑请求占用，不能仅凭 jobId 认领，已拒绝");
      if (!sameIntent(existing)) throw conflict("同一逻辑请求的节点、会话、参数或授权发生了变化，已拒绝");
      if (existing.opId !== input.opId) {
        existing.opId = input.opId;
        existing.updatedAt = this.now();
        this.byOpId.set(input.opId, existing.jobId);
      }
      return { ...existing, created: false };
    }

    if (input.jobId && this.jobs.has(input.jobId)) throw conflict("作业标识已被其他请求占用，已拒绝");
    const at = this.now();
    const job: DirectorJob = {
      jobId: input.jobId ?? `director-job-${crypto.randomUUID()}`,
      nodeId: input.nodeId,
      session: input.session,
      requestId,
      opId: input.opId,
      payloadHash,
      authorizationHash,
      status: "queued",
      seq: 1,
      progress: 0,
      createdAt: at,
      updatedAt: at,
    };
    this.jobs.set(job.jobId, job);
    this.byOpId.set(input.opId, job.jobId);
    this.byRequestId.set(requestId, job.jobId);
    return { ...job, created: true };
  }

  /** 更新状态：终态不回跳；进度只增不减；每次实际变化 seq 加一。 */
  update(jobId: string, input: { status?: DirectorJobStatus; progress?: number; error?: string; result?: unknown }) {
    const job = this.jobs.get(jobId);
    if (!job) throw jobError("DIRECTOR_JOB_NOT_FOUND", "作业不存在", 404);
    if (isDirectorJobTerminal(job.status)) return { ...job };
    const at = this.now();
    let changed = false;
    if (input.status && input.status !== job.status) {
      if (isDirectorJobTerminal(job.status)) return { ...job };
      job.status = input.status;
      changed = true;
    }
    if (typeof input.progress === "number" && input.progress > job.progress) {
      job.progress = Math.min(100, Math.max(0, input.progress));
      changed = true;
    }
    if (input.error !== undefined) { job.error = input.error; changed = true; }
    if (input.result !== undefined) { job.result = input.result; changed = true; }
    if (changed) {
      job.seq += 1;
      job.updatedAt = at;
    }
    return { ...job };
  }

  /** 绑定取消回调；同一作业重复登记以第一次为准，避免多次停止发出多个 abort。 */
  bindAbort(jobId: string, abort: () => void) {
    if (!this.jobs.has(jobId)) throw jobError("DIRECTOR_JOB_NOT_FOUND", "作业不存在", 404);
    if (!this.aborts.has(jobId)) this.aborts.set(jobId, abort);
  }

  /** 查询：其他会话看不到该作业；返回去敏摘要与当前 seq。 */
  /** 只读查询：不改变账本；未找到时由调用方转成 reconcileRequired。 */
  get(jobId: string, session?: string) {
    if (session === undefined) return this.peek(jobId);
    return this.read(jobId, session);
  }

  private peek(jobId: string) {
    const job = this.jobs.get(jobId);
    return job ? { ...job } : undefined;
  }

  private read(jobId: string, session: string) {
    const job = this.jobs.get(jobId);
    if (!job || job.session !== session) return undefined;
    return {
      jobId: job.jobId,
      nodeId: job.nodeId,
      status: job.status,
      seq: job.seq,
      progress: job.progress,
      ...(job.error ? { error: job.error } : {}),
      ...(job.result !== undefined ? { result: job.result } : {}),
    };
  }

  /** 停止：只允许本人或人工接管；重复停止只有第一次触发 abort，未确认终止时保持 cancelRequested。 */
  cancel(jobId: string, input: { session: string; takeover?: boolean }) {
    const job = this.jobs.get(jobId);
    if (!job || (!input.takeover && job.session !== input.session)) throw jobError("DIRECTOR_JOB_NOT_FOUND", "作业不存在", 404);
    if (isDirectorJobTerminal(job.status)) return { ...job, abortIssued: false };
    const alreadyRequested = job.status === "cancelRequested" || this.aborts.get(jobId) === undefined;
    const abort = this.aborts.get(jobId);
    if (job.status !== "cancelRequested") {
      this.update(jobId, { status: "cancelRequested" });
    }
    if (abort && !alreadyRequested) abort();
    return { ...this.jobs.get(jobId)!, abortIssued: Boolean(abort) && !alreadyRequested };
  }

  /** 节点卸载：保留终态供查询，未终态作业按失败收口并释放回调。 */
  releaseNode(nodeId: string) {
    let released = 0;
    for (const job of this.jobs.values()) {
      if (job.nodeId !== nodeId) continue;
      if (!isDirectorJobTerminal(job.status)) this.update(job.jobId, { status: "failed", error: "节点已关闭，作业未完成" });
      this.aborts.delete(job.jobId);
      released += 1;
    }
    return released;
  }
}
