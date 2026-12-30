/**
 * 浏览器会话策略：任务中止、人工接管与明确关闭是三种不同结果。
 * ACT: Agent 取消只停派并把在途动作标成待核对，不关闭用户页面；只有明确关闭才释放会话。
 */
export type SessionAbortKind = "taskCancelled" | "takeover" | "explicitClose" | "timeout";

export type SessionAbortOutcome =
  | { action: "keepSession"; status: "reconcileRequired"; reason: string; dispatched: 0 }
  | { action: "closeSession"; status: "closed"; reason: string };

export function resolveSessionAbort(kind: SessionAbortKind): SessionAbortOutcome {
  if (kind === "explicitClose") return { action: "closeSession", status: "closed", reason: "用户明确关闭浏览器" };
  // ACT: 超时也要保留页面，只是把在途结果标成未知，避免用户填写内容被连带关掉。
  if (kind === "timeout") return { action: "keepSession", status: "reconcileRequired", reason: "浏览器动作超时，结果未知，请核对页面后再继续", dispatched: 0 };
  if (kind === "takeover") return { action: "keepSession", status: "reconcileRequired", reason: "已人工接管，自动动作停止派发", dispatched: 0 };
  return { action: "keepSession", status: "reconcileRequired", reason: "Agent 任务已取消，页面保留；在途动作结果未知", dispatched: 0 };
}

/** 人工接管：只撤销本工具票据，页面、焦点与表单内容保持不变。 */
export function takeoverSession(input: { tabId: string; focusRef?: string; formValues: Readonly<Record<string, string>> }) {
  return {
    operator: "human" as const,
    revokedToolToken: true,
    tabId: input.tabId,
    pagePreserved: true as const,
    focusPreserved: input.focusRef !== undefined,
    formValuesPreserved: { ...input.formValues },
    dispatched: 0,
  };
}

/** 隔离环境：显式标识 + 独立 context，不改写浏览器身份。 */
export type IsolationProfile = {
  mode: "isolated";
  marker: string;
  userAgentOverride?: string;
  ownContext: true;
  identitySpoofed: false;
};

export function isolationProfile(marker = "easyvideogen-isolated"): IsolationProfile {
  // ACT: 隔离模式只做独立 context 与显式标识，不再伪造 UA/客户端提示。
  return { mode: "isolated", marker, ownContext: true, identitySpoofed: false };
}

export class IsolationContextRegistry {
  private readonly contexts = new Map<string, { contextId: string; profile: IsolationProfile; disposed: boolean; userAgent: string }>();

  open(input: { sessionId: string; userAgent: string }) {
    const entry = { contextId: `isolated-${crypto.randomUUID()}`, profile: isolationProfile(), disposed: false, userAgent: input.userAgent };
    this.contexts.set(input.sessionId, entry);
    return { ...entry };
  }

  close(sessionId: string) {
    const entry = this.contexts.get(sessionId);
    if (!entry) return undefined;
    entry.disposed = true;
    this.contexts.delete(sessionId);
    return { ...entry };
  }

  get(sessionId: string) {
    return this.contexts.get(sessionId);
  }
}

const challengePattern = /captcha|challenge|verify|verification|人机验证|安全验证|验证码/i;

/** 挑战/验证页：即使返回 200 也不能自动继续，必须交还本人。 */
export function isChallengePage(input: { url?: string; title?: string; status?: number | null }) {
  if (input.status === 429) return false;
  return challengePattern.test(input.title ?? "") || /\/(captcha|challenge|verify)(\/|$|\?)/i.test(input.url ?? "");
}

/** 导航后按响应状态与最终页面决定来源冷却：429 尊重 Retry-After，403 与挑战页交还本人。 */
export function navigationPauseDecision(input: { status: number | null | undefined; retryAfter?: string | null; now: number; url?: string; title?: string }):
  | { pause: true; until: number; source: "retryAfter" | "default" | "challenge"; handToHuman: boolean }
  | { pause: false } {
  const status = input.status ?? 0;
  // 挑战/验证页可能返回 200，也要暂停并交还本人，不能自动继续。
  if (isChallengePage(input)) return { pause: true, until: input.now + 24 * 60 * 60_000, source: "challenge", handToHuman: true };
  if (![403, 429].includes(status)) return { pause: false };
  const retryAfter = input.retryAfter ?? undefined;
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return { pause: true, until: input.now + seconds * 1000, source: "retryAfter", handToHuman: status === 403 };
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return { pause: true, until: date, source: "retryAfter", handToHuman: status === 403 };
  }
  return { pause: true, until: input.now + 60_000, source: "default", handToHuman: status === 403 };
}

/** 滚动目标：优先按 ref 找到最近可滚容器；找不到就拒绝，不退回页面中心。 */
export type ScrollTargetInspection = { requestedRef?: string; scrollableAncestors: readonly string[]; pageScrollable?: boolean };

export function resolveScrollTarget(input: ScrollTargetInspection):
  | { ok: true; target: "element" | "page"; ref?: string }
  | { ok: false; code: "scrollTargetNotFound" | "scrollTargetNotScrollable" } {
  if (input.requestedRef) {
    return input.scrollableAncestors.length
      ? { ok: true, target: "element", ref: input.requestedRef }
      : { ok: false, code: "scrollTargetNotScrollable" };
  }
  // ACT: 没有指定 ref 时才滚页面；不再用固定中心坐标猜容器。
  return input.pageScrollable ? { ok: true, target: "page" } : { ok: false, code: "scrollTargetNotFound" };
}

/** 指定的滚动容器滚动后，兄弟栏与窗口保持不动。 */
export function applyScrollToTarget(input: { scrollTop: number; delta: number; windowScrollTop: number }) {
  return { targetScrollTop: Math.max(0, input.scrollTop + input.delta), windowScrollTop: input.windowScrollTop };
}
