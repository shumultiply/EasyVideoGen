/**
 * 生成前置检查：模型仍在可选列表、引用都已有输出。
 * ACT: 检查失败时保留输入与提示，不创建任务，也不发起模型请求。
 */
export type GenerationModel = { providerId: string; modelId: string; label?: string };

export function parseConfiguredModel(value: string): { providerId: string; modelId: string } | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") return { providerId: parsed[0], modelId: parsed[1] };
  } catch {
    const separator = value.indexOf("/");
    if (separator > 0) return { providerId: value.slice(0, separator), modelId: value.slice(separator + 1) };
  }
  return undefined;
}

/** 配置里的模型可能已下架：必须按 getModels 的真实返回派生，不能只看字符串非空。 */
export function resolveGenerationModel(input: { configuredModel: string; models: readonly GenerationModel[] }) {
  const parsed = parseConfiguredModel(input.configuredModel);
  if (!parsed) return { ok: false as const, code: "modelUnavailable" as const, choice: undefined };
  const choice = input.models.find(model => model.providerId === parsed.providerId && model.modelId === parsed.modelId);
  return choice
    ? { ok: true as const, choice }
    : { ok: false as const, code: "modelUnavailable" as const, choice: undefined };
}

export type GenerationReference = { label?: string; dataType?: string; value?: unknown };

/** 引用节点没有输出时列出缺失项，先定位问题再移动提示词。 */
export function findMissingReferences(references: readonly GenerationReference[]) {
  return references
    .map((reference, index) => ({ index, label: reference.label || `引用 ${index + 1}`, missing: reference.value === undefined }))
    .filter(item => item.missing);
}

export function assertGenerationReady(input: {
  configuredModel: string;
  models: readonly GenerationModel[];
  references: readonly GenerationReference[];
}) {
  const model = resolveGenerationModel({ configuredModel: input.configuredModel, models: input.models });
  if (!model.ok) return { ok: false as const, code: "modelUnavailable" as const, choice: undefined, missingReferences: [] as string[] };
  const missing = findMissingReferences(input.references);
  if (missing.length) return { ok: false as const, code: "missingReference" as const, choice: model.choice, missingReferences: missing.map(item => item.label) };
  return { ok: true as const, choice: model.choice, missingReferences: [] as string[] };
}
