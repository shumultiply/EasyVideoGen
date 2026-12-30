/**
 * 命令发现分页：首屏最多 18 项，按族完整分页，游标并集等于授权命令全集且无重复。
 * ACT: 参数描述与原注册表同源（同一份 schema），禁用命令列出但不可执行。
 */
export const commandFirstScreenLimit = 18;

export type CommandFamily = "clip" | "track" | "timeline" | "text" | "audio" | "effect";

export type CommandEntry = {
  name: string;
  label: string;
  family: CommandFamily;
  parameters?: unknown;
  /** 已注册但当前不可执行（例如平台不支持）。 */
  enabled?: boolean;
  disabledReason?: string;
};

export type CommandPage = {
  items: CommandEntry[];
  cursor: number;
  nextCursor?: number;
  total: number;
  families: CommandFamily[];
};

/** 首屏/分页：按族稳定排序后整体切片，保证所有游标并集无重复且等于全集。 */
export function pageCommands(commands: readonly CommandEntry[], options: { cursor?: number; limit?: number } = {}): CommandPage {
  const limit = Math.max(1, options.limit ?? commandFirstScreenLimit);
  const cursor = options.cursor ?? 0;
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw Object.assign(new Error("命令游标无效"), { code: "COMMAND_CURSOR_INVALID", status: 400 });
  const ordered = [...commands].sort((left, right) => left.family === right.family ? left.name.localeCompare(right.name) : left.family.localeCompare(right.family));
  const items = ordered.slice(cursor, cursor + limit);
  const nextCursor = cursor + items.length < ordered.length ? cursor + items.length : undefined;
  return {
    items,
    cursor,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    total: ordered.length,
    families: [...new Set(ordered.map(command => command.family))],
  };
}

/** 取全部页：用于校验游标并集等于授权命令全集。 */
export function collectAllCommandPages(commands: readonly CommandEntry[], limit = commandFirstScreenLimit) {
  const seen: CommandEntry[] = [];
  let cursor: number | undefined = 0;
  while (cursor !== undefined) {
    const page = pageCommands(commands, { cursor, limit });
    seen.push(...page.items);
    cursor = page.nextCursor;
  }
  return seen;
}

/** 参数描述来自同一份注册表 schema；缺失时明确缺省。 */
export function commandParameters(entry: CommandEntry) {
  return entry.parameters ?? null;
}

/** 执行前判定：禁用命令不可执行。 */
export function assertCommandExecutable(entry: CommandEntry | undefined) {
  if (!entry) throw Object.assign(new Error("命令不在授权清单内"), { code: "COMMAND_NOT_ALLOWED", status: 400 });
  if (entry.enabled === false) {
    throw Object.assign(new Error(entry.disabledReason ?? "该命令当前不可执行"), { code: "COMMAND_DISABLED", status: 409 });
  }
  return true;
}

export function pageSummary(page: CommandPage) {
  return `第 ${page.cursor + 1}–${page.cursor + page.items.length} 项，共 ${page.total} 项${page.nextCursor !== undefined ? `；继续用 cursor=${page.nextCursor}` : ""}`;
}
