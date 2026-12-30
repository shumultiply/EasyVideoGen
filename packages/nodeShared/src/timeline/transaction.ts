import type { Timeline } from "./types.ts";
import type { TimelineDiff, TimelineDiffChange } from "./diff.ts";

/**
 * 编辑事务与暂存预览。
 *
 * 预览与提交必须指向同一份草稿和同一个结果：预览把“已经算好的新时间轴”暂存起来，
 * 提交时只在画布、草稿版本都未变化时应用这份结果，避免两次重算产生不同片段 id，
 * 或把基于旧版本的改动套到用户已经改过的文档上。
 */

export type TimelineTransactionSource = "manual" | "agent" | "undo" | "redo" | "load";

/** 一笔已经落地的编辑；回执只包含可核对的标识和受影响对象，不带整份文档。 */
export interface TimelineTransactionReceipt {
  transactionId: string;
  canvasPath: string;
  source: TimelineTransactionSource;
  beforeDraftRevision: number;
  afterDraftRevision: number;
  /** 本次写盘后的整份文档 revision；只在 Agent 写盘路径返回。 */
  documentRevision?: string;
  affectedClipIds: string[];
  affectedTrackIds: string[];
  /** 批量命令的逐项结果；手动编辑只有一条。 */
  results?: unknown[];
  /** 写盘期间草稿又被人工或其他事务改过：本次写盘仍成立，但它已不是当前最新草稿。 */
  superseded?: boolean;
  /** 被后续编辑推进到的草稿版本；仅 superseded 时给出。 */
  supersededByDraftRevision?: number;
}

export interface TimelinePreviewCommand {
  name: string;
  args: Record<string, unknown>;
}

/** 预览/提交所在的执行端；同一画布被多个窗口打开时用它判断是否同一写权威。 */
export interface TimelinePreviewExecutor {
  opId?: string;
  generation?: number;
}

/** 暂存预览：结果已算好，等待确认提交或随版本变化作废。 */
export interface TimelineStagedPreview {
  id: string;
  canvasPath: string;
  /** 一次性批准的操作者（会话/执行端身份）；提交时必须仍是同一操作者。 */
  principal?: string;
  /** 预览结果的候选散列；提交时必须携带同一散列，防止批准后被替换。 */
  candidateHash?: string;
  /** 生成预览时的草稿会话；同一数值 revision 的不同窗口草稿不能互相套用。 */
  draftSessionId?: string;
  /** 生成预览时的草稿版本；提交时必须仍然相同。 */
  baseDraftRevision: number;
  /** 规范化命令摘要；提交命令不一致时直接拒绝。 */
  commandDigest?: string;
  executor?: TimelinePreviewExecutor;
  before: Timeline;
  next: Timeline;
  diff: TimelineDiff;
  commands: TimelinePreviewCommand[];
  /** 逐项命令结果；提交回执直接复用，避免提交时重算。 */
  results?: unknown[];
  createdAt: number;
}

export type TimelinePreviewConsumeFailure =
  | "missing"
  | "expired"
  | "canvas-mismatch"
  | "draft-changed"
  | "draft-session-mismatch"
  | "executor-mismatch"
  | "principal-mismatch"
  | "candidate-changed";

export type TimelinePreviewConsumeResult =
  | { ok: true; preview: TimelineStagedPreview }
  | { ok: false; code: TimelinePreviewConsumeFailure; message: string };

/** 预览有效期：足够用户/Agent 审阅一次，又不会长期占用旧结果。 */
export const timelinePreviewTtlMs = 5 * 60 * 1000;

function randomId(prefix: string) {
  const cryptoObject = globalThis.crypto;
  const suffix = cryptoObject && typeof cryptoObject.randomUUID === "function"
    ? cryptoObject.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${suffix}`;
}


/** 片段的冲突分组：不可拆的定位/速度字段必须同组，标题与音量各自成组。 */
export type TimelineClipFieldGroup = "placement" | "text" | "audio" | "visual" | "clip";

export function timelineClipFieldGroup(field: string): TimelineClipFieldGroup {
  switch (field) {
    case "track":
    case "startTicks":
    case "durationTicks":
    case "trimInTicks":
    case "trimOutTicks":
    case "speed":
    case "reverse":
    case "freeze":
    case "assetRef":
      return "placement";
    case "text":
    case "name":
    case "textStyle":
      return "text";
    case "volume":
    case "audioFade":
      return "audio";
    case "transform":
    case "transition":
    case "animations":
    case "effects":
    case "enabled":
      return "visual";
    // ACT: 未登记的字段按整片段处理，宁可多冲突也不能把不可拆属性拆开补偿。
    default:
      return "clip";
  }
}

/** 片段字段的分组键：同一片段同一组共享键，不同片段的同名字段互不影响。 */
export function timelineClipGroupKey(clipId: string, field: string) {
  return `clip:${clipId}#${timelineClipFieldGroup(field)}`;
}

/** 新增/删除按整片段分组；跟随片段归到被跟随片段一组，删除源片段时一起补偿。 */
export function timelineClipRemovalGroupKey(clip: { id: string; followsClipId?: string }) {
  return `clip:${clip.followsClipId ?? clip.id}#clip`;
}

