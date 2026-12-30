import { computed, reactive, ref } from "vue";
import { locale } from "@easyvideogen/i18n/vue";
import { videoSettingsSchema, type VideoSettings } from "@easyvideogen/node-shared/videoSettings";

export const agentWindowId = crypto.randomUUID();

export type AgentControlState = "active" | "preparing" | "idle";

/**
 * 控制接口视图：active/preparing 来自服务端；idle 表示当前没有运行任务，unattended 只是下次运行的本地偏好。
 * ACT: 运行状态以这个视图为准；按钮的待确认意图独立显示，本地偏好只用于没有运行态时预置下一次发送。
 */
export type AgentSessionControl = {
  state: AgentControlState;
  sessionId: string;
  runId?: string;
  canvasId?: string;
  /** 本 run 的制作目标；关闭无人值守后仍保留 finalVideo，不回退。 */
  goal?: "chat" | "finalVideo";
  /** 本 run 服务端权威生效的视频设置；无设置时为 null。 */
  videoSettings?: VideoSettings | null;
  /** 权威视频设置版本；单调非减，只有不低于本地已知版本的快照才能覆盖运行设置。 */
  videoSettingsRevision?: number;
  unattended: boolean;
  controlRevision: number;
  commandSeq?: number;
  /** 会话历史里的持久偏好版本（无活动 run 时由服务端读出，跨重启沿用）。 */
  preferenceRevision?: number;
  preferenceSavedAt?: string;
  /** 偏好存储不可用：本次不承诺重启后撤销，界面按阻断展示。 */
  preferenceBlocked?: boolean;
  preferenceReason?: string;
  /** 偏好是否已确认落盘；false 表示重启不会保留本次开启。 */
  preferenceDurable?: boolean;
  inputRevision?: number;
  pendingInput?: boolean;
  qualityPending?: number;
  qualityFailed?: number;
  finalQuality?: { pass: boolean; summary: string; rounds: number; outputPath?: string; capped?: boolean; deliveryStatus?: "delivered" | "passed" | "deliveredWithGaps" | "cannotDeliverPlayable"; bestVersion?: number } | null;
  alternatives?: AgentAlternativeBranchControl[];
  alternativesManifestPath?: string;
  alternativesQuestion?: string;
  alternativesStatus?: "pendingBranches" | "inProgress" | "settled";
  alternativesComparison?: AgentAlternativesComparison;
  alternativesSelection?: AgentAlternativeSelection;
  /** control/get 下发的持久阻断（内存原因原文），与下列结构化投影同源。 */
  productionRecoveryBlocked?: string;
  /** control/get 的持久阻断 + 步骤/订单投影，结构同 resume/attach 的恢复结果；无显式阻断时不下发。 */
  productionRecovery?: AgentProductionRecoveryResult;
};

/** 服务端 alternatives manifest 的控制视图投影（与 alternatives.ts 的 branch/comparison/selection 同步）。 */
export type AgentAlternativeReviewControl = {
  pass?: boolean; score?: number; deliveryStatus?: string; summary?: string; rounds?: number; defects?: number; reportPath?: string; evidenceDir?: string;
};
export type AgentAlternativeBranchControl = {
  id: string; title: string; status: string; directory?: string; briefPath?: string; timelinePath?: string; canvasPath?: string;
  brief?: string; creativeDirection?: string; keyDifferences?: string[]; shotOutline?: string[];
  outputPath?: string; sourceCanvasPath?: string; sourceRevision?: string; productionId?: string;
  review?: AgentAlternativeReviewControl; gaps?: string[]; elimination?: { reason: string; evidence: string[] };
};
export type AgentAlternativesComparison = {
  generatedAt: string;
  recommendedId?: string;
  order: string[];
  reason: string;
  rows: {
    branchId: string; title: string; status: string; outputPath: string; productionId?: string;
    durationSeconds?: number; ratio?: string; rounds: number; rank: number; selected?: boolean;
    review?: AgentAlternativeReviewControl; gaps: string[];
    elimination?: { reason: string; evidence: string[] };
  }[];
};
export type AgentAlternativeSelection = { branchId: string; title: string; selectedAt: string; by: "user" | "auto"; reason?: string; previousBranchId?: string };

type SessionControlIntent = { seq: number; value: boolean; runId?: string };
/** ACT: 每个会话一条串行链；seq 单调递增，latest 只保留最新意图，旧意图在真正发请求前跳过。 */
type SessionControlState = {
  seq: number;
  chain: Promise<unknown>;
  latest?: SessionControlIntent;
  authority?: AgentSessionControl;
  /** 读取代次：命令或新的读取到来时递增，用来丢弃旧 GET/旧响应。 */
  loadSeq: number;
  /** 最近一次广播到其他窗口的控制签名；相同状态不重复广播，避免多窗口互相回声。 */
  published?: string;
};

/**
 * 跨窗口控制更新事件：服务端 set 成功/run 结束/准备态→活动态先推给主窗口事件流，
 * 主窗口再经 BroadcastChannel 广播给同源其他窗口，不必等 2 秒轮询。
 * ACT: 事件字段固定带 sessionFile/runId/unattended/controlRevision/commandSeq；跟随窗口只按视图对齐，
 * 不覆盖本窗口尚未落定的本地命令。
 */
export type AgentControlEvent = {
  type: "agentControl";
  directory: string;
  sessionFile: string;
  state: AgentControlState;
  runId?: string;
  unattended: boolean;
  controlRevision: number;
  commandSeq?: number;
  videoSettings?: VideoSettings | null;
  videoSettingsRevision?: number;
};

function readControlVideoSettings(value: unknown): VideoSettings | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  const parsed = videoSettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function readAgentControlEvent(event: unknown): AgentControlEvent | undefined {
  if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;
  const record = event as Record<string, unknown>;
  if (record.type !== "agentControl" || typeof record.sessionFile !== "string" || typeof record.directory !== "string" || !record.directory.trim()) return undefined;
  if (record.state !== "active" && record.state !== "preparing" && record.state !== "idle") return undefined;
  if (typeof record.unattended !== "boolean" || typeof record.controlRevision !== "number") return undefined;
  const videoSettings = readControlVideoSettings(record.videoSettings);
  const videoSettingsRevision = typeof record.videoSettingsRevision === "number" && Number.isFinite(record.videoSettingsRevision)
    ? Math.max(0, Math.floor(record.videoSettingsRevision)) : undefined;
  return {
    type: "agentControl",
    directory: record.directory,
    sessionFile: record.sessionFile,
    state: record.state,
    runId: typeof record.runId === "string" ? record.runId : undefined,
    unattended: record.unattended,
    controlRevision: record.controlRevision,
    commandSeq: typeof record.commandSeq === "number" ? record.commandSeq : undefined,
    ...(videoSettings !== undefined ? { videoSettings } : {}),
    ...(videoSettingsRevision !== undefined ? { videoSettingsRevision } : {}),
  };
}

// ACT: 同源多个窗口共享一个控制广播通道；没有 BroadcastChannel 的环境退回纯轮询，不影响功能。
const controlChannel = typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel("easyvideogen:agentControl");
if (controlChannel) {
  controlChannel.onmessage = (event: MessageEvent) => {
    const data = event.data as { directory?: unknown; sessionFile?: unknown; view?: unknown } | undefined;
    // ACT: 接管代次与运行态控制共用通道；按消息类型分流，未知消息忽略。
    if (applyOwnerEpochMessage(data)) return;
    if (!data || typeof data.directory !== "string" || !data.directory.trim() || typeof data.sessionFile !== "string") return;
    applyRemoteControl(data.directory, data.sessionFile, data.view, false);
  };
}

