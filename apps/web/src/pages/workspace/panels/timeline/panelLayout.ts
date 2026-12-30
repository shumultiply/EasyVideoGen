/**
 * 时间轴面板的容器断点：按 dock 实宽决定轨头与检查器宽度，窄时检查器改抽屉。
 * ACT: 断点跟随容器而不是浏览窗口，右侧聊天展开挤窄中间区域时也能正确降级。
 */
export const timelineDockBreakpoints = { drawer: 960, compact: 1100 } as const;
export const timelineLabelWidths = { wide: 260, compact: 220, narrow: 160 } as const;
export const timelineInspectorWidth = 304;

export type TimelinePanelLayout = {
  /** 是否把检查器收进抽屉（dock 宽度不足）。 */
  inspectorDrawer: boolean;
  labelWidth: number;
  inspectorWidth: number;
  trackViewportWidth: number;
  /** 检查器在列内还是抽屉。 */
  inspectorPlacement: "column" | "drawer";
};

/** 轨道可视宽度 = dock 宽 - 轨头宽 - 检查器宽（抽屉时不占列宽）。 */
export function resolveTimelinePanelLayout(dockWidth: number): TimelinePanelLayout {
  const drawer = dockWidth < timelineDockBreakpoints.drawer;
  const labelWidth = drawer ? timelineLabelWidths.narrow : dockWidth < timelineDockBreakpoints.compact ? timelineLabelWidths.compact : timelineLabelWidths.wide;
  const inspectorWidth = drawer ? 0 : timelineInspectorWidth;
  return {
    inspectorDrawer: drawer,
    inspectorPlacement: drawer ? "drawer" : "column",
    labelWidth,
    inspectorWidth,
    trackViewportWidth: Math.max(0, dockWidth - labelWidth - inspectorWidth),
  };
}

/** 检查器正文独立滚动：标题固定，正文 overflow auto。 */
export function inspectorScrollModel(viewportHeight: number) {
  const maxHeight = Math.min(Math.round(viewportHeight * 0.4), viewportHeight);
  return { headerPinned: true as const, bodyOverflow: "auto" as const, bodyMaxHeight: maxHeight };
}

/** 轨头操作入口：窄时进更多菜单，但动作与数值输入仍可达。 */
export const trackHeaderActions = ["volume", "opacity", "lock", "move"] as const;
export const trackNumericInputs = ["volumeValue", "opacityValue"] as const;

export function trackControlsAccess(input: { dockWidth: number }) {
  const narrow = input.dockWidth < 900;
  return {
    overflowMenu: narrow,
    // ACT: 窄屏不隐藏整排操作，收进菜单后仍可键盘到达。
    reachableActions: [...trackHeaderActions],
    reachableInputs: [...trackNumericInputs],
    hidden: [] as string[],
  };
}

/** 轨头按钮命中盒与标签尺寸下限。 */
export function trackControlMetrics() {
  return { hitBox: 28, labelFontSize: 12, gap: 4 };
}

/** 轨头数值输入宽度：按三位数（含 100%）与左右内边距预留，避免三位数被裁。 */
export const trackNumericInputWidth = 56;
/** 轨头内联数值（音量与不透明度）加“更多”按钮所需的最小轨头宽度；不足时整组转入菜单。 */
export const trackNumericInlineMinWidth = 240;
const trackNumericDigitWidth = 7;
const trackNumericInputPadding = 8;

/** 数值框内的文字宽度估算：返回每个值在给定输入宽度下是否完整可见。 */
export function trackNumericFits(values: readonly number[], inputWidth = trackNumericInputWidth) {
  const innerWidth = Math.max(0, inputWidth - trackNumericInputPadding);
  return values.map(value => {
    const text = String(Math.round(value));
    const textWidth = text.length * trackNumericDigitWidth;
    return { value, text, textWidth, fits: textWidth <= innerWidth };
  });
}

/** 轨头宽度是否足以并排显示音量、不透明度与“更多”按钮。 */
export function trackNumericInline(labelWidth: number) {
  return labelWidth >= trackNumericInlineMinWidth;
}

/** 轨名可聚焦编辑：F2/Enter 进入，Esc 还原焦点且名称不变。 */
export type TrackRenameState = { editing: boolean; draft: string; focusReturned: boolean };

export class TrackRenameSession {
  private name: string;
  private state: TrackRenameState = { editing: false, draft: "", focusReturned: false };

  constructor(name: string) {
    this.name = name;
  }

  begin() {
    this.state = { editing: true, draft: this.name, focusReturned: false };
    return { ...this.state };
  }

  /** 键盘确认：一次生效。 */
  commit(next: string) {
    if (!this.state.editing) return { committed: false as const, name: this.name };
    this.name = next.trim() || this.name;
    this.state = { editing: false, draft: this.name, focusReturned: true };
    return { committed: true as const, name: this.name };
  }

  /** Esc：丢弃草稿、名称不变、焦点回到原轨。 */
  cancel() {
    this.state = { editing: false, draft: this.name, focusReturned: true };
    return { cancelled: true as const, name: this.name, focusReturned: true };
  }

  get current() {
    return { name: this.name, ...this.state };
  }
}

export { trackNameKeyIntent } from "./headerLayout";
