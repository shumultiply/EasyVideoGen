import axios from "axios";
import type { DesktopRuntime } from "@easyvideogen/server/desktop";
import { generalSettings } from "@/stores/settings";
import { actualPlatform } from "./platform";

// ACT: 常规设置删除后网页端没有通知授权入口；不再请求 Notification 权限，也不保留网页通知分支。
// 仅桌面客户端使用原生系统通知，agentNotificationsEnabled 继续作为统一开关。
export async function showNotification(options: Parameters<DesktopRuntime["showNotification"]>[0]): Promise<void> {
  if (!generalSettings.value.agentNotificationsEnabled) return;
  if (document.visibilityState === "visible" && document.hasFocus()) return;
  if (!actualPlatform.isDesktop) return;
  const { data } = await axios.post<{ code: number; message: string }>("/api/desktop/notification", options, {
    headers: { "x-easyvideogen-desktop": "1" },
  });
  if (data.code !== 200) throw new Error(data.message || "发送系统通知失败");
}
