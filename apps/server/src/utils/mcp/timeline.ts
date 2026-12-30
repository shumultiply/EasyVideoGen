import { z } from "zod";
import { normalizeCanvasPath, timelineEditBatchLimit, timelinePureEditNames, type TimelineEditCommand } from "@easyvideogen/node-shared/timeline";
import {
  createTimelineSuggestion, discardTimelineSuggestion, markTimelineSuggestionApplied, readTimelineSuggestionStatus,
  registerTimelineSuggestion, resolveTimelineSuggestion, type TimelineSuggestionContext,
} from "@/agent/runtime/timelineSuggestions";
import {
  applyHeadlessTimeline,
  previewHeadlessTimeline,
  readHeadlessTimeline,
  TimelineEditHostError,
  undoHeadlessTransaction,
} from "../media/timelineEditHost";
import { readTimelineSnapshot } from "../media/timelineSnapshot";

/**
 * MCP 对外的时间轴读/预览/建议/受控写。
 *
 * 边界：
 * - 只操作工作区里已保存的时间轴文档，规则来自 nodeShared，落盘、迁移备份、整份文档 CAS 与预览校验都在 timelineEditHost；
 *   本模块只做参数校验、工作区解析结果接收、基线核对与错误中文化，不复制任何编辑语义。
 * - timelineGet/timelinePreview/timelineSuggest/timelineSuggestionStatus 只读：读磁盘快照、在内存里算预览、生成待复核建议
 *   或查询进程内建议状态，都不写盘、不生成、不导出、不产生费用。
 * - 建议账本复用 agent/runtime/timelineSuggestions：只在进程内保存，重启后提交返回 409，提交仍按预览 id 走无界面写入口。
 * - timelineApply/timelineApplySuggestion/timelineUndo 必须提供预期 revision、previewId、建议 id 或事务回执，时间轴被他人改过就返回冲突而不是覆盖。
 */

const directorySchema = z.string().min(1).max(4096).optional()
  .describe("工作目录绝对路径；省略时用 target.directory 或已打开项目的工作区");

// ACT: 与无界面宿主同口径的入口校验：画布身份必须是工作区相对路径，不能借绝对路径或上级目录写出孤立条目。
const canvasPathSchema = z.string().min(1).max(4096)
  .refine(value => {
    const normalized = normalizeCanvasPath(value);
    return !!normalized
      && !/^[a-z][a-z\d+.-]*:/i.test(value)
      && !value.startsWith("/")
      && !value.startsWith("\\")
      && !normalized.split("/").some(part => part === "..");
  }, "canvasPath 必须是工作区相对画布路径，不能是绝对路径或包含上级目录");

const timelineEditSchema = z.strictObject({
  name: z.enum(timelinePureEditNames).describe("纯编辑命令名；可用内置 Agent 的 listCommands 查询参数结构"),
  args: z.record(z.string(), z.unknown()).describe("该命令的参数对象"),
});

const timelineEditsSchema = z.array(timelineEditSchema)
  .min(1, "edits 至少需要一条编辑命令")
  .max(timelineEditBatchLimit, `edits 一次最多 ${timelineEditBatchLimit} 条命令`)
  .describe("按顺序应用的纯编辑命令；任一失败整批不落盘");

const timelineGetSchema = z.strictObject({
  directory: directorySchema,
  canvasPath: canvasPathSchema,
});

const timelinePreviewSchema = z.strictObject({
  directory: directorySchema,
  canvasPath: canvasPathSchema,
  edits: timelineEditsSchema,
});

// ACT: 建议与既有编辑入口复用同一批纯编辑命令；commands 对齐 Agent 工具名，edits 对齐 MCP 时间轴入口，二者只能给一组。
const timelineSuggestSchema = z.strictObject({
  directory: directorySchema,
  canvasPath: canvasPathSchema,
  commands: timelineEditsSchema.optional()
    .describe("要交给用户复核的纯编辑命令；与 edits 二选一"),
  edits: timelineEditsSchema.optional()
    .describe("要交给用户复核的纯编辑命令；与 commands 二选一"),
  title: z.string().trim().min(1).max(200).optional()
    .describe("建议标题：一句话说明这次改什么；省略时按命令自动生成"),
  summary: z.string().trim().max(2000).optional()
    .describe("建议说明：给用户复核时展示的改动理由与影响范围"),
}).refine(value => (value.commands === undefined) !== (value.edits === undefined), {
  message: "commands 与 edits 二选一，且至少提供一组命令",
  path: ["edits"],
});

