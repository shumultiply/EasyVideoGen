/**
 * ACT: Server 与 Web 共用的桥接动作语义与协议版本。
 * 画布/时间轴动作的读写属性只在这里登记一次；Server 桥与 Web 执行端都从这里判断，
 * 新增编辑命令时不再需要两边各抄一份清单。权限裁决仍在 Server，文件提交走工作区入口。
 */
// ACT: 回执按 callId + executorGeneration 识别执行尝试；旧客户端不能区分代次，必须刷新后再执行。
export const bridgeProtocolVersion = 3;

export type BridgeProtocolVersion = typeof bridgeProtocolVersion;

/** 目标文件（时间轴为整份文档）在下发时不存在；写入口据此走排他新建。 */
export const absentFileRevision = "(absent)";

/** 会修改画布文档、需要桥接账本与写盘身份的画布动作。 */
export const canvasWriteOperationNames = [
  "addCanvas", "switchCanvas", "renameCanvas", "addNode", "deleteNodes", "moveNodes",
  "renameNodes", "connectNodes", "deleteEdges", "arrangeCanvas", "fitCanvas", "nodeTools",
] as const;

const canvasWriteOperationSet: ReadonlySet<string> = new Set(canvasWriteOperationNames);

export function isCanvasWriteOperation(name: string) {
  return canvasWriteOperationSet.has(name);
}

/** ACT: 不修改画布文档的读取动作；两端共用同一份清单，避免各维护一份后分类漂移。 */
export const canvasReadOperationNames = ["getCanvas", "findCanvasNodes", "getCanvasNodes", "getCanvasEdges", "getNodeTools", "readNodeTool"] as const;

const canvasReadOperationSet: ReadonlySet<string> = new Set(canvasReadOperationNames);

export function isCanvasReadOperation(name: string) {
  return canvasReadOperationSet.has(name);
}

/** 只有内置生成/配置节点登记的纯读函数可以走无写入、无保存的回读路径。 */
export function isTrustedNodeToolRead(nodeType: string | undefined, name: string | undefined) {
  if (!nodeType || !name) return false;
  const baseType = nodeType.replace(/^remote-/, "");
  return ["imageGenerationNode", "videoGenerationNode", "stylePresetNode", "characterAnchorNode", "anglesNode"].includes(baseType)
    && name === "node:getConfig";
}

/**
 * 生成类节点动作的统一时限表：媒体生成（图、视频、音频）与生成方案都在内，服务端桥与 Web 执行端共用。
 * ACT: 生成阻塞到供应商或模型终态，不能沿用普通画布调用的 120 秒；三处各写一份会漂移。
 * ACT: 生成方案与媒体成片分开登记，但同属长任务判定：Server 桥的等待预算与 Web 的执行时限都按长任务处理。
 */
export const canvasGenerationActions = ["node:generateImage", "node:generateVideo", "node:generateAudio"] as const;
export const canvasPlanGenerationActions = ["node:generatePlan"] as const;
export const canvasGenerationTimeoutMs = 30 * 60_000;
export const canvasDefaultTimeoutMs = 120_000;

export function isCanvasPlanGenerationAction(name: string) {
  return (canvasPlanGenerationActions as readonly string[]).includes(name);
}

export function isCanvasGenerationAction(name: string) {
  return (canvasGenerationActions as readonly string[]).includes(name) || isCanvasPlanGenerationAction(name);
}

export function canvasActionTimeoutMs(name: string) {
  return isCanvasGenerationAction(name) ? canvasGenerationTimeoutMs : canvasDefaultTimeoutMs;
}

export type BridgeCallAbortReason = "timeout" | "takeover";

export type BridgeCallDeadlineOptions = {
  /** 可注入时钟；缺省用真实时钟并自动排定超时。 */
  now?: () => number;
  /** 人工接管信号：收到即立即中止，不等超时。 */
  takeover?: AbortSignal;
  timeoutMs?: number;
};

/**
 * 长任务调用截止：按共享时限表起算，超时或人工接管立即中止。
 * ACT: 超时与接管都不自动重发；生成端提交草稿前用 check()/signal 复核，未确认的结果一律丢弃。
 */
