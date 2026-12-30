/**
 * 画布执行端租约：节点函数只在已挂载的工作区执行端里运行。
 * ACT: 没有执行端时不重投写，只给出可恢复的等待状态；挂载/卸载由节点 setup 维护。
 */
export type NodeExecutorLease = { nodeId: string; session?: string; mountedAt: number };

const executorLeases = new Map<string, NodeExecutorLease>();

export function markNodeExecutorMounted(nodeId: string, session?: string) {
  executorLeases.set(nodeId, { nodeId, ...(session ? { session } : {}), mountedAt: Date.now() });
}

export function releaseNodeExecutor(nodeId: string) {
  return executorLeases.delete(nodeId);
}

export function nodeExecutorLease(nodeId: string) {
  return executorLeases.get(nodeId);
}

export function isNodeExecutorMounted(nodeId: string) {
  return executorLeases.has(nodeId);
}

export function nodeExecutorWaitingError(message = "工作区执行窗口尚未打开，节点函数没有执行；请打开窗口后重试") {
  return Object.assign(new Error(message), { code: "waitingForExecutor", status: 503 });
}

/** 有界等待人工打开执行窗口；超时返回 waitingForExecutor，不自动重投写。 */
export async function waitForNodeExecutor(
  nodeId: string,
  options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<{ available: true; lease: NodeExecutorLease } | { available: false; code: "waitingForExecutor" }> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const pollMs = options.pollMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    options.signal?.throwIfAborted();
    const lease = executorLeases.get(nodeId);
    if (lease) return { available: true, lease };
    if (Date.now() >= deadline) return { available: false, code: "waitingForExecutor" };
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

/** 写操作前置检查：没有执行端直接拒绝，避免主进程单独执行产生孤立输出。 */
export function assertNodeExecutorForWrite(nodeId: string) {
  if (!executorLeases.has(nodeId)) throw nodeExecutorWaitingError();
}
