import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { languageProviders } from "@easyvideogen/providers";
import { getSupportedThinkingLevels, type Context, type KnownApi, type Model, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import { thinkingLevels, type ThinkingLevel } from "@/lib/modelReasoning";
import { z } from "zod";
import conf from "@/utils/conf";
import { t } from "@/lib/i18n";
import { readReference } from "@/utils/media/generation";
import { findModelContextLimits } from "@/utils/ai/modelContextLimits";
import { createFileTransport, getUnsupportedFileText, type FileProvider } from "@/utils/ai/files";
import { getRequestFiles } from "@/utils/ai/requestFiles";
import { readFile, stat } from "@easyvideogen/file";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { getReadableFileMimeType } from "@/lib/documentFormats";
import { readDocument } from "@/utils/documents";

export { fetchProviderModels } from "@/utils/ai/models";
export { refreshProviderModelsAfterSave } from "@/utils/ai/providerRefresh";

export const reasoningEffortsSchema = z.union([
  z.literal(false),
  z.partialRecord(z.enum(thinkingLevels), z.string().min(1).refine(value => value.trim() === value, "接口值不能包含首尾空白").nullable())
    .refine(value => Object.entries(value).every(([level, wire]) => level === "off" || typeof wire === "string"), "仅关闭档位可省略接口值")
    // ACT: 只声明 off 也合法，前提是给出显式接口值（如 { off: "none" }）：部分端点带工具时要求 reasoning_effort 明确为 none，
    // 不传会被按模型默认档拒绝。没有显式值时仍要求至少一个可开启的档位，避免声明成永远关不掉的模型。
    .refine(value => Object.keys(value).some(level => level !== "off") || typeof value.off === "string", "请至少声明一个推理档位，或为 off 指定接口值"),
]);

export const providerSchema = z.object({
  apiUrl: z.url({ protocol: /^https?$/ }),
  apiKey: z.string(),
  protocol: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
  maxRequestImageBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  maxRequestBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  models: z.array(z.object({
    id: z.string(), label: z.string(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    reasoningEfforts: reasoningEffortsSchema.optional(),
    imageInput: z.enum(["supported", "unsupported"]).optional(),
  })),
});

const builtinModels: Model<KnownApi>[] = getBuiltinProviders().flatMap(provider => getBuiltinModels(provider));

function bareModelId(id: string) {
  return id.slice(id.lastIndexOf("/") + 1);
}

// ACT: 目录匹配的通用规则，不含任何一家供应商的命名习惯：先按完整 ID 精确匹配，没有命中再按
// 去掉厂商前缀的最后一段匹配 —— 目录里 795/1354 条本身带前缀，中转站两种写法都常见。
// 不按协议过滤：同一模型在目录里往往只有单一协议的条目（如 Claude 只有 anthropic-messages），
// 按协议过滤会让中转站以 openai 协议暴露的 Claude/Gemini 精确匹配落空，再误落到聚合器的
// 通用 bare 条目上。档位是模型属性可跨协议复用；端点方言 compat 由调用方限定 base 的协议。
// 上限是只剥离最后一个 "/"（多级前缀 a/b/c 按 c 匹配）；命中多条时由调用方要求逐项一致。
function findCatalogModels(modelId: string) {
  const exact = builtinModels.filter(item => item.id === modelId);
  return exact.length ? exact : builtinModels.filter(item => bareModelId(item.id) === bareModelId(modelId));
}

// ACT: 只有 OpenAI 官方与 Azure OpenAI 认识 developer 角色，其余 OpenAI 兼容端点只接受 system。
// models.dev 的 235 个 provider 里 196 个走 @ai-sdk/openai-compatible，未知端点一律按兼容处理：
// 默认值必须选所有厂家都认的写法，专有特性只在域名确凿时启用。
// 升级路径：接入 models.dev 后改用 provider 的 npm 字段判定，见 utils/ai/modelContextLimits.ts 同类硬编码表。
const developerRoleHosts = [
  /^(?:[\w-]+\.)?api\.openai\.com$/i,
  // 含 Azure 政府云（azure.us）与世纪互联（azure.cn）。漏判的代价只是退回 system，OpenAI 官方照收；
  // 误判才会 400，所以宁缺毋滥 —— 通用认知服务端点 api.cognitive.microsoft.com 不承载 Chat，不加。
  /\.(?:openai|cognitiveservices)\.azure\.(?:com|us|cn)$/i,
];

function endpointSupportsDeveloperRole(apiUrl: string) {
  try { return developerRoleHosts.some(pattern => pattern.test(new URL(apiUrl).hostname)); }
  catch { return false; }
}

type ReasoningFallback = "off" | "none";
type ReasoningFallbackEntry = { mode: ReasoningFallback; expires: number };
// ACT: 端点拒绝思考参数时只做进程内回退，保留用户显式配置；键包含端点、协议与当前档位，
// 配置或端点变化后自动失效；回退本身也有 TTL，避免一次瞬时错误永久关闭思考。
const reasoningFallbackTtlMs = 10 * 60_000;
const reasoningFallbacks = new Map<string, ReasoningFallbackEntry>();
function reasoningFallbackKey(providerId: string, modelId: string, protocol: string, apiUrl: string, efforts: unknown) {
  const effortKey = efforts === false
    ? false
    : efforts && typeof efforts === "object"
      ? Object.entries(efforts as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right))
      : null;
  return JSON.stringify([providerId, modelId, protocol, apiUrl, effortKey]);
}
function getReasoningFallback(key: string) {
  const entry = reasoningFallbacks.get(key);
  if (!entry) return undefined;
  if (entry.expires <= Date.now()) { reasoningFallbacks.delete(key); return undefined; }
  return entry.mode;
}
function setReasoningFallback(key: string, mode: ReasoningFallback) {
  reasoningFallbacks.set(key, { mode, expires: Date.now() + reasoningFallbackTtlMs });
}

export function getModelReasoning(providerId: string, model: z.infer<typeof providerSchema>["models"][number], protocol: string, apiUrl: string) {
  const matches = findCatalogModels(model.id);
  // ACT: compat 是端点方言，只从 provider 与协议都精确命中的 base 条目继承；档位是模型属性，跨协议条目参与一致性投票。
  const base = matches.find(item => item.api === protocol && item.provider.toLowerCase() === providerId.toLowerCase());
  const candidates = base ? [base] : matches;
  const efforts = model.reasoningEfforts;
  const supported = candidates.map(item => item.reasoning ? getSupportedThinkingLevels(item) : []);
  const wireValue = (item: Model<KnownApi>, level: ThinkingLevel) => item.thinkingLevelMap?.[level] ?? (level === "off" ? undefined : level);
  // ACT: 目录命中多条时仅继承共同支持且接口值一致的档位，不一致就不给，不猜别名或取能力全集。
  // 目录未知且用户未显式配置时使用保守请求，不主动猜端点可能不支持的思考参数。
  const inheritedLevels: ThinkingLevel[] = candidates.length
    ? thinkingLevels.filter(level => candidates.every((item, index) => supported[index]!.includes(level)
      && wireValue(item, level) === wireValue(candidates[0]!, level)))
    : [];
  const reasoningLevels = efforts === false ? [] : efforts
    ? thinkingLevels.filter(level => Object.hasOwn(efforts, level))
    : inheritedLevels;
  // ACT: 显式配置与目录继承都尊重原配置；端点拒绝时只在进程内回退，不擅自改写配置。
  const reasoningGuessed = false;
  const reasoning = reasoningLevels.length > 0;
  const thinkingLevelMap: ThinkingLevelMap = {};
  for (const level of thinkingLevels) {
    if (!reasoningLevels.includes(level)) { thinkingLevelMap[level] = null; continue; }
    const wire = efforts ? efforts[level] : candidates[0] ? wireValue(candidates[0], level) : level;
    if (wire != null) thinkingLevelMap[level] = wire;
  }
  // ACT: 显式接口值声明使用 Anthropic effort 协议，避免 SDK 将映射值改为 token 预算。
  // compat 一直只从 base（provider 与协议精确命中）继承，跨 provider、跨协议的 candidates 从不参与：
  // 档位和接口值映射是模型属性，可以跨端点复用；compat 里的 thinkingFormat、maxTokensField 等
  // 是端点方言，套到别的中转站上等于用一个猜测换另一个猜测。
  // supportsDeveloperRole 必须显式写入：Pi 的 detectCompat 对未知端点是黑名单制
  // （openai-completions.js 只列了 nvidia/cerebras/xai/together 等十余家），中转站不在名单里就默认
  // true，于是 model.reasoning && compat.supportsDeveloperRole 成立，首条消息发出 developer 角色。
  // Anthropic 的 system 是独立字段，没有这个开关。
  const developerRole = protocol === "anthropic-messages" ? {} : { supportsDeveloperRole: endpointSupportsDeveloperRole(apiUrl) };
  const compat = {
    ...base?.compat,
    ...developerRole,
    ...(protocol === "anthropic-messages" && efforts ? { forceAdaptiveThinking: true, supportsMidConvoEffort: false } : {}),
  };
  const fallback = getReasoningFallback(reasoningFallbackKey(providerId, model.id, protocol, apiUrl, efforts));
  if (fallback === "off") {
    return {
      reasoning: false, reasoningLevels: [], reasoningGuessed: false, compat,
      thinkingLevelMap: Object.fromEntries(thinkingLevels.map(level => [level, null])) as ThinkingLevelMap,
    };
  }
  if (fallback === "none") {
    return {
      reasoning: true, reasoningLevels: ["off"] as ThinkingLevel[], reasoningGuessed: false, compat,
      thinkingLevelMap: Object.fromEntries(thinkingLevels.map(level => [level, level === "off" ? "none" : null])) as ThinkingLevelMap,
    };
  }
  return { reasoning, thinkingLevelMap, reasoningLevels, reasoningGuessed, compat };
}

// ACT: 中转站平台级 max_tokens 硬上限。部分中转平台对 max_tokens 有独立于模型的平台级上限，
// 超过即返回 max_tokens_exceeded 400（如 AIOS Cloud 对所有模型限 32768）。硬编码表/目录返回的是
// 厂商官方上限（如 gpt-5.6-sol 的 128000），对中转站偏大，必须按平台实际能力收敛，否则请求直接被
// 平台拒绝。该上限低于硬编码表/目录，但高于用户在供应商配置里显式填写的值（见 getModelLimits）。
const platformMaxTokensCaps: { host: RegExp; maxTokens: number }[] = [
  { host: /(?:^|\.)aios\.cloud$/i, maxTokens: 32768 },
];

function platformMaxTokensCap(apiUrl: string | undefined) {
  if (!apiUrl) return undefined;
  try { return platformMaxTokensCaps.find(cap => cap.host.test(new URL(apiUrl).hostname))?.maxTokens; }
  catch { return undefined; }
}

export function getModelLimits(providerId: string, model: z.infer<typeof providerSchema>["models"][number], apiUrl?: string) {
  // ACT: 优先级 = 用户显式配置 > 平台级上限 > 硬编码表 > 内置目录 > 保守默认（窗口 262144 / 输出 32768），
  // 逐字段生效。目录层先找 provider 精确命中（不区分大小写）；中转站的 providerId 基本不会等于内置厂商名，
  // 未命中时回退"同 ID 全部候选条目数值逐项一致才采用"，不一致就不猜。只认精确命中会让目录层
  // 对中转站整体失效，把 gpt-4-turbo（128000/4096）这类模型的窗口和输出上限放大到默认值，
  // max_tokens 超过模型真实上限时上游直接 400。
  // 硬编码表按型号名匹配、允许任意厂商前缀，记录的是厂商官方上限，对中转站可能偏大（有站把
  // 1M 上下文的模型限到 220K 输入，且端点不通过 /models 上报）；这种偏差只能由用户填准确值
  // 覆盖，所以用户配置排最前。
  const limits = findModelContextLimits(model.id);
  const matches = findCatalogModels(model.id);
  const catalog = matches.find(item => item.provider.toLowerCase() === providerId.toLowerCase());
  const consistent = (pick: (item: Model<KnownApi>) => number) => {
    const values = matches.map(pick);
    return values.length && values.every(value => value === values[0]) ? values[0] : undefined;
  };
  const contextWindow = model.contextWindow ?? limits?.contextWindow ?? catalog?.contextWindow ?? consistent(item => item.contextWindow) ?? 262144;
  // ACT: 输出上限不得超过窗口：用户只填其中一项时，另一项来自表或目录，可能组合出超限值。
  const maxTokens = Math.min(model.maxOutputTokens ?? limits?.maxTokens ?? catalog?.maxTokens ?? consistent(item => item.maxTokens) ?? 32768, contextWindow, platformMaxTokensCap(apiUrl) ?? Number.MAX_SAFE_INTEGER);
  return { contextWindow, maxTokens };
}

export type ModelImageInput = "supported" | "unsupported" | "unknown";

/**
 * 模型图片输入能力：用户显式配置优先于 SDK 目录；未配置时只认目录声明，未知模型不猜。
 * 文本模型返回 unsupported；自动判断且目录未命中返回 unknown，由调用方给出明确的不确定提示。
 */
export function getModelImageInput(providerId: string, modelId: string): ModelImageInput {
  const providers = conf.get("settings", {}).customProviders;
  const provider = Array.isArray(providers)
    ? providers.find(item => item && typeof item === "object" && (item as { id?: unknown }).id === providerId) as { models?: unknown } | undefined
    : undefined;
  const models = Array.isArray(provider?.models) ? provider.models : [];
  const configured = models.find(item => item && typeof item === "object" && (item as { id?: unknown }).id === modelId) as { imageInput?: unknown } | undefined;
  if (configured?.imageInput === "supported" || configured?.imageInput === "unsupported") return configured.imageInput;
  const matches = findCatalogModels(modelId);
  if (!matches.length) return "unknown";
  const base = matches.find(item => item.provider.toLowerCase() === providerId.toLowerCase()) ?? matches[0]!;
  return base.input.includes("image") ? "supported" : "unsupported";
}

export function getConfiguredModel(providerId: string, modelId: string) {
  const providers = conf.get("settings", {}).customProviders;
  const parsed = providerSchema.safeParse(Array.isArray(providers) ? providers.find(item => item?.id === providerId) : undefined);
  if (!parsed.success) throw Object.assign(new Error("请先在设置中配置模型供应商"), { status: 400 });
  const provider = parsed.data;
  const model = provider.models.find(item => item.id === modelId);
  if (!model) throw Object.assign(new Error("所选模型不存在，请重新选择"), { status: 400 });
  const baseUrl = new URL(provider.apiUrl);
  if (baseUrl.pathname === "/") baseUrl.pathname = "/v1";
  const limits = getModelLimits(providerId, model, provider.apiUrl);
  return { provider, model: { ...model, ...getModelReasoning(providerId, model, provider.protocol, provider.apiUrl), contextWindow: limits.contextWindow, maxOutputTokens: limits.maxTokens }, baseUrl: baseUrl.href.replace(/\/+$/, "") };
}

// ACT: 端点明确拒绝思考参数时做进程内回退（off 或带工具时的 none），不写 customProviders。
// 返回可操作错误：告诉用户应修改哪个模型的 reasoningEfforts（false 或 off:"none"），由用户确认后自行改配置。
// 错误特征是启发式：必须出现思考参数名本身（reasoning_effort / budget_tokens / enable_thinking /
// 引号或路径形式的 thinking / developer 角色），或 "unsupported" 与 reasoning/thinking 在 80 字符内共现；
// 裸词 thinking、单独的 unsupported parameter 都不算，避免参数互斥类 400 和散文式服务端错误被误判。
// 已知上限：静默忽略未知参数的端点检测不到；本次请求已经失败，回退只对重发和后续会话生效。
const reasoningRejectionPattern = /reasoning[_.]effort|budget_tokens|enable_thinking|thinking[_:]|thinking\.\w|["'`]thinking["'`]|developer (?:role|message)|role ["'`]?developer|unsupported[^\n]{0,80}(?:reasoning|thinking)|(?:reasoning|thinking)[^\n]{0,80}unsupported/i;

export function maybeDowngradeReasoning(providerId: string | undefined, modelId: string | undefined, errorText: string): string | undefined {
  if (!providerId || !modelId || !reasoningRejectionPattern.test(errorText)) return undefined;
  try {
    const configured = getConfiguredModel(providerId, modelId);
    const fallbackKey = reasoningFallbackKey(providerId, modelId, configured.provider.protocol, configured.provider.apiUrl, configured.model.reasoningEfforts);
    const toolsConflict = /function tools with reasoning_effort are not supported/i.test(errorText);
    if (toolsConflict) {
      // ACT: 只有 chat 方言有这条工具互斥规则；responses 不传思考字段即可。
      if (configured.provider.protocol !== "openai-completions") return undefined;
      setReasoningFallback(fallbackKey, "none");
      return t`该端点带工具调用时要求 reasoning_effort 为 none。已在本进程内按 none 临时重试，未修改供应商配置。如需永久生效，请把模型 ${modelId} 的 reasoningEfforts 中 off 设为 "none"。请重新发送。原始错误：${errorText}`;
    }
    setReasoningFallback(fallbackKey, "off");
    return t`该端点不接受当前思考参数。已在本进程内临时关闭模型 ${modelId} 的思考，未修改供应商配置。如需永久生效，请把该模型的 reasoningEfforts 设为 false，或调整对应档位的接口值。请重新发送。原始错误：${errorText}`;
  // ACT: 降级是尽力而为的自愈动作，任何一步失败都退回原始错误，不吞掉真正的请求失败。
  } catch { return undefined; }
}

// ACT: 内置供应商的 apiKey 规则决定是否需要密钥；未内置的自建供应商按无需密钥处理。
function providerRequiresApiKey(id: string) {
  const builtin = languageProviders.find(item => item.id.toLowerCase() === id.toLowerCase());
  return !!builtin && builtin.rules.some(rule => rule.field === "apiKey");
}

export function listAiModels() {
  const providers = conf.get("settings", {}).customProviders;
  if (!Array.isArray(providers)) return [];
  return providers.flatMap(item => {
    const parsed = providerSchema.extend({ id: z.string().min(1), label: z.string() }).safeParse(item);
    if (!parsed.success) return [];
    const provider = parsed.data;
    // ACT: 与 DeepSeek 模式一致，无密钥时不暴露模型，避免选中后才在生成时报错。
    if (providerRequiresApiKey(provider.id) && !provider.apiKey.trim()) return [];
    return provider.models.filter(model => model.id.trim()).map(model => {
      const limits = getModelLimits(provider.id, model, provider.apiUrl);
      return {
        providerId: provider.id, providerLabel: provider.label, protocol: provider.protocol, modelId: model.id, label: model.label,
        contextWindow: limits.contextWindow, maxOutputTokens: limits.maxTokens,
        reasoningLevels: getModelReasoning(provider.id, model, provider.protocol, provider.apiUrl).reasoningLevels,
        imageInput: getModelImageInput(provider.id, model.id),
      };
    });
  });
}

const aiApis = {
  "openai-completions": openAICompletionsApi(),
  "openai-responses": openAIResponsesApi(),
  "anthropic-messages": anthropicMessagesApi(),
};

export const aiReferenceSchema = z.discriminatedUnion("dataType", [
  z.object({ dataType: z.literal("STRING"), value: z.string().max(1000000) }),
  z.object({ dataType: z.literal("IMAGE"), value: z.object({ url: z.string().min(1).max(4096), mimeType: z.string().startsWith("image/") }) }),
  z.object({ dataType: z.literal("VIDEO"), value: z.object({ url: z.string().min(1).max(4096), mimeType: z.string().startsWith("video/") }) }),
  z.object({ dataType: z.literal("FILE"), value: z.object({ url: z.string().min(1).max(4096), mimeType: z.string().min(1).max(128) }) }),
]);

export async function readAiReferences(
  directory: string | undefined,
  references: z.infer<typeof aiReferenceSchema>[],
  signal?: AbortSignal,
  provider?: FileProvider,
) {
  return Promise.all(references.map(async (item) => {
    signal?.throwIfAborted();
    if (item.dataType === "STRING") return { dataType: item.dataType, value: item.value };
    if (!directory) throw Object.assign(new Error("文件参考需要工作目录"), { status: 400 });
    if (item.dataType === "FILE") {
      if (!getReadableFileMimeType(item.value.url, item.value.mimeType)) throw Object.assign(new Error("不支持此参考文件格式"), { status: 400 });
      const { path } = await resolveWorkspacePath(directory, item.value.url);
      const info = await stat(path);
      if (!info.isFile() || info.size > 100 * 1024 * 1024) throw Object.assign(new Error("参考文档须为不超过 100 MB 的文件"), { status: 400 });
      const content = await readDocument(item.value.url, await readFile(path, { signal }), item.value.mimeType);
      signal?.throwIfAborted();
      return { dataType: "STRING" as const, value: `参考文档：${item.value.url}\n${content.toString("utf8")}` };
    }
    const unsupported = provider && getUnsupportedFileText(provider, { path: item.value.url, mimeType: item.value.mimeType });
    if (unsupported) return { dataType: "STRING" as const, value: unsupported };
    const media = await readReference(directory, { path: item.value.url, mimeType: item.value.mimeType }, item.dataType.toLowerCase(), signal);
    return { dataType: item.dataType, value: `data:${media.mimeType};base64,${media.data}` };
  }));
}

export function referenceContent(protocol: string, prompt: string, references: Awaited<ReturnType<typeof readAiReferences>>, referenceOffset = 0) {
  const textPart = (text: string) => ({ type: protocol === "openai-responses" ? "input_text" : "text", text });
  const content: object[] = [textPart(prompt)];
  references.forEach((item, index) => {
    content.push(textPart(`{{ref ${referenceOffset + index + 1}}}${item.dataType === "STRING" ? `\n${item.value}` : ""}`));
    if (item.dataType === "STRING") return;
    if (protocol === "openai-completions") {
      content.push(item.dataType === "IMAGE"
        ? { type: "image_url", image_url: { url: item.value } }
        : { type: "video_url", video_url: { url: item.value } });
    } else if (protocol === "openai-responses") {
      const extension = item.value.slice(11, item.value.indexOf(";")).replace("quicktime", "mov");
      content.push(item.dataType === "IMAGE"
        ? { type: "input_image", image_url: item.value, detail: "auto" }
        : { type: "input_file", filename: `reference${referenceOffset + index + 1}.${extension}`, file_data: item.value });
    } else {
      const separator = item.value.indexOf(",");
      content.push({
        type: item.dataType === "IMAGE" ? "image" : "document",
        source: { type: "base64", media_type: item.value.slice(5, item.value.indexOf(";")), data: item.value.slice(separator + 1) },
      });
    }
  });
  return content;
}

export function streamAi(
  configured: ReturnType<typeof getConfiguredModel>,
  context: Context,
  signal: AbortSignal,
  references: Awaited<ReturnType<typeof readAiReferences>> = [],
) {
  const { provider, model: configuredModel, baseUrl } = configured;
  const model: Model<typeof provider.protocol> = {
    id: configuredModel.id, name: configuredModel.label, provider: "easyvideogen", api: provider.protocol, baseUrl,
    reasoning: false, input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: configuredModel.contextWindow,
    maxTokens: configuredModel.maxOutputTokens,
  };
  const files = createFileTransport({ ...provider, apiUrl: baseUrl }, { signal });
  return aiApis[provider.protocol].streamSimple(model, context, {
    apiKey: provider.apiKey,
    signal,
    // 此入口没有 AgentSession，仅重试尚未交付响应的请求，已输出的流不能直接拼接重放。
    maxRetries: 3,
    fetch: files.fetch,
    onPayload: async (payload) => {
      let body = payload as Record<string, unknown>;
      if (references.length) {
        const field = provider.protocol === "openai-responses" ? "input" : "messages";
        const messages = body[field] as { role: string; content: unknown }[];
        // ACT: 后续 Anthropic 工具结果也使用 user 角色，附件只补充到最初的输入。
        const firstUser = messages.findIndex(message => message.role === "user");
        const attachmentContent = referenceContent(provider.protocol, "", references).slice(1);
        body = { ...body, [field]: messages.map((message, index) => index === firstUser
          ? { ...message, content: [
            ...(Array.isArray(message.content) ? message.content : referenceContent(provider.protocol, String(message.content ?? ""), [])),
            ...attachmentContent,
          ] }
          : message) };
      }
      await files.prepare(body);
      const imageBytes = getRequestFiles(body).filter(file => file.mimeType.toLowerCase().startsWith("image/")).reduce((sum, file) => sum + file.inlineBytes, 0);
      if (imageBytes > (provider.maxRequestImageBytes ?? 20 * 1024 * 1024)
        || Buffer.byteLength(JSON.stringify(body), "utf8") > (provider.maxRequestBytes ?? 32 * 1024 * 1024)) {
        throw new Error("模型请求超过附件或请求体字节预算，请减少附件或上下文后重试");
      }
      return body;
    },
  });
}
