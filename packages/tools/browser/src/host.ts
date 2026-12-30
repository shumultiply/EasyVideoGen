import { access, constants, stat } from "@easyvideogen/file";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { ChildProcess } from "node:child_process";
import puppeteer, { type Browser, type BrowserContext, type CDPSession, type ElementHandle, type KeyInput, type Page, type Protocol, type SerializedAXNode } from "puppeteer-core";
import type { ToolDefinition } from "@easyvideogen/tools-scaffold/runtime";
import { OriginDispatchGate } from "./delegationGateway";
import { navigationPauseDecision, resolveScrollTarget, resolveSessionAbort } from "./sessionPolicy";
import { actionLogLine, normalizeVisibleArea, sanitizeSnapshotNode, snapshotLine, TabViewportBinding, type SnapshotElementInfo, type VisibleArea } from "./tabBinding";
import { deterministicScroll, nativeLaunchOptions, resolveTabViewport } from "./tabInteraction";
import { browserActionSchema, browserConfigSchema, browserInputSchema, browserReadiness, type BrowserAction, type BrowserInput, type BrowserInputState, type BrowserOperator, type BrowserPendingScreenshot, type BrowserSessionState, type BrowserStreamEvent, type BrowserTabSummary } from "./protocol";
import { InteractionQueue } from "./interactionQueue";

type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
type ToolUpdate = Parameters<ToolDefinition["execute"]>[3];
type FrameEvent = Extract<BrowserStreamEvent, { type: "frame" }>;
type Tab = { id: string; page: Page; documentId: string; viewport: TabViewportBinding; navigationVersion: number; inputVersion: number; inputKeys: Set<KeyInput>; inputButtons: Set<"left" | "right" | "middle"> };
type Subscriber = { listener: (event: BrowserStreamEvent) => void; frame?: FrameEvent; scheduled: boolean };
/** 已配对真实标签的轻量描述；只来自本机原生连接，不含页面正文。 */
export type NativeTabInfo = { tabId: string; url: string; title?: string; documentId?: string; authorized?: boolean; /** 服务端租约起始代次；会话首次动作必须与它对齐。 */ generation?: number };
export type NativeActionResult = {
  data?: Record<string, unknown>;
  image?: string;
  tab?: NativeTabInfo;
  state?: Partial<BrowserSessionState>;
  /** ACT: 真实标签动作若遇到 429/403 响应，由原生端回传状态与 Retry-After，宿主据此暂停该来源。 */
  status?: number;
  retryAfter?: string;
};
export type NativeTabEvent =
  | { type: "frame"; data: string; mimeType: "image/jpeg"; width: number; height: number }
  | { type: "state"; tab?: NativeTabInfo }
  | { type: "disconnected" };
/**
 * 真实标签桥：只把受权动作投递给本机原生连接，不启动任何浏览器进程。
 * 断开即暂停派发，不切换到隔离模式。
 */
export type NativeTabBridge = {
  currentTab(): NativeTabInfo | undefined;
  /**
   * ACT: 真实标签原生命令白名单。声明后宿主把 BrowserAction 映射为一次受权命令，
   * 未声明支持的动作明确返回 manualRequired，绝不静默改走隔离浏览器；缺省保留旧桥接行为。
   */
  supportedActions?: readonly NativeTabActionName[];
  dispatch(input: { action: BrowserAction; tabId: string; owner: string; generation: number; projectionId?: string; signal?: AbortSignal }): Promise<NativeActionResult>;
  sendInput?(input: { input: BrowserInput; tabId: string; owner: string; generation: number; signal?: AbortSignal }): Promise<NativeActionResult>;
  listTabs?(): NativeTabInfo[];
  selectTab?(tabId: string): NativeTabInfo | undefined;
  newTab?(url?: string): NativeTabInfo | undefined;
  closeTab?(tabId?: string): void;
  /** 人工接管时聚焦原标签，不触碰页面内容。 */
  focusTab?(tabId: string): void | Promise<void>;
  /** 人工接管/撤销时立即作废原生租约；恢复自动操作前必须重新授权。 */
  revoke?(input: { tabId: string; generation: number; reason?: string }): void | Promise<void>;
  subscribe?(listener: (event: NativeTabEvent) => void): () => void;
};

export type BrowserRuntimeOptions = {
  /** 测试可注入假时钟；生产默认系统时间。 */
  now?: () => number;
  /** 脱敏日志出口：只含动作类别与结果，不含页面内容或输入值。 */
  onLog?: (line: string) => void;
  /** 测试可注入启动器以记录真实进程数；生产默认 puppeteer.launch。 */
  launch?: (options: Parameters<typeof puppeteer.launch>[0]) => Promise<Browser>;
  /** 真实标签桥；仅在用户显式配对的桌面环境注入。 */
  native?: NativeTabBridge;
  /** 单次动作/输入超时；默认 30 秒，测试可缩短以验证超时保留页面。 */
  timeoutMs?: number;
};
type SnapshotEntry = { role: string; name: string; depth: number; disabled?: boolean; checked?: boolean | "mixed"; handle?: ElementHandle };
type ScreenshotConsent = { requestId: string; tabId: string; documentId: string; region: string; generation: number; approvedAt: number };
type ScreenshotState = { pending?: BrowserPendingScreenshot; consents: Map<string, ScreenshotConsent> };
type BrowserSession = {
  /** 真实标签（activeTab）或明确选择的隔离环境。 */
  mode: "activeTab" | "isolated";
  cwd: string;
  ownerKey: string;
  browser?: Browser;
  context?: BrowserContext;
  state: BrowserSessionState;
  tabs: Map<string, Tab>;
  pages: Map<Page, Promise<Tab>>;
  refs: Map<string, ElementHandle>;
  snapshot: SnapshotEntry[];
  snapshotVersion: number;
  // ACT: 单消费者队列，人工任务优先且入队即作废待派发的自动任务。
  queue: InteractionQueue;
  subscribers: Set<Subscriber>;
  frame?: FrameEvent;
  stream?: { tabId: string; client: CDPSession };
  streamQueue: Promise<void>;
  closed: boolean;
  closing?: Promise<void>;
  /** 任务被取消/接管/超时后保留页面，动作为待核对。 */
  reconcileRequired?: string;
  /** 无可靠 Retry-After 的暂停来源：本人恢复或关闭会话前不再放行。 */
  blockedOrigins?: Set<string>;
  /** 操作者与代次：人工接管/超时原子抬高代次，旧回执不得恢复控制权。 */
  operator: BrowserOperator;
  generation: number;
  inFlight?: { generation: number; action: string };
  /** 当前等待预览批准的截图请求与一次性许可。 */
  screenshots: ScreenshotState;
  /** 真实标签会话：动作只投递到已配对原生连接。 */
  native?: {
    bridge: NativeTabBridge;
    tab: NativeTabInfo;
    documentId: string;
    disconnected: boolean;
    /** 最近一次只读投影的标识；后续写动作必须带它，旧投影引用不再可用。 */
    projectionId?: string;
    unsubscribe?: () => void;
  };
};

