import type { CanvasContext, MediaGenerationRequest } from "@easyvideogen/tools-scaffold/runtime";
import { videoFrameShotId, type ShotAttributionLookup } from "@easyvideogen/node-shared/shotAttribution";
import { readBridgeOwnerSnapshot } from "@/agent/runtime/bridgeOps";
import { canvasTargetPath } from "@/agent/runtime/canvasPlacement";
import { readdir, readFile } from "@easyvideogen/file";
import { join } from "node:path";
import { resolveWorkspacePath } from "@/utils/workspace/files";

export type GenerationTargetRequest = MediaGenerationRequest & { targetNodeId?: string; newNode?: boolean };

type GenerationTargetBaseline = NonNullable<MediaGenerationRequest["targetBaseline"]>;

type GenerationNodeScan = {
  id?: unknown;
  type?: unknown;
  data?: {
    lineage?: { shotId?: unknown };
    provenance?: { shotId?: unknown };
    versions?: { state?: unknown; media?: { url?: unknown }; params?: { taskId?: unknown; recoveryTaskId?: unknown } }[];
    outputs?: Record<string, { dataType?: unknown; value?: unknown }>;
  };
};

function generationNodeShotIds(node: GenerationNodeScan) {
  const values = [node.data?.lineage?.shotId, node.data?.provenance?.shotId]
    .filter((value): value is string => typeof value === "string" && !!value.trim())
    .map(value => value.trim());
  return [...new Set(values)];
}

function generationNodeShotId(node: GenerationNodeScan) {
  const values = generationNodeShotIds(node);
  return values.length === 1 ? values[0] : undefined;
}

/** 有产物版本或媒体输出的生成节点视为已有产物；视频默认写回该节点，图片已采用版本由独立候选流程保护。 */
function generationNodeHasOutput(node: GenerationNodeScan) {
  if (Array.isArray(node.data?.versions) && node.data.versions.length) return true;
  return Object.values(node.data?.outputs ?? {}).some(output => output?.value !== undefined && output?.value !== null);
}

function describeGenerationNode(node: GenerationNodeScan) {
  return `${String(node.id)}（${generationNodeHasOutput(node) ? "已有产物" : "空节点"}）`;
}