export class BridgeCallDeadline {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly now: () => number;
  private readonly startedAt: number;
  private detachTakeover: () => void = () => {};
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(actionName: string, options: BridgeCallDeadlineOptions = {}) {
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? canvasActionTimeoutMs(actionName);
    this.startedAt = this.now();
    this.signal = this.controller.signal;
    const takeover = options.takeover;
    if (takeover) {
      const onTakeover = () => this.abort("takeover");
      if (takeover.aborted) this.abort("takeover");
      else {
        takeover.addEventListener("abort", onTakeover, { once: true });
        this.detachTakeover = () => takeover.removeEventListener("abort", onTakeover);
      }
    } else {
      this.detachTakeover = () => {};
    }
    if (!options.now && !this.controller.signal.aborted) {
      this.timer = setTimeout(() => this.abort("timeout"), this.timeoutMs);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  get aborted() {
    return this.controller.signal.aborted;
  }

  get elapsedMs() {
    return Math.max(0, this.now() - this.startedAt);
  }

  get remainingMs() {
    return Math.max(0, this.timeoutMs - this.elapsedMs);
  }

  /** 用当前（可为虚拟）时钟检查预算；到期即中止并返回 false，调用方据此放弃未提交草稿。 */
  check() {
    if (this.controller.signal.aborted) return false;
    if (this.elapsedMs >= this.timeoutMs) {
      this.abort("timeout");
      return false;
    }
    return true;
  }

  dispose() {
    this.detachTakeover();
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private abort(reason: BridgeCallAbortReason) {
    if (this.controller.signal.aborted) return;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const error = Object.assign(
      new Error(reason === "takeover" ? "生成任务已被人工接管，已立即中止" : "生成任务超过长任务时限，已中止"),
      { code: reason === "takeover" ? "BRIDGE_CALL_TAKEN_OVER" : "BRIDGE_CALL_TIMEOUT" },
    );
    this.controller.abort(error);
  }
}

/**
 * 节点纯读投影：只有宿主预登记的动作能走只读通道。
 * ACT: 写动作（exportFrame/exportVideo/editDraft 等）不得借读权限执行；同名第三方节点也不能复用内置节点的读白名单。
 */
export const nodeReadToolNames = ["getShotPlan", "listPlans", "listAnchors", "readDirector", "getDirectorJob"] as const;

export function isNodeReadTool(name: string) {
  return (nodeReadToolNames as readonly string[]).includes(name);
}

export function assertNodeReadTool(name: string) {
  if (isNodeReadTool(name)) return;
  throw Object.assign(new Error("该节点动作不是只读投影，不能通过只读通道执行"), { status: 403, code: "NODE_READ_TOOL_FORBIDDEN" });
}

/**
 * ACT: 执行端对一次写请求的结算分类；Server 账本与 Web 回执共用。
 * executed=已确认本次写；notExecuted=明确发生在写盘前的拒绝/未下发；reconcileRequired=请求已发出但无法确认是否提交。
 */
export type BridgeWriteDisposition = "executed" | "notExecuted" | "reconcileRequired";

/**
 * 不修改时间轴文档的读取动作；其余时间轴动作都按写入处理。
 * getTimelineState 返回面板里的同一份草稿（可选先落定未保存修改）与用户视图快照 uiContext
 * （选中片段/轨道、播放头、可见范围、写权威），预览只算不写。
 * ACT: flush 只把当前画布用户自己的未保存草稿落定，不改变内容，因此归为读取；
 * 真正的编辑、撤销和重做仍走写身份与账本。
 * ACT: stageTimelineView/stageTimelineSuggestion/discardTimelineSuggestion 只更新面板瞬态提示与复核列表；
 * discardTimelineSuggestion 只清服务端建议账本、不写工作区，因此与读取同属无文件落盘动作。
 */
export const timelineReadOperationNames = [
  "getTimeline", "getTimelineState", "previewTimelineEdits",
  "stageTimelineView", "stageTimelineSuggestion", "discardTimelineSuggestion",
] as const;

const timelineReadOperationSet: ReadonlySet<string> = new Set(timelineReadOperationNames);

export function isTimelineReadOperation(name: string) {
  return timelineReadOperationSet.has(name);
}

export function isTimelineWriteOperation(name: string) {
  return !isTimelineReadOperation(name);
}

/**
 * 长作业：提交必须在 2 秒内只返回句柄，编码与渲染在作业内进行，按 jobId/seq 另行查询。
 * ACT: 桥的普通调用时限短于 300 秒方案时长，不能把整段编码塞进一次调用。
 */
export const bridgeLongJobSubmitLimitMs = 2000;
export const bridgeLongJobRetentionMs = 4 * 60 * 60_000;

export class BridgeLongJobRegistry {
  private readonly jobs = new Map<string, { jobId: string; opId: string; payloadHash: string; seq: number; createdAt: number }>();
  private readonly byOpId = new Map<string, string>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  submit(input: { opId: string; payload: unknown; jobId?: string }) {
    const payloadHash = JSON.stringify(input.payload ?? null);
    const existingId = this.byOpId.get(input.opId);
    if (existingId) {
      const existing = this.jobs.get(existingId)!;
      if (existing.payloadHash !== payloadHash) throw Object.assign(new Error("同一 opId 的作业载荷发生变化"), { code: "JOB_ID_CONFLICT", status: 409 });
      return { jobId: existing.jobId, seq: existing.seq, reused: true };
    }
    const jobId = input.jobId ?? `job-${crypto.randomUUID()}`;
    const job = { jobId, opId: input.opId, payloadHash, seq: 1, createdAt: this.now() };
    this.jobs.set(jobId, job);
    this.byOpId.set(input.opId, jobId);
    return { jobId, seq: job.seq, reused: false };
  }

  query(jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    if (this.now() - job.createdAt > bridgeLongJobRetentionMs) return undefined;
    return { ...job };
  }

  get size() {
    return this.jobs.size;
  }
}
