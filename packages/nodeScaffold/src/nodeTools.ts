import { getCurrentScope, onScopeDispose } from "vue";
import { z } from "zod";
import { useNodeId, useVueFlow } from "@vue-flow/core";
import type { NodeToolInfo, NodeToolsContext } from "@easyvideogen/tools-scaffold/runtime";

export { z };
export type { NodeToolCall, NodeToolInfo, NodeToolsContext } from "@easyvideogen/tools-scaffold/runtime";

export interface NodeToolDefinition<Schema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  parameters: Schema;
  execute(args: z.output<Schema>, context: { signal?: AbortSignal }): unknown | Promise<unknown>;
}

type RegisteredNodeTool = NodeToolInfo & Pick<NodeToolDefinition, "execute">;
type NodeToolsIndex = { nodes: Map<string, Map<string, RegisteredNodeTool>>; version: number };

// 共享 Vue Flow 实例上的注册表供各 UMD 访问，不进入画布 JSON。
const nodeToolsKey = Symbol.for("easyvideogen.nodeTools");
const nodeToolsIndexKey = Symbol.for("easyvideogen.nodeToolsIndex");

function getRegistry(flow: ReturnType<typeof useVueFlow>) {
  const host = flow as typeof flow & {
    [nodeToolsKey]?: Map<string, RegisteredNodeTool>;
    [nodeToolsIndexKey]?: NodeToolsIndex;
  };
  if (!host[nodeToolsKey]) Object.defineProperty(host, nodeToolsKey, { value: new Map<string, RegisteredNodeTool>() });
  const registry = host[nodeToolsKey]!;
  if (!host[nodeToolsIndexKey]) {
    const index: NodeToolsIndex = { nodes: new Map(), version: 0 };
    const add = (entry: RegisteredNodeTool) => {
      let node = index.nodes.get(entry.nodeId);
      if (!node) index.nodes.set(entry.nodeId, node = new Map());
      node.set(entry.name, entry);
    };
    const remove = (entry: RegisteredNodeTool) => {
      const node = index.nodes.get(entry.nodeId);
      if (node?.get(entry.name) !== entry) return;
      node.delete(entry.name);
      if (!node.size) index.nodes.delete(entry.nodeId);
    };
    for (const entry of registry.values()) add(entry);
    // ACT: 旧 UMD 仍写原 Map；在共享 Map 上同步索引，避免每次读取扫描全部节点函数。
    Object.defineProperties(registry, {
      set: { value(this: Map<string, RegisteredNodeTool>, key: string, entry: RegisteredNodeTool) {
        const previous = this.get(key);
        Map.prototype.set.call(this, key, entry);
        if (this === registry && previous !== entry) {
          if (previous) remove(previous);
          add(entry);
          index.version++;
        }
        return this;
      } },
      delete: { value(this: Map<string, RegisteredNodeTool>, key: string) {
        const entry = this.get(key);
        const deleted = Map.prototype.delete.call(this, key);
        if (this === registry && deleted) {
          remove(entry!);
          index.version++;
        }
        return deleted;
      } },
      clear: { value(this: Map<string, RegisteredNodeTool>) {
        const size = this.size;
        Map.prototype.clear.call(this);
        if (this === registry && size) {
          index.nodes.clear();
          index.version++;
        }
      } },
    });
    Object.defineProperty(host, nodeToolsIndexKey, { value: index });
  }
  return { registry, index: host[nodeToolsIndexKey]! };
}

export const nodeTools = {
  register<Schema extends z.ZodType>(definition: NodeToolDefinition<Schema>) {
    if (!getCurrentScope()) throw new Error("请在节点 setup 中注册 nodeTools");
    const nodeId = useNodeId();
    if (!nodeId) throw new Error("当前组件不属于画布节点");
    if (!/^[a-z][a-zA-Z0-9]{0,63}$/.test(definition.name)) throw new Error("节点函数名必须使用小驼峰，最多 64 个字符");
    const parameters = z.toJSONSchema(definition.parameters, { io: "input", target: "draft-07" });
    if (!definition.description.trim() || parameters.type !== "object" || typeof definition.execute !== "function") {
      throw new Error("节点函数需要描述、Zod 对象参数和 execute 方法");
    }
    const { registry } = getRegistry(useVueFlow());
    const name = `node:${definition.name}` as const;
    const key = `${nodeId}:${name}`;
    const entry: RegisteredNodeTool = {
      nodeId, name, description: definition.description.trim(),
      parameters,
      async execute(args, context) {
        const parsed = await definition.parameters.parseAsync(args);
        context.signal?.throwIfAborted();
        return definition.execute(parsed, context);
      },
    };
    registry.set(key, entry);
    const unregister = () => { if (registry.get(key) === entry) registry.delete(key); };
    onScopeDispose(unregister);
    return unregister;
  },
};

