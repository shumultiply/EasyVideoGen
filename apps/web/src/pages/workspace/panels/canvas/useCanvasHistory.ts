import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from "vue";
import { debounce } from "lodash-es";
import { useVueFlow, type Node, type Edge } from "@vue-flow/core";
import { ElMessage } from "element-plus";
import { useNodeEvent } from "@easyvideogen/nodes-scaffold/nodeEvent";

type CanvasSnapshot = { nodes: Node[]; edges: Edge[]; unavailableNodeIds: string[]; oversizedDataSignatures: Array<[string, string]>; key: string };

const historyDataFields = ["outputs", "versions", "referenceOrder"] as const;
const maxNodeDataBytes = 256 * 1024;
const textEncoder = new TextEncoder();

// 与 capture() 取同一组历史字段；调用方用它判断 data 变化是否需要记录历史。
function pickHistoryData(data: Node["data"] | undefined) {
  const value = data ?? {};
  return Object.fromEntries(["label", ...historyDataFields]
    .filter(key => Object.hasOwn(value, key))
    .map(key => [key, value[key]]));
}

export function historyDataKey(data: Node["data"] | undefined) {
  return JSON.stringify(pickHistoryData(data));
}

function hashHistoryData(value: string) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  return (hash >>> 0).toString(16);
}

