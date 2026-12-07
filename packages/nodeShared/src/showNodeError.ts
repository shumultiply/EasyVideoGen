import { h } from "vue";
import { ElNotification } from "element-plus";
import nodeError from "./components/nodeError.vue";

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

export function showNodeError(error: unknown, title: string) {
  if (error instanceof Error && error.name === "AbortError") return;
  // ACT: 预校验/参数错误的 issues 明细一并展示并回传给 Agent，错误必须可操作（含具体字段、上限与当前值）。
  const payload = (error as ErrorPayload)?.response?.data;
  const detail = payload?.message;
  const raw = payload?.data;
  const list: unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as { issues?: unknown })?.issues) ? (raw as { issues: unknown[] }).issues : [];
  const issueText = list
    .map((item) => (item as { message?: unknown })?.message)
    .filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    .join("；");
  const base = typeof detail === "string" && detail.trim() ? detail
    : error instanceof Error ? error.message : typeof error === "string" ? error : title;
  const message = issueText ? `${base}：${issueText}` : base;
  const code = errorCode(error);
  const key = `${title}\u0000${code}`;
  // ACT: 同一操作、同一错误码只保留一条通知；轮询或重复点击不能把同一条错误堆成多张永久卡片。
  if (activeNotifications.has(key)) return;
  const failure = error as { directory?: unknown; taskId?: unknown } | undefined;
  if (typeof failure?.directory === "string" && failure.directory) {
    void fetch("/api/agent/nodeError", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({
        directory: failure.directory,
        message: message && message !== title ? `${title}：${message}` : title,
        source: "node",
        taskId: typeof failure.taskId === "string" ? failure.taskId : undefined,
      }),
      keepalive: true,
    }).catch(() => {});
  }
  // ACT: 后台读取类错误只用有限时长，不占永久通知位；生成/写入类错误保留到用户处理或成功后关闭。
  const duration = backgroundReadTitles.test(title) ? 8000 : 0;
  const controller = new AbortController();
  const instance = ElNotification({
    title,
    type: "error",
    duration,
    customClass: "nodeErrorNotification",
    message: h(nodeError, { message: message || title, context: title, signal: controller.signal }),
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
