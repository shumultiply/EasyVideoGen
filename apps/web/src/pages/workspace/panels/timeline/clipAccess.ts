/**
 * 片段焦点游走与状态标记：单一 tabindex 游走焦点，方向键移动，Enter 打开检查器。
 * ACT: 一个时间轴里只有一个片段是 Tab 停靠点，其余用方向键移动，避免上百个片段逐个 Tab。
 */
export type ClipFocusModel = { focusId?: string; tabIndex: (clipId: string) => 0 | -1 };

export function createClipFocusModel(orderedClipIds: readonly string[], initialFocusId?: string): ClipFocusModel {
  const ids = [...orderedClipIds];
  const focusId = initialFocusId && ids.includes(initialFocusId) ? initialFocusId : ids[0];
  return {
    ...(focusId ? { focusId } : {}),
    // 只有游走焦点片段 tabindex=0，其余 -1。
    tabIndex: clipId => (clipId === focusId ? 0 : -1),
  };
}

export type ClipFocusIntent = { action: "focus"; clipId: string } | { action: "openInspector"; clipId: string } | { action: "menu"; clipId: string } | { action: "none" };

/** 方向键在轨道内/轨道间移动；Enter 打开检查器；Shift+F10 打开菜单。 */
export function clipKeyIntent(input: {
  key: string;
  shiftKey?: boolean;
  clipId: string;
  orderedClipIds: readonly string[];
  trackClipIds: readonly (readonly string[])[];
}): ClipFocusIntent {
  const { clipId, orderedClipIds } = input;
  const flat = [...orderedClipIds];
  const index = flat.indexOf(clipId);
  if (index < 0) return { action: "none" };
  if (input.key === "ArrowRight" || input.key === "ArrowLeft") {
    const next = index + (input.key === "ArrowRight" ? 1 : -1);
    const target = flat[Math.max(0, Math.min(flat.length - 1, next))];
    return target ? { action: "focus", clipId: target } : { action: "none" };
  }
  if (input.key === "ArrowDown" || input.key === "ArrowUp") {
    const rowIndex = input.trackClipIds.findIndex(row => row.includes(clipId));
    if (rowIndex < 0) return { action: "none" };
    const nextRow = input.trackClipIds[rowIndex + (input.key === "ArrowDown" ? 1 : -1)];
    if (!nextRow?.length) return { action: "none" };
    const column = input.trackClipIds[rowIndex]!.indexOf(clipId);
    const target = nextRow[Math.min(column, nextRow.length - 1)]!;
    return { action: "focus", clipId: target };
  }
  if (input.key === "Enter") return { action: "openInspector", clipId };
  if (input.key === "F10" && input.shiftKey) return { action: "menu", clipId };
  return { action: "none" };
}

/** 短片段：内边距归零，名称与时码走轨外浮层；真实 tick 热区不变。 */
export function clipWidthModel(widthPx: number) {
  const narrow = widthPx < 64;
  return {
    narrow,
    // ACT: 窄片去掉左右 16px 内边距，内容区不再被吃掉。
    paddingX: narrow ? 0 : 8,
    showInlineName: !narrow,
    overlayName: narrow,
    showInlineTime: !narrow,
    // 热区始终按真实 tick 宽度。
    hitArea: { left: 0, width: widthPx },
  };
}

/** 浮层内容按真实 tick 显示全名与时码；相邻片各自独立，不抢点击。 */
export function clipOverlayLabel(input: { name: string; startLabel: string; endLabel: string }) {
  return `${input.name} · ${input.startLabel}–${input.endLabel}`;
}

/** 片段状态：后移、新版、无效三种用不同图标与可访问名，不只靠描边色。 */
export const clipStateBadges = {
  shifted: { dataState: "shifted", icon: "arrow-right", label: "已后移" },
  stale: { dataState: "stale", icon: "clock", label: "资产已更新" },
  invalid: { dataState: "invalid", icon: "alert-triangle", label: "无法使用" },
} as const;

export type ClipStateKey = keyof typeof clipStateBadges;

export function clipStateBadge(state: ClipStateKey) {
  const badge = clipStateBadges[state];
  return { "data-state": badge.dataState, "aria-label": badge.label, icon: badge.icon };
}

/** 优先级：缺失 > 新版 > 跨画布；窄片只显示最高优先级图标，浮层列全部说明。 */
export const clipBadgePriority = ["missing", "stale", "foreign"] as const;

export function clipBadgeModel(input: { missing?: boolean; stale?: boolean; foreign?: boolean; narrow: boolean }) {
  const applicable = clipBadgePriority.filter(kind =>
    (kind === "missing" && input.missing) || (kind === "stale" && input.stale) || (kind === "foreign" && input.foreign));
  const describe = (kind: (typeof clipBadgePriority)[number]) => ({
    kind,
    label: kind === "missing" ? "资产缺失，可选中后重新链接" : kind === "stale" ? "资产内容已更新" : "来自其他画布，默认不参与预览和导出",
    short: kind === "missing" ? "缺失" : kind === "stale" ? "新版" : "其他画布",
  });
  return {
    applicable,
    // ACT: 窄片只显示一个最高优先级图标，避免标记挤走时间信息。
    visible: (input.narrow ? applicable.slice(0, 1) : applicable).map(describe),
    overlay: applicable.map(describe),
  };
}
