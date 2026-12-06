import { shortcutMatches, type CanvasShortcutAction } from "./canvasShortcuts";

/**
 * 命令上下文：快捷键解析后的统一门控输入。
 * editable 表示焦点位于输入框、按钮等可编辑/可交互控件中，画布命令应跳过。
 */
export interface CommandContext {
  event: KeyboardEvent;
  target: Element | null;
  editable: boolean;
  composing: boolean;
}

export interface Command {
  id: string;
  title: string;
  /** canvasShortcuts 语法；函数用于读取用户可变的快捷键设置。 */
  shortcut?: string | (() => string | undefined);
  when?: (context: CommandContext) => boolean;
  run: (context: CommandContext) => void;
}

export interface CommandRegistry {
  register(command: Command): () => void;
  list(): Command[];
  /** 仅按快捷键匹配，忽略 when；用于区分“无绑定”和“命中但被门控”。 */
  match(event: KeyboardEvent): Command | undefined;
  resolve(event: KeyboardEvent, overrides?: Partial<Omit<CommandContext, "event">>): Command | undefined;
  dispatch(event: KeyboardEvent, overrides?: Partial<Omit<CommandContext, "event">>): Command | undefined;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(
    "input, textarea, select, button, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='slider']",
  );
}

function createContext(event: KeyboardEvent, overrides?: Partial<Omit<CommandContext, "event">>): CommandContext {
  return {
    event,
    target: event.target instanceof Element ? event.target : null,
    editable: isEditableTarget(event.target),
    composing: event.isComposing,
    ...overrides,
  };
}

function resolveShortcut(command: Command): string | undefined {
  return typeof command.shortcut === "function" ? command.shortcut() : command.shortcut;
}

export function createCommandRegistry(initial: Command[] = []): CommandRegistry {
  const commands = [...initial];
  const match = (event: KeyboardEvent) => commands.find(command => {
    const shortcut = resolveShortcut(command);
    return !!shortcut && shortcutMatches(event, shortcut);
  });
  return {
    register(command) {
      if (commands.some(item => item.id === command.id)) throw new Error(`命令 ID 重复：${command.id}`);
      commands.push(command);
      return () => {
        const index = commands.indexOf(command);
        if (index >= 0) commands.splice(index, 1);
      };
    },
    list() {
      return [...commands];
    },
    match,
    resolve(event, overrides) {
      const command = match(event);
      if (!command) return;
      const context = createContext(event, overrides);
      return command.when?.(context) ?? true ? command : undefined;
    },
    dispatch(event, overrides) {
      const command = match(event);
      if (!command) return;
      const context = createContext(event, overrides);
      if (!(command.when?.(context) ?? true)) return;
      command.run(context);
      return command;
    },
  };
}

/** 画布内可离散触发的命令；顺序即快捷键命中优先级，保持原有行为。 */
export const canvasCommandDefinitions: {
  id: string;
  title: string;
  action: CanvasShortcutAction;
}[] = [
  { id: "canvas.group", title: "成组", action: "group" },
  { id: "canvas.mergeGroup", title: "合并分组", action: "mergeGroup" },
  { id: "canvas.ungroup", title: "解组", action: "ungroup" },
  { id: "canvas.addNode", title: "新建节点", action: "addNode" },
  { id: "canvas.moveTool", title: "移动工具", action: "moveTool" },
  { id: "canvas.handTool", title: "抓手工具", action: "handTool" },
  { id: "canvas.arrange", title: "整理画布", action: "arrange" },
  { id: "canvas.search", title: "画布节点搜索", action: "search" },
  { id: "canvas.delete", title: "删除所选", action: "delete" },
  { id: "canvas.copy", title: "复制到剪贴板", action: "copy" },
  { id: "canvas.paste", title: "粘贴", action: "paste" },
  { id: "canvas.undo", title: "撤销", action: "undo" },
  { id: "canvas.redo", title: "重做", action: "redo" },
  { id: "canvas.zoomIn", title: "放大", action: "zoomIn" },
  { id: "canvas.zoomOut", title: "缩小", action: "zoomOut" },
  { id: "canvas.fitView", title: "适应画布", action: "fitView" },
];

/** 文档工作区命令；Ctrl 与 Meta 同时接受，保持原监听的跨平台行为。 */
export const documentCommandDefinitions = [
  { id: "document.quickOpen", title: "快速打开", shortcut: "Ctrl+KeyP / Meta+KeyP" },
  { id: "document.search", title: "工作区搜索", shortcut: "Ctrl+Shift+KeyF / Meta+Shift+KeyF" },
  { id: "document.reopenTab", title: "重新打开标签", shortcut: "Ctrl+Shift+KeyT / Meta+Shift+KeyT" },
  { id: "document.closeTab", title: "关闭标签", shortcut: "Ctrl+KeyW / Meta+KeyW / Ctrl+Shift+KeyW / Meta+Shift+KeyW" },
  { id: "document.nextPanel", title: "下一个标签", shortcut: "Ctrl+Tab / Meta+Tab / Ctrl+PageDown / Meta+PageDown" },
  {
    id: "document.prevPanel",
    title: "上一个标签",
    shortcut: "Ctrl+Shift+Tab / Meta+Shift+Tab / Ctrl+PageUp / Meta+PageUp / Ctrl+Shift+PageDown / Meta+Shift+PageDown",
  },
] as const;

/** 仅阻止浏览器页面缩放，不影响画布在捕获阶段先处理快捷键。 */
export const appCommandDefinitions = [
  {
    id: "app.preventPageZoom",
    title: "阻止页面缩放",
    shortcut: [
      "Ctrl+Equal", "Ctrl+Shift+Equal", "Meta+Equal", "Meta+Shift+Equal",
      "Ctrl+Minus", "Meta+Minus", "Ctrl+Digit0", "Meta+Digit0",
      "Ctrl+NumpadAdd", "Meta+NumpadAdd", "Ctrl+NumpadSubtract", "Meta+NumpadSubtract", "Ctrl+Numpad0", "Meta+Numpad0",
    ].join(" / "),
  },
] as const;

/**
 * 时间轴离散命令。撤销/重做沿用用户设置中的画布快捷键，在面板内单独注册；
 * 其余命令只在时间轴面板获得焦点且焦点不在输入控件时生效。
 */
export const timelineCommandDefinitions = [
  { id: "timeline.addClip", title: "新建片段", shortcut: "KeyN" },
  { id: "timeline.deleteClip", title: "删除片段", shortcut: "Delete / Backspace" },
  { id: "timeline.splitClip", title: "在播放头切分", shortcut: "KeyS" },
  { id: "timeline.togglePlayback", title: "播放/暂停", shortcut: "Space" },
  { id: "timeline.prevFrame", title: "上一帧", shortcut: "ArrowLeft" },
  { id: "timeline.nextFrame", title: "下一帧", shortcut: "ArrowRight" },
  { id: "timeline.export", title: "导出成片", shortcut: "Ctrl+Shift+KeyE / Meta+Shift+KeyE" },
] as const;