const localUnattended = reactive(new Map<string, boolean>());
const runtimeControl = reactive(new Map<string, AgentSessionControl>());
const controlStates = new Map<string, SessionControlState>();
const controlListeners = new Map<string, Set<(view: AgentSessionControl) => void>>();
export const activeAgentSession = ref<string>();
export const activeAgentDirectory = ref<string>();
// ACT: 画布重命名/移动后，前端会话在内存中的绑定路径随之收敛；服务端绑定由下次快照或运行校正。
const canvasPathAliases = reactive(new Map<string, string>());
function normalizedDirectory(directory: string | undefined) {
  return (directory ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
}
function scopedSessionKey(directory: string | undefined, sessionFile: string) {
  return `${normalizedDirectory(directory)}\u0000${sessionFile}`;
}
function scopedCanvasPath(directory: string | undefined, canvasId: string) {
  return `${normalizedDirectory(directory)}\u0000${canvasId.replaceAll("\\", "/")}`;
}
function existingSessionKeys(sessionFile: string) {
  const suffix = `\u0000${sessionFile}`;
  const keys = new Set<string>();
  for (const map of [localUnattended, runtimeControl, controlStates, controlListeners, executionStates, executionListeners]) {
    for (const key of map.keys()) if (key.endsWith(suffix)) keys.add(key);
  }
  return keys;
}
function sessionKeyFor(sessionFile: string, directory?: string) {
  if (directory !== undefined) return scopedSessionKey(directory, sessionFile);
  // ACT: 调用方未带工作区时兼容旧调用：优先权威运行态键，避免仅登记过监听的工作区别名造成歧义。
  const keys = [...existingSessionKeys(sessionFile)];
  if (!keys.length) return undefined;
  const authoritative = keys.filter(key => runtimeControl.has(key) || controlStates.has(key));
  const candidates = authoritative.length ? authoritative : keys;
  return [...candidates].sort((left, right) => right.length - left.length)[0];
}
function writableSessionKey(sessionFile: string, directory?: string) {
  return sessionKeyFor(sessionFile, directory) ?? scopedSessionKey(directory, sessionFile);
}
export function rememberCanvasRename(previous: string, target: string, directory?: string) {
  const from = previous.replaceAll("\\", "/");
  const to = target.replaceAll("\\", "/");
  if (from && to && from !== to) {
    canvasPathAliases.set(scopedCanvasPath(directory, from), to);
    window.dispatchEvent(new CustomEvent("easyvideogen:canvasRenamed", { detail: { directory: normalizedDirectory(directory), previous: from, target: to } }));
  }
}
export function canonicalCanvasPath(canvasId: string, directory?: string) {
  let value = canvasId.replaceAll("\\", "/");
  for (let depth = 0; depth < 8; depth++) {
    const next = canvasPathAliases.get(scopedCanvasPath(directory, value));
    if (!next || next === value) break;
    value = next;
  }
  return value;
}

/** 会话恢复时统一画布身份口径；空值不参与匹配。 */
export function sessionCanvasKey(value: string | undefined, directory?: string) {
  const trimmed = value?.trim();
  return trimmed ? canonicalCanvasPath(trimmed, directory).replaceAll("\\", "/").replace(/^\.?\//, "") : "";
}

/**
 * 按当前活动画布选择要恢复的会话：只恢复绑定同一画布的会话；
 * 当前画布明确但没有匹配项时不为用户打开其它画布的会话（返回 undefined，由调用方新建空白会话）。
 * 项目没有画布绑定时保留聊天会话的原有恢复行为。
 */
export function selectSessionForCanvas<T extends { file: string; canvasId?: string }>(
  sessions: readonly T[],
  activeCanvas: string | undefined,
  directory?: string,
): T | undefined {
  const current = sessionCanvasKey(activeCanvas, directory);
  const hasCanvasSessions = sessions.some(item => Boolean(sessionCanvasKey(item.canvasId, directory)));
  if (current) {
    const matched = sessions.find(item => sessionCanvasKey(item.canvasId, directory) === current);
    if (matched) return matched;
    // ACT: 当前画布明确时只接受精确绑定；旧的无画布会话仍可从历史菜单手动打开，不能自动接管新画布。
    return undefined;
  }
  return hasCanvasSessions ? undefined : sessions[0];
}

export function setSessionUnattended(sessionFile: string | undefined, value: boolean, directory?: string) {
  if (!sessionFile) return;
  const key = writableSessionKey(sessionFile, directory);
  if (value) localUnattended.set(key, true);
  else localUnattended.delete(key);
}

export function isSessionUnattended(sessionFile: string | undefined, directory?: string) {
  if (!sessionFile) return false;
  const key = sessionKeyFor(sessionFile, directory);
  if (!key) return false;
  return runtimeControl.get(key)?.unattended ?? localUnattended.get(key) === true;
}

/** ACT: 按钮在命令落定前显示最后一次点击；中间的 GET/409 只更新权威状态，不把用户意图闪回去。 */
export function getSessionUnattendedDisplay(sessionFile: string | undefined, directory?: string) {
  if (!sessionFile) return false;
  const key = sessionKeyFor(sessionFile, directory);
  if (!key) return false;
  return controlStates.get(key)?.latest?.value ?? isSessionUnattended(sessionFile, directory);
}

export function getSessionControl(sessionFile: string | undefined, directory?: string) {
  if (!sessionFile) return undefined;
  const key = sessionKeyFor(sessionFile, directory);
  return key ? runtimeControl.get(key) : undefined;
}

// ACT: 素材面板只读取当前活动会话的明确状态；运行中的 run 授权由服务端控制对象实时决定。
export const agentUnattended = computed(() => isSessionUnattended(activeAgentSession.value, activeAgentDirectory.value));

function sessionControlState(directory: string | undefined, sessionFile: string) {
  const key = writableSessionKey(sessionFile, directory);
  let state = controlStates.get(key);
  if (!state) {
    state = { seq: 0, chain: Promise.resolve(), loadSeq: 0 };
    controlStates.set(key, state);
  }
  return state;
}

function idleControlView(directory: string | undefined, sessionFile: string): AgentSessionControl {
  const key = sessionKeyFor(sessionFile, directory);
  return { state: "idle", sessionId: sessionFile, unattended: Boolean(key && localUnattended.get(key) === true), controlRevision: 0 };
}

function notifyControl(directory: string | undefined, sessionFile: string) {
  const key = sessionKeyFor(sessionFile, directory);
  if (!key) return;
  const view = controlStates.get(key)?.authority ?? idleControlView(directory, sessionFile);
  for (const listener of [...(controlListeners.get(key) ?? [])]) {
    try {
      listener(view);
    } catch (error) {
      console.warn("同步无人值守状态失败", error);
    }
  }
}

function controlSignature(view: AgentSessionControl) {
  return `${view.state}|${view.runId ?? ""}|${view.unattended}|${view.controlRevision}|${view.commandSeq ?? 0}|${view.videoSettingsRevision ?? ""}|${view.videoSettings ? JSON.stringify(view.videoSettings) : ""}`;
}

function publishControl(directory: string | undefined, sessionFile: string, state: SessionControlState, view: AgentSessionControl) {
  if (!controlChannel) return;
  const signature = controlSignature(view);
  if (state.published === signature) return;
  state.published = signature;
  try { controlChannel.postMessage({ directory: normalizedDirectory(directory), sessionFile, view }); } catch { /* 广播失败不影响本窗口状态 */ }
}

/** ACT: 回写权威视图；success/GET/409 的 current view 都走这里，保证订阅者拿到的始终是最新服务端状态。 */
function applyControl(directory: string | undefined, sessionFile: string, state: SessionControlState, view: AgentSessionControl, publish = true) {
  state.authority = view;
  // ACT: 服务端回传的序号是跨刷新/跨窗口的续接点；对齐后本窗口的 seq 不会因为从 0 开始而被静默丢弃。
  if (view.commandSeq !== undefined) state.seq = Math.max(state.seq, view.commandSeq);
  // 在途读取比这次回写更旧，返回后一律丢弃。
  state.loadSeq += 1;
  const key = writableSessionKey(sessionFile, directory);
  if (view.state === "idle") runtimeControl.delete(key);
  else runtimeControl.set(key, view);
  setSessionUnattended(sessionFile, view.unattended, directory);
  notifyControl(directory, sessionFile);
  if (publish) publishControl(directory, sessionFile, state, view);
}

/**
 * 应用服务端/其他窗口的控制事件。
 * ACT: 本窗口有尚未落定的本地命令时不覆盖，等该命令的 success/409 带回权威值；
 * 其余情况按 revision 防旧覆盖，与 applyControl 共用同一写入路径。
 */
function applyRemoteControl(directory: string, sessionFile: string, raw: unknown, publish: boolean) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const record = raw as Record<string, unknown>;
  const state = sessionControlState(directory, sessionFile);
  if (state.latest) return;
  if (record.state === "idle") {
    // ACT: 只结束同一个 run 的运行态；runId 不明或已切换到新 run 时不得清掉更新的权威值。
    if (!state.authority || typeof record.runId !== "string" || state.authority.runId !== record.runId) return;
    state.authority = undefined;
    state.loadSeq += 1;
    runtimeControl.delete(writableSessionKey(sessionFile, directory));
    notifyControl(directory, sessionFile);
    return;
  }
  // ACT: 服务端事件以 sessionFile 标识会话；视图解析需要 sessionId，同名字段就地补齐。
  const parsed = parseControlView(record.sessionId === undefined ? { ...record, sessionId: record.sessionFile } : raw);
  if (!parsed || !isNewerControl(state.authority, parsed)) return;
  applyControl(directory, sessionFile, state, parsed, publish);
}

/** 事件流里收到服务器的 agentControl：按权威视图对齐，并把变化继续广播给同源其他窗口。 */
export function applyServerControlEvent(event: AgentControlEvent, directory?: string) {
  if (!event.directory.trim() || (directory !== undefined && normalizedDirectory(event.directory) !== normalizedDirectory(directory))) return;
  applyRemoteControl(event.directory, event.sessionFile, event, true);
}

/** ACT: 兼容新旧服务端视图；旧服务端没有 state 字段时按 active 处理，空数据按空闲处理。 */
function parseControlView(data: unknown): AgentSessionControl | undefined {
  let candidate = data;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate) && "view" in candidate) {
    candidate = (candidate as { view?: unknown }).view;
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return undefined;
  const record = candidate as Record<string, unknown>;
  // ACT: 服务端没有活动 run 时返回 idle 视图（会话历史里的持久偏好），打开/刷新/切窗口都按它对齐。
  const state = record.state === "active" || record.state === "preparing" || record.state === "idle"
    ? record.state
    : typeof record.runId === "string" && typeof record.unattended === "boolean" ? "active" : undefined;
  if (!state || typeof record.sessionId !== "string" || typeof record.unattended !== "boolean" || typeof record.controlRevision !== "number") return undefined;
  // ACT: control/get 的 production 投影与内存 productionRecoveryBlocked 不能是死字段；统一成 resume/attach 同结构下发。
  // 广播里已经是结构化视图，先按原结构读取，避免其它窗口只靠轮询才能拿到阻断。
  const productionRecoveryBlocked = typeof record.productionRecoveryBlocked === "string" && record.productionRecoveryBlocked
    ? record.productionRecoveryBlocked : undefined;
  const productionRecovery = readProductionRecoveryResult(record.productionRecovery)
    ?? readControlProductionRecovery(record.production, productionRecoveryBlocked);
  const videoSettings = readControlVideoSettings(record.videoSettings);
  const videoSettingsRevision = typeof record.videoSettingsRevision === "number" && Number.isFinite(record.videoSettingsRevision)
    ? Math.max(0, Math.floor(record.videoSettingsRevision)) : undefined;
  return {
    state,
    sessionId: record.sessionId,
    runId: typeof record.runId === "string" ? record.runId : undefined,
    canvasId: typeof record.canvasId === "string" ? record.canvasId : undefined,
    goal: record.goal === "finalVideo" ? "finalVideo" : record.goal === "chat" ? "chat" : undefined,
    ...(videoSettings !== undefined ? { videoSettings } : {}),
    ...(videoSettingsRevision !== undefined ? { videoSettingsRevision } : {}),
    unattended: record.unattended,
    controlRevision: record.controlRevision,
    commandSeq: typeof record.commandSeq === "number" ? record.commandSeq : undefined,
    ...(typeof record.preferenceRevision === "number" ? { preferenceRevision: record.preferenceRevision } : {}),
    ...(typeof record.preferenceSavedAt === "string" ? { preferenceSavedAt: record.preferenceSavedAt } : {}),
    ...(record.preferenceBlocked === true ? { preferenceBlocked: true } : {}),
    ...(typeof record.preferenceReason === "string" ? { preferenceReason: record.preferenceReason } : {}),
    ...(typeof record.preferenceDurable === "boolean" ? { preferenceDurable: record.preferenceDurable } : {}),
    inputRevision: typeof record.inputRevision === "number" ? record.inputRevision : undefined,
    pendingInput: typeof record.pendingInput === "boolean" ? record.pendingInput : undefined,
    // ACT: 三方案分支/对比/选择随控制视图下发；面板按 manifestPath 定位，刷新/跟随窗口不取工作区最新。
    ...(Array.isArray(record.alternatives) ? { alternatives: record.alternatives as AgentAlternativeBranchControl[] } : {}),
    ...(typeof record.alternativesManifestPath === "string" ? { alternativesManifestPath: record.alternativesManifestPath } : {}),
    ...(typeof record.alternativesQuestion === "string" ? { alternativesQuestion: record.alternativesQuestion } : {}),
    ...(record.alternativesStatus === "pendingBranches" || record.alternativesStatus === "inProgress" || record.alternativesStatus === "settled" ? { alternativesStatus: record.alternativesStatus } : {}),
    ...(record.alternativesComparison && typeof record.alternativesComparison === "object" ? { alternativesComparison: record.alternativesComparison as AgentAlternativesComparison } : {}),
    ...(record.alternativesSelection && typeof record.alternativesSelection === "object" ? { alternativesSelection: record.alternativesSelection as AgentAlternativeSelection } : {}),
    ...(productionRecoveryBlocked ? { productionRecoveryBlocked } : {}),
    ...(productionRecovery ? { productionRecovery } : {}),
  };
}

