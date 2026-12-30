/** 交换格式导入的冻结目标：解析请求期间画布/草稿变化时，确认弹窗不得把结果落到别处。 */
export type TimelineImportTarget = {
  directory: string;
  canvasPath: string;
  draftSessionId: string;
  draftRevision: number;
};

export function createTimelineImportTarget(input: {
  directory: string;
  canvasPath: string;
  draftSessionId: string;
  draftRevision: number;
}): TimelineImportTarget {
  return { ...input };
}

/**
 * 导入确认前复核冻结目标：换画布、换草稿会话或草稿已被编辑都要求重新导入。
 * ACT: 四种交换格式共用同一判定，避免各写一套目标/版本比较。
 */
export function staleImportReason(
  target: TimelineImportTarget,
  current: { directory: string; canvasPath: string; draftSessionId: string; draftRevision: number },
): "canvas-switched" | "draft-changed" | undefined {
  if (current.directory !== target.directory || current.canvasPath !== target.canvasPath) return "canvas-switched";
  if (current.draftSessionId !== target.draftSessionId || current.draftRevision !== target.draftRevision) return "draft-changed";
  return undefined;
}
