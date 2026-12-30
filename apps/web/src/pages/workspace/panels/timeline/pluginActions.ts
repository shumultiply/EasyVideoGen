import axios from "axios";
import {
  planTimelineEdits,
  timelineEditEntry,
  timelinePureEditNames,
  type Timeline,
  type TimelineEditCommand,
} from "@easyvideogen/node-shared/timeline";
import type { TimelineActionContribution } from "@easyvideogen/tools-scaffold/runtime";
import { useTimelineStore } from "@/stores/timeline";

/**
 * 插件时间轴动作的宿主执行服务。
 *
 * 插件只在元数据里声明“动作 id / 文案 / 需要什么选区 / 引用哪条共享命令”，
 * 选区换算、参数占位符替换、复核与提交都由宿主完成：动作本身不携带可执行代码，
 * 也不能绕开共享命令白名单与面板既有的 commitEdit 提交链（一次撤销、自动保存）。
 */

/** 工具列表接口；Web 唯一的已安装工具清单来源。 */
const toolsApi = "/api/tools/get";

export type PluginActionRequires = "any" | "clips" | "tracks" | "range";
export type PluginActionGroup = "edit" | "subtitle" | "audio" | "analysis" | "other";

/** 工具列表接口返回的一条已安装工具；动作声明来自插件元数据。 */
export interface PluginToolInfo {
  name: string;
  displayName?: string;
  enabled?: boolean;
  loadError?: string;
  timelineActions?: TimelineActionContribution[];
}

/** 收集后的一个可展示动作；key 由插件名与动作 id 组成，跨插件同名也不会互相覆盖。 */
export interface PluginActionEntry {
  key: string;
  pluginName: string;
  pluginDisplayName: string;
  actionId: string;
  label: string;
  description?: string;
  group: PluginActionGroup;
  requires: PluginActionRequires;
  suggestionOnly: boolean;
  command?: { name: string; args: Record<string, unknown> };
  /** 该动作的提示（例如与其它插件动作重名）；展示与建议卡片都要带上。 */
  warnings: string[];
}

export interface PluginActionCatalog {
  actions: PluginActionEntry[];
  warnings: string[];
}

export type PluginToolListLoader = (signal?: AbortSignal) => Promise<PluginToolInfo[]>;

/**
 * 面板当前的可编辑上下文：选区、播放头与入出点由调用方从面板状态取出。
 * 动作执行时宿主会重新读取 Store 里的最新草稿，这里的时间轴只用于解析选区是否仍然存在。
 */
export interface PluginActionContext {
  timeline: Timeline;
  selectedClipIds: readonly string[];
  selectedTrackIds: readonly string[];
  playheadTicks: number;
  range?: { startTicks: number; endTicks: number };
}

export interface ResolvedPluginAction {
  entry: PluginActionEntry;
  enabled: boolean;
  /** 禁用原因分类，供宿主决定提示的严重级别。 */
  code?: "selection" | "command" | "args";
  /** 禁用时给用户看的中文原因。 */
  reason?: string;
  command?: TimelineEditCommand;
}

export type PluginActionExecutionCode =
  | "applied"
  | "suggested"
  | "busy"
  | "cancelled"
  | "disabled"
  | "invalid"
  | "failed";

export interface PluginActionExecutionResult {
  ok: boolean;
  /** 失败一律按警告（琥珀）提示，成功按提示信息展示；红色只属于品牌资产。 */
  tone: "success" | "warning";
  code: PluginActionExecutionCode;
  /** 面向用户的一句话结论，不直接暴露异常与内部标识。 */
  message: string;
  entry: PluginActionEntry;
  command?: TimelineEditCommand;
  suggestionId?: string;
  /** 原始异常只供日志与技术详情，不直接展示给用户。 */
  error?: unknown;
}

const actionGroups: readonly PluginActionGroup[] = ["edit", "subtitle", "audio", "analysis", "other"];
const actionRequires: readonly PluginActionRequires[] = ["any", "clips", "tracks", "range"];
/**
 * 动作参数里的选区占位符（插件元数据声明，例如 { clipId: "$clipId" }）：
 * $clipId/$clipIds 取选中片段，$trackId/$trackIds 取选中轨道，
 * $playheadTicks 取播放头，$startTicks/$endTicks 取入出点。
 * 整个值等于占位符时保留原生类型，嵌入字符串时按文本替换。
 */
const placeholderToken = /\$(clipId|clipIds|trackId|trackIds|playheadTicks|startTicks|endTicks)\b/g;
const wholePlaceholderToken = /^\$(clipId|clipIds|trackId|trackIds|playheadTicks|startTicks|endTicks)$/;

type PlaceholderToken = "clipId" | "clipIds" | "trackId" | "trackIds" | "playheadTicks" | "startTicks" | "endTicks";

