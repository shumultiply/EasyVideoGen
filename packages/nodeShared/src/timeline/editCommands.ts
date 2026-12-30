import { diffTimeline, type TimelineDiff, type TimelineDiffChange } from "./diff.ts";
import type { Timeline } from "./types.ts";
import { timelineEditBatchLimit, timelinePureEditNames } from "./editNames.ts";
import { applyTimelineCommandToDraft, cloneTimeline, finalizeTimelineDraft } from "./ops.ts";
// ACT: 装配点在这里登记轨道/字幕/关键帧三族处理函数，ops 不再静态导入它们。
import "./editAssembly.ts";

/**
 * Agent 与手动共用的纯编辑执行层（只改内存，不读写磁盘）。
 *
 * 命令语义只有一份：timelineOps.applyTimelineCommandToDraft 对已克隆的 draft 应用单条命令。
 * - 单条入口 applyTimelineCommand：clone 一次 → applyTimelineCommandToDraft → finalize 一次；
 * - 批量入口 applyTimelineEditBatch：clone 一次 → 逐条 applyTimelineCommandToDraft（复用同一 draft）
 *   → finalize 一次。批量里每条命令不再各自 clone/validate，成功后调用方一次 CAS 提交、一次撤销。
 * - 批量只接受同一目标、同一基线的纯编辑；生成、导出、改名、外部动作不在白名单内。
 * - 任一命令失败即整体抛出，调用方保持原时间轴（零落盘）；返回结果保持逐项顺序。
 * - 预览用同一组函数算出“下一份时间轴 + 完整差异”，提交阶段直接应用这份结果，
 *   不在提交时重新解释命令，因此新增片段 id 与预览一致。
 */

export interface TimelineCommandResult {
  timeline: Timeline;
  outcome: unknown;
}

export interface TimelineEditResult {
  index: number;
  name: string;
  outcome: unknown;
}

export interface TimelinePreviewResult {
  ok: boolean;
  /** 单条预览的命令名；批量预览用 commands 表达。 */
  name?: string;
  commands?: readonly { name: string; args: Record<string, unknown> }[];
  durationDeltaTicks: number;
  changes: TimelineDiffChange[];
  affectedClipIds: string[];
  affectedTrackIds: string[];
  /** 预览阶段生成的新片段 id；提交应用同一结果时这些 id 保持不变。 */
  addedClipIds: string[];
  removedClipIds: string[];
  error?: { code: string; message: string };
}

export interface TimelinePlanResult {
  timeline: Timeline;
  diff: TimelineDiff;
  results: TimelineEditResult[];
}

export class TimelineBatchError extends Error {
  readonly index: number;
  readonly operation: string;

  constructor(index: number, operation: string, reason: string) {
    super(`批量编辑第 ${index + 1} 项（${operation || "未知命令"}）失败，整批未提交：${reason}`);
    this.name = "TimelineBatchError";
    this.index = index;
    this.operation = operation;
  }
}

/**
 * 可并入原子批次的纯编辑命令白名单：只读写传入的时间轴，应用后仍是同一目标、同一基线。
 * 生成、导出、改名、读取快照都不在内。insertClip / relinkClipAsset 的素材采用门由服务端在
 * 批量下发前逐条复核（apps/server/src/agent/tools/timeline.ts），任一未采用整批拒绝、零写盘，
 * 因此它们可以安全并入 Web 侧批量的纯内存应用。
 */
// ACT: 白名单只从 nodeShared 单一导出，Web 不维护第二份清单。
export const batchTimelineEditNames = timelinePureEditNames;

const batchEditNames = new Set<string>(batchTimelineEditNames);
// ACT: 批量上限与服务端 zod 校验共用同一跨端常量，避免两端数值漂移。
const maxBatchEdits = timelineEditBatchLimit;

export interface TimelineEditCommand {
  name: string;
  args: Record<string, unknown>;
}

function assertBatchEdit(edits: readonly TimelineEditCommand[]) {
  if (!edits.length) throw new Error("批量编辑至少需要一条命令");
  if (edits.length > maxBatchEdits) throw new Error(`一次最多批量执行 ${maxBatchEdits} 条命令（实际 ${edits.length} 条）`);
  for (let index = 0; index < edits.length; index++) {
    const name = typeof edits[index]!.name === "string" ? edits[index]!.name : "";
    if (!batchEditNames.has(name)) {
      throw new TimelineBatchError(index, name, "只接受同一基线上的纯编辑命令；生成、导出、改名与外部动作不能并入批次");
    }
  }
}

