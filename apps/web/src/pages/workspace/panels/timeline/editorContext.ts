/**
 * 编辑器上下文：按工作区+画布保存非媒体 UI 状态，重新激活只恢复仍然存在的对象。
 * ACT: 播放头与缩放按画布隔离；已删除片段不再复选，裁短后的位置夹到合法范围。
 */
export type TimelineEditorContext = {
  clipIds: string[];
  playheadTicks: number;
  pxPerSecond: number;
  trackScrollTop: number;
  playheadFocusClipId?: string;
};

export type TimelineContextRestore = {
  selection: string[];
  playheadTicks: number;
  pxPerSecond: number;
  trackScrollTop: number;
  droppedClipIds: string[];
  clamped: boolean;
};

export class TimelineEditorContextStore {
  private readonly contexts = new Map<string, TimelineEditorContext>();

  constructor(private readonly now: () => number = Date.now) {}

  key(workspace: string, canvasPath: string) {
    return `${workspace}::${canvasPath}`;
  }

  save(workspace: string, canvasPath: string, context: TimelineEditorContext) {
    this.contexts.set(this.key(workspace, canvasPath), { ...context, clipIds: [...context.clipIds] });
  }

  read(workspace: string, canvasPath: string) {
    return this.contexts.get(this.key(workspace, canvasPath));
  }

  /**
   * 重新激活：只恢复仍存在的片段；播放头夹到时间轴范围内；缩放夹到允许区间。
   */
  restore(input: {
    workspace: string;
    canvasPath: string;
    existingClipIds: readonly string[];
    durationTicks: number;
    minPxPerSecond: number;
    maxPxPerSecond: number;
  }): TimelineContextRestore | undefined {
    const saved = this.read(input.workspace, input.canvasPath);
    if (!saved) return undefined;
    const existing = new Set(input.existingClipIds);
    const kept = saved.clipIds.filter(clipId => existing.has(clipId));
    const droppedClipIds = saved.clipIds.filter(clipId => !existing.has(clipId));
    const playheadTicks = Math.max(0, Math.min(saved.playheadTicks, input.durationTicks));
    const pxPerSecond = Math.max(input.minPxPerSecond, Math.min(saved.pxPerSecond, input.maxPxPerSecond));
    return {
      selection: kept,
      playheadTicks,
      pxPerSecond,
      trackScrollTop: Math.max(0, saved.trackScrollTop),
      droppedClipIds,
      clamped: playheadTicks !== saved.playheadTicks || pxPerSecond !== saved.pxPerSecond,
    };
  }
}