function controlErrorCode(data: unknown) {
  if (!data || typeof data !== "object") return undefined;
  const code = (data as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** ACT: 准备态 rev 恒为 0，不能拿它和 active 的 controlRevision 比大小；同 run 的 active 才按代次防旧覆盖。 */
function isNewerControl(current: AgentSessionControl | undefined, view: AgentSessionControl) {
  if (!current) return true;
  // ACT: preparing 不是新的权威运行态，不能把已拿到的 active（尤其 capability 降级后的 false）翻回去。
  if (view.state === "preparing") return current.state !== "active" || current.runId !== view.runId;
  if (view.state === "active" && current.state === "active" && current.runId === view.runId) {
    // ACT: 视频设置版本独立于 controlRevision；旧全量快照/旧广播带更低设置版本时不得回写权威设置。
    const incomingSettingsRevision = view.videoSettingsRevision ?? 0;
    const currentSettingsRevision = current.videoSettingsRevision ?? 0;
    if (incomingSettingsRevision !== currentSettingsRevision) return incomingSettingsRevision > currentSettingsRevision;
    return view.controlRevision >= current.controlRevision;
  }
  return true;
}

function controlRequestHeaders() {
  return { "Accept-Language": locale.value, "Content-Type": "application/json", "x-easyvideogen-workspace": "1" };
}

/**
 * ACT: 串行下发控制命令；用意图对象判断是否已被新点击替代，读取推进 seq 不会误丢用户命令。
 * 409 无运行任务不抛错（保留本地偏好并清运行态）；409 过期带当前视图时更新版本并有界重试，
 * 保证“最后写赢”不被自己前一条在途命令的 CAS 挡住。
 */
async function sendSessionControl(directory: string, sessionFile: string, state: SessionControlState, intent: SessionControlIntent) {
  // ACT: 无人值守长跑会频繁 noteAgentRunInput 抬升 controlRevision；只重试 1 次仍容易 409。
  // 有界多轮对齐后重发，保证用户开关不会被代次抖动吞掉。
  for (let attempt = 0; attempt < 5; attempt++) {
    if (state.latest !== intent) return state.authority;
    if (state.seq !== intent.seq) intent.seq = ++state.seq;
    const runId = intent.runId ?? state.authority?.runId;
    const expectedRevision = state.authority?.state === "active" ? state.authority.controlRevision : undefined;
    const response = await fetch("/api/agent/control/set", {
      method: "POST",
      headers: controlRequestHeaders(),
      body: JSON.stringify({ directory, sessionFile, runId, unattended: intent.value, seq: intent.seq, expectedRevision }),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json().catch(() => null) as { code?: number; data?: unknown; message?: string } | null;
    // ACT: 响应回来前又来了新命令或运行态已被清理：本响应过期，不能覆盖新状态。
    if (state.latest !== intent) return state.authority;
    const view = parseControlView(result?.data);
    if (response.ok && result?.code === 200) {
      if (!view) throw new Error(result?.message || "切换无人值守失败");
      if (!isNewerControl(state.authority, view)) return state.authority;
      applyControl(directory, sessionFile, state, view);
      return view;
    }
    if (response.status === 409 && view) {
      // ACT: CAS 冲突/命令过期/任务变化都带当前 view：先回写权威值，再用新序号+新 revision 重发，
      // 不能复用旧 seq（applyControl 已把本地 seq 对齐到服务端 commandSeq）。
      if (isNewerControl(state.authority, view)) applyControl(directory, sessionFile, state, view);
      if (state.latest !== intent) return state.authority;
      if (attempt < 4) {
        // ACT: 用返回视图的 runId/commandSeq 重新绑定后重试；run 刚切换时不能继续带旧 runId。
        intent.runId = state.authority?.runId ?? view.runId ?? intent.runId;
        intent.seq = ++state.seq;
        continue;
      }
      throw new Error(result?.message || "无人值守状态已变化，请刷新后重试");
    }
    if (response.status === 409) {
      const code = controlErrorCode(result?.data);
      // ACT: 没有运行任务（或 run 刚结束、control 已不存在）不是失败：保留本地偏好给下一次发送，清运行态，避免 UI 误报。
      if (!code || code === "AGENT_CONTROL_UNAVAILABLE" || code === "AGENT_CONTROL_STALE") {
        state.authority = undefined;
        state.loadSeq += 1;
        runtimeControl.delete(writableSessionKey(sessionFile, directory));
        setSessionUnattended(sessionFile, intent.value, directory);
        notifyControl(directory, sessionFile);
        return idleControlView(directory, sessionFile);
      }
    }
    throw new Error(result?.message || "切换无人值守失败");
  }
  throw new Error("无人值守状态已变化，请刷新后重试");
}

/**
 * 运行中切换无人值守：服务端控制对象是唯一权威；没有活动 run 时只更新下一次运行的本地偏好。
 * ACT: 新命令到来时旧命令若还没发就跳过；返回值是最新权威视图（空闲时返回 idle）。
 */
export async function applySessionUnattended(directory: string, sessionFile: string | undefined, value: boolean, runId?: string) {
  if (!sessionFile) return undefined;
  const previous = isSessionUnattended(sessionFile, directory);
  setSessionUnattended(sessionFile, value, directory);
  if (!directory) return undefined;
  const state = sessionControlState(directory, sessionFile);
  state.seq += 1;
  const intent: SessionControlIntent = { seq: state.seq, value, runId: runId ?? state.authority?.runId };
  state.latest = intent;
  // 旧 GET 可能读到切换前的状态，先作废。
  state.loadSeq += 1;
  notifyControl(directory, sessionFile);
  const task = state.chain.then(async () => {
    if (state.latest !== intent) return state.authority ?? idleControlView(directory, sessionFile);
    // ACT: 刷新/换窗口后本地还没有权威视图时先读一次服务端：不能把运行中的开关只写成本地偏好，
    // 也不能拿着从 0 开始的 seq 直接下发（服务端会按 stale-seq 拒绝）。读取同时把 seq 对齐到 commandSeq。
    if (!state.authority && !intent.runId) {
      await loadSessionControl(directory, sessionFile).catch(() => undefined);
    }
    if (state.latest !== intent) return state.authority ?? idleControlView(directory, sessionFile);
    // 既没有运行态也没有 runId：只留本地偏好，等下一次发送时随请求体带上。
    if (!state.authority && !intent.runId) {
      setSessionUnattended(sessionFile, intent.value, directory);
      return idleControlView(directory, sessionFile);
    }
    return sendSessionControl(directory, sessionFile, state, intent);
  }).catch(error => {
    // ACT: 已被后一次点击替代的请求失败不能回滚新意图，也不能给新操作弹出旧错误。
    if (state.latest !== intent) return state.authority ?? idleControlView(directory, sessionFile);
    // ACT: 服务端拒绝（如核心能力不完整）后回滚本地偏好；订阅者会据此把 UI 校正回权威值。
    setSessionUnattended(sessionFile, state.authority?.unattended ?? previous, directory);
    throw error;
  }).finally(() => {
    // ACT: 命令已落定（含对齐重编号），清掉在途标记，后续服务端控制事件不再被挡住。
    if (state.latest === intent) {
      state.latest = undefined;
      notifyControl(directory, sessionFile);
    }
  });
  state.chain = task.then(() => undefined, () => undefined);
  return task;
}

/** 发送消息前等待本会话在途控制命令落定，确保请求体带的是最新值。 */
export async function flushSessionControl(sessionFile: string | undefined, directory?: string) {
  if (!sessionFile) return;
  const key = sessionKeyFor(sessionFile, directory);
  const state = key ? controlStates.get(key) : undefined;
  if (!state) return;
  await state.chain.catch(() => undefined);
}

/** ACT: run 结束清运行态；本地偏好保留（下一次发送沿用用户最后一次选择），在途命令/读取一并作废。 */
export function clearSessionControl(sessionFile: string | undefined, directory?: string) {
  if (!sessionFile) return;
  const state = sessionKeyFor(sessionFile, directory) ? controlStates.get(sessionKeyFor(sessionFile, directory)!) : undefined;
  if (!state) return;
  const previousRunId = state.authority?.runId;
  state.seq += 1;
  state.latest = undefined;
  state.loadSeq += 1;
  state.authority = undefined;
  runtimeControl.delete(writableSessionKey(sessionFile, directory));
  applySessionExecutionView(sessionFile, undefined, directory);
  notifyControl(directory, sessionFile);
  // ACT: run 结束也广播 idle（带结束的 runId），其他窗口只清同一个 run，不误伤已经开始的下一轮。
  if (previousRunId) publishControl(directory, sessionFile, state, { ...idleControlView(directory, sessionFile), runId: previousRunId, commandSeq: state.seq });
}

/**
 * 发送消息前解析本次应带的权威开关。
 * ACT: 先等在途控制命令落定，再读服务端视图；有活动 run 时一律用服务端值（刷新/换窗口后发送也一致），
 * 只有没有运行态时才用本地偏好预置下一次运行。返回 matchesRun 表示服务端 run 是否仍是调用方预期的那一个。
 */
export async function resolveSessionSendControl(directory: string, sessionFile: string | undefined, expectedRunId?: string) {
  if (!sessionFile) return { unattended: false, runId: undefined as string | undefined, matchesRun: true, videoSettings: undefined as VideoSettings | null | undefined, videoSettingsRevision: undefined as number | undefined };
  await flushSessionControl(sessionFile, directory);
  let view = getSessionControl(sessionFile, directory);
  if (directory) {
    try { view = (await loadSessionControl(directory, sessionFile)) ?? getSessionControl(sessionFile, directory); }
    catch { /* 读取失败沿用已对齐的权威视图或本地偏好，服务端仍会按 runId/revision 校验 */ }
  }
  if (view?.state === "active") {
    return {
      unattended: view.unattended,
      runId: view.runId,
      matchesRun: !expectedRunId || view.runId === expectedRunId,
      videoSettings: view.videoSettings,
      videoSettingsRevision: view.videoSettingsRevision,
    };
  }
  // ACT: 没有活动 run 时优先用服务端持久偏好（跨重启/换窗口一致）；读不到才退回本窗口内存值。
  return {
    unattended: view ? view.unattended : isSessionUnattended(sessionFile, directory),
    runId: undefined,
    matchesRun: true,
    videoSettings: view?.videoSettings,
    videoSettingsRevision: view?.videoSettingsRevision,
  };
}

export function onSessionControlChange(sessionFile: string | undefined, listener: (view: AgentSessionControl) => void, directory?: string) {
  if (!sessionFile) return () => {};
  const key = sessionKeyFor(sessionFile, directory) ?? writableSessionKey(sessionFile, directory);
  let listeners = controlListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    controlListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && controlListeners.get(key) === listeners) controlListeners.delete(key);
  };
}

/**
 * 读取权威控制状态：active/preparing 回写并通知，null 清运行态。
 * ACT: 读取按代次/revision 校验；慢到的旧 GET 不能覆盖刚下发的新命令或更新后的状态。
 */
export async function loadSessionControl(directory: string, sessionFile: string | undefined) {
  if (!directory || !sessionFile) return undefined;
  const state = sessionControlState(directory, sessionFile);
  const token = state.loadSeq += 1;
  const query = new URLSearchParams({ directory, sessionFile });
  const response = await fetch(`/api/agent/control/get?${query}`, { headers: { "x-easyvideogen-workspace": "1" }, signal: AbortSignal.timeout(10000) });
  const result = await response.json().catch(() => null) as { code?: number; data?: unknown; message?: string } | null;
  if (state.loadSeq !== token) return state.authority;
  if (!response.ok || result?.code !== 200) throw new Error(result?.message || "读取无人值守状态失败");
  const view = parseControlView(result?.data);
  if (!view) {
    const previousRunId = state.authority?.runId;
    if (state.authority) {
      state.authority = undefined;
      runtimeControl.delete(writableSessionKey(sessionFile, directory));
      notifyControl(directory, sessionFile);
    }
    if (previousRunId) publishControl(directory, sessionFile, state, { ...idleControlView(directory, sessionFile), runId: previousRunId, commandSeq: state.seq });
    return undefined;
  }
  // ACT: 空闲视图只是持久偏好，重复轮询读到同一值时不再通知订阅者（避免轮询触发面板重渲染）。
  // ACT: 持久阻断随空闲视图下发；阻断出现/消失时必须通知，不能被“偏好没变”早退吞掉。
  if (view.state === "idle" && state.authority?.state === "idle" && state.authority.unattended === view.unattended
    && !view.productionRecovery && !state.authority.productionRecovery) {
    return state.authority;
  }
  if (!isNewerControl(state.authority, view)) return state.authority;
  applyControl(directory, sessionFile, state, view);
  return view;
}

/** 会话快照里携带的控制视图：只读跟随窗口用它实时对齐，不覆盖更新的本地命令响应。 */
export function applySessionControlView(sessionFile: string, view: { runId: string; unattended: boolean; controlRevision: number; commandSeq?: number } | null | undefined, directory?: string) {
  if (!sessionFile) return;
  const state = sessionControlState(directory, sessionFile);
  if (!view?.runId) {
    // ACT: 快照明确没有活动 run 时清运行态（保留本地偏好），跟随窗口不必等广播才看到 run 结束。
    applySessionExecutionView(sessionFile, undefined, directory);
    if (!state.authority) return;
    state.authority = undefined;
    state.loadSeq += 1;
    runtimeControl.delete(writableSessionKey(sessionFile, directory));
    notifyControl(directory, sessionFile);
    return;
  }
  const parsed = parseControlView({ state: "active", ...view });
  if (!parsed || !isNewerControl(state.authority, parsed)) return;
  applyControl(directory, sessionFile, state, parsed);
}

/**
 * 执行暂停/继续的状态投影：与服务端 execution gate 同形，只用于界面显示和按钮状态。
 * ACT: 任务暂停只停后续动作，不解除画布对象的接管暂停；两者各存一份，互不清除。
 */
export type AgentExecutionState = {
  status: "running" | "pausing" | "paused";
  phase: string;
  since: number;
};

const executionStates = reactive(new Map<string, AgentExecutionState>());
const executionListeners = new Map<string, Set<(state: AgentExecutionState | undefined) => void>>();

function parseExecutionState(data: unknown): AgentExecutionState | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  if (record.status !== "running" && record.status !== "pausing" && record.status !== "paused") return undefined;
  if (typeof record.phase !== "string" || typeof record.since !== "number") return undefined;
  return { status: record.status, phase: record.phase, since: record.since };
}

function notifyExecution(directory: string | undefined, sessionFile: string, state: AgentExecutionState | undefined) {
  const key = sessionKeyFor(sessionFile, directory);
  if (!key) return;
  for (const listener of [...(executionListeners.get(key) ?? [])]) {
    try {
      listener(state);
    } catch (error) {
      console.warn("同步执行状态失败", error);
    }
  }
}

export function getSessionExecution(sessionFile: string | undefined, directory?: string) {
  if (!sessionFile) return undefined;
  const key = sessionKeyFor(sessionFile, directory);
  return key ? executionStates.get(key) : undefined;
}

export function isSessionExecutionPaused(sessionFile: string | undefined, directory?: string) {
  return getSessionExecution(sessionFile, directory)?.status === "paused";
}

export function onSessionExecutionChange(sessionFile: string | undefined, listener: (state: AgentExecutionState | undefined) => void, directory?: string) {
  if (!sessionFile) return () => {};
  const key = sessionKeyFor(sessionFile, directory) ?? writableSessionKey(sessionFile, directory);
  let listeners = executionListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    executionListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners!.delete(listener);
    if (!listeners!.size) executionListeners.delete(key);
  };
}

