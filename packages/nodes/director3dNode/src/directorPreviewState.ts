/**
 * 缩略图状态：保留上一张已加载图并标记加载中，渲染完成且仍是当前版本时才替换。
 * ACT: 切换方案不清空已有缩略图，避免连续切换时闪空；过期结果直接丢弃。
 */
export type PreviewState = { src: string; loading: boolean; version: number };

export class DirectorPreviewState {
  private src = "";
  private loading = false;
  private version = 0;
  private readonly onCommit: (state: PreviewState) => void;

  constructor(onCommit: (state: PreviewState) => void = () => {}) {
    this.onCommit = onCommit;
  }

  get current(): PreviewState {
    return { src: this.src, loading: this.loading, version: this.version };
  }

  /** 开始一次渲染：旧图保留、标记加载中，返回本次版本号。 */
  begin() {
    this.version += 1;
    this.loading = true;
    this.onCommit(this.current);
    return this.version;
  }

  /** 渲染完成：只有仍是最新版本时才替换图像。 */
  resolve(version: number, image: string) {
    if (version !== this.version) return this.current;
    this.src = image;
    this.loading = false;
    this.onCommit(this.current);
    return this.current;
  }

  /** 渲染失败：保留旧图，停止加载标记。 */
  reject(version: number) {
    if (version !== this.version) return this.current;
    this.loading = false;
    this.onCommit(this.current);
    return this.current;
  }

  /** 已加载后的空 src 帧次数：用于校验切换时不闪空。 */
  countEmptyFrames() {
    return this.src ? 0 : 1;
  }
}
