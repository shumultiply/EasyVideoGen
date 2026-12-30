<template>
  <section v-if="tools.length" class="browserPanel" aria-label="浏览器画面">
      <header class="browserHeader">
        <icon-browser :size="14" aria-hidden="true" />
        <span class="browserTitle" :title="session?.url || session?.title">{{ browserAddress || session?.title || "网页浏览器" }}</span>
        <el-button v-if="!embedded" text size="small" :disabled="!frame" @click="expanded = true"><icon-maximize :size="12" aria-hidden="true" /><span>放大</span></el-button>
      </header>
    <!-- ACT: 消息内嵌只呈现浏览器画面与状态事实，不绑定指针/键盘输入；交互留在独立浏览器视图。 -->
    <div v-if="embedded" class="browserPanelScreen embeddedScreen" :aria-busy="status === 'connecting' || status === 'waiting'">
      <img v-if="frame" class="browserFrame" :src="frame" :alt="session?.title ? `${session.title}的浏览器画面` : '浏览器实时画面'" draggable="false" @error="frameError" />
      <div v-if="status !== 'live' && !(status === 'paused' && frame)" class="browserNotice" role="status" aria-live="polite">
        <icon-loader-2 v-if="status === 'connecting' || status === 'waiting'" class="is-loading" :size="22" aria-hidden="true" />
        <icon-alert-circle v-else-if="status === 'error'" :size="22" aria-hidden="true" />
        <icon-browser v-else :size="22" aria-hidden="true" />
        <span>{{ connectionMessage || statusLabel }}</span>
      </div>
    </div>
    <teleport v-else :to="dialogScreenTarget || 'body'" :disabled="!expanded || !dialogScreenTarget">
      <div class="browserPanelScreen" :class="{ expandedScreen: expanded }" :aria-busy="status === 'connecting' || status === 'waiting'" @pointerdown="capturePointer" @mousedown.prevent="downScreen" @pointermove="moveScreen" @pointerup="upScreen" @mouseup="upScreen" @pointercancel="resetInput" @lostpointercapture="lostPointer" @pointerleave="leaveScreen" @click.prevent @auxclick.prevent @contextmenu.prevent @wheel.prevent="wheelScreen">
        <img v-if="frame" ref="frameImage" class="browserFrame" :src="frame" :alt="session?.title ? `${session.title}的浏览器画面` : '浏览器实时画面'" draggable="false" @error="frameError" />
        <div v-if="status !== 'live' && !(status === 'paused' && frame)" class="browserNotice" role="status" aria-live="polite">
          <icon-loader-2 v-if="status === 'connecting' || status === 'waiting'" class="is-loading" :size="22" aria-hidden="true" />
          <icon-alert-circle v-else-if="status === 'error'" :size="22" aria-hidden="true" />
          <icon-browser v-else :size="22" aria-hidden="true" />
          <span>{{ connectionMessage || statusLabel }}</span>
        </div>
        <textarea ref="keyboardInput" class="browserKeyboardInput" aria-label="输入到网页" autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="!canInteract" @keydown="keyScreen" @keyup="keyScreen" @blur="resetInput" @input="textScreen" @compositionstart="composing = true" @compositionend="commitComposition" />
      </div>
    </teleport>
    <!-- ACT: 当前域与立即接管入口常驻；接管只撤销本工具票据，页面、焦点与表单保持。 -->
    <div v-if="!embedded" class="browserTakeoverBar" role="group" aria-label="授权与接管" :data-browser-pending-input="pendingInputCount" :data-browser-offline="offline">
      <span class="browserOrigin" :title="browserAddress || session?.url">{{ originLabel }}</span>
      <span class="browserOperator" :class="{ humanOperator: operator === 'human' }" data-browser-operator>{{ operatorLabel }}</span>
      <el-button text size="small" data-browser-takeover :disabled="operator === 'human' || takeoverPending" :loading="takeoverPending" @click="takeOverControl">立即接管</el-button>
      <el-button v-if="operator === 'human' || controlPaused || pausedForReconcile" text size="small" data-browser-resume :disabled="resumePending || offline" :loading="resumePending" @click="resumeControl">恢复自动</el-button>
      <span v-if="operator === 'human' || controlPaused || pausedForReconcile || offline" class="browserLimited" role="status" data-browser-pause-reason :title="pauseReason">{{ pauseReason }}</span>
      <a v-if="operator === 'human' && session?.url" ref="originalTabLink" class="browserOriginalTab" :href="session.url" target="_blank" rel="noopener noreferrer" data-browser-original-tab :title="originalTabTitle">回到原标签：{{ originalTabTitle }}</a>
    </div>
    <div v-if="session?.pendingScreenshot" class="browserTakeoverBar" role="group" aria-label="截图许可">
      <span>Agent 请求截图（区域：{{ session.pendingScreenshot.region }}）</span>
      <el-button text size="small" data-browser-screenshot-approve @click="approveScreenshot">允许本次</el-button>
      <el-button text size="small" data-browser-screenshot-reject @click="rejectScreenshot">拒绝</el-button>
    </div>
    <img v-if="screenshotPreview" class="browserScreenshotPreview" data-browser-screenshot :src="screenshotPreview" alt="本次授权的网页截图" />
    <footer class="browserFooter">
      <span class="browserOperation" role="status">{{ toolError || commandError ? "操作未完成" : operationLabel || "网页浏览器" }}</span>
      <span class="browserStatus" :class="{ liveStatus: status === 'live' }" role="status"><span class="statusDot" aria-hidden="true" />{{ statusLabel }}</span>
    </footer>
    <p v-if="toolError || inputError || commandError" class="browserToolError" role="status">
      <span>{{ inputError || commandError || toolError }}</span>
      <el-button v-if="!embedded && commandError" text size="small" data-browser-retry @click="retryCommand">重试</el-button>
    </p>
    <el-dialog v-if="!embedded" v-model="expanded" class="browserPanelDialog" title="浏览器画面" width="80%" alignCenter appendToBody destroyOnClose :showClose="false" :closeOnClickModal="false" :closeOnPressEscape="false" @closed="keyboardInput?.blur()">
      <template #header>
        <div class="browserHeader"><icon-browser :size="16" aria-hidden="true" /><span class="browserTitle" :title="session?.url">{{ session?.title || browserAddress || "网页浏览器" }}</span><el-button text size="small" @click="expanded = false"><icon-x :size="15" aria-hidden="true" /><span>关闭</span></el-button></div>
        <nav class="browserNavigation" aria-label="网页导航">
          <el-button text size="small" :disabled="!canNavigate || !session?.canGoBack" @click="navigateBrowser({ type: 'back' })"><icon-arrow-left :size="14" aria-hidden="true" /><span>返回</span></el-button>
          <el-button text size="small" :disabled="!canNavigate || !session?.canGoForward" @click="navigateBrowser({ type: 'forward' })"><icon-arrow-right :size="14" aria-hidden="true" /><span>前进</span></el-button>
          <el-button text size="small" :disabled="!canNavigate" :loading="navigationPending" @click="navigateBrowser({ type: 'reload' })"><icon-refresh v-if="!navigationPending" :size="14" aria-hidden="true" /><span>刷新</span></el-button>
          <el-input ref="addressInput" v-model="addressDraft" class="browserAddressInput" size="small" aria-label="网页地址" placeholder="输入网址，按 Enter 访问" :disabled="!canNavigate" @blur="finishAddressEdit" @keydown.enter="navigateAddress" />
          <!-- ACT: 标签与截图都从本地手动入口发起；截图需本人确认后才回传本次图像。 -->
          <el-button text size="small" data-browser-new-tab :disabled="!canNavigate || sendingCommand" @click="requestNewTab"><icon-plus :size="14" aria-hidden="true" /><span>新标签</span></el-button>
          <el-button text size="small" data-browser-switch-tab :disabled="!canNavigate || sendingCommand" @click="requestTabs"><icon-stack-2 :size="14" aria-hidden="true" /><span>标签页</span></el-button>
          <el-button text size="small" data-browser-close-tab :disabled="!canNavigate || sendingCommand" @click="requestCloseTab"><icon-x :size="14" aria-hidden="true" /><span>关闭标签</span></el-button>
          <el-button text size="small" data-browser-screenshot :disabled="!canControl || sendingCommand" @click="requestScreenshot"><icon-photo :size="14" aria-hidden="true" /><span>截图</span></el-button>
        </nav>
        <!-- ACT: 标签选择器只展示后端返回的受权标签；切标签走 /api/browser/input，不再重载原页。 -->
        <div v-if="tabListOpen && tabList.length" class="browserTabList" role="listbox" aria-label="标签页选择">
          <el-button v-for="tab in tabList" :key="tab.tabId" text size="small" :class="{ activeTab: tab.active }" data-browser-tab :data-tab-id="tab.tabId" :title="tab.url" @click="selectBrowserTab(tab)">{{ tab.title || tab.url }}<span v-if="tab.active">（当前）</span></el-button>
        </div>
      </template>
      <p v-if="inputError || toolError" class="browserNavigationError" role="status">{{ inputError || toolError }}</p>
      <div ref="dialogScreenTarget" />
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { ElButton, ElDialog, ElInput } from "element-plus";
import { IconAlertCircle, IconArrowLeft, IconArrowRight, IconBrowser, IconLoader2, IconMaximize, IconPhoto, IconPlus, IconRefresh, IconStack2, IconX } from "@tabler/icons-vue";
import { screenshotWithConsent } from "./delegationGateway";
import "element-plus/es/components/base/style/css";
import "element-plus/es/components/button/style/css";
import "element-plus/es/components/dialog/style/css";
import "element-plus/es/components/input/style/css";
import type { ToolCall } from "@easyvideogen/tools-scaffold/runtime";
import type { BrowserInput, BrowserSessionState, BrowserStreamEvent, BrowserTabSummary } from "./protocol";