async function scanGenerationNodes(canvas: CanvasContext, mediaType: "image" | "video", signal?: AbortSignal, requestedTargetId?: string) {
  const all = new Map<string, GenerationNodeScan>();
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await canvas.call({ name: "findCanvasNodes", args: { limit: 100, ...(cursor ? { cursor } : {}) } }, signal) as { nodes?: { id?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    for (const node of page.nodes ?? []) if (typeof node.id === "string" && node.id) ids.push(node.id);
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);
  const nodes: GenerationNodeScan[] = [];
  const expected = `remote-${mediaType}GenerationNode`;
  for (let offset = 0; offset < ids.length; offset += 20) {
    let cursor: string | undefined;
    do {
      const result = await canvas.call({
        name: "getCanvasNodes",
        args: { nodeIds: ids.slice(offset, offset + 20), fields: ["type", "data"], dataKeys: ["lineage", "provenance", "versions", "outputs", "easyvideogenStoryboard", "mode", "referenceOrder"], ...(cursor ? { cursor } : {}) },
      }, signal) as { nodes?: GenerationNodeScan[]; hasMore?: boolean; nextCursor?: string | null };
      for (const node of result.nodes ?? []) {
        if (typeof node.id !== "string" || !node.id) continue;
        all.set(node.id, node);
        const matchesType = typeof node.type === "string" && (node.type === expected || node.type === `${mediaType}GenerationNode`);
        // ACT: 显式 targetNodeId 指向错误类型节点时也要保留该节点，才能在错误提示里说明实际类型，而不是误报“不存在”。
        if (matchesType || (requestedTargetId !== undefined && node.id === requestedTargetId)) nodes.push(node);
      }
      cursor = result.hasMore && result.nextCursor ? result.nextCursor : undefined;
    } while (cursor);
  }
  return { nodes, findNode: (nodeId: string) => all.get(nodeId) };
}

function isGenerationNodeType(type: unknown, mediaType: "image" | "video") {
  return type === `remote-${mediaType}GenerationNode` || type === `${mediaType}GenerationNode`;
}

function canvasNodeTypeLabel(type: unknown) {
  const raw = typeof type === "string" ? type.replace(/^remote-/, "") : "";
  switch (raw) {
    case "textNode": return "文本节点（分镜/脚本正文）";
    case "imageGenerationNode": return "图片生成节点";
    case "videoGenerationNode": return "视频生成节点";
    case "audioGenerationNode": return "音频生成节点";
    case "imageNode": return "图片节点";
    case "videoNode": return "视频节点";
    case "audioNode": return "音频节点";
    case "characterAnchorNode": return "角色锚点节点";
    case "stylePresetNode": return "风格预设节点";
    case "anglesNode": return "多角度节点";
    default: return raw ? `${raw} 节点` : "未知类型节点";
  }
}

function targetNodeTypeError(mediaType: "image" | "video", targetId: string, nodeType: unknown) {
  const expected = mediaType === "video" ? "视频生成节点" : "图片生成节点";
  const actualType = typeof nodeType === "string" && nodeType.trim() ? nodeType.trim() : "未知类型";
  const label = canvasNodeTypeLabel(nodeType);
  return `targetNodeId ${targetId} 指向的是${label}（节点类型：${actualType}），不是${expected}；本次没有提交付费任务。` +
    `请改传${expected}的节点 ID；如果本次由分镜发起，可省略 targetNodeId，让服务端按 shotId 匹配对应的${expected}。` +
    (label.includes("文本") ? "不要把分镜/脚本文本节点当作生成节点。" : "");
}

async function readWorkspaceGenerationNodes(cwd: string, mediaType: "image" | "video", canvasPath?: string, requestedTargetId?: string) {
  const readCanvas = async (path: string) => {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as { easyvideogenCanvas?: unknown; nodes?: unknown };
      return parsed?.easyvideogenCanvas === true && Array.isArray(parsed.nodes) ? parsed.nodes : undefined;
    } catch {
      return undefined;
    }
  };
  const matched = (nodes: unknown[]) => nodes.filter((node): node is GenerationNodeScan => {
    if (!node || typeof node !== "object") return false;
    const candidate = node as GenerationNodeScan;
    return typeof candidate.id === "string" && !!candidate.id
      && (isGenerationNodeType(candidate.type, mediaType) || (requestedTargetId !== undefined && candidate.id === requestedTargetId));
  });
  if (canvasPath) {
    const resolved = await resolveWorkspacePath(cwd, canvasPath).catch(() => undefined);
    const nodes = resolved ? await readCanvas(resolved.path) : undefined;
    if (!nodes) throw new Error(`无法读取画布 ${canvasPath}，不能校验 targetNodeId；本次没有提交付费任务，请确认画布已保存后重试`);
    return matched(nodes);
  }
  let foundCanvas = false;
  const nodes: GenerationNodeScan[] = [];
  const entries = await readdir(cwd, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) continue;
    const canvasNodes = await readCanvas(join(cwd, entry.name));
    if (!canvasNodes) continue;
    foundCanvas = true;
    nodes.push(...matched(canvasNodes));
  }
  return foundCanvas ? nodes : undefined;
}

