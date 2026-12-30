import { getCurrentScope, onScopeDispose } from "vue";
import { z } from "zod";
import { useNodeId, useVueFlow } from "@vue-flow/core";
import type { NodeToolInfo, NodeToolsContext } from "@easyvideogen/tools-scaffold/runtime";
import { assertNodeExecutorForWrite, isNodeExecutorMounted, markNodeExecutorMounted, releaseNodeExecutor } from "./executorLease";

export { z };
export type { NodeToolCall, NodeToolInfo, NodeToolsContext } from "@easyvideogen/tools-scaffold/runtime";

export interface NodeToolDefinition<Schema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  parameters: Schema;
  /** ACT: 画布桥执行 Agent 触发的节点函数时额外带上运行归属；手动操作没有这些字段。 */
  execute(args: z.output<Schema>, context: NodeToolRunContext): unknown | Promise<unknown>;
}

/** ACT: 节点函数执行归属；节点生成提交 /batch 时据此区分手动节点与 Agent 发起。 */
export type NodeToolRunContext = {
  signal?: AbortSignal;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
  /** ACT: 服务端登记的画布操作身份；节点生成提交时随 /batch 带上，供入口核对归属。 */
  opId?: string;
  /** ACT: 逻辑请求身份（同一请求重派不变）；节点长任务据它区分重派与新意图。 */
  requestId?: string;
  /** ACT: 宿主任务身份；当前桥接上下文尚未下发，保留透传位。 */
  taskId?: string;
  executorGeneration?: number;
  canvasPath?: string;
  /** ACT: 下发时冻结的文档基线与受控保存路径；节点写盘时作为桥接身份的一部分。 */
  expectedRevision?: string;
  documentPath?: string;
  /** 宿主认证的人工接管代次与模型散列；不接受节点函数从参数里声明。 */
  ownerEpoch?: number;
  modelHash?: string;
  /** ACT: 宿主为导演导出签发的受权作业标识与短时凭据；节点编码时必须原样携带。 */
  jobId?: string;
  credential?: string;
  credentialExpiresAt?: string;
};

/** 桥接宿主可能附带的额外字段（不在共享 NodeToolExecutionContext 类型里）；逐项校验类型后再透传。 */
type NodeToolHostRunContext = NodeToolRunContext & { requestId?: unknown; jobId?: unknown; credential?: unknown; credentialExpiresAt?: unknown };

type RegisteredNodeTool = NodeToolInfo & Pick<NodeToolDefinition, "execute">;
type NodeToolsIndex = { nodes: Map<string, Map<string, RegisteredNodeTool>>; version: number };

// ACT: 生成函数阻塞到供应商终态，真实耗时由模型和时长决定，不能沿用普通节点函数的 120s 上限。
const generationFunctionNames = new Set(["node:generateImage", "node:generateVideo"]);

// 共享 Vue Flow 实例上的注册表供各 UMD 访问，不进入画布 JSON。
const nodeToolsKey = Symbol.for("easyvideogen.nodeTools");
const nodeToolsIndexKey = Symbol.for("easyvideogen.nodeToolsIndex");
const nodeToolsSubscribersKey = Symbol.for("easyvideogen.nodeToolsSubscribers");

function getRegistry(flow: ReturnType<typeof useVueFlow>) {
  const host = flow as typeof flow & {
    [nodeToolsKey]?: Map<string, RegisteredNodeTool>;
    [nodeToolsIndexKey]?: NodeToolsIndex;
    [nodeToolsSubscribersKey]?: Set<() => void>;
  };
  if (!host[nodeToolsKey]) Object.defineProperty(host, nodeToolsKey, { value: new Map<string, RegisteredNodeTool>() });
  const registry = host[nodeToolsKey]!;
  if (!host[nodeToolsSubscribersKey]) Object.defineProperty(host, nodeToolsSubscribersKey, { value: new Set<() => void>() });
  const subscribers = host[nodeToolsSubscribersKey]!;
  const notify = () => { for (const listener of subscribers) listener(); };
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
          notify();
        }
        return this;
      } },
      delete: { value(this: Map<string, RegisteredNodeTool>, key: string) {
        const entry = this.get(key);
        const deleted = Map.prototype.delete.call(this, key);
        if (this === registry && deleted) {
          remove(entry!);
          index.version++;
          notify();
        }
        return deleted;
      } },
      clear: { value(this: Map<string, RegisteredNodeTool>) {
        const size = this.size;
        Map.prototype.clear.call(this);
        if (this === registry && size) {
          index.nodes.clear();
          index.version++;
          notify();
        }
      } },
    });
    Object.defineProperty(host, nodeToolsIndexKey, { value: index });
  }
  return { registry, index: host[nodeToolsIndexKey]!, subscribers };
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
    // ACT: 注册即视为已挂载执行端；节点卸载时释放租约，主进程不再请求该节点的函数。
    markNodeExecutorMounted(nodeId);
    const unregister = () => {
      if (registry.get(key) === entry) registry.delete(key);
      if (![...registry.values()].some(item => item.nodeId === nodeId)) releaseNodeExecutor(nodeId);
    };
    onScopeDispose(unregister);
    return unregister;
  },
};

