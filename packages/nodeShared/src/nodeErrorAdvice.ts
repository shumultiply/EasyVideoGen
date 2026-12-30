// ACT: 节点错误分类与文案。
// 供应商鉴权、内部/安全/存储/契约错误不能共用“检查 API Key、稍后重试”的供应商兜底文案；
// 主视图展示可执行的建议，原始原因保留在技术详情/诊断中。这里只做纯文本判断，便于独立核对，不访问网络。
export type NodeErrorKind =
  | "cancelled"
  | "userStopped"
  | "autoModeOff"
  | "authorizationChanged"
  | "referenceIdentityConflict"
  | "contentVersionQuota"
  | "productionQuota"
  | "pendingUserInput"
  | "exportBlocked"
  | "runtimeStateChanged"
  | "orderStatusUnknown"
  | "security"
  | "storage"
  | "contentRejected"
  | "providerAuth"
  | "providerQuota"
  | "rateLimited"
  | "modelUnavailable"
  | "fileTooLarge"
  | "timeout"
  | "network"
  | "contract"
  | "internal"
  | "provider"
  | "businessBlocked"
  | "unknown";

export type NodeErrorAdvice = {
  kind: NodeErrorKind;
  /** 去掉服务端建议前缀后的原始原因，主视图直接展示。 */
  reason: string;
  /** 下一步提示；不可重试的错误不会出现“稍后重试”。 */
  hint: string;
  retryable: boolean;
};

/** 调用方已解析出的结构化信息；优先于从文案反推。 */
export type NodeErrorMeta = {
  status?: number;
  code?: string;
  name?: string;
};

const originalReasonMarker = "原始错误：";

/** 服务端失败文案会拼成「建议（原始错误：真实原因）」，主视图展示真实原因而不是建议。 */
export function extractNodeErrorReason(message: string): string {
  const index = message.lastIndexOf(originalReasonMarker);
  if (index < 0) return message.trim();
  const value = message.slice(index + originalReasonMarker.length).trim();
  return value.endsWith("）") ? value.slice(0, -1).trim() : value;
}

function matches(text: string, pattern: RegExp) {
  return pattern.test(text);
}

/**
 * 从错误文本里提取 HTTP 状态码，兼容 SDK 的「402 status code (no body)」、网关的「HTTP 429」与中文「状态码 402」。
 * 只认带明确状态/错误/HTTP 上下文的数字，避免把任务 ID、计数等普通数字当成状态码。
 */
function httpStatusFromText(text: string): number | undefined {
  const prefixed = /(?:HTTP(?:\/[\d.]+)?|状态码?|返回|响应|status(?:\s*code)?|error(?:\s*code)?|code)\s*[:=：]?\s*([45]\d\d)\b/i.exec(text);
  if (prefixed?.[1]) return Number(prefixed[1]);
  const suffixed = /\b([45]\d\d)\s+(?:status(?:\s*code)?|error|response|unauthorized|forbidden|payment\s+required|too\s+many\s+requests|not\s+found|bad\s+request|unprocessable(?:\s+entity)?|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|\(no\s+body\))/i.exec(text);
  if (suffixed?.[1]) return Number(suffixed[1]);
  const bare = /^(?:error\s*[:：]\s*)?([45]\d\d)(?:\s|$)/i.exec(text.trim());
  return bare?.[1] ? Number(bare[1]) : undefined;
}

const contractHint = "请求参数、引用方式或参考媒体不符合模型要求：请按原因修正对应请求字段、引用顺序或素材后再试；原样重试不会成功。";
// ACT: 校验包装的前缀本身是确定性请求/契约问题；缺了这些前缀，“首尾帧与参考媒体不能同时使用”等会被
// 后面的业务阻断兜底吞成“制作前置条件”，或按“改图/改参数”泛化提示。
const validationContractPrefixPattern = /参考媒体不符合目标模型要求|当前模型能力不支持本次请求|本次请求不符合目标模型要求|本次请求的模式、参数或引用结构不符合要求/;
// ACT: 二次校验或适配器抛出的引用标记/首尾帧组合错误没有包装前缀，但同样是确定性请求结构问题；
// 必须归契约，不能落 unknown 或“业务前置条件/核对授权”兜底。
const requestStructurePattern = /引用标记|图片引用顺序|指向的素材不存在|对应的素材未提交|首尾帧(?:方案|策略|与参考媒体|素材与方案)|referenceOrder.{0,16}(?:没有|缺少|共\s*\d+\s*项|补齐)|(?:缺少|没有|补齐).{0,16}referenceOrder|实际生成模式或首尾帧素材与方案不一致|修改片段方案/;

