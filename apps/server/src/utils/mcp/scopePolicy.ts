import { requiredCapabilitiesForToolCall } from "../../agent/runtime/authorization";

/** MCP 请求 scope：普通只读令牌为 read，携带管理令牌才是 manage。 */
export type McpScope = "read" | "manage";
export type AppOperationAccess = "read" | "write";

/** 应用操作按真实 HTTP 方法判定读写：GET 只查询，其余都会改变应用状态。 */
export function appOperationAccess(method: string): AppOperationAccess {
  return method === "GET" ? "read" : "write";
}

export function isReadOnlyAppOperation(method: string) {
  return appOperationAccess(method) === "read";
}

/** listAppOperations 的可见集合：read scope 只公布查询类操作，manage 保持全部。 */
export function visibleAppOperations<T extends { method: string }>(scope: McpScope, operations: readonly T[]): readonly T[] {
  return scope === "manage" ? operations : operations.filter(operation => isReadOnlyAppOperation(operation.method));
}

// MCP 自己的固定工具不经过插件能力映射，按真实动作登记；writeDocument/updateSettings/runAgent 会写内容、改设置或驱动内置 Agent。
// 时间轴专项：timelineGet/timelinePreview/timelineSuggest/timelineSuggestionStatus 只读已保存文档、
// 内存预览、进程内建议账本与建议状态，timelineApply/timelineApplySuggestion/timelineUndo 会写盘，仅管理令牌可用。
const fixedToolAccess: Record<string, AppOperationAccess> = {
  getAppState: "read",
  openProject: "read",
  switchPanel: "read",
  getDocument: "read",
  openDocument: "read",
  getSettings: "read",
  listAppOperations: "read",
  timelineGet: "read",
  timelinePreview: "read",
  timelineSuggest: "read",
  timelineSuggestionStatus: "read",
  writeDocument: "write",
  updateSettings: "write",
  runAgent: "write",
  timelineApply: "write",
  timelineApplySuggestion: "write",
  timelineUndo: "write",
};

const readWorkspaceFileActions = new Set(["list", "readBinary"]);

// ACT: MCP 工具统一包成 {target, args}；scope 判定必须看 args 里的真实动作，不能只看工具名。
function actionArgs(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const value = input as Record<string, unknown>;
  return value.args && typeof value.args === "object" && !Array.isArray(value.args) ? value.args as Record<string, unknown> : value;
}

function readOnlyDenied() {
  return "只读令牌不能执行该操作：它需要写文件、改动画布或时间轴、触发生成/导出、外发或调用内置 Agent。请改用管理令牌。";
}

/**
 * 唯一的 MCP scope 判定入口：工具列表过滤与每个工具的执行包装都用它。
 * ACT: read scope 只放行能力全部为 read 的工具；未登记工具默认按 manage 处理，
 * 因此新插件不会自动进入只读令牌。manage 令牌保持原有全部工具。
 */
export function mcpScopeDenial(
  scope: McpScope, toolName: string, input?: unknown,
  operations: readonly { name: string; method: string }[] = [],
): string | undefined {
  if (scope === "manage") return undefined;
  const args = actionArgs(input);
  if (toolName === "workspaceFiles") {
    const action = typeof args.action === "string" ? args.action : "list";
    return readWorkspaceFileActions.has(action) ? undefined : readOnlyDenied();
  }
  if (toolName === "appOperation") {
    // 工具列表阶段（无 input）仍公布 appOperation：查询类操作可用，具体 operation 在执行前严格判定。
    if (input === undefined) return undefined;
    const name = typeof args.name === "string" ? args.name : "";
    const operation = operations.find(item => item.name === name);
    return operation && isReadOnlyAppOperation(operation.method) ? undefined : readOnlyDenied();
  }
  const fixed = fixedToolAccess[toolName];
  if (fixed) return fixed === "read" ? undefined : readOnlyDenied();
  const required = requiredCapabilitiesForToolCall(toolName, args);
  return required.every(capability => capability === "read") ? undefined : readOnlyDenied();
}
