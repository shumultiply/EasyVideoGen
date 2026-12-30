/**
 * 真实标签交互：视口、坐标版本与就绪判定都按页面真实状态决定。
 * ACT: 不模拟身份、不伪造指纹；随机停顿不能当成就绪判定，只能等真实可见/启用/稳定。
 */
export type TabViewport = { width: number; height: number; devicePixelRatio: number; zoom: number };

/** 真实标签视口取自 CSS 可视区与缩放；隔离模式单独显示自己的尺寸。 */
export function resolveTabViewport(input: { mode?: "activeTab" | "isolated"; visual?: { width: number; height: number }; devicePixelRatio?: number; fixed?: { width: number; height: number } }) {
  if (input.mode === "isolated") {
    const fixed = input.fixed ?? { width: 1280, height: 800 };
    return { source: "isolated" as const, viewport: { width: fixed.width, height: fixed.height, devicePixelRatio: 1, zoom: 1 } };
  }
  const visual = input.visual ?? { width: 1280, height: 800 };
  return {
    source: "activeTab" as const,
    viewport: { width: visual.width, height: visual.height, devicePixelRatio: input.devicePixelRatio ?? 1, zoom: input.devicePixelRatio ?? 1 },
  };
}

/** 帧版本：视口或缩放变化后，旧帧上的坐标一律失效。 */
export class FrameCoordinateVersion {
  private version = 0;
  private viewport: TabViewport;

  constructor(viewport: TabViewport) {
    this.viewport = { ...viewport };
  }

  get current() {
    return { version: this.version, viewport: { ...this.viewport } };
  }

  /** 缩放/尺寸变化：版本前进，旧帧点击失效。 */
  update(viewport: TabViewport) {
    const changed = viewport.width !== this.viewport.width || viewport.height !== this.viewport.height || viewport.zoom !== this.viewport.zoom || viewport.devicePixelRatio !== this.viewport.devicePixelRatio;
    if (changed) { this.viewport = { ...viewport }; this.version += 1; }
    return { changed, version: this.version };
  }

  /** 用旧帧版本点击：拒绝，要求重读画面。 */
  accept(clickVersion: number) {
    return clickVersion === this.version;
  }
}

/** 就绪判定：可见、启用、位置稳定；只等真实条件，不做随机延时。 */
export type ReadinessInput = {
  visible: boolean;
  enabled: boolean;
  /** 连续两次测量的位置是否一致。 */
  stable: boolean;
  /** 上一次动作的回执是否已落定。 */
  ackSettled: boolean;
};

export type ReadinessDecision = { ready: true } | { ready: false; pause: true; reason: "notVisible" | "disabled" | "notStable" | "ackPending" };

export function evaluateReadiness(input: ReadinessInput): ReadinessDecision {
  if (!input.visible) return { ready: false, pause: true, reason: "notVisible" };
  if (!input.enabled) return { ready: false, pause: true, reason: "disabled" };
  if (!input.stable) return { ready: false, pause: true, reason: "notStable" };
  if (!input.ackSettled) return { ready: false, pause: true, reason: "ackPending" };
  return { ready: true };
}

/** 点击前就绪：禁用按钮 0 次点击，启用后只点一次；超时暂停不重放。 */
export function clickWhenReady(input: { attempts: readonly ReadinessInput[]; click: () => void }) {
  let clicks = 0;
  for (const attempt of input.attempts) {
    const decision = evaluateReadiness(attempt);
    if (!decision.ready) continue;
    input.click();
    clicks += 1;
    break;
  }
  return { clicks, paused: clicks === 0 };
}

/** 启动前的用户授权门：未授权 0 次启动；授权后用用户选中的标签。 */
export function resolveLaunchIntent(input: {
  authorized: boolean;
  mode?: "activeTab" | "isolated";
  isolatedChosen?: boolean;
  selectedTabId?: number;
  executablePath?: string;
}):
  | { launch: false; code: "pairingRequired" | "isolatedNotChosen" | "tabNotSelected" }
  | { launch: true; mode: "activeTab" | "isolated"; tabId?: number } {
  if (!input.authorized) return { launch: false, code: "pairingRequired" };
  if (input.mode === "isolated" && !input.isolatedChosen) return { launch: false, code: "isolatedNotChosen" };
  if (input.mode !== "isolated" && input.selectedTabId === undefined) return { launch: false, code: "tabNotSelected" };
  return { launch: true, mode: input.mode === "isolated" ? "isolated" : "activeTab", ...(input.selectedTabId !== undefined ? { tabId: input.selectedTabId } : {}) };
}

/** 启动参数与身份：不含隐藏自动化开关，也不做 UA 赋值。 */
export const nativeLaunchArgs = ["--no-first-run", "--no-default-browser-check", "--window-size=1280,800"] as const;

export function nativeLaunchOptions(input: { executablePath: string; headless: boolean }) {
  return {
    executablePath: input.executablePath,
    headless: input.headless,
    // ACT: 不隐藏自动化标记、不改写 UA；声明与运行环境保持一致。
    args: [...nativeLaunchArgs],
    userAgentOverride: undefined,
    ignoreDefaultArgs: [],
  };
}

/** 停止自动动作：保留标签与已填内容，只停止本次任务。 */
export function stopAgentTask(input: { tabId: string; formValues: Readonly<Record<string, string>>; operator: "agent" | "human" }) {
  return {
    stopped: true as const,
    tabIdPreserved: input.tabId,
    formValuesPreserved: { ...input.formValues },
    operator: input.operator,
    dispatched: 0,
  };
}

/** 确定性滚动：按请求位移一次到位，不再插入随机步骤与随机等待。 */
export function deterministicScroll(input: { deltaX: number; deltaY: number; signal?: AbortSignal }) {
  input.signal?.throwIfAborted();
  return { deltaX: input.deltaX, deltaY: input.deltaY, steps: 1, randomDelayMs: 0, deterministic: true as const };
}