type PanelSession = Pick<BrowserSessionState, "browserSessionId"> & Partial<Omit<BrowserSessionState, "browserSessionId">>;
const props = withDefaults(defineProps<{ tools: ToolCall[]; directory?: string; toolSessionId?: string; active: boolean; live?: boolean; interactive?: boolean; embedded?: boolean }>(), { interactive: true, embedded: false });
type BrowserScope = { directory: string } | { toolSessionId: string };
const browserScope = computed<BrowserScope | undefined>(() => props.toolSessionId ? { toolSessionId: props.toolSessionId } : props.directory ? { directory: props.directory } : undefined);
const latestTool = computed(() => props.tools.at(-1));
const session = shallowRef<PanelSession>();
const frame = ref("");
const expanded = ref(false);
/** 操作者由宿主状态驱动：人工接管后两窗共享暂停；确认前只显示等待，失败保持暂停。 */
const operator = computed<"agent" | "human">(() => session.value?.operator === "human" ? "human" : "agent");
const takeoverPending = ref(false);
const resumePending = ref(false);
const controlPaused = ref(false);
/** 宿主报告待核对（超时、断连、结果未知）：自动动作保持暂停，恢复须本人显式确认。 */
const pausedForReconcile = computed(() => session.value?.reconcileRequired === true);
const operatorLabel = computed(() => takeoverPending.value ? "等待宿主确认…" : operator.value === "human" ? "人工接管" : controlPaused.value || pausedForReconcile.value ? "自动动作已暂停" : "Agent 操作");
/** 真实标签接管后显示原标签标题与暂停原因；恢复自动前保持停发。 */
const originalTabTitle = computed(() => session.value?.title?.trim() || browserAddress.value || "原标签");
const offline = ref(false);
const originalTabLink = ref<HTMLAnchorElement>();
const pauseReason = computed(() => {
  if (offline.value) return "当前离线，自动动作已停止；恢复连接并本人确认前不会恢复任务";
  if (operator.value === "human") return "已人工接管，自动动作已停止；请在原浏览器标签继续操作，撤销本工具票据前保持停发";
  return "自动动作已暂停，需本人核对后恢复";
});
/** 本地待发输入计数（队列 + 移动/滚轮合并缓冲）；接管确认后必须归零。 */
const pendingInputCount = ref(0);
const originLabel = computed(() => {
  const url = session.value?.url;
  if (!url) return "未授权标签";
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.origin : "未授权标签";
  } catch { return "未授权标签"; }
});
/** 立即接管：先停发本地输入，再等宿主确认；失败保持暂停且不显示已接管。 */
async function takeOverControl() {
  if (operator.value === "human" || takeoverPending.value) return;
  controlPaused.value = true;
  takeoverPending.value = true;
  inputError.value = "";
  commandError.value = "";
  // 先停发并释放已按下的输入，再向宿主请求接管。
  resetInput();
  const current = session.value;
  const scope = browserScope.value;
  if (!current?.tabId || !scope) {
    takeoverPending.value = false;
    inputError.value = "接管未完成，已保持暂停，请重试";
    return;
  }
  const target = { ...scope, sessionId: current.browserSessionId, tabId: current.tabId };
  try {
    const response = await fetch("/api/browser/input", { method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" }, body: JSON.stringify({ ...target, input: { type: "takeover" } }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.code !== 200 || !result.data || result.data.operator !== "human") throw new Error(result.message || "接管未完成");
    session.value = { ...current, ...result.data };
    controlPaused.value = true;
    // ACT: 接管确认后停本地待发输入，并把焦点交还原标签入口；真实标签由本人在原浏览器操作，不再伪造鼠标事件。
    resetInput();
    pendingTabInput = undefined;
    inputError.value = "";
    await nextTick();
    originalTabLink.value?.focus();
  } catch {
    controlPaused.value = true;
    inputError.value = "接管未完成，已保持暂停，请重试";
  } finally {
    takeoverPending.value = false;
  }
}

/** 人工核对后恢复自动：必须显式确认，成功后由宿主新代次继续派发。 */
async function resumeControl() {
  if (resumePending.value) return;
  // ACT: 离线期间恢复按钮不能恢复任务；保持暂停，等连接恢复后由本人再次确认。
  if (offline.value) {
    controlPaused.value = true;
    inputError.value = "当前离线，恢复自动未完成；请恢复连接后再试";
    return;
  }
  const current = session.value;
  const scope = browserScope.value;
  if (!current?.tabId || !scope) return;
  resumePending.value = true;
  inputError.value = "";
  const target = { ...scope, sessionId: current.browserSessionId, tabId: current.tabId };
  try {
    const response = await fetch("/api/browser/input", { method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" }, body: JSON.stringify({ ...target, input: { type: "resume", acknowledge: true } }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.code !== 200 || !result.data || result.data.operator !== "agent") throw new Error(result.message || "恢复未完成");
    session.value = { ...current, ...result.data };
    controlPaused.value = false;
    inputError.value = "";
  } catch {
    controlPaused.value = true;
    inputError.value = "恢复未完成，已保持暂停，请重试";
  } finally {
    resumePending.value = false;
  }
}
const dialogScreenTarget = ref<HTMLElement>();
const frameImage = ref<HTMLImageElement>();
const keyboardInput = ref<HTMLTextAreaElement>();
const frameViewport = ref({ width: 0, height: 0 });
/** 当前画面帧的坐标版本；视口或缩放变化后旧帧坐标作废。 */
let frameCoordinateVersion: number | undefined;
const inputError = ref("");
const addressDraft = ref("");
const addressInput = ref<InstanceType<typeof ElInput>>();
const navigationPending = ref(false);
const commandError = ref("");
const tabList = ref<BrowserTabSummary[]>([]);
const tabListOpen = ref(false);
const sendingCommand = ref(false);
const screenshotPreview = ref("");
type TabInput = Extract<BrowserInput, { type: "tabs" | "newTab" | "closeTab" | "selectTab" }>;
let pendingTabInput: TabInput | undefined;
/** 自动输入只在 Agent 操作、未暂停且宿主已确认时可用；人工接管/接管中/失败暂停都会停发。 */
const canControl = computed(() => !props.embedded && props.interactive && props.active && props.live !== false && status.value === "live" && !takeoverPending.value);
const canInteract = computed(() => canControl.value && operator.value === "agent" && !controlPaused.value && !pausedForReconcile.value);
const canNavigate = computed(() => canControl.value && session.value?.status === "running" && !!session.value.tabId && !!browserScope.value && !navigationPending.value);
const composing = ref(false);
type InputTarget = BrowserScope & { sessionId: string; tabId: string };
let inputTarget: InputTarget | undefined;
let inputController = new AbortController();
let releasePending = Promise.resolve();
const inputQueue: { input: BrowserInput; target: InputTarget; controller: AbortController }[] = [];
let sendingInput = false;
const pressedKeys = new Map<string, string>();
const pressedButtons = new Map<number, 1 | 2>();
const pressedVersions = new Map<number, number | undefined>();
let capturedPointer: { element: HTMLElement; id: number } | undefined;
let moveTimer: ReturnType<typeof setTimeout> | undefined;
let pendingMove: BrowserInput | undefined;
let wheelTimer: ReturnType<typeof setTimeout> | undefined;
let pendingWheel: Extract<BrowserInput, { type: "wheel" }> | undefined;
const status = ref<"waiting" | "connecting" | "live" | "paused" | "ended" | "error">("waiting");
const connectionMessage = ref("");
const browserAddress = computed(() => {
  const url = session.value?.url || "";
  try { return new URL(url).host || url; } catch { return url; }
});
const statusLabel = computed(() => ({
  waiting: session.value ? "等待画面…" : latestTool.value?.status === "running" ? "正在启动浏览器…" : "暂无浏览器画面",
  connecting: "正在连接…", live: "实时画面", paused: "已暂停观看", ended: "会话已结束", error: "画面连接失败",
})[status.value]);
const toolError = computed(() => {
  const tool = latestTool.value;
  if (tool?.status === "interrupted") return "浏览器操作已中断";
  if (tool?.status !== "error") return "";
  try {
    const result: unknown = JSON.parse(tool.result ?? "null");
    if (result && typeof result === "object" && "error" in result && typeof result.error === "string") return result.error;
  } catch { /* 工具失败也可能返回普通文本。 */ }
  return tool.result?.trim() || "浏览器操作失败";
});
const operationLabel = computed(() => {
  const tool = latestTool.value;
  if (!tool || tool.status === "error" || tool.status === "interrupted") return "";
  const labels: Record<string, string> = { open: "打开网页", navigate: "访问网页", snapshot: "读取页面快照", read: "读取正文", hover: "悬停页面", click: "点击页面", type: "填写内容", pressKey: "发送按键", scroll: "滚动页面", screenshot: "截取画面", tabs: "查看标签页", newTab: "打开标签页", selectTab: "切换标签页", closeTab: "关闭标签页", close: "关闭浏览器" };
  const label = typeof tool.args?.action === "string" ? labels[tool.args.action] : undefined;
  return label ? `${label}${tool.status === "running" ? "…" : "完成"}` : "";
});
let streamController: AbortController | undefined;
let sessionIdentity = "";
let sessionEnded = false;

function readSession(tool: ToolCall): PanelSession | undefined {
  try {
    // 截图结果的图片块会追加为 [image]，会话信息始终位于首行 JSON。
    const value: unknown = JSON.parse((tool.result ?? "null").trimStart().split("\n", 1)[0]!);
    if (!value || typeof value !== "object" || !("browserSessionId" in value) || typeof value.browserSessionId !== "string" || !value.browserSessionId.trim()) return;
    const data = value as Record<string, unknown>;
    if (data.status !== "running" && data.status !== "closed") return;
    const pending = data.pendingScreenshot && typeof data.pendingScreenshot === "object" && typeof (data.pendingScreenshot as { requestId?: unknown }).requestId === "string" && typeof (data.pendingScreenshot as { region?: unknown }).region === "string"
      ? { requestId: (data.pendingScreenshot as { requestId: string }).requestId, tabId: String((data.pendingScreenshot as { tabId?: unknown }).tabId ?? ""), documentId: String((data.pendingScreenshot as { documentId?: unknown }).documentId ?? ""), region: (data.pendingScreenshot as { region: string }).region, requestedAt: Number((data.pendingScreenshot as { requestedAt?: unknown }).requestedAt ?? 0) }
      : undefined;
    return {
      browserSessionId: value.browserSessionId,
      status: data.status,
      tabId: typeof data.tabId === "string" ? data.tabId : undefined,
      title: typeof data.title === "string" ? data.title : undefined,
      url: typeof data.url === "string" ? data.url : undefined,
      canGoBack: typeof data.canGoBack === "boolean" ? data.canGoBack : undefined,
      canGoForward: typeof data.canGoForward === "boolean" ? data.canGoForward : undefined,
      operator: data.operator === "human" ? "human" : "agent",
      generation: typeof data.generation === "number" ? data.generation : undefined,
      reconcileRequired: data.reconcileRequired === true,
      ...(pending ? { pendingScreenshot: pending } : {}),
    };
  } catch { return; }
}

watch(() => [latestTool.value?.id, latestTool.value?.result, latestTool.value?.status, latestTool.value?.args?.browserSessionId, props.tools.length] as const, (current, previous) => {
  const tool = latestTool.value;
  if (!tool) { session.value = undefined; return; }
  let next = readSession(tool);
  const requestedId = tool.args?.browserSessionId;
  if (!next && typeof requestedId === "string" && requestedId.trim()) {
    next = session.value?.browserSessionId === requestedId ? session.value : { browserSessionId: requestedId };
    for (let index = props.tools.length - 2; index >= 0; index--) {
      const candidate = readSession(props.tools[index]!);
      if (candidate?.browserSessionId === requestedId) { next = candidate; break; }
    }
  }
  if (!next && current[0] !== previous?.[0]) {
    for (let index = props.tools.length - 2; index >= 0; index--) {
      next = readSession(props.tools[index]!);
      if (next) break;
    }
  }
  if (next) session.value = next.browserSessionId === session.value?.browserSessionId ? { ...session.value, ...next } : next;
}, { immediate: true });

watch(() => session.value?.url, url => {
  if (document.activeElement !== addressInput.value?.input) addressDraft.value = url || "";
}, { immediate: true });

function finishAddressEdit() {
  if (document.activeElement === addressInput.value?.input) return;
  addressDraft.value = session.value?.url || "";
}

function navigateAddress(event: Event | KeyboardEvent) {
  if (event instanceof KeyboardEvent && event.isComposing) return;
  event.preventDefault();
  if (!canNavigate.value) return;
  try {
    const url = new URL(addressDraft.value.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
    navigateBrowser({ type: "navigate", url: url.href });
  } catch { inputError.value = "请输入不含账号密码的有效 HTTP/HTTPS 网页地址"; }
}

/** 标签操作统一走 /api/browser/input 的会话与标签字段；不重载原页，也不请求不存在的 command 接口。 */
async function sendTabInput(input: TabInput) {
  if (sendingCommand.value) return;
  const current = session.value;
  const scope = browserScope.value;
  if (!current || !scope) return;
  sendingCommand.value = true;
  commandError.value = "";
  pendingTabInput = undefined;
  const target = { ...scope, sessionId: current.browserSessionId, tabId: current.tabId ?? "" };
  try {
    // 逐项校验响应状态：非 2xx/非 200 code 不更新会话，保留原页与输入，只给出未完成与重试入口。
    const response = await fetch("/api/browser/input", { method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" }, body: JSON.stringify({ ...target, input }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.code !== 200 || !result.data) {
      if (response.status === 404 && result.message?.includes("会话")) {
        commandError.value = "操作未完成，请重试";
        pendingTabInput = input;
        return;
      }
      commandError.value = "操作未完成，请重试";
      pendingTabInput = input;
      return;
    }
    const data = result.data as Partial<BrowserSessionState> & { tabs?: BrowserTabSummary[] };
    session.value = { ...current, ...data };
    if (Array.isArray(data.tabs)) {
      tabList.value = data.tabs.filter(tab => typeof tab?.tabId === "string");
      tabListOpen.value = true;
    }
    if (input.type === "selectTab" && data.tabId && data.tabId !== current.tabId) {
      frame.value = "";
      resetInput();
    }
    commandError.value = "";
  } catch {
    commandError.value = "操作未完成，请重试";
    pendingTabInput = input;
  } finally {
    sendingCommand.value = false;
  }
}

function requestTabs() {
  if (!canNavigate.value) return;
  void sendTabInput({ type: "tabs" });
}

function requestNewTab() {
  if (!canNavigate.value) return;
  void sendTabInput({ type: "newTab" });
}

function requestCloseTab() {
  if (!canNavigate.value) return;
  void sendTabInput({ type: "closeTab" });
}

function selectBrowserTab(tab: BrowserTabSummary) {
  if (!tab?.tabId || sendingCommand.value) return;
  void sendTabInput({ type: "selectTab", tabId: tab.tabId });
}

function retryCommand() {
  if (!pendingTabInput || sendingCommand.value) return;
  const input = pendingTabInput;
  pendingTabInput = undefined;
  void sendTabInput(input);
}

/** 截图先问本人：拒绝时不产生任何图像字节；同意后走 input 接口仅截本次一张。 */
async function requestScreenshot() {
  if (!canControl.value || !session.value?.tabId) return;
  const consent = window.confirm("截取当前网页画面并交给本地工作台？仅回传本次允许的结果。");
  const decision = screenshotWithConsent({ consent });
  if (!decision.granted) {
    inputError.value = "已取消截图，本次没有回传图像";
    return;
  }
  inputError.value = "";
  const current = session.value;
  const scope = browserScope.value;
  if (!scope || !current.tabId) return;
  sendingCommand.value = true;
  try {
    const response = await fetch("/api/browser/input", { method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" }, body: JSON.stringify({ ...scope, sessionId: current.browserSessionId, tabId: current.tabId, input: { type: "screenshot" } }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.code !== 200 || !result.data?.screenshot?.data) throw new Error(result.message || "截图没有完成");
    screenshotPreview.value = `data:${result.data.screenshot.mimeType || "image/jpeg"};base64,${result.data.screenshot.data}`;
    inputError.value = "";
  } catch {
    inputError.value = "截图没有完成，请稍后重试";
  } finally {
    sendingCommand.value = false;
  }
}

async function approveScreenshot() {
  const pending = session.value?.pendingScreenshot;
  if (!pending) return;
  await sendScreenshotDecision({ type: "screenshotApproval", requestId: pending.requestId, region: pending.region });
}

async function rejectScreenshot() {
  const pending = session.value?.pendingScreenshot;
  if (!pending) return;
  await sendScreenshotDecision({ type: "screenshotReject", requestId: pending.requestId });
}

async function sendScreenshotDecision(input: Extract<BrowserInput, { type: "screenshotApproval" | "screenshotReject" }>) {
  const current = session.value;
  const scope = browserScope.value;
  if (!current?.tabId || !scope) return;
  try {
    const response = await fetch("/api/browser/input", { method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" }, body: JSON.stringify({ ...scope, sessionId: current.browserSessionId, tabId: current.tabId, input }) });
    const result = await response.json().catch(() => ({}));
    if (response.ok && result.code === 200 && result.data) session.value = { ...current, ...result.data };
    else inputError.value = "截图许可未生效，请重试";
  } catch {
    inputError.value = "截图许可未生效，请重试";
  }
}

function navigateBrowser(input: Extract<BrowserInput, { type: "navigate" | "back" | "forward" | "reload" }>) {
  if (!canNavigate.value) return;
  resetInput();
  inputError.value = "";
  navigationPending.value = true;
  sendInput(input);
}

/** 视口或缩放变化后，旧帧上尚未派发的移动与滚轮作废；按下/抬起等手势保持原顺序。 */
function discardPendingPointer() {
  clearTimeout(moveTimer);
  moveTimer = undefined;
  pendingMove = undefined;
  clearTimeout(wheelTimer);
  wheelTimer = undefined;
  pendingWheel = undefined;
}

function resetInput() {
  navigationPending.value = false;
  const target = inputTarget;
  inputTarget = undefined;
  inputController.abort();
  inputController = new AbortController();
  inputQueue.length = 0;
  pendingInputCount.value = 0;
  discardPendingPointer();
  pressedKeys.clear();
  pressedButtons.clear();
  pressedVersions.clear();
  const pointer = capturedPointer;
  capturedPointer = undefined;
  if (pointer?.element.hasPointerCapture(pointer.id)) pointer.element.releasePointerCapture(pointer.id);
  composing.value = false;
  if (keyboardInput.value) keyboardInput.value.value = "";
  keyboardInput.value?.blur();
  // ACT: 释放必须排在已开始的输入之后，不能随观看流一起取消，否则远端会留下按住的键或鼠标。
  if (target) releasePending = releasePending.then(() => fetch("/api/browser/input", { method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" }, body: JSON.stringify({ ...target, input: { type: "release" } }), keepalive: true, signal: AbortSignal.timeout(5000) })).then(() => {}, () => {});
}

watch(expanded, resetInput);
// ACT: 只随画面流或面板失活重置输入。助手停手（interactive=false）时不能清——用户在暂停期间
// 输入到一半的账号密码会因此被抹掉。暂停时只做远端松手，见下面那条。
watch([() => props.active, () => props.live], () => { if (!props.active || props.live === false) resetInput(); });
// ACT: 暂停时本地不能操作（canInteract 由 interactive 把关），但已经按下的键和鼠标必须让远端松手，
// 否则这些残留会带进助手的下一次操作。只有确实做过分发（inputTarget 存在）时才走重置。
watch(() => props.interactive, interactive => { if (!interactive && inputTarget) resetInput(); });

function stopStream() {
  resetInput();
  streamController?.abort();
  streamController = undefined;
}

function endSession(message = "该浏览器会话已结束，无法继续观看") {
  resetInput();
  sessionEnded = true;
  status.value = "ended";
  connectionMessage.value = message;
}

watch([() => props.active, browserScope, () => session.value?.browserSessionId, () => session.value?.status === "closed", () => props.live] as const, ([active, scope, sessionId, closed, live]) => {
  stopStream();
  const identity = scope && sessionId ? JSON.stringify([scope, sessionId]) : "";
  if (identity !== sessionIdentity) {
    sessionIdentity = identity;
    sessionEnded = false;
    frame.value = "";
    frameViewport.value = { width: 0, height: 0 };
    frameCoordinateVersion = undefined;
    connectionMessage.value = "";
    controlPaused.value = false;
    takeoverPending.value = false;
    commandError.value = "";
    pendingTabInput = undefined;
    tabList.value = [];
    tabListOpen.value = false;
    screenshotPreview.value = "";
  }
  if (!active) { expanded.value = false; status.value = "paused"; return; }
  // ACT: 同一浏览器可跨轮复用；旧轮只保留已收到的末帧，不重连获取后续轮次的画面。
  if (live === false) { expanded.value = false; status.value = "paused"; connectionMessage.value = ""; return; }
  if (closed || sessionEnded) { endSession(); return; }
  if (!scope || !sessionId) { status.value = "waiting"; return; }
  status.value = "connecting";
  connectionMessage.value = "";
  const controller = new AbortController();
  streamController = controller;
  void connect(scope, sessionId, controller);
}, { immediate: true });

function receiveEvent(event: BrowserStreamEvent, sessionId: string) {
  if (event.type === "state") {
    const state = event.session;
    if (!state || state.browserSessionId !== sessionId || typeof state.tabId !== "string" || typeof state.url !== "string" || typeof state.title !== "string" || !["running", "closed"].includes(state.status)) throw new Error("浏览器状态无效");
    if (state.tabId !== session.value?.tabId) {
      frame.value = "";
      frameViewport.value = { width: 0, height: 0 };
      frameCoordinateVersion = undefined;
      resetInput();
    }
    session.value = state;
    if (state.status === "closed") { endSession(); return false; }
    status.value = frame.value ? "live" : "waiting";
  }
  if (event.type === "frame") {
    if (event.sessionId !== sessionId || event.tabId !== session.value?.tabId) return true;
    if (event.mimeType !== "image/jpeg" || typeof event.data !== "string" || !event.data) throw new Error("浏览器画面无效");
    const viewportChanged = frameViewport.value.width !== event.width || frameViewport.value.height !== event.height;
    const versionChanged = frameCoordinateVersion !== undefined && event.coordinateVersion !== undefined && event.coordinateVersion !== frameCoordinateVersion;
    if (viewportChanged || versionChanged) discardPendingPointer();
    frameViewport.value = { width: event.width, height: event.height };
    frameCoordinateVersion = event.coordinateVersion;
    frame.value = `data:image/jpeg;base64,${event.data}`;
    connectionMessage.value = "";
    status.value = "live";
  }
  if (event.type === "closed" && event.sessionId === sessionId) { endSession(); return false; }
  if (event.type === "error") throw new Error(typeof event.message === "string" ? event.message : "浏览器画面连接失败");
  return true;
}

async function connect(scope: BrowserScope, sessionId: string, controller: AbortController) {
  let reader: ReadableStreamDefaultReader<string> | undefined;
  try {
    const query = new URLSearchParams({ ...scope, sessionId });
    const response = await fetch(`/api/browser/stream?${query}`, { headers: { "x-easyvideogen-workspace": "1" }, signal: controller.signal });
    controller.signal.throwIfAborted();
    if (streamController !== controller) return;
    if (response.status === 404) { endSession(); return; }
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      throw new Error(result?.message || `浏览器画面请求失败（${response.status}）`);
    }
    if (!response.body || !response.headers.get("content-type")?.includes("application/x-ndjson")) throw new Error("未收到浏览器画面流");
    reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    while (true) {
      const { value, done } = await reader.read();
      controller.signal.throwIfAborted();
      pending += value ?? "";
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      if (done) lines.push(pending);
      for (const line of lines) {
        if (!line.trim()) continue;
        const event: unknown = JSON.parse(line);
        if (!event || typeof event !== "object" || !("type" in event)) throw new Error("浏览器画面事件无效");
        if (!receiveEvent(event as BrowserStreamEvent, sessionId)) return;
      }
      if (done) throw new Error("浏览器画面连接已中断");
    }
  } catch (error) {
    if (controller.signal.aborted || streamController !== controller) return;
    resetInput();
    status.value = "error";
    connectionMessage.value = error instanceof Error ? error.message : "浏览器画面连接失败";
  } finally {
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
    if (streamController === controller) streamController = undefined;
  }
}

function frameError() {
  resetInput();
  status.value = "error";
  connectionMessage.value = "浏览器画面读取失败";
}

function focusInput() {
  if (canInteract.value) keyboardInput.value?.focus({ preventScroll: true });
}

function screenPoint(event: MouseEvent, outside = false) {
  const image = frameImage.value;
  if (!canInteract.value || !image?.naturalWidth || !image.naturalHeight || !frameViewport.value.width || !frameViewport.value.height) return;
  const rect = image.getBoundingClientRect();
  const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
  const width = image.naturalWidth * scale;
  const height = image.naturalHeight * scale;
  const x = event.clientX - rect.left - (rect.width - width) / 2;
  const y = event.clientY - rect.top - (rect.height - height) / 2;
  if (!outside && (x < 0 || y < 0 || x >= width || y >= height)) return;
  return { x: x / width * frameViewport.value.width, y: y / height * frameViewport.value.height };
}

function sendInput(input: BrowserInput, coordinateVersion: number | undefined = frameCoordinateVersion) {
  const current = session.value;
  const scope = browserScope.value;
  if (!canInteract.value || !current?.tabId || !scope || !streamController) return;
  if (navigationPending.value && !["navigate", "back", "forward", "reload"].includes(input.type)) return;
  const target = { ...scope, sessionId: current.browserSessionId, tabId: current.tabId };
  inputTarget = target;
  // 指针事件随当前帧坐标版本派发；视口变化后宿主会拒绝旧版本坐标，不误触新位置。
  const outgoing: BrowserInput = (input.type === "mouse" || input.type === "click" || input.type === "wheel") && coordinateVersion !== undefined
    ? { ...input, coordinateVersion }
    : input;
  const queued = { input: outgoing, target, controller: inputController };
  // ACT: HTTP 慢于指针移动时只保留尚未发送的最新位置；按下、抬起和键盘事件仍严格排序。
  const previous = inputQueue.at(-1);
  if (outgoing.type === "mouse" && outgoing.event === "move" && previous?.input.type === "mouse" && previous.input.event === "move") inputQueue[inputQueue.length - 1] = queued;
  else inputQueue.push(queued);
  pendingInputCount.value = inputQueue.length;
  void drainInput();
}

async function drainInput() {
  if (sendingInput) return;
  sendingInput = true;
  while (inputQueue.length) {
    const { input, target, controller } = inputQueue.shift()!;
    pendingInputCount.value = inputQueue.length;
    await releasePending;
    if (controller.signal.aborted) continue;
    try {
      const response = await fetch("/api/browser/input", { method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" }, body: JSON.stringify({ ...target, input }), signal: controller.signal });
      const result = await response.json();
      if (controller.signal.aborted) continue;
      if (response.status === 404) { endSession(result.message); continue; }
      if (!response.ok || result.code !== 200) throw new Error(result.message || "网页操作失败");
      if (["navigate", "back", "forward", "reload"].includes(input.type)) receiveEvent({ type: "state", session: result.data }, target.sessionId);
      inputError.value = "";
    } catch (error) {
      if (!controller.signal.aborted) {
        inputError.value = error instanceof Error ? error.message : "网页操作失败";
        resetInput();
      }
    } finally {
      if (controller === inputController && ["navigate", "back", "forward", "reload"].includes(input.type)) navigationPending.value = false;
    }
  }
  sendingInput = false;
  pendingInputCount.value = 0;
}

function inputModifiers(event: MouseEvent | KeyboardEvent): ("Alt" | "Control" | "Meta" | "Shift")[] {
  return [event.altKey ? "Alt" : "", event.ctrlKey ? "Control" : "", event.metaKey ? "Meta" : "", event.shiftKey ? "Shift" : ""].filter(Boolean) as ("Alt" | "Control" | "Meta" | "Shift")[];
}

function mouseButton(button: number) {
  return button === 2 ? "right" : button === 1 ? "middle" : "left";
}

function capturePointer(event: PointerEvent) {
  if (event.pointerType === "touch" || event.button > 2 || !screenPoint(event)) return;
  const element = event.currentTarget as HTMLElement;
  capturedPointer = { element, id: event.pointerId };
  element.setPointerCapture(event.pointerId);
}

function downScreen(event: MouseEvent) {
  if (event.button > 2) return;
  const point = screenPoint(event);
  if (!point) return;
  focusInput();
  flushMove();
  flushWheel();
  const clickCount = event.detail > 1 ? 2 : 1;
  const coordinateVersion = frameCoordinateVersion;
  pressedButtons.set(event.button, clickCount);
  pressedVersions.set(event.button, coordinateVersion);
  sendInput({ type: "mouse", event: "down", ...point, button: mouseButton(event.button), clickCount, modifiers: inputModifiers(event) }, coordinateVersion);
}

function moveScreen(event: PointerEvent) {
  if (!canInteract.value || event.pointerType === "touch") return;
  const point = screenPoint(event, pressedButtons.size > 0);
  pendingMove = { type: "mouse", event: "move", ...(point || { x: -1, y: -1 }), modifiers: inputModifiers(event) };
  if (!moveTimer) moveTimer = setTimeout(flushMove, 32);
}

function flushMove() {
  clearTimeout(moveTimer);
  moveTimer = undefined;
  if (pendingMove) sendInput(pendingMove);
  pendingMove = undefined;
}

function upScreen(event: MouseEvent) {
  const clickCount = pressedButtons.get(event.button);
  if (!clickCount) return;
  const coordinateVersion = pressedVersions.get(event.button);
  flushMove();
  const point = screenPoint(event, true);
  if (point) sendInput({ type: "mouse", event: "up", ...point, button: mouseButton(event.button), clickCount, modifiers: inputModifiers(event) }, coordinateVersion);
  pressedButtons.delete(event.button);
  pressedVersions.delete(event.button);
  if (!pressedButtons.size) capturedPointer = undefined;
}

function lostPointer(event: PointerEvent) {
  if (capturedPointer?.id === event.pointerId) resetInput();
}

function leaveScreen(event: PointerEvent) {
  if (pressedButtons.size) return;
  flushMove();
  sendInput({ type: "mouse", event: "move", x: -1, y: -1, modifiers: inputModifiers(event) });
}

function wheelScreen(event: WheelEvent) {
  const point = screenPoint(event);
  if (!point) return;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frameViewport.value.height : 1;
  pendingWheel = { type: "wheel", ...point, modifiers: inputModifiers(event), deltaX: (pendingWheel?.deltaX || 0) + event.deltaX * unit, deltaY: (pendingWheel?.deltaY || 0) + event.deltaY * unit };
  if (wheelTimer) return;
  wheelTimer = setTimeout(flushWheel, 80);
}

function flushWheel() {
  clearTimeout(wheelTimer);
  wheelTimer = undefined;
  if (pendingWheel) sendInput({ ...pendingWheel, deltaX: Math.max(-10000, Math.min(10000, pendingWheel.deltaX)), deltaY: Math.max(-10000, Math.min(10000, pendingWheel.deltaY)) });
  pendingWheel = undefined;
}

function keyScreen(event: KeyboardEvent) {
  if (!canInteract.value) return;
  const code = event.code || event.key;
  if (event.type === "keyup") {
    const key = pressedKeys.get(code);
    if (!key) return;
    pressedKeys.delete(code);
    sendInput({ type: "key", event: "up", key, modifiers: inputModifiers(event) });
    return;
  }
  if (event.isComposing || composing.value || event.keyCode === 229 || ["Process", "Dead", "Unidentified", "AltGraph"].includes(event.key) || event.getModifierState("AltGraph")) return;
  if (((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "v") || (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Insert")) return;
  const clipboard = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && ["c", "v", "x"].includes(event.key.toLowerCase());
  // 非拉丁键盘及 IME 由原生 textarea 的新增文本输入，避免按 US 键位猜测字符。
  if (event.key.length === 1 && event.key.charCodeAt(0) > 126 && !event.ctrlKey && !event.metaKey && !event.altKey) return;
  if (!clipboard) event.preventDefault();
  const key = pressedKeys.get(code) || (event.key === " " ? "Space" : event.key);
  pressedKeys.set(code, key);
  sendInput({ type: "key", event: "down", key, modifiers: inputModifiers(event) });
}

function textScreen(event?: Event) {
  if (!canInteract.value || composing.value || (event instanceof InputEvent && event.isComposing) || !keyboardInput.value || document.activeElement !== keyboardInput.value) return;
  const text = keyboardInput.value.value;
  keyboardInput.value.value = "";
  for (let offset = 0; offset < text.length; offset += 20000) sendInput({ type: "text", text: text.slice(offset, offset + 20000) });
}

function commitComposition() {
  if (!composing.value) return;
  composing.value = false;
  textScreen();
}

function visibilityChanged() {
  if (document.hidden) resetInput();
}

function handleOffline() {
  offline.value = true;
  // ACT: 离线先停本地待发输入；恢复按钮在重新连上并由本人确认前不可恢复任务。
  controlPaused.value = true;
  resetInput();
}
function handleOnline() {
  offline.value = false;
}
onMounted(() => {
  offline.value = typeof navigator !== "undefined" && navigator.onLine === false;
  window.addEventListener("blur", resetInput);
  window.addEventListener("offline", handleOffline);
  window.addEventListener("online", handleOnline);
  document.addEventListener("visibilitychange", visibilityChanged);
});
onBeforeUnmount(() => {
  stopStream();
  window.removeEventListener("blur", resetInput);
  window.removeEventListener("offline", handleOffline);
  window.removeEventListener("online", handleOnline);
  document.removeEventListener("visibilitychange", visibilityChanged);
});
</script>

<style lang="scss">
.browserPanel,
.browserPanelDialog {
  .browserHeader {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    > svg { flex-shrink: 0; color: var(--el-text-color-secondary); }
    .browserTitle {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      color: var(--el-text-color-regular);
      font-size: 12px;
      font-weight: 500;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .el-button { flex-shrink: 0; height: 24px; margin: 0; padding: 4px 6px; color: var(--el-text-color-secondary); font-size: 11px; }
  }
  .el-button > span { display: inline-flex; align-items: center; gap: 4px; }
}
.browserPanel {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(100%, 240px);
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  box-sizing: border-box;
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  background: var(--el-bg-color-overlay);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--el-text-color-primary) 4%, transparent);
  .browserHeader { flex-shrink: 0; height: 30px; padding: 0 6px 0 8px; }
  .browserTakeoverBar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);

  .browserOrigin {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .browserOperator {
    margin-left: auto;
  }

  .humanOperator {
    color: var(--el-color-warning);
  }

  .browserLimited {
    color: var(--el-color-warning);
  }
}

.browserFooter {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    gap: 8px;
    min-height: 22px;
    padding: 3px 8px;
    border-top: 1px solid var(--el-border-color-extra-light);
    color: var(--el-text-color-secondary);
    font-size: 10px;
    line-height: 16px;
    .browserOperation { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .browserStatus {
      display: inline-flex;
      flex-shrink: 0;
      align-items: center;
      gap: 5px;
      .statusDot { width: 5px; height: 5px; border-radius: 50%; background: var(--el-text-color-placeholder); }
      &.liveStatus .statusDot { background: var(--el-color-success); }
    }
  }
  .browserToolError {
    flex-shrink: 0;
    max-height: 120px;
    margin: 0;
    padding: 9px 11px;
    overflow: auto;
    border-top: 1px solid var(--el-border-color-extra-light);
    color: var(--el-text-color-secondary);
    background: var(--el-fill-color-light);
    font-size: 12px;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
}
.browserPanelScreen {
  position: relative;
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 0;
  aspect-ratio: 1280 / 800;
  max-height: 140px;
  overflow: hidden;
  user-select: none;
  touch-action: none;
  background: var(--el-fill-color-light);
  &.expandedScreen { aspect-ratio: auto; height: min(72vh, calc(100dvh - 130px)); max-height: none; border-radius: 6px; }
  &.embeddedScreen { touch-action: auto; }
  .browserFrame { display: block; width: 100%; height: 100%; object-fit: contain; }
  .browserKeyboardInput { position: absolute; bottom: 8px; left: 8px; width: 1px; height: 1px; padding: 0; border: 0; opacity: 0; pointer-events: none; }
  .browserNotice {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 16px;
    color: var(--el-text-color-regular);
    background: color-mix(in srgb, var(--el-bg-color-overlay) 92%, transparent);
    font-size: 12px;
    text-align: center;
    overflow-wrap: anywhere;
  }
}
.browserPanelDialog.el-dialog {
  padding: 12px;
  border-radius: 10px;
  .el-dialog__header { margin: 0; padding: 0 0 10px; }
  .el-dialog__body { padding: 0; }
  .browserNavigation {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 10px;
    .el-button { flex-shrink: 0; height: 28px; margin: 0; padding: 4px 7px; font-size: 12px; }
    .browserAddressInput { flex: 1; min-width: 0; }
  }
  .browserNavigationError { margin: 0 0 8px; color: var(--el-text-color-secondary); font-size: 12px; overflow-wrap: anywhere; }
  @media (max-width: 600px) {
    .browserNavigation { flex-wrap: wrap; .browserAddressInput { flex-basis: 100%; } }
  }
}
</style>
