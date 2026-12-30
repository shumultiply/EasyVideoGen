import { canvasSchemaVersion, readCanvas } from "@/pages/workspace/panels/canvas/canvasMigration";

/**
 * 候选旁白转画布：人工逐条选取并预览，确认后经现有文本节点操作逐条写入来源。
 * ACT: 取消不建节点；每条节点带自己的 sourceId，不按顺序批量绑同一条来源。
 * ACT: 真实写入前冻结目标画布路径与磁盘 revision；确认时目标已切换或版本已变化一律拒绝且不落盘。
 */
export type NarrationSelectionItem = {
  sourceId: string;
  text: string;
  candidateId: string;
  /** 引用在来源正文中的字符区间（半开区间），来自已核旁白候选。 */
  quoteRange?: { start: number; end: number };
  sourceHash?: string;
};

export type NarrationCanvasWrite = {
  nodeId: string;
  sourceId: string;
  text: string;
  candidateId: string;
  quoteRange?: { start: number; end: number };
  sourceHash?: string;
};

export type NarrationCanvasPlan =
  | { status: "cancelled"; writes: NarrationCanvasWrite[] }
  | { status: "confirmed"; writes: NarrationCanvasWrite[] };

export class NarrationToCanvasSession {
  private selected: NarrationSelectionItem[] = [];
  private previewed = false;

  select(items: readonly NarrationSelectionItem[]) {
    this.selected = items.map(item => ({ ...item }));
    this.previewed = false;
    return this.preview();
  }

  preview() {
    this.previewed = true;
    return { items: this.selected.map(item => ({ ...item })), nodeCount: this.selected.length, written: 0 };
  }

  /** 确认：预览过才允许写入，每条候选生成一个带来源的文本节点。 */
  confirm(input: { authorized: boolean; addTextNode: (item: NarrationSelectionItem) => string }) {
    if (!input.authorized) throw Object.assign(new Error("写入画布需要确认"), { code: "notConfirmed", status: 403 });
    if (!this.previewed) throw Object.assign(new Error("请先预览再确认写入"), { code: "notPreviewed", status: 409 });
    const writes = this.selected.map(item => ({
      nodeId: input.addTextNode(item),
      sourceId: item.sourceId,
      text: item.text,
      candidateId: item.candidateId,
      ...(item.quoteRange ? { quoteRange: { ...item.quoteRange } } : {}),
      ...(item.sourceHash ? { sourceHash: item.sourceHash } : {}),
    }));
    this.selected = [];
    this.previewed = false;
    return { status: "confirmed" as const, writes };
  }

  /** 取消：不建任何节点。 */
  cancel(): NarrationCanvasPlan {
    this.selected = [];
    this.previewed = false;
    return { status: "cancelled", writes: [] };
  }
}

/** 画布文件按工作区相对路径读写；CAS 写接口与工作区文件服务同形。 */
export type CanvasFiles = {
  readTextSnapshot(path: string): Promise<{ text: string; revision: string }>;
  writeJsonSnapshot(path: string, data: unknown, expectedRevision: string): Promise<string>;
  readText?(path: string): Promise<string>;
};

export type CanvasTarget = { canvasPath: string; revision: string };

export type CanvasNodeLike = {
  id: string;
  type?: string;
  position?: { x: number; y: number };
  data?: Record<string, unknown>;
  [key: string]: unknown;
};

export type CanvasDocumentLike = {
  easyvideogenCanvas: true;
  nodes: CanvasNodeLike[];
  edges: unknown[];
  viewport: Record<string, unknown>;
  [key: string]: unknown;
};

export type NarrationCanvasNode = {
  id: string;
  type: "remote-textNode";
  position: { x: number; y: number };
  data: {
    label: string;
    /** 与画布导入文本节点一致：首开由文本节点读取并把正文落到 assets/<id>/content.md。 */
    textSnapshot: string;
    narration: { candidateId: string; sourceId: string; quoteRange: { start: number; end: number }; sourceHash?: string };
  };
};