/** 只用已读取的节点应用同一套目标规则，供 HTTP/报价/重试入口在不接 Agent 画布桥的情况下复用。 */
export function resolveTargetGenerationNodeFromNodes(mediaType: "image" | "video", request: GenerationTargetRequest, nodes: readonly GenerationNodeScan[], findNode?: ShotAttributionLookup) {
  const requestedTarget = request.targetNodeId;
  const requestTarget = typeof requestedTarget === "string" && requestedTarget.trim() ? requestedTarget.trim() : undefined;
  const newNode = request.newNode === true;
  const shotId = typeof request.shotId === "string" && request.shotId.trim() ? request.shotId.trim() : undefined;
  if (newNode && requestTarget) {
    throw new Error("targetNodeId 与 newNode: true 不能同时使用：写回已有节点请只传 targetNodeId，确需新增独立节点请移除 targetNodeId 并保留 newNode: true；本次没有提交付费任务");
  }
  if (requestTarget) {
    const node = nodes.find(item => item.id === requestTarget);
    if (!node) throw new Error(`targetNodeId ${requestTarget} 在当前画布不存在；本次没有提交付费任务，请核对节点 ID，或省略 targetNodeId 让服务端按 shotId 匹配${mediaType === "video" ? "视频" : "图片"}生成节点`);
    if (!isGenerationNodeType(node.type, mediaType)) throw new Error(targetNodeTypeError(mediaType, requestTarget, node.type));
    const nodeShots = generationNodeShotIds(node);
    if (shotId && nodeShots.some(value => value !== shotId)) {
      throw new Error(`targetNodeId ${requestTarget} 已属于镜头 ${nodeShots.join("、")}，与本次镜头 ${shotId} 不一致；本次没有提交付费任务`);
    }
    if (nodeShots.length > 1) {
      throw new Error(`targetNodeId ${requestTarget} 的 lineage/provenance 同时指向多个 shotId（${nodeShots.join("、")}），无法证明唯一归属；本次没有提交付费任务`);
    }
    return requestTarget;
  }
  if (!shotId || newNode) return undefined;
  // 图片已采用版本受保护：隐式生成只复用空节点，已有产物的图片节点必须显式传 targetNodeId 才替换。
  const reusable = nodes.filter(node => mediaType === "video" || !generationNodeHasOutput(node));
  const conflicting = reusable.filter(node => generationNodeShotIds(node).length > 1 && generationNodeShotIds(node).includes(shotId));
  if (conflicting.length) {
    throw new Error(`镜头 ${shotId} 对应的生成节点存在 shotId 冲突：${conflicting.map(node => `${String(node.id)}（${generationNodeShotIds(node).join("、")}）`).join("；")}；无法唯一确定归属，本次没有提交付费任务`);
  }
  const matching = reusable.filter(node => generationNodeShotId(node) === shotId);
  if (matching.length > 1) {
    const nextStep = mediaType === "video"
      ? "请显式传 targetNodeId 指定写回节点，或在确实要新增独立节点时传 newNode: true"
      : "请先清理多余节点，或在确实要新增独立节点时传 newNode: true";
    throw new Error(`镜头 ${shotId} 对应 ${matching.length} 个已有 ${mediaType} 生成节点（${matching.map(describeGenerationNode).join("、")}）；无法唯一确定写回哪个节点，本次没有提交付费任务，${nextStep}`);
  }
  // ACT: 没有显式镜头记录的视频节点（Agent 先建节点并 setFirstFrame）按当前接入的首尾帧来源唯一推断镜头；
  // 多个候选时不猜，保持原来的新建行为。
  const inferred = !matching.length && mediaType === "video" && findNode
    ? reusable.filter(node => !generationNodeShotIds(node).length && videoFrameShotId(node, undefined, findNode) === shotId)
    : [];
  const candidateId = matching[0]?.id ?? (inferred.length === 1 ? inferred[0]!.id : undefined);
  return typeof candidateId === "string" && candidateId ? candidateId : undefined;
}

async function readTargetBaseline(canvas: CanvasContext, targetNodeId: string, signal?: AbortSignal, workspace?: string): Promise<GenerationTargetBaseline> {
  const result = await canvas.call({
    name: "getCanvasNodes",
    args: { nodeIds: [targetNodeId], fields: ["type", "data"], dataKeys: ["versions", "outputs"] },
  }, signal) as {
    nodes?: {
      id?: unknown;
      type?: unknown;
      data?: {
        versions?: { version?: unknown; state?: unknown; media?: { url?: unknown }; params?: { taskId?: unknown; recoveryTaskId?: unknown } }[];
        outputs?: Record<string, { value?: { url?: unknown } }>;
      };
    }[];
  };
  const node = result.nodes?.find(item => item?.id === targetNodeId);
  if (!node) throw new Error(`targetNodeId ${targetNodeId} 无法读取当前版本，本次没有提交付费任务`);
  const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
  const maxVersion = versions.reduce((max, version) => typeof version.version === "number" && Number.isSafeInteger(version.version) ? Math.max(max, version.version) : max, 0);
  const active = versions.find(version => version.state === "active");
  const outputPath = active?.media?.url ?? Object.values(node.data?.outputs ?? {}).map(output => output?.value?.url).find((value): value is string => typeof value === "string" && Boolean(value));
  const activeTaskId = typeof active?.params?.taskId === "string" && active.params.taskId.trim()
    ? active.params.taskId.trim()
    : typeof active?.params?.recoveryTaskId === "string" && active.params.recoveryTaskId.trim()
      ? active.params.recoveryTaskId.trim() : undefined;
  let ownerEpoch: number | undefined;
  let objectEpoch: number | undefined;
  // ACT: canvas.id 可能是创建时旧值；目标基线、owner 账本与落点统一使用桥已确认的真实画布路径。
  const canvasPath = canvasTargetPath(canvas);
  if (workspace) {
    try {
      const owner = await readBridgeOwnerSnapshot(workspace, { canvasPath, objectIds: [targetNodeId] });
      ownerEpoch = owner.ownerEpoch;
      objectEpoch = owner.objectEpochs?.[targetNodeId] ?? 0;
    } catch { /* 接管账本暂不可读时仍记录版本基线；落点前会再次核对。 */ }
  }
  return {
    ...(workspace ? { workspace } : {}),
    canvasId: canvasPath,
    nodeId: targetNodeId,
    ...(typeof node.type === "string" && node.type ? { nodeType: node.type } : {}),
    maxVersion,
    ...(typeof outputPath === "string" && outputPath ? { outputPath } : {}),
    ...(ownerEpoch !== undefined ? { ownerEpoch } : {}),
    ...(objectEpoch !== undefined ? { objectEpoch } : {}),
    ...(activeTaskId ? { activeTaskId } : {}),
  };
}