// 在画布 setup 中创建，按需读取当前节点函数，不复制全量注册表。
// ACT: 生成函数阻塞到供应商终态，真实耗时由模型和时长决定，不能沿用普通节点函数的 120s 上限。
const generationFunctionNames = new Set(["node:generateImage", "node:generateVideo"]);

export function useNodeToolsContext() {
  const flow = useVueFlow();
  const { registry, index } = getRegistry(flow);
  function* list(nodeIds: string[], names?: string[]): IterableIterator<NodeToolInfo> {
    const nameSet = names ? new Set(names) : undefined;
    for (const nodeId of new Set(nodeIds)) {
      const node = flow.findNode(nodeId);
      if (!node) continue;
      for (const entry of index.nodes.get(nodeId)?.values() ?? []) {
        if (nameSet && !nameSet.has(entry.name)) continue;
        const { execute: _execute, ...info } = entry;
        yield { ...info, nodeLabel: String(node.data.label ?? node.label ?? nodeId) };
      }
    }
  }
  function describeNodeTools(nodeId: string) {
    const names = [...(index.nodes.get(nodeId)?.values() ?? [])].map(entry => entry.name);
    return names.length ? `可用函数：${names.join("、")}` : "该节点当前没有可用函数（组件可能仍在加载），请稍后重试";
  }
  // ACT: 节点组件按需加载，register 晚于 addNode 返回；函数调用先做有界等待，
  // 把"刚新增的节点还没注册"从失败改成一次成功调用，而不是让 Agent 反复查询重试。
  async function waitForEntry(nodeId: string, key: string, signal: AbortSignal) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 100));
      const entry = registry.get(key);
      if (entry) return entry;
      if (!flow.findNode(nodeId)) return undefined;
    }
    return undefined;
  }
  return (): NodeToolsContext => ({
    get tools() { return [...list([...index.nodes.keys()])]; },
    get version() { return index.version; },
    list,
    async call({ nodeId, name, args }, signal) {
      // ACT: 生成函数会阻塞到供应商真实终态（视频可达十余分钟），其余函数保持 120s 上限。
      const timeout = AbortSignal.timeout(generationFunctionNames.has(name) ? 30 * 60_000 : 120_000);
      const callSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      callSignal.throwIfAborted();
      const node = flow.findNode(nodeId);
      if (!node) throw new Error("节点已卸载或不属于当前画布，请重新 getCanvasNodes 确认节点 id");
      const key = `${nodeId}:${name}`;
      const entry = registry.get(key) ?? await waitForEntry(nodeId, key, callSignal);
      if (!entry) throw new Error(`节点「${String(node.data.label ?? node.label ?? nodeId)}」没有函数 ${name}；${describeNodeTools(nodeId)}。请先用 getNodeTools 确认`);
      let cancel: () => void = () => {};
      try {
        const result = await Promise.race([
          Promise.resolve().then(() => {
            callSignal.throwIfAborted();
            if (registry.get(key) !== entry || !flow.findNode(nodeId)) throw new Error("节点函数已卸载或不属于本轮画布");
            return entry.execute(args, { signal: callSignal });
          }),
          new Promise<never>((_resolve, reject) => {
            cancel = () => reject(callSignal.reason);
            callSignal.addEventListener("abort", cancel, { once: true });
          }),
        ]);
        callSignal.throwIfAborted();
        return result ?? null;
      } finally {
        callSignal.removeEventListener("abort", cancel);
      }
    },
  });
}