/** 预览冻结的目标：已读取的目标画布、磁盘版本与将要追加的节点；此时不写盘。 */
export type NarrationCanvasPreview = {
  target: CanvasTarget;
  items: NarrationSelectionItem[];
  nodes: NarrationCanvasNode[];
};

export type NarrationCanvasConflict = Error & { code: string; status: number };

function conflict(message: string, code: string): NarrationCanvasConflict {
  return Object.assign(new Error(message), { code, status: 409 });
}

function normalizeCanvasPath(path: string) {
  return path.replaceAll("\\", "/").replace(/^\.?\//, "");
}

function quoteRangeOf(item: NarrationSelectionItem) {
  const range = item.quoteRange;
  if (!range || !Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < 0 || range.end <= range.start) {
    throw Object.assign(new Error(`旁白候选「${item.candidateId}」缺少有效的来源引用区间，本次没有写入`), { code: "narrationQuoteMissing", status: 400 });
  }
  return { start: range.start, end: range.end };
}

/** 真实选中项校验：只接受带来源 id、内容与引用区间的已核候选。 */
export function normalizeNarrationSelection(items: readonly NarrationSelectionItem[]): NarrationSelectionItem[] {
  if (!items.length) throw Object.assign(new Error("请先选择已核旁白候选"), { code: "narrationEmpty", status: 400 });
  const seen = new Set<string>();
  return items.map((item, index) => {
    if (!item || typeof item.candidateId !== "string" || !item.candidateId.trim()) {
      throw Object.assign(new Error(`第 ${index + 1} 条旁白缺少候选标识，本次没有写入`), { code: "narrationCandidateInvalid", status: 400 });
    }
    if (seen.has(item.candidateId)) {
      throw Object.assign(new Error(`旁白候选「${item.candidateId}」被重复选择，本次没有写入`), { code: "narrationCandidateDuplicate", status: 400 });
    }
    seen.add(item.candidateId);
    if (typeof item.sourceId !== "string" || !item.sourceId.trim()) {
      throw Object.assign(new Error(`旁白候选「${item.candidateId}」缺少来源标识，本次没有写入`), { code: "narrationSourceMissing", status: 400 });
    }
    if (typeof item.text !== "string" || !item.text.trim()) {
      throw Object.assign(new Error(`旁白候选「${item.candidateId}」正文为空，本次没有写入`), { code: "narrationTextMissing", status: 400 });
    }
    return {
      sourceId: item.sourceId,
      text: item.text,
      candidateId: item.candidateId,
      quoteRange: quoteRangeOf(item),
      ...(item.sourceHash ? { sourceHash: item.sourceHash } : {}),
    };
  });
}

function parseCanvasDocument(text: string, canvasPath: string): CanvasDocumentLike {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw conflict(`目标画布「${canvasPath}」无法解析，本次没有写入；请重新载入画布后再试`, "narrationCanvasInvalid");
  }
  let parsed: ReturnType<typeof readCanvas>;
  try {
    // ACT: 复用画布读取/迁移口径；高版本只读画布不能经旁白落画布覆盖。
    parsed = readCanvas(value);
  } catch {
    throw conflict(`目标画布「${canvasPath}」格式无效，本次没有写入；请重新载入画布后再试`, "narrationCanvasInvalid");
  }
  if (parsed.readOnly) {
    throw conflict(`目标画布「${canvasPath}」来自更高版本，当前只读，本次没有写入；请升级后再试`, "narrationCanvasReadOnly");
  }
  const document = parsed.data as unknown as CanvasDocumentLike;
  const ids = new Set<string>();
  for (const node of document.nodes) {
    if (!node || typeof node !== "object" || typeof node.id !== "string" || !node.id || /[\\/\0]/.test(node.id) || ids.has(node.id)) {
      throw conflict(`目标画布「${canvasPath}」节点无效，本次没有写入；请重新载入画布后再试`, "narrationCanvasInvalid");
    }
    ids.add(node.id);
  }
  return document;
}

