/**
 * 生产记录证据索引：任务完成时按 taskId 写回 receiptPath、inputHash、outputHash。
 * ACT: 重复完成只保留一条记录；当前输出散列与索引不一致时状态为 stale（过期），不能当通过。
 */
export type ProductionReceiptEntry = {
  taskId: string;
  receiptPath: string;
  inputHash: string;
  outputHash: string;
  recordedAt: number;
};

export type ProductionReceiptStatus = "current" | "stale" | "missing";

export class ProductionReceiptIndex {
  private readonly entries = new Map<string, ProductionReceiptEntry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** 完成提交：同一 taskId 重复完成只更新为同一条记录，不追加第二条。 */
  complete(input: { taskId: string; receiptPath: string; inputHash: string; outputHash: string }) {
    const entry: ProductionReceiptEntry = { ...input, recordedAt: this.now() };
    this.entries.set(input.taskId, entry);
    return { ...entry, count: this.entries.size };
  }

  byTaskId(taskId: string) {
    const entry = this.entries.get(taskId);
    return entry ? { ...entry } : undefined;
  }

  /** 查询：输出散列不一致即过期。 */
  status(taskId: string, currentOutputHash?: string): ProductionReceiptStatus {
    const entry = this.entries.get(taskId);
    if (!entry) return "missing";
    if (currentOutputHash === undefined) return "current";
    return entry.outputHash === currentOutputHash ? "current" : "stale";
  }

  /** 证据索引视图：只读投影，供交付面板展示。 */
  evidence(taskId: string, currentOutputHash?: string) {
    const entry = this.entries.get(taskId);
    if (!entry) return { taskId, status: "missing" as const, verified: false };
    const status = this.status(taskId, currentOutputHash);
    return {
      taskId,
      status,
      verified: status === "current",
      receiptPath: entry.receiptPath,
      inputHash: entry.inputHash,
      outputHash: entry.outputHash,
      recordedAt: entry.recordedAt,
    };
  }

  get size() {
    return this.entries.size;
  }
}