/** ACT: 快照、事件或本地命令响应统一回写执行状态；undefined 表示当前没有活动执行。 */
export function applySessionExecutionView(sessionFile: string | undefined, state: AgentExecutionState | undefined, directory?: string) {
  if (!sessionFile) return;
  const key = writableSessionKey(sessionFile, directory);
  if (state) executionStates.set(key, { ...state });
  else executionStates.delete(key);
  notifyExecution(directory, sessionFile, state);
}

export function clearSessionExecution(sessionFile: string | undefined, directory?: string) {
  applySessionExecutionView(sessionFile, undefined, directory);
}

/** 暂停或继续当前运行；服务端返回权威状态，只更新执行投影，不改动对象接管暂停。 */
export async function changeExecution(directory: string, sessionFile: string, runId: string, action: "pause" | "resume"): Promise<AgentExecutionState> {
  if (!directory || !sessionFile || !runId) throw new Error("更新执行状态缺少目标会话");
  const response = await fetch("/api/agent/execution", {
    method: "POST",
    headers: controlRequestHeaders(),
    body: JSON.stringify({ directory, sessionFile, runId, action }),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => null) as { code?: number; data?: unknown; message?: string } | null;
  if (!response.ok || result?.code !== 200) {
    throw Object.assign(new Error(result?.message || "更新执行状态失败，请重试"), { status: response.status, code: controlErrorCode(result?.data) });
  }
  const state = parseExecutionState(result?.data);
  if (!state) throw new Error("执行状态响应无效，请刷新对话后重试");
  applySessionExecutionView(sessionFile, state, directory);
  return state;
}

export function pauseExecution(directory: string, sessionFile: string, runId: string) {
  return changeExecution(directory, sessionFile, runId, "pause");
}

export function resumeExecution(directory: string, sessionFile: string, runId: string) {
  return changeExecution(directory, sessionFile, runId, "resume");
}

type NodeEditRequest = { canvasId: string; nodeId: string };
type NodeEditHandler = (request: NodeEditRequest) => Promise<void>;
let nodeEditHandler: NodeEditHandler | undefined;
export function registerNodeEditHandler(handler: NodeEditHandler) {
  nodeEditHandler = handler;
  return () => { if (nodeEditHandler === handler) nodeEditHandler = undefined; };
}
export async function requestNodeEdit(request: NodeEditRequest) {
  if (!nodeEditHandler) throw new Error("请先打开 Agent 对话并完成初始化");
  await nodeEditHandler(request);
}

type MaterialRecommendationHandler = (canvasId?: string) => Promise<void>;
let materialRecommendationHandler: MaterialRecommendationHandler | undefined;
export function registerMaterialRecommendationHandler(handler: MaterialRecommendationHandler) {
  materialRecommendationHandler = handler;
  return () => { if (materialRecommendationHandler === handler) materialRecommendationHandler = undefined; };
}
export async function requestMaterialRecommendation(canvasId?: string) {
  if (!materialRecommendationHandler) throw new Error("请先打开 Agent 对话并选择模型，再生成推荐");
  await materialRecommendationHandler(canvasId);
}

const stopListeners = new Set<(runIds: string[]) => void>();

export function onAgentStopped(listener: (runIds: string[]) => void) {
  stopListeners.add(listener);
  return () => { stopListeners.delete(listener); };
}

export type AgentStopOutcome = {
  abortedRunIds: string[];
  stoppedProductions: number;
  withdrawnMediaTaskIds: string[];
  unknownRunIds: string[];
};

/**
 * 统一恢复入口（attach/resume）的阻断原因，与服务端 ProductionRecoveryBlock 同名字段。
 * ACT: kind 只映射已知阻断，未知值降级为 unknown 并保留 detail 供界面说明事实；界面不据此推断可重试动作。
 */
export type AgentProductionRecoveryBlockKind = "missingPlugin" | "corrupt" | "eacces" | "preferenceConflict" | "reconcileRequired" | "unknown";
export type AgentProductionRecoveryBlock = { kind: AgentProductionRecoveryBlockKind; detail?: string };
/** 恢复结果视图；started/running 只决定是否接流，不能当作制作步骤完成标志。 */
export type AgentProductionRecoveryView = { runStarted: boolean; stepPending: number; stepDone: number; externalOrders: number };
export type AgentProductionRecoveryStep = { stepId: string; kind: string; status: string; taskId?: string; opId?: string; reason?: string };
export type AgentProductionRecoveryResult = {
  /** 服务端现有状态枚举（noProduction/delivered/stopped/preferenceOff/preferenceMismatch/blocked/heldByActiveRun/waitingExecutor/reconcileRequired/resumable），不做收敛。 */
  status: string;
  steps: AgentProductionRecoveryStep[];
  started?: boolean;
  running?: boolean;
  reason?: string;
  block?: AgentProductionRecoveryBlock;
  view?: AgentProductionRecoveryView;
  runId?: string;
  productionId?: string;
};

const productionRecoveryBlockKinds = new Set(["missingPlugin", "corrupt", "eacces", "preferenceConflict", "reconcileRequired"]);

function readProductionRecoveryBlock(raw: unknown): AgentProductionRecoveryBlock | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.kind !== "string" || !record.kind) return undefined;
  return {
    kind: productionRecoveryBlockKinds.has(record.kind) ? record.kind as AgentProductionRecoveryBlockKind : "unknown",
    ...(typeof record.detail === "string" && record.detail ? { detail: record.detail } : {}),
  };
}

