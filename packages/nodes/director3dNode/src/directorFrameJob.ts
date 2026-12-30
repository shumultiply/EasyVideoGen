/**
 * 逐帧后台作业：按帧号落盘并记最后完成帧，暂停/恢复不重做已有帧。
 * ACT: 后台逐帧不依赖窗口可见，切换窗口只是暂停；恢复从下一缺帧继续，2 秒固定 60 帧。
 */
export type FrameJobProgress = { completedFrames: number; lastFrameIndex: number; totalFrames: number; paused: boolean };

export class DirectorFrameJob {
  private readonly duration: number;
  private readonly fps: number;
  private completed = new Set<number>();
  private paused = false;
  private readonly onFrame?: (index: number, time: number) => Promise<void>;

  constructor(options: { duration: number; fps?: number; onFrame?: (index: number, time: number) => Promise<void> }) {
    this.duration = options.duration;
    this.fps = options.fps ?? 30;
    this.onFrame = options.onFrame;
  }

  get totalFrames() {
    return Math.max(0, Math.ceil(this.duration * this.fps));
  }

  pause() {
    this.paused = true;
    return this.progress();
  }

  resume() {
    this.paused = false;
    return this.progress();
  }

  progress(): FrameJobProgress {
    const lastFrameIndex = this.completed.size ? Math.max(...this.completed) : -1;
    return { completedFrames: this.completed.size, lastFrameIndex, totalFrames: this.totalFrames, paused: this.paused };
  }

  /** 继续渲染未完成帧：已完成的帧不重复写入。 */
  async run(signal?: AbortSignal) {
    if (this.paused) return this.progress();
    for (let index = 0; index < this.totalFrames; index += 1) {
      signal?.throwIfAborted();
      if (this.paused) break;
      if (this.completed.has(index)) continue;
      await this.onFrame?.(index, index / this.fps);
      this.completed.add(index);
    }
    return this.progress();
  }

  markCompleted(index: number) {
    this.completed.add(index);
  }
}
