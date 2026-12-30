import { h } from "vue";
import { ElNotification } from "element-plus";
import nodeError from "./components/nodeError.vue";
import { describeNodeError } from "./nodeErrorAdvice";

type ErrorPayload = { response?: { status?: number; data?: { message?: unknown; data?: unknown } } };
type ActiveNotification = { title: string; code: string; close: () => void; controller: AbortController };

const activeNotifications = new Map<string, ActiveNotification>();
const backgroundReadTitles = /读取|预览|加载|探测|校验/;

function errorCode(error: unknown) {
  const payload = (error as ErrorPayload)?.response;
  const data = payload?.data?.data as { code?: unknown; issues?: unknown } | undefined;
  if (typeof data?.code === "string" && data.code) return data.code;
  if (payload?.status) return `HTTP_${payload.status}`;
  if (error instanceof Error && error.name && error.name !== "Error") return error.name;
  return "unknown";
}

/** 同一操作的重试成功后关闭旧通知；不传 title 时关闭全部节点错误。 */
export function dismissNodeError(title?: string) {
  for (const [key, entry] of activeNotifications) {
    if (title && entry.title !== title) continue;
    activeNotifications.delete(key);
    entry.controller.abort();
    entry.close();
  }
}

export function showNodeError(error: unknown, title: string, context?: { nodeId?: string }) {
  if (error instanceof Error && error.name === "AbortError") return;
  // ACT: 预校验/参数错误的 issues 明细一并展示，错误必须可操作（含具体字段、上限与当前值）。
  const payload = (error as ErrorPayload)?.response?.data;
  const detail = payload?.message;
  // ACT: 节点本地请求（nodeAi）抛出的错误直接带 data，没有 axios 的 response 包装；两种形态都要读出 issues。
  const raw = payload?.data ?? (error as { data?: unknown } | undefined)?.data;
  const list: unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as { issues?: unknown })?.issues) ? (raw as { issues: unknown[] }).issues : [];
  const issueText = list
    .map((item) => (item as { message?: unknown })?.message)
    .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    .join("；");
  const base = typeof detail === "string" && detail.trim() ? detail
    : error instanceof Error ? error.message : typeof error === "string" ? error : title;
  const message = issueText && !base.includes(issueText) ? `${base}：${issueText}` : base;
  const advice = describeNodeError(message);
  const code = errorCode(error);
  const failureNodeId = context?.nodeId
    ?? (typeof (error as { nodeId?: unknown })?.nodeId === "string" ? (error as { nodeId: string }).nodeId : "");
  const failure = error as { directory?: unknown; taskId?: unknown } | undefined;
  const taskId = typeof failure?.taskId === "string" && failure.taskId.trim() ? failure.taskId.trim() : "";
  const report = () => {
    if (typeof failure?.directory !== "string" || !failure.directory) return;
    void fetch("/api/agent/nodeError", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({
        directory: failure.directory,
        message: message && message !== title ? `${title}：${message}` : title,
        source: "node",
        taskId: taskId || undefined,
      }),
      keepalive: true,
    }).catch(() => {});
  };
  // ACT: 已进入任务账本的失败用 taskId + 结算版本做持久去重：聊天任务通知走 /api/agent/nodeError，
  // 由服务端按 taskId+结算版本只投一条并保留任务中心记录；这里不再额外弹出同内容的独立通知。
  if (taskId) {
    report();
    return;
  }
  // ACT: 没有任务身份的同步失败没有任务中心记录，只弹一条本地通知；不再另投同文聊天通知，
  // 避免“弹窗 + 聊天系统消息”同时出现。Agent 发起的节点调用仍从工具返回收到失败。
  // ACT: 去重身份包含节点身份、标题、错误码与错误内容：不同节点的同一错误、同标题的不同错误都不能互相吞；
  // 同一节点重复的同一错误才合并成一条通知。
  const key = `${title}\u0000${failureNodeId}\u0000${code}\u0000${message.replace(/\s+/g, " ").trim()}`;
  // ACT: 同一操作、同一错误只保留一条通知；轮询或重复点击不能把同一条错误堆成多张永久卡片。
  if (activeNotifications.has(key)) return;
  // ACT: 后台读取类错误只用有限时长，不占永久通知位；生成/写入类错误保留到用户处理或成功后关闭。
  const duration = backgroundReadTitles.test(title) ? 8000 : 0;
  const controller = new AbortController();
  const instance = ElNotification({
    title,
    type: "warning",
    duration,
    customClass: "nodeErrorNotification",
    message: h(nodeError, { message: message || title, hint: advice.hint, retryable: advice.retryable, context: title, signal: controller.signal }),
    onClose: () => {
      controller.abort();
      if (activeNotifications.get(key)?.controller === controller) activeNotifications.delete(key);
    },
  });
  activeNotifications.set(key, { title, code, close: () => instance.close(), controller });
  // ACT: 上限 3 条；超过后关闭最早的一条，避免长时间后台任务把屏幕堆满。
  if (activeNotifications.size > 3) {
    const oldest = activeNotifications.entries().next().value as [string, ActiveNotification] | undefined;
    if (oldest && oldest[0] !== key) {
      activeNotifications.delete(oldest[0]);
      oldest[1].controller.abort();
      oldest[1].close();
    }
  }
}
