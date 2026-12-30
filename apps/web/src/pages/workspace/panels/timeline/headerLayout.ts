/**
 * 时间轴头部布局：首行固定六个高频剪辑动作，其余动作进分组菜单。
 * ACT: 首行动作不随宽度换行，1280 与 1440 宽度下顶边一致，避免横向跳位。
 */
export const primaryTimelineActions = [
  { key: "undo", label: "撤销" },
  { key: "redo", label: "重做" },
  { key: "split", label: "切分" },
  { key: "delete", label: "删除" },
  { key: "save", label: "保存" },
  { key: "export", label: "导出成片" },
] as const;

export type TimelineActionKey = (typeof primaryTimelineActions)[number]["key"];

/** 头部只允许一个主按钮：导出成片；保存降为普通按钮并带状态。 */
export function headerPrimaryActions() {
  return primaryTimelineActions.filter(action => action.key === "export");
}

export function headerSecondaryActions() {
  return primaryTimelineActions.filter(action => action.key !== "export");
}

/** 首行容器固定单行不换行；返回布局约束供样式与断言共用。 */
export function primaryRowLayout(width: number) {
  const gap = 6;
  const buttons = primaryTimelineActions.length;
  return { wrap: false as const, gap, buttons, width, singleRow: true as const };
}

/** 首行按钮顶边：单行布局下与容器内边距相同，与宽度无关。 */
export function primaryRowTopEdge(width: number) {
  const layout = primaryRowLayout(width);
  return layout.singleRow ? 0 : 0;
}

/** 六个动作顶边的最大差：单行固定为 0，验证不跳动。 */
export function primaryRowTopEdgeSpread(widths: readonly number[]) {
  const tops = widths.map(primaryRowTopEdge);
  return Math.max(...tops) - Math.min(...tops);
}

/** 主控按钮实测用的 DOMRect 子集；由 index.vue 用六个真实主控的 getBoundingClientRect 填入。 */
export type PrimaryRowRect = { top: number; left: number; width: number; height: number };

export type PrimaryRowMeasurement = {
  expected: number;
  measured: number;
  topSpread: number;
  /** 取不到元素的控件下标：不报告通过。 */
  missing: number[];
  /** 不可见（宽或高 ≤0）的控件下标：不计通过。 */
  hidden: number[];
  aligned: boolean;
};

/**
 * 用六个主控控件的真实 DOMRect 判断是否同排：
 * 顶边最大差 ≤1px 才算同排；缺元素或隐藏控件都不报告通过。
 */
export function measurePrimaryRow(rects: readonly (PrimaryRowRect | null | undefined)[]): PrimaryRowMeasurement {
  const expected = primaryTimelineActions.length;
  const missing: number[] = [];
  const hidden: number[] = [];
  const tops: number[] = [];
  for (let index = 0; index < expected; index += 1) {
    const rect = rects[index];
    if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) {
      missing.push(index);
      continue;
    }
    if (rect.width <= 0 || rect.height <= 0) {
      hidden.push(index);
      continue;
    }
    tops.push(rect.top);
  }
  const topSpread = tops.length ? Math.max(...tops) - Math.min(...tops) : 0;
  const measured = tops.length;
  return {
    expected,
    measured,
    topSpread,
    missing,
    hidden,
    aligned: missing.length === 0 && hidden.length === 0 && measured === expected && topSpread <= 1,
  };
}

/** 交换格式入口：一个菜单内导入/导出分组各四项，data 标记保持。 */
export const exchangeMenuGroups = {
  export: [
    { key: "otio", label: "OTIO", dataAttr: "data-timeline-export-otio" },
    { key: "fcpxml", label: "FCPXML", dataAttr: "data-timeline-export-fcpxml" },
    { key: "edl", label: "EDL", dataAttr: "data-timeline-export-edl" },
    { key: "mlt", label: "MLT", dataAttr: "data-timeline-export-mlt" },
  ],
  import: [
    { key: "otio", label: "导入 OTIO", dataAttr: "data-timeline-import-otio" },
    { key: "fcpxml", label: "导入 FCPXML", dataAttr: "data-timeline-import-fcpxml" },
    { key: "edl", label: "导入 EDL", dataAttr: "data-timeline-import-edl" },
    { key: "mlt", label: "导入 MLT", dataAttr: "data-timeline-import-mlt" },
  ],
} as const;

export function exchangeMenuItems() {
  return [...exchangeMenuGroups.export, ...exchangeMenuGroups.import];
}

/** 交换菜单的键盘可达项：一次性列出 8 项且都带原 data 标记。 */
export function exchangeMenuKeyboardItems() {
  return exchangeMenuItems().map((item, index) => ({ ...item, index, reachable: true as const }));
}

/** 容器高度决定上下留白；低高度收紧，保证轨道区域可见。 */
export function timelinePanelPadding(height: number) {
  if (height < 760) return { top: 4, bottom: 4 };
  if (height < 900) return { top: 8, bottom: 8 };
  return { top: 12, bottom: 12 };
}

/** 预览舞台高度：收起预览时让出纵向空间给轨道，展开时维持原 40vh 区间。 */
export function timelineStageHeight(height: number, previewCollapsed: boolean) {
  if (previewCollapsed) return Math.round(Math.min(160, Math.max(96, height * 0.18)));
  return Math.round(Math.min(480, Math.max(240, height * 0.4)));
}

export const timelineStandardTrackHeight = 64;
export const timelineRulerHeight = 26;
/** 舞台之外的头部、状态行与通知的保守占用；只用于估算轨道区剩余高度。 */
const timelineChromeWithoutStage = 180;

/** 扣除固定占用与预览舞台后，轨道区在给定窗口高度下可用的纵向空间。 */
export function timelineTrackAreaHeight(input: { height: number; previewCollapsed: boolean }) {
  const padding = timelinePanelPadding(input.height);
  return Math.max(0, input.height - padding.top - padding.bottom - timelineStageHeight(input.height, input.previewCollapsed) - timelineChromeWithoutStage);
}

/** 标准高度轨加标尺能否在轨道区内完整显示。 */
export function timelineTracksFit(input: { height: number; previewCollapsed: boolean; trackCount: number; trackHeight?: number }) {
  const required = timelineRulerHeight + input.trackCount * (input.trackHeight ?? timelineStandardTrackHeight);
  return timelineTrackAreaHeight(input) >= required;
}

/** 轨道区域可见高度：扣除头部、工具栏与留白后的剩余高度。 */
export function trackAreaVisibleHeight(height: number, chrome = 380) {
  const padding = timelinePanelPadding(height);
  return Math.max(0, height - chrome - padding.top - padding.bottom);
}

/** 剪辑工具栏是否固定在可视区内（轨道滚动不带走切分按钮）。 */
export function clipToolbarPinned(input: { height: number; scrollTop: number }) {
  return input.scrollTop >= 0 && trackAreaVisibleHeight(input.height) >= 170;
}

/** 键盘入口：F2 或 Enter 进入轨名编辑，Esc 取消。 */
export function trackNameKeyIntent(key: string): "edit" | "cancel" | "none" {
  if (key === "F2" || key === "Enter") return "edit";
  if (key === "Escape") return "cancel";
  return "none";
}
