import type { PromptDialect } from "./dialects/types.ts";

/** 与宿主 MediaModel.adapter 同形的版本化适配器；nodeShared 不依赖工具脚手架。 */
export type ModelAdapter = {
  protocol: string;
  prompt: string;
  revision: number;
  skill?: string;
};

type AdapterRule = { providerId: string; model: RegExp; adapter: ModelAdapter };

/**
 * 已登记模型的唯一路由表。
 * ACT: 只登记本仓真实接入并验证过的协议；未登记的自动发现模型返回 undefined，
 * 宿主在计费前拒绝，不得回退 generic 猜测。
 */
const adapterRules: readonly AdapterRule[] = [
  {
    providerId: "minimaxVideo",
    model: /^MiniMax-H3(?:-Max)?$/i,
    adapter: { protocol: "minimax.v2", prompt: "minimaxH3Base", revision: 1, skill: "h3-prompt-writing" },
  },
  {
    providerId: "minimaxVideo",
    model: /^MiniMax-Hailuo-2\.3(?:$|[-_])/i,
    adapter: { protocol: "minimax.v1", prompt: "minimaxV1", revision: 1 },
  },
  {
    providerId: "minimaxVideo",
    model: /^I2V-01(?:-Director)?$/i,
    adapter: { protocol: "minimax.v1", prompt: "minimaxV1", revision: 1 },
  },
  {
    providerId: "volcengineSeedance",
    model: /^doubao-seedance-2-5-/i,
    adapter: { protocol: "ark.contentGeneration.v3", prompt: "seedance25", revision: 1 },
  },
  {
    providerId: "volcengineSeedance",
    model: /^doubao-seedance-2-0-/i,
    adapter: { protocol: "ark.contentGeneration.v3", prompt: "seedance20", revision: 1 },
  },
  {
    providerId: "aliyunWan",
    model: /^wan3\.0-video(?:$|[-_])/i,
    adapter: { protocol: "dashscope.wan3.media.v1", prompt: "wan30", revision: 1 },
  },
  {
    providerId: "aliyunWan",
    model: /^wan2\.7-t2v(?:$|[-_])/i,
    adapter: { protocol: "dashscope.wan27.t2v.v1", prompt: "wan27T2v", revision: 1 },
  },
];

export function adapterOfModel(providerId: string | undefined, modelId: string | undefined): ModelAdapter | undefined {
  if (!providerId || !modelId) return undefined;
  return adapterRules.find(rule => rule.providerId === providerId && rule.model.test(modelId))?.adapter;
}

const promptProfiles = new Set<PromptDialect>(["seedance20", "seedance25", "minimaxV1", "minimaxH3Base", "minimaxH3Reference", "wan30", "wan27T2v", "generic"]);

/** H3 基础模式和全参考模式共用 minimax.v2；正文 profile 由目标生成模式决定。 */
export function promptProfileOfAdapter(adapter: ModelAdapter | undefined, mode?: unknown): PromptDialect | undefined {
  if (!adapter) return undefined;
  const profile = adapter.prompt === "minimaxH3Base" && Array.isArray(mode) ? "minimaxH3Reference" : adapter.prompt;
  return promptProfiles.has(profile as PromptDialect) ? profile as PromptDialect : undefined;
}
