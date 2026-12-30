/**
 * 并行草稿的提交协调：后完成者按模型散列与属性比较识别冲突，失败草稿保留可读。
 * ACT: 冲突不自动合并、不覆盖已完成版本；旧草稿可人工重新预览后再提交。
 */
export type DirectorDraftSnapshot = { content: unknown; changedPaths: string[] };
export type DirectorDraftConflictReceipt = {
  draftId: string;
  status: "conflict";
  recoverable: true;
  baseModelHash: string;
  currentModelHash: string;
  changedPaths: string[];
};

export class DirectorConcurrentDrafts {
  private modelHash: string;
  private revision = 0;
  private readonly drafts = new Map<string, { baseModelHash: string; snapshot: DirectorDraftSnapshot }>();

  constructor(initialModelHash: string) {
    this.modelHash = initialModelHash;
  }

  begin(draftId: string, input: { baseModelHash: string; content: unknown; changedPaths?: string[] }) {
    this.drafts.set(draftId, {
      baseModelHash: input.baseModelHash,
      snapshot: { content: structuredClone(input.content), changedPaths: [...(input.changedPaths ?? [])] },
    });
  }

  commit(draftId: string) {
    const draft = this.drafts.get(draftId);
    if (!draft) throw Object.assign(new Error("草稿不存在或已被丢弃"), { code: "draftNotFound", status: 404 });
    if (draft.baseModelHash !== this.modelHash) {
      // 保留失败草稿内容，返回可恢复的冲突信息。
      return {
        status: "conflict" as const,
        receipt: {
          draftId,
          status: "conflict" as const,
          recoverable: true as const,
          baseModelHash: draft.baseModelHash,
          currentModelHash: this.modelHash,
          changedPaths: [...draft.snapshot.changedPaths],
        } satisfies DirectorDraftConflictReceipt,
      };
    }
    this.revision += 1;
    this.modelHash = `rev-${this.revision}`;
    return { status: "applied" as const, revision: this.revision, modelHash: this.modelHash };
  }

  /** 无论提交成败都保留草稿内容，供人工重新预览。 */
  read(draftId: string) {
    return this.drafts.get(draftId)?.snapshot;
  }

  discard(draftId: string) {
    return this.drafts.delete(draftId);
  }

  get currentModelHash() {
    return this.modelHash;
  }
}
