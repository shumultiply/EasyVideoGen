export type ExecutionState = {
  status: "running" | "pausing" | "paused";
  phase: string;
  since: number;
};

/** Pause at operation boundaries. In-flight paid work is allowed to finish. */
export function createExecutionGate(changed: (state: ExecutionState) => void) {
  let state: ExecutionState = { status: "running", phase: "正在准备任务", since: Date.now() };
  const operations = new Map<symbol, string>();
  const waiters = new Set<() => void>();
  function publish(status: ExecutionState["status"], phase: string) {
    state = { status, phase, since: Date.now() };
    changed({ ...state });
  }
  async function wait(signal?: AbortSignal) {
    signal?.throwIfAborted();
    while (state.status !== "running") {
      await new Promise<void>((resolve, reject) => {
        const finish = () => { waiters.delete(finish); signal?.removeEventListener("abort", abort); resolve(); };
        const abort = () => { waiters.delete(finish); signal?.removeEventListener("abort", abort); reject(signal?.reason); };
        waiters.add(finish);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
      signal?.throwIfAborted();
    }
  }
  return {
    get state() { return { ...state }; },
    wait,
    pause() {
      if (state.status !== "running") return;
      publish(operations.size ? "pausing" : "paused", operations.size ? "等待当前操作结束后暂停" : "已暂停，可继续任务");
    },
    resume() {
      if (state.status === "running") return;
      publish("running", [...operations.values()].at(-1) ?? "正在继续任务");
      for (const wake of [...waiters]) wake();
    },
    async enter(phase: string, signal?: AbortSignal) {
      // Check again after await: a pause may arrive before this continuation runs.
      do { await wait(signal); } while (state.status !== "running");
      signal?.throwIfAborted();
      const key = Symbol();
      operations.set(key, phase);
      publish("running", phase);
      return () => {
        if (!operations.delete(key)) return;
        if (state.status === "pausing" && !operations.size) publish("paused", "已暂停，可继续任务");
        else if (state.status === "running") publish("running", [...operations.values()].at(-1) ?? "正在处理下一步");
      };
    },
  };
}
export type ExecutionGate = ReturnType<typeof createExecutionGate>;

/** Do not depend on a provider honoring abort or settling its iterator. */
export function waitForOperation<T>(operation: PromiseLike<T>, signal?: AbortSignal, timeoutMs: number | null = 30 * 60 * 1000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const finish = (action: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      action();
    };
    const abort = () => finish(() => reject(signal?.reason));
    const timer = timeoutMs === null ? undefined : setTimeout(() => finish(() => reject(new Error(`模型连续 ${Math.max(1, Math.round(timeoutMs / 60_000))} 分钟未返回有效内容，请稍后继续或切换模型`))), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    Promise.resolve(operation).then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
  });
}
