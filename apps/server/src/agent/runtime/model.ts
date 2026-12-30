import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@/lib/modelReasoning";
import { getConfiguredModel, getModelImageInput } from "@/utils/ai";
import { t } from "@/lib/i18n";

export function getAgentModelConfiguration(providerId: string, modelId: string, thinkingLevel?: ThinkingLevel) {
  const configured = getConfiguredModel(providerId, modelId);
  // ACT: 旧版用 off 保存默认档位；模型未声明关闭能力时按默认处理，显式支持 off 的模型仍可关闭。
  if (thinkingLevel === "off" && !configured.model.reasoningLevels.includes("off")) thinkingLevel = undefined;
  // ACT: 未设置档位时优先中档，其次低档；用户显式选择 max 时按显式值保留。
  // 不取最高档，避免默认把长思考、成本和工具试错放大到最大。
  const usableLevels = configured.model.reasoningLevels.filter(level => level !== "off");
  thinkingLevel ??= usableLevels.includes("medium") ? "medium" : usableLevels.includes("low") ? "low" : usableLevels[0];
  if (thinkingLevel !== undefined && !configured.model.reasoningLevels.includes(thinkingLevel)) {
    throw Object.assign(new Error(t`模型 ${configured.model.label} 不支持推理等级 ${thinkingLevel}`), { status: 400, code: "UNSUPPORTED_REASONING_EFFORT" });
  }
  return { ...configured, thinkingLevel, effectiveThinkingLevel: thinkingLevel ?? "off" };
}

// ACT: 仅供恢复持久化档位使用（A2A 的 settings.json、队友协作的 agentTeam 记录、路由收到的会话
// 恢复请求）。目录数据或匹配规则变化后，之前保存的档位可能已不在模型的支持列表里；那是陈旧的
// 持久化状态，不是用户输入 —— 交互式选择由前端档位列表自愈，用户输入仍由上面的 throw 严格拦截。
// 失效则按未设置处理，回落模型默认档。
export function restoreThinkingLevel(providerId: string, modelId: string, thinkingLevel?: ThinkingLevel) {
  if (thinkingLevel === undefined) return undefined;
  try {
    return getConfiguredModel(providerId, modelId).model.reasoningLevels.includes(thinkingLevel) ? thinkingLevel : undefined;
  // ACT: 供应商或模型解析失败时保持原值，让运行时按既有方式报错，不在这里吞掉配置问题。
  } catch { return thinkingLevel; }
}

export async function createAgentModel(providerId: string, modelId: string, thinkingLevel?: ThinkingLevel) {
  const configured = getAgentModelConfiguration(providerId, modelId, thinkingLevel);
  const { provider, model, baseUrl } = configured;
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  // ACT: 目录已声明的按声明注册；目录未命中的兼容模型按“尝试发送图片”注册。真实多模态端点（如 v4-flash）
  // 常不在目录里，静默丢图会让媒体审查/看图永远看不到证据；未声明时 runtime 会标注“可能不可见”，
  // 端点确实不支持时由供应商报错，而不是在这里替用户判定不支持。
  const imageInput = getModelImageInput(providerId, model.id);
  runtime.registerProvider(providerId, {
    api: provider.protocol,
    baseUrl,
    models: [{
      // ACT: 有思考档位时按推理模型注册；无推理能力的模型保持关闭。
      id: model.id, name: model.label, reasoning: configured.thinkingLevel === undefined ? false : model.reasoning, thinkingLevelMap: model.thinkingLevelMap,
      compat: configured.thinkingLevel === undefined ? { ...model.compat, supportsMidConvoEffort: false } : model.compat,
      // ACT: 只有显式声明 unsupported 才按纯文本注册；supported/unknown 都要真正把图片发给模型。
      input: imageInput === "unsupported" ? ["text"] : ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow, maxTokens: model.maxOutputTokens,
    }],
  });
  await runtime.setRuntimeApiKey(providerId, provider.apiKey);
  return { ...configured, runtime };
}