function readProductionRecoveryView(raw: unknown): AgentProductionRecoveryView | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.runStarted !== "boolean" || typeof record.stepPending !== "number"
    || typeof record.stepDone !== "number" || typeof record.externalOrders !== "number") return undefined;
  return {
    runStarted: record.runStarted,
    stepPending: record.stepPending,
    stepDone: record.stepDone,
    externalOrders: record.externalOrders,
  };
}

/** 只读解析 attach 409 data / resume 200 body 里的统一入口结果；没有 status 的旧响应返回 undefined。 */
export function readProductionRecoveryResult(raw: unknown): AgentProductionRecoveryResult | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.status !== "string" || !record.status) return undefined;
  const steps: AgentProductionRecoveryStep[] = [];
  if (Array.isArray(record.steps)) {
    for (const item of record.steps) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const step = item as Record<string, unknown>;
      if (typeof step.stepId !== "string" || typeof step.kind !== "string" || typeof step.status !== "string") continue;
      steps.push({
        stepId: step.stepId,
        kind: step.kind,
        status: step.status,
        ...(typeof step.taskId === "string" ? { taskId: step.taskId } : {}),
        ...(typeof step.opId === "string" ? { opId: step.opId } : {}),
        ...(typeof step.reason === "string" && step.reason ? { reason: step.reason } : {}),
      });
    }
  }
  const block = readProductionRecoveryBlock(record.block);
  const view = readProductionRecoveryView(record.view);
  return {
    status: record.status,
    steps,
    ...(typeof record.started === "boolean" ? { started: record.started } : {}),
    ...(typeof record.running === "boolean" ? { running: record.running } : {}),
    ...(typeof record.reason === "string" && record.reason ? { reason: record.reason } : {}),
    ...(block ? { block } : {}),
    ...(view ? { view } : {}),
    ...(typeof record.runId === "string" ? { runId: record.runId } : {}),
    ...(typeof record.productionId === "string" ? { productionId: record.productionId } : {}),
  };
}

