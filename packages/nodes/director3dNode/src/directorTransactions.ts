/**
 * 已批准导演事务的撤销：只恢复模型引用、方案选择与输出指针；已产生的产物与外部成本不回滚。
 * ACT: 撤销前核对当前指针仍等于该事务的后值，后续人工编辑存在时按冲突拒绝，不覆盖人工结果。
 */

export type DirectorReference = {
  modelPath?: string;
  modelHash: string;
  selectedPlanId?: string;
  artifactPath?: string;
};

export type DirectorTransaction = {
  transactionId: string;
  nodeId: string;
  before: DirectorReference;
  after: DirectorReference;
  targetGeneration: number;
  /** 受权提交该事务的会话；人工撤销入口必须来自同一会话。 */
  authorizedSession?: string;
  createdAt: number;
};

export type DirectorUndoResult =
  | { ok: true; restore: DirectorReference; artifactsToKeep: string[] }
  | { ok: false; reason: "stale" | "generation-mismatch" };

export function recordDirectorTransaction(input: Omit<DirectorTransaction, "transactionId" | "createdAt"> & { transactionId?: string; now?: number }): DirectorTransaction {
  return {
    transactionId: input.transactionId ?? `director-tx-${crypto.randomUUID()}`,
    nodeId: input.nodeId,
    before: { ...input.before },
    after: { ...input.after },
    targetGeneration: input.targetGeneration,
    ...(input.authorizedSession ? { authorizedSession: input.authorizedSession } : {}),
    createdAt: input.now ?? Date.now(),
  };
}

/** 当前指针必须仍是该事务的后值；产物文件即使撤回也保留，不删除已付费输出。 */
export function undoDirectorTransaction(
  transaction: DirectorTransaction,
  current: { modelHash: string; selectedPlanId?: string; generation: number },
): DirectorUndoResult {
  if (current.generation !== transaction.targetGeneration) return { ok: false, reason: "generation-mismatch" };
  if (current.modelHash !== transaction.after.modelHash) return { ok: false, reason: "stale" };
  if ((current.selectedPlanId ?? "") !== (transaction.after.selectedPlanId ?? "")) return { ok: false, reason: "stale" };
  return {
    ok: true,
    restore: { ...transaction.before },
    artifactsToKeep: [transaction.before.artifactPath, transaction.after.artifactPath].filter((path): path is string => Boolean(path)),
  };
}
