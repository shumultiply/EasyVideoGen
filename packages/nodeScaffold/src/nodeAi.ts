import { onScopeDispose } from "vue";
import { runAgentLoop, type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Message, type Model } from "@earendil-works/pi-ai";
import { EventSourceParserStream } from "eventsource-parser/stream";
import type { MediaGenerationRequest, MediaModel } from "@easyvideogen/tools-scaffold/runtime";
import type { NodeOutput } from "./values";

export type NodeAiModel = {
  providerId: string;
  providerLabel: string;
  modelId: string;
  label: string;
  protocol: "openai-completions" | "openai-responses" | "anthropic-messages";
  contextWindow?: number;
  maxOutputTokens?: number;
};
export type NodeMediaModel = Omit<MediaModel, "mode"> & {
  mode?: (string | string[])[];
};
export type NodeImageRequest = {
  directory: string;
  shotId?: string;
  targetNodeId?: string;
  newNode?: boolean;
  purpose?: "asset" | "characterMaster" | "shotKeyframe";
  providerId: string;
  modelId: string;
  prompt: string;
  outputDirectory: string;
  sessionFile?: string;
  images?: { path: string; mimeType: string }[];
  referenceOrder?: MediaGenerationRequest["referenceOrder"];
  ratio?: string;
  size?: string;
  other?: Record<string, unknown>;
};
export type NodeImageResult = { path: string; mimeType: string; mediaType: "image"; sha256?: string; taskId?: string; directory?: string; request?: MediaGenerationRequest; adjustments?: NodeMediaAdjustment[] };
export type NodeVideoRequest = Omit<MediaGenerationRequest, "size"> & {
  directory: string;
  outputDirectory: string;
  sessionFile?: string;
  /** 让服务端按当前画布节点读取同源上游文本，并把任务结果写回同一节点。 */
  targetNodeId?: string;
  upstreamText?: "auto" | "always" | "never";
};
export type NodeVideoResult = { path: string; mimeType: string; mediaType: "video"; sha256?: string; taskId?: string; directory?: string; request?: MediaGenerationRequest; adjustments?: NodeMediaAdjustment[] };
/**
 * ACT: 一次节点生成调用的显式归属，由节点 execute(context)/节点入口逐次传入。
 * 手动点击节点显式传空对象；不得从页面级全局状态（其它并行生成、当前窗口）推断调用者身份。
 */
export type NodeMediaCallContext = {
  sessionFile?: string;
  runId?: string;
  /** 服务端登记的画布操作身份；提交时随 /batch 带上，供入口核对归属。 */
  opId?: string;
  taskId?: string;
  executorGeneration?: number;
  /** 当前画布的工作区相对路径；手工节点入口据此核验首尾帧来源与人物锚点。 */
  canvasPath?: string;
};
export type NodeMediaPriceRequest = (NodeImageRequest & { mediaType: "image" }) | (NodeVideoRequest & { mediaType: "video" });
export type NodeMediaPrice = { price: string; tips: string };
export type NodeMediaAdjustment = { field: string; from: unknown; to: unknown; reason: "default" | "clamp" | "disabled"; message: string };
export type NodeAiRequest = {
  providerId: string;
  modelId: string;
  prompt: string;
  systemPrompt?: string;
  directory?: string;
  references?: Extract<NodeOutput, { dataType: "STRING" | "IMAGE" | "VIDEO" | "FILE" }>[];
  tools?: NodeAiTool[];
  onEvent?: (event: NodeAiEvent) => void;
  signal?: AbortSignal;
};
export type NodeAiResult = {
  text: string;
  reasoning?: string;
};
export type NodeAiEvent = { type: "text" | "reasoning"; delta: string }
  | { type: "toolStart"; id: string; name: string; args: unknown }
  | { type: "toolEnd"; id: string; name: string; result: unknown; isError: boolean };
export type NodeAiTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, signal?: AbortSignal): unknown | Promise<unknown>;
};