/** 差异项的分组键：新增/删除整片段，字段变化按字段组；轨道与顶层差异不参与片段补偿。 */
export function timelineDiffGroupKey(change: Pick<TimelineDiffChange, "target" | "id" | "kind" | "field">, followsClipId?: string) {
  if (change.target !== "clip") return undefined;
  if (change.kind !== "changed" || !change.field) return timelineClipRemovalGroupKey({ id: change.id, ...(followsClipId ? { followsClipId } : {}) });
  return timelineClipGroupKey(change.id, change.field);
}

export function createTransactionId(source: TimelineTransactionSource) {
  return randomId(`tx-${source}`);
}

/** 命令摘要：参数顺序与内容一致才算同一请求，提交前用它复核。 */
export function timelineCommandDigest(commands: readonly TimelinePreviewCommand[]) {
  return JSON.stringify(commands.map(command => ({ name: command.name, args: command.args })));
}

/** 候选结果散列：预览与提交共用同一份结果指纹，浏览器/服务端都不依赖 node:crypto。 */
export function timelineCandidateHash(timeline: unknown) {
  const text = JSON.stringify(timeline ?? null);
  let fast = 0x811c9dc5;
  let strong = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    fast = Math.imul(fast ^ code, 0x01000193) >>> 0;
    strong = (Math.imul(strong ^ code, 0x85ebca6b) ^ (strong >>> 13)) >>> 0;
  }
  return `${text.length.toString(16)}-${fast.toString(16).padStart(8, "0")}${strong.toString(16).padStart(8, "0")}`;
}

export function createTimelinePreview(input: {
  id?: string;
  canvasPath: string;
  principal?: string;
  candidateHash?: string;
  draftSessionId?: string;
  baseDraftRevision: number;
  commandDigest?: string;
  executor?: TimelinePreviewExecutor;
  before: Timeline;
  next: Timeline;
  diff: TimelineDiff;
  commands: readonly TimelinePreviewCommand[];
  results?: readonly unknown[];
  now?: number;
}): TimelineStagedPreview {
  return {
    id: input.id ?? randomId("preview"),
    canvasPath: input.canvasPath,
    ...(input.principal ? { principal: input.principal } : {}),
    candidateHash: input.candidateHash ?? timelineCandidateHash(input.next),
    ...(input.draftSessionId ? { draftSessionId: input.draftSessionId } : {}),
    baseDraftRevision: input.baseDraftRevision,
    ...(input.commandDigest ? { commandDigest: input.commandDigest } : {}),
    ...(input.executor ? { executor: { ...input.executor } } : {}),
    before: input.before,
    next: input.next,
    diff: input.diff,
    commands: input.commands.map(command => ({ name: command.name, args: command.args })),
    ...(input.results ? { results: [...input.results] } : {}),
    createdAt: input.now ?? Date.now(),
  };
}

/**
 * 校验并返回暂存结果；调用方负责在返回成功后移除暂存。
 * 画布或草稿版本变化都明确失败——不能“用旧预览猜新文档”。
 */
export function consumeTimelinePreview(
  preview: TimelineStagedPreview | undefined,
  request: {
    canvasPath: string;
    draftRevision: number;
    draftSessionId?: string;
    executor?: TimelinePreviewExecutor;
    principal?: string;
    candidateHash?: string;
    now?: number;
    ttlMs?: number;
  },
): TimelinePreviewConsumeResult {
  if (!preview) return { ok: false, code: "missing", message: "预览不存在或已提交过，请重新预览后再提交" };
  if (preview.canvasPath !== request.canvasPath) {
    return { ok: false, code: "canvas-mismatch", message: "预览对应的画布已经切换，请重新预览后再提交" };
  }
  // ACT: 批准绑定操作者与候选散列；换操作者、换候选结果都必须重新预览，不能沿用旧批准。
  if (preview.principal && request.principal !== undefined && preview.principal !== request.principal) {
    return { ok: false, code: "principal-mismatch", message: "预览来自另一个操作者，请在本窗口重新预览后再提交" };
  }
  if (preview.candidateHash && request.candidateHash !== undefined && preview.candidateHash !== request.candidateHash) {
    return { ok: false, code: "candidate-changed", message: "提交结果与预览结果不一致，请重新预览后再提交" };
  }
  if (preview.draftSessionId && request.draftSessionId && preview.draftSessionId !== request.draftSessionId) {
    return { ok: false, code: "draft-session-mismatch", message: "预览来自另一个窗口的草稿，请在本窗口重新预览后再提交" };
  }
  // ACT: 预览和提交必须来自同一执行端；窗口/页面重载后执行代次变化，旧预览不能继续套用。
  if (preview.executor?.generation !== undefined && request.executor?.generation !== undefined && preview.executor.generation !== request.executor.generation) {
    return { ok: false, code: "executor-mismatch", message: "预览来自另一个编辑会话，请重新预览后再提交" };
  }
  const now = request.now ?? Date.now();
  if (now - preview.createdAt > (request.ttlMs ?? timelinePreviewTtlMs)) {
    return { ok: false, code: "expired", message: "预览已过期，请重新预览后再提交" };
  }
  if (preview.baseDraftRevision !== request.draftRevision) {
    return {
      ok: false,
      code: "draft-changed",
      message: "时间轴在预览后已被修改，旧预览不再适用；请重新读取并预览后再提交",
    };
  }
  return { ok: true, preview };
}
