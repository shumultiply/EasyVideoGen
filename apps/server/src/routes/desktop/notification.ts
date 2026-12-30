import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";

/** 通知点击后要激活的目标：工程目录 + 会话；只存在宿主内存，不进入通知正文或响应。 */
export type NotificationActivationTarget = { directory: string; session: string };
type NotificationBinding = NotificationActivationTarget & { expiresAt: number };

// ACT: 通知激活只能携带本机签发的不透明一次性 ID；绑定 10 分钟过期，消费即删除，重复/过期都找不到目标。
export const notificationActivationTtlMs = 10 * 60 * 1000;
const notificationBindings = new Map<string, NotificationBinding>();

function normalizeTarget(target: NotificationActivationTarget): NotificationActivationTarget | undefined {
  const directory = target.directory.trim();
  const session = target.session.trim();
  if (!directory || !session) return undefined;
  return { directory, session };
}

/** 登记一次性通知激活 ID，绑定工程与会话并设 10 分钟期限。 */
export function bindNotificationActivation(target: NotificationActivationTarget, now = Date.now()): { notificationId: string } {
  const normalized = normalizeTarget(target);
  if (!normalized) throw Object.assign(new Error("通知激活目标缺少工程或会话"), { status: 400 });
  for (const [id, binding] of notificationBindings) if (binding.expiresAt <= now) notificationBindings.delete(id);
  const notificationId = `ntf_${crypto.randomUUID()}`;
  notificationBindings.set(notificationId, { ...normalized, expiresAt: now + notificationActivationTtlMs });
  return { notificationId };
}

/** 宿主解析通知激活：一次性消费；重复、未知或过期 ID 均无目标可激活。 */
export function consumeNotificationActivation(notificationId: string, now = Date.now()): NotificationActivationTarget | undefined {
  if (typeof notificationId !== "string" || !notificationId) return undefined;
  const binding = notificationBindings.get(notificationId);
  if (!binding) return undefined;
  notificationBindings.delete(notificationId);
  if (binding.expiresAt <= now) return undefined;
  return { directory: binding.directory, session: binding.session };
}

export function resetNotificationActivations() {
  notificationBindings.clear();
}

export type NotificationRuntime = {
  showNotification(options: { title: string; body?: string; silent?: boolean; notificationId?: string }): void;
};

export type NotificationDeliveryInput = {
  title: string;
  body?: string;
  silent?: boolean;
  /** 提供工程与会话时只登记不透明激活 ID，通知正文与响应都不出现目录/凭据。 */
  target?: NotificationActivationTarget;
  now?: number;
};

export type NotificationDeliveryResult = { notificationId?: string };

/** 发送会话通知：原路由只登记激活令牌，不向通知负载写入目录、会话路径或凭据。 */
export function deliverSessionNotification(input: NotificationDeliveryInput, runtime: NotificationRuntime): NotificationDeliveryResult {
  const { notificationId } = input.target ? bindNotificationActivation(input.target, input.now) : {};
  runtime.showNotification({
    title: input.title.trim(),
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.silent !== undefined ? { silent: input.silent } : {}),
    ...(notificationId ? { notificationId } : {}),
  });
  return notificationId ? { notificationId } : {};
}

export default Router().post("/", validateFields({
  title: z.string().trim().min(1).refine(value => !value.includes("\0"), "不能包含空字符")
    .refine(value => process.platform !== "win32" || value.length <= 63, "Windows 通知标题不能超过 63 个字符"),
  body: z.string().refine(value => !value.includes("\0"), "不能包含空字符")
    .refine(value => process.platform !== "win32" || value.length <= 255, "Windows 通知内容不能超过 255 个字符").optional(),
  silent: z.boolean().optional(),
  // ACT: 只接收工程与会话用于宿主登记；响应仅返回不透明通知 ID，不包含目录或凭据。
  directory: z.string().trim().min(1).max(4096).optional(),
  session: z.string().trim().min(1).max(512).optional(),
}), (req, res) => {
  const hasDirectory = typeof req.body.directory === "string";
  const hasSession = typeof req.body.session === "string";
  if (hasDirectory !== hasSession) return res.status(400).json(error("通知绑定需要同时提供工程目录与会话", null, 400));
  const target = hasDirectory && hasSession ? { directory: req.body.directory as string, session: req.body.session as string } : undefined;
  // ACT: 宿主（同进程桌面主进程/服务端）通过 app.locals 取回一次性解析器，点击激活只交回 ID 由宿主解析目标。
  req.app.locals.consumeNotificationActivation = consumeNotificationActivation;
  try {
    const result = deliverSessionNotification({
      title: req.body.title.trim(),
      ...(req.body.body !== undefined ? { body: req.body.body } : {}),
      ...(req.body.silent !== undefined ? { silent: req.body.silent } : {}),
      ...(target ? { target } : {}),
    }, u.desktop.getDesktopRuntime(req));
    // ACT: SDK 不提供送达回执，成功仅表示已调用系统通知；响应只回不透明通知 ID。
    res.json(success(result));
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "发送系统通知失败";
    res.status(400).json(error(message, null, 400));
  }
});
