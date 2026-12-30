/**
 * 不可变版本的写入账：新版本先入账为 pending，画布确认后 publish，失败则 orphaned 并可按 opId 查。
 * ACT: 旧快照引用不被覆盖；孤立版本不删除但标记待清理，人工可追溯。
 */
export type DirectorVersionStatus = "pending" | "published" | "orphaned";
export type DirectorVersionEntry = { opId: string; path: string; modelHash: string; status: DirectorVersionStatus; at: number };

export class DirectorVersionLedger {
  private readonly entries = new Map<string, DirectorVersionEntry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  record(input: { opId: string; path: string; modelHash: string }) {
    const entry: DirectorVersionEntry = { ...input, status: "pending", at: this.now() };
    this.entries.set(input.opId, entry);
    return { ...entry };
  }

  publish(opId: string) {
    return this.transition(opId, "published");
  }

  orphan(opId: string) {
    return this.transition(opId, "orphaned");
  }

  byOpId(opId: string) {
    return this.entries.get(opId);
  }

  byStatus(status: DirectorVersionStatus) {
    return [...this.entries.values()].filter(entry => entry.status === status);
  }

  private transition(opId: string, status: DirectorVersionStatus) {
    const entry = this.entries.get(opId);
    if (!entry) throw Object.assign(new Error("版本写入记录不存在"), { code: "versionUnknown", status: 404 });
    const next = { ...entry, status };
    this.entries.set(opId, next);
    return { ...next };
  }
}