function isWebUrl(value: string) {
  if (value === "about:blank") return true;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

function isBrowserPageUrl(value: string) {
  // Chromium 为失败的 HTTP 导航生成此错误页；输入地址与导航请求仍仅允许 isWebUrl。
  return isWebUrl(value) || value === "chrome-error://chromewebdata/";
}

async function findExecutables(configured: string) {
  if (configured && !isAbsolute(configured)) throw new Error("executablePath 必须是浏览器程序的绝对路径");
  // Electrobun 启动器修改环境变量后，Bun Worker 按原始大小写保存 Windows 环境变量。
  const env = process.platform === "win32"
    ? Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value])) : process.env;
  const candidates = configured ? [configured] : process.platform === "win32"
    ? [env["PROGRAMFILES(X86)"], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean).flatMap(root => [
      join(root!, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(root!, "Google", "Chrome", "Application", "chrome.exe"),
      join(root!, "Chromium", "Application", "chrome.exe"),
    ])
    : process.platform === "darwin"
      ? ["/Applications", join(homedir(), "Applications")].flatMap(root => [
        join(root, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
        join(root, "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
        join(root, "Chromium.app", "Contents", "MacOS", "Chromium"),
      ])
      : (process.env.PATH ?? "").split(delimiter).filter(Boolean).flatMap(root => ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"].map(name => join(root, name)));
  const executables: string[] = [];
  for (const path of new Set(candidates)) {
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      executables.push(path);
    }
    catch { /* 尝试下一个已安装浏览器。 */ }
  }
  if (executables.length) return executables;
  throw new Error(configured ? "浏览器程序不存在或不可执行，请检查 executablePath" : "未找到 Chrome、Chromium 或 Edge，请先安装浏览器，或在工具配置中填写 executablePath");
}

/** 可被取消打断的等待：停止或超时时立刻返回，不会把剩余停顿白白睡完。 */
function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", done); resolve(); }, ms);
    const done = () => { clearTimeout(timer); resolve(); };
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** 把桥接调用与超时/取消信号竞速：超时立即结束等待，迟到回执由代次检查作废。 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("操作已取消"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("操作已取消"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** 鼠标直接定位到目标点：只移动一次，不合成仿人轨迹；位置本身由调用方决定，滚动点保持稳定，避免滚错容器。 */
async function pointMouseAt(page: Page, x: number, y: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const viewport = page.viewport();
  const targetX = viewport ? Math.min(viewport.width - 1, Math.max(0, x)) : x;
  const targetY = viewport ? Math.min(viewport.height - 1, Math.max(0, y)) : y;
  await page.mouse.move(targetX, targetY, { steps: 1 });
  signal.throwIfAborted();
}

async function pressKey(page: Page, key: string, signal: AbortSignal) {
  const aliases: Record<string, string> = { Ctrl: "Control", Cmd: "Meta", Command: "Meta" };
  const keys = (key === "+" ? [key] : key.split("+")).map(value => aliases[value] ?? value);
  const last = keys.pop();
  if (!last || keys.some(value => !["Control", "Alt", "Shift", "Meta"].includes(value))) throw Object.assign(new Error("按键格式无效，例如 Enter 或 Control+A"), { status: 400 });
  try {
    for (const value of keys) { signal.throwIfAborted(); await page.keyboard.down(value as KeyInput); }
    signal.throwIfAborted();
    await page.keyboard.press(last as KeyInput);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Unknown key:")) throw Object.assign(new Error("不支持此按键，请使用 Enter、Backspace、方向键或 Control+A 等组合"), { status: 400 });
    throw error;
  } finally { for (const value of keys.reverse()) await page.keyboard.up(value as KeyInput).catch(() => {}); }
}

/** 真实标签可映射到一次受权调用的动作；其余动作只能由本人在原浏览器完成。 */
export type NativeTabActionName = "project" | "fill" | "scroll" | "expand" | "screenshot";
export type NativeTabActionPlan =
  | { command: NativeTabActionName; action: BrowserAction & { name: NativeTabActionName } }
  | { manualRequired: true; action: string };

const nativeActionByBrowserAction: Partial<Record<BrowserAction["action"], NativeTabActionName>> = {
  snapshot: "project",
  read: "project",
  type: "fill",
  scroll: "scroll",
  click: "expand",
  screenshot: "screenshot",
};

/**
 * 把浏览器动作映射为原生标签的一次授权调用：可用动作带 name 发给原生桥，
 * 非白名单动作明确 manualRequired；不在 args 里猜测别的入口或静默启动隔离浏览器。
 */
export function mapNativeTabAction(action: BrowserAction, supported: readonly NativeTabActionName[] | undefined = ["project", "fill", "scroll", "expand", "screenshot"]): NativeTabActionPlan {
  const command = nativeActionByBrowserAction[action.action];
  if (!command || (supported && !supported.includes(command))) return { manualRequired: true, action: action.action };
  return { command, action: { ...action, name: command } };
}

function manualRequiredError(action: string) {
  return Object.assign(new Error(`真实标签模式不支持自动执行 ${action}，请本人在原浏览器中完成`), { status: 409, code: "manualRequired" });
}

export function createBrowserRuntime(options: BrowserRuntimeOptions = {}) {
  const now = options.now ?? Date.now;
  const launchBrowser = options.launch ?? puppeteer.launch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const log = (action: string, result: "ok" | "failed" | "paused", ref?: string) => options.onLog?.(actionLogLine({ action, result, ...(ref ? { ref } : {}) }));
  // ACT: 同一来源的浏览器动作串行派发并共用冷却；403/429/人机验证暂停该来源，不重放写操作。
  const originGate = new OriginDispatchGate(() => now());
  const browsers = new Map<string, Promise<Browser>>();
  const processes = new Set<ChildProcess>();
  const sessions = new Map<string, BrowserSession>();
  const owners = new Map<string, Promise<BrowserSession>>();
  let shuttingDown = false;

  process.once("exit", () => {
    for (const child of processes) if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
  });

  function emit(session: BrowserSession, event: BrowserStreamEvent) {
    for (const subscriber of session.subscribers) {
      if (event.type !== "frame") {
        try { subscriber.listener(event); } catch { session.subscribers.delete(subscriber); }
        continue;
      }
      // ACT: 每个订阅者只保留最新一帧；HTTP 写入背压由宿主流接口继续合并。
      subscriber.frame = event;
      if (subscriber.scheduled) continue;
      subscriber.scheduled = true;
      queueMicrotask(() => {
        subscriber.scheduled = false;
        const frame = subscriber.frame;
        subscriber.frame = undefined;
        if (!frame || session.closed || !session.subscribers.has(subscriber) || frame.tabId !== session.state.tabId) return;
        try { subscriber.listener(frame); } catch { session.subscribers.delete(subscriber); }
      });
    }
  }

  function syncControlState(session: BrowserSession) {
    const { reconcileReason: _reason, pendingScreenshot: _pending, ...rest } = session.state;
    const pending = session.screenshots.pending;
    session.state = {
      ...rest,
      operator: session.operator,
      generation: session.generation,
      reconcileRequired: Boolean(session.reconcileRequired),
      ...(session.reconcileRequired ? { reconcileReason: session.reconcileRequired } : {}),
      ...(pending ? { pendingScreenshot: { ...pending } } : {}),
    };
  }

  function emitState(session: BrowserSession) {
    syncControlState(session);
    emit(session, { type: "state", session: { ...session.state } });
  }

  /** 人工接管：抬高代次、停发自动动作、聚焦原标签并撤销扩展租约；不关闭页面、不清表单。 */
  function takeOver(session: BrowserSession) {
    if (session.operator !== "human") {
      session.generation += 1;
      session.operator = "human";
    }
    if (session.inFlight || session.reconcileRequired) session.reconcileRequired = session.reconcileRequired ?? "已人工接管，在途动作结果待核对";
    session.queue.preemptAuto();
    if (session.native) {
      const native = session.native;
      // ACT: 人工接管后旧扩展租约立即失效；恢复自动操作须重新点击扩展取得新授权/新票。
      void Promise.resolve(native.bridge.focusTab?.(native.tab.tabId)).catch(() => {});
      void Promise.resolve(native.bridge.revoke?.({ tabId: native.tab.tabId, generation: session.generation, reason: "takeover" })).catch(() => {});
    }
    emitState(session);
    return { ...session.state };
  }

  /** 人工核对后恢复：必须显式确认已核对页面，重新授权后新代次才接收动作。 */
  function resumeControl(session: BrowserSession, acknowledge: boolean) {
    if (session.operator !== "human" && !session.reconcileRequired) {
      throw Object.assign(new Error("当前没有需要恢复的接管或待核对动作"), { status: 409, code: "resumeNotNeeded" });
    }
    if (!acknowledge) throw Object.assign(new Error("请先核对页面结果再恢复自动动作"), { status: 400, code: "reconcileRequired" });
    // ACT: 恢复只清人工接管/待核对状态；接管时已撤销的扩展授权不会因此恢复，
    // 断连期间新动作仍按 pairingRequired 拒绝，必须重新点击扩展取得新租约与新票。
    // ACT: 核对后启用一个新代次，旧代次的所有在途回执都不能再影响控制权。
    session.generation += 1;
    session.operator = "agent";
    session.reconcileRequired = undefined;
    // 未知期限的暂停只由本人恢复解除。
    for (const origin of session.blockedOrigins ?? []) originGate.resume(origin);
    session.blockedOrigins = undefined;
    emitState(session);
    return { ...session.state };
  }

  /** 人工按键/指针/输入：视为立即接管，并让在途自动动作进入待核对。 */
  function markHumanInput(session: BrowserSession) {
    if (session.inFlight && !session.reconcileRequired) session.reconcileRequired = "人工输入已接管，在途自动动作结果待核对";
    session.generation += 1;
    session.operator = "human";
    session.queue.preemptAuto();
    emitState(session);
  }

  function isTakeoverInput(input: BrowserInput) {
    // 普通指针移动与松手不算接管；按下、点击、滚轮、键盘、文本与导航才算人工操作。
    if (input.type === "mouse") return input.event === "down";
    return ["click", "wheel", "key", "text", "navigate", "back", "forward", "reload"].includes(input.type);
  }

  function clearRefs(session: BrowserSession) {
    const handles = new Set<ElementHandle>(session.refs.values());
    for (const entry of session.snapshot) if (entry.handle) handles.add(entry.handle);
    for (const handle of handles) void handle.dispose().catch(() => {});
    session.refs.clear();
    session.snapshot = [];
    session.snapshotVersion++;
  }

  async function releaseInput(tab: Tab) {
    const keys = [...tab.inputKeys];
    const buttons = tab.inputButtons.size;
    tab.inputKeys.clear();
    tab.inputButtons.clear();
    await Promise.allSettled([
      ...keys.map(key => tab.page.keyboard.up(key)),
      ...(buttons ? [tab.page.mouse.reset()] : []),
    ]);
  }

  function queueInputRelease(session: BrowserSession, tab: Tab) {
    // 先作废尚未执行的手动事件，再排队释放已按下的输入，避免断流后迟到的 down 留在网页中。
    tab.inputVersion++;
    void session.queue.enqueue(() => releaseInput(tab), true);
  }

  /** 把一次操作挂到会话队列；人工任务优先，入人工任务会作废尚未开始的自动任务。 */
  function enqueue<T>(session: BrowserSession, run: () => Promise<T>, user = false): Promise<T> {
    return session.queue.enqueue(run, user);
  }

  async function syncModifiers(tab: Tab, modifiers: string[] | undefined, except?: string) {
    if (!modifiers) return;
    for (const key of ["Alt", "Control", "Meta", "Shift"] as const) {
      if (key === except || modifiers.includes(key) === tab.inputKeys.has(key)) continue;
      if (modifiers.includes(key)) { tab.inputKeys.add(key); await tab.page.keyboard.down(key); }
      else { tab.inputKeys.delete(key); await tab.page.keyboard.up(key); }
    }
  }

  async function updateState(session: BrowserSession) {
    if (session.closed) return session.state;
    if (session.native) {
      const tab = session.native.tab;
      session.state = { ...session.state, tabId: tab.tabId, url: tab.url, title: (tab.title ?? "").slice(0, 1000) };
      emitState(session);
      return session.state;
    }
    const tab = session.tabs.get(session.state.tabId);
    if (!tab || tab.page.isClosed()) return session.state;
    const navigationVersion = tab.navigationVersion;
    const client = await tab.page.createCDPSession();
    try {
      const [title, history] = await Promise.all([tab.page.title().catch(() => ""), client.send("Page.getNavigationHistory")]);
      if (session.closed || session.state.tabId !== tab.id || tab.navigationVersion !== navigationVersion) return session.state;
      const url = tab.page.url() === "chrome-error://chromewebdata/" ? history.entries[history.currentIndex]?.url : tab.page.url();
      if (!url || !isWebUrl(url)) throw new Error("浏览器仅允许 HTTP/HTTPS 网页和空白页");
      session.state = { ...session.state, url, title: title.slice(0, 1000), canGoBack: history.currentIndex > 0, canGoForward: history.currentIndex < history.entries.length - 1, viewport: tab.viewport.current };
      emitState(session);
      return session.state;
    } finally { await client.detach().catch(() => {}); }
  }

  function toolResult(session: BrowserSession, data: Record<string, unknown> = {}, image?: string): ToolResult {
    const details = { ...session.state, ...data };
    return {
      content: [{ type: "text", text: JSON.stringify(details) }, ...(image ? [{ type: "image" as const, data: image, mimeType: "image/jpeg" }] : [])],
      details,
    };
  }

  async function stopStream(session: BrowserSession) {
    const stream = session.stream;
    session.stream = undefined;
    session.frame = undefined;
    if (!stream) return;
    await stream.client.send("Page.stopScreencast").catch(() => {});
    await stream.client.detach().catch(() => {});
  }

  function refreshStream(session: BrowserSession) {
    session.streamQueue = session.streamQueue.catch(() => {}).then(async () => {
      const tab = session.tabs.get(session.state.tabId);
      if (!session.closed && session.subscribers.size && tab && !tab.page.isClosed() && session.stream?.tabId === tab.id) return;
      await stopStream(session);
      if (session.closed || !session.subscribers.size || !tab || tab.page.isClosed()) return;
      const client = await tab.page.createCDPSession();
      if (session.closed || !session.subscribers.size || session.state.tabId !== tab.id) { await client.detach(); return; }
      const stream = { tabId: tab.id, client };
      session.stream = stream;
      client.on("Page.screencastFrame", event => {
        void client.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
        if (session.closed || session.stream !== stream || session.state.tabId !== tab.id || !isBrowserPageUrl(tab.page.url())) return;
        const frame: FrameEvent = {
          type: "frame", sessionId: session.state.browserSessionId, tabId: tab.id, data: event.data, mimeType: "image/jpeg",
          width: Math.round(event.metadata.deviceWidth), height: Math.round(event.metadata.deviceHeight),
          coordinateVersion: tab.viewport.current.coordinateVersion,
        };
        session.frame = frame;
        emit(session, frame);
      });
      await client.send("Page.startScreencast", { format: "jpeg", quality: 65, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 });
    }).catch(async error => {
      await stopStream(session);
      if (!session.closed) emit(session, { type: "error", message: error instanceof Error ? error.message : "浏览器画面连接失败" });
    });
  }

  async function closeSession(session: BrowserSession) {
    if (session.closing) return session.closing;
    session.closed = true;
    session.state = { ...session.state, status: "closed" };
    sessions.delete(session.state.browserSessionId);
    for (const origin of session.blockedOrigins ?? []) originGate.resume(origin);
    session.blockedOrigins = undefined;
    void owners.get(session.ownerKey)?.then(current => { if (current === session) owners.delete(session.ownerKey); }).catch(() => {});
    clearRefs(session);
    emit(session, { type: "state", session: session.state });
    emit(session, { type: "closed", sessionId: session.state.browserSessionId });
    session.subscribers.clear();
    session.closing = (async () => {
      if (session.native) {
        session.native.unsubscribe?.();
        session.native = undefined;
      }
      if (session.context) {
        await session.context.close().catch(error => {
          if (session.browser?.connected) throw error;
        });
      }
      await session.streamQueue;
      await stopStream(session);
      session.tabs.clear();
      session.pages.clear();
    })();
    return session.closing;
  }

  async function activateTab(session: BrowserSession, tab: Tab) {
    if (session.closed || tab.page.isClosed()) throw new Error("浏览器标签页已关闭");
    if (session.state.tabId !== tab.id) {
      const previous = session.tabs.get(session.state.tabId);
      if (previous) { previous.inputVersion++; await releaseInput(previous); }
      clearRefs(session);
      clearScreenshotState(session);
      session.frame = undefined;
      session.state = { ...session.state, tabId: tab.id };
    }
    await tab.page.bringToFront();
    await refreshTabViewport(session, tab);
    await updateState(session);
    refreshStream(session);
  }

  function queueTabActivation(session: BrowserSession, tab: Tab, previousId: string) {
    return session.queue.enqueue(async () => {
      if (!session.closed && session.state.tabId === previousId) await activateTab(session, tab);
    });
  }

  function watchPage(session: BrowserSession, page: Page): Promise<Tab> {
    const existing = session.pages.get(page);
    if (existing) return existing;
    const pending = (async () => {
      if (session.closed) throw new Error("浏览器会话已关闭");
      if (!isBrowserPageUrl(page.url())) { await page.close(); throw new Error("浏览器仅允许 HTTP/HTTPS 网页和空白页"); }
      const tab: Tab = { id: crypto.randomUUID(), page, documentId: crypto.randomUUID(), viewport: new TabViewportBinding({ width: 1280, height: 800, devicePixelRatio: 1, zoom: 1 }), navigationVersion: 0, inputVersion: 0, inputKeys: new Set(), inputButtons: new Set() };
      session.tabs.set(tab.id, tab);
      page.setDefaultTimeout(15000);
      page.setDefaultNavigationTimeout(20000);
      // ACT: 真实标签读取自己的 CSS 可视区与缩放，不再固定 1280×800、DPR 1；隔离模式单独显示尺寸。
      // ACT: 在页面上下文中读取实际可见区域与缩放；这里用结构化类型，避免服务端 tsconfig 依赖 DOM 声明。
      const visual = await page.evaluate(function () {
        const scope = globalThis as unknown as {
          visualViewport?: { width: number; height: number; scale?: number };
          innerWidth: number;
          innerHeight: number;
          devicePixelRatio: number;
        };
        const view = scope.visualViewport;
        return {
          width: Math.round(view ? view.width : scope.innerWidth),
          height: Math.round(view ? view.height : scope.innerHeight),
          scale: view?.scale,
          innerWidth: scope.innerWidth,
          innerHeight: scope.innerHeight,
          devicePixelRatio: scope.devicePixelRatio,
        };
      }).catch(() => undefined);
      const initialArea: VisibleArea = session.mode === "isolated"
        ? { width: 1280, height: 800, devicePixelRatio: 1, zoom: 1 }
        : visual
          ? normalizeVisibleArea({ visual: { width: visual.width, height: visual.height, scale: visual.scale }, innerWidth: visual.innerWidth, innerHeight: visual.innerHeight, devicePixelRatio: visual.devicePixelRatio })
          : { width: 1280, height: 800, devicePixelRatio: 1, zoom: 1 };
      tab.viewport = new TabViewportBinding(initialArea);
      const viewport = resolveTabViewport({
        mode: session.mode,
        ...(visual ? { visual: { width: visual.width, height: visual.height }, devicePixelRatio: visual.devicePixelRatio } : {}),
      });
      // ACT: 真实标签只记录实际可视区，不覆盖浏览器自身尺寸；隔离模式才设置独立上下文视口。
      if (session.mode === "isolated") await page.setViewport({ width: viewport.viewport.width, height: viewport.viewport.height, deviceScaleFactor: viewport.viewport.devicePixelRatio });
      await page.setRequestInterception(true);
      page.on("request", request => {
        if (request.isInterceptResolutionHandled()) return;
        if (request.isNavigationRequest() && request.frame() === page.mainFrame() && !isWebUrl(request.url())) {
          void request.abort("blockedbyclient").catch(() => {});
          emit(session, { type: "error", message: "已阻止浏览器打开非 HTTP/HTTPS 地址" });
          void page.close().catch(() => {});
          return;
        }
        void request.continue().catch(() => {});
      });
      page.on("framenavigated", frame => {
        if (frame !== page.mainFrame()) {
          if (session.state.tabId === tab.id) clearRefs(session);
          return;
        }
        if (session.state.tabId === tab.id) {
          clearRefs(session);
          clearScreenshotState(session);
        }
        tab.documentId = crypto.randomUUID();
        tab.navigationVersion++;
        queueInputRelease(session, tab);
        if (!isBrowserPageUrl(page.url())) {
          emit(session, { type: "error", message: "已关闭跳转到非 HTTP/HTTPS 地址的标签页" });
          void page.close().catch(() => {});
          return;
        }
        if (session.state.tabId === tab.id) void updateState(session).catch(() => {});
      });
      page.on("domcontentloaded", () => {
        if (session.state.tabId === tab.id) void updateState(session).catch(() => {});
      });
      page.on("popup", popup => {
        if (popup && session.state.tabId === tab.id) void watchPage(session, popup).then(next => queueTabActivation(session, next, tab.id)).catch(() => {});
      });
      page.once("close", () => {
        session.tabs.delete(tab.id);
        session.pages.delete(page);
        if (session.closed || session.state.tabId !== tab.id) return;
        const next = session.tabs.values().next().value;
        if (next) void queueTabActivation(session, next, tab.id).catch(() => {});
        else void closeSession(session).catch(() => {});
      });
      return tab;
    })();
    session.pages.set(page, pending);
    return pending;
  }

  async function getBrowser(executables: string[], signal: AbortSignal, headlessRequested: boolean) {
    const failures: string[] = [];
    // 优先复用已经启动的浏览器，避免每个新会话都重试刚刚失败的候选。
    executables.sort((left, right) => Number(browsers.has(right)) - Number(browsers.has(left)));
    for (const executablePath of executables) {
      signal.throwIfAborted();
      if (shuttingDown) throw new Error("浏览器运行时正在关闭");
      let pending = browsers.get(executablePath);
      if (!pending) {
        // ACT: 不再改写浏览器身份：不隐藏自动化标记、不改写 UA；headless 由用户配置显式选择。
        const launch = nativeLaunchOptions({ executablePath, headless: headlessRequested });
        pending = launchBrowser({
          executablePath: launch.executablePath, headless: launch.headless,
          timeout: 15000, protocolTimeout: 20000, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
          args: launch.args,
        }).then(async browser => {
          const child = browser.process();
          if (child) {
            processes.add(child);
            child.once("exit", () => processes.delete(child));
          }
          browser.once("disconnected", () => {
            browsers.delete(executablePath);
            for (const session of sessions.values()) if (session.browser === browser) void closeSession(session).catch(() => {});
          });
          return browser;
        });
        browsers.set(executablePath, pending);
        void pending.catch(() => { if (browsers.get(executablePath) === pending) browsers.delete(executablePath); });
      }
      try { return await pending; }
      catch (error) {
        signal.throwIfAborted();
        failures.push(`${executablePath}\n${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(`浏览器暂时没能启动，请更新 Chrome 或 Edge 后重试，也可以在工具设置中指定其他浏览器程序。\n\n${failures.join("\n\n")}`);
  }

  async function createSession(cwd: string, ownerKey: string, executablePath: string, signal: AbortSignal, mode: "activeTab" | "isolated") {
    signal.throwIfAborted();
    const executables = await findExecutables(executablePath);
    signal.throwIfAborted();
    const browser = await getBrowser(executables, signal, mode === "isolated");
    signal.throwIfAborted();
    if (shuttingDown) throw new Error("浏览器运行时正在关闭");
    const context = await browser.createBrowserContext();
    if (signal.aborted || shuttingDown) {
      await context.close().catch(() => {});
      signal.throwIfAborted();
      throw new Error("浏览器运行时正在关闭");
    }
    const session: BrowserSession = {
      mode, cwd, ownerKey, browser, context,
      state: { browserSessionId: crypto.randomUUID(), tabId: "", url: "about:blank", title: "", canGoBack: false, canGoForward: false, status: "running", operator: "agent", generation: 0, reconcileRequired: false },
      tabs: new Map(), pages: new Map(), refs: new Map(), snapshot: [], snapshotVersion: 0,
      queue: new InteractionQueue(), subscribers: new Set(), streamQueue: Promise.resolve(), closed: false,
      operator: "agent", generation: 0, screenshots: { consents: new Map() },
    };
    sessions.set(session.state.browserSessionId, session);
    context.on("targetcreated", target => {
      if (target.type() === "page") void target.page().then(page => page ? watchPage(session, page) : undefined).catch(() => {});
    });
    try {
      signal.throwIfAborted();
      const tab = await watchPage(session, await context.newPage());
      signal.throwIfAborted();
      await activateTab(session, tab);
      return session;
    } catch (error) {
      await closeSession(session);
      throw error;
    }
  }

  async function readTabVisibleArea(tab: Tab): Promise<VisibleArea | undefined> {
    const raw = await tab.page.evaluate(function () {
      const scope = globalThis as unknown as {
        visualViewport?: { width: number; height: number; scale?: number };
        innerWidth: number;
        innerHeight: number;
        devicePixelRatio: number;
      };
      const view = scope.visualViewport;
      return {
        visual: view ? { width: view.width, height: view.height, scale: view.scale } : undefined,
        innerWidth: scope.innerWidth,
        innerHeight: scope.innerHeight,
        devicePixelRatio: scope.devicePixelRatio,
      };
    }).catch(() => undefined);
    return raw ? normalizeVisibleArea(raw) : undefined;
  }

  /** 每次投影/输入前刷新实际可视区与缩放；变化后作废旧引用与旧坐标，不覆盖浏览器身份字段。 */
  async function refreshTabViewport(session: BrowserSession, tab: Tab) {
    const next = await readTabVisibleArea(tab);
    if (!next) return tab.viewport.current;
    const updated = tab.viewport.update(next);
    const current = tab.viewport.current;
    session.state = { ...session.state, viewport: current };
    if (updated.changed) {
      clearRefs(session);
      emitState(session);
    }
    return current;
  }

  function clearScreenshotState(session: BrowserSession) {
    session.screenshots = { consents: new Map() };
  }

  /** 真实标签会话：只绑定已配对原生标签，不创建浏览器进程或上下文。 */
  async function createNativeSession(cwd: string, ownerKey: string, signal: AbortSignal): Promise<BrowserSession> {
    signal.throwIfAborted();
    const bridge = options.native;
    const info = bridge?.currentTab();
    if (!bridge || !info) throw Object.assign(new Error("真实标签尚未在本机配对，请先在桌面端授权当前标签"), { code: "pairingRequired" });
    const documentId = info.documentId ?? crypto.randomUUID();
    // ACT: 会话起始代次取自真实租约代次，首个只读投影不会因 0 与 1 不一致而被判定未授权。
    const initialGeneration = typeof info.generation === "number" && Number.isSafeInteger(info.generation) && info.generation >= 1 ? info.generation : 1;
    const state: BrowserSessionState = {
      browserSessionId: crypto.randomUUID(), tabId: info.tabId, url: info.url, title: (info.title ?? "").slice(0, 1000),
      canGoBack: false, canGoForward: false, status: "running", operator: "agent", generation: initialGeneration, reconcileRequired: false,
    };
    const session: BrowserSession = {
      mode: "activeTab", cwd, ownerKey, state,
      tabs: new Map(), pages: new Map(), refs: new Map(), snapshot: [], snapshotVersion: 0,
      queue: new InteractionQueue(), subscribers: new Set(), streamQueue: Promise.resolve(), closed: false,
      operator: "agent", generation: initialGeneration, screenshots: { consents: new Map() },
      native: { bridge, tab: { ...info, documentId }, documentId, disconnected: false },
    };
    session.native!.unsubscribe = bridge.subscribe?.(event => {
      if (session.closed || !session.native) return;
      if (event.type === "frame") {
        if (session.state.tabId === session.native.tab.tabId) emit(session, { type: "frame", sessionId: session.state.browserSessionId, tabId: session.native.tab.tabId, data: event.data, mimeType: event.mimeType, width: event.width, height: event.height });
      } else if (event.type === "state") {
        if (event.tab) {
          // ACT: 新租约到达即恢复可派发状态；控制代次只增不减，旧控制代次仍不能恢复。
          if (event.tab.tabId !== session.native.tab.tabId || (event.tab.documentId && event.tab.documentId !== session.native.documentId)) {
            clearRefs(session);
            clearScreenshotState(session);
            session.native.documentId = event.tab.documentId ?? crypto.randomUUID();
            session.native.projectionId = undefined;
          }
          if (event.tab.generation && event.tab.generation > session.generation) session.generation = event.tab.generation;
          session.native.tab = { ...event.tab, documentId: session.native.documentId };
          session.native.disconnected = false;
        }
        void updateState(session).catch(() => {});
      } else if (event.type === "disconnected") {
        session.native.disconnected = true;
        session.native.projectionId = undefined;
        // ACT: 连接断开只暂停派发并保留标签与会话，不自动切换到隔离模式。
        session.generation += 1;
        session.reconcileRequired = "真实标签连接已断开，请重新配对后继续";
        session.queue.preemptAuto();
        emitState(session);
      }
    });
    sessions.set(state.browserSessionId, session);
    return session;
  }

  /**
   * ACT: 快照在页面滚动、异步加载或人工操作时必然失效，这是正常状态流转而非失败。
   * 这里自己重试到底：一次拿不到就再读，避免把内部时序问题抛成工具错误让模型反复试。
   */
  async function snapshot(session: BrowserSession, page: Page, offset: number, signal: AbortSignal) {
    // ACT: 分页读取（offset>0）依赖已有快照，页面一旦变了只能从头再来，直接交给模型重读。
    const maxAttempts = offset === 0 ? 5 : 1;
    // ACT: 整个重试过程共享一份预算。工具整体超时 30 秒且超时会关掉浏览器会话，
    // 必须留出余量，避免重试把一次可恢复的失效拖成“会话被关闭”。
    const deadline = Date.now() + 8_000;
    const remaining = () => Math.max(0, deadline - Date.now());
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await readSnapshotOnce(session, page, offset, signal);
      } catch (error) {
        const stale = error instanceof Error && error.message.includes("页面已变化");
        if (!stale) throw error;
        if (attempt >= maxAttempts) {
          // 页面持续在变（无限滚动、直播弹幕等），等它安静下来再读最后一次。
          // 停止时立刻放弃等待，不把剩余等待拖到取消之后。竞速结束后必须摘掉监听：
          // signal 会一直活到这次工具调用结束，{ once: true } 在网络先就绪时根本不触发。
          const cancelled = Promise.withResolvers<void>();
          const cancelWait = () => cancelled.resolve();
          const wait = cancelled.promise;
          signal.addEventListener("abort", cancelWait, { once: true });
          try {
            await Promise.race([page.waitForNetworkIdle({ idleTime: 400, timeout: Math.min(3000, remaining()) }).catch(() => {}), wait]);
          } finally {
            // 网络先就绪时 { once: true } 不会触发，这里不摘就会一直挂到工具调用结束。
            signal.removeEventListener("abort", cancelWait);
          }
          signal.throwIfAborted();
          return readSnapshotOnce(session, page, offset, signal);
        }
        const pause = Math.min(120 * attempt, remaining());
        if (!pause) return readSnapshotOnce(session, page, offset, signal);
        await sleep(pause, signal);
      }
    }
  }

  async function readSnapshotOnce(session: BrowserSession, page: Page, offset: number, signal: AbortSignal) {
    if (offset === 0) {
      clearRefs(session);
      const version = session.snapshotVersion;
      const tree = await page.accessibility.snapshot({ includeIframes: true });
      signal.throwIfAborted();
      if (session.snapshotVersion !== version) throw new Error("页面已变化，请重新读取快照");
      const inspect = (handle: ElementHandle) => handle.evaluate(function (element) {
        const node = element as unknown as {
          tagName?: string; type?: string; autocomplete?: string; getAttribute(name: string): string | null;
          hidden?: boolean; closest?(selector: string): unknown;
        };
        return {
          tagName: node.tagName ?? "",
          type: node.type ?? "",
          autocomplete: node.autocomplete ?? "",
          ariaLabel: node.getAttribute("aria-label") ?? "",
          name: node.getAttribute("name") ?? "",
          id: node.getAttribute("id") ?? "",
          placeholder: node.getAttribute("placeholder") ?? "",
          hidden: node.hidden === true || node.getAttribute("type") === "hidden",
          ariaHidden: node.getAttribute("aria-hidden") === "true",
        } satisfies SnapshotElementInfo;
      }).catch(() => null);
      // ACT: 遍历时就把敏感/隐藏字段整棵子树之外的节点丢弃，快照只保留角色与清洗后的名称。
      const visit = async (node: SerializedAXNode, depth: number) => {
        signal.throwIfAborted();
        let handle: ElementHandle | null = null;
        if (node.elementHandle) {
          const next = await node.elementHandle().catch(() => null);
          if (session.closed || session.snapshotVersion !== version) { await next?.dispose().catch(() => {}); throw new Error("页面已变化，请重新读取快照"); }
          handle = next;
        }
        const info = handle ? await inspect(handle) : null;
        const clean = sanitizeSnapshotNode({ role: node.role, name: node.name, value: node.value, element: info });
        if (clean) {
          session.snapshot.push({ role: clean.role, name: clean.name, depth, disabled: node.disabled, checked: node.checked, ...(handle ? { handle } : {}) });
        } else {
          await handle?.dispose().catch(() => {});
        }
        for (const child of node.children ?? []) await visit(child, depth + 1);
        signal.throwIfAborted();
      };
      if (tree) await visit(tree, 0);
    } else if (!session.snapshot.length) throw new Error("页面已变化，请从 offset: 0 重新读取快照");
    if (offset > session.snapshot.length) throw new Error("快照 offset 超出内容范围");
    const version = session.snapshotVersion;
    const entries = session.snapshot.slice(offset, offset + 60);
    const lines: string[] = [];
    for (const [index, entry] of entries.entries()) {
      signal.throwIfAborted();
      const ref = `r${version}_${offset + index + 1}`;
      let handle = session.refs.get(ref);
      if (!handle && entry.handle) { handle = entry.handle; session.refs.set(ref, handle); }
      if (session.snapshotVersion !== version) throw new Error("页面已变化，请重新读取快照");
      lines.push(snapshotLine({ ...(handle ? { ref } : {}), role: entry.role, name: entry.name, depth: entry.depth, disabled: entry.disabled, checked: entry.checked }));
    }
    if (session.snapshotVersion !== version) throw new Error("页面已变化，请重新读取快照");
    const nextOffset = offset + entries.length < session.snapshot.length ? offset + entries.length : null;
    return { snapshot: lines.join("\n"), offset, nextOffset, total: session.snapshot.length, notice: `名称超过 500 字符时已截断；输入值与敏感字段不进入快照。完整正文使用 read。${nextOffset !== null ? "快照已分页，继续调用 snapshot 并使用 nextOffset。" : ""}` };
  }

  async function perform(session: BrowserSession, action: BrowserAction, signal: AbortSignal, onUpdate?: ToolUpdate): Promise<ToolResult> {
    signal.throwIfAborted();
    if (session.closed) throw new Error("浏览器会话已关闭，请重新 open");
    // ACT: 人工接管或结果待核对期间，自动动作一律不派发，包含关闭页面。
    if (session.operator === "human" || session.reconcileRequired) {
      log(action.action, "paused");
      throw Object.assign(new Error(session.operator === "human" ? "已人工接管，自动动作未派发" : "上次动作结果待核对，请核对页面并明确恢复后再继续"), {
        code: session.operator === "human" ? "browserOperatorHuman" : "browserReconcileRequired",
        reconcileRequired: Boolean(session.reconcileRequired),
      });
    }
    // ACT: 请求目标来源与当前来源分别归属；任一来源在冷却中都不得发新请求（跨站导航也不能绕过）。
    const requestedUrl = action.action === "navigate" || action.action === "open" || action.action === "newTab" ? action.url : undefined;
    const origin = safeOrigin(requestedUrl ?? session.state.url);
    const currentOrigin = safeOrigin(session.state.url);
    const paused = [origin, currentOrigin].find(value => value !== undefined && originGate.isPaused(value));
    if (paused) {
      log(action.action, "paused");
      throw Object.assign(new Error("该来源处于冷却中，请稍后或人工恢复后再试"), { code: "originPaused", origin: paused });
    }
    // 同源串行：并发请求直接给出忙，不排队重放。
    const lease = origin === undefined ? { granted: true as const, release: () => {} } : originGate.acquire(origin);
    if (!lease.granted) {
      throw Object.assign(new Error(lease.code === "originPaused" ? "该来源处于冷却中，请稍后或人工恢复后再试" : "该来源已有操作在执行，请稍候"), { code: lease.code });
    }
    const generation = session.generation;
    session.inFlight = { generation, action: action.action };
    try {
      const result = await performAction(session, action, signal, onUpdate, origin);
      // ACT: 旧代次回执不能把人工接管状态恢复成自动；页面保留给人工核对。
      if (!session.closed && session.generation !== generation) {
        log(action.action, "paused");
        throw Object.assign(new Error("人工已接管，旧动作回执已作废"), { code: "browserStaleReceipt", reconcileRequired: true });
      }
      log(action.action, "ok");
      return result;
    } catch (error) {
      if (!session.closed && session.generation !== generation) {
        log(action.action, "paused");
        throw Object.assign(new Error("人工已接管，旧动作回执已作废"), { code: "browserStaleReceipt", reconcileRequired: true });
      }
      log(action.action, "failed");
      throw error;
    } finally {
      if (session.inFlight?.generation === generation && session.inFlight.action === action.action) session.inFlight = undefined;
      lease.release();
    }
  }

  function safeOrigin(url: string | undefined) {
    if (!url) return undefined;
    try {
      const parsed = new URL(url);
      return parsed.protocol.startsWith("http") ? parsed.origin : undefined;
    } catch {
      return undefined;
    }
  }

  /** 逐次截图许可：未批准、重放、换页或区域不符时返回 0 字节；批准一次只允许一张。 */
  function requestScreenshotGate(session: BrowserSession, tabId: string, documentId: string, region: string, requestId?: string) {
    const consent = requestId ? session.screenshots.consents.get(requestId) : undefined;
    if (consent && consent.tabId === tabId && consent.documentId === documentId && consent.region === region && consent.generation === session.generation) {
      session.screenshots.consents.delete(requestId!);
      emitState(session);
      return { approved: true as const };
    }
    const pending = session.screenshots.pending;
    const id = requestId ?? (pending && pending.tabId === tabId && pending.documentId === documentId && pending.region === region ? pending.requestId : crypto.randomUUID());
    if (!pending || pending.requestId !== id || pending.tabId !== tabId || pending.documentId !== documentId || pending.region !== region) {
      session.screenshots.pending = { requestId: id, tabId, documentId, region, requestedAt: now() };
      emitState(session);
      log("screenshot", "paused");
    }
    return { approved: false as const, data: { screenshot: { granted: false, bytes: 0, requestId: id, region } } };
  }

  /** 敏感区域先遮蔽再截图：密码、一次性口令与标记为敏感的字段被不透明遮罩覆盖。 */
  async function captureIsolatedScreenshot(tab: Tab) {
    const selector = `input[type="password"], input[autocomplete*="one-time-code"], input[autocomplete*="password"], textarea[autocomplete*="one-time-code"], [data-sensitive], [data-evg-sensitive]`;
    const maskedRegions = await tab.page.evaluate(function (selector: string) {
      const scope = globalThis as unknown as {
        document: {
          querySelectorAll(selector: string): ArrayLike<{ getBoundingClientRect(): { left: number; top: number; width: number; height: number } }>;
          createElement(tag: string): { id: string; style: { cssText: string }; appendChild(child: unknown): void };
          documentElement: { appendChild(child: unknown): void };
          getElementById(id: string): { remove(): void } | null;
        };
      };
      const doc = scope.document;
      doc.getElementById("__evgSensitiveMask")?.remove();
      const overlay = doc.createElement("div");
      overlay.id = "__evgSensitiveMask";
      overlay.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647";
      let count = 0;
      for (const node of Array.from(doc.querySelectorAll(selector))) {
        const rect = node.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        const mask = doc.createElement("div");
        mask.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;background:#111;`;
        overlay.appendChild(mask);
        count += 1;
      }
      doc.documentElement.appendChild(overlay);
      return count;
    }, selector).catch(() => 0);
    try {
      const image = await tab.page.screenshot({ type: "jpeg", quality: 80, encoding: "base64" });
      return { image, maskedRegions };
    } finally {
      await tab.page.evaluate(function () {
        const scope = globalThis as unknown as { document: { getElementById(id: string): { remove(): void } | null } };
        scope.document.getElementById("__evgSensitiveMask")?.remove();
      }).catch(() => {});
    }
  }

  /** 原生标签动作返回 429/403：按来源冷却；已知 Retry-After 到期后可重新读，未知期/403 停到本人恢复。 */
  function applyNativeRateLimit(session: BrowserSession, origin: string | undefined, status: number | undefined, retryAfter: string | undefined) {
    if (!status || ![403, 429].includes(status) || !origin) return;
    const paused = originGate.pause(origin, { status, ...(retryAfter ? { retryAfter } : {}) });
    // ACT: 403 或没有可靠期限的限流停到本人恢复，不换身份/备用端点重试。
    const manualRecovery = status === 403 || paused === undefined || !Number.isFinite(paused.pausedUntil);
    if (manualRecovery) {
      originGate.pauseUntilResume(origin);
      session.blockedOrigins ??= new Set();
      session.blockedOrigins.add(origin);
      session.operator = "human";
      session.queue.preemptAuto();
      emitState(session);
    }
  }

  async function performNativeAction(session: BrowserSession, action: BrowserAction, signal: AbortSignal, onUpdate: ToolUpdate | undefined): Promise<ToolResult> {
    onUpdate?.(toolResult(session, { action: action.action, message: "浏览器正在执行操作" }));
    const native = session.native!;
    let data: Record<string, unknown> = {};
    let image: string | undefined;
    if (action.action === "close") { await closeSession(session); return toolResult(session); }
    if (native.disconnected) throw Object.assign(new Error("真实标签连接已断开，请重新配对后继续"), { code: "pairingRequired" });
    if (action.action === "open") {
      await updateState(session);
      return toolResult(session);
    }
    if (action.action === "tabs") {
      const tabs = (native.bridge.listTabs?.() ?? [native.tab]).filter(tab => tab.authorized !== false);
      if (action.offset > tabs.length) throw new Error("标签页 offset 超出内容范围");
      data = { tabs: tabs.slice(action.offset, action.offset + 20).map(tab => ({
        tabId: tab.tabId, url: isWebUrl(tab.url) ? tab.url.slice(0, 2000) : "about:blank", title: (tab.title ?? "").slice(0, 300), active: tab.tabId === native.tab.tabId,
      })), total: tabs.length, nextOffset: action.offset + 20 < tabs.length ? action.offset + 20 : null };
      return toolResult(session, data);
    }
    if (action.action === "selectTab") {
      const next = native.bridge.selectTab?.(action.tabId);
      if (!next || next.tabId !== action.tabId) throw new Error("标签页不属于已授权标签");
      if (next.tabId !== native.tab.tabId) {
        native.tab = { ...next, documentId: next.documentId ?? crypto.randomUUID() };
        native.documentId = native.tab.documentId!;
        native.projectionId = undefined;
        clearRefs(session);
        clearScreenshotState(session);
        session.state = { ...session.state, tabId: native.tab.tabId };
      }
      await updateState(session);
      return toolResult(session);
    }
    if (action.action === "closeTab") {
      const tabId = action.tabId ?? native.tab.tabId;
      native.bridge.closeTab?.(tabId);
      if (tabId === native.tab.tabId) {
        const next = native.bridge.currentTab();
        if (next) {
          native.tab = { ...next, documentId: next.documentId ?? crypto.randomUUID() };
          native.documentId = native.tab.documentId!;
          native.projectionId = undefined;
          clearRefs(session);
          clearScreenshotState(session);
        } else {
          await closeSession(session);
          return toolResult(session);
        }
      }
      await updateState(session);
      return toolResult(session);
    }
    signal.throwIfAborted();
    // ACT: 原生标签只把白名单动作映射为一次受权调用；不支持的动作明确 manualRequired，不改走隔离浏览器。
    const actionPlan = native.bridge.supportedActions
      ? mapNativeTabAction(action, native.bridge.supportedActions)
      : { command: undefined as NativeTabActionName | undefined, action };
    if ("manualRequired" in actionPlan) throw manualRequiredError(action.action);
    const mappedAction = actionPlan.action as BrowserAction;
    let result: NativeActionResult;
    try {
      // ACT: 写动作带上最近一次投影标识；扩展端缺投影或旧 ref 直接拒绝，不再走免投影的旧路径。
      result = await abortable(native.bridge.dispatch({ action: mappedAction, tabId: native.tab.tabId, owner: session.ownerKey, generation: session.generation, ...(native.projectionId !== undefined ? { projectionId: native.projectionId } : {}), signal }), signal);
    } catch (error) {
      if ((error as { code?: string }).code === "pairingRequired") {
        native.disconnected = true;
        syncControlState(session);
        emitState(session);
      }
      // ACT: 原生端抛出 429/403 时同样落到来源冷却，写请求不自动重试。
      applyNativeRateLimit(session, safeOrigin(mappedAction.action === "navigate" || mappedAction.action === "open" || mappedAction.action === "newTab" ? mappedAction.url : session.state.url), (error as { status?: number; retryAfter?: string } | undefined)?.status, (error as { status?: number; retryAfter?: string } | undefined)?.retryAfter);
      throw error;
    }
    applyNativeRateLimit(session, safeOrigin(mappedAction.action === "navigate" || mappedAction.action === "open" || mappedAction.action === "newTab" ? mappedAction.url : session.state.url), result.status, result.retryAfter);
    if (result.tab) {
      const documentId = result.tab.documentId ?? native.documentId;
      if (result.tab.tabId !== native.tab.tabId || documentId !== native.documentId) {
        clearRefs(session);
        clearScreenshotState(session);
        native.projectionId = undefined;
      }
      native.tab = { ...result.tab, documentId };
      native.documentId = documentId;
    }
    if (result.state) session.state = { ...session.state, ...result.state };
    data = result.data ?? {};
    image = result.image;
    // 只读投影建立新的投影标识；之后写动作必须携带同一标识。
    if (mappedAction.action === "snapshot" || mappedAction.action === "read") {
      if (typeof data.projectionId === "string" && data.projectionId) native.projectionId = data.projectionId;
      else native.projectionId = undefined;
    }
    // ACT: 挑战/需本人确认的暂停结果沿真实链路回到人工接管与来源冷却，不只返回给调用方看一眼。
    const pausedReason = data.status === "paused" && typeof data.reason === "string" ? data.reason : undefined;
    if (pausedReason === "challengeRequired" || pausedReason === "needsUserConfirmation") {
      const origin = safeOrigin(session.state.url);
      if (pausedReason === "challengeRequired" && origin) {
        originGate.pauseUntilResume(origin);
        session.blockedOrigins ??= new Set();
        session.blockedOrigins.add(origin);
      }
      session.operator = "human";
      session.queue.preemptAuto();
      emitState(session);
    }
    await updateState(session).catch(() => {});
    return toolResult(session, data, image);
  }

  async function performAction(session: BrowserSession, action: BrowserAction, signal: AbortSignal, onUpdate: ToolUpdate | undefined, origin: string | undefined): Promise<ToolResult> {
    if (action.action === "screenshot") {
      const tabId = session.native ? session.native.tab.tabId : session.state.tabId;
      const documentId = session.native ? session.native.documentId : session.tabs.get(tabId)?.documentId ?? "";
      const region = action.region ?? "full";
      const gate = requestScreenshotGate(session, tabId, documentId, region, action.requestId);
      if (!gate.approved) return toolResult(session, gate.data);
      let image: string;
      let data: Record<string, unknown>;
      if (session.native) {
        if (session.native.disconnected) throw Object.assign(new Error("真实标签连接已断开，请重新配对后继续"), { code: "pairingRequired" });
        const result = await abortable(session.native.bridge.dispatch({ action, tabId, owner: session.ownerKey, generation: session.generation, signal }), signal);
        if (!result.image) throw new Error("截图未返回图像");
        image = result.image;
        data = { screenshot: { granted: true, bytes: Math.floor(image.length * 3 / 4), maskedRegions: Number(result.data?.maskedRegions ?? 0) } };
      } else {
        const tab = session.tabs.get(tabId);
        if (!tab || tab.page.isClosed()) throw new Error("浏览器没有可用标签页，请重新 open");
        const captured = await captureIsolatedScreenshot(tab);
        image = captured.image;
        data = { screenshot: { granted: true, bytes: Math.floor(image.length * 3 / 4), maskedRegions: captured.maskedRegions } };
      }
      signal.throwIfAborted();
      await updateState(session).catch(() => {});
      return toolResult(session, data, image);
    }
    onUpdate?.(toolResult(session, { action: action.action, message: "浏览器正在执行操作" }));
    if (action.action === "close") { await closeSession(session); return toolResult(session); }
    if (session.native) return performNativeAction(session, action, signal, onUpdate);
    let tab = session.tabs.get(session.state.tabId);
    if (!tab || tab.page.isClosed()) throw new Error("浏览器没有可用标签页，请重新 open");
    if (["navigate", "newTab", "click", "hover", "type", "pressKey", "scroll"].includes(action.action)) {
      tab.inputVersion++;
      await releaseInput(tab);
    }
    let data: Record<string, unknown> = {};
    let image: string | undefined;
    if (action.action === "newTab") {
      tab = await watchPage(session, await session.context!.newPage());
      signal.throwIfAborted();
      await activateTab(session, tab);
    }
    signal.throwIfAborted();
    if (action.action === "navigate" || ((action.action === "open" || action.action === "newTab") && action.url)) {
      const response = await tab.page.goto(action.url!, { waitUntil: "domcontentloaded" });
      // ACT: 按请求目标与最终响应来源分别归属冷却：429 只停目标/响应来源，不误停跳转前的旧站。
      const finalUrl = response?.url() || tab.page.url();
      const pageTitle = await tab.page.title().catch(() => "");
      const pause = navigationPauseDecision({
        status: response?.status(),
        retryAfter: response ? response.headers()["retry-after"] ?? null : null,
        now: now(),
        url: finalUrl,
        title: pageTitle,
      });
      if (pause.pause) {
        const pauseOrigins = new Set<string>();
        if (origin) pauseOrigins.add(origin);
        const finalOrigin = safeOrigin(finalUrl);
        if (finalOrigin) pauseOrigins.add(finalOrigin);
        // ACT: 只有 Retry-After 给出的期限会自动到期；403、挑战页和缺失/无效期限都要停到本人恢复。
        const knownDeadline = pause.source === "retryAfter";
        for (const value of pauseOrigins) {
          if (knownDeadline) originGate.pauseUntil(value, pause.until);
          else originGate.pauseUntilResume(value);
        }
        if (!knownDeadline) {
          session.blockedOrigins ??= new Set();
          for (const value of pauseOrigins) session.blockedOrigins.add(value);
        }
        data = { ...data, cooldownUntil: pause.until, cooldownOrigin: finalOrigin ?? origin };
        if (pause.handToHuman || !knownDeadline) {
          // 403 与验证页暂停并交还本人：不自动继续，等人工核对后恢复。
          session.operator = "human";
          session.queue.preemptAuto();
          emitState(session);
        }
      }
    } else if (action.action === "snapshot") {
      await refreshTabViewport(session, tab);
      data = await snapshot(session, tab.page, action.offset, signal);
    } else if (action.action === "read") {
      data = await tab.page.$eval("body", (body, offset) => {
        const text = body.innerText;
        if (offset > text.length) throw new Error("正文 offset 超出内容范围");
        let end = Math.min(offset + 12000, text.length);
        const last = text.charCodeAt(end - 1);
        if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
        return { text: text.slice(offset, end), offset, total: text.length, nextOffset: end < text.length ? end : null };
      }, action.offset);
    } else if (action.action === "click" || action.action === "hover" || action.action === "type") {
      const handle = session.refs.get(action.ref);
      if (!handle || !await handle.evaluate(element => element.isConnected)) throw new Error("元素引用已失效，请重新读取 snapshot 后操作");
      const href = await handle.evaluate(element => element.closest("a[href]")?.getAttribute("href"));
      if (href && !isWebUrl(new URL(href, tab.page.url()).href)) throw new Error("不能打开非 HTTP/HTTPS 链接");
      signal.throwIfAborted();
      // ACT: 点击经 Puppeteer 的可操作性等待，只在目标可见、启用且位置稳定后落下；超时保留页面交回人工核对。
      if (action.action === "click") await handle.asLocator().click({ signal });
      else if (action.action === "hover") await handle.asLocator().hover({ signal });
      else await handle.asLocator().fill(action.text, { signal });
    } else if (action.action === "pressKey") {
      await pressKey(tab.page, action.key, signal);
    } else if (action.action === "scroll") {
      // ACT: 指定 ref 时滚最近可滚容器（例如页面侧边的目标列表），没有 ref 才滚页面；不再用固定中心坐标猜容器。
      const scrollRef = action.ref;
      if (scrollRef) {
        const handle = session.refs.get(scrollRef);
        if (!handle || !await handle.evaluate(element => element.isConnected)) throw new Error("元素引用已失效，请重新读取 snapshot 后操作");
        // ACT: 只按自身尺寸判定可滚，不引用 DOM 全局；找到最近的可滚祖先即可。
        const scrollable = await handle.evaluate(function (element: { scrollHeight: number; clientHeight: number; scrollWidth: number; clientWidth: number; parentElement: typeof element | null }) {
          const canScroll = (node: typeof element) => node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth;
          let node: typeof element | null = element;
          while (node) { if (canScroll(node)) return true; node = node.parentElement; }
          return false;
        });
        const target = resolveScrollTarget({ requestedRef: scrollRef, scrollableAncestors: scrollable ? [scrollRef] : [] });
        if (!target.ok) throw Object.assign(new Error("指定的滚动目标不可滚动，请重新读取快照选择列表容器"), { code: target.code });
        const delta = action.direction === "down" ? action.amount : action.direction === "up" ? -action.amount : 0;
        const horizontal = action.direction === "right" ? action.amount : action.direction === "left" ? -action.amount : 0;
        await handle.evaluate(function (element: { scrollHeight: number; clientHeight: number; scrollWidth: number; clientWidth: number; parentElement: typeof element | null; scrollBy(x: number, y: number): void }, scroll: { x: number; y: number }) {
          let node = element;
          while (node && node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth && node.parentElement) node = node.parentElement;
          node.scrollBy(scroll.x, scroll.y);
        }, { x: horizontal, y: delta });
      } else {
        const target = resolveScrollTarget({ scrollableAncestors: [], pageScrollable: true });
        if (!target.ok) throw Object.assign(new Error("当前页面不可滚动"), { code: target.code });
        await pointMouseAt(tab.page, 640, 400, signal);
        // ACT: 滚动按请求位移一次到位，不再插入随机步骤与随机等待（随机延时不能当就绪判定）。
        const scroll = deterministicScroll({
          deltaX: action.direction === "left" ? -action.amount : action.direction === "right" ? action.amount : 0,
          deltaY: action.direction === "up" ? -action.amount : action.direction === "down" ? action.amount : 0,
          signal,
        });
        await tab.page.mouse.wheel({ deltaX: scroll.deltaX, deltaY: scroll.deltaY });
      }
    } else if (action.action === "tabs") {
      const tabs = [...session.tabs.values()];
      if (action.offset > tabs.length) throw new Error("标签页 offset 超出内容范围");
      data = { tabs: await Promise.all(tabs.slice(action.offset, action.offset + 20).map(async item => ({
        tabId: item.id, url: isWebUrl(item.page.url()) ? item.page.url().slice(0, 2000) : "about:blank", title: (await item.page.title().catch(() => "")).slice(0, 300), active: item.id === session.state.tabId,
      }))), total: tabs.length, nextOffset: action.offset + 20 < tabs.length ? action.offset + 20 : null };
    } else if (action.action === "selectTab") {
      const next = session.tabs.get(action.tabId);
      if (!next) throw new Error("标签页不属于当前浏览器会话");
      await activateTab(session, next);
    } else if (action.action === "closeTab") {
      const target = action.tabId ? session.tabs.get(action.tabId) : tab;
      if (!target) throw new Error("标签页不属于当前浏览器会话");
      await target.page.close();
      if (!session.tabs.size) await closeSession(session);
      else if (!session.tabs.has(session.state.tabId)) await activateTab(session, session.tabs.values().next().value!);
    }
    signal.throwIfAborted();
    await updateState(session);
    return toolResult(session, data, image);
  }

  async function listTabSummaries(session: BrowserSession): Promise<BrowserTabSummary[]> {
    if (session.native) {
      const tabs = (session.native.bridge.listTabs?.() ?? [session.native.tab]).filter(tab => tab.authorized !== false);
      return tabs.map(tab => ({ tabId: tab.tabId, url: isWebUrl(tab.url) ? tab.url.slice(0, 2000) : "about:blank", title: (tab.title ?? "").slice(0, 300), active: tab.tabId === session.native!.tab.tabId }));
    }
    return Promise.all([...session.tabs.values()].slice(0, 20).map(async tab => ({
      tabId: tab.id, url: isWebUrl(tab.page.url()) ? tab.page.url().slice(0, 2000) : "about:blank", title: (await tab.page.title().catch(() => "")).slice(0, 300), active: tab.id === session.state.tabId,
    })));
  }

  /** 面板标签操作：复用会话与标签字段，只回传当前会话的受权标签。 */
  async function changeTabs(session: BrowserSession, input: Extract<BrowserInput, { type: "tabs" | "newTab" | "closeTab" | "selectTab" }>): Promise<BrowserInputState> {
    if (session.native) {
      const native = session.native;
      if (native.disconnected) throw Object.assign(new Error("真实标签连接已断开，请重新配对后继续"), { status: 409, code: "pairingRequired" });
      const adopt = (next: NativeTabInfo) => {
        if (next.tabId !== native.tab.tabId || (next.documentId && next.documentId !== native.documentId)) {
          clearRefs(session);
          clearScreenshotState(session);
          native.projectionId = undefined;
        }
        native.tab = { ...next, documentId: next.documentId ?? (next.tabId === native.tab.tabId ? native.documentId : crypto.randomUUID()) };
        native.documentId = native.tab.documentId!;
        session.state = { ...session.state, tabId: native.tab.tabId };
        emitState(session);
      };
      if (input.type === "selectTab") {
        const next = native.bridge.selectTab?.(input.tabId);
        if (!next || next.tabId !== input.tabId) throw Object.assign(new Error("标签页不属于已授权标签"), { status: 404 });
        adopt(next);
        await updateState(session).catch(() => {});
      } else if (input.type === "newTab") {
        const next = native.bridge.newTab?.(input.url);
        if (!next) throw Object.assign(new Error("真实标签暂不支持新建标签"), { status: 400 });
        adopt(next);
        await updateState(session).catch(() => {});
      } else if (input.type === "closeTab") {
        const tabId = input.tabId ?? native.tab.tabId;
        native.bridge.closeTab?.(tabId);
        if (tabId === native.tab.tabId) {
          const next = native.bridge.currentTab();
          if (!next) { await closeSession(session); return { ...session.state }; }
          adopt(next);
          await updateState(session).catch(() => {});
        }
      }
      return { ...session.state, tabs: await listTabSummaries(session) };
    }
    if (input.type === "selectTab") {
      const next = session.tabs.get(input.tabId);
      if (!next) throw Object.assign(new Error("标签页不属于当前浏览器会话"), { status: 404 });
      await activateTab(session, next);
    } else if (input.type === "newTab") {
      const tab = await watchPage(session, await session.context!.newPage());
      await activateTab(session, tab);
      if (input.url) await tab.page.goto(input.url, { waitUntil: "domcontentloaded" });
    } else if (input.type === "closeTab") {
      const target = input.tabId ? session.tabs.get(input.tabId) : session.tabs.get(session.state.tabId);
      if (!target) throw Object.assign(new Error("标签页不属于当前浏览器会话"), { status: 404 });
      await target.page.close();
      if (!session.tabs.size) await closeSession(session);
      else if (!session.tabs.has(session.state.tabId)) await activateTab(session, session.tabs.values().next().value!);
    }
    return { ...session.state, tabs: await listTabSummaries(session) };
  }

  function approveScreenshot(session: BrowserSession, requestId: string, region: string): BrowserInputState {
    const pending = session.screenshots.pending;
    if (!pending || pending.requestId !== requestId) throw Object.assign(new Error("截图请求不存在或已失效"), { status: 404, code: "screenshotRequestMissing" });
    if (pending.region !== region) throw Object.assign(new Error("批准区域与预览范围不一致，请重新预览"), { status: 409, code: "screenshotRegionMismatch" });
    session.screenshots.consents.set(requestId, { requestId, tabId: pending.tabId, documentId: pending.documentId, region, generation: session.generation, approvedAt: now() });
    session.screenshots.pending = undefined;
    emitState(session);
    return { ...session.state };
  }

  function rejectScreenshot(session: BrowserSession, requestId: string): BrowserInputState {
    if (session.screenshots.pending?.requestId === requestId) {
      session.screenshots.pending = undefined;
      emitState(session);
    }
    return { ...session.state };
  }

  /** 用户本人点击截图并确认：只截本次一张，敏感区域先遮蔽。 */
  async function userScreenshot(session: BrowserSession, tabId: string, signal?: AbortSignal): Promise<BrowserInputState> {
    if (session.native) {
      const native = session.native;
      if (native.disconnected) throw Object.assign(new Error("真实标签连接已断开，请重新配对后继续"), { status: 409, code: "pairingRequired" });
      if (native.tab.tabId !== tabId) throw Object.assign(new Error("标签页已切换，请等待新画面后重试"), { status: 409 });
      if (!native.bridge.dispatch) throw Object.assign(new Error("真实标签暂不支持截图"), { status: 400 });
      const result = await abortable(native.bridge.dispatch({ action: { action: "screenshot", region: "full" }, tabId, owner: session.ownerKey, generation: session.generation, signal }), signal);
      if (!result.image) throw new Error("截图未返回图像");
      return { ...session.state, screenshot: { data: result.image, mimeType: "image/jpeg", bytes: Math.floor(result.image.length * 3 / 4), maskedRegions: Number(result.data?.maskedRegions ?? 0) } };
    }
    const tab = session.tabs.get(tabId);
    if (!tab || tab.page.isClosed() || session.state.tabId !== tabId) throw Object.assign(new Error("标签页已切换，请等待新画面后重试"), { status: 409 });
    const captured = await captureIsolatedScreenshot(tab);
    signal?.throwIfAborted();
    await updateState(session).catch(() => {});
    return { ...session.state, screenshot: { data: captured.image, mimeType: "image/jpeg", bytes: Math.floor(captured.image.length * 3 / 4), maskedRegions: captured.maskedRegions } };
  }

  /** 真实标签上的人工输入：转交原生连接；超时保留页面并进入待核对。 */
  async function nativeInput(session: BrowserSession, tabId: string, input: BrowserInput, signal?: AbortSignal): Promise<BrowserInputState> {
    const native = session.native!;
    if (input.type === "release") return { ...session.state };
    if (native.disconnected) throw Object.assign(new Error("真实标签连接已断开，请重新配对后继续"), { status: 409, code: "pairingRequired" });
    if (native.tab.tabId !== tabId) throw Object.assign(new Error("标签页已切换，请等待新画面后重试"), { status: 409 });
    if (isTakeoverInput(input)) markHumanInput(session);
    const inputOrigin = safeOrigin(session.state.url);
    // ACT: 真实标签输入同样受来源冷却限制：429/403 暂停期间不派发，写输入不自动重试。
    if (inputOrigin && originGate.isPaused(inputOrigin)) throw Object.assign(new Error("该来源处于冷却中，请稍后或人工恢复后再试"), { code: "originPaused", origin: inputOrigin });
    if (!native.bridge.sendInput) throw Object.assign(new Error("真实标签暂不支持该输入"), { status: 400, code: "inputUnsupported" });
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const result = await abortable(native.bridge.sendInput({ input, tabId, owner: session.ownerKey, generation: session.generation, signal: requestSignal }), requestSignal);
      applyNativeRateLimit(session, inputOrigin, result.status, result.retryAfter);
      if (result.tab) {
        if (result.tab.tabId !== native.tab.tabId || (result.tab.documentId && result.tab.documentId !== native.documentId)) {
          clearRefs(session);
          clearScreenshotState(session);
          native.documentId = result.tab.documentId ?? crypto.randomUUID();
          native.projectionId = undefined;
        }
        native.tab = { ...result.tab, documentId: native.documentId };
      }
      if (result.state) session.state = { ...session.state, ...result.state };
      await updateState(session).catch(() => {});
      return { ...session.state };
    } catch (error) {
      applyNativeRateLimit(session, inputOrigin, (error as { status?: number; retryAfter?: string } | undefined)?.status, (error as { status?: number; retryAfter?: string } | undefined)?.retryAfter);
      if (timeout.aborted || (error as { name?: string }).name === "TimeoutError") {
        session.generation += 1;
        session.reconcileRequired = "浏览器输入超时，结果未知，请核对页面后恢复";
        session.queue.preemptAuto();
        emitState(session);
        throw Object.assign(new Error("浏览器输入超时，已保留页面，请核对后再恢复"), { status: 504, code: "inputTimeout" });
      }
      throw error;
    }
  }

  return {
    async execute(cwd: string, ownerSessionId: string, args: Record<string, unknown>, config: Record<string, unknown>, signal?: AbortSignal, onUpdate?: ToolUpdate): Promise<ToolResult> {
      const action = browserActionSchema.parse(args);
      const settings = browserConfigSchema.parse(config);
      if (shuttingDown) throw new Error("浏览器运行时正在关闭");
      if (!ownerSessionId) throw new Error("浏览器操作缺少 Agent 会话身份");
      const directory = resolve(cwd);
      const ownerKey = JSON.stringify([directory, ownerSessionId]);
      const timeout = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      requestSignal.throwIfAborted();
      let session: BrowserSession | undefined;
      let pendingSession: Promise<BrowserSession> | undefined;
      const cancelled = Promise.withResolvers<never>();
      const abort = () => {
        const timedOut = timeout.aborted;
        const reason = timedOut ? new Error("浏览器操作超时，结果未知，请核对页面后再继续") : requestSignal.reason;
        // ACT: 取消/接管/超时只停派并把在途动作标成待核对，保留用户页面；只有明确关闭才释放会话。
        const outcome = resolveSessionAbort(timedOut ? "timeout" : "taskCancelled");
        if (outcome.action === "closeSession") {
          if (session) void closeSession(session).then(() => cancelled.reject(reason), cancelled.reject);
          else cancelled.reject(reason);
          return;
        }
        if (session) {
          // ACT: 超时也留页面：抬高代次并标待核对，人工恢复后才接受新代次动作。
          if (!session.closed) {
            session.generation += 1;
            session.reconcileRequired = outcome.reason;
            session.queue.preemptAuto();
            emitState(session);
          }
        } else if (pendingSession && owners.get(ownerKey) === pendingSession) owners.delete(ownerKey);
        cancelled.reject(Object.assign(reason instanceof Error ? reason : new Error(outcome.reason), { code: "browserReconcileRequired", reconcileRequired: true }));
      };
      requestSignal.addEventListener("abort", abort, { once: true });
      try {
        const operation = (async () => {
          if (action.browserSessionId) {
            const existing = sessions.get(action.browserSessionId);
            if (!existing || existing.ownerKey !== ownerKey) throw new Error("浏览器会话不存在，或不属于当前 Agent 对话");
            session = existing;
          } else {
            const readinessMessage = {
              pairingRequired: "真实标签尚未在本机配对，请先在桌面端授权当前标签",
              isolatedNotChosen: "隔离模式需要明确选择并在桌面端配对",
              launchNotAllowed: "尚未配对，无法启动浏览器",
            } as const;
            let pending = owners.get(ownerKey);
            if (pending) {
              const existing = await pending.catch(() => undefined);
              if (existing && !existing.closed && existing.mode !== settings.mode) {
                if (action.action !== "open") throw Object.assign(new Error("当前浏览器会话模式与请求模式不一致，请先调用 open 切换"), { code: "modeMismatch" });
                // ACT: 只有原会话已断开/关闭时，用户显式选择另一模式才切换；启动失败不回退到原模式。
                if (!existing.native?.disconnected) throw Object.assign(new Error("当前浏览器会话仍在运行，请先关闭会话后再选择其它模式"), { code: "modeMismatch" });
                const nextReadiness = browserReadiness(settings);
                if (!nextReadiness.ready) throw Object.assign(new Error(readinessMessage[nextReadiness.code]), { code: nextReadiness.code });
                await closeSession(existing);
                owners.delete(ownerKey);
                pending = undefined;
              }
            }
            if (!pending) {
              if (action.action !== "open") throw new Error("请先调用 open 打开浏览器");
              const readiness = browserReadiness(settings);
              if (!readiness.ready) throw Object.assign(new Error(readinessMessage[readiness.code]), { code: readiness.code });
              // ACT: 启动前分流：真实标签只把受权动作投递给已绑定原生连接，不启动浏览器进程；隔离模式独立上下文。
              pending = settings.mode === "activeTab"
                ? createNativeSession(directory, ownerKey, requestSignal)
                : createSession(directory, ownerKey, settings.executablePath, requestSignal, "isolated");
              owners.set(ownerKey, pending);
              void pending.catch(() => { if (owners.get(ownerKey) === pending) owners.delete(ownerKey); });
            }
            pendingSession = pending;
            session = await pending;
          }
          if (requestSignal.aborted) {
            if (session && !session.closed) {
              session.generation += 1;
              session.reconcileRequired = "浏览器操作超时，结果未知，请核对页面后再继续";
              emitState(session);
            }
            requestSignal.throwIfAborted();
          }
          const current = session;
          return enqueue(current, () => perform(current, action, requestSignal, onUpdate));
        })();
        return await Promise.race([operation, cancelled.promise]);
      } catch (error) {
        // 取消与超时由 abort 统一处理为待核对；这里不再连带关闭用户页面。
        throw error;
      } finally { requestSignal.removeEventListener("abort", abort); }
    },
    async input(cwd: string, browserSessionId: string, tabId: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<BrowserInputState> {
      const input = browserInputSchema.parse(args);
      const session = sessions.get(browserSessionId);
      if (!session || session.cwd !== resolve(cwd) || session.closed) throw Object.assign(new Error("浏览器会话不存在或已关闭"), { status: 404 });
      if (shuttingDown) throw new Error("浏览器运行时正在关闭");
      // 接管/恢复在队列之外立即生效：即使自动动作在途也要先停发。
      if (input.type === "takeover") {
        const state = takeOver(session);
        log("takeover", "ok");
        if (!session.native) {
          const tab = session.tabs.get(tabId);
          if (tab) queueInputRelease(session, tab);
        }
        return state;
      }
      if (input.type === "resume") {
        const state = resumeControl(session, input.acknowledge);
        log("resume", "ok");
        return state;
      }
      if (input.type === "screenshotApproval") {
        const state = approveScreenshot(session, input.requestId, input.region);
        log("screenshotApproval", "ok");
        return state;
      }
      if (input.type === "screenshotReject") {
        const state = rejectScreenshot(session, input.requestId);
        log("screenshotReject", "paused");
        return state;
      }
      if (input.type === "screenshot") {
        const state = await userScreenshot(session, tabId, signal);
        log("screenshot", "ok");
        return state;
      }
      if (input.type === "tabs" || input.type === "newTab" || input.type === "closeTab" || input.type === "selectTab") {
        const state = await changeTabs(session, input);
        log(input.type, "ok");
        return state;
      }
      if (session.native) return nativeInput(session, tabId, input, signal);
      // ACT: 旧坐标版本在接管之前就拒绝，不把过期帧点击算成人工操作。
      if ((input.type === "mouse" || input.type === "click" || input.type === "wheel") && input.coordinateVersion !== undefined) {
        const pointerTab = session.tabs.get(tabId);
        if (pointerTab) {
          await refreshTabViewport(session, pointerTab);
          if (!pointerTab.viewport.accept(input.coordinateVersion)) {
            log("input", "paused");
            throw Object.assign(new Error("页面缩放或可视区已变化，请等待新画面后重试"), { status: 409, code: "browserCoordinatesStale" });
          }
        }
      }
      // ACT: 人工输入一到就先停发自动动作并抬高代次；在途自动回执按旧代次作废。
      if (isTakeoverInput(input)) markHumanInput(session);
      const originalTab = session.tabs.get(tabId);
      const navigationVersion = originalTab?.navigationVersion;
      const inputVersion = originalTab?.inputVersion;
      if (input.type === "release" && originalTab) originalTab.inputVersion++;
      const timeout = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal && input.type !== "release" ? AbortSignal.any([signal, timeout]) : timeout;
      requestSignal.throwIfAborted();
      const cancelled = Promise.withResolvers<never>();
      let started = false;
      let timedOut = false;
      const abort = () => {
        if (timeout.aborted) {
          timedOut = true;
          // ACT: 手动输入超时保留页面：抬高代次并标待核对，不关闭用户标签。
          if (!session.closed) {
            session.generation += 1;
            session.reconcileRequired = "浏览器输入超时，结果未知，请核对页面后恢复";
            session.queue.preemptAuto();
            emitState(session);
          }
          cancelled.reject(Object.assign(new Error("浏览器输入超时，已保留页面，请核对后再恢复"), { status: 504, code: "inputTimeout" }));
          return;
        }
        if (input.type !== "release") {
          if (originalTab && originalTab.inputVersion === inputVersion && (input.type === "mouse" || input.type === "key" && input.event !== "press")) queueInputRelease(session, originalTab);
          if (!started) cancelled.reject(requestSignal.reason);
        }
      };
      signal?.addEventListener("abort", abort, { once: true });
      timeout.addEventListener("abort", abort, { once: true });
      try {
        const operation = enqueue(session, async () => {
          requestSignal.throwIfAborted();
          if (session.closed || sessions.get(browserSessionId) !== session) throw Object.assign(new Error("浏览器会话已关闭"), { status: 404 });
          const tab = session.tabs.get(tabId);
          if (input.type === "release") {
            if (tab) await releaseInput(tab);
            return { ...session.state };
          }
          const checkTab = () => {
            timeout.throwIfAborted();
            if (session.state.tabId !== tabId || !tab || tab.page.isClosed()) throw Object.assign(new Error("标签页已切换，请等待新画面后重试"), { status: 409 });
            if (tab !== originalTab || tab.navigationVersion !== navigationVersion || tab.inputVersion !== inputVersion) throw Object.assign(new Error("页面或输入状态已变化，请等待新画面后重试"), { status: 409 });
            return tab;
          };
          const current = checkTab();
          started = true;
          await refreshTabViewport(session, current);
          // ACT: 缩放或可视区变化后旧坐标版本作废，旧坐标动作 0 次执行。
          if ((input.type === "mouse" || input.type === "click" || input.type === "wheel") && input.coordinateVersion !== undefined && !current.viewport.accept(input.coordinateVersion)) {
            throw Object.assign(new Error("页面缩放或可视区已变化，请等待新画面后重试"), { status: 409, code: "browserCoordinatesStale" });
          }
          if (!(input.type === "mouse" && input.event !== "down") && !(input.type === "key" && input.event === "up")) clearRefs(session);
          try {
            if (input.type === "mouse" || input.type === "click" || input.type === "wheel") {
              const viewport = current.page.viewport()!;
              const frame = session.frame?.tabId === tabId ? session.frame : viewport;
              if ((input.type !== "mouse" || input.event === "down") && (input.x < 0 || input.y < 0 || input.x >= frame.width || input.y >= frame.height)) throw Object.assign(new Error("输入坐标超出浏览器画面"), { status: 400 });
              const client = await current.page.createCDPSession();
              try {
                const { cssVisualViewport } = await client.send("Page.getLayoutMetrics");
                checkTab();
                await syncModifiers(current, input.modifiers);
                checkTab();
                // 人工滚轮定位到指针位置后按原事件转发一次；不拆分、不合成轨迹、不插随机延时。
                await current.page.mouse.move(input.x * cssVisualViewport.clientWidth / frame.width, input.y * cssVisualViewport.clientHeight / frame.height, { steps: 1 });
                checkTab();
                if (input.type === "wheel") {
                  await current.page.mouse.wheel({ deltaX: input.deltaX, deltaY: input.deltaY });
                  checkTab();
                } else {
                  // 当前 Puppeteer 的 down/up 原生支持 clickCount，但公开类型省略了它；保持每次按下/抬起各一个事件。
                  const options = { button: input.button, clickCount: input.clickCount };
                  if (input.type === "click") {
                    try { await current.page.mouse.down(options); }
                    finally { await current.page.mouse.up(options); }
                  } else if (input.event === "down") {
                    current.inputButtons.add(input.button);
                    await current.page.mouse.down(options);
                  } else if (input.event === "up" && current.inputButtons.delete(input.button)) await current.page.mouse.up(options);
                }
              } finally { await client.detach().catch(() => {}); }
            } else if (input.type === "key") {
              await syncModifiers(current, input.modifiers, input.key);
              checkTab();
              if (input.event === "press") await pressKey(current.page, input.key, timeout);
              else if (input.event === "down") { current.inputKeys.add(input.key as KeyInput); await current.page.keyboard.down(input.key as KeyInput); }
              else { current.inputKeys.delete(input.key as KeyInput); await current.page.keyboard.up(input.key as KeyInput); }
            } else if (input.type === "text") await current.page.keyboard.sendCharacter(input.text);
            else {
              await releaseInput(current);
              checkTab();
              current.inputVersion++;
              if (input.type === "navigate") await current.page.goto(input.url, { waitUntil: "domcontentloaded" });
              else if (input.type === "back") await current.page.goBack({ waitUntil: "domcontentloaded" });
              else if (input.type === "forward") await current.page.goForward({ waitUntil: "domcontentloaded" });
              else await current.page.reload({ waitUntil: "domcontentloaded" });
              await updateState(session);
            }
            timeout.throwIfAborted();
            if (input.type === "click" || input.type === "wheel" || input.type === "key" || input.type === "text" || input.type === "mouse" && input.event !== "move") void updateState(session).catch(() => {});
            return { ...session.state };
          } catch (error) {
            current.inputVersion++;
            await releaseInput(current);
            if (error instanceof Error && error.message.startsWith("Unknown key:")) throw Object.assign(new Error("不支持此按键"), { status: 400 });
            throw error;
          }
        // ACT: release 同样算人工操作。它是用户在面板上松手/失焦时的收尾，
        // 若排到助手操作之后，按住的键会被带进助手那一次工具执行里。
        }, true);
        operation.catch(() => {});
        return await Promise.race([operation, cancelled.promise]);
      } catch (error) {
        if (timedOut || timeout.aborted || error instanceof Error && error.name === "TimeoutError") {
          throw Object.assign(new Error("浏览器输入超时，已保留页面，请核对后再恢复"), { status: 504, code: "inputTimeout", cause: error });
        }
        throw error;
      } finally {
        signal?.removeEventListener("abort", abort);
        timeout.removeEventListener("abort", abort);
      }
    },
    getSession(cwd: string, browserSessionId: string): BrowserSessionState | undefined {
      const session = sessions.get(browserSessionId);
      return session && session.cwd === resolve(cwd) && !session.closed ? { ...session.state } : undefined;
    },
    hasOwner(cwd: string, ownerSessionId: string, browserSessionId: string) {
      const session = sessions.get(browserSessionId);
      return !!session && !session.closed && session.ownerKey === JSON.stringify([resolve(cwd), ownerSessionId]);
    },
    subscribe(cwd: string, browserSessionId: string, listener: (event: BrowserStreamEvent) => void) {
      const session = sessions.get(browserSessionId);
      if (!session || session.cwd !== resolve(cwd) || session.closed) throw new Error("浏览器会话不存在或已关闭");
      const subscriber: Subscriber = { listener, scheduled: false };
      session.subscribers.add(subscriber);
      listener({ type: "state", session: { ...session.state } });
      if (session.frame) emit(session, session.frame);
      refreshStream(session);
      return () => {
        session.subscribers.delete(subscriber);
        subscriber.frame = undefined;
        if (!session.subscribers.size) for (const tab of session.tabs.values()) queueInputRelease(session, tab);
        refreshStream(session);
      };
    },
    async closeOwner(cwd: string, ownerSessionId: string) {
      const ownerKey = JSON.stringify([resolve(cwd), ownerSessionId]);
      const pending = owners.get(ownerKey);
      owners.delete(ownerKey);
      const closing = [...sessions.values()].filter(session => session.ownerKey === ownerKey).map(session => closeSession(session));
      if (pending) closing.push(pending.then(session => closeSession(session), () => {}));
      await Promise.all(closing);
    },
    async closeAll() {
      shuttingDown = true;
      const closingSessions = Promise.allSettled([...sessions.values()].map(session => closeSession(session)));
      const opened = await Promise.allSettled(browsers.values());
      await Promise.allSettled(opened.map(async result => {
        if (result.status !== "fulfilled") return;
        const browser = result.value;
        const closing = browser.close();
        const timer = setTimeout(() => { browser.process()?.kill("SIGKILL"); }, 3000);
        try { await closing; } finally { clearTimeout(timer); }
      }));
      await closingSessions;
      browsers.clear();
      owners.clear();
    },
  };
}

export default createBrowserRuntime;