export function useCanvasHistory(flow: ReturnType<typeof useVueFlow>, binding: () => string) {
  const snapshots = shallowRef<CanvasSnapshot[]>([]);
  const cursor = ref(-1);
  const applying = ref(false);
  const grouping = ref(0);
  const nodeReferences = new Map<string, Node>();
  const edgeReferences = new Map<string, Edge>();
  const nodeRuntimeFields = new Set(["data", "computedPosition", "handleBounds", "selected", "dimensions", "isParent", "resizing", "dragging", "events", "initialized"]);
  const edgeRuntimeFields = new Set(["data", "selected", "sourceNode", "targetNode", "sourceX", "sourceY", "targetX", "targetY", "events", "initialized"]);
  let revision = 0;
  let dragging = false;
  const canUndo = computed(() => !!binding() && !applying.value && !grouping.value && cursor.value > 0);
  const canRedo = computed(() => !!binding() && !applying.value && !grouping.value && cursor.value < snapshots.value.length - 1);

  function capture(): CanvasSnapshot {
    flow.getNodes.value.forEach(node => nodeReferences.set(node.id, node));
    flow.getEdges.value.forEach(edge => edgeReferences.set(edge.id, edge));
    const fields = (element: Node | Edge, runtimeFields: Set<string>) => Object.fromEntries(
      Object.entries(element).filter(([key]) => !runtimeFields.has(key)),
    );
    const unavailableNodeIds: string[] = [];
    const oversizedDataSignatures: Array<[string, string]> = [];
    const nodes = flow.getNodes.value.map(node => {
      const data = pickHistoryData(node.data);
      const serializedData = JSON.stringify(data);
      // ACT: UTF-8 每字符最多 3 字节，远低于上限时无需编码即可判定未超限，省去逐节点字节数组分配。
      if (serializedData.length * 3 > maxNodeDataBytes && textEncoder.encode(serializedData).byteLength > maxNodeDataBytes) {
        unavailableNodeIds.push(node.id);
        oversizedDataSignatures.push([node.id, hashHistoryData(serializedData)]);
        return { ...fields(node, nodeRuntimeFields), data: {} };
      }
      return { ...fields(node, nodeRuntimeFields), data };
    });
    const key = JSON.stringify({
      nodes,
      edges: flow.getEdges.value.map(edge => fields(edge, edgeRuntimeFields)),
      unavailableNodeIds,
      oversizedDataSignatures,
    });
    return { ...JSON.parse(key), key };
  }

  function commit() {
    if (!binding() || applying.value || grouping.value) return;
    const snapshot = capture();
    if (snapshot.key === snapshots.value[cursor.value]?.key) return;
    // ACT: 最多保存 100 步；单节点历史数据上限 256 KiB，超限节点保留占位与指纹但不可恢复。
    snapshots.value = [...snapshots.value.slice(0, cursor.value + 1), snapshot].slice(-101);
    cursor.value = snapshots.value.length - 1;
    const nodeIds = new Set(snapshots.value.flatMap(item => item.nodes.map(node => node.id)));
    const edgeIds = new Set(snapshots.value.flatMap(item => item.edges.map(edge => edge.id)));
    for (const id of nodeReferences.keys()) if (!nodeIds.has(id)) nodeReferences.delete(id);
    for (const id of edgeReferences.keys()) if (!edgeIds.has(id)) edgeReferences.delete(id);
  }

  // ACT: 合并 250ms 内的连续变更（生成输出高频更新、连续输入等），避免每次变化都全量序列化画布。
  // 撤销/重做、拖拽与 batch 都会先 cancel 再同步 commit，快照内容不变，只是把连续变更合并成一步。
  const record = debounce(commit, 250);

  function restoreFields(element: Node | Edge, snapshot: Node | Edge, runtimeFields: Set<string>) {
    for (const key of Object.keys(element)) {
      if (!runtimeFields.has(key) && !Object.hasOwn(snapshot, key) && typeof Reflect.get(element, key) !== "function") Reflect.deleteProperty(element, key);
    }
    for (const [key, value] of Object.entries(snapshot)) {
      if (!runtimeFields.has(key)) Reflect.set(element, key, value);
    }
  }

  async function restore(index: number) {
    const target = snapshots.value[index];
    if (!target || !binding() || applying.value || grouping.value) return;
    if (target.unavailableNodeIds.length) {
      ElMessage.warning("目标历史包含超过 256 KiB 的节点数据，无法撤销或重做这一步。");
      return;
    }
    const snapshot = JSON.parse(JSON.stringify(target)) as CanvasSnapshot;
    const currentRevision = revision;
    const before = capture();
    const nodeIds = new Set(snapshot.nodes.map(node => node.id));
    const removedNodes = flow.getNodes.value.filter(node => !nodeIds.has(node.id));
    applying.value = true;
    record.cancel();
    try {
      for (const node of removedNodes) {
        await useNodeEvent(node.id, flow).emit("save");
        if (currentRevision !== revision) return;
        await useNodeEvent(node.id, flow).emit("delete");
        if (currentRevision !== revision) return;
      }
      if (capture().key !== before.key || removedNodes.some(node => flow.findNode(node.id) !== node)) {
        throw new Error("画布已发生变化，请重新撤销或重做");
      }
      flow.setNodes(snapshot.nodes.map(saved => {
        const node = flow.findNode(saved.id);
        if (node) {
          restoreFields(node, saved, nodeRuntimeFields);
          if (Object.hasOwn(saved.data ?? {}, "label")) node.data.label = saved.data!.label;
          else delete node.data.label;
          for (const key of historyDataFields) {
            if (Object.hasOwn(saved.data ?? {}, key)) node.data[key] = saved.data![key];
            else delete node.data[key];
          }
          return node;
        }
        const data = JSON.parse(JSON.stringify(nodeReferences.get(saved.id)?.data ?? saved.data ?? {}));
        if (Object.hasOwn(saved.data ?? {}, "label")) data.label = saved.data!.label;
        else delete data.label;
        for (const key of historyDataFields) {
          if (Object.hasOwn(saved.data ?? {}, key)) data[key] = saved.data![key];
          else delete data[key];
        }
        const restored = { ...saved, data };
        Reflect.deleteProperty(restored, "initialized");
        return restored;
      }));
      flow.setEdges(snapshot.edges.map(saved => {
        const edge = flow.findEdge(saved.id);
        if (edge) {
          restoreFields(edge, saved, edgeRuntimeFields);
          return edge;
        }
        return { ...saved, data: JSON.parse(JSON.stringify(edgeReferences.get(saved.id)?.data ?? saved.data ?? {})) };
      }));
      await nextTick();
      if (currentRevision !== revision) return;
      snapshots.value[index] = capture();
      cursor.value = index;
    } finally {
      if (currentRevision === revision) {
        record.cancel();
        applying.value = false;
        commit();
      }
    }
  }

  async function undo() {
    record.cancel();
    commit();
    if (canUndo.value) await restore(cursor.value - 1);
  }

  async function redo() {
    record.cancel();
    commit();
    if (canRedo.value) await restore(cursor.value + 1);
  }

  async function batch(action: () => Promise<void>) {
    if (!binding() || applying.value) throw new Error("画布尚未就绪");
    record.cancel();
    commit();
    const currentRevision = revision;
    grouping.value++;
    try {
      await action();
    } finally {
      await nextTick();
      if (currentRevision === revision) {
        grouping.value--;
        record.cancel();
        commit();
      }
    }
  }

  flow.onNodeDragStart(() => {
    if (!binding() || applying.value || dragging) return;
    record.cancel();
    commit();
    dragging = true;
    grouping.value++;
  });
  flow.onNodeDragStop(async () => {
    if (!dragging) return;
    const currentRevision = revision;
    dragging = false;
    await nextTick();
    if (currentRevision !== revision) return;
    grouping.value--;
    record.cancel();
    commit();
  });

  function reset() {
    revision++;
    record.cancel();
    snapshots.value = [];
    cursor.value = -1;
    nodeReferences.clear();
    edgeReferences.clear();
    applying.value = false;
    grouping.value = 0;
    dragging = false;
    if (binding()) commit();
  }

  watch(binding, reset, { immediate: true, flush: "sync" });
  onScopeDispose(() => { revision++; record.cancel(); });

  const getRetainedNodes = () => [...nodeReferences.values(), ...flow.getNodes.value];
  return { canUndo, canRedo, record, commit, reset, undo, redo, batch, getRetainedNodes };
}
