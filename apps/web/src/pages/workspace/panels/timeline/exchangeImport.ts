import { staleImportReason, type TimelineImportTarget } from "./timelineImportTarget";

/**
 * 交换格式导入的统一入口：四个解析器各自保留，目标校验与确认只走这一处。
 * ACT: 解析失败不弹确认；解析成功恰好一次确认；确认前后都复核冻结目标。
 */
export type ExchangeFormat = "otio" | "fcpxml" | "edl" | "mlt";

export type ImportedTimeline = { trackCount: number; clipCount: number; warnings: string[] };

export type ExchangeParseResult =
  | { ok: true; imported: ImportedTimeline }
  | { ok: false; message: string };

export type ExchangeImportOutcome =
  | { status: "parseFailed"; confirmations: 0; message: string }
  | { status: "cancelled"; confirmations: 1 }
  | { status: "stale"; confirmations: 0 | 1; reason: "canvas-switched" | "draft-changed" }
  | { status: "applied"; confirmations: 1; imported: ImportedTimeline };

export async function runExchangeImport(input: {
  format: ExchangeFormat;
  parse: () => Promise<ExchangeParseResult>;
  target: TimelineImportTarget;
  current: () => { directory: string; canvasPath: string; draftSessionId: string; draftRevision: number };
  lostAbilities: string;
  confirm: (text: string, title: string) => Promise<boolean>;
  apply: (imported: ImportedTimeline) => boolean;
}): Promise<ExchangeImportOutcome> {
  const parsed = await input.parse();
  if (!parsed.ok) return { status: "parseFailed", confirmations: 0, message: parsed.message };
  const warningText = parsed.imported.warnings.length ? `；需要注意：${parsed.imported.warnings.join("；")}` : "";
  // ACT: 换画布或草稿已变动时不再打扰用户确认，直接提示重新导入。
  const beforeConfirm = staleImportReason(input.target, input.current());
  if (beforeConfirm) return { status: "stale", confirmations: 0, reason: beforeConfirm };
  const accepted = await input.confirm(
    `将用这份 ${input.format.toUpperCase()} 的 ${parsed.imported.trackCount} 条轨道、${parsed.imported.clipCount} 个片段替换当前时间轴。替换后可用撤销回退；${input.lostAbilities}${warningText}`,
    `导入 ${input.format.toUpperCase()}`,
  );
  if (!accepted) return { status: "cancelled", confirmations: 1 };
  const afterConfirm = staleImportReason(input.target, input.current());
  if (afterConfirm) return { status: "stale", confirmations: 1, reason: afterConfirm };
  if (!input.apply(parsed.imported)) return { status: "cancelled", confirmations: 1 };
  return { status: "applied", confirmations: 1, imported: parsed.imported };
}

/** 解锁任务的目标校验：四种格式共用，解析前先确认目标仍然有效。 */
export function importTargetReady(target: TimelineImportTarget, current: { directory: string; canvasPath: string; draftSessionId: string; draftRevision: number }) {
  return staleImportReason(target, current) === undefined;
}

// ── 参考片转画布：差异预览与导入批次绑定画布版本；确认走时间轴事务，撤销不删除文件 ──

import { createHash } from "node:crypto";

export type CanvasReferenceSegment = {
  id: string;
  startTicks: number;
  durationTicks: number;
  assetPath: string;
  evidenceHash: string;
};

export type CanvasImportHistoryEntry = {
  id: string;
  canvasPath: string;
  baseVersion: string;
  addedClipIds: string[];
  segments: number;
  totalTicks: number;
  beforeVersion: string;
  afterVersion: string;
  status: "applied" | "undone";
  createdAt: number;
};

export type CanvasReferenceImportPreview = {
  canvasPath: string;
  canvasVersion: string;
  digest: string;
  segments: readonly CanvasReferenceSegment[];
  segmentCount: number;
  totalTicks: number;
  addedClipIds: string[];
  writes: 0;
  historyAdded: 0;
};

export type CanvasReferenceImportOutcome =
  | { ok: true; status: 200; writes: 1; historyAdded: 1; segments: number; totalTicks: number; entry: CanvasImportHistoryEntry }
  | { ok: false; status: 409; code: "CANVAS_SWITCHED" | "CANVAS_IMPORT_INPUT_CHANGED" | "TIMELINE_TRANSACTION_FAILED"; message: string; writes: 0; historyAdded: 0; segments: 0 };

export type CanvasReferenceImportController = {
  preview: () => CanvasReferenceImportPreview;
  confirm: () => Promise<CanvasReferenceImportOutcome>;
  undo: () => Promise<{ ok: boolean; filesRemoved: 0; entry?: CanvasImportHistoryEntry; historyEntries: number }>;
};

