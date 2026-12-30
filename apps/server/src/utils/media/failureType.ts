import { describeNodeError, type NodeErrorKind } from "@easyvideogen/node-shared/nodeErrorAdvice";

// ACT: 失败分类对齐 artcraft 的 TaskFailureType，固定小驼峰枚举并由 unknown 兜底；
// 原始 error 文案仍原样写入 mediaTasks.error，分类只做聚合/展示，不替代原文。
export const taskFailureTypes = [
  "cancelledByUser",
  "userStopped",
  "autoModeOff",
  "authorizationChanged",
  "referenceIdentityConflict",
  "contentVersionQuota",
  "productionQuota",
  "pendingUserInput",
  "exportBlocked",
  "runtimeStateChanged",
  "orderStatusUnknown",
  "security",
  "storage",
  "timeout",
  "providerError",
  "providerAuth",
  "providerQuota",
  "rateLimited",
  "modelUnavailable",
  "fileTooLarge",
  "networkError",
  "invalidParams",
  "contentRejected",
  "quality",
  "internalError",
  "businessBlocked",
  "unknown",
] as const;

export type TaskFailureType = (typeof taskFailureTypes)[number];

const failureAdvice: Record<TaskFailureType, string> = {
  cancelledByUser: "任务已取消：如需继续，请重新提交。",
  userStopped: "你已停止本轮制作：不会自动继续或新增付费提交；需要时请直接发送新的消息说明接下来要做的内容。",
  autoModeOff: "自动模式已关闭或旧自动授权已作废：本批没有提交付费任务，制作记录已保留；需要时请手动继续或重新开启自动模式。",
  authorizationChanged: "本次自动授权已失效或已换代：旧授权作废，本批没有提交付费任务；请重新确认授权后再继续。",
  referenceIdentityConflict: "参考图身份冲突：同一素材槽位不能同时绑定两个人物或主体；请先修正素材绑定关系，再从对应角色锚点重新生成，不要重复提交。",
  contentVersionQuota: "素材版本名额已满：请直接使用该槽当前最佳或已采用版本并保留差距，不要继续重试；确需新版本时请新建制作。",
  productionQuota: "本次制作的提交额度或次数限制已触发：没有提交付费任务，也不会自动重试；请先核对已用额度与已有任务，确需继续时由用户明确确认或新建制作。",
  pendingUserInput: "检测到尚未处理的新输入：本次没有提交；请先读取并按最新输入核对计划，再决定是否继续。",
  exportBlocked: "本次导出被阻止：请按提示修正导出参数或补齐前置条件后再导出；本次没有重新付费生成。",
  runtimeStateChanged: "运行状态或执行端已变化：本次没有执行写入、付费或导出；请先核对当前画布与制作记录，再按最新状态重新继续。",
  orderStatusUnknown: "订单状态未知：只按任务中心与供应商后台对账，不要重新提交同一订单。",
  security: "服务端安全策略拦截了该地址：与 API Key、模型权限和账户额度无关；请改用公网可访问的地址或工作区内的文件。",
  storage: "本地存储读写失败：请检查磁盘空间、工作区权限或数据库占用情况；原样重试不会成功。",
  timeout: "供应商处理超时：请先核对任务中心是否已有对应任务或产物，确认未受理后再重试；连续超时请缩短时长、降低分辨率或减少参考素材。",
  providerError: "供应商返回错误：请按技术详情中的 HTTP 状态与供应商说明处理；不要原样重复提交。",
  providerAuth: "供应商鉴权失败（HTTP 401/403）：API Key 缺失、无效或当前账号无权访问；请检查供应商配置与模型权限后再手动重试，原样重试不会成功。",
  providerQuota: "供应商账户余额或额度不足（HTTP 402 或 insufficient_quota）：本次请求未受理、未计费；请充值或调整额度后再手动重试，不要原样重试。",
  rateLimited: "供应商限流（HTTP 429）：本次未受理、不计费，服务端已按 Retry-After 退避自动重试；仍失败请稍等冷却后再手动重试或降低并发。",
  modelUnavailable: "供应商模型或能力不可用（如 HTTP 403 model_unavailable）：当前所选模型不存在、未开通或当前账号无权使用；请改用实际可用的模型后重新生成，不要原样重试，也不要删参考或降规格绕过；同批依赖该模型的其他行已停止提交。",
  fileTooLarge: "文件体积超过上限：请压缩或缩小具体文件（参考媒体可减少参考数量）后重新生成，不要改提示词或删除无关参数，也不要原样重试。",
  networkError: "网络或供应商连接异常：稍后重试；连续失败请检查本机网络、代理与证书。",
  invalidParams: "请求参数、引用方式或参考媒体不符合模型要求：请按提示修正请求字段、引用顺序（如 {{ref N}} 与 referenceOrder 对应）或素材后再试；需要核对模型允许规格（分辨率、比例，视频时长）时用 listMediaModels；原样重试不会成功。",
  contentRejected: "提示词或参考素材触发内容安全策略：改写敏感描述、去掉真实品牌或人名后重试。",
  quality: "生成产物质量不符合请求：检查模型输出规格、媒体文件完整性与提示词后重试。",
  internalError: "程序内部出错：原样重试通常无效；请保留诊断详情并反馈问题。",
  businessBlocked: "当前操作被业务前置条件阻止：没有提交付费任务，也不会自动重试；请按提示核对已有制作记录、任务状态与授权，修正后再继续。",
  unknown: "未能归类的失败：保留任务记录并向供应商后台核对请求；不要重复提交，等核对结果明确后再决定下一步。",
};

