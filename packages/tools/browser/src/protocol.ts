import { z } from "zod";

const webUrl = z.url().refine(value => {
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}, "仅支持不含账号密码的 HTTP/HTTPS 网页地址");
const sessionFields = { browserSessionId: z.uuid().optional() };
const ref = z.string().min(1).max(100);

export const browserModes = ["activeTab", "isolated"] as const;
export type BrowserMode = (typeof browserModes)[number];

export const browserConfigSchema = z.strictObject({
  executablePath: z.string().trim().max(4096).default(""),
  // ACT: 缺省只操作当前标签；隔离模式必须由用户明确选择，不回退到启动独立浏览器进程。
  mode: z.enum(browserModes).default("activeTab"),
  /** 桌面端配对状态；未配对时动作返回 pairingRequired，而不是自动启动浏览器。 */
  paired: z.boolean().default(false),
});

/** 旧配置缺字段时按 activeTab 解析，不静默升级到隔离模式。 */
export function resolveBrowserConfig(raw: unknown) {
  const parsed = browserConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  return { executablePath: "", mode: "activeTab" as BrowserMode, paired: false };
}

export type BrowserReadiness = { ready: true; mode: BrowserMode } | { ready: false; code: "pairingRequired" | "isolatedNotChosen" | "launchNotAllowed" };

/**
 * 启动前判定：真实标签模式只走已配对的原生连接，不再为它启动浏览器进程；
 * 隔离模式必须由用户明确选择且已配对，缺省配置不启动任何进程。
 */
export function browserReadiness(config: { mode?: string; paired?: boolean; executablePath?: string } | undefined): BrowserReadiness {
  const mode = (config?.mode ?? "activeTab") as BrowserMode;
  if (mode === "isolated") return config?.paired ? { ready: true, mode } : { ready: false, code: "isolatedNotChosen" };
  if (!config?.paired) return config?.executablePath ? { ready: false, code: "pairingRequired" } : { ready: false, code: "launchNotAllowed" };
  return { ready: true, mode };
}

export const browserActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("open"), ...sessionFields, url: webUrl.optional() }),
  z.strictObject({ action: z.literal("navigate"), ...sessionFields, url: webUrl }),
  z.strictObject({ action: z.literal("snapshot"), ...sessionFields, offset: z.number().int().min(0).default(0) }),
  z.strictObject({ action: z.literal("read"), ...sessionFields, offset: z.number().int().min(0).default(0) }),
  z.strictObject({ action: z.literal("click"), ...sessionFields, ref }),
  z.strictObject({ action: z.literal("hover"), ...sessionFields, ref }),
  z.strictObject({ action: z.literal("type"), ...sessionFields, ref, text: z.string().max(20000) }),
  z.strictObject({ action: z.literal("pressKey"), ...sessionFields, key: z.string().min(1).max(50) }),
  z.strictObject({ action: z.literal("scroll"), ...sessionFields, direction: z.enum(["up", "down", "left", "right"]), amount: z.number().int().min(1).max(10000).default(600), ref: ref.optional() }),
  z.strictObject({ action: z.literal("screenshot"), ...sessionFields, requestId: z.string().min(1).max(100).optional(), region: z.string().min(1).max(500).optional() }),
  z.strictObject({ action: z.literal("tabs"), ...sessionFields, offset: z.number().int().min(0).default(0) }),
  z.strictObject({ action: z.literal("newTab"), ...sessionFields, url: webUrl.optional() }),
  z.strictObject({ action: z.literal("selectTab"), ...sessionFields, tabId: z.string().min(1).max(100) }),
  z.strictObject({ action: z.literal("closeTab"), ...sessionFields, tabId: z.string().min(1).max(100).optional() }),
  z.strictObject({ action: z.literal("close"), ...sessionFields }),
]);

