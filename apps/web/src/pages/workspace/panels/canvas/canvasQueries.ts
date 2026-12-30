import { canvasSchemas, type CanvasToolCall } from "@easyvideogen/tool-canvas/runtime";
import { assertNodeReadTool, isCanvasReadOperation } from "@easyvideogen/node-shared/agentBridgeProtocol";
import { waitForNodeTools } from "./nodeToolReadiness";
import { buildNodeToolContext } from "./nodeToolContext";
import type { NodeToolsContext } from "@easyvideogen/tools-scaffold/runtime";

type CanvasNode = { id: string; type?: string; label?: unknown; position: { x: number; y: number }; selected?: boolean; data: Record<string, unknown> };
type CanvasEdge = { id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null; data?: { kind?: unknown } | null };
type ValueOptions = { textOffset: number; textLimit: number; valueOffset: number; valueLimit: number };
type OmittedValue = { path: string[]; reason: string; total?: number; nextOffset?: number };
const encoder = new TextEncoder();
const responseBytes = 64 * 1024;
const pageBytes = 52 * 1024;
const scanLimit = 2000;
// ACT: 画布读取清单只在共享协议里登记一次；这里复用同一实现，避免 Web/Server 两份清单漂移。
export const isCanvasRead = isCanvasReadOperation;

/** 只读节点投影只开放给内置导演台节点；同名第三方节点不能用读权限读取自己的状态。 */
const directorReadNodeTypes = new Set(["director3dNode", "remote-director3dNode"]);

function jsonSize(value: unknown, limit = responseBytes) {
  let remaining = limit;
  const ancestors = new Set<object>();
  function measure(value: unknown, depth: number) {
    if (remaining < 0) return;
    if (typeof value === "string") {
      if (value.length > remaining) { remaining = -1; return; }
      remaining -= encoder.encode(JSON.stringify(value)).length;
    } else if (value === null || typeof value !== "object") {
      remaining -= (JSON.stringify(value) ?? "null").length;
    } else {
      const prototype = Object.getPrototypeOf(value);
      if (depth > 64 || ancestors.has(value) || typeof Reflect.get(value, "toJSON") === "function"
        || (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)) { remaining = -1; return; }
      ancestors.add(value);
      remaining -= 2;
      let count = 0;
      if (Array.isArray(value)) {
        if (value.length > remaining) remaining = -1;
        else for (let index = 0; index < value.length && remaining >= 0; index++) {
          if (index) remaining--;
          measure(value[index], depth + 1);
        }
      } else {
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue;
          const entry = Reflect.get(value, key);
          if (entry === undefined || typeof entry === "function") continue;
          if (count++) remaining--;
          measure(key, depth + 1);
          remaining--;
          measure(entry, depth + 1);
          if (remaining < 0) break;
        }
      }
      ancestors.delete(value);
    }
  }
  measure(value, 0);
  return limit - remaining;
}