function groupOf(action: TimelineActionContribution): PluginActionGroup {
  const group = action.group ?? "other";
  return actionGroups.includes(group) ? group : "other";
}

function requiresOf(action: TimelineActionContribution): PluginActionRequires {
  const requires = action.requires ?? "any";
  return actionRequires.includes(requires) ? requires : "any";
}

/**
 * 从工具元数据收集启用插件的动作。
 *
 * - 禁用插件、加载失败的工具不出任何动作；
 * - 同一动作 id 出现在多个插件时，标签加插件名前缀并给出一条提示，避免用户点错。
 */
export function collectPluginActions(tools: readonly PluginToolInfo[]): PluginActionCatalog {
  const actions: PluginActionEntry[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name) continue;
    if (tool.enabled === false || tool.loadError) continue;
    const pluginDisplayName = typeof tool.displayName === "string" && tool.displayName.trim() ? tool.displayName.trim() : tool.name;
    for (const action of tool.timelineActions ?? []) {
      if (!action || typeof action.id !== "string" || !action.id) continue;
      const command = action.command
        ? { name: action.command.name, args: { ...(action.command.args ?? {}) } }
        : undefined;
      actions.push({
        key: `${tool.name}:${action.id}`,
        pluginName: tool.name,
        pluginDisplayName,
        actionId: action.id,
        label: action.label,
        ...(action.description ? { description: action.description } : {}),
        group: groupOf(action),
        requires: requiresOf(action),
        suggestionOnly: action.suggestionOnly === true,
        ...(command ? { command } : {}),
        warnings: [],
      });
    }
  }
  const byActionId = new Map<string, PluginActionEntry[]>();
  for (const entry of actions) {
    const group = byActionId.get(entry.actionId);
    if (group) group.push(entry);
    else byActionId.set(entry.actionId, [entry]);
  }
  const warnings: string[] = [];
  for (const group of byActionId.values()) {
    if (group.length < 2) continue;
    const label = group[0]!.label;
    const pluginNames = group.map(entry => entry.pluginDisplayName).join("、");
    warnings.push(`动作“${label}”在多个插件中重名（${pluginNames}），已用插件名区分`);
    for (const entry of group) {
      entry.label = `${entry.pluginDisplayName} · ${entry.label}`;
      entry.warnings.push("该动作与其它插件中的动作重名，已用插件名区分");
    }
  }
  return { actions, warnings };
}

let cachedTools: PluginToolInfo[] | undefined;
let settingsBridgeInstalled = false;
const inflightActions = new Map<string, AbortController>();

/** 插件设置更新/刷新后调用：清空动作缓存并取消在途动作；已提交的事务不回滚。 */
export function invalidatePluginActions(): void {
  cachedTools = undefined;
  cancelAllPluginActions();
}

/** 取消所有在途插件动作：只阻止尚未提交的步骤，已经落地的事务不撤回。 */
export function cancelAllPluginActions(): number {
  const controllers = [...inflightActions.values()];
  inflightActions.clear();
  for (const controller of controllers) {
    if (!controller.signal.aborted) controller.abort(new DOMException("插件设置已更新", "AbortError"));
  }
  return controllers.length;
}

/**
 * 现有插件设置事件（安装/启用/扩展更新）到达时清空缓存并取消在途动作。
 * 工具启停面板刷新后同样应调用 invalidatePluginActions()，两处效果一致。
 */
