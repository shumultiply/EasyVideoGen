/**
 * 人工控制导演草稿的四个动作：查看、接管、确认、丢弃。
 * ACT: 接管或草稿变化会作废旧预览，旧确认必须被拒绝；丢弃只释放草稿，源文档散列不变。
 */
export type DirectorDraftApproval = {
  draftId: string;
  previewId?: string;
  previewHash?: string;
  draftVersion?: number;
  changedPaths: string[];
  previewStale: boolean;
  takenOver: boolean;
};

export type DirectorDraftConfirmInput = { previewId: string; previewHash: string; draftVersion: number };

export class DirectorDraftControls {
  private state: DirectorDraftApproval | undefined;
  private readonly onFocusReturn: () => void;

  constructor(options: { onFocusReturn?: () => void } = {}) {
    this.onFocusReturn = options.onFocusReturn ?? (() => {});
  }

  get current(): Readonly<DirectorDraftApproval> | undefined {
    return this.state;
  }

  /** 查看草稿：登记草稿与预览元数据；新预览视为有效。 */
  view(input: Omit<DirectorDraftApproval, "previewStale" | "takenOver">) {
    this.state = { ...input, changedPaths: [...input.changedPaths], previewStale: false, takenOver: false };
    return this.current!;
  }

  /** 草稿或预览发生变化：旧票据失效，不能继续确认。 */
  invalidatePreview() {
    if (!this.state) return;
    this.state = { ...this.state, previewStale: true };
  }

  /** 人工接管：作废旧确认并把焦点交回原节点。 */
  takeOver() {
    if (!this.state) return;
    this.state = { ...this.state, takenOver: true, previewStale: true };
    this.onFocusReturn();
  }

  canConfirm() {
    return Boolean(this.state && !this.state.previewStale && !this.state.takenOver && this.state.previewId && this.state.previewHash);
  }

  /** 确认草稿：只接受当前有效预览票据；旧票据或接管后的确认一律拒绝。 */
  confirm(input: DirectorDraftConfirmInput) {
    const state = this.state;
    if (!state || !this.canConfirm() || state.previewId !== input.previewId || state.previewHash !== input.previewHash || state.draftVersion !== input.draftVersion) {
      throw Object.assign(new Error("预览已失效或已被接管，本次确认没有提交；请重新预览"), { code: "DIRECTOR_DRAFT_CONFIRM_REJECTED" });
    }
    this.state = { ...state, previewStale: true };
    return { draftId: state.draftId, previewId: input.previewId, previewHash: input.previewHash };
  }

  /** 丢弃草稿：只清空当前会话引用，源文档与产物都不改动。 */
  discard() {
    this.state = undefined;
    this.onFocusReturn();
  }
}
