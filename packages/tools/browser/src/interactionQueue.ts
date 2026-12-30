/**
 * 浏览器会话的单消费者队列：人工操作优先，且人工入队时让尚未开始的自动操作失效。
 * ACT: 自动操作不能排在“之后才入队的人工操作”后面等它，否则双方会互相等待到超时。
 */
type QueueItem = {
  user: boolean;
  cancelled: boolean;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

export function browserInputPreemptedError() {
  return Object.assign(new Error("人工已接手当前浏览器操作，本次自动操作未执行"), { code: "BROWSER_INPUT_PREEMPTED" });
}

export class InteractionQueue {
  private readonly items: QueueItem[] = [];
  private running = false;

  /** 已排队但未开始的任务数；只用于观测，不参与调度。 */
  get pendingCount() {
    return this.items.length;
  }

  /** 人工接管或超时：作废尚未开始的自动任务；正在执行的那一条无法中断，按回执结算。 */
  preemptAuto() {
    for (const item of this.items) if (!item.user) item.cancelled = true;
  }

  enqueue<T>(run: () => Promise<T>, user = false): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (user) {
        // ACT: 人工一入队就作废所有待派发自动操作；正在执行的那一条无法中断，按正常结算。
        this.preemptAuto();
      }
      this.items.push({ user, cancelled: false, run: run as () => Promise<unknown>, resolve: resolve as (value: unknown) => void, reject });
      void this.pump();
    });
  }

  private async pump() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        // 单消费者：每轮优先进人工任务，其次按入队顺序取自动任务。
        const userIndex = this.items.findIndex(item => item.user);
        const index = userIndex >= 0 ? userIndex : 0;
        const item = this.items.splice(index, 1)[0];
        if (!item) break;
        if (item.cancelled) {
          item.reject(browserInputPreemptedError());
          continue;
        }
        try {
          item.resolve(await item.run());
        } catch (error) {
          item.reject(error);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