// 在画布 setup 中创建，按需读取当前节点函数，不复制全量注册表。
export function useNodeToolsContext() {
  const flow = useVueFlow();
  const { registry, index, subscribers } = getRegistry(flow);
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
    subscribe(listener: () => void) {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    async call({ nodeId, name, args }, signal, context) {
      // ACT: 生成函数阻塞到供应商真实终态；无人值守下等待本身不能成为失败理由，只由调用方停止信号终止。
      // 其余函数保持 120s 上限；这里的超时只中断本次等待，不取消服务端任务。
      const timeout = generationFunctionNames.has(name) ? undefined : AbortSignal.timeout(120_000);
      const callSignal = signal && timeout ? AbortSignal.any([signal, timeout]) : signal ?? timeout ?? new AbortController().signal;
      callSignal.throwIfAborted();
      const node = flow.findNode(nodeId);
      if (!node) throw new Error("节点已卸载或不属于当前画布，请重新 getCanvasNodes 确认节点 id");
      // ACT: 节点组件可能由独立脚本加载，执行端租约表与主应用不是同一模块实例；以共享的节点函数注册表为准，
      // 有注册即视为已挂载，并补记主应用租约；没有注册时只给有界等待，超时返回 waitingForExecutor，不重投写。
      const hasRegisteredTool = () => [...registry.values()].some(item => item.nodeId === nodeId);
      let available = hasRegisteredTool();
      if (!available) {
        const deadline = Date.now() + 5000;
        while (!available && Date.now() < deadline) {
          callSignal.throwIfAborted();
          await new Promise(resolve => setTimeout(resolve, 100));
          available = hasRegisteredTool();
          if (!available && !flow.findNode(nodeId)) break;
        }
      }
      if (!available) throw Object.assign(new Error("工作区执行窗口尚未打开，节点函数没有执行；请打开窗口后重试"), { code: "waitingForExecutor", status: 503 });
      if (!context?.readOnly) {
        if (!isNodeExecutorMounted(nodeId)) markNodeExecutorMounted(nodeId);
        assertNodeExecutorForWrite(nodeId);
      }
      const key = `${nodeId}:${name}`;
      const entry = registry.get(key) ?? await waitForEntry(nodeId, key, callSignal);
      if (!entry) throw new Error(`节点「${String(node.data.label ?? node.label ?? nodeId)}」没有函数 ${name}；${describeNodeTools(nodeId)}。请先用 getNodeTools 确认`);
      let cancel: () => void = () => {};
      try {
        const result = await Promise.race([
          Promise.resolve().then(async () => {
            callSignal.throwIfAborted();
            if (registry.get(key) !== entry || !flow.findNode(nodeId)) throw new Error("节点函数已卸载或不属于本轮画布");
            // ACT: 本次调用的归属逐次显式传给节点函数；nodeAi 不再从页面级全局状态推断调用者身份。
            // ACT: 会话、目标、版本、代次与信号全部由宿主上下文透传，节点参数（args）不参与覆盖。
            const hostContext = context as NodeToolHostRunContext | undefined;
            return await entry.execute(args, {
              signal: callSignal,
              ...(hostContext?.sessionFile ? { sessionFile: hostContext.sessionFile } : {}),
              ...(hostContext?.rootSessionFile ? { rootSessionFile: hostContext.rootSessionFile } : {}),
              ...(hostContext?.runId ? { runId: hostContext.runId } : {}),
              ...(hostContext?.opId ? { opId: hostContext.opId } : {}),
              ...(typeof hostContext?.requestId === "string" && hostContext.requestId ? { requestId: hostContext.requestId } : {}),
              // ACT: taskId 目前不在宿主桥接上下文类型里；桥接方补字段后自动透传，未补时保持缺省。
              ...(typeof hostContext?.taskId === "string" ? { taskId: hostContext.taskId } : {}),
              ...(typeof hostContext?.executorGeneration === "number" ? { executorGeneration: hostContext.executorGeneration } : {}),
              ...(hostContext?.canvasPath ? { canvasPath: hostContext.canvasPath } : {}),
              ...(hostContext?.expectedRevision ? { expectedRevision: hostContext.expectedRevision } : {}),
              ...(hostContext?.documentPath ? { documentPath: hostContext.documentPath } : {}),
              ...(typeof hostContext?.ownerEpoch === "number" ? { ownerEpoch: hostContext.ownerEpoch } : {}),
              ...(hostContext?.modelHash ? { modelHash: hostContext.modelHash } : {}),
              ...(typeof hostContext?.jobId === "string" ? { jobId: hostContext.jobId } : {}),
              ...(typeof hostContext?.credential === "string" ? { credential: hostContext.credential } : {}),
              ...(typeof hostContext?.credentialExpiresAt === "string" ? { credentialExpiresAt: hostContext.credentialExpiresAt } : {}),
            });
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
