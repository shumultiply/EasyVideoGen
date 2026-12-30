import type { CanvasContext, MediaGenerationRequest } from "@easyvideogen/tools-scaffold/runtime";
import { videoVersionShotId } from "@easyvideogen/node-shared/shotAttribution";
import type { VideoWorkflowRequirement } from "@/agent/runtime/effectiveRequirement";

type CanvasNode = {
  id?: unknown;
  type?: unknown;
  data?: {
    easyvideogenStoryboard?: { shotId?: unknown; shotNumber?: unknown };
    provenance?: { shotId?: unknown };
    lineage?: { shotId?: unknown };
    versions?: {
      state?: unknown;
      version?: unknown;
      media?: { url?: unknown };
      provenance?: { shotId?: unknown };
      params?: { shotId?: unknown };
      lineage?: { shotId?: unknown };
    }[];
  };
};

function nodeShotId(node: CanvasNode) {
  const values = [node.data?.lineage?.shotId, node.data?.provenance?.shotId, node.data?.easyvideogenStoryboard?.shotId]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(value => value.trim());
  return [...new Set(values)].length === 1 ? values[0] : undefined;
}

function versionShotId(version: NonNullable<NonNullable<CanvasNode["data"]>["versions"]>[number]) {
  const values = [version.provenance?.shotId, version.params?.shotId, version.lineage?.shotId]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(value => value.trim());
  return [...new Set(values)].length === 1 ? values[0] : undefined;
}

