/**
 * 保存状态两个独立信号：草稿已落盘（draftSaved）与编辑是否待合并（pendingMerge）。
 * ACT: 撤销可用时间与自动保存定时器不是同一个完成信号，界面要分别显示，不能互相冒充。
 */
export const timelineAutoSaveDelay = 500;
export const timelineMergeDelay = 600;

export type TimelineSaveSignals = { draftSaved: boolean; pendingMerge: boolean; lastSavedAt: number | null };

export class TimelineSaveSignalState {
  private lastEditAt: number;
  private lastSavedAt: number | null;
  private savedDraftRevision = 0;
  private draftRevision = 0;
  private readonly now: () => number;

  constructor(options: { now?: () => number; lastSavedAt?: number | null } = {}) {
    this.now = options.now ?? Date.now;
    this.lastEditAt = this.now();
    this.lastSavedAt = options.lastSavedAt ?? null;
  }

  /** 发生一次编辑：草稿版本前进，进入待合并窗口。 */
  markEdit(at = this.now()) {
    this.lastEditAt = at;
    this.draftRevision += 1;
    return this.signals(at);
  }

  /** 落盘完成：记录已保存的草稿版本。 */
  markSaved(at = this.now()) {
    this.lastSavedAt = at;
    this.savedDraftRevision = this.draftRevision;
    return this.signals(at);
  }

  signals(at = this.now()): TimelineSaveSignals {
    return {
      // ACT: 草稿已保存只看落盘是否覆盖了当前草稿版本。
      draftSaved: this.lastSavedAt !== null && this.savedDraftRevision === this.draftRevision,
      // 待合并：最近一次编辑之后还没落盘，且仍在合并窗口内。
      pendingMerge: this.savedDraftRevision !== this.draftRevision || at - this.lastEditAt < timelineMergeDelay,
      lastSavedAt: this.lastSavedAt,
    };
  }
}