async function readResult<T>(response: Response): Promise<T> {
  const result = await response.json();
  if (!response.ok || result.code !== 200) {
    // ACT: 能力/参数校验的 issues 是用户看到的真实原因；message 未包含时一并拼入，不再只剩泛化提示。
    const issues: unknown[] = Array.isArray(result.data) ? result.data : Array.isArray(result.data?.issues) ? result.data.issues : [];
    const issueText = issues.map(item => (item as { message?: unknown } | null)?.message).filter((item: unknown): item is string => typeof item === "string" && !!item.trim()).join("；");
    const base = result.message || `AI 请求失败（HTTP ${response.status}），请稍后重试。`;
    const message = issueText && !base.includes(issueText) ? `${base}：${issueText}` : base;
    throw Object.assign(new Error(message), { status: response.status, code: result.data?.code ?? result.code, data: result.data });
  }
  return result.data;
}

type BudgetEstimate = {
  estimateId: string;
  totalQuantity: number;
  byMediaType: { image: number; video: number; audio: number };
  committedQuantity: number;
  unknownQuantity: number;
  canceledQuantity: number;
  overShotIds: string[];
  shotCounts: Record<string, number>;
  lines: { shotId: string | null; providerId: string; modelId: string; mediaType: "image" | "video" | "audio"; quantity: number; parameterHash?: string }[];
  policy: { projectGenerationLimit?: number; perShotGenerationLimit?: number };
};