// ACT: 投影只遍历有界的字段和字符串，不调用节点自定义 toJSON，也不复制整幅画布。
function projectValue(value: unknown, options: ValueOptions, path: string[] = []) {
  const truncated: OmittedValue[] = [];
  let remaining = 36 * 1024;
  let visited = 0;
  const ancestors = new Set<object>();
  function omit(path: string[], reason: string, extra: Partial<OmittedValue> = {}) {
    const entry = { path, reason, ...extra };
    truncated.push(entry);
    remaining -= jsonSize(entry) + 1;
    return null;
  }
  function copy(value: unknown, path: string[], depth: number): unknown {
    if (jsonSize(path, 2048) > 2048) return omit(path.slice(0, -1), "pathBytesLimit");
    const reserve = jsonSize(path) + 1024;
    if (remaining < reserve || ++visited > 256) return omit(path, "budget");
    if (typeof value === "string") {
      const offset = options.textOffset;
      const end = Math.min(value.length, offset + options.textLimit, offset + Math.floor((remaining - reserve) / 6));
      const text = value.slice(offset, end);
      remaining -= jsonSize(text);
      if (offset > 0 || end < value.length) omit(path, "text", { total: value.length, ...(end < value.length ? { nextOffset: end } : {}) });
      return text;
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") { remaining -= 32; return value; }
    if (typeof value !== "object") return null;
    if (path.length >= 64) return omit(path, "pathDepthLimit");
    // ACT: data.versions[].params.imagePlan.subject[].attributes 需要 8 层；深度 6 会把 attributes 截成 null，令合法首帧被误判为合同损坏。
    if (depth >= 10) return omit(path, "depth");
    if (ancestors.has(value)) return omit(path, "circular");
    ancestors.add(value);
    const offset = depth === 0 ? options.valueOffset : 0;
    const result: unknown[] | Record<string, unknown> = Array.isArray(value) ? [] : Object.create(null);
    let count = 0;
    if (Array.isArray(value)) {
      for (let index = offset; index < value.length; index++) {
        if (count >= options.valueLimit || remaining < reserve || visited >= 256) {
          omit(path, "entries", { total: value.length, nextOffset: index });
          break;
        }
        (result as unknown[]).push(copy(value[index], [...path, String(index)], depth + 1));
        count++;
      }
      if (offset > 0 && offset + count >= value.length) omit(path, "entries", { total: value.length });
    } else {
      let index = 0;
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (index++ < offset) continue;
        if (count >= options.valueLimit || remaining < reserve || visited >= 256) {
          omit(path, "entries", { nextOffset: index - 1 });
          break;
        }
        if (key.length > 256) { omit(path, "keyTooLong", { nextOffset: index }); break; }
        remaining -= jsonSize(key) + 2;
        (result as Record<string, unknown>)[key] = copy(Reflect.get(value, key), [...path, key], depth + 1);
        count++;
      }
      if (offset > 0 && !truncated.some(item => item.path === path)) omit(path, "entries");
    }
    ancestors.delete(value);
    return result;
  }
  return { value: copy(value, path, 0), truncated };
}

export function canvasNodeSummary(node: CanvasNode) {
  const label = typeof node.data.label === "string" ? node.data.label : typeof node.label === "string" ? node.label : node.id;
  return { id: node.id, type: node.type, label: label.slice(0, 512), ...(label.length > 512 ? { labelTruncated: true } : {}), selected: !!node.selected };
}

// ACT: kind 只允许 flow/derived；缺省按 flow，非法值明确报错，不能静默当 derived 或随意跳过。
function canvasEdgeKind(edge: CanvasEdge) {
  const kind = edge.data?.kind;
  if (kind === undefined || kind === null) return "flow" as const;
  if (kind === "flow" || kind === "derived") return kind;
  throw new Error(`画布连线 ${edge.id} 的 data.kind 非法：${JSON.stringify(kind)}；只允许 flow 或 derived`);
}

export function canvasEdgeSummary(edge: CanvasEdge) {
  return { id: edge.id, source: edge.source, target: edge.target, sourceHandle: edge.sourceHandle, targetHandle: edge.targetHandle, kind: canvasEdgeKind(edge) };
}

