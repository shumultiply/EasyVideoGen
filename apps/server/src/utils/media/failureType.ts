// ACT: 失败分类对齐 artcraft 的 TaskFailureType，固定小驼峰枚举并由 unknown 兜底；
// 原始 error 文案仍原样写入 mediaTasks.error，分类只做聚合/展示，不替代原文。
export const taskFailureTypes = [
  "cancelledByUser",
  "timeout",
  "providerError",
  "networkError",
  "invalidParams",
  "contentRejected",
  "quality",
  "unknown",
] as const;

export type TaskFailureType = (typeof taskFailureTypes)[number];

const failureAdvice: Record<TaskFailureType, string> = {
  cancelledByUser: "任务已取消：如需继续，请重新提交。",
  timeout: "供应商处理超时：缩短时长、降低分辨率或减少参考素材后重试。",
  providerError: "供应商返回错误：检查 API Key、模型权限与账户额度；余额接口不可查，请到供应商后台确认额度与实名状态。",
  networkError: "网络或供应商异常：稍后重试；连续失败请检查代理与证书。",
  invalidParams: "参数或配置不被支持：核对供应商接口地址与凭证配置，并用 listMediaModels 查该模型允许的规格（分辨率、比例，视频另有时长）。",
  contentRejected: "提示词或参考素材触发内容安全策略：改写敏感描述、去掉真实品牌或人名后重试。",
  quality: "生成产物质量不符合请求：检查模型输出规格、媒体文件完整性与提示词后重试。",
  unknown: "未能归类的失败：保留 taskId 与提示词，向供应商后台核对请求记录。",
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

const networkCodes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE",
  "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

/**
 * 把生成链路抛出的任意错误归入固定失败枚举。
 * 判定顺序：取消 → 超时 → 网络 → 内容审核 → 鉴权 → 参数 → 供应商 → unknown，
 * 避免「HTTP 400」被供应商分支抢先，也避免取消/超时被通用网络错误吞掉。
 */
export function classifyFailure(error: unknown): TaskFailureType {
  if (error == null) return "unknown";
  const record = recordOf(error);
  const cause = recordOf(record.cause);
  // ACT: 优先使用调用方已经给出的结构化分类，不再从文案反推。
  if (isTaskFailureType(record.failureType)) return record.failureType;
  const name = typeof record.name === "string" ? record.name : error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : textOf(record.message) || textOf(error);
  const code = textOf(record.code);
  const causeCode = textOf(cause.code);
  const status = typeof record.status === "number" ? record.status : Number(record.status);
  const haystack = `${name} ${message} ${code} ${causeCode}`;
  const normalizedCode = code.toUpperCase();

  if (name === "AbortError" || normalizedCode === "ABORT_ERR" || normalizedCode === "CANCELLED" || normalizedCode === "CANCELED" || normalizedCode === "ABORTED") return "cancelledByUser";
  if (name === "TimeoutError" || code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT" || causeCode === "UND_ERR_CONNECT_TIMEOUT" || /(?:timed?\s*out|timeout|超时)/i.test(haystack)) return "timeout";
  if (networkCodes.has(code) || networkCodes.has(causeCode) || /(?:fetch failed|network|socket hang up|ECONN\w*|ENOTFOUND|EAI_AGAIN)/i.test(haystack)) return "networkError";
  if (/(?:content[_ -]?(?:reject|policy|filter)|moderation|sensitive|safety|datainspection|inappropriate|审核|违规|内容安全|内容.*(?:拒绝|不合规)|不合规)/i.test(haystack)) return "contentRejected";
  if (/(?:unauthorized|forbidden|invalid\s*api[- ]?key|authentication|accesstoken|unauthenticated|HTTP\s*40[13]|鉴权|认证失败|密钥无效|无权访问|请先在供应商设置中填写.*api[- ]?key)/i.test(haystack)) return "providerError";
  if (status === 400 || status === 422 || name === "ZodError" || /(?:参数(?:错误|无效|不合法)|无效|非法|不支持|必须|不能为空|请输入|请选择|请移除|须为|至少|至多|超出|invalid|must be)/i.test(haystack)) return "invalidParams";
  if ((Number.isFinite(status) && status >= 400) || /(?:provider|供应商|平台|接口|服务|HTTP\s*[45]\d\d)/i.test(haystack)) return "providerError";
  // ACT: 文本“取消”只在最后兜底，且只认明确的完成态；不能把“请先取消任务”这类资源冲突当成用户主动取消。
  if (/(?:任务|生成|操作|请求)(?:已|被)(?:用户)?(?:主动)?取消|已(?:经)?取消|用户(?:主动)?取消|user\s+(?:cancelled|canceled)|(?:cancelled|canceled)\s+by\s+user/i.test(message)) return "cancelledByUser";
  // ACT: 普通 Error 常见的英文中断文案没有结构化 name/code，仍应归入取消；排除 not/never/un 前缀的否定表述。
  if (/\b(?:aborted|cancelled|canceled)\b/i.test(message) && !/\b(?:not|never|un)\s*(?:aborted|cancelled|canceled)\b/i.test(message)) return "cancelledByUser";
  return "unknown";
}
