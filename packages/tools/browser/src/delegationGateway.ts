/**
 * 受权动作转交：activeTab 会话只接受固定动作白名单，必须带 owner 与授权代次。
 * ACT: 拒绝任意脚本、任意调试协议命令与跨源目标；隔离模式仍然独立，不共用当前标签授权。
 */
export const activeTabActions = ["open", "snapshot", "read", "click", "type", "scroll", "release"] as const;
export type ActiveTabAction = (typeof activeTabActions)[number];

export type DelegatedRequest = {
  action: string;
  owner?: string;
  grantGeneration?: number;
  tabId?: number;
  origin?: string;
  /** 调用方不得提供脚本或调试协议命令。 */
  script?: unknown;
  cdp?: unknown;
  targetOrigin?: string;
};

export type DelegationResult = { accepted: true; action: ActiveTabAction } | { accepted: false; code: "scriptRejected" | "protocolRejected" | "ownerRequired" | "tabMismatch" | "crossOriginRejected" | "actionUnsupported" | "pairingRequired" };

/** 授权动作派发：文本只读等固定动作通过，错 tabId、任意脚本、跨源目标都拒绝。 */
export function delegateActiveTabAction(input: {
  request: DelegatedRequest;
  grant: { tabId: number; origin: string; generation: number } | undefined;
}): DelegationResult {
  const request = input.request;
  if (request.script !== undefined) return { accepted: false, code: "scriptRejected" };
  if (request.cdp !== undefined || /^(debugger|cdp|protocol)\./.test(request.action)) return { accepted: false, code: "protocolRejected" };
  if (!request.owner) return { accepted: false, code: "ownerRequired" };
  if (!input.grant) return { accepted: false, code: "pairingRequired" };
  if ((request.grantGeneration ?? -1) !== input.grant.generation) return { accepted: false, code: "pairingRequired" };
  if ((request.tabId ?? -1) !== input.grant.tabId) return { accepted: false, code: "tabMismatch" };
  if (request.origin !== undefined && request.origin !== input.grant.origin) return { accepted: false, code: "crossOriginRejected" };
  if (request.targetOrigin !== undefined && request.targetOrigin !== input.grant.origin) return { accepted: false, code: "crossOriginRejected" };
  if (!(activeTabActions as readonly string[]).includes(request.action)) return { accepted: false, code: "actionUnsupported" };
  return { accepted: true, action: request.action as ActiveTabAction };
}

/** 只读采集的固定函数：返回可见控件角色、名称与局部 ref，不含输入值。 */
export const readonlyProjectionScript = `(() => {
  const refs = [];
  const controls = document.querySelectorAll("button, a[href], input, textarea, select, [role=button]");
  controls.forEach((element, index) => {
    const style = getComputedStyle(element);
    if (style.visibility === "hidden" || style.display === "none") return;
    const type = (element.getAttribute("type") || "").toLowerCase();
    // ACT: 口令与敏感输入不投影名称与值。
    if (type === "password") return;
    const name = (element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 80);
    refs.push({ ref: "ref-" + index, role: element.getAttribute("role") || element.tagName.toLowerCase(), name });
  });
  return refs;
})()`;

export type ProjectedControl = { ref: string; role: string; name: string };
export type ProjectionResult = { documentId: string; controls: ProjectedControl[] };

/** 校验投影结果：敏感字段与哨兵值不得出现，文档变化清空旧 ref。 */
export function sanitizeProjection(input: { documentId: string; controls: ProjectedControl[]; sentinels?: readonly string[]; previousDocumentId?: string }): ProjectionResult {
  if (input.previousDocumentId !== undefined && input.previousDocumentId !== input.documentId) return { documentId: input.documentId, controls: [] };
  const sentinels = input.sentinels ?? [];
  const controls = input.controls.filter(control => {
    if (/password|口令|验证码/i.test(control.name)) return false;
    if (sentinels.some(sentinel => sentinel && control.name.includes(sentinel))) return false;
    return true;
  });
  return { documentId: input.documentId, controls };
}