function htmlText(value: unknown) {
  return String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

// ACT: nodeScaffold 不能依赖 Element Plus，这里用原生 dialog 实现条数确认门；已知上限：窄屏下表格横向滚动，超限镜头较少时最优。
function showMediaBudgetDialog(estimate: BudgetEstimate, request: unknown, signal?: AbortSignal): Promise<(string | null)[] | null> {
  if (typeof document === "undefined" || typeof HTMLDialogElement === "undefined") return Promise.resolve(null);
  const dialog = document.createElement("dialog");
  dialog.className = "mediaBudgetDialog";
  dialog.style.cssText = "max-width:min(720px,calc(100vw - 32px));width:680px;max-height:85vh;padding:24px;border:0;border-radius:12px;color:CanvasText;background:Canvas;box-shadow:0 16px 48px #0005";
  const title = `本批生成 ${estimate.totalQuantity} 次（视频 ${estimate.byMediaType.video} / 图片 ${estimate.byMediaType.image} / 音频 ${estimate.byMediaType.audio}）`;
  const projectLimit = estimate.policy.projectGenerationLimit;
  const remaining = projectLimit === undefined ? "未设置" : `${Math.max(0, projectLimit - estimate.committedQuantity - estimate.unknownQuantity - estimate.canceledQuantity)} 次`;
  const lineRows = estimate.lines.filter(line => line.shotId !== null).map(line =>
    `<tr><td>${htmlText(line.shotId)}</td><td>${htmlText(line.modelId)}</td><td>${htmlText(line.mediaType)}</td><td>${line.quantity}</td></tr>`).join("");
  const unassignedRows = estimate.lines.filter(line => line.shotId === null).map(line =>
    `<li>${htmlText(line.modelId)} / ${htmlText(line.mediaType)} / ${line.quantity} 次</li>`).join("");
  const overRows = estimate.overShotIds.map(shotId =>
    `<label><input type="checkbox" data-shot-id="${htmlText(shotId)}">${htmlText(shotId)}：累计 ${estimate.shotCounts[shotId] ?? 0} 次 / 单镜上限 ${estimate.policy.perShotGenerationLimit ?? "未设置"}</label>`).join("");
  const unassignedCheck = unassignedRows ? `<label><input type="checkbox" data-unassigned>明确放行未归属条目</label>` : "";
  dialog.innerHTML = `<form method="dialog" class="mediaBudgetForm"><h2>${htmlText(title)}</h2><p>供应商未提供报价，按条数与用量控制</p><p>项目累计：已生成 ${estimate.committedQuantity} 次 / 状态不明占用 ${estimate.unknownQuantity} 次 / 在途取消占用 ${estimate.canceledQuantity} 次 / 上限 ${projectLimit === undefined ? "未设置" : `${projectLimit} 次`} / 剩余 ${remaining}</p><h3>本次明细</h3><table><thead><tr><th>shotId</th><th>模型</th><th>媒体类型</th><th>数量</th></tr></thead><tbody>${lineRows || "<tr><td>无</td><td></td><td></td><td></td></tr>"}</tbody></table>${unassignedRows ? `<h3>unassigned</h3><ul>${unassignedRows}</ul>${unassignedCheck}` : ""}${overRows ? `<h3>超限镜头（逐行确认）</h3>${overRows}` : ""}<details><summary>参数摘要</summary><pre class="parameterSummary"></pre></details><p>供应商未提供报价，实际扣费请以供应商后台为准</p><div class="dialogActions"><button type="button" data-cancel>取消</button><button type="submit" data-continue>继续</button></div></form>`;
  const style = document.createElement("style");
  style.textContent = ".mediaBudgetDialog::backdrop{background:#0008}.mediaBudgetForm{display:grid;gap:12px}.mediaBudgetForm h2,.mediaBudgetForm h3,.mediaBudgetForm p{margin:0}.mediaBudgetForm table{width:100%;border-collapse:collapse}.mediaBudgetForm th,.mediaBudgetForm td{padding:6px;border-bottom:1px solid color-mix(in srgb,CanvasText 20%,transparent);text-align:left}.mediaBudgetForm label{display:block;padding:6px}.mediaBudgetForm .parameterSummary{white-space:pre-wrap;overflow:auto;max-height:240px}.mediaBudgetForm .dialogActions{display:flex;justify-content:flex-end;gap:8px}.mediaBudgetForm button{padding:8px 16px}";
  const parameterSummary = dialog.querySelector(".parameterSummary");
  if (parameterSummary) parameterSummary.textContent = JSON.stringify(request, null, 2);
  document.head.append(style);
  document.body.append(dialog);
  return new Promise(resolve => {
    const finish = (approved: boolean) => {
      const overShotIds = new Set(estimate.overShotIds);
      const selected: (string | null)[] | null = approved ? [] : null;
      if (selected) {
        for (const line of estimate.lines) if (line.shotId !== null && !overShotIds.has(line.shotId) && !selected.includes(line.shotId)) selected.push(line.shotId);
        for (const input of dialog.querySelectorAll<HTMLInputElement>("input[type=checkbox]:checked")) {
          const shotId = input.hasAttribute("data-unassigned") ? null : input.dataset.shotId!;
          if (!selected.includes(shotId)) selected.push(shotId);
        }
      }
      dialog.close();
      dialog.remove();
      style.remove();
      signal?.removeEventListener("abort", abort);
      resolve(selected);
    };
    const abort = () => finish(false);
    const button = dialog.querySelector<HTMLButtonElement>("[data-continue]")!;
    const updateButton = () => {
      button.disabled = [...dialog.querySelectorAll<HTMLInputElement>("input[type=checkbox][data-shot-id]")]
        .some(input => !input.checked)
        || Boolean(dialog.querySelector("input[data-unassigned]") && !dialog.querySelector<HTMLInputElement>("input[data-unassigned]")!.checked);
    };
    dialog.addEventListener("change", updateButton);
    dialog.querySelector("[data-cancel]")!.addEventListener("click", () => finish(false));
    dialog.addEventListener("submit", event => { event.preventDefault(); finish(true); });
    dialog.addEventListener("cancel", event => { event.preventDefault(); finish(false); }, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    updateButton();
    dialog.showModal();
  });
}

// ACT: 仅在节点 applyVersion 后调用；通知读取任务持久归属，避免 SSE 抢先唤醒或投到完成时当前对话。
export async function reportMediaTaskResult(result: { taskId?: string; directory?: string }) {
  if (!result.taskId || !result.directory) return;
  const task = await readResult<{ status: string; sessionFile?: string; modelType?: string }>(
    await fetch(`/api/ai/media/task?id=${encodeURIComponent(result.taskId)}`, { cache: "no-store" }));
  if (task.status !== "succeeded") return;
  // ACT: 手动画布发起的任务没有会话归属；此时不投递，避免请求因缺少 sessionFile 被拒。
  if (!task.sessionFile) return;
  await readResult(await fetch("/api/agent/nodeResult", {
    method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
    body: JSON.stringify({
      directory: result.directory,
      message: `${task.modelType ?? "媒体"}生成完成`,
      source: "mediaTask", taskId: result.taskId, sessionFile: task.sessionFile,
    }),
  }));
}

// ACT: 独立 UMD 各有模块作用域，共用宿主缓存；模型设置保存后失效，不按节点重复请求。
const modelCacheKey = Symbol.for("easyvideogen.nodeModels");
const modelCacheHost = globalThis as typeof globalThis & { [modelCacheKey]?: Map<string, Promise<unknown[]>> };
const modelCache = modelCacheHost[modelCacheKey] ??= new Map<string, Promise<unknown[]>>();

type MediaPriceCache = {
  prices: Map<string, { expires: number; value: Promise<NodeMediaPrice | null> }>;
  requestedAt: Map<string, number>;
};
const mediaPriceCacheKey = Symbol.for("easyvideogen.nodeMediaPrices");
const mediaPriceCacheHost = globalThis as typeof globalThis & { [mediaPriceCacheKey]?: MediaPriceCache };
const mediaPriceCache = mediaPriceCacheHost[mediaPriceCacheKey] ??= (() => {
  const cache: MediaPriceCache = { prices: new Map(), requestedAt: new Map() };
  if (typeof window !== "undefined") {
    const invalidate = (event: Event) => {
      if (event.type === "easyvideogen:plugin-installed" && (event as CustomEvent<{ type?: string }>).detail?.type !== "provider") return;
      cache.prices.clear();
    };
    window.addEventListener("easyvideogen:provider-config-changed", invalidate);
    window.addEventListener("easyvideogen:plugin-installed", invalidate);
  }
  return cache;
})();

export function invalidateNodeModels(type: "language" | "media") {
  modelCache.delete(type === "language" ? "/api/ai/models" : "/api/ai/media/models");
  if (type === "media") mediaPriceCache.prices.clear();
}

async function readModels<T>(url: string, signal: AbortSignal): Promise<T[]> {
  signal.throwIfAborted();
  let pending = modelCache.get(url);
  if (!pending) {
    const request = fetch(url, { cache: "no-store" }).then(readResult<unknown[]>).catch(error => {
      if (modelCache.get(url) === request) modelCache.delete(url);
      throw error;
    });
    pending = request;
    modelCache.set(url, request);
  }
  // 单个节点关闭只取消自己的等待，不能中断其他节点共用的请求。
  let cancel = () => {};
  try {
    const models = await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
      }),
    ]);
    signal.throwIfAborted();
    return modelCache.get(url) === pending ? models as T[] : readModels<T>(url, signal);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function requestModel(input: NodeAiRequest, context: Context, model: Model<NodeAiModel["protocol"]>, signal: AbortSignal) {
  const { providerId, modelId, references, directory, onEvent } = input;
  const stream = createAssistantMessageEventStream();
  try {
    signal.throwIfAborted();
    const response = await fetch("/api/ai/generate", {
      method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({ providerId, modelId, context, directory, references }), signal,
    });
    if (!response.ok) await readResult(response);
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("AI 未返回预期的 SSE 数据流，无法接收生成内容。");
    const reader = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) throw new Error("AI 数据流提前结束，生成内容可能不完整，请重试。");
        const event = JSON.parse(value.data);
        if (event.type === "error") throw new Error(event.message || "AI 生成失败");
        if (event.type === "text" || event.type === "reasoning") onEvent?.(event);
        if (event.type !== "done") continue;
        const message = event.message as AssistantMessage;
        if (message?.role !== "assistant" || !Array.isArray(message.content)) throw new Error("AI 返回的消息不完整，请确认 EasyVideoGen 服务端已更新后重试。");
        if (message.stopReason === "deferred" || message.stopReason === "pending") throw new Error("AI 返回的任务尚未完成，本次生成未能正常结束。");
        if (message.stopReason === "error" || message.stopReason === "aborted") throw new Error(message.errorMessage || "AI 请求失败");
        // ACT: 增量直接通知 UI；SDK 只消费完整单轮消息，避免每个 token 传输全量快照。
        stream.push({ type: "start", partial: { ...message, content: [], stopReason: "pending" } });
        stream.push({ type: "done", reason: message.stopReason, message });
        break;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch (error) {
    const reason = signal.aborted ? "aborted" : "error";
    stream.push({ type: "error", reason, error: {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
      stopReason: reason, errorMessage: error instanceof Error ? error.message : "AI 请求失败",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } });
  }
  return stream;
}