/** 读取目标画布并冻结路径与磁盘 revision；只读，不写盘。 */
export async function readNarrationCanvasTarget(files: Pick<CanvasFiles, "readTextSnapshot">, canvasPath: string) {
  if (!canvasPath) throw conflict("当前没有可写入的画布，本次没有写入；请先在画布面板打开一张画布", "narrationCanvasMissing");
  let snapshot: { text: string; revision: string };
  try {
    snapshot = await files.readTextSnapshot(canvasPath);
  } catch (error) {
    throw Object.assign(conflict(`目标画布「${canvasPath}」读取失败，本次没有写入；请重新载入画布后再试`, "narrationCanvasUnreadable"), { cause: error });
  }
  return { target: { canvasPath, revision: snapshot.revision } satisfies CanvasTarget, document: parseCanvasDocument(snapshot.text, canvasPath) };
}

function nextNodePosition(nodes: readonly CanvasNodeLike[], index: number) {
  const ys = nodes.map(node => typeof node.position?.y === "number" && Number.isFinite(node.position.y) ? node.position.y : undefined)
    .filter((value): value is number => value !== undefined);
  const top = ys.length ? Math.max(...ys) + 200 : 80;
  return { x: 80 + index * 360, y: top };
}

function buildNarrationNodes(document: CanvasDocumentLike, items: readonly NarrationSelectionItem[], makeId: () => string): NarrationCanvasNode[] {
  const used = new Set(document.nodes.map(node => node.id));
  return items.map((item, index) => {
    let id = makeId();
    while (used.has(id)) id = makeId();
    used.add(id);
    const quoteRange = quoteRangeOf(item);
    return {
      id,
      type: "remote-textNode",
      position: nextNodePosition(document.nodes, index),
      data: {
        label: `旁白 ${index + 1}`,
        textSnapshot: item.text,
        narration: {
          candidateId: item.candidateId,
          sourceId: item.sourceId,
          quoteRange,
          ...(item.sourceHash ? { sourceHash: item.sourceHash } : {}),
        },
      },
    };
  });
}

/**
 * 预览：读取真实目标画布并冻结路径/revision 与待追加节点，0 写入。
 * 候选必须来自已核旁白列表，来源区间随节点一起冻结。
 */
export async function previewNarrationAppend(input: {
  files: Pick<CanvasFiles, "readTextSnapshot">;
  canvasPath: string;
  items: readonly NarrationSelectionItem[];
  makeId?: () => string;
}): Promise<NarrationCanvasPreview> {
  const items = normalizeNarrationSelection(input.items);
  const { target, document } = await readNarrationCanvasTarget(input.files, input.canvasPath);
  const nodes = buildNarrationNodes(document, items, input.makeId ?? (() => crypto.randomUUID()));
  return { target, items, nodes };
}

/**
 * 确认写入：复核目标未切换、磁盘版本未变后，通过真实工作区文件的 CAS 写接口一次追加全部节点。
 * 目标切换、版本变化或 CAS 冲突都抛 409，且不产生任何写入。
 */