/** 批量纯编辑：同一份基线、同一目标，任一项失败整体不返回新时间轴。 */
export function applyTimelineEditBatch(
  timeline: Timeline,
  edits: readonly TimelineEditCommand[],
  timebase: number,
): { timeline: Timeline; results: TimelineEditResult[] } {
  assertBatchEdit(edits);
  const draft = cloneTimeline(timeline);
  const results: TimelineEditResult[] = [];
  for (let index = 0; index < edits.length; index++) {
    const edit = edits[index]!;
    try {
      const outcome = applyTimelineCommandToDraft(draft, edit.name, edit.args ?? {}, timebase);
      results.push({ index, name: edit.name, outcome });
    } catch (error) {
      throw new TimelineBatchError(index, edit.name, error instanceof Error ? error.message : String(error));
    }
  }
  try {
    // ACT: 整批只在最后重算时长并做一次契约校验；中途失败的 draft 直接丢弃，原时间轴不受影响。
    return { timeline: finalizeTimelineDraft(draft, { before: timeline }), results };
  } catch (error) {
    const last = edits[edits.length - 1]!;
    throw new TimelineBatchError(
      edits.length - 1,
      last.name,
      `整批应用后的时间轴未通过契约校验：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function applyTimelineCommand(timeline: Timeline, name: string, args: Record<string, unknown>, timebase: number): TimelineCommandResult {
  const draft = cloneTimeline(timeline);
  const outcome = applyTimelineCommandToDraft(draft, name, args, timebase);
  return { timeline: finalizeTimelineDraft(draft, { before: timeline }), outcome };
}

/**
 * 批量纯编辑的“计划”：下一份时间轴、完整差异与逐项结果。
 * 预览暂存与提交都消费这一份结果；成功返回后调用方不要再重算。
 */
export function planTimelineEdits(
  timeline: Timeline,
  edits: readonly TimelineEditCommand[],
  timebase: number,
): TimelinePlanResult {
  const applied = applyTimelineEditBatch(timeline, edits, timebase);
  return { timeline: applied.timeline, results: applied.results, diff: diffTimeline(timeline, applied.timeline) };
}

export function previewResultFromPlan(plan: TimelinePlanResult, commands: readonly TimelineEditCommand[]): TimelinePreviewResult {
  const addedClipIds = plan.diff.changes
    .filter(change => change.target === "clip" && change.kind === "added")
    .map(change => change.id);
  const removedClipIds = plan.diff.changes
    .filter(change => change.target === "clip" && change.kind === "removed")
    .map(change => change.id);
  return {
    ok: true,
    ...(commands.length === 1 ? { name: commands[0]!.name } : { commands }),
    durationDeltaTicks: plan.diff.durationDeltaTicks,
    changes: plan.diff.changes,
    affectedClipIds: plan.diff.affectedClipIds,
    affectedTrackIds: plan.diff.affectedTrackIds,
    addedClipIds,
    removedClipIds,
  };
}

/**
 * 只读预览：在克隆上按序应用整批纯编辑，返回完整差异；不提交、不写历史、不落盘。
 * 与提交共用 planTimelineEdits，避免“预览一套、提交一套”。
 */
export function previewTimelineEdits(
  timeline: Timeline,
  edits: readonly TimelineEditCommand[],
  timebase: number,
): TimelinePreviewResult {
  try {
    return previewResultFromPlan(planTimelineEdits(timeline, edits, timebase), [...edits]);
  } catch (error) {
    const batchError = error instanceof TimelineBatchError ? error : undefined;
    return {
      ok: false,
      ...(edits.length === 1 ? { name: edits[0]!.name } : { commands: [...edits] }),
      durationDeltaTicks: 0,
      changes: [],
      affectedClipIds: [],
      affectedTrackIds: [],
      addedClipIds: [],
      removedClipIds: [],
      error: {
        code: batchError ? "invalid_edit" : "invalid",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** 单条命令预览；参数校验失败也走同一结构，方便调用方统一处理。 */
export function previewTimelineCommand(
  timeline: Timeline,
  name: string,
  args: Record<string, unknown>,
  timebase: number,
): TimelinePreviewResult {
  return previewTimelineEdits(timeline, [{ name, args }], timebase);
}