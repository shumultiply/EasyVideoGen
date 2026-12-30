import { isModelVersionPathForNode, legacyModelPath } from "./modelVersions";

/**
 * 模型引用归属校验：画布里的 modelPath 只能属于本节点。
 * ACT: 复制节点时只带快照、丢掉对方路径；没有快照的跨节点路径直接按 invalidPath 拒绝。
 */
export function resolveModelReference(input: {
  nodeId: string;
  modelPath?: string;
  modelSnapshot?: unknown;
}): { path?: string; useSnapshot: boolean; copiedFromOtherNode: boolean } {
  const own = input.modelPath ? input.modelPath === legacyModelPath(input.nodeId) || isModelVersionPathForNode(input.modelPath, input.nodeId) : false;
  if (!input.modelPath || own) {
    return { ...(input.modelPath ? { path: input.modelPath } : {}), useSnapshot: input.modelSnapshot !== undefined, copiedFromOtherNode: false };
  }
  // 跨节点路径：只有带快照的合法复制可以继续，并且要丢掉原路径重新分配。
  if (input.modelSnapshot !== undefined) return { useSnapshot: true, copiedFromOtherNode: true };
  throw Object.assign(new Error("模型路径不属于当前节点，且没有可用的场景快照；本次加载被拒绝"), {
    code: "invalidPath",
    status: 400,
    fieldPath: "modelPath",
  });
}
