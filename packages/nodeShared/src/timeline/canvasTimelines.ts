/**
 * 画布时间轴文档：一个工作区文件里按画布相对路径存放多条独立时间轴。
 * 旧的 `timeline/project.json` 是单条项目级快照，保持原样仅作为未归属恢复来源，不自动并入任何画布。
 */
export const canvasTimelineDocumentPath = "timeline/canvases.json";
export const canvasTimelineDocumentVersion = 1;
export const canvasTimelineDocumentKind = "easyvideogenCanvasTimelines";
// ACT: 旧版产品名写下的画布文档仍要能打开；只在读取时兼容，写回统一用当前 kind 完成升级。
const legacyCanvasTimelineDocumentKinds: readonly string[] = ["actgenCanvasTimelines"];

export interface CanvasTimelineDocument {
  version: typeof canvasTimelineDocumentVersion;
  kind: typeof canvasTimelineDocumentKind;
  timelines: Record<string, unknown>;
}

export function normalizeCanvasPath(path: string) {
  return path
    .replaceAll("\\", "/")
    .replace(/^\.?\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
}

export function emptyCanvasTimelineDocument(): CanvasTimelineDocument {
  return { version: canvasTimelineDocumentVersion, kind: canvasTimelineDocumentKind, timelines: {} };
}

/**
 * 画布路径就是时间轴的唯一身份，不做大小写折叠。
 * ACT: 大小写敏感磁盘上 a.json 与 A.json 是两个画布；折叠回退会让它们共用一条时间轴。
 * 重命名/移动由 moveCanvasTimelineEntries 显式迁移条目，不依赖模糊匹配。
 */
export function canvasTimelineKey(document: CanvasTimelineDocument, canvasPath: string): string | undefined {
  const normalized = normalizeCanvasPath(canvasPath);
  if (!normalized) return undefined;
  return Object.hasOwn(document.timelines, normalized) ? normalized : undefined;
}

export function readCanvasTimelineDocument(value: unknown): CanvasTimelineDocument | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as { version?: unknown; kind?: unknown; timelines?: unknown };
  const kindAccepted = record.kind === canvasTimelineDocumentKind
    || (typeof record.kind === "string" && legacyCanvasTimelineDocumentKinds.includes(record.kind));
  if (record.version !== canvasTimelineDocumentVersion || !kindAccepted) return undefined;
  if (!record.timelines || typeof record.timelines !== "object" || Array.isArray(record.timelines)) return undefined;
  return {
    version: canvasTimelineDocumentVersion,
    kind: canvasTimelineDocumentKind,
    timelines: { ...(record.timelines as Record<string, unknown>) },
  };
}

export function serializeCanvasTimelineDocument(document: CanvasTimelineDocument): string {
  return `${JSON.stringify({
    version: canvasTimelineDocumentVersion,
    kind: canvasTimelineDocumentKind,
    timelines: document.timelines,
  }, null, 2)}\n`;
}
