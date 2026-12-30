import { normalizeCanvasPath, type TimelineAssetRef } from "@easyvideogen/node-shared/timeline";

/** 可作为嵌套序列插入的画布；只列有片段的画布，避免插入后成片静默为空。 */
export interface NestedCanvasCandidate {
  canvasPath: string;
  name: string;
  clipCount: number;
}

interface CanvasEntryLike {
  canvasPath: string;
  clipCount: number;
}

/** 画布文件名就是嵌套序列的显示名；面板不读画布内容，界面只承诺看得见的信息。 */
export function nestedCanvasName(canvasPath: string): string {
  const normalized = canvasPath.replaceAll("\\", "/");
  const file = normalized.slice(normalized.lastIndexOf("/") + 1);
  return file.replace(/\.json$/i, "") || canvasPath;
}

/**
 * 工具栏「嵌套」可选的画布：排除当前画布、已归档画布和没有片段的时间轴。
 * ACT: 空时间轴展开后不会产出任何画面，列出来就是假可用入口。
 */
export function collectNestedCanvasCandidates(
  entries: readonly CanvasEntryLike[],
  currentCanvasPath: string | undefined,
): NestedCanvasCandidate[] {
  const current = currentCanvasPath ? normalizeCanvasPath(currentCanvasPath) : "";
  const seen = new Set<string>();
  const candidates: NestedCanvasCandidate[] = [];
  for (const entry of entries) {
    const key = normalizeCanvasPath(entry.canvasPath);
    if (!key || key === current || seen.has(key)) continue;
    if (key.startsWith("archived/")) continue;
    if (entry.clipCount <= 0) continue;
    seen.add(key);
    candidates.push({ canvasPath: entry.canvasPath, name: nestedCanvasName(entry.canvasPath), clipCount: entry.clipCount });
  }
  return candidates.sort((left, right) => left.name.localeCompare(right.name, "zh-CN") || left.canvasPath.localeCompare(right.canvasPath));
}

/** 嵌套片段资产引用：assetId 绑定画布路径，同一画布在多处嵌套仍是同一序列。 */
export function nestedClipAssetRef(canvasPath: string, name: string): TimelineAssetRef {
  return { assetId: `nested-${canvasPath}`, kind: "timeline", canvasPath, timelineName: name };
}