// ACT: 安全策略只在明确拦截语境命中；裸 localhost/127.0.0.1 可能是本机模型连接失败，必须留给网络重试。
const explicitSecurityPattern = /安全策略|安全校验|安全拒绝|被安全|SSRF|security\s*policy|blocked\s+by\s+security|metadata\s+service/i;
const addressSafetyPattern = /本机|内网|特殊网络|本地地址|公网地址|private\s+(?:ip|address|network)|loopback|localhost|127\.0\.0\.1|\[::1\]/i;
const addressBlockPattern = /不能(?:下载|读取|是|为)|不允许|禁止|拒绝(?:下载|访问|读取)?|拦截|阻止|无法解析|解析失败|blocked|denied|not\s+allowed/i;

// ACT: 业务阻断错误与供应商/网络错误分开：每种状态只给一个可执行下一步，不再落入“原因暂未归类”。
const businessFailureKinds = new Set<NodeErrorKind>([
  "userStopped", "autoModeOff", "authorizationChanged", "referenceIdentityConflict", "contentVersionQuota",
  "productionQuota", "pendingUserInput", "exportBlocked", "runtimeStateChanged", "orderStatusUnknown",
]);

// ACT: 未知订单/待对账与媒体恢复链同一口径：订单号夹在文案中间（如「媒体任务（x）状态不明」）、提交未确认、已取消但未对账、已下发无法确认结果都要命中。
const orderStateUnknownPattern = /订单状态未知|待核对订单|待核对|待对账|未对账|只允许对账|AGENT_STOP_RECONCILE|AGENT_PRODUCTION_RECONCILE_REQUIRED|MEDIA_TASK_UNRECONCILED|MEDIA_BUDGET_RECONCILE_REQUIRED|AGENT_ALTERNATIVE_SWITCH_RECONCILE|reconcileRequired|submit[_-]?unconfirmed|restart_without_handle|(?:订单|任务|提交|发送|导出|支付|状态|结果)(?:状态|结果)?(?:不明|未知)|(?:不明|未知)的?(?:订单|提交|发送|结果|状态)|无法确认(?:执行|提交|发送|导出|支付)?结果|已下发.{0,12}无法确认|unknown\s+(?:order|submission|task|payment|export|status|state)\b|(?:order|submission|task|payment|export)\s+(?:status|state|result)\s*(?:is\s+)?unknown\b|(?:status|state)\s*(?:is\s+)?unknown\b/i;

