import { normalizeCanvasPath } from "./canvasTimelines.ts";
import type { TimelineDiff } from "./diff.ts";
import { planTimelineEdits, type TimelineEditCommand, type TimelineEditResult, type TimelinePlanResult } from "./editCommands.ts";
import { timelineEditBatchLimit, timelinePureEditNames } from "./editNames.ts";
import { timelineEditEntry } from "./editRegistry.ts";
import { timelinePreviewTtlMs } from "./transaction.ts";
import type { Timeline } from "./types.ts";

/**
 * 插件/分析给出的“时间轴修改建议”统一信封。
 *
 * 建议只描述“想改什么”，不是可执行代码：命令名必须落在共享纯编辑白名单里，参数必须能通过
 * 注册表 schema；建议 id 与插件代次由服务端生成或严格校验。信封校验与计划复用 planTimelineEdits，
 * 不复制任何落位/裁剪/字幕/轨道规则；落盘、事务与撤销仍由调用方走既有 CAS 提交入口。
 *
 * 建议与预览共用同一个有效期：只有一条建议绑定的预览结果还在时提交才有意义。
 */
export const timelineSuggestionTtlMs = timelinePreviewTtlMs;

/** 信封有效期上限：拒绝“永不过期”的建议，避免旧建议在很久以后被误用。 */
export const timelineSuggestionMaxTtlMs = 24 * 60 * 60 * 1000;

const suggestionIdPattern = /^suggestion-[0-9a-z][0-9a-z-]{7,63}$/i;
const pluginIdPattern = /^[0-9a-z][0-9a-z._:-]{0,127}$/i;
const pluginGenerationPattern = /^[0-9a-z][0-9a-z._:-]{0,127}$/i;
const maxSuggestionTitleLength = 200;
const maxSuggestionSummaryLength = 2000;
const maxSuggestionWarnings = 20;
const maxSuggestionWarningLength = 500;

const timelineSuggestionStatuses = ["pending", "applied", "rejected"] as const;
export type TimelineSuggestionStatus = (typeof timelineSuggestionStatuses)[number];

export interface TimelineSuggestion {
  /** 服务端签发的建议 id；身份不在外部字符串里，外部建议也只能登记服务端 id。 */
  id: string;
  pluginId: string;
  /** 生成建议的插件/命令注册表代次；代次不同说明命令集已更新，旧建议不能再套用。 */
  pluginGeneration: string;
  canvasPath: string;
  /** 面板草稿基线；面板打开时由调用方给出。 */
  baseDraftRevision?: number;
  /** 磁盘文档基线；无界面路径由调用方给出。 */
  baseDocumentRevision?: string;
  commands: TimelineEditCommand[];
  title: string;
  summary?: string;
  warnings: string[];
  /** 生成时间（epoch 毫秒）。 */
  createdAt: number;
  /** 失效时间（epoch 毫秒）；默认与预览有效期一致。 */
  expiresAt: number;
  status?: TimelineSuggestionStatus;
}

/**
 * 校验建议时的当前目标。
 * 时间轴对象本身不携带画布路径与版本号，因此基线和画布一致性必须由调用方一并给出。
 */
export interface TimelineSuggestionTarget {
  timeline: Timeline;
  canvasPath: string;
  draftRevision?: number;
  documentRevision?: string;
  /** 调用方当前插件/命令注册表代次；给出时建议必须来自同一代次。 */
  pluginGeneration?: string;
}

export type TimelineSuggestionFailureCode = "stale" | "invalid" | "expired" | "canvas-mismatch";

export type TimelineSuggestionValidation =
  | { ok: true; plan: TimelinePlanResult }
  | { ok: false; code: TimelineSuggestionFailureCode; message: string };

export type TimelineSuggestionApplyResult =
  | { ok: true; timeline: Timeline; diff: TimelineDiff; results: TimelineEditResult[] }
  | { ok: false; code: TimelineSuggestionFailureCode; message: string };

