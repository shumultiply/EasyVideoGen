import {
  createTimelineSuggestionId, normalizeCanvasPath, timelineEditRegistryGeneration, timelineSuggestionTtlMs, validateTimelineSuggestion,
  type TimelineEditCommand, type TimelineSuggestion, type TimelineSuggestionTarget,
} from "@easyvideogen/node-shared/timeline";

/**
 * 时间轴修改建议的服务端账本：把“生成建议”和“提交建议”分成两步。
 *
 * - 建议只存在进程内：重启后 apply 明确报“建议已失效”，不会误用旧建议；
 * - 建议 id 与插件代次由服务端生成，命令必须来自共享纯编辑注册表；
 * - 校验复用 nodeShared 的 validateTimelineSuggestion，提交由工具层走既有无界面/面板写入口，
 *   这里不重新解释编辑语义，也不写盘。
 * - 建议与面板/无界面宿主算好的预览绑定：提交时应用同一份预览结果，新增片段 id 与预览一致；
 *   预览来自哪个执行入口，就只能回到同一入口提交。
 */

export type TimelineSuggestionSource = "draft" | "headless";

/** 校验/登记建议时的当前目标：除时间轴本身外，还需要画布路径、版本与执行入口。 */
export interface TimelineSuggestionContext extends TimelineSuggestionTarget {
  source: TimelineSuggestionSource;
}

export class TimelineSuggestionError extends Error {
  readonly status = 409;
  readonly code: string;
  readonly data?: Record<string, unknown>;

  constructor(message: string, code: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "TimelineSuggestionError";
    this.code = code;
    if (data) this.data = { code, ...data };
  }
}

const suggestionFailureCodes = {
  invalid: "TIMELINE_SUGGESTION_INVALID",
  stale: "TIMELINE_SUGGESTION_STALE",
  expired: "TIMELINE_SUGGESTION_EXPIRED",
  "canvas-mismatch": "TIMELINE_SUGGESTION_CANVAS_MISMATCH",
} as const;

function suggestionFailure(code: keyof typeof suggestionFailureCodes, message: string) {
  return new TimelineSuggestionError(message, suggestionFailureCodes[code]);
}

interface StoredTimelineSuggestion {
  suggestion: TimelineSuggestion;
  previewId: string;
  source: TimelineSuggestionSource;
}

const storedSuggestions = new Map<string, StoredTimelineSuggestion>();
/**
 * 已结算建议的短期记忆：只记 id 与失效时间，用来回答「用户是否已经接受」。
 * ACT: applied 不能继续留在待办账本里（会被下一次登记清理），也不能立刻忘掉，因此单独保留到原 TTL。
 */
const consumedSuggestions = new Map<string, number>();
const maxConsumedSuggestions = 200;

function rememberConsumedSuggestion(suggestionId: string, expiresAt: number, now = Date.now()) {
  consumedSuggestions.set(suggestionId, expiresAt);
  for (const [id, expiry] of consumedSuggestions) if (now > expiry) consumedSuggestions.delete(id);
  while (consumedSuggestions.size > maxConsumedSuggestions) {
    const oldest = consumedSuggestions.keys().next().value;
    if (oldest === undefined) break;
    consumedSuggestions.delete(oldest);
  }
}

/** 未提交的建议上限；只按进程内短期复核设计，不新建落盘账本。 */
const maxStoredSuggestions = 20;

function evictStoredSuggestions(now: number) {
  for (const [id, stored] of storedSuggestions) {
    if (now > stored.suggestion.expiresAt || stored.suggestion.status === "applied") storedSuggestions.delete(id);
  }
  while (storedSuggestions.size >= maxStoredSuggestions) {
    const oldest = storedSuggestions.keys().next().value;
    if (oldest === undefined) break;
    storedSuggestions.delete(oldest);
  }
}

export interface CreateTimelineSuggestionInput {
  commands: readonly TimelineEditCommand[];
  title: string;
  summary?: string;
  now?: number;
  ttlMs?: number;
}

/** 生成并校验一条建议信封；返回后还需把既有预览入口算出的 previewId 登记进来。 */
export function createTimelineSuggestion(context: TimelineSuggestionContext, input: CreateTimelineSuggestionInput): TimelineSuggestion {
  const now = input.now ?? Date.now();
  const suggestion: TimelineSuggestion = {
    id: createTimelineSuggestionId(),
    pluginId: "agent",
    pluginGeneration: timelineEditRegistryGeneration(),
    canvasPath: normalizeCanvasPath(context.canvasPath),
    ...(context.draftRevision !== undefined ? { baseDraftRevision: context.draftRevision } : {}),
    ...(context.documentRevision !== undefined ? { baseDocumentRevision: context.documentRevision } : {}),
    commands: input.commands.map(command => ({ name: command.name, args: { ...command.args } })),
    title: input.title.trim(),
    ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
    warnings: [],
    createdAt: now,
    expiresAt: now + (input.ttlMs ?? timelineSuggestionTtlMs),
    status: "pending",
  };
  const validated = validateTimelineSuggestion({ ...context, pluginGeneration: suggestion.pluginGeneration }, suggestion, now);
  if (!validated.ok) throw suggestionFailure(validated.code, validated.message);
  return suggestion;
}

