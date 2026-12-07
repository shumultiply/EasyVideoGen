import { computed, type ComputedRef } from "vue";
import { useVueFlow } from "@vue-flow/core";
import type { Connection, Node } from "@vue-flow/core";
import { isTypeCompatible, type NodeData, type NodeHandle } from "./connection";
import { isNodeOutput, type NodeInputValue, type NodeOutput } from "./values";

type Nodes = Node<NodeData>[] | ReadonlyMap<string, Node<NodeData>>;

function findNode(nodes: Nodes, id: string) {
  return Array.isArray(nodes) ? nodes.find(node => node.id === id) : nodes.get(id);
}

export function getTargetSources(targetId: string, targetHandleId: string, nodes: Nodes, edges: Connection[]) {
  const target = findNode(nodes, targetId)?.data?.handles?.find(handle => handle.type === "target" && handle.id === targetHandleId);
  if (!target) return [];

  // ACT: kind 为 derived 的边只表达血缘，不进入生成输入；缺省视为 flow。
  return edges.filter(edge => edge.target === targetId && edge.targetHandle === targetHandleId && (edge as { data?: { kind?: string } }).data?.kind !== "derived").flatMap(edge => {
    const sourceNode = findNode(nodes, edge.source);
    const source = sourceNode?.data?.handles?.find(handle => handle.type === "source" && handle.id === edge.sourceHandle);
    return sourceNode && source && isTypeCompatible(source.dataType, target.dataType) ? [{ node: sourceNode, handle: source }] : [];
  });
}

function readSourceValue(node: Node<NodeData>, handle: NodeHandle): NodeOutput | undefined {
  const outputs = node.data?.outputs;
  if (!outputs) return;
  // 先读取 key，让端口首次新增输出时也能触发监听。
  const output = outputs[handle.id];
  if (output === undefined || !Object.hasOwn(outputs, handle.id)) return;
  if (!isNodeOutput(output) || !isTypeCompatible(output.dataType, handle.dataType)) {
    throw new Error(`节点 ${node.id} 的输出端口 ${handle.id} 值不符合类型声明`);
  }
  return output;
}

export function getSourceValue(sourceId: string, sourceHandleId: string, nodes: Nodes): NodeOutput | undefined {
  const node = findNode(nodes, sourceId);
  const handle = node?.data?.handles?.find(handle => handle.type === "source" && handle.id === sourceHandleId);
  return node && handle ? readSourceValue(node, handle) : undefined;
}

export function getTargetValues(targetId: string, targetHandleId: string, nodes: Nodes, edges: Connection[]): NodeInputValue[] {
  const target = findNode(nodes, targetId)?.data?.handles?.find(handle => handle.type === "target" && handle.id === targetHandleId);
  if (!target) return [];

  return getTargetSources(targetId, targetHandleId, nodes, edges).flatMap<NodeInputValue>(({ node, handle }) => {
    const output = readSourceValue(node, handle);
    const textReady = node.data?.textReady;
    if (!output) return [{ source: node.id, sourceHandle: handle.id, dataType: handle.dataType, value: undefined, textReady }];
    if (!isTypeCompatible(output.dataType, target.dataType)) return [];
    return [{ ...output, source: node.id, sourceHandle: handle.id, textReady }];
  });
}

const textReadyTimeoutMs = 2000;
const textReadyPollIntervalMs = 50;

type TargetSource = { node: Node<NodeData>; handle: NodeHandle };
export type TargetInputSnapshot = { sources: TargetSource[]; values: NodeInputValue[] };
export type TargetInputWaitOptions = { timeoutMs?: number; intervalMs?: number };

function isTextHandle(handle: NodeHandle) {
  return (Array.isArray(handle.dataType) ? handle.dataType : [handle.dataType]).includes("STRING");
}