const autoModeOffPattern = /(自动模式已关闭|自动模式未保存|无人值守已关闭|关闭了?(?:无人值守|自动模式)|无人值守(?:自动)?授权已关闭|产品参考自动授权已关闭|自动授权已关闭|授权已关闭或已换代|已关闭或已换代的无人值守|preferenceDisabled|preferenceOff|AGENT_UNATTENDED_PREFERENCE_UNSAVED)/i;
const authorizationChangedPattern = /(授权.{0,12}(?:已换代|换代|已失效|已作废|已撤回)|自动授权.{0,12}(?:已作废|失效|换代)|已换代.{0,8}授权|MEDIA_TASK_AUTHORIZATION_REVOKED|AGENT_CONTROL_STALE|AGENT_CONTROL_REVISION_MISMATCH)/i;
const referenceIdentityConflictPattern = /(参考图槽位.*(?:同时|已)绑定|素材槽位.*(?:同时|已)绑定|槽位.*(?:同时|已)绑定.*(?:主体|人物|冲突)|同一张图片不能冒充|同一个图片槽位最多属于一个主体|同一角色槽位只能有一张身份母版|绑定了同一张参考图|参考图身份冲突|referenceOrder.*(?:subjectId|主体).*(?:冲突|不一致)|referenceOrder.*槽位.*已绑定主体|分镜.*主体.*referenceOrder.*冲突|素材绑定冲突|reference.*identity.*conflict|AGENT_REFERENCE_IDENTITY_CONFLICT)/i;
const contentVersionQuotaPattern = /(内容版本(?:配额|名额)已满|素材版本.*名额已满|素材槽.*(?:内容版本配额|配额)已满|不能核算内容版本名额|AGENT_CONTENT_VERSION_LIMIT|AGENT_CONTENT_VERSION_UNVERIFIED)/i;
const productionQuotaPattern = /(制作级提交额度已用满|提交额度.{0,12}(?:已用满|已满|上限|用尽)|尝试次数名额已满|(?:项目|镜头)?生成条数超过上限|生成(?:次数|条数).{0,8}(?:上限|已满|已用满)|(?:达到|超过).{0,8}(?:生成|提交|尝试).{0,4}上限|超过剩余预算|预算.{0,8}(?:不足|超限|已用满|用尽)|AGENT_PRODUCTION_SUBMIT_LIMIT|AGENT_ATTEMPT_LIMIT|AGENT_SLOT_CAP_REACHED|MEDIA_BUDGET_BLOCKED|MEDIA_BUDGET_EXCEEDED|MEDIA_BUDGET_APPROVAL_REQUIRED|MEDIA_BUDGET_CONFIRM_REQUIRED|MEDIA_BUDGET_CONFIRM_PENDING|MEDIA_BUDGET_ESTIMATE_STALE|MEDIA_BUDGET_INVALID)/i;
const pendingUserInputPattern = /(尚未处理的最新用户输入|尚未处理的新用户输入|未处理的新用户输入|未处理的最新用户输入|检测到.{0,8}(?:最新)?用户输入|新输入.{0,8}未处理|未读取新输入|AGENT_NEW_INPUT_PENDING|MEDIA_TASK_PENDING_INPUT)/i;
const exportBlockedPattern = /(无人值守导出|导出已阻止|导出.{0,24}(?:比例|画幅|targetRatio|字幕|文字|时长).{0,24}(?:冲突|阻止|必须|不允许|不能|未|超过)|(?:比例冲突|画幅冲突).{0,24}导出|不允许移除文字或字幕后导出|AGENT_UNATTENDED_TARGET_RATIO_CONFLICT|AGENT_UNATTENDED_TARGET_RATIO_MISSING|导出.{0,12}不能使用|导出.{0,12}锁定(?:比例|分辨率|时长))/i;
const runtimeStateChangedPattern = /(控制状态.{0,12}(?:已变化|变化)|控制代次.{0,12}(?:变化|不一致)|能力复核期间.{0,12}(?:变化|不一致)|执行端切换失败|仍有未核对项|恢复未通过|运行恢复.{0,8}阻断|制作恢复未通过|AGENT_PRODUCTION_RECOVERY_BLOCKED|AGENT_CONTROL_STALE_SEQ)/i;

// ACT: 供应商原因必须保留各自阶段：模型/能力不可用、文件过大、限流、账户额度与鉴权不是同一种下一步，
// 不能复用“核对 API Key/额度”或“改参数/改图”的兜底文案；原始报文只放技术详情。
const providerQuotaPattern = /余额不足|额度不足|欠费|payment\s+required|insufficient[_\s-]?(?:quota|balance|credit|funds)/i;
const rateLimitedPattern = /rate.?limit|too\s+many\s+requests|请求过于频繁|调用频繁|限流/i;
const modelUnavailablePattern = /model[_ -]?(?:unavailable|not[_ -]?(?:available|found|supported|enabled|open(?:ed)?))|modelnot(?:open|found|available|supported|enabled)|model\s+(?:is\s+|has\s+been\s+)?(?:not\s+(?:open(?:ed)?|enabled|activated|available|supported|found)|disabled)|invalidendpointormodel|unknown\s+model|unsupported\s+model|不支持(?:该|此|所选)?模型|(?:所选|目标|当前)?模型.{0,60}(?:不可用|不存在|未开通|未启用|未上线|已下线|已停用|无权使用|无权限使用)|(?:没有|无)(?:满足[^，。；]{0,30})?可用模型|模型能力.{0,8}不可用/i;
const fileTooLargePattern = /payload\s+too\s+large|request\s+entity\s+too\s+large|entity\s+too\s+large|content\s+too\s+large|body\s+too\s+large|file\s+(?:is\s+|are\s+)?too\s+(?:large|big)|(?:image|video|audio|file|media|asset|attachment)s?\s+(?:is\s+|are\s+)?too\s+(?:large|big)|(?:image|video|audio|file|media|asset|attachment)s?\s+(?:file\s+)?size\s+(?:exceed(?:s|ed)?|is\s+too\s+large|too\s+large|limit)|(?:image|video|audio|file|media|asset|attachment)[^.\n]{0,30}(?:file\s+)?size\s+exceed(?:s|ed)?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:allowed\s+)?(?:file\s+)?(?:size|limit)|(?:image|video|file|media|asset|attachment)s?\s+(?:size\s+)?exceed(?:s|ed)?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:allowed\s+)?(?:file\s+)?(?:size|limit)|exceed(?:s|ed)?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:file\s+)?size|file\s+size\s+(?:limit|exceeded|too\s+large)|数据过大|内容过大|体积过大|大小超过|大小超出|体积超限|文件过大|图片过大|图片太大|文件太大/i;
// ACT: 中文“超过/超出”本身不证明是体积（也可能是数量、时长、分辨率）；只有同时带大小/体积语义或明确容量单位时才按文件过大处理。
const fileTooLargeSubjectPattern = /(?:文件|图片|图像|参考图|参考图片|参考视频|参考音频|参考媒体|素材|附件|请求体|请求内容|数据|内容|体积|文件大小|图片大小).{0,24}(?:过大|太大|超出|超过|超限|大于上限)|(?:大小|体积).{0,8}(?:超过|超出|超限|过大)|(?:超过|超出).{0,12}(?:大小上限|体积上限|最大体积|文件上限)|(?:最大|上限).{0,12}(?:MB|MiB|KB|GB|字节)|(?:MB|MiB|KB|GB).{0,8}(?:上限|限制)/i;
const fileSizeUnitPattern = /\d+(?:\.\d+)?\s*(?:MB|MiB|KB|KiB|GB|GiB|bytes?|字节)\b/i;
const sizeMentionPattern = /(?:文件大小|图片大小|大小限制|大小上限|大小超过|大小超出|体积上限|最大体积|体积|文件过大|图片过大|数据过大|内容过大)/i;