/**
 * ACT: 付费提交前解析唯一目标生成节点，并让最终落点复用同一 nodeId。
 * - 显式 targetNodeId：必须存在、类型正确；有 shotId 时不得指向别的镜头；与 newNode 互斥。
 * - 显式 newNode：强制新建节点，不自动复用已有生成节点。
 * - 未传时：视频的 shotId 唯一命中已有生成节点（无论是否已有产物）就默认写回该节点并保留旧版本；
 *   图片只复用无产物的空节点，已采用图片另建候选节点，不自动切换 active 版本。
 *   0 个才新建，多个或 shotId 冲突必须报错，不任选。
 */
export async function resolveTargetGenerationNode(canvas: CanvasContext | undefined, mediaType: "image" | "video", request: GenerationTargetRequest, signal?: AbortSignal) {
  const requestedTarget = request.targetNodeId;
  const requestTarget = typeof requestedTarget === "string" && requestedTarget.trim() ? requestedTarget.trim() : undefined;
  const newNode = request.newNode === true;
  const shotId = typeof request.shotId === "string" && request.shotId.trim() ? request.shotId.trim() : undefined;
  if (newNode && requestTarget) {
    throw new Error("targetNodeId 与 newNode: true 不能同时使用：写回已有节点请只传 targetNodeId，确需新增独立节点请移除 targetNodeId 并保留 newNode: true；本次没有提交付费任务");
  }
  if (!canvas) {
    if (requestTarget) {
      throw new Error(`当前对话没有连接画布，无法校验 targetNodeId ${requestTarget} 是否存在、类型正确且属于同一镜头；本次没有提交付费任务，请打开目标画布后重试，或移除 targetNodeId 交由服务端新建/解析目标`);
    }
    return undefined;
  }
  if (!requestTarget && (newNode || !shotId)) return undefined;
  const { nodes, findNode } = await scanGenerationNodes(canvas, mediaType, signal, requestTarget);
  return resolveTargetGenerationNodeFromNodes(mediaType, request, nodes, findNode);
}

/** 节点 HTTP、报价与重试入口没有 Agent 画布桥，按工作区画布文件复用同一目标规则后再提交。 */
export async function resolveWorkspaceTargetGenerationNode(cwd: string, mediaType: "image" | "video", request: GenerationTargetRequest, canvasPath?: string) {
  const requestedTarget = request.targetNodeId;
  const requestTarget = typeof requestedTarget === "string" && requestedTarget.trim() ? requestedTarget.trim() : undefined;
  if (request.newNode === true && requestTarget) resolveTargetGenerationNodeFromNodes(mediaType, request, []);
  if (!requestTarget) return undefined;
  const nodes = await readWorkspaceGenerationNodes(cwd, mediaType, canvasPath, requestTarget);
  if (!nodes) {
    throw new Error(`无法读取当前工作区画布，不能校验 targetNodeId ${requestTarget}；本次没有提交付费任务，请确认画布已保存后重试`);
  }
  return resolveTargetGenerationNodeFromNodes(mediaType, request, nodes);
}

/** ACT: 生成入口统一用同一函数解析目标并把 targetNodeId 写入请求快照，避免自动写回与最终落点各算一次。 */
export async function resolveGenerationTarget<T extends GenerationTargetRequest>(canvas: CanvasContext | undefined, mediaType: "image" | "video", request: T, signal?: AbortSignal, workspace?: string): Promise<{ targetNodeId?: string; request: T }> {
  const targetNodeId = await resolveTargetGenerationNode(canvas, mediaType, request, signal);
  const targetBaseline = canvas && targetNodeId ? await readTargetBaseline(canvas, targetNodeId, signal, workspace) : undefined;
  return {
    ...(targetNodeId ? { targetNodeId } : {}),
    request: targetNodeId ? { ...request, targetNodeId, ...(targetBaseline ? { targetBaseline } : {}) } : request,
  };
}
