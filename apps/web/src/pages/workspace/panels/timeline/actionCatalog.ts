/**
 * 编辑动作目录：按焦点域列出所有授权动作，保留不可执行原因，拒绝命令 ID 冲突。
 * ACT: 同类动作只有一个命令 ID，键盘与鼠标走同一份条目，不做两套绑定。
 */
export type ActionFocus = "clip" | "track" | "timeline" | "selection";

export type ActionDeclaration = {
  commandId: string;
  label: string;
  focus: ActionFocus;
  /** 键盘快捷键（如 "Delete"、"Shift+Delete"）与鼠标动作共用同一个 commandId。 */
  shortcut?: string;
  /** 该动作是否已被授权；未授权时给出原因。 */
  enabled?: boolean;
  reason?: string;
  suggestionOnly?: boolean;
};

export type ActionCatalogEntry = {
  commandId: string;
  label: string;
  focus: ActionFocus;
  shortcut?: string;
  enabled: boolean;
  reason?: string;
  suggestionOnly: boolean;
};

export type ActionCatalogConflict = { commandId: string; sources: string[] };

export type ActionCatalog = {
  entries: ActionCatalogEntry[];
  conflicts: ActionCatalogConflict[];
  /** 被拒绝装载的重复声明数量。 */
  rejected: number;
};

/** 装载动作声明：同一 commandId 只保留第一份，后续重复声明记冲突并丢弃。 */
export function loadActionCatalog(declarations: readonly (ActionDeclaration & { source: string })[]): ActionCatalog {
  const byCommand = new Map<string, ActionCatalogEntry>();
  const conflictSources = new Map<string, string[]>();
  let rejected = 0;
  for (const declaration of declarations) {
    const existing = byCommand.get(declaration.commandId);
    if (existing) {
      rejected += 1;
      conflictSources.set(declaration.commandId, [...(conflictSources.get(declaration.commandId) ?? [existingFocusSource(existing)]), declaration.source]);
      continue;
    }
    byCommand.set(declaration.commandId, {
      commandId: declaration.commandId,
      label: declaration.label,
      focus: declaration.focus,
      ...(declaration.shortcut ? { shortcut: declaration.shortcut } : {}),
      enabled: declaration.enabled ?? true,
      ...(declaration.reason ? { reason: declaration.reason } : {}),
      suggestionOnly: declaration.suggestionOnly ?? false,
    });
  }
  return {
    entries: [...byCommand.values()],
    conflicts: [...conflictSources].map(([commandId, sources]) => ({ commandId, sources })),
    rejected,
  };
}

function existingFocusSource(entry: ActionCatalogEntry) {
  return entry.focus;
}

/** 按焦点域取菜单项；顺序保持声明顺序，不可执行项带原因。 */
export function actionsForFocus(catalog: ActionCatalog, focus: ActionFocus) {
  return catalog.entries.filter(entry => entry.focus === focus);
}

/** 键盘与鼠标动作必须指向同一个 commandId，否则视为绑定漂移。 */
export function assertShortcutBindings(catalog: ActionCatalog, bindings: readonly { shortcut: string; commandId: string }[]) {
  for (const binding of bindings) {
    const entry = catalog.entries.find(item => item.commandId === binding.commandId);
    if (!entry) throw Object.assign(new Error(`快捷键 ${binding.shortcut} 指向未装载的命令：${binding.commandId}`), { code: "actionBindingMissing" });
    if (entry.shortcut !== binding.shortcut) throw Object.assign(new Error(`命令 ${binding.commandId} 的快捷键与菜单不一致`), { code: "actionBindingDrift" });
    if (!entry.enabled) continue;
  }
  return { ok: true };
}