function ensurePluginSettingsBridge() {
  if (settingsBridgeInstalled || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  settingsBridgeInstalled = true;
  window.addEventListener("easyvideogen:plugin-installed", invalidatePluginActions);
  window.addEventListener("easyvideogen:ext-updated", invalidatePluginActions);
}

async function fetchPluginTools(signal?: AbortSignal): Promise<PluginToolInfo[]> {
  let payload: { code?: number; message?: string; data?: { tools?: unknown } };
  try {
    const response = await axios.get<typeof payload>(toolsApi, { signal, headers: { "Cache-Control": "no-cache" } });
    payload = response.data;
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("读取插件列表失败，请稍后重试", { cause: error });
  }
  if (payload?.code !== 200) throw new Error(payload?.message || "读取插件列表失败，请稍后重试");
  const tools = payload.data?.tools;
  if (!Array.isArray(tools)) throw new Error("插件列表格式无效，请刷新插件设置后重试");
  return tools as PluginToolInfo[];
}

/**
 * 读取并收集插件动作。默认读 /api/tools/get，并缓存工具清单；
 * force 用于动作执行前的复核：插件刚被禁用时缓存不能冒充最新状态。
 */
export async function loadPluginTimelineActions(options: {
  signal?: AbortSignal;
  loadTools?: PluginToolListLoader;
  force?: boolean;
} = {}): Promise<PluginActionCatalog> {
  ensurePluginSettingsBridge();
  let tools = cachedTools;
  if (!tools || options.force) {
    tools = await (options.loadTools ?? fetchPluginTools)(options.signal);
    cachedTools = tools;
  }
  return collectPluginActions(tools);
}

function findClip(timeline: Timeline, clipId: string): boolean {
  return timeline.tracks.some(track => track.clips.some(clip => clip.id === clipId));
}

function findTrack(timeline: Timeline, trackId: string): boolean {
  return timeline.tracks.some(track => track.id === trackId);
}

function existingIds(ids: readonly string[], exists: (id: string) => boolean): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !id || seen.has(id) || !exists(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function validRange(range: PluginActionContext["range"]): { startTicks: number; endTicks: number } | undefined {
  if (!range) return undefined;
  const { startTicks, endTicks } = range;
  if (!Number.isSafeInteger(startTicks) || !Number.isSafeInteger(endTicks)) return undefined;
  if (startTicks < 0 || endTicks <= startTicks) return undefined;
  return { startTicks, endTicks };
}

function collectPlaceholders(value: unknown, into: Set<PlaceholderToken>) {
  if (typeof value === "string") {
    for (const match of value.matchAll(placeholderToken)) into.add(match[1] as PlaceholderToken);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPlaceholders(item, into);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectPlaceholders(item, into);
  }
}

function substitutePlaceholders(value: unknown, values: Record<PlaceholderToken, unknown>): unknown {
  if (typeof value === "string") {
    const whole = wholePlaceholderToken.exec(value);
    if (whole) return values[whole[1] as PlaceholderToken];
    return value.replace(placeholderToken, token => String(values[token.slice(1) as PlaceholderToken]));
  }
  if (Array.isArray(value)) return value.map(item => substitutePlaceholders(item, values));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitutePlaceholders(item, values)]));
  }
  return value;
}

function disabledAction(entry: PluginActionEntry, code: "selection" | "command" | "args", reason: string): ResolvedPluginAction {
  return { entry, enabled: false, code, reason };
}

/**
 * 按 requires 与参数占位符把当前选区/播放头/入出点解析成一条原生命令。
 * 缺选区、参数不合法或命令不在共享目录时返回禁用与中文原因，调用方据此置灰而不是执行。
 */
export function resolvePluginAction(entry: PluginActionEntry, context: PluginActionContext): ResolvedPluginAction {
  const clipIds = existingIds(context.selectedClipIds, id => findClip(context.timeline, id));
  const trackIds = existingIds(context.selectedTrackIds, id => findTrack(context.timeline, id));
  const range = validRange(context.range);
  if (entry.requires === "clips" && !clipIds.length) return disabledAction(entry, "selection", "请先在时间轴上选择片段");
  if (entry.requires === "tracks" && !trackIds.length) return disabledAction(entry, "selection", "请先选择一条轨道");
  if (entry.requires === "range" && !range) return disabledAction(entry, "selection", "请先在时间轴上设置入点和出点范围");
  const command = entry.command;
  if (!command) return disabledAction(entry, "command", "该插件动作没有可执行的编辑命令，暂时无法使用");

  const needed = new Set<PlaceholderToken>();
  collectPlaceholders(command.args, needed);
  if ((needed.has("clipId") || needed.has("clipIds")) && !clipIds.length) {
    return disabledAction(entry, "selection", "请先选择一个片段");
  }
  if ((needed.has("trackId") || needed.has("trackIds")) && !trackIds.length) {
    return disabledAction(entry, "selection", "请先选择一条轨道");
  }
  if ((needed.has("startTicks") || needed.has("endTicks")) && !range) {
    return disabledAction(entry, "selection", "请先在时间轴上设置入点和出点范围");
  }
  if (needed.has("playheadTicks") && (!Number.isFinite(context.playheadTicks) || context.playheadTicks < 0)) {
    return disabledAction(entry, "selection", "时间轴播放头位置无效，请先移动播放头");
  }

  // 多选时 $clipId/$trackId 取第一个，批量命令应改用 $clipIds/$trackIds。
  const values: Record<PlaceholderToken, unknown> = {
    clipId: clipIds[0],
    clipIds,
    trackId: trackIds[0],
    trackIds,
    playheadTicks: context.playheadTicks,
    startTicks: range?.startTicks,
    endTicks: range?.endTicks,
  };
  const args = substitutePlaceholders(command.args, values) as Record<string, unknown>;

  const definition = timelineEditEntry(command.name);
  if (!definition || !(timelinePureEditNames as readonly string[]).includes(command.name)) {
    return disabledAction(entry, "command", "插件动作引用了不可用的时间轴命令，暂时无法使用");
  }
  if (!definition.parameters.safeParse(args).success) {
    return disabledAction(entry, "args", "插件动作的参数与当前选择不匹配，暂时无法使用");
  }
  return { entry, enabled: true, command: { name: command.name, args } };
}