/**
 * 体积错误的用户可见下一步：本地预校验已知文件、实际大小与上限时原样点名，
 * 供应商侧只给通用处理建议，原始报文保留在技术详情，不整段回显。
 */
function fileTooLargeHint(text: string) {
  const safe = (value: string) => value.replace(/[<>]/g, "").trim().slice(0, 160);
  const withActual = /(?:参考文件|参考图片|参考视频|参考音频|文件)\s+(\S+)\s+为\s+([\d.]+\s*(?:MB|MiB|KB|GB))\s*[，,]\s*超过\s*([\d.]+\s*(?:MB|MiB|KB|GB))\s*上限/.exec(text);
  if (withActual) {
    return `参考文件 ${safe(withActual[1]!)} 大小为 ${withActual[2]}，超过 ${withActual[3]} 上限：请压缩或缩小该文件后重新生成，不要改提示词或删除无关参数，也不要原样重试。`;
  }
  const exceeded = /(?:参考文件|参考图片|参考视频|参考音频|文件)\s+(\S+)\s*(?:超过|超出)\s*([\d.]+\s*(?:MB|MiB|KB|GB))(?:\s*上限)?/.exec(text);
  if (exceeded) {
    return `参考文件 ${safe(exceeded[1]!)} 超过 ${exceeded[2]} 上限：请压缩或缩小该文件后重新生成，不要改提示词或删除无关参数，也不要原样重试。`;
  }
  const localLimit = /(?:单张参考图|参考图|参考媒体|图片|视频|文件)\s*不能超过\s*([\d.]+\s*(?:MB|MiB|KB|GB))/.exec(text);
  if (localLimit) {
    return `参考文件超过 ${localLimit[1]} 上限：请压缩或缩小具体文件（或减少参考数量）后重新生成，不要改提示词或删除无关参数，也不要原样重试。`;
  }
  return "文件体积超过上限（HTTP 400/413），服务未接受本次请求：请压缩或缩小具体文件（参考媒体可减少参考数量）后重试，不要改提示词或删除无关参数，也不要原样重试。";
}