/** 单次动作：普通草稿只改指定字段；发布/登录/支付只定位不点击，用户接管后旧动作作废。 */
export type ActionTarget = { ref: string; kind: "textField" | "publish" | "login" | "payment" | "other" };
export type ActionOutcome = { status: "applied"; changedFields: string[] } | { status: "paused"; reason: "needsUserConfirmation"; target: string } | { status: "superseded"; appliedActions: 0 };

export function runSingleAction(input: { target: ActionTarget; value?: string; takenOver: boolean; grantGeneration: number; currentGeneration: number }): ActionOutcome {
  if (input.takenOver || input.grantGeneration !== input.currentGeneration) return { status: "superseded", appliedActions: 0 };
  if (input.target.kind === "publish" || input.target.kind === "login" || input.target.kind === "payment") {
    // ACT: 受信点击、登录、发布、支付一律只定位并暂停，等本人操作。
    return { status: "paused", reason: "needsUserConfirmation", target: input.target.ref };
  }
  if (input.target.kind === "textField") return { status: "applied", changedFields: [input.target.ref] };
  return { status: "applied", changedFields: [] };
}

/** 截图需要单独同意；拒绝时没有图像字节。 */
export function screenshotWithConsent(input: { consent: boolean; bytes?: Uint8Array }) {
  if (!input.consent) return { granted: false as const, bytes: new Uint8Array(0), reason: "consentRequired" as const };
  return { granted: true as const, bytes: input.bytes ?? new Uint8Array(0) };
}

/** 按来源串行与冷却：同源并发 1，403/429/人机验证暂停，Retry-After 支持秒数与 HTTP 日期，未知期限等本人恢复。 */
export class OriginDispatchGate {
  private readonly inflight = new Map<string, number>();
  private readonly pausedUntil = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  acquire(origin: string): { granted: true; release: () => void } | { granted: false; code: "originBusy" | "originPaused"; retryAt?: number } {
    const paused = this.pausedUntil.get(origin);
    if (paused !== undefined && this.now() < paused) return { granted: false, code: "originPaused", retryAt: paused };
    if ((this.inflight.get(origin) ?? 0) > 0) return { granted: false, code: "originBusy" };
    this.inflight.set(origin, 1);
    return {
      granted: true,
      release: () => { this.inflight.delete(origin); },
    };
  }

  /**
   * 403/429/人机验证：429 带可靠 Retry-After 只停到该期限；403 或缺少/无效期限停到本人恢复。
   * ACT: 不换身份、不换备用端点自动重试，写请求永远不自动重放。
   */
  pause(origin: string, input: { status: number; retryAfter?: string }) {
    if (![403, 429].includes(input.status)) return undefined;
    const until = input.status === 403 ? Number.POSITIVE_INFINITY : parseRetryAfter(input.retryAfter, this.now());
    this.pausedUntil.set(origin, until);
    return { pausedUntil: until };
  }

  /** 直接用绝对时刻暂停（导航响应头已经换算好）。 */
  pauseUntil(origin: string, until: number) {
    this.pausedUntil.set(origin, until);
  }

  /** 没有可靠期限时暂停到本人恢复，不按超时自动放行。 */
  pauseUntilResume(origin: string) {
    this.pausedUntil.set(origin, Number.POSITIVE_INFINITY);
  }

  /** 人工恢复：清除暂停，之后才允许重试。 */
  resume(origin: string) {
    this.pausedUntil.delete(origin);
  }

  isPaused(origin: string) {
    const until = this.pausedUntil.get(origin);
    return until !== undefined && this.now() < until;
  }

  get concurrency() {
    return [...this.inflight.values()].reduce((sum, count) => sum + count, 0);
  }
}

/** Retry-After：纯秒数按偏移；缺失或解析失败返回不可自动到期的期限，必须由本人恢复。 */
export function parseRetryAfter(value: string | undefined, now: number) {
  if (!value) return Number.POSITIVE_INFINITY;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
  const date = Date.parse(value);
  // ACT: 未知期限不猜测默认冷却，保持暂停直到本人恢复。
  return Number.isNaN(date) ? Number.POSITIVE_INFINITY : date;
}