/** attach 200 NDJSON 回放前下发的首个结构化恢复事件；其它事件返回 undefined 交回原事件分发。 */
export function readProductionRecoveryEvent(event: unknown): AgentProductionRecoveryResult | undefined {
  if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;
  if ((event as { type?: unknown }).type !== "productionRecovery") return undefined;
  return readProductionRecoveryResult(event);
}

/**
 * control/get 的 `production` 投影（steps/view/block）与内存 `productionRecoveryBlocked` 归一到统一恢复结果。
 * ACT: 只在确有阻断时下发，避免把普通制作进度误当阻断；没有 view 时不伪造，交给上层按缺省显示。
 */
function readControlProductionRecovery(production: unknown, memoryBlocked: string | undefined): AgentProductionRecoveryResult | undefined {
  const record = production && typeof production === "object" && !Array.isArray(production)
    ? production as Record<string, unknown> : undefined;
  const block = readProductionRecoveryBlock(record?.block);
  if (!block && !memoryBlocked) return undefined;
  return readProductionRecoveryResult({
    status: block?.kind === "reconcileRequired" ? "reconcileRequired" : "blocked",
    steps: record?.steps,
    view: record?.view,
    ...(block ? { block } : {}),
    ...(memoryBlocked ? { reason: memoryBlocked } : {}),
    ...(typeof record?.productionId === "string" ? { productionId: record.productionId } : {}),
  });
}

