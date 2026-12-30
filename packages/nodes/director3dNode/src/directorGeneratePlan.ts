import { createDirectorDraft } from "./agentTools";
import { guardDirectorTools } from "./directorGeneration";
import type { SceneDocument } from "./scene";
import type { DirectorPlan, DirectorPlanItem } from "./sceneAnimation";

/**
 * 生成计划：模型调用链只编辑草稿，返回草稿摘要；确认前不写模型、不切换方案。
 * ACT: 生成失败或未确认时原模型与选中方案保持不变。
 */
export type GenerationAi = { generate(args: { references: unknown[]; providerId: string; modelId: string; prompt: string; systemPrompt: string; tools: unknown[]; directory?: string; signal?: AbortSignal }): Promise<void> };

export async function runDirectorGeneration(input: {
  ai: GenerationAi;
  scene: SceneDocument;
  plan?: DirectorPlan;
  plans: readonly DirectorPlanItem[];
  references: unknown[];
  instruction: string;
  systemPrompt: string;
  choice: { providerId: string; modelId: string };
  directory?: string;
  signal?: AbortSignal;
}) {
  const draft = createDirectorDraft(
    structuredClone(input.scene),
    input.plan ? structuredClone(input.plan) : undefined,
    structuredClone([...input.plans]),
  );
  input.signal?.throwIfAborted();
  await input.ai.generate({
    references: input.references,
    providerId: input.choice.providerId,
    modelId: input.choice.modelId,
    prompt: input.instruction,
    systemPrompt: input.systemPrompt,
    // ACT: 把调用生命周期信号透传给模型与每轮工具，取消后不再继续编辑草稿。
    ...(input.signal ? { tools: guardDirectorTools(draft.tools, input.signal) } : { tools: draft.tools }),
    ...(input.directory ? { directory: input.directory } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  input.signal?.throwIfAborted();
  const result = draft.read();
  return {
    // ACT: 模型只回复文本或未调用工具时是明确的 noEdit 终态，不自动重提、不计费。
    terminal: draft.edited ? ("draft" as const) : ("noEdit" as const),
    edited: draft.edited,
    sceneChanged: draft.sceneChanged,
    scene: result.scene,
    plan: result.plan,
    summary: draft.summary(),
    committed: false as const,
  };
}

export function draftEditOperationsFromGeneration(input: {
  base: { scene: SceneDocument; plan: DirectorPlan };
  next: { scene: SceneDocument; plan: DirectorPlan };
}) {
  const operations: { section: "scene" | "plan"; path: (string | number)[]; op: "replace"; value: unknown }[] = [];
  if (JSON.stringify(input.base.scene) !== JSON.stringify(input.next.scene)) {
    operations.push({ section: "scene", path: ["objectList"], op: "replace", value: input.next.scene.objectList });
    operations.push({ section: "scene", path: ["sceneConfig"], op: "replace", value: input.next.scene.sceneConfig });
  }
  operations.push({ section: "plan", path: ["name"], op: "replace", value: input.next.plan.name });
  operations.push({ section: "plan", path: ["duration"], op: "replace", value: input.next.plan.duration });
  operations.push({ section: "plan", path: ["tracks"], op: "replace", value: input.next.plan.tracks });
  operations.push({ section: "plan", path: ["cameraFrames"], op: "replace", value: input.next.plan.cameraFrames });
  return operations;
}