const timelineApplySuggestionSchema = z.strictObject({
  directory: directorySchema,
  canvasPath: canvasPathSchema,
  suggestionId: z.string().trim().min(1).max(128)
    .describe("timelineSuggest 返回的建议 id；建议只在本进程内有效"),
});

// ACT: 状态查询只读进程内账本，不需要工作区或画布路径；建议 id 是本进程签发的字符串。
const timelineSuggestionStatusSchema = z.strictObject({
  suggestionId: z.string().trim().min(1).max(128)
    .describe("timelineSuggest 返回的建议 id；建议只在本进程内有效"),
});

const timelineApplySchema = z.strictObject({
  directory: directorySchema,
  canvasPath: canvasPathSchema,
  edits: timelineEditsSchema,
  previewId: z.string().min(1).max(256).optional()
    .describe("timelinePreview 返回的预览 id；提供时提交预览算出的同一份结果"),
  expectedRevision: z.string().max(128).optional()
    .describe("timelineGet 返回的 revision；当前文档不是该版本时整批拒绝"),
});

const timelineUndoSchema = z.strictObject({
  directory: directorySchema,
  canvasPath: canvasPathSchema,
  transactionId: z.string().min(1).max(256)
    .describe("timelineApply 回执里的 transaction.transactionId；只在该事务仍是最近一笔时成功"),
});

function describeIssue(issue: z.core.$ZodIssue) {
  if (typeof issue.message === "string" && /[\u4e00-\u9fff]/.test(issue.message)) return issue.message;
  if (issue.code === "invalid_type") return "缺少必填字段或类型不正确";
  if (issue.code === "unrecognized_keys") return `未支持的字段：${(issue as { keys?: string[] }).keys?.join("、") ?? "未知"}`;
  if (issue.code === "too_big") return "超出允许范围";
  if (issue.code === "too_small") return "低于允许范围";
  if (issue.code === "invalid_value") return "取值不在允许范围";
  return "格式不正确";
}

function parseArgs<T>(schema: z.ZodType<T>, input: unknown, toolName: string): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const field = issue?.path.length ? issue.path.join(".") : "参数";
  throw new Error(`${toolName} 参数不符合要求：${field}（${issue ? describeIssue(issue) : "校验失败"}）`);
}

function conflict(message: string, data?: Record<string, unknown>) {
  return new TimelineEditHostError(message, "TIMELINE_EDIT_CONFLICT", 409, data);
}

function staleRevision(expectedRevision: string, currentRevision: string) {
  return conflict("时间轴在读取或预览后已被修改，本次编辑未落盘；请重新读取或重新预览后再提交", {
    reason: "revision-changed",
    expectedRevision,
    currentRevision,
  });
}

export interface TimelineMcpTool {
  name: string;
  description: string;
  parameters: z.ZodType;
  execute(directory: string, input: unknown): Promise<unknown>;
}

export async function executeTimelineGet(directory: string, input: unknown) {
  const args = parseArgs(timelineGetSchema, input, "timelineGet");
  const canvasPath = normalizeCanvasPath(args.canvasPath);
  // ACT: 读取走只读快照入口：契约校验失败或版本高于当前契约时仍是可读状态，不会因为“不能写”而拒绝读取。
  const snapshot = await readTimelineSnapshot(directory, args.canvasPath);
  return {
    canvasPath,
    status: snapshot.status,
    revision: snapshot.revision,
    issues: snapshot.issues,
    timebase: snapshot.timeline.timebase,
    fps: snapshot.timeline.fps,
    durationTicks: snapshot.timeline.duration?.ticks ?? 0,
    timeline: snapshot.timeline,
  };
}

export async function executeTimelinePreview(directory: string, input: unknown) {
  const args = parseArgs(timelinePreviewSchema, input, "timelinePreview");
  const preview = await previewHeadlessTimeline(directory, args.canvasPath, args.edits);
  return { canvasPath: normalizeCanvasPath(args.canvasPath), ...preview };
}