function failure(code: TimelineSuggestionFailureCode, message: string): { ok: false; code: TimelineSuggestionFailureCode; message: string } {
  return { ok: false, code, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// ACT: 共享模块两端都要可用，因此不用 node:crypto 的摘要；FNV-1a 足够区分命令集的小改动。
function stableHash(value: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** 编辑命令注册表代次：白名单变化即换代次，旧建议不能套到新命令集上。 */
export function timelineEditRegistryGeneration(): string {
  return `registry-${stableHash(timelinePureEditNames.join("\n"))}`;
}

/** 服务端签发的建议 id；不接受外部自定义身份。 */
export function createTimelineSuggestionId(): string {
  const cryptoObject = globalThis.crypto;
  const suffix = cryptoObject && typeof cryptoObject.randomUUID === "function"
    ? cryptoObject.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `suggestion-${suffix}`;
}

/**
 * 校验建议信封并给出应用计划；不落盘、不写历史。
 *
 * 失败原因：invalid（格式/白名单/参数/命令本身不可应用）、expired（超过 expiresAt）、
 * canvas-mismatch（目标画布不同）、stale（基线、插件代次或状态已变化）。
 */
export function validateTimelineSuggestion(
  target: TimelineSuggestionTarget,
  suggestion: TimelineSuggestion,
  now = Date.now(),
): TimelineSuggestionValidation {
  if (!isPlainObject(suggestion)) return failure("invalid", "建议格式无效");
  if (typeof suggestion.id !== "string" || !suggestionIdPattern.test(suggestion.id)) {
    return failure("invalid", "建议 id 无效；建议 id 必须由服务端签发");
  }
  if (typeof suggestion.pluginId !== "string" || !pluginIdPattern.test(suggestion.pluginId)) {
    return failure("invalid", "建议缺少合法的插件标识");
  }
  if (typeof suggestion.pluginGeneration !== "string" || !pluginGenerationPattern.test(suggestion.pluginGeneration)) {
    return failure("invalid", "建议缺少合法的插件代次");
  }
  if (target.pluginGeneration !== undefined && suggestion.pluginGeneration !== target.pluginGeneration) {
    return failure("stale", "编辑命令集已更新，旧建议不能继续提交；请重新生成建议");
  }
  const status = (suggestion as { status?: unknown }).status;
  if (status !== undefined) {
    if (!timelineSuggestionStatuses.includes(status as TimelineSuggestionStatus)) return failure("invalid", "建议状态无效");
    if (status !== "pending") return failure("stale", "建议已经处理过，不能重复提交；请重新生成建议");
  }
  if (typeof suggestion.title !== "string" || !suggestion.title.trim()) return failure("invalid", "建议标题不能为空");
  if (suggestion.title.length > maxSuggestionTitleLength) {
    return failure("invalid", `建议标题最多 ${maxSuggestionTitleLength} 个字符`);
  }
  if (suggestion.summary !== undefined && (typeof suggestion.summary !== "string" || suggestion.summary.length > maxSuggestionSummaryLength)) {
    return failure("invalid", `建议说明必须是不超过 ${maxSuggestionSummaryLength} 个字符的文本`);
  }
  if (suggestion.warnings !== undefined) {
    if (
      !Array.isArray(suggestion.warnings)
      || suggestion.warnings.length > maxSuggestionWarnings
      || suggestion.warnings.some(warning => typeof warning !== "string" || warning.length > maxSuggestionWarningLength)
    ) {
      return failure("invalid", "建议附带的提示格式无效");
    }
  }
  if (
    typeof suggestion.createdAt !== "number" || !Number.isFinite(suggestion.createdAt)
    || typeof suggestion.expiresAt !== "number" || !Number.isFinite(suggestion.expiresAt)
    || suggestion.expiresAt <= suggestion.createdAt
  ) {
    return failure("invalid", "建议缺少有效的生成/失效时间");
  }
  if (suggestion.expiresAt - suggestion.createdAt > timelineSuggestionMaxTtlMs) {
    return failure("invalid", "建议有效期超过上限，请缩短后重新生成");
  }
  if (now > suggestion.expiresAt) return failure("expired", "建议已过期，请重新生成建议后再提交");

  const suggestionCanvas = typeof suggestion.canvasPath === "string" ? normalizeCanvasPath(suggestion.canvasPath) : "";
  const targetCanvas = typeof target.canvasPath === "string" ? normalizeCanvasPath(target.canvasPath) : "";
  if (!suggestionCanvas || !targetCanvas) return failure("invalid", "建议缺少目标画布");
  if (suggestionCanvas !== targetCanvas) {
    return failure("canvas-mismatch", `建议针对画布 ${suggestionCanvas}，当前画布是 ${targetCanvas}；请重新生成建议`);
  }

  if (suggestion.baseDocumentRevision !== undefined) {
    if (typeof suggestion.baseDocumentRevision !== "string") return failure("invalid", "建议的磁盘基线版本格式无效");
    if (target.documentRevision === undefined) return failure("stale", "无法确认当前磁盘版本，旧建议不能提交；请重新生成建议");
    if (suggestion.baseDocumentRevision !== target.documentRevision) {
      return failure("stale", "时间轴在生成建议后已被修改，旧建议不能提交；请重新生成建议");
    }
  }
  if (suggestion.baseDraftRevision !== undefined) {
    if (typeof suggestion.baseDraftRevision !== "number" || !Number.isInteger(suggestion.baseDraftRevision) || suggestion.baseDraftRevision < 0) {
      return failure("invalid", "建议的草稿基线版本格式无效");
    }
    if (target.draftRevision === undefined) return failure("stale", "无法确认当前草稿版本，旧建议不能提交；请重新生成建议");
    if (suggestion.baseDraftRevision !== target.draftRevision) {
      return failure("stale", "时间轴草稿在生成建议后已被修改，旧建议不能提交；请重新生成建议");
    }
  }

  const commands = suggestion.commands;
  if (!Array.isArray(commands) || !commands.length) return failure("invalid", "建议至少需要一条编辑命令");
  if (commands.length > timelineEditBatchLimit) {
    return failure("invalid", `一条建议最多 ${timelineEditBatchLimit} 条命令（实际 ${commands.length} 条）`);
  }
  for (let index = 0; index < commands.length; index++) {
    const command = commands[index] as { name?: unknown; args?: unknown } | undefined;
    if (!isPlainObject(command)) return failure("invalid", `建议第 ${index + 1} 条命令格式无效`);
    const name = typeof command.name === "string" ? command.name : "";
    const entry = timelineEditEntry(name);
    if (!entry) return failure("invalid", `建议第 ${index + 1} 条命令不在纯编辑白名单内：${name || "未知命令"}`);
    if (!isPlainObject(command.args)) return failure("invalid", `建议第 ${index + 1} 条命令缺少参数对象`);
    try {
      // ACT: 用共享注册表 schema 拒绝未知字段与异常值，建议层不接受任何“顺带执行”的额外数据。
      entry.parameters.parse(command.args);
    } catch (error) {
      return failure("invalid", `建议第 ${index + 1} 条命令（${name}）参数不合法：${errorMessage(error)}`);
    }
  }

  try {
    return { ok: true, plan: planTimelineEdits(target.timeline, commands, target.timeline.timebase) };
  } catch (error) {
    return failure("invalid", `建议无法应用到当前时间轴：${errorMessage(error)}`);
  }
}

/**
 * 只读应用建议：返回下一份时间轴、完整差异与逐项结果，不落盘、不写历史。
 * 调用方（面板复核或服务端提交）必须用既有事务入口提交这份结果。
 */
export function applyTimelineSuggestion(
  target: TimelineSuggestionTarget,
  suggestion: TimelineSuggestion,
  now = Date.now(),
): TimelineSuggestionApplyResult {
  const validated = validateTimelineSuggestion(target, suggestion, now);
  if (!validated.ok) return validated;
  return {
    ok: true,
    timeline: validated.plan.timeline,
    diff: validated.plan.diff,
    results: validated.plan.results,
  };
}