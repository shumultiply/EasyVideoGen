import { parseConfiguredModel } from "./directorGenerationPreflight";
import type { GenerationModel } from "./directorGenerationPreflight";

/**
 * 生成模型选择状态：配置里的 ID 不在可选列表时禁用发送并允许打开模型列表重选。
 * ACT: 保留失效值不静默清除，只把状态派生为不可用，选中有效项后恢复可发送。
 */
export type ModelSelectionState = { value: string; selected?: { providerId: string; modelId: string }; disabled: boolean; canOpenModelList: boolean; needsReselect: boolean };

export function deriveModelSelection(input: { configuredModel: string; models: readonly GenerationModel[] }): ModelSelectionState {
  const parsed = parseConfiguredModel(input.configuredModel);
  const selected = parsed ? input.models.find(model => model.providerId === parsed.providerId && model.modelId === parsed.modelId) : undefined;
  const needsReselect = Boolean(parsed) && !selected;
  return {
    value: input.configuredModel,
    ...(selected ? { selected: { providerId: selected.providerId, modelId: selected.modelId } } : {}),
    disabled: !selected,
    // ACT: 失效值仍可打开模型列表重选，不把用户困在不可用状态。
    canOpenModelList: true,
    needsReselect,
  };
}
