import { computed, reactive, ref } from "vue";
import { locale } from "@easyvideogen/i18n/vue";

export type AgentSessionControl = {
  runId: string;
  sessionId: string;
  canvasId: string;
  unattended: boolean;
  controlRevision: number;
  inputRevision: number;
  pendingInput: boolean;
};

// ACT: 运行中的权威状态来自服务端；本地 map 只用于保存“下一次运行”的会话偏好，不能覆盖服务端状态。
const localUnattended = reactive(new Map<string, boolean>());
const runtimeControl = reactive(new Map<string, AgentSessionControl>());
export const activeAgentSession = ref<string>();
// ACT: 画布重命名/移动后，前端会话在内存中的绑定路径随之收敛；服务端绑定由下次快照或运行校正。
const canvasPathAliases = reactive(new Map<string, string>());
export function rememberCanvasRename(previous: string, target: string) {
  const from = previous.replaceAll("\\", "/");
  const to = target.replaceAll("\\", "/");
  if (from && to && from !== to) {
    canvasPathAliases.set(from, to);
    window.dispatchEvent(new CustomEvent("easyvideogen:canvasRenamed", { detail: { previous: from, target: to } }));
  }
}
export function canonicalCanvasPath(canvasId: string) {
  let value = canvasId.replaceAll("\\", "/");
  for (let depth = 0; depth < 8; depth++) {
    const next = canvasPathAliases.get(value);
    if (!next || next === value) break;
    value = next;
  }
  return value;
}

export function setSessionUnattended(sessionFile: string | undefined, value: boolean) {
  if (!sessionFile) return;
  if (value) localUnattended.set(sessionFile, true);
  else localUnattended.delete(sessionFile);
}

export function isSessionUnattended(sessionFile: string | undefined) {
  if (!sessionFile) return false;
  return runtimeControl.get(sessionFile)?.unattended ?? localUnattended.get(sessionFile) === true;
}

export function getSessionControl(sessionFile: string | undefined) {
  return sessionFile ? runtimeControl.get(sessionFile) : undefined;
}

// ACT: 素材面板只读取当前活动会话的明确状态；运行中的 run 授权由服务端控制对象实时决定。
export const agentUnattended = computed(() => isSessionUnattended(activeAgentSession.value));

function applyControl(control: AgentSessionControl | null | undefined) {
  if (!control) return;
  runtimeControl.set(control.sessionId, control);
  setSessionUnattended(control.sessionId, control.unattended);
}

export async function loadSessionControl(directory: string, sessionFile: string | undefined) {
  if (!directory || !sessionFile) return undefined;
  const query = new URLSearchParams({ directory, sessionFile });
  const response = await fetch(`/api/agent/control/get?${query}`, { headers: { "x-easyvideogen-workspace": "1" }, signal: AbortSignal.timeout(10000) });
  const result = await response.json().catch(() => null) as { code?: number; data?: AgentSessionControl | null; message?: string } | null;
  if (!response.ok || result?.code !== 200) throw new Error(result?.message || "读取无人值守状态失败");
  if (result.data) applyControl(result.data);
  else runtimeControl.delete(sessionFile);
  return result.data ?? undefined;
}

/**
 * 运行中切换无人值守：服务端控制对象是唯一权威；没有活动 run 时只更新下一次运行的本地偏好。
 * ACT: 返回最新控制状态供组件校正；run 已结束时清掉内存运行态，不把本地值冒充服务端状态。
 */
export async function applySessionUnattended(directory: string, sessionFile: string | undefined, value: boolean, runId?: string) {
  const previous = isSessionUnattended(sessionFile);
  setSessionUnattended(sessionFile, value);
  if (!directory || !sessionFile) return undefined;
  const current = runtimeControl.get(sessionFile);
  if (!current && !runId) return undefined;
  try {
    const response = await fetch("/api/agent/control/set", {
      method: "POST",
      headers: { "Accept-Language": locale.value, "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({ directory, sessionFile, runId: runId ?? current?.runId, unattended: value }),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json().catch(() => null) as { code?: number; data?: AgentSessionControl; message?: string } | null;
    if (response.status === 409 && /没有正在运行/.test(result?.message ?? "")) {
      runtimeControl.delete(sessionFile);
      return undefined;
    }
    if (!response.ok || result?.code !== 200 || !result.data) throw new Error(result?.message || "切换无人值守失败");
    applyControl(result.data);
    return result.data;
  } catch (error) {
    // ACT: 服务端拒绝（如核心能力不完整）后恢复真实状态；读取也失败时回退到切换前快照，不保留误选的深绿。
    try {
      const control = await loadSessionControl(directory, sessionFile);
      if (!control) setSessionUnattended(sessionFile, previous);
    } catch {
      setSessionUnattended(sessionFile, previous);
    }
    throw error;
  }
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

export async function stopAgent(directory: string, runIds: string[]) {
  if (!runIds.length) return;
  const response = await fetch("/api/agent/stop", {
    method: "POST",
    headers: { "Accept-Language": locale.value, "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({ directory, runIds: [...new Set(runIds)] }),
    keepalive: true,
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.code !== 200) throw new Error(result?.message || "停止生成失败，请重试");
  for (const listener of stopListeners) listener(runIds);
}
