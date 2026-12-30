import type { NodeInputValue, NodeMediaModel } from "@easyvideogen/nodes-scaffold/runtime";

export function firstFramePlan(modes: NonNullable<NodeMediaModel["mode"]>, currentMode: unknown, references: NodeInputValue[]) {
  const images = references.filter(item => item.dataType === "IMAGE" && item.value);
  const lastFrame = currentMode === "startFrameOptional" && images.length === 1 ? images[0]
    : ["startEndRequired", "endFrameOptional", "startFrameOptional"].includes(String(currentMode)) ? images[1] : undefined;
  const mode = lastFrame
    ? modes.find(item => item === currentMode) ?? modes.find(item => item === "startEndRequired" || item === "endFrameOptional" || item === "startFrameOptional")
    : modes.find(item => item === "singleImage") ?? modes.find(item => item === "endFrameOptional");
  if (!mode) throw new Error(lastFrame ? "当前模型不支持保留尾帧并设置首帧，请先更换模型" : "当前模型不支持仅设置首帧，请先选择支持单图首帧的模型");
  return { mode, lastFrame };
}

export function referenceKey(item: { source: string; sourceHandle: string }) {
  return encodeURIComponent(JSON.stringify([item.source, item.sourceHandle]));
}

/** 设置首帧时保留文本与既有尾帧，其余旧媒体引用由调用方断开；返回新的首帧模式与引用顺序。 */
export function firstFrameReferences(references: NodeInputValue[], referenceOrder: string[] | undefined, modes: NonNullable<NodeMediaModel["mode"]>, currentMode: unknown) {
  const order = new Map((referenceOrder ?? []).map((key, index) => [key, index]));
  const sorted = [...references].sort((a, b) => (order.get(referenceKey(a)) ?? order.size) - (order.get(referenceKey(b)) ?? order.size));
  const { mode, lastFrame } = firstFramePlan(modes, currentMode, sorted);
  const keep = sorted.filter(item => item.dataType === "STRING" || lastFrame !== undefined && referenceKey(item) === referenceKey(lastFrame));
  return {
    mode,
    lastFrame,
    keepKeys: keep.map(referenceKey),
    droppedKeys: sorted.filter(item => !keep.includes(item)).map(referenceKey),
  };
}