function loadingTextNodeIds(snapshot: TargetInputSnapshot) {
  return [...new Set(snapshot.sources
    .filter(({ node, handle }) => isTextHandle(handle) && node.data?.textReady === false)
    .map(({ node }) => node.id))];
}

function emptyTextNodeIds(snapshot: TargetInputSnapshot) {
  const textSources = new Set(snapshot.sources
    .filter(({ handle }) => isTextHandle(handle))
    .map(({ node, handle }) => `${node.id}\u0000${handle.id}`));
  return [...new Set(snapshot.values
    .filter(value => typeof value.value === "string" && !value.value.trim() && textSources.has(`${value.source}\u0000${value.sourceHandle}`))
    .map(value => value.source))];
}

export function readTargetInputs(targetId: string, targetHandleId: string, nodes: Nodes, edges: Connection[]): TargetInputSnapshot {
  return {
    sources: getTargetSources(targetId, targetHandleId, nodes, edges),
    values: getTargetValues(targetId, targetHandleId, nodes, edges),
  };
}

/**
 * 有界等待上游文本节点完成加载；超时或内容为空时明确报错，绝不返回缺文本的输入。
 * ACT: 读取函数每轮重新求值，等待期间新增的边和 textReady 变化都能被感知。
 */
export async function waitForTargetInputs(
  read: () => TargetInputSnapshot,
  options: TargetInputWaitOptions = {},
): Promise<TargetInputSnapshot> {
  const timeoutMs = options.timeoutMs ?? textReadyTimeoutMs;
  const intervalMs = options.intervalMs ?? textReadyPollIntervalMs;
  const deadline = Date.now() + timeoutMs;
  let snapshot = read();
  let loading = loadingTextNodeIds(snapshot);
  while (loading.length) {
    if (Date.now() >= deadline) {
      throw new Error(`文本节点 ${loading.join("、")} 仍在加载，已等待 ${Math.round(timeoutMs / 1000)} 秒；请等待加载完成或重新读取磁盘后再生成`);
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, Math.max(0, deadline - Date.now()))));
    snapshot = read();
    loading = loadingTextNodeIds(snapshot);
  }
  const empty = emptyTextNodeIds(snapshot);
  if (empty.length) throw new Error(`文本节点 ${empty.join("、")} 内容为空，请先写入文本或断开该连线后再生成`);
  return snapshot;
}

const targetEdgesKey = Symbol.for("easyvideogen.targetEdges");

export function useNodeInputs(canvas = useVueFlow()) {
  const flow = canvas as typeof canvas & { [targetEdgesKey]?: ComputedRef<Map<string, Connection[]>> };
  const { nodeLookup } = canvas;
  // ACT: 按画布共享分组，保留重复边和原顺序；不依赖 VueFlow 会合并重复端点的连接索引。
  const targetEdges = flow[targetEdgesKey] ?? computed(() => Map.groupBy(canvas.getEdges.value, edge => edge.target));
  if (!flow[targetEdgesKey]) Object.defineProperty(flow, targetEdgesKey, { value: targetEdges });
  return {
    getTargetSources: (targetId: string, targetHandleId: string) => getTargetSources(targetId, targetHandleId, nodeLookup.value, targetEdges.value.get(targetId) ?? []),
    getTargetValues: (targetId: string, targetHandleId: string) => getTargetValues(targetId, targetHandleId, nodeLookup.value, targetEdges.value.get(targetId) ?? []),
    getSourceValue: (sourceId: string, sourceHandleId: string) => getSourceValue(sourceId, sourceHandleId, nodeLookup.value),
    waitForTargetInputs: (targetId: string, targetHandleId: string, options?: TargetInputWaitOptions) =>
      waitForTargetInputs(() => readTargetInputs(targetId, targetHandleId, nodeLookup.value, targetEdges.value.get(targetId) ?? []), options),
  };
}

/** @deprecated 使用 useNodeInputs；保留已发布节点源码的兼容入口。 */
export const useNodeTools = useNodeInputs;