/**
 * ACT: 媒体任务状态查询失败按时间窗口判定，而不是连续次数。
 * 健康响应清零计时；只有从本轮第一次失败起持续超过窗口（默认 10 分钟）才放弃等待，
 * 避免短时抖动或供应商偶发 500 把仍在正常执行的任务误判成失败。
 */
export type MediaPollFailureWindow = {
  windowMs: number;
  recordFailure(): number;
  reset(): void;
  exceeded(): boolean;
  firstFailureAt(): number | undefined;
};

export function createMediaPollFailureWindow(options: { windowMs?: number; now?: () => number } = {}): MediaPollFailureWindow {
  const windowMs = options.windowMs ?? 10 * 60_000;
  const now = options.now ?? Date.now;
  let firstFailureAt: number | undefined;
  return {
    windowMs,
    recordFailure() {
      firstFailureAt ??= now();
      return now() - firstFailureAt;
    },
    reset() { firstFailureAt = undefined; },
    exceeded() { return firstFailureAt !== undefined && now() - firstFailureAt >= windowMs; },
    firstFailureAt() { return firstFailureAt; },
  };
}

export function useNodeAi() {
  const controller = new AbortController();
  onScopeDispose(() => controller.abort());
  const requestSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;

  async function getModels(signal?: AbortSignal) {
    return readModels<NodeAiModel>("/api/ai/models", requestSignal(signal));
  }

  async function getMediaModels(signal?: AbortSignal) {
    return readModels<NodeMediaModel>("/api/ai/media/models", requestSignal(signal));
  }

  async function getMediaPrice(input: NodeMediaPriceRequest, signal?: AbortSignal): Promise<NodeMediaPrice | null> {
    const waitingSignal = requestSignal(signal);
    waitingSignal.throwIfAborted();
    const now = Date.now();
    const { prices, requestedAt } = mediaPriceCache;
    for (const [key, entry] of prices) if (entry.expires <= now) prices.delete(key);
    for (const [key, time] of requestedAt) if (time + 2000 <= now) requestedAt.delete(key);
    const key = JSON.stringify({ ...input, outputDirectory: undefined });
    let entry = prices.get(key);
    if (!entry) {
      // ACT: 节流状态跨节点面板重建保留；每个节点最多每 2 秒发起一次新报价。
      const nodeKey = JSON.stringify([input.directory, input.outputDirectory, input.providerId]);
      const delay = (requestedAt.get(nodeKey) ?? 0) + 2000 - now;
      if (delay > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancel = () => {};
        try {
          await new Promise<void>((resolve, reject) => {
            timer = setTimeout(resolve, delay);
            cancel = () => reject(waitingSignal.reason);
            waitingSignal.addEventListener("abort", cancel, { once: true });
          });
          return await getMediaPrice(input, signal);
        } finally {
          clearTimeout(timer);
          waitingSignal.removeEventListener("abort", cancel);
        }
      }
      requestedAt.set(nodeKey, now);
      if (requestedAt.size > 500) requestedAt.delete(requestedAt.keys().next().value!);
      if (prices.size >= 500) prices.delete(prices.keys().next().value!);
      const hasReferences = !!(input.images?.length || ("videos" in input && input.videos?.length) || ("audios" in input && input.audios?.length)
        || ("firstFrame" in input && input.firstFrame) || ("lastFrame" in input && input.lastFrame));
      const pending = { expires: Infinity, value: Promise.resolve<NodeMediaPrice | null>(null) };
      // ACT: 最多缓存 500 条 / 30 秒；参考文件没有前端修订号，只合并进行中的查询，避免同路径覆盖后复用旧价。
      pending.value = fetch("/api/ai/media/price", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(15000),
      }).then(readResult<NodeMediaPrice | null>).then(price => {
        if (price !== null && (!price || typeof price.price !== "string" || !price.price.trim() || typeof price.tips !== "string")) {
          throw new Error("价格响应格式不正确");
        }
        pending.expires = hasReferences ? 0 : Date.now() + 30000;
        return price;
      }).catch(error => {
        pending.expires = Date.now() + 5000;
        throw error;
      });
      prices.set(key, pending);
      entry = pending;
    }
    // 单个节点退出只取消自己的等待，共用请求继续为其他节点提供结果。
    let cancel = () => {};
    try {
      const price = await Promise.race([entry.value, new Promise<never>((_resolve, reject) => {
        cancel = () => reject(waitingSignal.reason);
        waitingSignal.addEventListener("abort", cancel, { once: true });
      })]);
      waitingSignal.throwIfAborted();
      return prices.get(key) === entry ? price : getMediaPrice(input, signal);
    } finally {
      waitingSignal.removeEventListener("abort", cancel);
    }
  }

  async function generateMedia<T extends "image" | "video">(mediaType: T, input: NodeImageRequest | NodeVideoRequest, context: NodeMediaCallContext = {}, signal?: AbortSignal) {
    const waitingSignal = requestSignal(signal);
    // ACT: 批次 id 在请求发出前生成；节点停止/删除可能发生在拿到 taskId 之前，服务端要能按批次撤回尚未发出的排队任务。
    const batchId = crypto.randomUUID();
    let id: string | undefined;
    let canceled = false;
    try {
      const submit = async (estimateId?: string) => {
        // ACT: 画布节点与 Agent 批量工具共用 /batch 过门入口；单节点提交一个请求，
        // 保持「一次估算、一次确认、一个任务行」的行为，后续多节点聚合可直接扩 requests。
        const { directory, sessionFile: inputSessionFile, ...request } = input as (typeof input) & { sessionFile?: string };
        // ACT: 调用者身份只看本次显式传入的 context；手动入口没有 context，不猜 run/opId，也不借同窗口的 Agent 生成。
        const sessionFile = context.sessionFile ?? inputSessionFile;
        const canvasPath = context.canvasPath ?? "";
        const result = await readResult<{ tasks: { index: number; id: string; adjustments?: NodeMediaAdjustment[]; request?: MediaGenerationRequest }[] }>(await fetch("/api/ai/media/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
          body: JSON.stringify({
            directory, mediaType, requests: [request], batchId,
            ...(canvasPath ? { canvasPath } : {}),
            ...(sessionFile ? { sessionFile } : {}),
            ...(sessionFile ? { originSessionFile: sessionFile } : {}),
            ...(context.runId ? { runId: context.runId } : {}),
            ...(context.opId ? { opId: context.opId } : {}),
            ...(context.taskId ? { taskId: context.taskId } : {}),
            // ACT: 节点生成也是外部付费动作；随请求带上桥执行代次，服务端在提交/发供应商前复核，
            // 接管后旧窗口不能再建单。
            ...(typeof context.executorGeneration === "number" ? { executorGeneration: context.executorGeneration } : {}),
            // ACT: 制作/分支/画布身份由服务端按登记该 opId 的冻结记录决定，客户端不再上传不可信身份。
            ...(estimateId ? { estimateId } : {}),
          }),
          signal: waitingSignal,
        }));
        const task = result.tasks.find(item => item.index === 0);
        if (!task) throw Object.assign(new Error("预算确认未通过，已取消本次生成"), { blocked: true, estimateId, totalQuantity: 1 });
        return task;
      };
      let submitted: { id: string; adjustments?: NodeMediaAdjustment[]; request?: MediaGenerationRequest };
      try {
        submitted = await submit();
      } catch (error) {
        const failure = error as { code?: string; data?: { reason?: string; estimate?: BudgetEstimate } };
        const estimate = failure.data?.estimate;
        if (failure.code !== "MEDIA_BUDGET_CONFIRM_REQUIRED" || failure.data?.reason !== "confirmationRequired" || !estimate) throw error;
        const approvedShotIds = await showMediaBudgetDialog(estimate, input, waitingSignal);
        const selected = approvedShotIds ?? [];
        const action = approvedShotIds === null || selected.length === 0 ? "cancel" : "proceed";
        const lines = estimate.lines.map(({ shotId, providerId, modelId, mediaType: type, quantity, parameterHash }) => ({
          shotId, providerId, modelId, mediaType: type, quantity, ...(parameterHash ? { parameterHash } : {}),
        }));
        await readResult(await fetch("/api/ai/media/decide", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
          body: JSON.stringify({ directory: input.directory, estimateId: estimate.estimateId, lines, action, approvedShotIds: selected, partial: true }),
          signal: waitingSignal,
        }));
        const shotId = estimate.lines[0]?.shotId ?? null;
        if (action === "cancel" || !selected.includes(shotId)) throw Object.assign(new Error("预算确认未通过，已取消本次生成"), { blocked: true, estimateId: estimate.estimateId, totalQuantity: estimate.totalQuantity });
        submitted = await submit(estimate.estimateId);
      }
      id = submitted.id;
      let pollInterval = 2000;
      const pollFailures = createMediaPollFailureWindow();
      while (true) {
        waitingSignal.throwIfAborted();
        let task: { status: string; result?: { path: string; mimeType: string; mediaType: T; sha256?: string }[]; error?: string } | undefined;
        try {
          task = await readResult<{ status: string; result?: { path: string; mimeType: string; mediaType: T; sha256?: string }[]; error?: string }>(
            await fetch(`/api/ai/media/task?id=${encodeURIComponent(id)}`, { cache: "no-store", signal: waitingSignal }));
        } catch (error) {
          if (waitingSignal.aborted) throw error;
          const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
          // ACT: 任务不存在等永久 4xx 立即失败；网络、限流与服务端错误按时间窗口放弃，避免节点无限 generating。
          if (status >= 400 && status < 500 && status !== 408 && status !== 429) throw error;
          const elapsed = pollFailures.recordFailure();
          if (elapsed >= pollFailures.windowMs) throw error;
          if (elapsed === 0) console.warn(`媒体任务 ${id} 状态查询暂时失败，将继续重试`, error);
        }
        if (task?.status === "succeeded") return task.result!.map(asset => ({
          ...asset, taskId: id, directory: input.directory,
          ...(submitted.request ? { request: submitted.request } : {}),
          ...(submitted.adjustments?.length ? { adjustments: submitted.adjustments } : {}),
        }));
        if (task?.status === "failed") throw new Error(task.error || "生成失败");
        if (task?.status === "canceled") {
          canceled = true;
          throw new Error(task.error || "任务已取消");
        }
        // ACT: unknown 是待裁定态（提交/轮询无法确认供应商结果），不自动轮询；
        // 节点立即结束，由用户到任务中心「状态不明」确认后再认领或重试。
        if (task?.status === "unknown") throw new Error(`任务状态不明（${id}），请到任务中心「状态不明」确认供应商结果`);
        // ACT: 只有 pending/running 才算健康轮询；unknown 与空响应不得把失败窗口清零。
        if (task?.status === "pending" || task?.status === "running") pollFailures.reset();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancel = () => {};
        try {
          await new Promise<void>((resolve, reject) => {
            timer = setTimeout(resolve, pollInterval);
            pollInterval = Math.min(pollInterval * 2, 10000);
            cancel = () => reject(waitingSignal.reason);
            waitingSignal.addEventListener("abort", cancel, { once: true });
          });
        } finally {
          clearTimeout(timer);
          waitingSignal.removeEventListener("abort", cancel);
        }
      }
    } catch (error) {
      // ACT: 失败信息交给 showNodeError 回传主 Agent；取消和主动中断不算生成失败。
      if (!canceled && !waitingSignal.aborted && error && typeof error === "object") {
        Object.assign(error, { directory: input.directory, ...(id ? { taskId: id } : {}) });
      }
      // ACT: 停止等待只取消“尚未提交供应商”的排队任务，防止节点停止/删除后仍在队列里开单；
      // 已提交/已有句柄的任务保留给供应商终态，避免把已计费结果取消掉。
      // 拿不到 taskId 时按批次 + 节点落盘目录撤回，覆盖“批量请求还在路上”的窗口。
      if (waitingSignal.aborted) {
        const body = id
          ? { id, onlyUnsubmitted: true }
          : { directory: input.directory, batchId, outputDirectories: [input.outputDirectory] };
        void fetch("/api/ai/media/cancel", {
          method: "POST", headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
          body: JSON.stringify(body), keepalive: true,
        }).catch(() => {});
      }
      throw error;
    }
  }

  function generateImage(input: NodeImageRequest, context: NodeMediaCallContext = {}, signal?: AbortSignal) {
    return generateMedia("image", input, context, signal);
  }

  function generateVideo(input: NodeVideoRequest, context: NodeMediaCallContext = {}, signal?: AbortSignal) {
    return generateMedia("video", input, context, signal);
  }

  async function generate(input: NodeAiRequest): Promise<NodeAiResult> {
    const signal = requestSignal(input.signal);
    const callSignal = input.tools?.length ? AbortSignal.any([signal, AbortSignal.timeout(600000)]) : signal;
    const { providerId, modelId, prompt, systemPrompt, onEvent } = input;
    if (!prompt.trim()) throw new Error("请输入提示词");
    const definitions = input.tools ?? [];
    if (new Set(definitions.map(tool => tool.name)).size !== definitions.length) throw new Error("工具名称不能重复");
    const selected = (await getModels(callSignal)).find(model => model.providerId === providerId && model.modelId === modelId);
    if (!selected) throw new Error("所选模型不存在，请重新选择");
    const model: Model<NodeAiModel["protocol"]> = {
      id: modelId, name: selected.label, provider: providerId, api: selected.protocol, baseUrl: "",
      reasoning: false, input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: selected.contextWindow ?? 262144, maxTokens: selected.maxOutputTokens ?? 32768,
    };
    const tools: AgentTool[] = definitions.map(tool => ({
      name: tool.name, label: tool.name, description: tool.description, parameters: tool.parameters,
      async execute(_id, args, toolSignal) {
        callSignal.throwIfAborted();
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("工具参数格式错误：必须是对象。");
        const result = await tool.execute(args as Record<string, unknown>, toolSignal) ?? null;
        callSignal.throwIfAborted();
        return { content: [{ type: "text", text: JSON.stringify(result) ?? "null" }], details: undefined };
      },
    }));
    let turns = 0;
    const messages = await runAgentLoop([{ role: "user", content: prompt, timestamp: Date.now() }], {
      systemPrompt: systemPrompt ?? "", messages: [], tools,
    }, {
      model, convertToLlm: messages => messages as Message[], toolExecution: "sequential",
      shouldStopAfterTurn: ({ message }) => ++turns >= 40 || message.stopReason === "length",
    }, event => {
      callSignal.throwIfAborted();
      if (event.type === "tool_execution_start") onEvent?.({ type: "toolStart", id: event.toolCallId, name: event.toolName, args: event.args });
      if (event.type === "tool_execution_end" && onEvent) {
        const text = (event.result as AgentToolResult<unknown>).content.filter(part => part.type === "text").map(part => part.text).join("\n");
        onEvent({ type: "toolEnd", id: event.toolCallId, name: event.toolName, result: event.isError ? text : JSON.parse(text), isError: event.isError });
      }
    }, callSignal, (_model, context) => requestModel(input, context, model, callSignal));
    callSignal.throwIfAborted();
    const message = messages.findLast((message): message is AssistantMessage => message.role === "assistant");
    if (!message) throw new Error("AI 未返回结果");
    if (message.stopReason === "error" || message.stopReason === "aborted") throw new Error(message.errorMessage || "AI 请求失败");
    if (definitions.length && message.stopReason === "length") throw new Error("模型输出达到上限，请精简任务后重试");
    if (message.content.some(part => part.type === "toolCall")) throw new Error("AI 已达到 40 轮调用上限，请缩小任务后重试");
    const text = message.content.filter(part => part.type === "text").map(part => part.text).join("");
    const reasoning = message.content.filter(part => part.type === "thinking").map(part => part.thinking).join("");
    return { text, ...(reasoning ? { reasoning } : {}) };
  }

  return { getModels, getMediaModels, getMediaPrice, generateImage, generateVideo, generate };
}
