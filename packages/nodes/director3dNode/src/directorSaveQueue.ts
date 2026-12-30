/**
 * 导演写盘队列：单消费者顺序执行，失败不毒化后续任务，并把按 opId 的失败回执交还调用方。
 * ACT: 原来的 saving.catch 只吞掉拒绝，保存方无法知道最近一次写失败；这里保留回执并继续推进队列。
 */
export type DirectorSaveReceipt = { opId: string; ok: boolean; error?: string };

export class DirectorSaveQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly receipts = new Map<string, DirectorSaveReceipt>();
  private readonly failures = new Map<string, string>();

  save<T>(opId: string, task: () => Promise<T>): Promise<{ ok: true; value: T; receipt: DirectorSaveReceipt } | { ok: false; receipt: DirectorSaveReceipt }> {
    const run = this.tail.then(async () => {
      try {
        const value = await task();
        const receipt: DirectorSaveReceipt = { opId, ok: true };
        this.receipts.set(opId, receipt);
        this.failures.delete(opId);
        return { ok: true as const, value, receipt };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const receipt: DirectorSaveReceipt = { opId, ok: false, error: message };
        this.receipts.set(opId, receipt);
        // ACT: 失败回执按最后一次操作保留，生成与保存可以读到同一 opId 的失败。
        this.failures.set(opId, message);
        return { ok: false as const, receipt };
      }
    });
    // 队列只关心“这一笔结束了”，失败已经变成回执，不会阻断下一笔。
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  receiptOf(opId: string) {
    return this.receipts.get(opId);
  }

  failureOf(opId: string) {
    return this.failures.get(opId);
  }

  get pending() {
    return this.tail;
  }
}