/** 建议的目标基线来自已保存快照；MCP 没有面板草稿，执行入口固定为 headless。 */
async function readSuggestionContext(directory: string, canvasPath: string): Promise<TimelineSuggestionContext> {
  const snapshot = await readHeadlessTimeline(directory, canvasPath);
  return { timeline: snapshot.timeline, canvasPath: snapshot.canvasPath, documentRevision: snapshot.revision, source: "headless" };
}

export async function executeTimelineSuggest(directory: string, input: unknown) {
  const args = parseArgs(timelineSuggestSchema, input, "timelineSuggest");
  const commands = (args.commands ?? args.edits) as TimelineEditCommand[];
  const context = await readSuggestionContext(directory, args.canvasPath);
  const suggestion = createTimelineSuggestion(context, {
    commands,
    title: args.title ?? `时间轴修改建议：${commands.length} 条命令`,
    ...(args.summary ? { summary: args.summary } : {}),
  });
  // ACT: 预览仍由既有无界面入口计算；提交建议时应用同一份结果，新增片段 id 与复核时看到的一致。
  const preview = await previewHeadlessTimeline(directory, args.canvasPath, suggestion.commands);
  registerTimelineSuggestion(suggestion, preview.previewId, context.source);
  return {
    canvasPath: normalizeCanvasPath(args.canvasPath),
    suggestionId: suggestion.id,
    previewId: preview.previewId,
    suggestion,
    diff: {
      changes: preview.changes,
      durationDeltaTicks: preview.durationDeltaTicks,
      affectedClipIds: preview.affectedClipIds,
      affectedTrackIds: preview.affectedTrackIds,
    },
    warnings: suggestion.warnings,
  };
}

/** 只读查询建议状态；不依赖页面打开，也不修改账本。 */
export async function executeTimelineSuggestionStatus(_directory: string, input: unknown) {
  const args = parseArgs(timelineSuggestionStatusSchema, input, "timelineSuggestionStatus");
  return readTimelineSuggestionStatus(args.suggestionId);
}

export async function executeTimelineApplySuggestion(directory: string, input: unknown) {
  const args = parseArgs(timelineApplySuggestionSchema, input, "timelineApplySuggestion");
  const context = await readSuggestionContext(directory, args.canvasPath);
  // ACT: 过期、未知、基线/画布/命令集代次变化都在这里返回 409，失败的建议立即作废，不复用旧基线重试。
  const resolved = resolveTimelineSuggestion(context, args.suggestionId);
  let applied: Awaited<ReturnType<typeof applyHeadlessTimeline>>;
  try {
    applied = await applyHeadlessTimeline(directory, args.canvasPath, resolved.suggestion.commands, { previewId: resolved.previewId });
  } catch (error) {
    // ACT: 预览已被消费或基线已变，同一条建议重试没有意义，直接作废。
    discardTimelineSuggestion(args.suggestionId);
    throw error;
  }
  markTimelineSuggestionApplied(args.suggestionId);
  return {
    canvasPath: normalizeCanvasPath(args.canvasPath),
    suggestionId: args.suggestionId,
    previewId: resolved.previewId,
    documentRevision: applied.revision,
    transaction: applied.transaction,
    results: applied.results,
    diff: applied.diff,
  };
}

export async function executeTimelineApply(directory: string, input: unknown) {
  const args = parseArgs(timelineApplySchema, input, "timelineApply");
  if (!args.previewId && args.expectedRevision === undefined) {
    throw new Error("timelineApply 必须提供 previewId 或 expectedRevision：请先读取当前时间轴取得 revision，或先预览取得 previewId");
  }
  const applied = await applyWithRevisionGuard(directory, args);
  return {
    canvasPath: normalizeCanvasPath(args.canvasPath),
    documentRevision: applied.revision,
    transaction: applied.transaction,
    results: applied.results,
    diff: applied.diff,
  };
}