/** 登记建议与既有预览结果的绑定；只保存在进程内，不落盘。 */
export function registerTimelineSuggestion(suggestion: TimelineSuggestion, previewId: string, source: TimelineSuggestionSource) {
  evictStoredSuggestions(Date.now());
  storedSuggestions.set(suggestion.id, { suggestion, previewId, source });
}

export interface ResolvedTimelineSuggestion {
  suggestion: TimelineSuggestion;
  previewId: string;
  source: TimelineSuggestionSource;
}

/**
 * 取回并复核建议：过期、基线变化、画布不符、命令集换代次、执行入口变化都抛 409。
 * 失败的建议立即作废，避免旧基线被反复重试。
 */
export function resolveTimelineSuggestion(context: TimelineSuggestionContext, suggestionId: string, now = Date.now()): ResolvedTimelineSuggestion {
  // 已接受/已消费的建议不能再次提交；状态保留到原 TTL，过期后按未知处理。
  const consumedExpiry = consumedSuggestions.get(suggestionId);
  if (consumedExpiry !== undefined) {
    if (now > consumedExpiry) consumedSuggestions.delete(suggestionId);
    else throw new TimelineSuggestionError("建议已经处理过，不能重复提交；请重新生成建议", "TIMELINE_SUGGESTION_STALE", { suggestionId });
  }
  const stored = storedSuggestions.get(suggestionId);
  if (!stored) {
    throw new TimelineSuggestionError("建议不存在或已失效，请重新生成建议后再提交", "TIMELINE_SUGGESTION_UNKNOWN", { suggestionId });
  }
  if (stored.source !== context.source) {
    storedSuggestions.delete(suggestionId);
    throw suggestionFailure("stale", "建议的预览来自另一个执行入口（时间轴面板或服务端），请重新生成建议后再提交");
  }
  const validated = validateTimelineSuggestion({ ...context, pluginGeneration: timelineEditRegistryGeneration() }, stored.suggestion, now);
  if (!validated.ok) {
    storedSuggestions.delete(suggestionId);
    throw suggestionFailure(validated.code, validated.message);
  }
  return { suggestion: stored.suggestion, previewId: stored.previewId, source: stored.source };
}

/** 提交成功后标记；同一建议不能重复提交。 */
export function markTimelineSuggestionApplied(suggestionId: string) {
  const stored = storedSuggestions.get(suggestionId);
  if (!stored) return;
  stored.suggestion.status = "applied";
  rememberConsumedSuggestion(suggestionId, stored.suggestion.expiresAt);
  storedSuggestions.delete(suggestionId);
}

/** 提交失败时作废建议：预览已被消耗或基线已变，重试同一条建议没有意义。 */
export function discardTimelineSuggestion(suggestionId: string) {
  storedSuggestions.delete(suggestionId);
  consumedSuggestions.delete(suggestionId);
}

export type TimelineSuggestionLookupStatus = "pending" | "applied" | "unknown";

export interface TimelineSuggestionStatusSnapshot {
  suggestionId: string;
  status: TimelineSuggestionLookupStatus;
  /** 账本里还有这条建议时给出的失效时间（epoch 毫秒）。 */
  expiresAt?: number;
}

/**
 * 查询建议状态：只读进程内账本，不抛错。
 *
 * ACT: 面板拒绝建议走 discard、过期建议会被清理，二者都只能回答 unknown；
 * applied 保留「已接受」结论，便于 Agent 判断建议是否已经落盘。
 */
export function readTimelineSuggestionStatus(suggestionId: string, now = Date.now()): TimelineSuggestionStatusSnapshot {
  const consumedExpiry = consumedSuggestions.get(suggestionId);
  if (consumedExpiry !== undefined) {
    if (now > consumedExpiry) {
      consumedSuggestions.delete(suggestionId);
      return { suggestionId, status: "unknown" };
    }
    return { suggestionId, status: "applied", expiresAt: consumedExpiry };
  }
  const stored = storedSuggestions.get(suggestionId);
  if (!stored) return { suggestionId, status: "unknown" };
  if (stored.suggestion.status === "applied") return { suggestionId, status: "applied", expiresAt: stored.suggestion.expiresAt };
  if (stored.suggestion.status !== "pending" || now > stored.suggestion.expiresAt) return { suggestionId, status: "unknown" };
  return { suggestionId, status: "pending", expiresAt: stored.suggestion.expiresAt };
}

export interface TimelineSuggestionConsumption {
  suggestionId: string;
  consumed: boolean;
  /** 之前已经标记过或已不存在；重复调用不报错，也不改变文档。 */
  alreadyConsumed: boolean;
}

/**
 * 面板接受建议后消费服务端账本：同一建议最多结算一次，重复调用幂等成功。
 *
 * ACT: 接受已在面板落盘，这里只做账本回收；未知 id 视为已过期/已清理，返回 consumed=false
 * 而不是报错，避免页面因为服务端重启或 TTL 清理拿不到回执。
 */
export function consumeTimelineSuggestion(suggestionId: string): TimelineSuggestionConsumption {
  if (consumedSuggestions.has(suggestionId)) return { suggestionId, consumed: true, alreadyConsumed: true };
  const stored = storedSuggestions.get(suggestionId);
  if (!stored) return { suggestionId, consumed: false, alreadyConsumed: true };
  rememberConsumedSuggestion(suggestionId, stored.suggestion.expiresAt);
  storedSuggestions.delete(suggestionId);
  return { suggestionId, consumed: true, alreadyConsumed: false };
}