export async function commitNarrationAppend(input: {
  files: Pick<CanvasFiles, "readTextSnapshot" | "writeJsonSnapshot">;
  preview: NarrationCanvasPreview;
  /** 确认时当前目标画布（由工作台宿主提供）；与预览冻结的路径不同即拒绝。 */
  currentCanvasPath: () => string;
}): Promise<{ target: CanvasTarget; nodeIds: string[]; revision: string }> {
  const current = input.currentCanvasPath();
  if (!current || normalizeCanvasPath(current) !== normalizeCanvasPath(input.preview.target.canvasPath)) {
    throw conflict("预览后目标画布已切换，本次没有写入；请重新预览后再确认", "narrationCanvasTargetChanged");
  }
  let snapshot: { text: string; revision: string };
  try {
    snapshot = await input.files.readTextSnapshot(input.preview.target.canvasPath);
  } catch (error) {
    throw Object.assign(conflict("预览后目标画布已不可读（可能被移动或删除），本次没有写入；请重新预览", "narrationCanvasTargetChanged"), { cause: error });
  }
  if (snapshot.revision !== input.preview.target.revision) {
    throw conflict("预览后画布已被修改，本次没有写入；请重新预览后再确认", "narrationCanvasRevisionChanged");
  }
  // 用本次确认时读到的同一份磁盘内容组装追加结果，避免用预览缓存的旧节点覆盖别人的修改。
  const document = parseCanvasDocument(snapshot.text, input.preview.target.canvasPath);
  const existing = new Set(document.nodes.map(node => node.id));
  if (input.preview.nodes.some(node => existing.has(node.id))) {
    throw conflict("目标画布已包含同标识节点，本次没有写入；请重新预览", "narrationCanvasRevisionChanged");
  }
  const next: CanvasDocumentLike = { ...document, schemaVersion: canvasSchemaVersion, nodes: [...document.nodes, ...input.preview.nodes] };
  let revision: string;
  try {
    revision = await input.files.writeJsonSnapshot(input.preview.target.canvasPath, next, input.preview.target.revision);
  } catch (error) {
    const status = (error as { response?: { status?: number } })?.response?.status;
    if (status === 409) throw Object.assign(conflict("写入时画布已被其他编辑器修改，本次没有写入；请重新预览后再确认", "narrationCanvasRevisionChanged"), { cause: error });
    throw error;
  }
  return {
    target: { canvasPath: input.preview.target.canvasPath, revision },
    nodeIds: input.preview.nodes.map(node => node.id),
    revision,
  };
}

export type NarrationCanvasReadback = {
  nodeId: string;
  sourceId: string;
  candidateId: string;
  quoteRange: { start: number; end: number };
  sourceHash?: string;
  text: string;
};

/** 重开读回：从真实画布文件解析带旁白来源的文本节点，正文优先读节点正文文件。 */
export async function readNarrationCanvasNodes(files: Pick<CanvasFiles, "readTextSnapshot"> & { readText?: (path: string) => Promise<string> }, canvasPath: string): Promise<NarrationCanvasReadback[]> {
  const { document } = await readNarrationCanvasTarget(files, canvasPath);
  const nodes: NarrationCanvasReadback[] = [];
  for (const node of document.nodes) {
    const narration = node.data?.narration as { sourceId?: unknown; candidateId?: unknown; quoteRange?: unknown; sourceHash?: unknown } | undefined;
    if (!narration || typeof narration !== "object") continue;
    const quoteRange = narration.quoteRange as { start?: unknown; end?: unknown } | undefined;
    if (typeof narration.sourceId !== "string" || typeof narration.candidateId !== "string"
      || !quoteRange || typeof quoteRange.start !== "number" || typeof quoteRange.end !== "number") continue;
    const outputs = node.data?.outputs as { text?: { value?: unknown } } | undefined;
    const textPath = node.data?.textPath;
    let text: string | undefined;
    if (typeof textPath === "string" && files.readText) text = await files.readText(textPath).catch(() => undefined);
    if (text === undefined) text = typeof node.data?.textSnapshot === "string" ? node.data.textSnapshot : typeof outputs?.text?.value === "string" ? outputs.text.value : undefined;
    if (text === undefined) continue;
    nodes.push({
      nodeId: node.id,
      sourceId: narration.sourceId,
      candidateId: narration.candidateId,
      quoteRange: { start: quoteRange.start, end: quoteRange.end },
      ...(typeof narration.sourceHash === "string" ? { sourceHash: narration.sourceHash } : {}),
      text,
    });
  }
  return nodes;
}