/** 调用统一恢复入口；只要响应带结构化结果（含阻断）就返回给调用方展示，网络/解析失败才抛错。 */
export async function resumeProductionSession(directory: string, sessionFile: string) {
  const response = await fetch("/api/agent/resume", {
    method: "POST",
    headers: { "Accept-Language": locale.value, "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({ directory, sessionFile, windowId: agentWindowId }),
    signal: AbortSignal.timeout(30000),
  });
  const result = await response.json().catch(() => null) as { code?: number; message?: string; data?: unknown } | null;
  const recovery = readProductionRecoveryResult(result?.data);
  if (recovery) return { result: recovery, message: result?.message };
  if (!response.ok || result?.code !== 200) throw new Error(result?.message || "恢复制作失败，请重试");
  return { result: undefined, message: result?.message };
}

export type AgentStopOptions = {
  /** 制作停止按钮显式传 production；精确取消单个任务传 task。 */
  scope?: "task" | "production";
  expectedRevision?: number;
};

export async function stopAgent(directory: string, runIds: string[], sessionFile?: string, options: AgentStopOptions = {}): Promise<AgentStopOutcome> {
  // ACT: 跟随/刷新窗口可能只剩会话文件、没有可用 runId；服务端按会话当前活动运行兜底，不能再静默返回假装已停止。
  if (!runIds.length && !sessionFile) return { abortedRunIds: [], stoppedProductions: 0, withdrawnMediaTaskIds: [], unknownRunIds: [] };
  const response = await fetch("/api/agent/stop", {
    method: "POST",
    headers: { "Accept-Language": locale.value, "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({
      directory,
      runIds: [...new Set(runIds)],
      ...(sessionFile ? { sessionFile } : {}),
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
    }),
    keepalive: true,
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.code !== 200) throw new Error(result?.message || "停止生成失败，请重试");
  const outcome = (result.data ?? {}) as Partial<AgentStopOutcome>;
  const abortedRunIds = Array.isArray(outcome.abortedRunIds) ? outcome.abortedRunIds : runIds;
  // ACT: 通知监听器用服务端真实中止的 runId（含会话兜底/子 run 归一到根），不能只用客户端请求列表。
  for (const listener of stopListeners) listener(abortedRunIds.length ? abortedRunIds : runIds);
  return {
    abortedRunIds,
    stoppedProductions: typeof outcome.stoppedProductions === "number" ? outcome.stoppedProductions : 0,
    withdrawnMediaTaskIds: Array.isArray(outcome.withdrawnMediaTaskIds) ? outcome.withdrawnMediaTaskIds : [],
    unknownRunIds: Array.isArray(outcome.unknownRunIds) ? outcome.unknownRunIds : [],
  };
}

/**
 * 人工接管的本地投影：只认可信按下、编辑键和显式接管按钮，合成事件与键盘自动重复都不提升代次。
 * ACT: 暂停状态同步生效，派发方在同一个事件回调里就能看到；服务端代次由接管接口单独落账。
 */
export type AgentTakeoverTarget = { directory?: string; canvasPath: string; objectId?: string };
export type AgentTakeoverSource = "pointerdown" | "editKey" | "takeOverButton";
export type AgentTakeoverEvent = { isTrusted?: boolean; repeat?: boolean };

/** 接管代次与暂停位分开保存：显式恢复只清暂停，代次只增不减，避免历史与暂停共用一个 Map 键。 */
const manualOwnerEpochs = new Map<string, number>();
const pausedTargets = new Set<string>();
const takeoverListeners = new Set<(target: AgentTakeoverTarget, epoch: number) => void>();

function takeoverKey(target: AgentTakeoverTarget) {
  // ACT: 以工作区、画布、对象三元组建键；同名画布在不同工作区互不影响。
  return JSON.stringify([target.directory ?? "", canonicalCanvasPath(target.canvasPath), target.objectId ?? null]);
}

export function isTrustedTakeover(source: AgentTakeoverSource, event?: AgentTakeoverEvent) {
  if (source === "takeOverButton") return true;
  if (!event || event.isTrusted !== true) return false;
  return !(source === "editKey" && event.repeat === true);
}

export function isTargetManuallyPaused(target: AgentTakeoverTarget) {
  return pausedTargets.has(takeoverKey(target));
}

export function targetOwnerEpoch(target: AgentTakeoverTarget) {
  return manualOwnerEpochs.get(takeoverKey(target)) ?? 0;
}

/** 目标级接管通知：可信来源同步暂停该对象并递增本地代次，返回是否真的接管。 */
export function notifyManualTakeover(target: AgentTakeoverTarget, source: AgentTakeoverSource, event?: AgentTakeoverEvent) {
  if (!isTrustedTakeover(source, event)) return false;
  const key = takeoverKey(target);
  const epoch = (manualOwnerEpochs.get(key) ?? 0) + 1;
  manualOwnerEpochs.set(key, epoch);
  pausedTargets.add(key);
  for (const listener of takeoverListeners) listener(target, epoch);
  return true;
}

/**
 * 显式恢复自动操作：只清暂停位，保留已登记代次；迟到的旧代次广播不能把暂停状态回退。
 * 恢复后自动派发必须携带当前最新代次，旧代次请求仍被拒绝。
 */
export function resumeManualTakeover(target: AgentTakeoverTarget) {
  return pausedTargets.delete(takeoverKey(target));
}

/** 显式继续/接管成功后清掉该画布（含对象级）的遗留暂停位；不清 ownerEpoch，旧代次仍会被拒绝。 */
export function clearManualTakeoverPauses(directory: string | undefined, canvasPath?: string) {
  const targetDirectory = directory ?? "";
  const targetCanvas = canvasPath ? canonicalCanvasPath(canvasPath) : undefined;
  let cleared = 0;
  for (const key of [...pausedTargets]) {
    let parsed: unknown;
    try { parsed = JSON.parse(key); } catch { continue; }
    if (!Array.isArray(parsed)) continue;
    if ((parsed[0] ?? "") !== targetDirectory) continue;
    if (targetCanvas && parsed[1] !== targetCanvas) continue;
    if (pausedTargets.delete(key)) cleared++;
  }
  return cleared;
}

export function onManualTakeover(listener: (target: AgentTakeoverTarget, epoch: number) => void) {
  takeoverListeners.add(listener);
  return () => { takeoverListeners.delete(listener); };
}

export type AgentOwnerEpochMessage = {
  type: "agentOwnerEpoch";
  directory: string;
  canvasPath: string;
  objectId?: string;
  ownerEpoch: number;
};

const ownerEpochListeners = new Set<(message: AgentOwnerEpochMessage) => void>();

export function onOwnerEpochChange(listener: (message: AgentOwnerEpochMessage) => void) {
  ownerEpochListeners.add(listener);
  return () => { ownerEpochListeners.delete(listener); };
}

export function readAgentOwnerEpochMessage(raw: unknown): AgentOwnerEpochMessage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.type !== "agentOwnerEpoch" || typeof record.directory !== "string" || typeof record.canvasPath !== "string") return undefined;
  if (typeof record.ownerEpoch !== "number" || !Number.isSafeInteger(record.ownerEpoch) || record.ownerEpoch < 0) return undefined;
  return {
    type: "agentOwnerEpoch",
    directory: record.directory,
    canvasPath: record.canvasPath,
    ...(typeof record.objectId === "string" ? { objectId: record.objectId } : {}),
    ownerEpoch: record.ownerEpoch,
  };
}

function setTargetOwnerEpoch(target: AgentTakeoverTarget, ownerEpoch: number) {
  const key = takeoverKey(target);
  // ACT: 同目标只接受比本地新的代次；旧窗口的迟到广播不能把暂停状态回退，也不能在显式恢复后重新暂停。
  if (ownerEpoch <= (manualOwnerEpochs.get(key) ?? 0)) return false;
  manualOwnerEpochs.set(key, ownerEpoch);
  pausedTargets.add(key);
  return true;
}

function notifyOwnerEpoch(message: AgentOwnerEpochMessage) {
  for (const listener of ownerEpochListeners) listener(message);
}

/** 其他窗口广播来的代次：同一目标更新为更新的值并通知监听端，旧值直接丢弃。 */
export function applyOwnerEpochMessage(raw: unknown): boolean {
  const message = readAgentOwnerEpochMessage(raw);
  if (!message) return false;
  if (!setTargetOwnerEpoch({ directory: message.directory, canvasPath: message.canvasPath, objectId: message.objectId }, message.ownerEpoch)) return false;
  notifyOwnerEpoch(message);
  return true;
}

/**
 * 派发前检查目标是否可自动操作：暂停时一律拒绝；指定派发代次时只接受当前最新代次，
 * 恢复后排队遗留的旧代次请求不能借恢复重放。
 */