function businessErrorAdvice(text: string, reason: string): NodeErrorAdvice | undefined {
  if (autoModeOffPattern.test(text)) {
    return {
      kind: "autoModeOff", reason, retryable: false,
      hint: "自动模式已关闭或旧自动授权已作废：制作记录已保留，本批没有提交付费任务；需要时请手动继续，或重新开启自动模式。",
    };
  }
  if (authorizationChangedPattern.test(text)) {
    return {
      kind: "authorizationChanged", reason, retryable: false,
      hint: "本次自动授权已失效或已换代：旧授权作废，本批没有提交付费任务；请重新确认授权后再继续，不要原样重放旧动作。",
    };
  }
  if (/(制作已持久停止|用户已停止|已停止本轮制作|停止制作|userStop)/i.test(text)) {
    return {
      kind: "userStopped", reason, retryable: false,
      hint: "你已停止本轮制作：不会自动继续或新增付费提交；需要时请直接发送新的消息说明接下来要做的内容。",
    };
  }
  if (referenceIdentityConflictPattern.test(text)) {
    return {
      kind: "referenceIdentityConflict", reason, retryable: false,
      hint: "参考图身份冲突：同一素材槽位不能同时绑定两个人物或主体；请先修正素材绑定关系，再从对应角色锚点重新生成，不要重复提交。",
    };
  }
  if (contentVersionQuotaPattern.test(text)) {
    return {
      kind: "contentVersionQuota", reason, retryable: false,
      hint: "素材版本名额已满：请直接使用该槽当前最佳或已采用版本并保留差距，不要继续重试；确需新版本时请新建制作。",
    };
  }
  if (productionQuotaPattern.test(text)) {
    return {
      kind: "productionQuota", reason, retryable: false,
      hint: "本次制作的提交额度或次数限制已触发：没有提交付费任务，也不会自动重试；请先核对已用额度与已有任务，确需继续时由用户明确确认或新建制作。",
    };
  }
  if (pendingUserInputPattern.test(text)) {
    return {
      kind: "pendingUserInput", reason, retryable: false,
      hint: "检测到尚未处理的新输入：本次没有提交；请先读取并按最新输入核对计划，再决定是否继续。",
    };
  }
  if (exportBlockedPattern.test(text)) {
    return {
      kind: "exportBlocked", reason, retryable: false,
      hint: "本次导出被阻止：请按提示修正导出参数或补齐前置条件后再导出；本次没有重新付费生成。",
    };
  }
  if (runtimeStateChangedPattern.test(text)) {
    return {
      kind: "runtimeStateChanged", reason, retryable: false,
      hint: "运行状态或执行端已变化：本次没有执行写入、付费或导出；请先核对当前画布与制作记录，再按最新状态重新继续。",
    };
  }
  if (orderStateUnknownPattern.test(text)) {
    return {
      kind: "orderStatusUnknown", reason, retryable: false,
      hint: "订单状态未知：只按任务中心与供应商后台对账，不要重新提交同一订单。",
    };
  }
  return undefined;
}

// ACT: 业务前置条件/状态冲突的兜底识别：这些错误常带“供应商/接口/额度”字样，但都不是可重试的供应商瞬时故障，
// 必须在供应商兜底之前拦下；只认明确的阻断/拒绝/状态词，不把普通“任务失败/生成失败”吞成业务阻断。
const businessBlockedPattern = /(?:已阻断|未注册|已打开|请先关闭|关闭后再|请先停止|不符|已阻止|已拒绝|已停止|已被停止|已作废|已失效|已关闭|已结束|已变化|正在停止|禁止|不得|不允许|不支持|只能|只允许|只支持|仅支持|必须为|须为|没有可用|不可用|未登记版本化|未写任何|不会静默采用|已损坏|损坏|不兼容|不一致|不匹配|不属于|冲突|已满|已用满|已用完|超过|超出|上限|缺少|不存在|当前状态为|已结算|已收尾|已归档|已进入|不能|无法唯一|无法确认|无法读取|无法核对|无法校验|无法抽取|无法反查|无法确定|无法完成|无法证明|无法解析|无法找到|无法保证|无法恢复|无法写入|无法保存|未指定|未声明|未登记|未授权|未处理|未通过|未找到|未提交|未发出|未核对|未结算|未创建|未执行|未导出|未包含|未提供|尚未|还未|已被(?:放弃|淘汰|取代|占用|预留|选择|采用|结算|收尾|归档)|未被(?:采用|授权)|未采用|没有找到|没有记录|没有归属|没有可用|没有可读|没有可交付|没有提交|没有执行|没有导出|没有创建|没有调用|已被.*占用|被.*占用|已存在|已有.*(?:结论|记录|结果)|已提交过|已经提交过|已用于|尚未装配|不满足|未满足)/i;