export async function executeTimelineUndo(directory: string, input: unknown) {
  const args = parseArgs(timelineUndoSchema, input, "timelineUndo");
  const undone = await undoHeadlessTransaction(directory, args.canvasPath, args.transactionId);
  return {
    canvasPath: normalizeCanvasPath(args.canvasPath),
    undone: true,
    documentRevision: undone.revision,
    transaction: undone.transaction,
    diff: undone.diff,
  };
}

/**
 * ACT: 只带 expectedRevision 时先用同一批命令生成预览，把预览基线与预期 revision 比对；
 * 命中后再按 previewId 提交，落盘仍由宿主在同一文件锁内做整份文档 CAS，读取与提交之间被改写会返回冲突。
 */
async function applyWithRevisionGuard(directory: string, args: z.output<typeof timelineApplySchema>) {
  if (args.previewId) {
    if (args.expectedRevision !== undefined) {
      const current = await readHeadlessTimeline(directory, args.canvasPath);
      if (current.revision !== args.expectedRevision) throw staleRevision(args.expectedRevision, current.revision);
    }
    return applyHeadlessTimeline(directory, args.canvasPath, args.edits, { previewId: args.previewId });
  }
  const preview = await previewHeadlessTimeline(directory, args.canvasPath, args.edits);
  if (preview.baseRevision !== args.expectedRevision) throw staleRevision(args.expectedRevision!, preview.baseRevision);
  return applyHeadlessTimeline(directory, args.canvasPath, args.edits, { previewId: preview.previewId });
}

export const timelineMcpTools: readonly TimelineMcpTool[] = [
  {
    name: "timelineGet",
    description: "读取画布已保存的时间轴快照（只读）：status、revision、timebase、fps、时长与全部轨道片段。写操作先用本工具取得 revision；工作目录用 target.directory 或 args.directory 指定。",
    parameters: timelineGetSchema,
    execute: executeTimelineGet,
  },
  {
    name: "timelinePreview",
    description: "只读预览一批纯编辑命令的完整差异、受影响对象与 previewId，不写盘；确认后把 previewId 传给 timelineApply 提交同一份结果。",
    parameters: timelinePreviewSchema,
    execute: executeTimelinePreview,
  },
  {
    name: "timelineSuggest",
    description: "只读生成一条时间轴修改建议：按共享纯编辑规则校验命令、画布与基线，用既有预览入口算出完整差异，返回 suggestionId、previewId、差异与提示；不写盘、不产生撤销记录。建议交给用户复核，确认后用 timelineApplySuggestion 提交同一份结果；建议有效期有限，过期或基线变化后需要重新生成。",
    parameters: timelineSuggestSchema,
    execute: executeTimelineSuggest,
  },
  {
    name: "timelineSuggestionStatus",
    description: "只读查询一条时间轴修改建议的当前状态：pending 表示等待用户复核，applied 表示用户已接受并已落盘，unknown 表示建议已被拒绝、已过期或不存在。用于回答「用户是否已接受建议」，不修改账本，也不依赖页面是否打开。",
    parameters: timelineSuggestionStatusSchema,
    execute: executeTimelineSuggestionStatus,
  },
  {
    name: "timelineApply",
    description: "受控提交一批纯编辑命令到已保存的时间轴（需要管理令牌）：必须提供 expectedRevision 或 previewId；时间轴在读取/预览后被修改会返回冲突，不覆盖他人写入。返回 documentRevision、transaction 回执与差异。",
    parameters: timelineApplySchema,
    execute: executeTimelineApply,
  },
  {
    name: "timelineApplySuggestion",
    description: "提交 timelineSuggest 生成的建议（需要管理令牌）：按建议 id 复核基线、画布与有效期后，用建议绑定的预览提交同一份结果，返回 documentRevision、transaction 回执与 suggestionId。建议已过期、已被提交过、基线已变化或进程重启后返回冲突，需重新生成建议。",
    parameters: timelineApplySuggestionSchema,
    execute: executeTimelineApplySuggestion,
  },
  {
    name: "timelineUndo",
    description: "撤销自己刚提交的时间轴事务（需要管理令牌）：transactionId 来自 timelineApply 回执；事务之后文档又被修改时拒绝撤销。",
    parameters: timelineUndoSchema,
    execute: executeTimelineUndo,
  },
];
