export type TextProviderModel = {
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
};

export type TextProviderConfig = {
  id: string;
  label: string;
  apiUrl: string;
  protocol: "openai-completions" | "openai-responses";
  apiKey: string;
  models: TextProviderModel[];
};

const protocolValues = ["openai-completions", "openai-responses"];

// ACT: 与文本自定义供应商表单规则保持一致；web 端生成助手与服务端 validate 共用此实现，避免两套规则漂移。
export function parseTextProvider(source: unknown): TextProviderConfig {
  if (typeof source !== "string" || !source.trim()) throw new Error("请提交非空的供应商 JSON");
  const text = source.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("供应商配置不是有效的 JSON，请提交纯 JSON 字符串，不含注释或代码围栏");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("供应商配置必须是 JSON 对象");
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, "apiKey")) throw new Error("供应商配置不能包含 apiKey 字段，密钥由用户在 EasyVideoGen 中填写");
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id) throw new Error("id 不能为空");
  if (id.length > 96 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw new Error("id 只能包含字母、数字、点、下划线和短横线，以字母或数字开头，且不超过 96 字符");
  const label = typeof record.label === "string" ? record.label.trim() : "";
  if (!label) throw new Error("label 不能为空");
  if (label.length > 200) throw new Error("label 不能超过 200 字符");
  const apiUrl = typeof record.apiUrl === "string" ? record.apiUrl.trim() : "";
  let address: URL;
  try {
    address = new URL(apiUrl);
  } catch {
    throw new Error("apiUrl 必须是有效的 HTTP 或 HTTPS 地址");
  }
  if (!["http:", "https:"].includes(address.protocol) || address.username || address.password || address.search || address.hash) {
    throw new Error("apiUrl 不能包含查询参数、锚点、用户名或密码");
  }
  const protocol = typeof record.protocol === "string" ? record.protocol : "";
  if (!protocolValues.includes(protocol)) throw new Error('protocol 只能是 "openai-completions" 或 "openai-responses"');
  if (!Array.isArray(record.models)) throw new Error("models 必须是数组");
  if (record.models.length > 200) throw new Error("models 最多 200 项");
  const seen = new Set<string>();
  const models = record.models.map((item): TextProviderModel => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("models 的每一项都必须是对象");
    const model = item as Record<string, unknown>;
    const modelId = typeof model.id === "string" ? model.id.trim() : "";
    if (!modelId) throw new Error("模型 id 不能为空");
    if (modelId.length > 200) throw new Error("模型 id 不能超过 200 字符");
    if (seen.has(modelId)) throw new Error(`模型 id 重复：${modelId}`);
    seen.add(modelId);
    const modelLabel = typeof model.label === "string" ? model.label.trim() : "";
    if (!modelLabel) throw new Error(`模型 ${modelId} 缺少 label`);
    if (modelLabel.length > 200) throw new Error("模型 label 不能超过 200 字符");
    const limits = ["contextWindow", "maxOutputTokens"] as const;
    for (const key of limits) {
      const limit = model[key];
      if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1)) throw new Error(`${modelId} 的 ${key} 必须是正整数或省略`);
    }
    return {
      id: modelId,
      label: modelLabel,
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow as number } : {}),
      ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens as number } : {}),
    };
  });
  return { id, label, apiUrl, protocol: protocol as TextProviderConfig["protocol"], apiKey: "", models };
}
