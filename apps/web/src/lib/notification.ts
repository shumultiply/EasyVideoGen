import axios from "axios";
import type { DesktopRuntime } from "@easyvideogen/server/desktop";
import { generalSettings } from "@/stores/settings";
import { actualPlatform } from "./platform";

/** 会话通知目标：只用于宿主登记一次性激活 ID，不进入通知正文或响应。 */
export type NotificationTarget = { directory: string; session: string };
export type ShowNotificationOptions = Parameters<DesktopRuntime["showNotification"]>[0] & Partial<NotificationTarget>;
export type ShowNotificationResult = { notificationId?: string };

const recentNotifications = new Map<string, number>();
const notificationDedupeWindowMs = 15000;
let pendingNotificationTarget: NotificationTarget | undefined;
const notificationTargetListeners = new Set<() => void>();

/** 从宿主派发的激活事件中取出可选目标；缺任一项都不作为可跳转目标。 */
export function notificationTargetFromEvent(event: Event): NotificationTarget | undefined {
  const target = (event as CustomEvent<{ target?: { directory?: unknown; session?: unknown } }>).detail?.target;
  const directory = typeof target?.directory === "string" ? target.directory.trim() : "";
  const session = typeof target?.session === "string" ? target.session.trim() : "";
  if (!directory || !session) return undefined;
  return { directory, session };
}

/** 工作区未挂载时先暂存最近一次激活目标，等页面就绪后消费。 */
export function stagePendingNotificationTarget(target: NotificationTarget) {
  pendingNotificationTarget = target;
  for (const listener of notificationTargetListeners) listener();
}

export function consumePendingNotificationTarget(): NotificationTarget | undefined {
  const target = pendingNotificationTarget;
  pendingNotificationTarget = undefined;
  return target;
}

export function subscribeNotificationTargets(listener: () => void) {
  notificationTargetListeners.add(listener);
  return () => notificationTargetListeners.delete(listener);
}

/** 测试/会话重置用：清空短期通知去重记录。 */
export function resetNotificationDedupe() {
  recentNotifications.clear();
}

/** 同一目标、同一标题和正文在短时间内只提醒一次，避免多个完成/等待事件同时投递同类通知。 */
function notificationDedupeKey(options: ShowNotificationOptions) {
  return JSON.stringify([options.title, options.body ?? "", options.directory ?? "", options.session ?? "", options.silent === true]);
}

// ACT: 常规设置删除后网页端没有通知授权入口；不再请求 Notification 权限，也不保留网页通知分支。
// 仅桌面客户端使用原生系统通知，agentNotificationsEnabled 继续作为统一开关。
// ACT: 同时给出工程与会话时由通知路由签发一次性不透明 ID 并绑定目标；缺任一项不绑定，点击也无目标可激活。
export async function showNotification(options: ShowNotificationOptions): Promise<ShowNotificationResult> {
  if (!generalSettings.value.agentNotificationsEnabled) return {};
  if (document.visibilityState === "visible" && document.hasFocus()) return {};
  if (!actualPlatform.isDesktop) return {};
  const now = Date.now();
  const dedupeKey = notificationDedupeKey(options);
  const previous = recentNotifications.get(dedupeKey);
  if (previous !== undefined && now - previous < notificationDedupeWindowMs) return {};
  recentNotifications.set(dedupeKey, now);
  const target = options.directory && options.session ? { directory: options.directory, session: options.session } : undefined;
  try {
    const { data } = await axios.post<{ code: number; message: string; data?: ShowNotificationResult }>("/api/desktop/notification", {
      title: options.title,
      ...(options.body !== undefined ? { body: options.body } : {}),
      ...(options.silent !== undefined ? { silent: options.silent } : {}),
      ...(target ?? {}),
    }, {
      headers: { "x-easyvideogen-desktop": "1" },
    });
    if (data.code !== 200) throw new Error(data.message || "发送系统通知失败");
    return data.data?.notificationId ? { notificationId: data.data.notificationId } : {};
  } catch (error) {
    if (recentNotifications.get(dedupeKey) === now) recentNotifications.delete(dedupeKey);
    throw error;
  }
}