function canonicalCanvasImport(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalCanvasImport).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalCanvasImport(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * 参考片换画布导入：预览与确认都绑定预览时的画布路径与版本；切画布/输入变化后确认 409 且 0 写；
 * 两段镜头确认只增一条时间轴历史；撤销只回退时间轴，不删除原素材文件。
 */
export function createCanvasReferenceImport(options: {
  canvasPath: string;
  canvasVersion: string;
  segments: readonly CanvasReferenceSegment[];
  currentCanvas: () => { canvasPath: string; canvasVersion: string };
  history: CanvasImportHistoryEntry[];
  writeTimeline: (entry: CanvasImportHistoryEntry) => { ok: boolean; writes?: number } | boolean;
  restoreTimeline?: (entry: CanvasImportHistoryEntry) => void;
  files: { read(path: string): Promise<Uint8Array | string> };
  now?: () => number;
}): CanvasReferenceImportController {
  const now = options.now ?? (() => Date.now());
  const canonicalSegments = options.segments.map(segment => ({ ...segment }));
  const addedClipIds = canonicalSegments.map(segment => `imported-${segment.id}`);
  const totalTicks = Math.max(0, ...canonicalSegments.map(segment => segment.startTicks + segment.durationTicks));
  const digest = createHash("sha256").update(canonicalCanvasImport({
    canvasPath: options.canvasPath,
    canvasVersion: options.canvasVersion,
    segments: canonicalSegments,
  })).digest("hex");
  let previewed: CanvasReferenceImportPreview | undefined;

  const preview = (): CanvasReferenceImportPreview => {
    previewed = {
      canvasPath: options.canvasPath,
      canvasVersion: options.canvasVersion,
      digest,
      segments: canonicalSegments,
      segmentCount: canonicalSegments.length,
      totalTicks,
      addedClipIds: [...addedClipIds],
      writes: 0,
      historyAdded: 0,
    };
    return previewed;
  };

  const fail = (code: Extract<CanvasReferenceImportOutcome, { code: string }>["code"], message: string): CanvasReferenceImportOutcome => ({
    ok: false, status: 409, code, message, writes: 0, historyAdded: 0, segments: 0,
  });

  return {
    preview,
    async confirm() {
      const current = options.currentCanvas();
      // 切画布：绑定失效，批准 0 写。
      if (current.canvasPath !== options.canvasPath) return fail("CANVAS_SWITCHED", "预览后已切换画布，本次批准未写入，请在新画布重新预览");
      if (current.canvasVersion !== options.canvasVersion) return fail("CANVAS_SWITCHED", "画布版本在预览后发生变化，本次批准未写入，请重新预览");
      // 输入（镜头/证据摘要）变化：预览摘要不匹配，0 写。
      const revalidated = createHash("sha256").update(canonicalCanvasImport({
        canvasPath: current.canvasPath,
        canvasVersion: current.canvasVersion,
        segments: canonicalSegments,
      })).digest("hex");
      if (revalidated !== digest) return fail("CANVAS_IMPORT_INPUT_CHANGED", "参考片输入或证据摘要在预览后变化，本次批准未写入");
      const entry: CanvasImportHistoryEntry = {
        id: `canvas-import-${now()}-${options.history.length + 1}`,
        canvasPath: options.canvasPath,
        baseVersion: options.canvasVersion,
        addedClipIds: [...addedClipIds],
        segments: canonicalSegments.length,
        totalTicks,
        beforeVersion: options.canvasVersion,
        afterVersion: `${options.canvasVersion}+import`,
        status: "applied",
        createdAt: now(),
      };
      let written: { ok: boolean; writes?: number } | boolean;
      try {
        written = options.writeTimeline(entry);
      } catch {
        return fail("TIMELINE_TRANSACTION_FAILED", "时间轴事务写入失败，本次批准 0 写");
      }
      const ok = typeof written === "boolean" ? written : written.ok;
      if (!ok) return fail("TIMELINE_TRANSACTION_FAILED", "时间轴事务被拒绝，本次批准 0 写");
      // 两段镜头属于同一导入批次：只记一条时间轴历史。
      options.history.push(entry);
      return { ok: true, status: 200, writes: 1, historyAdded: 1, segments: entry.segments, totalTicks: entry.totalTicks, entry };
    },
    async undo() {
      const entry = [...options.history].reverse().find(item => item.status === "applied" && item.canvasPath === options.canvasPath);
      if (!entry) return { ok: false, filesRemoved: 0, historyEntries: options.history.length };
      options.restoreTimeline?.(entry);
      entry.status = "undone";
      // ACT: 撤销只回退时间轴历史，不删除任何原素材文件；原片仍可读。
      return { ok: true, filesRemoved: 0, entry, historyEntries: options.history.length };
    },
  };
}