export type BrowserAction = z.infer<typeof browserActionSchema>;
export type BrowserConfig = z.infer<typeof browserConfigSchema>;
const pointerFields = { x: z.number().min(0).max(100000), y: z.number().min(0).max(100000) };
const button = z.enum(["left", "right", "middle"]).default("left");
const clickCount = z.union([z.literal(1), z.literal(2)]).default(1);
const modifiers = z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).optional();
export const browserInputSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("mouse"), event: z.enum(["move", "down", "up"]), x: z.number().min(-100000).max(100000), y: z.number().min(-100000).max(100000), button, clickCount, modifiers, coordinateVersion: z.number().int().min(0).optional() }),
  z.strictObject({ type: z.literal("click"), ...pointerFields, button, clickCount, modifiers, coordinateVersion: z.number().int().min(0).optional() }),
  z.strictObject({ type: z.literal("wheel"), ...pointerFields, deltaX: z.number().min(-10000).max(10000), deltaY: z.number().min(-10000).max(10000), modifiers, coordinateVersion: z.number().int().min(0).optional() }),
  z.strictObject({ type: z.literal("key"), key: z.string().min(1).max(50), event: z.enum(["down", "up", "press"]).default("press"), modifiers }),
  z.strictObject({ type: z.literal("text"), text: z.string().min(1).max(20000) }),
  z.strictObject({ type: z.literal("release") }),
  z.strictObject({ type: z.literal("navigate"), url: webUrl }),
  z.strictObject({ type: z.literal("back") }),
  z.strictObject({ type: z.literal("forward") }),
  z.strictObject({ type: z.literal("reload") }),
  z.strictObject({ type: z.literal("takeover") }),
  z.strictObject({ type: z.literal("resume"), acknowledge: z.literal(true) }),
  z.strictObject({ type: z.literal("tabs"), offset: z.number().int().min(0).default(0) }),
  z.strictObject({ type: z.literal("newTab"), url: webUrl.optional() }),
  z.strictObject({ type: z.literal("closeTab"), tabId: z.string().min(1).max(100).optional() }),
  z.strictObject({ type: z.literal("selectTab"), tabId: z.string().min(1).max(100) }),
  z.strictObject({ type: z.literal("screenshot") }),
  z.strictObject({ type: z.literal("screenshotApproval"), requestId: z.string().min(1).max(100), region: z.string().min(1).max(500) }),
  z.strictObject({ type: z.literal("screenshotReject"), requestId: z.string().min(1).max(100) }),
]);
export type BrowserInput = z.input<typeof browserInputSchema>;
export type BrowserViewportState = { width: number; height: number; devicePixelRatio: number; zoom: number; coordinateVersion: number };
export type BrowserOperator = "agent" | "human";
export type BrowserTabSummary = { tabId: string; url: string; title: string; active: boolean };
export type BrowserPendingScreenshot = { requestId: string; tabId: string; documentId: string; region: string; requestedAt: number };
export type BrowserSessionState = {
  browserSessionId: string;
  tabId: string;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  status: "running" | "closed";
  /** 当前操作者；人工接管后自动派发为 0。 */
  operator: BrowserOperator;
  /** 人工接管/超时/恢复都会原子抬高代次，旧代次回执不能恢复控制权。 */
  generation: number;
  /** 在途动作结果未知，须人工核对后显式恢复。 */
  reconcileRequired: boolean;
  reconcileReason?: string;
  /** 等待本人预览并批准的截图请求；批准一次只允许一张。 */
  pendingScreenshot?: BrowserPendingScreenshot;
  /** 当前标签的实际可视区、缩放与坐标版本；缩放变化后旧坐标作废。 */
  viewport?: BrowserViewportState;
};
/** 输入接口的返回：会话状态 + 本次人工动作的可选结果（标签列表、截图预览）。 */
export type BrowserInputState = BrowserSessionState & {
  tabs?: BrowserTabSummary[];
  screenshot?: { data: string; mimeType: "image/jpeg"; bytes: number; maskedRegions: number } | { granted: false; bytes: 0; requestId: string; region: string };
};
export type BrowserStreamEvent =
  | { type: "state"; session: BrowserSessionState }
  | { type: "frame"; sessionId: string; tabId: string; data: string; mimeType: "image/jpeg"; width: number; height: number; coordinateVersion?: number }
  | { type: "closed"; sessionId: string }
  | { type: "error"; message: string };