async function readWorkflowNodes(canvas: CanvasContext, signal?: AbortSignal) {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await canvas.call({
      name: "findCanvasNodes",
      args: { limit: 100, ...(cursor ? { cursor } : {}) },
    }, signal) as { nodes?: { id?: unknown; type?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    for (const node of page.nodes ?? []) {
      if (typeof node.id !== "string" || !node.id || typeof node.type !== "string") continue;
      if (!/(?:textNode|videoGenerationNode|imageGenerationNode|imageNode|videoNode|characterAnchorNode)$/.test(node.type)) continue;
      ids.push(node.id);
    }
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);
  const nodes: CanvasNode[] = [];
  for (let offset = 0; offset < ids.length; offset += 20) {
    let cursor: string | undefined;
    do {
      const page = await canvas.call({
        name: "getCanvasNodes",
        args: {
          nodeIds: ids.slice(offset, offset + 20),
          fields: ["type", "data"],
          dataKeys: ["easyvideogenStoryboard", "provenance", "lineage", "versions", "outputs", "mode", "referenceOrder"],
          ...(cursor ? { cursor } : {}),
        },
      }, signal) as { nodes?: CanvasNode[]; hasMore?: boolean; nextCursor?: string | null };
      nodes.push(...(page.nodes ?? []));
      cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor);
  }
  return nodes;
}

async function incomingStoryboardShotId(canvas: CanvasContext, targetNodeId: string, nodes: readonly CanvasNode[], signal?: AbortSignal) {
  const shotIds = new Set<string>();
  const visited = new Set<string>();
  let frontier = [targetNodeId];
  // ACT: 分镜可先连正式提示词文本节点再连目标节点；沿文本节点最多回溯两层，复用实际流水线链路。
  for (let depth = 0; depth < 3 && frontier.length; depth++) {
    const next: string[] = [];
    for (const nodeId of frontier) {
      if (visited.has(nodeId)) continue;
      visited.add(nodeId);
      let cursor: string | undefined;
      do {
        const page = await canvas.call({
          name: "getCanvasEdges",
          args: { nodeIds: [nodeId], direction: "incoming", limit: 200, ...(cursor ? { cursor } : {}) },
        }, signal) as { edges?: { source?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
        for (const edge of page.edges ?? []) {
          if (typeof edge.source !== "string" || visited.has(edge.source)) continue;
          const source = nodes.find(node => node.id === edge.source);
          const shotId = source?.data?.easyvideogenStoryboard?.shotId;
          if (typeof shotId === "string" && shotId.trim()) shotIds.add(shotId.trim());
          else if (typeof source?.type === "string" && source.type.endsWith("textNode")) next.push(edge.source);
        }
        cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
      } while (cursor);
    }
    frontier = [...new Set(next)];
  }
  return shotIds.size === 1 ? [...shotIds][0] : undefined;
}

/** 有当前已采用真实视频的节点及其镜头归属；归属无法证明时 shotId 为 undefined。 */
async function activeVideos(canvas: CanvasContext, nodes: readonly CanvasNode[], signal?: AbortSignal) {
  const findNode = (nodeId: string) => nodes.find(node => node.id === nodeId);
  const videos: { nodeId: string; generated: boolean; shotId: string | undefined }[] = [];
  for (const node of nodes) {
    if (typeof node.type !== "string" || !/(?:videoGenerationNode|videoNode)$/.test(node.type)) continue;
    const active = node.data?.versions?.find(version => version?.state === "active");
    if (!active || typeof active.media?.url !== "string" || !active.media.url) continue;
    const nodeId = typeof node.id === "string" ? node.id : undefined;
    const incoming = nodeId ? await incomingStoryboardShotId(canvas, nodeId, nodes, signal) : undefined;
    videos.push({
      nodeId: nodeId ?? "未知节点",
      generated: /videoGenerationNode$/.test(node.type),
      shotId: videoVersionShotId(node, active, findNode, incoming),
    });
  }
  return videos;
}

/**
 * 默认逐段流程的执行层约束：后续镜头的视频必须等上一镜已有当前采用的真实视频结果；
 * 用户明确并行/批量时跳过。镜头顺序只认画布上的分镜号，无法证明时不猜。
 */
export async function assertVideoWorkflowDependencies(input: {
  canvas?: CanvasContext;
  requests: readonly MediaGenerationRequest[];
  workflow?: VideoWorkflowRequirement;
  /** video=检查视频提交顺序；frame=检查当前镜头首帧/关键帧能否提前制作。 */
  subject?: "video" | "frame";
  batch?: boolean;
  signal?: AbortSignal;
}) {
  const parallelAllowed = input.subject === "frame"
    ? input.workflow?.frameGenerationOrder === "parallel"
      || (input.workflow?.frameGenerationOrder === undefined && input.workflow?.executionOrder === "parallel")
    : input.workflow?.executionOrder === "parallel";
  if (parallelAllowed || !input.canvas) return;
  const candidates = input.requests.filter(request => request.purpose !== "asset");
  if (!candidates.length) return;
  const nodes = await readWorkflowNodes(input.canvas, input.signal);
  const workflows: { shotId: string }[] = [];
  for (const request of candidates) {
    const direct = typeof request.shotId === "string" && request.shotId.trim() ? request.shotId.trim() : undefined;
    const targetNodeId = (request as { targetNodeId?: unknown }).targetNodeId;
    const target = typeof targetNodeId === "string" ? nodes.find(node => node.id === targetNodeId) : undefined;
    const targetShot = target?.data?.versions?.find(version => version.state === "active");
    const shotId = direct
      ?? (target ? nodeShotId(target) ?? (targetShot ? versionShotId(targetShot) : undefined) : undefined)
      ?? (typeof targetNodeId === "string" && target ? await incomingStoryboardShotId(input.canvas, targetNodeId, nodes, input.signal) : undefined);
    if (!shotId) {
      if (typeof targetNodeId === "string" && target) {
        throw new Error(`目标生成节点 ${targetNodeId} 没有可核对的镜头归属；请传入目标的真实 shotId 并确认它属于已确认分镜。本次没有提交付费任务`);
      }
      throw new Error("未绑定真实 shotId 或目标生成节点的镜头请求不能确认制作顺序；请先用分镜写入镜头，再提交对应的 shotId/targetNodeId。本次没有提交付费任务");
    }
    workflows.push({ shotId });
  }
  // 批量入口包含多个镜头时，只有用户明确要求并行/批量才允许；并发限额本身不是授权。
  if (input.batch && new Set(workflows.map(item => item.shotId)).size > 1) {
    throw new Error("默认视频流程按分镜逐段制作，不能把多个后续镜头的首帧或视频提前批量提交；请逐段完成，或在用户明确要求并行/批量后再提交。本次没有提交任何付费任务");
  }
  const shotNumbers = new Map<string, Set<number>>();
  for (const node of nodes) {
    const payload = node.data?.easyvideogenStoryboard;
    if (!payload || typeof payload.shotId !== "string" || typeof payload.shotNumber !== "number" || !Number.isInteger(payload.shotNumber)) continue;
    const numbers = shotNumbers.get(payload.shotId) ?? new Set<number>();
    numbers.add(payload.shotNumber);
    shotNumbers.set(payload.shotId, numbers);
  }
  const videos = await activeVideos(input.canvas, nodes, input.signal);
  const blocked: string[] = [];
  for (const { shotId } of workflows) {
    const numbers = [...(shotNumbers.get(shotId) ?? [])];
    if (!numbers.length) {
      blocked.push(`镜头 ${shotId} 无法从当前画布分镜确认镜号，不能证明它是首段或上一段已完成`);
      continue;
    }
    const previous = [...shotNumbers.entries()].flatMap(([previousShotId, previousNumbers]) =>
      [...previousNumbers].flatMap(number => numbers.includes(number + 1) ? [{ previousShotId, number }] : []));
    const missing = previous.filter(item => !videos.some(video => video.shotId === item.previousShotId));
    if (!missing.length) continue;
    const detail = missing.map(item => `镜头 ${item.number}（${item.previousShotId}）`).join("、");
    blocked.push(`镜头 ${shotId} 的上一镜 ${detail} 还没有当前已采用的真实视频结果`);
  }
  if (blocked.length) {
    // 成片/导入视频节点本来就不属于单个镜头，只提示生成节点。
    const unattributed = videos.filter(video => video.generated && !video.shotId).map(video => video.nodeId);
    const hint = unattributed.length
      ? `画布上有已采用视频无法确认属于哪一镜（节点 ${unattributed.join("、")}），重新采用不会改变归属；请为该视频节点接入所属镜头的首帧或分镜后重试。`
      : "";
    throw new Error(`${blocked.join("；")}。${hint}默认流程必须先完成并实际查看上一段视频的真实结尾，再制作当前段首帧和视频；如用户明确要求并行、批量或提前制作，请按该最新要求执行。本次没有提交付费任务`);
  }
}
