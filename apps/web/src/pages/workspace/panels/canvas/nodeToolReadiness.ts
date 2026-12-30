import type { NodeToolInfo } from "@easyvideogen/tools-scaffold/runtime";

/**
 * 节点函数发现等待：与调用端共用同一份 5 秒上限，按 nodeId 分别判定是否就绪。
 * ACT: 任一节点仍在挂载中时继续等待，不再因为“有别的节点先注册”就漏掉慢节点。
 * ACT: 传 names 时按节点确认全部所需名都已注册，避免同节点只挂一个函数就提前返回。
 */
export type NodeToolState = { nodeId: string; ready: boolean; toolNames: string[] };

export type NodeToolReadiness = {
  tools: NodeToolInfo[];
  states: NodeToolState[];
  notReady: string[];
  timedOut: boolean;
};

export async function waitForNodeTools(input: {
  nodeIds: readonly string[];
  /** 指定所需动作名；省略时保持原枚举（节点注册任一函数即就绪）。 */
  names?: readonly string[];
  list: (nodeIds: string[], names?: string[]) => IterableIterator<NodeToolInfo>;
  /** 注册/卸载通知：有订阅时按事件唤醒，只保留兜底轮询。 */
  subscribe?: (listener: () => void) => () => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
}): Promise<NodeToolReadiness> {
  const limit = input.timeoutMs ?? 5000;
  const pollMs = input.pollMs ?? 50;
  const now = input.now ?? Date.now;
  const deadline = now() + limit;
  const uniqueIds = [...new Set(input.nodeIds)];
  const requestedNames = input.names?.length ? [...new Set(input.names)] : undefined;
  const snapshot = () => {
    const listed = [...input.list(uniqueIds, requestedNames ? [...requestedNames] : undefined)];
    // 指定所需动作时只返回所需名；未指定时保持原枚举，不改变既有调用方语义。
    const tools = requestedNames ? listed.filter(tool => requestedNames.includes(tool.name)) : listed;
    const byNode = new Map<string, string[]>();
    for (const tool of tools) byNode.set(tool.nodeId, [...(byNode.get(tool.nodeId) ?? []), tool.name]);
    const states = uniqueIds.map(nodeId => {
      const toolNames = byNode.get(nodeId) ?? [];
      const ready = requestedNames ? requestedNames.every(name => toolNames.includes(name)) : byNode.has(nodeId);
      return { nodeId, ready, toolNames };
    });
    return { tools, states, notReady: states.filter(state => !state.ready).map(state => state.nodeId) };
  };
  const subscribe = input.subscribe;
  if (!subscribe) {
    // 没有注册通知时退化为轮询；上限相同，超时给明确终态而不是空清单。
    for (;;) {
      input.signal?.throwIfAborted();
      const current = snapshot();
      if (!current.notReady.length) return { ...current, timedOut: false };
      if (now() >= deadline) return { ...current, timedOut: true };
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  }
  // ACT: 逐节点订阅注册事件，400ms 才挂载的节点在事件到来时立即返回，不让用户重试查询。
  return new Promise<NodeToolReadiness>((resolve, reject) => {
    let settled = false;
    let unsubscribe = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: NodeToolReadiness) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const check = () => {
      if (settled) return;
      const current = snapshot();
      if (!current.notReady.length) finish({ ...current, timedOut: false });
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      unsubscribe();
      if (timer) clearTimeout(timer);
      reject(input.signal?.reason ?? new Error("节点函数查询已取消"));
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      const current = snapshot();
      finish({ ...current, timedOut: current.notReady.length > 0 });
    }, limit);
    unsubscribe = subscribe(check);
    check();
  });
}