export function createCanvasQueries(source: {
  nodes(): readonly CanvasNode[];
  edges(): readonly CanvasEdge[];
  findNode(id: string): CanvasNode | undefined;
  viewport(): { x: number; y: number; zoom: number };
  selectedCount(): number;
  nodeRevision(): number;
  edgeRevision(): number;
  canvases(signal?: AbortSignal): Promise<{ id: string; name: string }[]>;
  nodeTypes(): { type: string; label: string }[];
  nodeTools(): NodeToolsContext;
}) {
  const sessionId = crypto.randomUUID();
  function findNode(id: string) {
    const node = source.findNode(id);
    if (!node) throw new Error(`节点不存在：${id}`);
    return node;
  }

  return async function read(request: CanvasToolCall, canvasId: string, signal: AbortSignal) {
    if (!isCanvasRead(request.name)) throw new Error("未知画布查询");
    if (request.name === "readNodeTool") {
      const args = canvasSchemas.readNodeTool.parse(request.args);
      const node = findNode(args.nodeId);
      if (!directorReadNodeTypes.has(String(node.type ?? ""))) {
        throw new Error("只读节点投影只对内置导演台实例开放；同名第三方节点不接受读取");
      }
      assertNodeReadTool(args.name.slice("node:".length));
      signal.throwIfAborted();
      // ACT: 只读投影不触发画布落盘；会话、目标、版本与代次从宿主请求完整透传，节点参数不能覆写。
      return source.nodeTools().call({ nodeId: args.nodeId, name: args.name, args: args.args }, signal, {
        ...buildNodeToolContext({
          ...(request as Parameters<typeof buildNodeToolContext>[0]),
          ...(request.canvasPath ? {} : { canvasPath: canvasId }),
        }),
        readOnly: true,
      });
    }
    const name = request.name as "getCanvas" | "findCanvasNodes" | "getCanvasNodes" | "getCanvasEdges" | "getNodeTools";
    const args = canvasSchemas[name].parse(request.args);
    if (args.canvasId !== undefined && args.canvasId !== canvasId) throw new Error("目标画布已切换，请重新查询画布");
    const { cursor, ...filters } = args;
    const metadata = name === "getCanvas" ? {
      canvases: (args as { include?: string[] }).include?.includes("canvases") ? await source.canvases(signal) : [],
      types: (args as { include?: string[] }).include?.includes("nodeTypes") ? source.nodeTypes() : [],
    } : undefined;
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([name, filters, metadata])));
    signal.throwIfAborted();
    const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const revision = name === "getCanvasEdges" ? source.edgeRevision() : name === "getNodeTools" ? `${source.nodeRevision()}:${source.nodeTools().version}` : source.nodeRevision();
    let offset = 0;
    if (cursor) {
      let page: unknown;
      try { page = JSON.parse(cursor); } catch { throw new Error("分页游标无效，请重新查询"); }
      if (!Array.isArray(page) || page.length !== 6 || page[0] !== sessionId || page[1] !== canvasId || page[2] !== revision || page[3] !== key || !Number.isSafeInteger(page[4]) || page[4] < 0 || page[5] !== name) {
        throw new Error("画布结构或查询参数已变化，分页游标失效，请重新查询");
      }
      offset = page[4];
    }
    const items: unknown[] = [];
    let bytes = 0;
    function append(value: unknown) {
      const size = jsonSize(value) + 1;
      if (bytes + size > pageBytes) {
        if (!items.length) throw new Error("单项结果超过读取预算，请缩小 fields、dataKeys、names 或 textLimit；函数参数定义不会截断");
        return false;
      }
      bytes += size;
      items.push(value);
      return true;
    }
    function finish(field: string, hasMore: boolean, extra: Record<string, unknown> = {}) {
      const result = { canvasId, ...(field ? { [field]: items } : {}), ...extra, hasMore, nextCursor: hasMore ? JSON.stringify([sessionId, canvasId, revision, key, offset, name]) : null };
      if (jsonSize(result) > responseBytes) throw new Error("读取结果超过 64 KiB，请缩小查询范围");
      return result;
    }

    switch (name) {
      case "getCanvas": {
        const args = canvasSchemas.getCanvas.parse(request.args);
        const canvases = metadata!.canvases;
        const types = metadata!.types;
        const total = Math.max(canvases.length, types.length);
        const canvasItems: unknown[] = [];
        const typeItems: unknown[] = [];
        while (offset < total && items.length < args.limit) {
          const canvas = canvases[offset];
          const type = types[offset];
          const pair = { ...(canvas ? { canvas } : {}), ...(type ? { type } : {}) };
          if (!append(pair)) break;
          if (canvas) canvasItems.push(canvas);
          if (type) typeItems.push(type);
          offset++;
        }
        return finish("", offset < total, {
          id: canvasId, nodeCount: source.nodes().length, edgeCount: source.edges().length,
          selectedCount: source.selectedCount(), viewport: { ...source.viewport() },
          ...(args.include?.includes("canvases") ? { canvases: canvasItems, canvasCount: canvases.length } : {}),
          ...(args.include?.includes("nodeTypes") ? { availableNodeTypes: typeItems, nodeTypeCount: types.length } : {}),
        });
      }
      case "findCanvasNodes": {
        const args = canvasSchemas.findCanvasNodes.parse(request.args);
        const nodes = source.nodes();
        const keyword = args.query?.trim().toLocaleLowerCase();
        const types = args.types?.length ? new Set(args.types) : undefined;
        const start = offset;
        // ACT: ID 读取复用原生索引；关键词检索按 2000 条分段扫描，频繁全图检索时再维护名称索引。
        while (offset < nodes.length && offset - start < scanLimit && items.length < args.limit) {
          const node = nodes[offset]!;
          const summary = canvasNodeSummary(node);
          const label = typeof node.data.label === "string" ? node.data.label : typeof node.label === "string" ? node.label : node.id;
          if ((!types || types.has(node.type ?? "")) && (!args.selectedOnly || node.selected) && (!keyword || `${node.id} ${label}`.toLocaleLowerCase().includes(keyword))) {
            if (!append(summary)) break;
          }
          offset++;
        }
        return finish("nodes", offset < nodes.length, { scanned: offset - start, totalNodes: nodes.length });
      }
      case "getCanvasNodes": {
        const args = canvasSchemas.getCanvasNodes.parse(request.args);
        const ids = [...new Set(args.nodeIds)];
        while (offset < ids.length) {
          const node = findNode(ids[offset]!);
          const summary = canvasNodeSummary(node);
          const fields: Record<string, unknown> = {
            label: typeof node.data.label === "string" ? node.data.label : node.label ?? node.id,
            type: node.type, position: { x: node.position.x, y: node.position.y },
            ports: node.data.handles ?? [], outputs: node.data.outputs ?? {}, data: node.data,
          };
          let projected: unknown;
          let path: string[] = [];
          if (args.path) {
            path = args.path;
            projected = fields;
            for (const part of path) {
              if (!projected || typeof projected !== "object" || !Object.hasOwn(projected, part)) throw new Error(`节点 ${node.id} 不存在路径 ${path.join(".")}`);
              projected = Reflect.get(projected, part);
            }
            if (args.textOffset > 0 && typeof projected !== "string") throw new Error("textOffset 仅用于字符串路径");
            if (args.valueOffset > 0 && (!projected || typeof projected !== "object")) throw new Error("valueOffset 仅用于数组或对象路径");
          } else {
            projected = Object.create(null);
            for (const field of args.fields) {
              (projected as Record<string, unknown>)[field] = field === "data" && args.dataKeys
                ? Object.fromEntries(args.dataKeys.filter(key => Object.hasOwn(node.data, key)).map(key => [key, node.data[key]])) : fields[field];
            }
          }
          const preview = projectValue(projected, args, path);
          if (!args.path) {
            preview.truncated = preview.truncated.flatMap(item => item.path.length ? [item]
              : args.fields.slice(item.nextOffset ?? 0).map(field => ({ path: [field], reason: "budget" })));
          }
          const value = args.path ? { id: node.id, path, value: preview.value, truncated: preview.truncated }
            : { id: node.id, ...(preview.value as object), selected: summary.selected, truncated: preview.truncated };
          if (!append(value)) break;
          offset++;
        }
        return finish("nodes", offset < ids.length);
      }
      case "getCanvasEdges": {
        const args = canvasSchemas.getCanvasEdges.parse(request.args);
        const ids = args.nodeIds ? new Set(args.nodeIds) : undefined;
        ids?.forEach(findNode);
        const edges = source.edges();
        const start = offset;
        while (offset < edges.length && offset - start < scanLimit && items.length < args.limit) {
          const edge = edges[offset]!;
          if (!ids || (args.direction !== "incoming" && ids.has(edge.source)) || (args.direction !== "outgoing" && ids.has(edge.target))) {
            if (!append(canvasEdgeSummary(edge))) break;
          }
          offset++;
        }
        return finish("edges", offset < edges.length, { scanned: offset - start, totalEdges: edges.length });
      }
      case "getNodeTools": {
        const args = canvasSchemas.getNodeTools.parse(request.args);
        args.nodeIds.forEach(findNode);
        // ACT: 发现与调用共用 5 秒上限；按 nodeId 分别判定就绪，指定 names 时确认全部所需动作已注册。
        const nodeTools = source.nodeTools();
        const readiness = await waitForNodeTools({
          nodeIds: args.nodeIds,
          names: args.names,
          list: (nodeIds, names) => nodeTools.list(nodeIds, names),
          // ACT: 有注册通知就按事件唤醒，慢挂载节点不用等满轮询间隔。
          ...(nodeTools.subscribe ? { subscribe: nodeTools.subscribe.bind(nodeTools) } : {}),
          signal,
          timeoutMs: 5000,
        });
        const tools = readiness.tools;
        let index = 0;
        for (const tool of tools) {
          if (index++ < offset) continue;
          if (items.length >= args.limit || !append(tool)) return finish("nodeTools", true, { nodeStates: readiness.states, notReady: readiness.notReady, timedOut: readiness.timedOut });
          offset++;
        }
        return finish("nodeTools", false, { nodeStates: readiness.states, notReady: readiness.notReady, timedOut: readiness.timedOut });
      }
    }
  };
}