export function describeNodeError(message: string, meta?: NodeErrorMeta): NodeErrorAdvice {
  const reason = extractNodeErrorReason(message) || message.trim();
  const base = reason || message;
  const structuredCode = typeof meta?.code === "string" ? meta.code.trim() : "";
  const text = structuredCode ? `${base} ${structuredCode}` : base;
  const status = typeof meta?.status === "number" && meta.status >= 100 && meta.status <= 599 ? meta.status : httpStatusFromText(text);
  const structuredName = typeof meta?.name === "string" ? meta.name : "";

  // ACT: 结构化取消/中断先于文案判断：SDK 的 AbortError 文案可能是任意语言或空字符串。
  if (structuredName === "AbortError" || /^(?:ABORT_ERR|CANCELLED|CANCELED|ABORTED)$/i.test(structuredCode)) {
    return { kind: "cancelled", reason, hint: "操作已取消；需要继续时重新发起。", retryable: false };
  }

  const business = businessErrorAdvice(text, reason);
  if (business) return business;

  // ACT: 本地等待模型响应超时，超时前请求可能已发出；保留状态核对提示，不提供一键重试。
  if (matches(text, /模型连续\s*\d+\s*(?:秒|分钟)未返回有效内容/)) {
    return {
      kind: "timeout",
      reason,
      hint: "等待模型响应超时；本轮请求可能已发出并仍在执行，请先核对任务中心是否已有对应任务或产物，确认未提交后再决定是否继续或切换模型，不要直接原样重发。",
      retryable: false,
    };
  }

  if (matches(text, /(?:请求|任务|生成|操作)?已(?:被)?取消|用户取消|cancelled|canceled|aborted|取消生成/i)
    && !/不能取消|无法取消/.test(text)) {
    return { kind: "cancelled", reason, hint: "操作已取消；需要继续时重新发起。", retryable: false };
  }

  if (matches(text, /内容安全|内容审核|违规|敏感|不合规|content[_ -]?(?:reject|policy|filter)|moderation|sensitive|safety|datainspection|inappropriate/i)) {
    return {
      kind: "contentRejected",
      reason,
      hint: "提示词或参考素材触发内容安全策略，请改写敏感描述、去掉真实品牌或人名后重试；原样重试不会成功。",
      retryable: false,
    };
  }

  // 安全策略必须先于供应商鉴权判定：本机/内网下载地址可能同时带有“权限/拒绝访问”字样，
  // 但它与 API Key、模型权限和额度无关。地址本身不是安全结论，只有明确安全策略或下载/读取拦截语境才命中；
  // `ECONNREFUSED 127.0.0.1:11434` 这类本机模型连接失败按网络错误重试。
  if (explicitSecurityPattern.test(text) || (addressSafetyPattern.test(text) && addressBlockPattern.test(text))) {
    return {
      kind: "security",
      reason,
      hint: "服务端安全策略拦截了供应商返回的地址（例如本机、内网或特殊网络地址），与 API Key、模型权限和账户额度无关。请改用公网可访问的产物地址或工作区内的产物文件；原样重试不会成功。",
      retryable: false,
    };
  }

  // ACT: 402（余额/额度不足）先于 429 判定：部分供应商把额度耗尽放在 HTTP 429 + insufficient_quota，
  // 但它不是可退避的限流，必须提示充值/调整额度而不是稍后重试。
  if (status === 402 || providerQuotaPattern.test(text)) {
    return {
      kind: "providerQuota",
      reason,
      hint: "供应商账户余额或额度不足（HTTP 402 或 insufficient_quota），本次请求未受理、未计费：请充值或调整额度后手动重试，不要原样重试。",
      retryable: false,
    };
  }

  // ACT: 429 由媒体任务层按退避策略自动重试（见 utils/media/tasks.ts），文案必须与事实一致；
  // 重试耗尽后仍可稍后手动重试，不再宣称“不会自动重试”。
  if (status === 429 || rateLimitedPattern.test(text)) {
    return {
      kind: "rateLimited",
      reason,
      hint: "供应商限流（HTTP 429）：本次未受理、不计费，服务端已按 Retry-After 退避自动重试；仍失败请稍等冷却后再手动重试或降低并发。",
      retryable: true,
    };
  }

  // ACT: 403/400 的 model_unavailable 是模型/能力不可用，不是 API Key 错误，也不是参考素材或参数问题；
  // 必须先于通用 403 鉴权判定，避免把“该换模型”说成“核对密钥/额度”。
  if (matches(text, modelUnavailablePattern)) {
    return {
      kind: "modelUnavailable",
      reason,
      hint: "供应商提示模型或能力不可用（如 HTTP 403 model_unavailable）：当前所选模型不存在、未开通或当前账号无权使用。请改用实际可用的模型后重新生成，不要原样重试，也不要删参考或降规格来绕过；同批依赖该模型的其他行已停止提交。",
      retryable: false,
    };
  }

  if (status === 401 || status === 403 || matches(text, /API[\s_-]?Key|apiKey|鉴权|认证失败|密钥(?:无效|缺失)|未配置.{0,8}key|模型权限|无权访问|未授权|unauthorized|forbidden|authentication|invalid\s+api[\s_-]?key|HTTP\s*40[13]/i)) {
    return {
      kind: "providerAuth",
      reason,
      hint: "供应商鉴权失败（HTTP 401/403）：API Key 缺失、无效或当前账号无权访问；请检查供应商配置与模型权限后再手动重试，原样重试不会成功。",
      retryable: false,
    };
  }

  // ACT: 媒体任务层把 408/409 视为“可能已受理”，它们是结果不明而不是明确拒绝；
  // 既不能按可安全重试处理，也不能归成参数契约错误，必须引导先核对再决定是否重提。
  if (status === 409 || matches(text, /请求冲突|资源冲突|幂等冲突|提交冲突/i)) {
    return {
      kind: "orderStatusUnknown",
      reason,
      hint: "请求冲突，或供应商结果可能已受理（HTTP 409）：不要直接重试，先到任务中心或制作详情核对是否已有对应任务/产物；确认没有提交记录后再重新发起，不要重复提交。",
      retryable: false,
    };
  }
  if (status === 408) {
    return {
      kind: "orderStatusUnknown",
      reason,
      hint: "供应商请求超时（HTTP 408），任务可能已受理并计费：不要直接重试；请先到任务中心核对是否已有对应任务或产物，确认未受理后再重新发起。",
      retryable: false,
    };
  }

  if (structuredName === "TimeoutError" || matches(text, /超时|timed?\s*out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT/i)) {
    return {
      kind: "timeout",
      reason,
      hint: "等待供应商结果超时，可以稍后重试；连续超时请缩短时长、降低分辨率或减少参考素材。",
      retryable: true,
    };
  }

  // ACT: 浏览器网络失败文案在 rawTechnicalError 里还包含 failed to fetch / load failed，这里必须同样按网络重试，不能落到未知兜底。
  if (matches(text, /网络|failed\s+to\s+fetch|load\s+failed|fetch\s+failed|network|socket\s+hang\s+up|ECONN\w*|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_SOCKET|connection\s+(?:refused|reset|closed)|连接(?:已)?关闭|无法访问|无法连接|不能连接|连接失败|连接被拒绝|拒绝连接|代理|证书/i)) {
    return {
      kind: "network",
      reason,
      hint: "网络或供应商连接异常，可以稍后重试；连续失败请检查本机网络、代理与证书。",
      retryable: true,
    };
  }

  // ACT: 425 是供应商要求稍后再发（本次未处理），与 5xx 瞬时故障分开给建议。
  if (status === 425) {
    return {
      kind: "provider",
      reason,
      hint: "供应商要求稍后再发请求（HTTP 425 Too Early），本次未处理；请短暂等待后重试。",
      retryable: true,
    };
  }

  // ACT: 5xx 属于瞬时供应商故障，保留重试；即使文案是 “500 Internal Server Error” 也不能归为不可重试的内部错误。
  if (status !== undefined && status >= 500) {
    return {
      kind: "provider",
      reason,
      hint: "供应商处理失败，可以稍后重试；持续失败请检查供应商状态与配置。",
      retryable: true,
    };
  }

  if (matches(text, /internal\s+(?:server\s+)?error|内部错误|服务端内部|服务器内部|内部异常|unexpected\s+error|assertion|panic/i)) {
    return {
      kind: "internal",
      reason,
      hint: "这是程序内部错误，原样重试通常无效；请保留诊断详情并反馈问题。",
      retryable: false,
    };
  }

  // ACT: 413 与“文件过大”是体积原因，不是图片格式或参数错误；已知本地文件/大小/上限时在提示里点名，
  // 不套用改参数、改提示词或删参考的泛化建议。
  const hasSizeEvidence = fileSizeUnitPattern.test(text) || sizeMentionPattern.test(text);
  const fileTooLarge = status === 413
    || fileTooLargePattern.test(text)
    || (fileTooLargeSubjectPattern.test(text) && hasSizeEvidence);
  if (fileTooLarge) {
    return {
      kind: "fileTooLarge",
      reason,
      hint: fileTooLargeHint(text),
      retryable: false,
    };
  }

  // ACT: 本地存储错误的文案（权限不足/拒绝访问/写入失败）放在供应商 4xx 判定之后，
  // 避免把供应商 401/403 的“拒绝访问/权限不足”误判为磁盘或数据库故障。
  if (matches(text, /ENOSPC|EACCES|EPERM|EROFS|EMFILE|ENFILE|磁盘|存储(?:空间|不可写|失败)?|写入失败|保存失败|只读文件系统|权限不足|不允许访问|禁止访问|拒绝访问|访问被拒绝|permission\s+denied|no\s+space\s+left|read-only\s+file\s+system|sqlite_(?:busy|full|readonly|corrupt)|database\s+is\s+locked/i)) {
    return {
      kind: "storage",
      reason,
      hint: "本地存储读写失败，请检查磁盘空间、工作区权限或数据库占用情况；原样重试不会成功。",
      retryable: false,
    };
  }

  // ACT: 其余 4xx 是确定性请求/契约错误（如 400/404/422），不进入可重试分支。
  if ((status !== undefined && status >= 400 && status < 500) || structuredName === "ZodError"
    || matches(text, validationContractPrefixPattern) || matches(text, requestStructurePattern)
    || matches(text, /契约|协议(?:不|错误|不匹配)|响应格式|返回格式|数据格式|格式(?:不正确|错误|不符合)|结构无效|schema|zod(?:error)?|字段(?:缺失|无效)|缺少.{0,8}字段|参数(?:错误|无效|不合法)|非法参数|无效参数|模型不存在|不存在该模型|model.{0,12}not\s+found|unknown\s+(?:model|field|parameter|argument|option|enum|property|method|action|tool|provider|api|request|route|endpoint)\b|unrecognized\s+(?:field|model|parameter|option)|不支持(?:的|该|此|参数|模型|格式|协议)|必须|不能为空|请输入|请选择|请移除|超出|invalid\s+(?:argument|parameter|request)|unexpected\s+response|本次创作已锁定|已锁定的(?:比例|分辨率|时长)/i)) {
    return {
      kind: "contract",
      reason,
      hint: contractHint,
      retryable: false,
    };
  }

  // ACT: 通用业务前置条件兜底必须早于“供应商”兜底：含“未发往供应商/请更新供应商适配/供应商不能导入”的阻断
  // 都不是供应商瞬时失败，不能给出可重试建议。
  if (businessBlockedPattern.test(text)) {
    return {
      kind: "businessBlocked",
      reason,
      retryable: false,
      hint: "当前操作被业务前置条件阻止：本次没有提交付费任务，也不会自动重试；请按提示核对已有制作记录、任务状态与授权，修正后再继续。",
    };
  }

  if (matches(text, /供应商|provider|平台|接口|服务(?:暂时)?不可用|HTTP\s*5\d\d|调用频繁|rate.?limit|too\s+many\s+requests/i)) {
    return {
      kind: "provider",
      reason,
      hint: "供应商处理失败，可以稍后重试；持续失败请检查供应商状态与配置。",
      retryable: true,
    };
  }

  // ACT: 真正未归类的失败默认不提供“重试这一轮”，也不引导原样重试；先看技术详情并核对是否已提交，再由用户决定是否重新发起。
  return {
    kind: "unknown",
    reason,
    hint: "原因暂未归类；请先查看技术详情并核对是否已有提交记录，确认未提交后再由你决定是否重新发起；不要直接原样重复提交。",
    retryable: false,
  };
}

const rawTechnicalError = /failed to fetch|network\s*error|networkerror|fetch failed|load failed|timeout|timed?\s*out|超时|econn\w*|enotfound|eai_again|enetunreach|ehostunreach|socket hang up|HTTP\s*[45]\d\d|status\s*(?:code\s*)?[45]\d\d/i;

/**
 * 用户可见的错误文案：服务端已给出的业务提示优先；网络、超时、HTTP 状态等原始技术文本
 * 不直接展示，统一换成可执行说明；没有任何可用文本时使用调用方的兜底文案。
 */
export function userFacingErrorMessage(error: unknown, fallback: string): string {
  const serverMessage = (error as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  const raw = (typeof serverMessage === "string" && serverMessage.trim())
    || (error instanceof Error && error.message.trim())
    || (typeof error === "string" && error.trim())
    || "";
  if (!raw) return fallback;
  const advice = describeNodeError(raw);
  if (rawTechnicalError.test(raw) || httpStatusFromText(raw) !== undefined || businessFailureKinds.has(advice.kind)) {
    return advice.retryable ? "网络或服务暂时不可用，请稍后重试" : advice.hint;
  }
  return raw;
}
