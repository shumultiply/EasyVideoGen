/**
 * 视频版本的镜头归属。显式记录（版本 provenance/params/lineage、节点 lineage/provenance/分镜）优先；
 * 缺记录时从实际消费来源推断唯一镜头，来源都没有记录时再用唯一入边分镜补归属。
 * 任一层出现矛盾即返回 undefined，不猜。
 * ACT: 只读来源自身的 shotId，不读 provenance.continuation.fromShotId——续接帧的来源镜头是上一镜，不是本镜。
 */

export type ShotAttributionNode = { id?: unknown; type?: unknown; data?: unknown };
export type ShotAttributionLookup = (nodeId: string) => ShotAttributionNode | undefined;
export type ShotAttributionEdge = { source?: unknown; target?: unknown };

const FRAME_MODES = new Set(["singleImage", "startEndRequired", "endFrameOptional", "startFrameOptional"]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function shotIdsOf(values: unknown[]) {
  return [...new Set(values.flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []))];
}

function versionShotIds(version: unknown) {
  const entry = record(version);
  return shotIdsOf([record(entry?.provenance)?.shotId, record(entry?.params)?.shotId, record(entry?.lineage)?.shotId]);
}

function nodeShotIds(node: ShotAttributionNode | undefined) {
  const data = record(node?.data);
  return shotIdsOf([record(data?.lineage)?.shotId, record(data?.provenance)?.shotId, record(data?.easyvideogenStoryboard)?.shotId]);
}

function parseMode(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

function decodeReferenceKey(key: unknown) {
  if (typeof key !== "string") return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(key)) as unknown;
    return Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0] ? parsed[0] : undefined;
  } catch {
    return undefined;
  }
}

function recordedSources(node: ShotAttributionNode, version: unknown): { nodeId: string; version?: number }[] {
  const data = record(node.data);
  const entry = record(version);
  const inputs = record(entry?.provenance)?.inputs;
  if (Array.isArray(inputs)) {
    const recorded = inputs.flatMap(input => {
      const item = record(input);
      if (typeof item?.nodeId !== "string" || !item.nodeId) return [];
      return [{ nodeId: item.nodeId, ...(typeof item.version === "number" ? { version: item.version } : {}) }];
    });
    if (recorded.length) return recorded;
  }
  const order = Array.isArray(entry?.referenceOrder) ? entry.referenceOrder : record(data?.referenceOrder)?.in;
  if (!Array.isArray(order)) return [];
  return [...new Set(order.flatMap(key => decodeReferenceKey(key) ?? []))].map(nodeId => ({ nodeId }));
}

/** 该视频版本实际消费的来源节点；参考图模式也参与镜头归属读取。 */
export function videoConsumedSources(node: ShotAttributionNode, version: unknown): { nodeId: string; version?: number }[] {
  return recordedSources(node, version);
}

/** 首尾帧模式下该视频版本消费的来源节点；非帧模式返回空。 */
export function videoFrameSources(node: ShotAttributionNode, version: unknown): { nodeId: string; version?: number }[] {
  const data = record(node.data);
  const entry = record(version);
  const mode = parseMode(record(entry?.params)?.mode ?? data?.mode);
  if (typeof mode !== "string" || !FRAME_MODES.has(mode)) return [];
  return recordedSources(node, version);
}

function sourceShotAttribution(sources: readonly { nodeId: string; version?: number }[], findNode: ShotAttributionLookup) {
  const shotIds = new Set<string>();
  for (const source of sources) {
    const sourceNode = findNode(source.nodeId);
    if (!sourceNode) continue;
    const versions = record(sourceNode.data)?.versions;
    const consumed = Array.isArray(versions)
      ? versions.find(item => source.version !== undefined ? record(item)?.version === source.version : record(item)?.state === "active")
      : undefined;
    const recorded = versionShotIds(consumed);
    const ids = recorded.length ? recorded : nodeShotIds(sourceNode);
    if (ids.length > 1) return { status: "conflict" as const };
    if (ids[0]) shotIds.add(ids[0]);
  }
  if (shotIds.size > 1) return { status: "conflict" as const };
  return shotIds.size === 1 ? { status: "unique" as const, shotId: [...shotIds][0]! } : { status: "none" as const };
}

/** 仅由首尾帧来源推断镜头；来源缺失、互相矛盾或都没有镜头记录时返回 undefined。 */
export function videoFrameShotId(node: ShotAttributionNode, version: unknown, findNode: ShotAttributionLookup) {
  const attribution = sourceShotAttribution(videoFrameSources(node, version), findNode);
  return attribution.status === "unique" ? attribution.shotId : undefined;
}

function uniqueShotId(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** 沿入边回溯分镜；经提示词文本节点最多两层。指向多个镜头时不猜。 */
export function storyboardShotIdFromIncomingEdges(
  targetNodeId: string,
  edges: readonly ShotAttributionEdge[],
  findNode: ShotAttributionLookup,
) {
  const shotIds = new Set<string>();
  const visited = new Set<string>();
  let frontier = [targetNodeId];
  for (let depth = 0; depth < 3 && frontier.length; depth++) {
    const next: string[] = [];
    for (const nodeId of frontier) {
      if (visited.has(nodeId)) continue;
      visited.add(nodeId);
      for (const edge of edges) {
        if (edge.target !== nodeId || typeof edge.source !== "string" || visited.has(edge.source)) continue;
        const source = findNode(edge.source);
        const shotId = uniqueShotId(record(record(source?.data)?.easyvideogenStoryboard)?.shotId);
        if (shotId) shotIds.add(shotId);
        else if (typeof source?.type === "string" && source.type.endsWith("textNode")) next.push(edge.source);
      }
    }
    frontier = [...new Set(next)];
  }
  return shotIds.size === 1 ? [...shotIds][0] : undefined;
}

/**
 * 视频版本所属镜头：版本记录 → 节点记录 → 消费来源 → 唯一入边分镜。
 * 来源互相矛盾，或来源与入边分镜冲突时返回 undefined。
 */
export function videoVersionShotId(
  node: ShotAttributionNode,
  version: unknown,
  findNode: ShotAttributionLookup,
  incomingStoryboardShotId?: string,
) {
  const recorded = versionShotIds(version);
  if (recorded.length) return recorded.length === 1 ? recorded[0] : undefined;
  const nodeLevel = nodeShotIds(node);
  if (nodeLevel.length) return nodeLevel.length === 1 ? nodeLevel[0] : undefined;
  const sources = sourceShotAttribution(videoConsumedSources(node, version), findNode);
  if (sources.status === "conflict") return undefined;
  const incoming = uniqueShotId(incomingStoryboardShotId);
  if (sources.status === "unique") return incoming && incoming !== sources.shotId ? undefined : sources.shotId;
  return incoming;
}