function failure(
  entry: PluginActionEntry,
  code: Exclude<PluginActionExecutionCode, "applied" | "suggested">,
  message: string,
  error?: unknown,
): PluginActionExecutionResult {
  return { ok: false, tone: "warning", code, message, entry, ...(error !== undefined ? { error } : {}) };
}

function cancelled(entry: PluginActionEntry, error?: unknown): PluginActionExecutionResult {
  return failure(entry, "cancelled", "插件动作已取消，本次没有修改时间轴", error);
}

/** 时间轴命令自身的中文失败原因可以直接给用户；没有可读原因时退回统一提示。 */
function commandFailureMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message.trim() : "";
  return detail ? `插件动作没有应用：${detail}` : "插件动作没有应用，本次没有修改时间轴";
}

function linkAbort(external?: AbortSignal): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  if (!external) return { controller, cleanup: () => {} };
  if (external.aborted) {
    controller.abort(external.reason);
    return { controller, cleanup: () => {} };
  }
  const onAbort = () => controller.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });
  return { controller, cleanup: () => external.removeEventListener("abort", onAbort) };
}

export interface PluginActionExecuteOptions {
  signal?: AbortSignal;
  /** 工具清单来源；缺省读 /api/tools/get，测试与宿主可注入。 */
  loadTools?: PluginToolListLoader;
}

/**
 * 执行一个插件动作。
 *
 * 提交前重新读一遍插件清单与最新草稿：插件已停用、动作已移除、命令离开白名单或选区失效都拒绝且零提交。
 * 非建议动作走共享命令目录计划后交给面板既有 commitEdit（一条历史、一次撤销）；
 * suggestionOnly 动作只把命令与差异放进 pendingSuggestions，等用户复核后才提交。
 * 取消 signal 或 cancelAllPluginActions() 只阻止尚未提交的步骤——已经提交的事务不回滚。
 */
export async function executePluginAction(
  entry: PluginActionEntry,
  context: PluginActionContext,
  options: PluginActionExecuteOptions = {},
): Promise<PluginActionExecutionResult> {
  if (inflightActions.has(entry.key)) return failure(entry, "busy", "该插件动作正在执行，请稍候再试");
  const { controller, cleanup } = linkAbort(options.signal);
  inflightActions.set(entry.key, controller);
  const signal = controller.signal;
  try {
    if (signal.aborted) return cancelled(entry);
    let catalog: PluginActionCatalog;
    try {
      catalog = await loadPluginTimelineActions({
        force: true,
        signal,
        ...(options.loadTools ? { loadTools: options.loadTools } : {}),
      });
    } catch (error) {
      if (signal.aborted) return cancelled(entry, error);
      return failure(entry, "failed", "读取插件状态失败，本次插件动作没有执行；请稍后重试", error);
    }
    if (signal.aborted) return cancelled(entry);
    const current = catalog.actions.find(action => action.key === entry.key);
    if (!current) return failure(entry, "disabled", "插件已停用或动作已被移除，本次没有修改时间轴");

    const store = useTimelineStore();
    const before = store.timeline;
    const resolved = resolvePluginAction(current, { ...context, timeline: before });
    if (!resolved.enabled || !resolved.command) {
      return failure(current, resolved.code === "selection" ? "disabled" : "invalid",
        resolved.reason ?? "当前选择不满足动作要求，本次没有修改时间轴");
    }
    const command = resolved.command;
    if (signal.aborted) return cancelled(current);
    let plan;
    try {
      plan = planTimelineEdits(before, [command], before.timebase);
    } catch (error) {
      return failure(current, "failed", commandFailureMessage(error), error);
    }
    if (signal.aborted) return cancelled(current);
    if (current.suggestionOnly) {
      const suggestionId = `plugin-${current.pluginName}-${current.actionId}`;
      store.stageSuggestion({
        suggestionId,
        title: current.label,
        ...(current.description ? { summary: current.description } : {}),
        commands: [command],
        diff: plan.diff,
        warnings: [...current.warnings],
      });
      return {
        ok: true,
        tone: "success",
        code: "suggested",
        message: "插件建议已加入复核列表，确认后才会修改时间轴",
        entry: current,
        command,
        suggestionId,
      };
    }
    try {
      // ACT: 只走面板既有提交链：一次撤销、自动保存；插件动作不另开写入口。
      store.commitDraftEdit(plan.timeline, before, {
        affectedClipIds: plan.diff.affectedClipIds,
        affectedTrackIds: plan.diff.affectedTrackIds,
      });
    } catch (error) {
      return failure(current, "failed", commandFailureMessage(error), error);
    }
    return {
      ok: true,
      tone: "success",
      code: "applied",
      message: "插件动作已应用，可用撤销回退",
      entry: current,
      command,
    };
  } finally {
    inflightActions.delete(entry.key);
    cleanup();
  }
}