export function failureAdviceOf(type: TaskFailureType | undefined) {
  return failureAdvice[type ?? "unknown"];
}

export function isTaskFailureType(value: unknown): value is TaskFailureType {
  return typeof value === "string" && (taskFailureTypes as readonly string[]).includes(value);
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

const nodeKindToFailureType: Record<NodeErrorKind, TaskFailureType> = {
  cancelled: "cancelledByUser",
  userStopped: "userStopped",
  autoModeOff: "autoModeOff",
  authorizationChanged: "authorizationChanged",
  referenceIdentityConflict: "referenceIdentityConflict",
  contentVersionQuota: "contentVersionQuota",
  productionQuota: "productionQuota",
  pendingUserInput: "pendingUserInput",
  exportBlocked: "exportBlocked",
  runtimeStateChanged: "runtimeStateChanged",
  orderStatusUnknown: "orderStatusUnknown",
  security: "security",
  storage: "storage",
  contentRejected: "contentRejected",
  providerAuth: "providerAuth",
  providerQuota: "providerQuota",
  rateLimited: "rateLimited",
  modelUnavailable: "modelUnavailable",
  fileTooLarge: "fileTooLarge",
  timeout: "timeout",
  network: "networkError",
  contract: "invalidParams",
  internal: "internalError",
  provider: "providerError",
  businessBlocked: "businessBlocked",
  unknown: "unknown",
};

/**
 * 把生成链路抛出的任意错误归入固定失败枚举。
 * 判定顺序：调用方结构化 failureType → 结构化错误码/HTTP 状态/取消 → 共享文案分类（nodeErrorAdvice）。
 * ACT: 任务中心与节点提示共用同一套分类，避免同一错误在两处分别落到 unknown/error 与可重试 provider。
 */
export function classifyFailure(error: unknown): TaskFailureType {
  if (error == null) return "unknown";
  const record = recordOf(error);
  const cause = recordOf(record.cause);
  // ACT: 优先使用调用方已经给出的结构化分类，不再从文案反推。
  if (isTaskFailureType(record.failureType)) return record.failureType;
  if (isTaskFailureType(cause.failureType)) return cause.failureType;
  const name = typeof record.name === "string" ? record.name : error instanceof Error ? error.name : "";
  const responseData = recordOf(recordOf(record.response).data);
  const data = recordOf(record.data);
  const baseMessage = error instanceof Error ? error.message : textOf(record.message) || textOf(error);
  // ACT: 包装后的错误常把供应商原因放在 response.data/response.data.error/cause 里；分类时一并读取，
  // 原始文本仍由任务错误与诊断详情保管，不因归类而丢失。
  const extraMessages = [
    cause instanceof Error ? cause.message : typeof cause.message === "string" ? cause.message : "",
    typeof responseData.message === "string" ? responseData.message : "",
    textOf(recordOf(responseData.error).message),
    typeof responseData.error === "string" ? responseData.error : "",
    typeof data.message === "string" ? data.message : "",
    textOf(recordOf(data.error).message),
  ].filter((value, index, list) => value && value !== baseMessage && list.indexOf(value) === index);
  const message = [baseMessage, ...extraMessages].filter(Boolean).join(" ");
  const code = [...new Set([
    textOf(record.code), textOf(record.errorCode), textOf(cause.code),
    textOf(responseData.code), textOf(data.code),
  ].filter(Boolean))].join(" ");
  const status = statusFromError(record);
  const advice = describeNodeError(message, {
    ...(status !== undefined ? { status } : {}),
    ...(name ? { name } : {}),
    ...(code ? { code } : {}),
  });
  return nodeKindToFailureType[advice.kind];
}

/** 从结构化错误或其 response/cause/data 包装中读取 HTTP 状态；只认 100-599 的数值。 */
function statusFromError(error: unknown, depth = 0): number | undefined {
  if (!error || typeof error !== "object" || depth > 3) return undefined;
  const record = error as Record<string, unknown>;
  for (const value of [record.status, record.statusCode, record.httpStatus]) {
    const numeric = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(numeric) && numeric >= 100 && numeric <= 599) return numeric;
  }
  for (const key of ["cause", "response", "data", "error"] as const) {
    const nested = statusFromError(record[key], depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}