export function canDispatchToTarget(target: AgentTakeoverTarget, dispatchEpoch?: number) {
  if (isTargetManuallyPaused(target)) return false;
  // ACT: 对象级派发同时核对画布级暂停位；只暂停某个对象时不拦画布级或其他对象的派发。
  if (target.objectId) {
    const canvasTarget: AgentTakeoverTarget = {
      ...(target.directory !== undefined ? { directory: target.directory } : {}),
      canvasPath: target.canvasPath,
    };
    if (isTargetManuallyPaused(canvasTarget)) return false;
  }
  if (dispatchEpoch !== undefined && dispatchEpoch !== targetOwnerEpoch(target)) return false;
  return true;
}

/** 广播接管代次；本地有对应目标时按真实目标键更新，避免只按消息字段在旧调用方留下两个键。 */
export function publishOwnerEpoch(message: AgentOwnerEpochMessage, localTarget?: AgentTakeoverTarget) {
  if (localTarget) {
    if (setTargetOwnerEpoch(localTarget, message.ownerEpoch)) notifyOwnerEpoch(message);
  } else {
    applyOwnerEpochMessage(message);
  }
  controlChannel?.postMessage(message);
}

export type OwnerEpochTakeOverResult = { ok: boolean; ownerEpoch: number; reconcile?: string };

function ownerEpochMessage(directory: string, target: AgentTakeoverTarget, ownerEpoch: number): AgentOwnerEpochMessage {
  return {
    type: "agentOwnerEpoch",
    directory,
    canvasPath: target.canvasPath,
    ...(target.objectId ? { objectId: target.objectId } : {}),
    ownerEpoch,
  };
}

/**
 * 提交已同步暂停的目标代次：不再触发本地接管通知，直接向服务端按基线递增并采纳回执。
 * 200 采纳新代次；409 采纳服务端现有代次并保持暂停；断网/失败保持暂停并返回待核对提示。
 */
export async function submitOwnerEpoch(directory: string, target: AgentTakeoverTarget, expectedOwnerEpoch: number): Promise<OwnerEpochTakeOverResult> {
  try {
    const response = await fetch("/api/agent/ownerEpoch", {
      method: "POST",
      headers: { "Accept-Language": locale.value, "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      // ACT: 服务端只接受画布与对象身份；工作区由 directory 单独给出，target 不夹带本地字段。
      body: JSON.stringify({ directory, target: { canvasPath: target.canvasPath, ...(target.objectId ? { objectId: target.objectId } : {}) }, expectedOwnerEpoch }),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json().catch(() => null);
    const ownerEpoch = result?.data?.ownerEpoch;
    if (response.ok && result?.code === 200 && typeof ownerEpoch === "number") {
      publishOwnerEpoch(ownerEpochMessage(directory, target, ownerEpoch), target);
      return { ok: true, ownerEpoch };
    }
    // ACT: 409 说明目标已被其他窗口/接管推进；采纳服务端代次并保持暂停，不重放旧代次，也不自动重试。
    if (response.status === 409 && typeof ownerEpoch === "number") {
      publishOwnerEpoch(ownerEpochMessage(directory, target, ownerEpoch), target);
      return {
        ok: false,
        ownerEpoch: targetOwnerEpoch(target),
        reconcile: "目标已被其他窗口接管，已采纳服务端代次并保持暂停；请到任务中心核对后重试",
      };
    }
    return {
      ok: false,
      ownerEpoch: typeof ownerEpoch === "number" ? ownerEpoch : targetOwnerEpoch(target),
      reconcile: "接管没有确认，已暂停自动操作；请到任务中心核对后重试",
    };
  } catch {
    return { ok: false, ownerEpoch: targetOwnerEpoch(target), reconcile: "网络不可用，已暂停自动操作；恢复连接后请到任务中心核对" };
  }
}

/** 接管落账：本地先暂停，再向服务端申请按基线递增；失败或断网保持暂停并返回待核对提示。 */
export async function takeOverOwnerEpoch(directory: string, target: AgentTakeoverTarget, expectedOwnerEpoch: number): Promise<OwnerEpochTakeOverResult> {
  notifyManualTakeover(target, "takeOverButton");
  return submitOwnerEpoch(directory, target, expectedOwnerEpoch);
}

/**
 * 接管视图快照：只保存在当前窗口，恢复必须由同一会话的用户动作触发。
 * ACT: 停止/接管不清空用户未提交内容；快照按会话隔离，别的窗口/会话读不到。
 */
export type AgentTakeoverViewSnapshot = {
  sessionFile: string;
  canvasPath: string;
  nodeId?: string;
  selection: string[];
  draftText: string;
  zoom: number;
  savedAt: number;
};

const takeoverViewSnapshots = new Map<string, AgentTakeoverViewSnapshot>();

function takeoverViewKey(sessionFile: string, canvasPath: string) {
  return JSON.stringify([sessionFile, canvasPath]);
}

export function saveTakeoverViewSnapshot(input: {
  sessionFile: string;
  canvasPath: string;
  nodeId?: string;
  selection?: readonly string[];
  draftText?: string;
  zoom?: number;
  now?: number;
}): AgentTakeoverViewSnapshot {
  const snapshot: AgentTakeoverViewSnapshot = {
    sessionFile: input.sessionFile,
    canvasPath: input.canvasPath,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    selection: [...(input.selection ?? [])],
    draftText: input.draftText ?? "",
    zoom: input.zoom ?? 1,
    savedAt: input.now ?? Date.now(),
  };
  takeoverViewSnapshots.set(takeoverViewKey(input.sessionFile, input.canvasPath), snapshot);
  return { ...snapshot, selection: [...snapshot.selection] };
}

/** 只允许同一会话读回自己的快照；其他会话按没有快照处理。 */
export function readTakeoverViewSnapshot(sessionFile: string, canvasPath: string): AgentTakeoverViewSnapshot | undefined {
  const snapshot = takeoverViewSnapshots.get(takeoverViewKey(sessionFile, canvasPath));
  return snapshot ? { ...snapshot, selection: [...snapshot.selection] } : undefined;
}

/**
 * 运行中制作进度轮询：启动时立即拉一次，之后按间隔推进；内容签名未变化时不回调，
 * 避免运行期间每轮轮询都触发界面重渲染。停止时清空签名，下一次显式刷新仍会生效。
 */
export function createProductionProgressPoller<T>(options: {
  fetch: () => Promise<T | null | undefined>;
  onUpdate: (value: T | null | undefined) => void;
  intervalMs?: number;
  signature?: (value: T | null | undefined) => string;
}) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastSignature: string | undefined;
  let generation = 0;
  let inflightGeneration: number | undefined;
  const signatureOf = options.signature ?? ((value: T | null | undefined) => JSON.stringify(value ?? null));
  // ACT: 定时轮询绑定启动代次；停止/重启后旧代次的迟到回包直接丢弃，不覆盖新会话进度。
  const refresh = async (expected?: number): Promise<boolean> => {
    if (expected !== undefined) {
      if (inflightGeneration === expected) return false;
      inflightGeneration = expected;
    }
    try {
      const next = await options.fetch();
      if (expected !== undefined && expected !== generation) return false;
      const signature = signatureOf(next);
      if (signature === lastSignature) return false;
      lastSignature = signature;
      options.onUpdate(next);
      return true;
    } catch {
      return false;
    } finally {
      if (expected !== undefined && inflightGeneration === expected) inflightGeneration = undefined;
    }
  };
  return {
    get active() {
      return timer !== undefined;
    },
    refresh: () => refresh(),
    start() {
      if (timer !== undefined) return;
      generation += 1;
      const current = generation;
      void refresh(current);
      timer = setInterval(() => { void refresh(current); }, options.intervalMs ?? 3000);
    },
    stop() {
      generation += 1;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      lastSignature = undefined;
    },
  };
}

/** 用户动作触发的恢复：取出后清空，避免自动流程复用同一份视图。 */
export function restoreTakeoverViewSnapshot(sessionFile: string, canvasPath: string): AgentTakeoverViewSnapshot | undefined {
  const key = takeoverViewKey(sessionFile, canvasPath);
  const snapshot = takeoverViewSnapshots.get(key);
  takeoverViewSnapshots.delete(key);
  return snapshot ? { ...snapshot, selection: [...snapshot.selection] } : undefined;
}
