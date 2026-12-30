import type { CanvasContext, GeneratedMedia } from "@easyvideogen/tools-scaffold/runtime";
import { readBridgeOwnerSnapshot } from "@/agent/runtime/bridgeOps";

type MediaToolResult = {
  toolCall: { id: string; name: string };
  args: unknown;
  result: { details?: unknown; content?: unknown[] };
  isError?: boolean;
};
type TaggedMedia = GeneratedMedia & { shotId?: string };
type PlacementNodeOutcome = { nodeId: string; version?: number; duplicate?: boolean; revision?: string };
type PlacementStage = "pending" | "notExecuted" | "notWritten" | "reconcileRequired" | "applied" | "readBackWarning" | "connectFailed";
type PlacementDisposition = "notExecuted" | "notWritten" | "reconcileRequired" | "applied";
type MediaPlacementNode = {
  taskId?: string; batchIndex: number; nodeId?: string; path?: string; version?: number;
  mode?: "writeBack" | "created"; stage: PlacementStage; disposition: PlacementDisposition;
  revision?: string; error?: string; duplicate?: boolean;
};
type MediaPlacementReceipt = { targetNodeId?: string; version?: number; created?: boolean; nodes: MediaPlacementNode[] };

const mediaToolNames = new Set(["generateImage", "generateVideo", "ffmpeg", "videoComposer"]);
const gridStartX = 40;
const gridStartY = 40;
const gridStepX = 480;
const gridGapY = 480;
const placementTimeout = 10000;
const placementRecoveryTimeout = 6000;
export type CanvasPlacementOptions = { timeoutMs?: number; recoveryTimeoutMs?: number };

function snap16(value: number) {
  return Math.round(value / 16) * 16;
}

// ACT: 合成类工具（ffmpeg/videoComposer）的 details 不带 mimeType/mediaType，按扩展名启发式推断；
// 覆盖常见容器格式即可，未识别的扩展名直接跳过落点，不影响工具结果回传。
const extensionMedia: Record<string, { mediaType: GeneratedMedia["mediaType"]; mimeType: string }> = {
  mp4: { mediaType: "video", mimeType: "video/mp4" },
  mov: { mediaType: "video", mimeType: "video/quicktime" },
  webm: { mediaType: "video", mimeType: "video/webm" },
  m4v: { mediaType: "video", mimeType: "video/mp4" },
  png: { mediaType: "image", mimeType: "image/png" },
  jpg: { mediaType: "image", mimeType: "image/jpeg" },
  jpeg: { mediaType: "image", mimeType: "image/jpeg" },
  webp: { mediaType: "image", mimeType: "image/webp" },
  gif: { mediaType: "image", mimeType: "image/gif" },
  mp3: { mediaType: "audio", mimeType: "audio/mpeg" },
  wav: { mediaType: "audio", mimeType: "audio/wav" },
  ogg: { mediaType: "audio", mimeType: "audio/ogg" },
  m4a: { mediaType: "audio", mimeType: "audio/mp4" },
  flac: { mediaType: "audio", mimeType: "audio/flac" },
};

function mediaItems(details: unknown): TaggedMedia[] {
  const items: TaggedMedia[] = [];
  const paths: string[] = [];
  // ACT: 生成工具返回 { media, request } 快照；旧工具（ffmpeg 等）仍可能直接返回数组或 { path }。
  const record = details && typeof details === "object" && !Array.isArray(details) ? details as { assets?: unknown; media?: unknown } : undefined;
  const source = record && Array.isArray(record.assets)
    ? record.assets
    : record && Array.isArray(record.media)
      ? record.media
      : details;
  if (Array.isArray(source)) {
    for (const item of source) {
      if (typeof item !== "object" || item === null) continue;
      const media = item as Partial<GeneratedMedia> & { shotId?: unknown };
      if (typeof media.path !== "string" || !media.path) continue;
      if (typeof media.mimeType === "string" && typeof media.mediaType === "string" && ["image", "video", "audio"].includes(media.mediaType)) {
        items.push({
          path: media.path, mimeType: media.mimeType, mediaType: media.mediaType,
          ...(typeof media.shotId === "string" ? { shotId: media.shotId } : {}),
          ...(typeof media.requestedDurationSeconds === "number" ? { requestedDurationSeconds: media.requestedDurationSeconds } : {}),
          ...(typeof media.durationSeconds === "number" ? { durationSeconds: media.durationSeconds } : {}),
          ...(typeof media.width === "number" ? { width: media.width } : {}),
          ...(typeof media.height === "number" ? { height: media.height } : {}),
          ...(typeof media.sha256 === "string" && media.sha256 ? { sha256: media.sha256 } : {}),
        });
      } else {
        paths.push(media.path);
      }
    }
  } else if (typeof source === "object" && source !== null) {
    const record = source as { path?: unknown; filenames?: unknown };
    if (typeof record.path === "string" && record.path) paths.push(record.path);
    if (Array.isArray(record.filenames)) {
      for (const name of record.filenames) if (typeof name === "string" && name) paths.push(name);
    }
  }
  for (const path of paths) {
    const extension = path.split(".").pop()?.toLowerCase() ?? "";
    const inferred = extensionMedia[extension];
    if (inferred) items.push({ path, ...inferred });
  }
  return items;
}

function mediaPrompt(args: unknown) {
  const prompt = (args as { prompt?: unknown } | null)?.prompt;
  return typeof prompt === "string" ? prompt.trim() : "";
}

function mediaLabel(kind: "图片" | "视频" | "音频" | "文本", index: number, total: number, info?: { title?: unknown; shotNumber?: unknown }) {
  // ACT: 显示名优先用分镜标题/镜号，不再默认截取 Prompt 前 24 字；两者都没有时用产物类型兜底。
  const title = typeof info?.title === "string" && info.title.trim() ? info.title.trim() : "";
  const shotNumber = typeof info?.shotNumber === "number" && Number.isSafeInteger(info.shotNumber) && info.shotNumber > 0 ? info.shotNumber : undefined;
  const base = title || (shotNumber ? `分镜 ${shotNumber}` : `生成${kind}`);
  return total > 1 ? `${base}（${index + 1}/${total}）` : base;
}

// ACT: 请求里的内部证据/编译产物不是本次提交的参考素材，不能参与来源反查或打乱 referenceOrder。
const internalRequestKeys = new Set(["referenceSources", "subjectAnchors", "targetBaseline", "shotPlan", "imagePlan"]);

// ACT: 从工具参数递归收集疑似媒体路径的字符串，用于反查画布来源节点；
// 上限 32 条、最深 6 层，只认已知媒体扩展名，宁可漏捡也不把普通文本当路径。
function collectArgPaths(value: unknown, paths: string[] = [], depth = 0): string[] {
  if (paths.length >= 32 || depth > 6 || value === null || value === undefined) return paths;
  if (typeof value === "string") {
    const extension = value.split(".").pop()?.toLowerCase() ?? "";
    if (extensionMedia[extension]) paths.push(value);
    return paths;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectArgPaths(item, paths, depth + 1);
    return paths;
  }
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      // ACT: 内部证据与编译产物只供匹配/核对使用，本身不是本次提交的参考素材；否则旧输出路径或来源快照会被当成输入。
      if (internalRequestKeys.has(key)) continue;
      collectArgPaths(item, paths, depth + 1);
    }
  }
  return paths;
}

type ReferenceSource = { nodeId: string; handle: string; url: string; version?: number; shotId?: string };

// ACT: 游标全量扫描画布节点；findCanvasNodes 单次调用最多扫描 2000 个节点，超出部分仍不感知。
async function findAllCanvasNodes(canvas: CanvasContext, signal: AbortSignal) {
  const nodes: { id: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await canvas.call({ name: "findCanvasNodes", args: { cursor, limit: 100 } }, signal) as { nodes?: { id: string }[]; hasMore?: boolean; nextCursor?: string };
    nodes.push(...(page.nodes ?? []));
    cursor = page.hasMore ? page.nextCursor : undefined;
  } while (cursor);
  return nodes;
}

// ACT: 第一遍只按 URL 匹配；命中后再按节点读取 active 版本号和 lineage.shotId。
// 版本数组与字符串都用投影分页，长 Prompt 只保留前 16 个字符，避免单节点投影超过 64 KiB。
async function enrichReferenceSources(canvas: CanvasContext, sources: Map<string, ReferenceSource[]>, signal: AbortSignal) {
  const values = [...sources.values()].flat();
  const nodeIds = [...new Set(values.map(source => source.nodeId))];
  for (const nodeId of nodeIds) {
    const nodeSources = values.filter(source => source.nodeId === nodeId);
    if (!nodeSources.every(source => source.shotId)) {
      try {
        const detail = await canvas.call({ name: "getCanvasNodes", args: { nodeIds: [nodeId], path: ["data", "lineage", "shotId"] } }, signal) as { nodes?: { value?: unknown }[] };
        const shotId = detail.nodes?.[0]?.value;
        if (typeof shotId === "string" && shotId) for (const source of nodeSources) source.shotId = shotId;
      } catch (error) {
        // ACT: 节点没有 lineage.shotId 时 path 读取会报错；只影响可选血缘字段，不阻断来源扫描。
        console.info(`[画布来源] 节点 ${nodeId} 未读取到 lineage.shotId：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let valueOffset = 0;
    // ACT: 每页最多 20 个版本、最多 20 页；异常或没有 active 版本时按可选字段缺省。
    for (let page = 0; page < 20; page++) {
      let detail: { nodes?: { value?: unknown; truncated?: { path?: string[]; nextOffset?: number }[] }[] };
      try {
        detail = await canvas.call({ name: "getCanvasNodes", args: {
          nodeIds: [nodeId], path: ["data", "versions"], valueOffset, valueLimit: 20, textLimit: 16,
        } }, signal) as typeof detail;
      } catch (error) {
        // ACT: 节点没有 versions 时 path 读取会报错；版本号按可选字段缺省，不阻断来源扫描。
        console.info(`[画布来源] 节点 ${nodeId} 未读取到版本号：${error instanceof Error ? error.message : String(error)}`);
        break;
      }
      const node = detail.nodes?.[0];
      const versions = Array.isArray(node?.value) ? node.value : [];
      const active = versions.find(entry => entry && typeof entry === "object" && (entry as { state?: unknown }).state === "active") as { version?: unknown } | undefined;
      const version = active?.version;
      if (typeof version === "number") {
        for (const source of nodeSources) if (source.version === undefined) source.version = version;
        break;
      }
      const nextOffset = node?.truncated?.find(item => item.path?.join(".") === "data.versions")?.nextOffset;
      if (typeof nextOffset !== "number" || nextOffset <= valueOffset) break;
      valueOffset = nextOffset;
    }
  }
}

// ACT: 反查只做归一化去前导斜杠后的精确匹配；未命中不阻断，同一路径必须保留全部持有节点。
// ACT: 只有唯一候选才可补来源；多候选由调用方明确拒绝，不能按扫描顺序取首项。
async function referenceSources(canvas: CanvasContext, signal: AbortSignal, includeSourceMeta = true, wantedPaths?: ReadonlySet<string>) {
  const sources = new Map<string, ReferenceSource[]>();
  const ids = (await findAllCanvasNodes(canvas, signal)).map(node => node.id);
  if (!ids.length) return sources;
  // ACT: 第一遍只取 output URL 与 provenance.shotId；长 Prompt 字段不进入扫描，命中后再按节点补版本号和 lineage.shotId。
  const dataKeys = ["outputs", "provenance"];
  for (let index = 0; index < ids.length; index += 20) {
    const nodeIds = ids.slice(index, index + 20);
    let cursor: string | undefined;
    do {
      const detail = await canvas.call({ name: "getCanvasNodes", args: { nodeIds, fields: ["data"], dataKeys, ...(cursor ? { cursor } : {}) } }, signal) as { nodes?: { id: string; data?: { outputs?: Record<string, { value?: { url?: unknown } }>; provenance?: { shotId?: unknown } } }[]; hasMore?: boolean; nextCursor?: string | null };
      for (const node of detail.nodes ?? []) {
        for (const [handle, output] of Object.entries(node.data?.outputs ?? {})) {
          const url = output?.value?.url;
          if (typeof url === "string" && url) {
            const key = sourcePathKey(url);
            if (wantedPaths && !wantedPaths.has(key)) continue;
            const shotId = node.data?.provenance?.shotId;
            const list = sources.get(key) ?? [];
            if (!list.some(source => source.nodeId === node.id && source.handle === handle)) {
              list.push({ nodeId: node.id, handle, url, ...(typeof shotId === "string" && shotId ? { shotId } : {}) });
            }
            sources.set(key, list);
          }
        }
      }
      cursor = detail.hasMore && detail.nextCursor ? detail.nextCursor : undefined;
    } while (cursor);
  }
  // ACT: 命中来源通常很少；只对它们补版本号和血缘镜头，补落点等大批量路径不必承担额外往返。
  if (includeSourceMeta && sources.size) await enrichReferenceSources(canvas, sources, signal);
  return sources;
}

function sourcePathKey(path: string) {
  return path.replaceAll("\\", "/").replace(/^\//, "");
}

/**
 * ACT: 生成准备阶段已记录真实素材节点身份时，落点必须按这份记录归属，
 * 不能因为画布上另一个节点输出同一路径就取扫描到的第一个节点。
 */
function recordedReferenceSources(request: Record<string, unknown>) {
  const recorded = new Map<string, ReferenceSource[]>();
  const add = (entry: { path?: unknown; nodeId?: unknown; handle?: unknown; version?: unknown }) => {
    if (typeof entry.path !== "string" || !entry.path || typeof entry.nodeId !== "string" || !entry.nodeId) return;
    const key = sourcePathKey(entry.path);
    const source = {
      nodeId: entry.nodeId,
      handle: typeof entry.handle === "string" && entry.handle ? entry.handle : "image",
      url: entry.path,
      ...(typeof entry.version === "number" && Number.isSafeInteger(entry.version) ? { version: entry.version } : {}),
    };
    // ACT: 同一图片路径可能被多个素材节点持有；按节点身份保留全部来源，不能只留第一个。
    const list = recorded.get(key) ?? [];
    if (!list.some(existing => existing.nodeId === source.nodeId && existing.handle === source.handle)) list.push(source);
    recorded.set(key, list);
  };
  if (Array.isArray(request.referenceSources)) {
    for (const item of request.referenceSources) {
      if (item && typeof item === "object" && !Array.isArray(item)) add(item as { path?: unknown; nodeId?: unknown; handle?: unknown; version?: unknown });
    }
  }
  // ACT: 旧提交快照可能没有 referenceSources；已实际绑定的角色锚点同样带真实节点/版本，只补快照未覆盖的路径。
  const explicitPaths = new Set(recorded.keys());
  if (Array.isArray(request.subjectAnchors)) {
    for (const item of request.subjectAnchors) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const path = (item as { path?: unknown }).path;
      if (typeof path === "string" && path && explicitPaths.has(sourcePathKey(path))) continue;
      add(item as { path?: unknown; nodeId?: unknown; version?: unknown });
    }
  }
  return recorded;
}

type ReferenceSourceMatch = {
  sources: ReferenceSource[];
  ambiguous: { path: string; candidates: ReferenceSource[] }[];
};

/**
 * ACT: 本次提交快照记录过来源时只用快照；只有检查到的画布唯一候选才允许补来源。
 * 同路径命中多个节点且提交快照缺证时，不得按扫描首项猜绑，必须把歧义交给调用方拒绝/待核对。
 */
function matchReferenceSources(argPaths: string[], recorded: Map<string, ReferenceSource[]>, scanned: Map<string, ReferenceSource[]>): ReferenceSourceMatch {
  const seen = new Set<string>();
  const seenPaths = new Set<string>();
  const matched: ReferenceSource[] = [];
  const ambiguous: ReferenceSourceMatch["ambiguous"] = [];
  const add = (source: ReferenceSource) => {
    const id = `${source.nodeId}:${source.handle}`;
    if (seen.has(id)) return;
    seen.add(id);
    matched.push(source);
  };
  for (const path of argPaths) {
    const key = sourcePathKey(path);
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    const recordedList = recorded.get(key);
    if (recordedList?.length) {
      for (const source of recordedList) add(source);
      continue;
    }
    const candidates = scanned.get(key) ?? [];
    if (candidates.length === 1) add(candidates[0]!);
    else if (candidates.length > 1) ambiguous.push({ path: key, candidates });
  }
  return { sources: matched, ambiguous };
}

function sourceAmbiguityMessage(ambiguous: ReferenceSourceMatch["ambiguous"]) {
  const detail = ambiguous
    .map(item => `${item.path} 同时是节点 ${item.candidates.map(source => source.nodeId).join("、")} 的输出`)
    .join("；");
  return `引用来源无法唯一确认：${detail}；本次提交快照没有记录来源节点，未按路径猜测绑定，产物未写入画布、连线未改，请核对来源后重试`;
}

function referenceKey(nodeId: string, handle: string) {
  return encodeURIComponent(JSON.stringify([nodeId, handle]));
}

function mediaParams(args: unknown) {
  return args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
}

function mediaProvenance(sources: ReferenceSource[], shotId?: string) {
  // ACT: 聊天直出只保留精确匹配的来源节点、URL 和可见版本号；不读取文件字节算 hash，前端按版本号/URL 回退判定。
  return sources.length || shotId ? {
    inputs: sources.map(({ nodeId, handle, url, version }) => ({ nodeId, handle, kind: "media" as const, url, ...(version !== undefined ? { version } : {}) })),
    ...(shotId ? { shotId } : {}),
  } : undefined;
}

function mediaLineage(tool: string, prompt: string, role: string, sources: ReferenceSource[], shotId?: string, derivedFrom?: { nodeId: string; handle?: string; version?: number }[]) {
  return {
    schema: 1 as const,
    lineageId: crypto.randomUUID(),
    ...(shotId ? { shotId } : {}),
    role,
    version: 1,
    // ACT: 成片必须使用本次实际 composition.sequence；普通产物使用真实媒体输入。
    derivedFrom: derivedFrom ?? sources.map(({ nodeId, handle, version }) => ({ nodeId, handle, ...(version !== undefined ? { version } : {}) })),
    producedBy: { kind: "agent" as const, tool, prompt, at: new Date().toISOString() },
  };
}

function generationNodeData(mediaType: "image" | "video" | "audio", args: Record<string, unknown>, prompt: string) {
  const data: Record<string, unknown> = {
    prompt,
    promptModel: prompt.split("\n").map(text => [{ type: "Write", text }]),
    configCollapsed: true,
  };
  if (typeof args.providerId === "string" && typeof args.modelId === "string") data.model = JSON.stringify([args.providerId, args.modelId]);
  const keys: Record<typeof mediaType, readonly string[]> = {
    image: ["ratio", "size", "other"],
    video: ["duration", "resolution", "ratio", "generateAudio", "other", "framePlan"],
    audio: ["language", "sampleRate", "format", "other"],
  };
  for (const key of keys[mediaType]) {
    if (args[key] !== undefined) data[key] = args[key];
  }
  // ACT: 节点 data.mode 统一存 JSON 字符串；裸 "singleImage" 会让节点 watcher 误判模式无效。
  if (mediaType === "video" && (typeof args.mode === "string" || Array.isArray(args.mode))) {
    let stored = args.mode;
    if (typeof stored === "string") {
      try {
        const parsed = JSON.parse(stored) as unknown;
        if (typeof parsed === "string" || Array.isArray(parsed)) stored = parsed;
      } catch { /* raw mode string */ }
    }
    data.mode = JSON.stringify(stored);
  }
  return data;
}

// ACT: 只认与本次媒体类型对应的已安装生成节点；targetNodeId 指向其他节点时回退到新增节点，避免调用不存在的节点函数。
async function findGenerationNode(canvas: CanvasContext, nodeId: string, mediaType: "image" | "video" | "audio", signal: AbortSignal) {
  let result: { nodes?: { id?: string; type?: string }[] };
  try {
    result = await canvas.call({ name: "getCanvasNodes", args: { nodeIds: [nodeId], fields: ["type"] } }, signal) as { nodes?: { id?: string; type?: string }[] };
  } catch (error) {
    // ACT: 已付费提交前解析过的目标节点在落点前消失时明确失败，不能静默新建重复节点。
    if (error instanceof Error && error.message.includes("节点不存在")) throw new Error(`目标生成节点 ${nodeId} 已不存在，产物已保留但未写入画布；未自动写入其它节点，请核对目标节点后重新指定`);
    throw error;
  }
  const node = result.nodes?.[0];
  const expected = `${mediaType}GenerationNode`;
  if (!node?.id) throw new Error(`目标生成节点 ${nodeId} 不存在，产物已保留但未写入画布`);
  if (node.type !== `remote-${expected}` && node.type !== expected) {
    throw new Error(`目标节点 ${nodeId} 的类型是 ${node.type || "未知"}，不是 ${mediaType} 生成节点；产物已保留但未写入画布`);
  }
  const details = await canvas.call({ name: "getCanvasNodes", args: { nodeIds: [node.id], fields: ["data"] } }, signal) as { nodes?: { data?: { provenance?: { shotId?: unknown }; lineage?: { shotId?: unknown } } }[] };
  const shotId = details.nodes?.[0]?.data?.lineage?.shotId ?? details.nodes?.[0]?.data?.provenance?.shotId;
  return { id: node.id, ...(typeof shotId === "string" && shotId ? { shotId } : {}) };
}

function normalizeLateTargetPath(value: unknown) {
  return typeof value === "string" ? value.replaceAll("\\", "/").replace(/^\.?\//, "") : "";
}

/**
 * ACT: 画布 context 的 id 停留在创建时目标；切换/新建/改名成功后只推进桥内部确认路径。
 * 目标基线、owner 账本与落点必须使用同一个已确认路径，不能拿旧 canvas.id 比对。
 */
export function canvasTargetPath(canvas: CanvasContext): string {
  const context = canvas as CanvasContext & { getConfirmedCanvasPath?: () => string; currentCanvasPath?: () => string };
  const confirmed = context.getConfirmedCanvasPath?.() ?? context.currentCanvasPath?.();
  return typeof confirmed === "string" && confirmed.trim() ? confirmed : canvas.id;
}

/** 晚到结果只在目标仍是提交前的同一工作区/画布/节点/版本/接管状态时自动写回。 */
async function targetBaselineStillCurrent(canvas: CanvasContext, targetNodeId: string, baseline: unknown, signal: AbortSignal, workspace?: string) {
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) return true;
  const canvasPath = canvasTargetPath(canvas);
  const expected = baseline as {
    workspace?: unknown; canvasId?: unknown; nodeId?: unknown; nodeType?: unknown;
    maxVersion?: unknown; outputPath?: unknown; ownerEpoch?: unknown; objectEpoch?: unknown; activeTaskId?: unknown;
  };
  if (expected.canvasId !== undefined && normalizeLateTargetPath(expected.canvasId) !== normalizeLateTargetPath(canvasPath)) return false;
  if (expected.nodeId !== undefined && expected.nodeId !== targetNodeId) return false;
  if (typeof expected.workspace === "string" && workspace && normalizeLateTargetPath(expected.workspace) !== normalizeLateTargetPath(workspace)) return false;
  if (workspace && (typeof expected.ownerEpoch === "number" || typeof expected.objectEpoch === "number")) {
    try {
      const current = await readBridgeOwnerSnapshot(workspace, { canvasPath, objectIds: [targetNodeId] });
      if (typeof expected.ownerEpoch === "number" && current.ownerEpoch > expected.ownerEpoch) return false;
      if (typeof expected.objectEpoch === "number" && (current.objectEpochs?.[targetNodeId] ?? 0) > expected.objectEpoch) return false;
    } catch { return false; }
  }
  const hasNodeChecks = typeof expected.maxVersion === "number" || typeof expected.outputPath === "string"
    || typeof expected.nodeType === "string" || expected.activeTaskId !== undefined;
  if (!hasNodeChecks) return true;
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
  if (!node) return false;
  if (typeof expected.nodeType === "string" && expected.nodeType && node.type !== expected.nodeType) return false;
  const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
  const maxVersion = versions.reduce((max, version) => typeof version.version === "number" && Number.isSafeInteger(version.version) ? Math.max(max, version.version) : max, 0);
  if (typeof expected.maxVersion === "number" && maxVersion !== expected.maxVersion) return false;
  const active = versions.find(version => version.state === "active");
  const outputPath = active?.media?.url ?? Object.values(node.data?.outputs ?? {}).map(output => output?.value?.url).find((value): value is string => typeof value === "string" && Boolean(value));
  if (typeof expected.outputPath === "string" && normalizeLateTargetPath(outputPath) !== normalizeLateTargetPath(expected.outputPath)) return false;
  if (expected.activeTaskId !== undefined) {
    const activeTaskId = typeof active?.params?.taskId === "string" && active.params.taskId.trim()
      ? active.params.taskId.trim()
      : typeof active?.params?.recoveryTaskId === "string" && active.params.recoveryTaskId.trim()
        ? active.params.recoveryTaskId.trim() : "";
    if (activeTaskId !== (typeof expected.activeTaskId === "string" ? expected.activeTaskId.trim() : "")) return false;
  }
  return true;
}

// ACT: 读取目标节点 in 口的真实入边 key，用于保留文本引用在 referenceOrder 中的位置。
async function incomingEdgeKeys(canvas: CanvasContext, targetNodeId: string, signal: AbortSignal) {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await canvas.call({
      name: "getCanvasEdges",
      args: { nodeIds: [targetNodeId], direction: "incoming", cursor, limit: 200 },
    }, signal) as { edges?: { source?: unknown; sourceHandle?: unknown; targetHandle?: unknown; kind?: unknown }[]; hasMore?: boolean; nextCursor?: string | null };
    for (const edge of page.edges ?? []) {
      // ACT: derived 只表达血缘，不进入生成输入；缺省 kind 视为 flow。
      if (edge.kind === "derived" || edge.targetHandle !== "in" || typeof edge.source !== "string" || !edge.source) continue;
      const key = referenceKey(edge.source, typeof edge.sourceHandle === "string" ? edge.sourceHandle : "");
      if (!keys.includes(key)) keys.push(key);
    }
    cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
  } while (cursor);
  return keys;
}

// ACT: 生成节点可能在媒体任务提交前已经存在但没有挂上参考输入；补齐缺失 flow 边，
// 让画布上的输入关系与本次实际提交的素材保持一致。已有边不重复创建。
async function connectMissingInputs(canvas: CanvasContext, targetNodeId: string, sources: ReferenceSource[], incomingKeys: string[], signal: AbortSignal) {
  const connections = sources
    .filter(source => !incomingKeys.includes(referenceKey(source.nodeId, source.handle)))
    .map(source => ({ source: source.nodeId, sourceHandle: source.handle, target: targetNodeId, targetHandle: "in" }));
  if (!connections.length) return;
  await canvas.call({ name: "connectNodes", args: { connections } }, signal);
}

// ACT: 只读核对目标节点的分镜入边是否属于本次镜头。发现错边只追加一条提示文案，
// 不改连线、不改产物归属、不阻断生成；读取失败或超预算一律静默，绝不影响已完成的落点与计费结果。
async function shotWiringNotice(canvas: CanvasContext, targetNodeId: string, shotId: string | undefined, signal: AbortSignal) {
  if (!shotId) return undefined;
  const page = await canvas.call({
    name: "getCanvasEdges",
    args: { nodeIds: [targetNodeId], direction: "incoming", limit: 200 },
  }, signal) as { edges?: { source?: unknown; targetHandle?: unknown; kind?: unknown }[] };
  const sources = [...new Set((page.edges ?? [])
    .filter(edge => edge.kind !== "derived" && edge.targetHandle === "in" && typeof edge.source === "string" && edge.source)
    .map(edge => edge.source as string))];
  if (!sources.length) return undefined;
  const detailNodes: { id?: string; label?: string; data?: { easyvideogenStoryboard?: { shotId?: unknown } } }[] = [];
  for (let offset = 0; offset < sources.length; offset += 20) {
    let cursor: string | undefined;
    do {
      const detail = await canvas.call({
        name: "getCanvasNodes",
        args: { nodeIds: sources.slice(offset, offset + 20), fields: ["label", "data"], dataKeys: ["easyvideogenStoryboard"], ...(cursor ? { cursor } : {}) },
      }, signal) as { nodes?: typeof detailNodes; hasMore?: boolean; nextCursor?: string | null };
      detailNodes.push(...(detail.nodes ?? []));
      cursor = detail.hasMore && detail.nextCursor ? detail.nextCursor : undefined;
    } while (cursor);
  }
  // ACT: 只认带分镜载荷的文本节点；正式提示词节点、角色/场景等普通来源不参与判定。
  const others = detailNodes.flatMap(node => {
    const wiredShotId = node.data?.easyvideogenStoryboard?.shotId;
    if (typeof node.id !== "string" || typeof wiredShotId !== "string" || !wiredShotId || wiredShotId === shotId) return [];
    return [{ label: typeof node.label === "string" && node.label.trim() ? node.label.trim() : node.id, shotId: wiredShotId }];
  });
  if (!others.length) return undefined;
  return `画布核对：目标节点 ${targetNodeId} 的分镜入边不属于本次镜头 ${shotId}（${others.map(item => `${item.label} = ${item.shotId}`).join("、")}）。本次产物已按镜头 ${shotId} 写入，连线一支未改；如果画面与设定不符，请断开这条分镜连线后再重试。`;
}

// ACT: 批量工具逐条落点；Prompt/模型/首帧只认服务端回传的真实提交快照，不再从原始 args.requests 重建。
// ACT: 失败条目保留真实的 error，不把供应商错误改写成“落点失败”；成功条目缺媒体才记落点问题。
function batchResults(details: unknown) {
  const results = (details as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return [];
  const items: { index: number; media: TaggedMedia[]; taskId?: string; request: Record<string, unknown>; error?: string; pending?: boolean; raw: unknown }[] = [];
  for (const result of results) {
    if (typeof result !== "object" || result === null) continue;
    const record = result as { index?: unknown; media?: unknown; assets?: unknown; taskId?: unknown; request?: unknown; error?: unknown; pending?: unknown; status?: unknown };
    if (typeof record.index !== "number" || !Number.isInteger(record.index) || record.index < 0) continue;
    items.push({
      index: record.index,
      media: mediaItems(Array.isArray(record.assets) ? record.assets : record.media),
      ...(typeof record.taskId === "string" && record.taskId ? { taskId: record.taskId } : {}),
      request: mediaParams(record.request),
      ...(typeof record.error === "string" && record.error ? { error: record.error } : {}),
      ...(record.pending === true || record.status === "running" ? { pending: true } : {}),
      raw: result,
    });
  }
  return items;
}

// ACT: 落点错误只对“本次合同确实预期产生文件”的结果报；能力查询、probe、准备和明确无文件输出的操作不算失败。
const generationOutputTools = new Set(["generateImage", "generateVideo"]);
const ffmpegQueryMethods = new Set([
  "ffprobe", "availableFilters", "getAvailableFilters", "availableCodecs", "getAvailableCodecs",
  "availableEncoders", "getAvailableEncoders", "availableFormats", "getAvailableFormats",
]);
const ffmpegFileMethods = new Set(["save", "saveToFile", "takeScreenshots", "thumbnail", "thumbnails", "screenshot", "screenshots", "mergeToFile", "concatenate", "concat"]);

function mediaExtensionOf(value: unknown) {
  if (typeof value !== "string" || !value) return undefined;
  return extensionMedia[value.split(".").pop()?.toLowerCase() ?? ""];
}

function declaredOutputPaths(value: unknown, depth = 0): string[] {
  if (depth > 3 || value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(item => declaredOutputPaths(item, depth + 1));
  if (typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const explicit = ["outputPath", "output", "outputFile", "filePath", "filename", "targetPath"]
    .flatMap(key => mediaExtensionOf(record[key]) ? [record[key] as string] : []);
  const filenames = Array.isArray(record.filenames)
    ? record.filenames.flatMap(name => mediaExtensionOf(name) ? [name as string] : [])
    : [];
  return [...explicit, ...filenames, ...Object.values(record).flatMap(item => declaredOutputPaths(item, depth + 1))];
}

function ffmpegDeclaresOutput(args: unknown, details: unknown) {
  const request = mediaParams(args);
  const operation = request.operation && typeof request.operation === "object" ? request.operation as { method?: unknown; args?: unknown } : undefined;
  const method = typeof operation?.method === "string" ? operation.method : "run";
  if (ffmpegQueryMethods.has(method)) return false;
  const argsDeclare = Array.isArray(operation?.args) && operation.args.some((value: unknown) => !!mediaExtensionOf(value));
  if (ffmpegFileMethods.has(method)) return argsDeclare || declaredOutputPaths(details).length > 0;
  if (method !== "run") return false;
  const steps = Array.isArray(request.steps) ? request.steps : [];
  const stepsDeclare = steps.some(step => {
    if (!step || typeof step !== "object") return false;
    const record = step as { method?: unknown; args?: unknown };
    return ["output", "addOutput"].includes(String(record.method))
      && Array.isArray(record.args) && record.args.some((value: unknown) => !!mediaExtensionOf(value));
  });
  return stepsDeclare || declaredOutputPaths(details).length > 0;
}

function expectsMediaOutput(name: string, args: unknown, details: unknown) {
  if (generationOutputTools.has(name)) return true;
  if (name === "ffmpeg") return ffmpegDeclaresOutput(args, details);
  // ACT: 外部合成工具的合同未知，只在参数/结果明确声明了媒体输出时才要求落点。
  if (name === "videoComposer") return declaredOutputPaths(args).length > 0 || declaredOutputPaths(details).length > 0;
  return false;
}

// ACT: 成片视频由 exportTimeline 返回 outputPath，不在媒体结果数组里，单独识别。
function exportedFilm(details: unknown): TaggedMedia | undefined {
  const outputPath = (details as { outputPath?: unknown } | null)?.outputPath;
  if (typeof outputPath !== "string" || !outputPath) return undefined;
  const extension = outputPath.split(".").pop()?.toLowerCase() ?? "";
  const inferred = extensionMedia[extension];
  return inferred?.mediaType === "video" ? { path: outputPath, ...inferred } : undefined;
}

// ACT: 成片 composition 必须来自本次最终导出计划，不能在导出后重读时间轴——导出期间的编辑不属于这次成片。
// 结果里的 sequence 已按实际视觉输入逐片保留（同一节点复用会重复出现）；旧结果没有该字段时只省略组合信息。
function exportedComposition(details: unknown) {
  const composition = (details as { composition?: unknown } | null)?.composition;
  if (!composition || typeof composition !== "object" || Array.isArray(composition)) return undefined;
  const sequence = (composition as { sequence?: unknown }).sequence;
  if (!Array.isArray(sequence)) return undefined;
  const nodes = sequence.flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const nodeId = (item as { nodeId?: unknown }).nodeId;
    return typeof nodeId === "string" && nodeId ? [{ nodeId }] : [];
  });
  return nodes.length ? { operation: "concat" as const, sequence: nodes } : undefined;
}

// ACT: 生成节点预留跨 run 生效，避免两个会话把同一个空节点当成可复用目标。
// 预留持有到 afterToolCall 落点完成，而不是供应商返回时提前释放；进程异常由 TTL 兜底。
type GenerationNodeReservation = { owner: string; expiresAt: number };
const generationNodeReservations = new Map<string, GenerationNodeReservation>();
const generationNodeReservationTtlMs = 30 * 60 * 1000;

function generationNodeReservationKey(canvasId: string, nodeId: string) {
  return `${canvasId}\u0000${nodeId}`;
}

/** owner 不匹配且未过期时返回 false；过期预留允许接管，释放时必须校验 owner。 */
export function reserveGenerationNode(canvasId: string, nodeId: string, owner: string) {
  if (!canvasId || !nodeId || !owner) return true;
  const key = generationNodeReservationKey(canvasId, nodeId);
  const current = generationNodeReservations.get(key);
  if (current && current.owner !== owner && current.expiresAt > Date.now()) return false;
  generationNodeReservations.set(key, { owner, expiresAt: Date.now() + generationNodeReservationTtlMs });
  return true;
}

export function releaseGenerationNodeReservations(owner: string) {
  if (!owner) return;
  for (const [key, reservation] of generationNodeReservations) {
    if (reservation.owner === owner) generationNodeReservations.delete(key);
  }
}

function filmLabel(path: string) {
  const name = path.split("/").pop()?.replace(/\.[^.]+$/, "") ?? "";
  return name ? `成片 ${name}` : "成片";
}

/** 导出结果里的来源完整性信息；用于阻止把空 derivedFrom 当成完整来源记录。 */
function exportedSourceState(details: unknown) {
  const record = details && typeof details === "object" && !Array.isArray(details) ? details as {
    visualClipCount?: unknown; sourceIdentityMissing?: unknown;
    composition?: { sequence?: unknown };
  } : {};
  const missing = Array.isArray(record.sourceIdentityMissing)
    ? record.sourceIdentityMissing.flatMap(item => {
      if (!item || typeof item !== "object") return [];
      const entry = item as { clipId?: unknown; shotId?: unknown; path?: unknown; reason?: unknown };
      return typeof entry.clipId === "string" && entry.clipId
        ? [`${entry.clipId}${typeof entry.shotId === "string" && entry.shotId ? ` / 镜头 ${entry.shotId}` : ""}${typeof entry.path === "string" && entry.path ? ` / ${entry.path}` : ""}${typeof entry.reason === "string" && entry.reason ? ` / ${entry.reason}` : ""}`]
        : [];
    })
    : [];
  const visualClipCount = typeof record.visualClipCount === "number" ? record.visualClipCount : 0;
  const sequence = Array.isArray(record.composition?.sequence) ? record.composition!.sequence : [];
  const nodeCount = sequence.filter(item => item && typeof item === "object" && typeof (item as { nodeId?: unknown }).nodeId === "string" && !!(item as { nodeId: string }).nodeId).length;
  return { visualClipCount, nodeCount, missing };
}

type PlacementNode = {
  media: TaggedMedia;
  position: { x: number; y: number };
  label: string;
  prompt: string;
  params: Record<string, unknown>;
  tool: string;
  role: string;
  /** lineage 的输入来源；provenanceSources 缺省时同样使用。 */
  sources: ReferenceSource[];
  /** 产物来源节点；文本节点只进入 lineage，不写成媒体 provenance。 */
  provenanceSources?: ReferenceSource[];
  /** 本次提交的真实引用顺序；缺省按 sources 顺序保存，供节点重生成时保持 {{ref N}} 身份。 */
  referenceOrder?: string[];
  shotId?: string;
  /** 生成类产物对应的生成节点类型；缺省时落普通媒体节点。 */
  generation?: "image" | "video" | "audio";
  /** 本次 addNode 的真实回执；只用于落点超时后的归属核对，不接受画布扫描推断。 */
  onCreated?: (nodeId: string) => void | Promise<void>;
};

// ACT: 所有可选字段必须条件展开；z.json() 不接受 undefined，传上去会让 applyResult 整条校验失败。
function applyResultArgs(media: TaggedMedia, prompt: string, params: Record<string, unknown>, provenance: ReturnType<typeof mediaProvenance>, lineage: ReturnType<typeof mediaLineage>, referenceOrder?: string[]) {
  const { targetBaseline: _targetBaseline, ...storedParams } = params;
  const model = typeof params.providerId === "string" && typeof params.modelId === "string" ? `${params.providerId}/${params.modelId}` : undefined;
  // ACT: 请求时长与真实交付时长必须随版本记录落盘；否则时间轴回填和“是否缩短”核对只有 Prompt 里的一句话。
  const requested = media.requestedDurationSeconds;
  const delivered = media.durationSeconds;
  return {
    url: media.path,
    mimeType: media.mimeType,
    prompt,
    ...(model ? { model } : {}),
    params: {
      ...storedParams,
      ...(typeof media.sha256 === "string" && media.sha256 ? { contentHash: media.sha256 } : {}),
      ...(typeof requested === "number" ? { requestedDurationSeconds: requested } : {}),
      // ACT: sourceDurationSeconds 是时间轴现有读取键；durationSeconds 与它同源，供版本 params 的通用审计读取。
      ...(typeof delivered === "number" ? { sourceDurationSeconds: delivered, durationSeconds: delivered } : {}),
    },
    ...(referenceOrder?.length ? { referenceOrder } : {}),
    ...(provenance ? { provenance } : {}),
    lineage,
  };
}

// ACT: 画布 key 与节点侧 useNodeReferences 同口径（encodeURIComponent(JSON.stringify([nodeId, handle]))）。
// 本次提交的 referenceOrder 优先，未被它覆盖的真实来源按 matched 顺序补在后面，避免换素材后编号漂移。
function submittedReferenceKeys(params: Record<string, unknown>, matched: ReferenceSource[], incomingKeys: string[] = []): string[] {
  const byPath = new Map(matched.map(source => [source.url.replace(/^\//, ""), source]));
  const mediaKeys = new Set(matched.map(source => referenceKey(source.nodeId, source.handle)));
  // ACT: text 引用不指向媒体路径；用目标节点真实入边中未被本次媒体覆盖的 key 按顺序补齐，
  // 否则文本边缘被排到媒体之后会让 {{ref N}} 整体错位。
  const textCandidates = incomingKeys.filter(key => !mediaKeys.has(key));
  const keys: string[] = [];
  const push = (key: string) => { if (!keys.includes(key)) keys.push(key); };
  const addPath = (path: unknown) => {
    if (typeof path !== "string" || !path) return;
    const source = byPath.get(path.replace(/^\//, ""));
    if (source) push(referenceKey(source.nodeId, source.handle));
  };
  const arrays: Record<string, { path?: unknown }[] | undefined> = {
    image: Array.isArray(params.images) ? params.images as { path?: unknown }[] : undefined,
    video: Array.isArray(params.videos) ? params.videos as { path?: unknown }[] : undefined,
    audio: Array.isArray(params.audios) ? params.audios as { path?: unknown }[] : undefined,
  };
  const order = Array.isArray(params.referenceOrder) ? params.referenceOrder : [];
  for (const item of order) {
    if (!item || typeof item !== "object") continue;
    const reference = item as { type?: unknown; index?: unknown };
    if (reference.type === "text") {
      const key = textCandidates.shift();
      if (key) push(key);
      continue;
    }
    if (reference.type === "firstFrame" || reference.type === "lastFrame") {
      const frame = params[reference.type];
      addPath(frame && typeof frame === "object" ? (frame as { path?: unknown }).path : undefined);
      continue;
    }
    if (reference.type !== "image" && reference.type !== "video" && reference.type !== "audio") continue;
    if (typeof reference.index !== "number") continue;
    addPath(arrays[reference.type]?.[reference.index]?.path);
  }
  for (const key of textCandidates) push(key);
  for (const source of matched) push(referenceKey(source.nodeId, source.handle));
  return keys;
}

function sourceReferenceKeys(sources: ReferenceSource[]): string[] {
  const keys: string[] = [];
  for (const source of sources) {
    const key = referenceKey(source.nodeId, source.handle);
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

async function placeMediaNode(canvas: CanvasContext, signal: AbortSignal, target: PlacementNode): Promise<PlacementNodeOutcome | undefined> {
  const added = await canvas.call({
    name: "addNode",
    args: {
      // ACT: chat 直出的生成类产物落为对应生成节点，可原地改 Prompt 重生成并接收 flow 输入；
      // 合成产物与补落点只回放，仍落普通媒体节点。
      type: target.generation ? `remote-${target.generation}GenerationNode` : `remote-${target.media.mediaType}Node`,
      position: target.position,
      label: target.label,
      data: target.generation ? generationNodeData(target.generation, target.params, target.prompt) : {},
    },
  }, signal) as { node?: { id?: string } };
  const nodeId = added?.node?.id;
  if (!nodeId) return undefined;
  try { await target.onCreated?.(nodeId); } catch { /* 回执只用于超时核对，失败不影响正常写入 */ }
  try {
    // ACT: 自动落点主路径也必须按本次提交的 referenceOrder 保存，不能退回参数遍历顺序 [A,B]；
    // 否则 images=[A,B]、referenceOrder=[B,A] 时下一次 {{ref 1}} 会改指 A。
    const referenceOrder = target.generation
      ? target.referenceOrder ?? submittedReferenceKeys(target.params, target.provenanceSources ?? target.sources, sourceReferenceKeys(target.sources))
      : undefined;
    const applied = await applyMediaNodeResult(canvas, signal, nodeId, target.media, target.prompt, target.params, target.sources, target.shotId, target.tool, target.role, target.provenanceSources, referenceOrder);
    return { nodeId, ...applied };
  } catch (error) {
    // ACT: 只有明确未执行（写前拒绝）才清理空壳节点；超时/待核对可能已写入，必须保留节点供回读与对账。
    if ((error as { disposition?: unknown } | null)?.disposition === "notExecuted") {
      await canvas.call({ name: "deleteNodes", args: { nodeIds: [nodeId] } }, signal).catch(() => {});
    } else if (error && typeof error === "object" && (error as { disposition?: unknown }).disposition === undefined) {
      Object.assign(error as Record<string, unknown>, { disposition: "reconcileRequired" });
    }
    throw error;
  }
}

async function applyMediaNodeResult(
  canvas: CanvasContext,
  signal: AbortSignal,
  nodeId: string,
  media: TaggedMedia,
  prompt: string,
  params: Record<string, unknown>,
  sources: ReferenceSource[],
  shotId: string | undefined,
  tool: string,
  role: string,
  provenanceSources?: ReferenceSource[],
  referenceOrder?: string[],
  derivedFrom?: { nodeId: string; handle?: string; version?: number }[],
): Promise<{ version?: number; duplicate?: boolean; revision?: string }> {
  const applied = await canvas.call({
    name: "nodeTools",
    args: {
      nodeId,
      name: "node:applyResult",
      args: applyResultArgs(
        media,
        prompt,
        params,
        mediaProvenance(provenanceSources ?? sources, shotId),
        mediaLineage(tool, prompt, role, sources, shotId, derivedFrom),
        referenceOrder,
      ),
    },
  }, signal);
  const record = applied && typeof applied === "object" ? applied as { version?: unknown; duplicate?: unknown } : undefined;
  const revision = canvas.getLastWriteRevision?.();
  return {
    ...(typeof record?.version === "number" && Number.isSafeInteger(record.version) && record.version > 0 ? { version: record.version } : {}),
    ...(record?.duplicate === true ? { duplicate: true } : {}),
    ...(typeof revision === "string" && revision ? { revision } : {}),
  };
}

type PlacementVersionEntry = {
  version?: unknown; state?: unknown; media?: { url?: unknown };
  params?: { taskId?: unknown; recoveryTaskId?: unknown; contentHash?: unknown };
  provenance?: { shotId?: unknown; inputs?: unknown };
};
type PlacementNodeEvidence = {
  id?: unknown; type?: unknown;
  data?: {
    versions?: PlacementVersionEntry[];
    outputs?: Record<string, { value?: { url?: unknown } }>;
    provenance?: { shotId?: unknown };
    lineage?: { shotId?: unknown };
  };
};
type PlacementEvidenceExpectation = { version?: number; taskId?: string; shotId?: string; sources: ReferenceSource[]; nodeKind?: "generation" | "media" };

function normalizedPlacementPath(value: unknown) {
  return typeof value === "string" && value ? sourcePathKey(value) : "";
}

function nonEmptyText(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function versionTaskId(entry: PlacementVersionEntry | undefined) {
  return nonEmptyText(entry?.params?.taskId) || nonEmptyText(entry?.params?.recoveryTaskId);
}

function nodeEvidenceShotId(node: PlacementNodeEvidence | undefined, entry?: PlacementVersionEntry) {
  return nonEmptyText(entry?.provenance?.shotId) || nonEmptyText(node?.data?.lineage?.shotId) || nonEmptyText(node?.data?.provenance?.shotId);
}

// ACT: 只读取目标节点核对落点所需的版本/输出/来源字段，避免把整份节点数据带入回读。
async function readPlacementNodes(canvas: CanvasContext, signal: AbortSignal, nodeIds: string[]) {
  const nodes: PlacementNodeEvidence[] = [];
  for (let offset = 0; offset < nodeIds.length; offset += 20) {
    let cursor: string | undefined;
    do {
      const page = await canvas.call({
        name: "getCanvasNodes",
        args: {
          nodeIds: nodeIds.slice(offset, offset + 20), fields: ["type", "data"],
          dataKeys: ["versions", "outputs", "provenance", "lineage"], ...(cursor ? { cursor } : {}),
        },
      }, signal) as { nodes?: PlacementNodeEvidence[]; hasMore?: boolean; nextCursor?: string | null };
      nodes.push(...(page.nodes ?? []));
      cursor = page.hasMore && page.nextCursor ? page.nextCursor : undefined;
    } while (cursor);
  }
  return nodes;
}

/**
 * ACT: 回读/同路径命中都不能只看路径或版本存在，必须同时核对任务归属、当前 active 版本、节点身份与来源记录；
 * 缺证或归属不符时返回明确原因，调用方不得把它记成已应用。
 */
function verifyPlacedNodeVersion(node: PlacementNodeEvidence | undefined, media: TaggedMedia, expected: PlacementEvidenceExpectation) {
  if (!node || typeof node.id !== "string" || !node.id) return { ok: false as const, message: "目标节点不存在或无法读取" };
  const expectedTypes = expected.nodeKind === "media"
    ? [`remote-${media.mediaType}Node`, `${media.mediaType}Node`]
    : [`remote-${media.mediaType}GenerationNode`, `${media.mediaType}GenerationNode`];
  if (typeof node.type !== "string" || !expectedTypes.includes(node.type)) {
    return { ok: false as const, message: `目标节点类型 ${typeof node.type === "string" ? node.type : "未知"} 不是 ${media.mediaType} ${expected.nodeKind === "media" ? "媒体" : "生成"}节点` };
  }
  const data = node.data ?? {};
  if (normalizedPlacementPath(data.outputs?.[media.mediaType]?.value?.url) !== normalizedPlacementPath(media.path)) {
    return { ok: false as const, message: `目标节点当前输出不是本次产物 ${media.path}` };
  }
  const versions = Array.isArray(data.versions) ? data.versions : [];
  const entry = expected.version !== undefined
    ? versions.find(item => item.version === expected.version && normalizedPlacementPath(item.media?.url) === normalizedPlacementPath(media.path))
    : versions.find(item => item.state === "active" && normalizedPlacementPath(item.media?.url) === normalizedPlacementPath(media.path));
  if (!entry) return { ok: false as const, message: `目标节点没有找到与本次产物同路径${expected.version !== undefined ? `的 v${expected.version} ` : "的当前"}版本` };
  if (entry.state !== "active") return { ok: false as const, message: `目标节点的同路径版本${expected.version !== undefined ? ` v${expected.version}` : ""}不是当前 active 版本，未覆盖现有版本` };
  const savedTaskId = versionTaskId(entry);
  if (expected.taskId) {
    if (savedTaskId !== expected.taskId) {
      return { ok: false as const, message: savedTaskId ? `目标节点的同路径输出来自任务 ${savedTaskId}，不是本次任务 ${expected.taskId}` : `目标节点的同路径输出缺少任务身份，无法确认属于本次任务 ${expected.taskId}` };
    }
  } else if (savedTaskId) {
    return { ok: false as const, message: `目标节点的同路径输出属于任务 ${savedTaskId}，本次提交缺少任务身份，无法确认属于本任务` };
  }
  const savedHash = nonEmptyText(entry.params?.contentHash);
  if (savedHash && typeof media.sha256 === "string" && media.sha256 && savedHash !== media.sha256) {
    return { ok: false as const, message: "目标节点的同路径版本内容摘要与本次产物不一致，无法确认属于本任务" };
  }
  const savedShotId = nodeEvidenceShotId(node, entry);
  if (expected.shotId && savedShotId !== expected.shotId) {
    return { ok: false as const, message: savedShotId ? `目标节点的同路径输出来源镜头 ${savedShotId}，与本次镜头 ${expected.shotId} 不一致` : `目标节点的同路径输出缺少来源镜头，无法确认属于本次镜头 ${expected.shotId}` };
  }
  const sourceSignature = (source: { nodeId?: unknown; handle?: unknown; url?: unknown }) => `${typeof source.nodeId === "string" ? source.nodeId : ""}|${typeof source.handle === "string" ? source.handle : ""}|${normalizedPlacementPath(source.url)}`;
  const savedInputs = Array.isArray(entry.provenance?.inputs) ? entry.provenance!.inputs : [];
  const expectedSources = new Set(expected.sources.map(source => sourceSignature(source)));
  const savedSources = new Set(savedInputs.flatMap(item => item && typeof item === "object" ? [sourceSignature(item as { nodeId?: unknown; handle?: unknown; url?: unknown })] : []));
  if (expectedSources.size !== savedSources.size || [...expectedSources].some(signature => !savedSources.has(signature))) {
    return { ok: false as const, message: "目标节点的同路径输出来源记录与本次提交不一致，无法确认属于本任务" };
  }
  return {
    ok: true as const,
    ...(typeof entry.version === "number" && Number.isSafeInteger(entry.version) && entry.version > 0 ? { version: entry.version } : {}),
  };
}

// ACT: 只有回读当前输出、active 版本、任务身份与来源记录都与本次提交一致，才算落盘应用；仅 applyResult 应答不能证明目标已替换。
async function readBackPlacedMedia(canvas: CanvasContext, signal: AbortSignal, nodeId: string, media: TaggedMedia, expected: PlacementEvidenceExpectation) {
  const nodes = await readPlacementNodes(canvas, signal, [nodeId]);
  const node = nodes.find(item => item.id === nodeId);
  const verdict = verifyPlacedNodeVersion(node, media, expected);
  if (!verdict.ok) throw new Error(`目标节点 ${nodeId} 回读未通过：${verdict.message}，无法确认已替换`);
}

// ACT: applyResult 命中“同路径已存在”不等于本任务已应用；必须核对那一版是否属于本任务、仍是当前 active 且来源一致。
async function verifyDuplicateTargetPlacement(canvas: CanvasContext, signal: AbortSignal, targetNodeId: string, media: TaggedMedia, expected: PlacementEvidenceExpectation) {
  let nodes: PlacementNodeEvidence[];
  try {
    nodes = await readPlacementNodes(canvas, signal, [targetNodeId]);
  } catch (error) {
    throw Object.assign(new Error(`回读目标节点 ${targetNodeId} 确认同路径输出来源失败：${error instanceof Error ? error.message : String(error)}`), { disposition: "reconcileRequired" });
  }
  const node = nodes.find(item => item.id === targetNodeId);
  if (!node) return { ok: false as const, stage: "notWritten" as const, message: `目标节点 ${targetNodeId} 已不存在，无法确认同路径输出来源，未写入` };
  const verdict = verifyPlacedNodeVersion(node, media, expected);
  if (verdict.ok) return { ok: true as const, stage: "applied" as const };
  return { ok: false as const, stage: "notWritten" as const, message: `目标节点 ${targetNodeId} 已有同路径输出，但${verdict.message}；未覆盖现有版本，需核对` };
}

// ACT: 落点必须回报真实写入的节点与版本；同一节点同一产物的重复回执只计一次，
// 写回路径合并回读确认的 canvasApplied 与 placement 两种回执，不重复声明成功。
function recordMediaPlacement(call: MediaToolResult, nodes: MediaPlacementNode[], kind: "生成节点" | "视频节点" | "媒体节点") {
  if (!nodes.length) return;
  const appliedStages = new Set<PlacementStage>(["applied", "readBackWarning", "connectFailed"]);
  const deduped: MediaPlacementNode[] = [];
  const byKey = new Map<string, MediaPlacementNode>();
  for (const node of nodes) {
    const key = `${node.nodeId ?? ""}\u0000${node.path ?? ""}\u0000${node.taskId ?? ""}\u0000${node.stage}`;
    const existing = byKey.get(key);
    if (existing) {
      // 同节点同产物重复落点时保留最新真实版本，回执只出一份。
      if (node.version !== undefined) existing.version = node.version;
      if (node.revision) existing.revision = node.revision;
      continue;
    }
    const copy = { ...node };
    byKey.set(key, copy);
    deduped.push(copy);
  }
  const applied = deduped.filter(node => appliedStages.has(node.stage));
  const nodeIds = [...new Set(applied.flatMap(node => node.nodeId ? [node.nodeId] : []))];
  const singleNodeId = nodeIds.length === 1 ? nodeIds[0] : undefined;
  const singleVersion = applied.length === 1 ? applied[0]?.version : undefined;
  const allCreated = applied.length > 0 && applied.every(node => node.mode === "created");
  const allWriteBack = applied.length > 0 && applied.every(node => node.mode === "writeBack");
  const receipt: MediaPlacementReceipt = {
    ...(singleNodeId ? { targetNodeId: singleNodeId } : {}),
    ...(singleVersion !== undefined ? { version: singleVersion } : {}),
    ...(allCreated || allWriteBack ? { created: allCreated } : {}),
    nodes: deduped,
  };
  const details = call.result.details;
  let record: Record<string, unknown>;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    record = details as Record<string, unknown>;
  } else {
    record = { ...(details === undefined ? {} : { media: details }) };
    call.result.details = record;
  }
  record.placement = receipt;
  const writeBacks = applied.filter(node => node.mode === "writeBack");
  const created = applied.filter(node => node.mode === "created");
  const freshWriteBacks = writeBacks.filter(node => !node.duplicate);
  if (freshWriteBacks.length) {
    record.canvasApplied = freshWriteBacks.map(node => ({
      nodeId: node.nodeId, path: node.path, state: "active" as const,
      ...(node.version !== undefined ? { version: node.version } : {}),
    }));
  }
  const describe = (node: MediaPlacementNode) => `${node.nodeId}${node.version !== undefined ? `（版本 v${node.version}）` : ""}${node.path ? `：${node.path}` : ""}${node.batchIndex !== undefined ? `（第 ${node.batchIndex + 1} 条）` : ""}`;
  const lines: string[] = [];
  if (freshWriteBacks.length) lines.push(`已写回画布${kind}：${freshWriteBacks.map(describe).join("、")}；旧版本保留在节点版本记录中${created.length ? "" : "，本次未新建节点"}。`);
  if (created.length) lines.push(`已新建画布${kind}：${created.map(describe).join("、")}。`);
  for (const node of writeBacks) {
    if (node.duplicate) {
      lines.push(`节点 ${node.nodeId} 的同任务同产物已存在${node.version !== undefined ? `（v${node.version}）` : ""}，本次未重复写入，也未切换当前版本。`);
    } else if (node.stage === "readBackWarning") {
      lines.push(`节点 ${node.nodeId} 的版本已写入${node.version !== undefined ? `（v${node.version}）` : ""}，但回读确认失败：${node.error ?? "未知原因"}；已写版本仍保留。`);
    } else if (node.stage === "connectFailed") {
      lines.push(`节点 ${node.nodeId} 的版本已写入${node.version !== undefined ? `（v${node.version}）` : ""}，但输入来源连线未补齐：${node.error ?? "未知原因"}；已写版本仍保留。`);
    } else {
      lines.push(`已回读确认节点 ${node.nodeId} 的当前输出已更新${node.version !== undefined ? `为 v${node.version}` : ""}：${node.path}。`);
    }
  }
  for (const node of deduped) {
    if (node.stage === "pending") lines.push(`${node.path ? `${node.path}：` : ""}任务仍在生成，尚未落点。`);
    else if (!appliedStages.has(node.stage)) lines.push(`${node.path ? `${node.path}：` : ""}该项未应用：${node.stage}${node.error ? `（${node.error}）` : ""}。`);
  }
  if (lines.length) (call.result.content ??= []).push({ type: "text", text: lines.join("\n") });
}

// ACT: 新产物落点后聚焦这些节点，让用户无需先点“适应视图”；聚焦失败不影响已完成的落点。
async function focusPlacedNodes(canvas: CanvasContext, nodeIds: string[], signal: AbortSignal) {
  if (!nodeIds.length) return;
  try {
    await canvas.call({ name: "fitCanvas", args: { nodeIds: nodeIds.slice(0, 100) } }, signal);
  } catch (error) {
    console.warn(`[画布落节点] 聚焦新增节点失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

// ACT: 媒体已计费成功、只是画布落点失败时，工具结果必须同时带结构化错误与明确文案，
// 不能让会话 UI 只看到 console 或把结果误判成“没有生成”。不打印 base64 或密钥。
function placementFailurePaths(details: unknown) {
  const paths: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value && !paths.includes(value)) paths.push(value);
  };
  if (Array.isArray(details)) {
    for (const item of details) push((item as { path?: unknown } | null)?.path);
    return paths;
  }
  const record = details && typeof details === "object" ? details as Record<string, unknown> : {};
  push(record.path);
  push(record.outputPath);
  for (const item of mediaItems(record)) push(item.path);
  if (Array.isArray(record.results)) {
    for (const result of record.results) {
      if (!result || typeof result !== "object") continue;
      for (const item of mediaItems((result as { media?: unknown }).media)) push(item.path);
    }
  }
  return paths;
}

function attachPlacementError(call: MediaToolResult, message: string, options?: { path?: string; taskId?: string }) {
  const details = call.result.details;
  const record = details && typeof details === "object" && !Array.isArray(details) ? details as Record<string, unknown> : {};
  const request = record.request && typeof record.request === "object" && !Array.isArray(record.request)
    ? record.request as Record<string, unknown> : {};
  const paths = options?.path ? [options.path] : placementFailurePaths(details);
  const taskId = options?.taskId
    ?? (typeof record.taskId === "string" ? record.taskId : typeof request.taskId === "string" ? request.taskId : undefined);
  const detail = {
    tool: call.toolCall.name,
    ...(paths[0] ? { path: paths[0] } : {}),
    ...(paths.length > 1 ? { paths } : {}),
    ...(taskId ? { taskId } : {}),
    message,
  };
  if (Array.isArray(details)) {
    // ACT: 数组 details 归一为现有 { media:[...] } 结构，保留全部数组内容，再附加可序列化错误；
    // 不能只靠 console，也不能在运行时静默丢弃数组。
    call.result.details = { media: details, placementError: detail };
  } else if (details && typeof details === "object") {
    (details as Record<string, unknown>).placementError = detail;
  } else {
    call.result.details = { placementError: detail };
  }
  return detail;
}

function hasAppliedPlacementNodes(details: unknown) {
  const nodes = (details as { placement?: { nodes?: unknown } } | undefined)?.placement?.nodes;
  return Array.isArray(nodes) && nodes.some(node => {
    const stage = node && typeof node === "object" ? (node as { stage?: unknown }).stage : undefined;
    return stage === "applied" || stage === "readBackWarning" || stage === "connectFailed";
  });
}

function placementFailureStatus(error: unknown): { stage: PlacementStage; disposition: PlacementDisposition } {
  // ACT: 只有明确 notExecuted 才是未执行；超时、已执行后报错、结果待核对都不能当成“没写进去”。
  return (error as { disposition?: unknown } | null)?.disposition === "notExecuted"
    ? { stage: "notExecuted", disposition: "notExecuted" }
    : { stage: "reconcileRequired", disposition: "reconcileRequired" };
}

// ACT: 落节点是生成后的增强动作：整体 10s 预算，失败只记日志、不阻断工具结果回传。
// 落点等待超时不做无限重试，只按原任务/原目标/原产物做一次有界重读补写；明确冲突/身份不明才留待核对。
// 单条或批量中的某一条失败只记录该条；后续产物、后续工具调用继续尝试落点，不再整轮短路。
// ACT: lineage 结构与 @easyvideogen/node-scaffold/lineage 保持一致，server 侧只构造 JSON、不引依赖；
// role 由工具名粗粒度推断（segmentVideo/merge/image/audio），agent 可按画布执行规则自行细化。
export function createCanvasPlacement(canvas: CanvasContext | undefined, userPrompt = "", workspace?: string, options: CanvasPlacementOptions = {}) {
  const placed = new Set<string>();
  const promptText = userPrompt.trim();
  const placementBudgetMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : placementTimeout;
  const recoveryBudgetMs = typeof options.recoveryTimeoutMs === "number" && options.recoveryTimeoutMs > 0 ? options.recoveryTimeoutMs : placementRecoveryTimeout;
  const timeoutFailurePattern = /timeout|timed out|aborted|abort|超时|取消/i;
  const recoverableTool = (toolName: string) => toolName === "generateImage" || toolName === "generateVideo" || toolName === "generateMediaBatch";

  return async function placeGeneratedMedia(call: MediaToolResult, signal?: AbortSignal) {
    if (!canvas || call.isError || placed.has(call.toolCall.id)) return;
    const name = call.toolCall.name;
    const isBatch = name === "generateMediaBatch";
    if (!mediaToolNames.has(name) && !isBatch && name !== "exportTimeline") return;
    const budget = AbortSignal.timeout(placementBudgetMs);
    const timeout = AbortSignal.any([...(signal ? [signal] : []), budget]);
    const failures: string[] = [];
    // 本次落点调用（本次操作）收到的 addNode 真实回执；跨工具调用不复用。
    const createdReceipts: PlacementNodeReceipt[] = [];
    const contentBefore = Array.isArray(call.result.content) ? call.result.content.length : 0;
    const timedOut = () => budget.aborted && !signal?.aborted;
    let timedOutError = false;
    try {
      if (name === "exportTimeline") {
        const film = exportedFilm(call.result.details);
        if (!film) {
          const record = call.result.details && typeof call.result.details === "object" && !Array.isArray(call.result.details)
            ? call.result.details as { blocked?: unknown } : {};
          if (record.blocked === true) return;
          placed.add(call.toolCall.id);
          const detail = attachPlacementError(call, "导出已执行成功，但结果没有可落点的成片 outputPath 或合法视频产物，未应用回画布、未创建成片节点");
          console.warn(`[画布落节点] exportTimeline 导出成功但未返回合法成片：taskId=${detail.taskId ?? "未知"} error=${detail.message}`);
          (call.result.content ??= []).push({
            type: "text",
            text: "导出已执行成功，但结果没有可落点的成片 outputPath 或合法视频产物，未应用回画布、未创建成片节点；未重新导出或重新生成媒体，请核对真实产物路径。",
          });
          return;
        }
        const composition = exportedComposition(call.result.details);
        const sourceState = exportedSourceState(call.result.details);
        const missingNote = sourceState.missing.length
          ? `无法唯一恢复来源节点的片段：${sourceState.missing.join("；")}。`
          : "";
        // ACT: 有真实视觉片段却完全没有来源节点时，不能写入 derivedFrom=[] 的“完整来源记录”；
        // 成片仍保存在工作区，并明确告知缺失片段，引导补全身份后重新导出。
        if (sourceState.visualClipCount > 0 && !composition) {
          placed.add(call.toolCall.id);
          const detail = attachPlacementError(call, "成片已生成，但本次导出没有任何可恢复的画布来源节点，未创建成片节点", { path: film.path });
          console.warn(`[画布落节点] exportTimeline 成片已生成但未创建成片节点：taskId=${detail.taskId ?? "未知"} path=${film.path} error=${detail.message}`);
          (call.result.content ??= []).push({
            type: "text",
            text: `成片已生成并保存为 ${film.path}，但未创建成片节点：本次导出没有任何可恢复的画布来源节点。${missingNote || "请检查时间轴片段的 canvasPath/nodeId。"} 补齐缺失片段的真实 canvasPath/nodeId（或历史版本/输出路径证据）后可重新导出；未重新生成媒体。`,
          });
          return;
        }
        const startY = await nextPlacementY(canvas, timeout);
        const added = await canvas.call({
          name: "addNode",
          args: {
            type: "remote-videoNode",
            position: { x: snap16(gridStartX), y: startY },
            label: filmLabel(film.path),
            data: composition ? { composition } : {},
          },
        }, timeout) as { node?: { id?: string } };
        const nodeId = added?.node?.id;
        if (!nodeId) {
          const detail = attachPlacementError(call, "画布未返回成片节点 ID，未创建成片节点", { path: film.path });
          console.warn(`[画布落节点] exportTimeline 成片已生成但画布未返回节点 ID：taskId=${detail.taskId ?? "未知"} path=${film.path} error=${detail.message}`);
          (call.result.content ??= []).push({
            type: "text",
            text: `成片已生成并保存为 ${film.path}，但画布未返回节点 ID，未创建成片节点。${missingNote} 未重新导出或重新生成媒体；请确认画布可用后重新导出。`,
          });
          placed.add(call.toolCall.id);
          return;
        }
        const details = call.result.details as { durationSeconds?: unknown; hasAudio?: unknown };
        try {
          // ACT: 成片来源链只来自本次实际 composition.sequence；不给纯成片节点伪造生成输入或占用生成端口。
          await applyMediaNodeResult(canvas, timeout, nodeId, film, "", {
            ...(typeof details.durationSeconds === "number" ? { duration: details.durationSeconds } : {}),
            ...(typeof details.hasAudio === "boolean" ? { generateAudio: details.hasAudio } : {}),
          }, [], undefined, name, "merge", undefined, undefined, composition?.sequence);
        } catch (error) {
          // ACT: 只有明确未执行的写前拒绝才清理成片空壳；超时/结果不明保留节点，避免删掉可能已写入的版本。
          if ((error as { disposition?: unknown } | null)?.disposition === "notExecuted") {
            await canvas.call({ name: "deleteNodes", args: { nodeIds: [nodeId] } }, timeout).catch(() => {});
          } else if (error && typeof error === "object" && (error as { disposition?: unknown }).disposition === undefined) {
            Object.assign(error as Record<string, unknown>, { disposition: "reconcileRequired" });
          }
          throw error;
        }
        await focusPlacedNodes(canvas, [nodeId], timeout);
        placed.add(call.toolCall.id);
        (call.result.content ??= []).push({
          type: "text",
          text: `成片已落到画布视频节点 ${nodeId}：${film.path}${missingNote ? `。来源链不完整：${missingNote}` : ""}`,
        });
        return;
      }
      try {
        if (isBatch) await placeBatchMedia(canvas, call, timeout, failures, workspace, createdReceipts);
        else await placeSingleMedia(canvas, call, timeout, failures, promptText, workspace, createdReceipts);
      } catch (error) {
        // ACT: 落点等待超时（非用户停止/取消）时转给下面的有界自动恢复；其它错误保持原样抛出。
        if (!(recoverableTool(name) && timedOut())) throw error;
        timedOutError = true;
        failures.push(error instanceof Error ? error.message : String(error));
      }
      if (recoverableTool(name) && timedOut() && (timedOutError || failures.some(failure => timeoutFailurePattern.test(failure)))) {
        const outcome = await recoverTimedOutPlacement(canvas, call, workspace, recoveryBudgetMs, createdReceipts);
        if (outcome && (outcome.nodes.length || outcome.failures.length || outcome.notes.length)) {
          if (Array.isArray(call.result.content)) call.result.content.length = contentBefore;
          const record = call.result.details && typeof call.result.details === "object" && !Array.isArray(call.result.details)
            ? call.result.details as Record<string, unknown> : undefined;
          if (record) {
            delete record.placement;
            delete record.placementError;
            delete record.canvasApplied;
          }
          failures.length = 0;
          failures.push(...outcome.failures);
          if (outcome.nodes.length) recordMediaPlacement(call, outcome.nodes, "生成节点");
          if (outcome.notes.length) (call.result.content ??= []).push({ type: "text", text: [...new Set(outcome.notes)].join("\n") });
        }
      }
      const resultRecord = call.result.details && typeof call.result.details === "object" && !Array.isArray(call.result.details)
        ? call.result.details as Record<string, unknown> : undefined;
      const hasPending = resultRecord?.pending === true
        || (Array.isArray(resultRecord?.results) && resultRecord.results.some(row => row && typeof row === "object"
          && ((row as { pending?: unknown }).pending === true || (row as { status?: unknown }).status === "running")));
      // 提前返回的 pending 行还没有落点；留给完成后带新 toolCall.id 的合成落点调用，不能被本次去重短路。
      if (!hasPending) placed.add(call.toolCall.id);
      if (failures.length) {
        const message = failures.join("；");
        const detail = attachPlacementError(call, message);
        console.warn(`[画布落节点] ${name} 媒体已生成但应用回画布失败：taskId=${detail.taskId ?? "未知"} path=${detail.path ?? "未知"} error=${message}`);
        const partial = hasAppliedPlacementNodes(call.result.details);
        (call.result.content ??= []).push({
          type: "text",
          text: partial
            ? `产物已写入画布，但以下后续步骤未完成：${message}。已写版本与产物仍保留，不要重新生成或重新提交供应商；请核对连线或回读状态。`
            : `媒体已经生成并保存，但应用回画布未完成：${message}。不要重新生成或重新提交供应商；原产物与任务记录仍保留，未自动写入的版本没有覆盖画布节点。`,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const detail = attachPlacementError(call, message);
      console.warn(`[画布落节点] ${name} 媒体已生成但应用回画布失败：taskId=${detail.taskId ?? "未知"} path=${detail.path ?? "未知"} error=${message}`);
      const partial = hasAppliedPlacementNodes(call.result.details);
      (call.result.content ??= []).push({
        type: "text",
        text: partial
          ? `产物已写入画布，但以下后续步骤未完成：${message}。已写版本与产物仍保留，不要重新生成或重新提交供应商；请核对连线或回读状态。`
          : `媒体已经生成并保存，但应用回画布未完成：${message}。不要重新生成或重新提交供应商；原产物与任务记录仍保留，未自动写入的版本没有覆盖画布节点。`,
      });
    }
  };
}

async function placeSingleMedia(canvas: CanvasContext, call: MediaToolResult, timeout: AbortSignal, failures: string[], promptText: string, workspace?: string, createdReceipts: PlacementNodeReceipt[] = []) {
  const details = call.result.details;
  if (details && typeof details === "object" && !Array.isArray(details) && (details as { pending?: unknown }).pending === true) {
    const request = mediaParams((details as { request?: unknown }).request);
    const taskId = typeof (details as { taskId?: unknown }).taskId === "string" ? (details as { taskId: string }).taskId : undefined;
    recordMediaPlacement(call, [{
      ...(taskId ? { taskId } : {}),
      batchIndex: 0,
      ...(typeof request.targetNodeId === "string" && request.targetNodeId ? { nodeId: request.targetNodeId } : {}),
      mode: "writeBack",
      stage: "pending", disposition: "notExecuted",
    }], "生成节点");
    return;
  }
  const items = mediaItems(details);
  if (!items.length) {
    const record = details && typeof details === "object" && !Array.isArray(details) ? details as { blocked?: unknown } : {};
    if (record.blocked === true) return;
    // ACT: availableEncoders/probe/准备/无文件输出等成功结果不应被当成落点失败；只有合同预期产出文件时才报。
    if (!expectsMediaOutput(call.toolCall.name, call.args, details)) return;
    const detail = attachPlacementError(call, "操作已成功，但结果没有可应用回画布的媒体产物路径，未应用回画布");
    console.warn(`[画布落节点] ${call.toolCall.name} 成功但未返回可落点产物：taskId=${detail.taskId ?? "未知"} error=${detail.message}`);
    (call.result.content ??= []).push({ type: "text", text: "操作已成功，但结果没有可落点的媒体产物路径，未应用回画布、未创建画布节点；未重复提交供应商或重复执行。" });
    return;
  }
  const name = call.toolCall.name;
  // ACT: 生成工具的 details.request 是服务端最终解析后的真实快照；旧工具没有快照时才退回 args。
  const preparedRequest = details && typeof details === "object" && !Array.isArray(details) && "request" in details
    ? mediaParams((details as { request?: unknown }).request) : {};
  const prompt = mediaPrompt(preparedRequest) || mediaPrompt(call.args);
  const params = Object.keys(preparedRequest).length ? preparedRequest : mediaParams(call.args);
  const singleTaskId = typeof (details as { taskId?: unknown } | null)?.taskId === "string"
    ? (details as { taskId: string }).taskId
    : typeof preparedRequest.taskId === "string" ? preparedRequest.taskId : undefined;
  const storedParams = singleTaskId && typeof params.taskId !== "string" ? { ...params, taskId: singleTaskId } : params;
  const labelInfo = {
    title: preparedRequest.title ?? (call.args as { title?: unknown } | null)?.title,
    shotNumber: preparedRequest.shotNumber ?? (call.args as { shotNumber?: unknown } | null)?.shotNumber,
  };
  const composed = name === "ffmpeg" || name === "videoComposer";
  const generatorKind = name === "generateVideo" ? "video" as const : name === "generateImage" ? "image" as const : undefined;
  const role = name === "generateVideo" ? "segmentVideo" : composed ? "merge" : (items[0]?.mediaType ?? "video");
  const argPaths = collectArgPaths(Object.keys(preparedRequest).length ? preparedRequest : call.args);
  const recorded = recordedReferenceSources(preparedRequest);
  const missingSourcePaths = new Set(argPaths.map(sourcePathKey).filter(path => !recorded.has(path)));
  // ACT: 本次提交快照已覆盖的路径不再全画布反查；只为缺证路径扫描，且多候选不猜。
  const scanned = missingSourcePaths.size ? await referenceSources(canvas, timeout, true, missingSourcePaths) : new Map<string, ReferenceSource[]>();
  const sourceMatch = matchReferenceSources(argPaths, recorded, scanned);
  // ACT: 携带 targetNodeId 的生成已在生成前注入上游文本；产物写回用户连线的目标节点，不再新建节点或补建文本节点。
  const targetNodeId = preparedRequest.targetNodeId ?? (call.args as { targetNodeId?: unknown } | null)?.targetNodeId;
  if (sourceMatch.ambiguous.length) {
    const message = sourceAmbiguityMessage(sourceMatch.ambiguous);
    recordMediaPlacement(call, items.map(item => ({
      ...(singleTaskId ? { taskId: singleTaskId } : {}),
      batchIndex: 0,
      ...(typeof targetNodeId === "string" && targetNodeId.trim() ? { nodeId: targetNodeId.trim() } : {}),
      path: item.path,
      mode: typeof targetNodeId === "string" && targetNodeId.trim() ? "writeBack" as const : "created" as const,
      stage: "reconcileRequired" as const, disposition: "reconcileRequired" as const, error: message,
    })), "生成节点");
    throw Object.assign(new Error(message), { disposition: "reconcileRequired" });
  }
  const matched = sourceMatch.sources;
  let targetGenerationNode: Awaited<ReturnType<typeof findGenerationNode>> | undefined;
  if (generatorKind && typeof targetNodeId === "string" && targetNodeId.trim()) {
    try {
      targetGenerationNode = await findGenerationNode(canvas, targetNodeId.trim(), generatorKind, timeout);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordMediaPlacement(call, items.map(item => ({
        ...(singleTaskId ? { taskId: singleTaskId } : {}),
        batchIndex: 0, nodeId: targetNodeId.trim(), path: item.path, mode: "writeBack" as const,
        stage: "notWritten" as const, disposition: "notWritten" as const, error: message,
      })), "生成节点");
      throw error;
    }
  }
  const requestedShotId = preparedRequest.shotId ?? (call.args as { shotId?: unknown } | null)?.shotId;
  const sourceShotIds = [...new Set(matched.flatMap(source => source.shotId ? [source.shotId] : []))];
  // ACT: 显式工具参数优先；旧 Agent 调用回退到目标节点或唯一上游镜头，歧义时不猜，保持旧行为。
  const shotId = typeof requestedShotId === "string" && requestedShotId.trim()
    ? requestedShotId.trim()
    : items.find(item => item.shotId)?.shotId ?? targetGenerationNode?.shotId ?? (sourceShotIds.length === 1 ? sourceShotIds[0] : undefined);
  if (targetGenerationNode) {
    // ACT: 目标节点已属于另一个镜头时不能把本次产物写进去；提交前校验之外的落点兜底。
    if (typeof requestedShotId === "string" && requestedShotId.trim() && targetGenerationNode.shotId
      && targetGenerationNode.shotId !== requestedShotId.trim()) {
      const message = `目标生成节点 ${targetGenerationNode.id} 已属于镜头 ${targetGenerationNode.shotId}，与本次镜头 ${requestedShotId.trim()} 不一致；产物已保留但未写入画布`;
      recordMediaPlacement(call, items.map(item => ({
        ...(singleTaskId ? { taskId: singleTaskId } : {}),
        batchIndex: 0, nodeId: targetGenerationNode.id, path: item.path, mode: "writeBack" as const,
        stage: "notWritten" as const, disposition: "notWritten" as const, error: message,
      })), "生成节点");
      throw new Error(message);
    }
    if (!await targetBaselineStillCurrent(canvas, targetGenerationNode.id, params.targetBaseline, timeout, workspace).catch(() => false)) {
      const message = `目标节点 ${targetGenerationNode.id} 在生成期间已有更新或原版本无法确认；本次产物已保留在任务记录，没有自动写回或覆盖节点，未重新生成。`;
      recordMediaPlacement(call, items.map(item => ({
        ...(singleTaskId ? { taskId: singleTaskId } : {}),
        batchIndex: 0, nodeId: targetGenerationNode.id, path: item.path, mode: "writeBack" as const,
        stage: "notWritten" as const, disposition: "notWritten" as const, error: message,
      })), "生成节点");
      (call.result.content ??= []).push({ type: "text", text: message });
      return;
    }
    const incomingKeys = await incomingEdgeKeys(canvas, targetGenerationNode.id, timeout).catch(() => []);
    let connectError: string | undefined;
    try { await connectMissingInputs(canvas, targetGenerationNode.id, matched, incomingKeys, timeout); }
    catch (error) {
      connectError = error instanceof Error ? error.message : String(error);
      failures.push(`目标节点输入连线未补齐：${connectError}`);
    }
    const finalIncomingKeys = await incomingEdgeKeys(canvas, targetGenerationNode.id, timeout).catch(() => incomingKeys);
    const written: MediaPlacementNode[] = [];
    for (const [index, item] of items.entries()) {
      try {
        const applied = await applyMediaNodeResult(canvas, timeout, targetGenerationNode.id, item, prompt, storedParams, matched, shotId, name, role, undefined, submittedReferenceKeys(storedParams, matched, finalIncomingKeys));
        const placed: MediaPlacementNode = {
          nodeId: targetGenerationNode.id, path: item.path, ...(singleTaskId ? { taskId: singleTaskId } : {}), mode: "writeBack",
          batchIndex: 0, ...(applied.version !== undefined ? { version: applied.version } : {}),
          ...(applied.revision ? { revision: applied.revision } : {}),
          ...(applied.duplicate ? { duplicate: true } : {}),
          stage: "applied", disposition: "applied",
        };
        const expectation: PlacementEvidenceExpectation = { ...(applied.version !== undefined ? { version: applied.version } : {}), ...(singleTaskId?.trim() ? { taskId: singleTaskId.trim() } : {}), ...(shotId ? { shotId } : {}), sources: matched };
        if (applied.duplicate) {
          // ACT: 目标节点已有同路径输出时，先核对那一版是否本任务、当前 active 且来源一致，不能直接当成已应用。
          const verified = await verifyDuplicateTargetPlacement(canvas, timeout, targetGenerationNode.id, item, expectation);
          if (!verified.ok) {
            written.push({
              ...(singleTaskId ? { taskId: singleTaskId } : {}),
              batchIndex: 0, nodeId: targetGenerationNode.id, path: item.path, mode: "writeBack",
              stage: verified.stage, disposition: verified.stage, error: verified.message,
            });
            failures.push(`第 ${index + 1} 个产物：${verified.message}`);
            continue;
          }
          written.push(placed);
        } else {
          written.push(placed);
          try { await readBackPlacedMedia(canvas, timeout, targetGenerationNode.id, item, expectation); }
          catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            placed.stage = "readBackWarning";
            placed.error = message;
            failures.push(`第 ${index + 1} 个产物已写入，但回读确认失败：${message}`);
          }
        }
        if (connectError && placed.stage === "applied") { placed.stage = "connectFailed"; placed.error = connectError; }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failure = placementFailureStatus(error);
        failures.push(`第 ${index + 1} 个产物写回目标节点：${message}`);
        written.push({
          ...(singleTaskId ? { taskId: singleTaskId } : {}),
          batchIndex: 0, nodeId: targetGenerationNode.id, path: item.path, mode: "writeBack",
          ...failure, error: message,
        });
      }
    }
    recordMediaPlacement(call, written, "生成节点");
    // ACT: 落点全部完成后才做只读核对；独立 2.5s 预算，超时或失败只少一条提示，不影响已写入的产物。
    const wiringNotice = await shotWiringNotice(canvas, targetGenerationNode.id, shotId, AbortSignal.any([timeout, AbortSignal.timeout(2500)])).catch(() => undefined);
    if (wiringNotice) (call.result.content ??= []).push({ type: "text", text: wiringNotice });
    await focusPlacedNodes(canvas, [targetGenerationNode.id], timeout);
    return;
  }
  const startY = await nextPlacementY(canvas, timeout);
  // ACT: 文本 Prompt 是可选增强，创建失败不能阻止已生成媒体落点；缺失时明确告知，不静默丢弃。
  const textNode = Boolean(promptText && name === "generateVideo" && items.some(item => item.mediaType === "video"));
  let textId: string | undefined;
  if (textNode) {
    try {
      const text = await canvas.call({
        name: "addNode",
        args: {
          type: "remote-textNode",
          position: { x: snap16(gridStartX), y: startY },
          label: mediaLabel("文本", 0, 1),
          // ACT: textSnapshot 是文本节点的新建入口，节点加载后会转存为 assets/<id>/content.md。
          data: { textSnapshot: promptText },
        },
      }, timeout) as { node?: { id?: string } };
      textId = text?.node?.id;
    } catch (error) {
      console.warn(`[画布落节点] 文本节点创建失败，继续落媒体：${error instanceof Error ? error.message : String(error)}`);
      (call.result.content ??= []).push({ type: "text", text: "媒体已落点，但可选的文本 Prompt 节点没有创建成功；不影响媒体产物和后续编辑。" });
    }
  }
  const generationNodeIds: string[] = [];
  const mergeNodeIds: string[] = [];
  const createdNodes: MediaPlacementNode[] = [];
  for (const [index, item] of items.entries()) {
    try {
      const sourceRefs = [...(textId && item.mediaType === "video" ? [{ nodeId: textId, handle: "text", url: promptText }] : []), ...matched];
      const placed = await placeMediaNode(canvas, timeout, {
        media: item,
        position: { x: snap16(gridStartX + (textId ? gridStepX : 0) + index * gridStepX), y: startY },
        label: mediaLabel(item.mediaType === "video" ? "视频" : item.mediaType === "audio" ? "音频" : "图片", index, items.length, labelInfo),
        prompt,
        params: storedParams,
        tool: name,
        role,
        sources: sourceRefs,
        provenanceSources: matched,
        shotId,
        ...(generatorKind && !composed && item.mediaType === generatorKind ? { generation: generatorKind } : {}),
        onCreated: async (nodeId) => { createdReceipts.push(await createdNodeReceipt(canvas, nodeId, item.path, workspace)); },
      });
      if (!placed) {
        failures.push(`第 ${index + 1} 个产物未创建节点`);
        createdNodes.push({
          ...(singleTaskId ? { taskId: singleTaskId } : {}),
          batchIndex: 0, path: item.path, mode: "created", stage: "notWritten", disposition: "notWritten", error: "未创建节点",
        });
        continue;
      }
      const nodeId = placed.nodeId;
      createdNodes.push({
        nodeId, path: item.path, ...(singleTaskId ? { taskId: singleTaskId } : {}), mode: "created", batchIndex: 0,
        ...(placed.version !== undefined ? { version: placed.version } : {}),
        ...(placed.revision ? { revision: placed.revision } : {}),
        ...(placed.duplicate ? { duplicate: true } : {}),
        stage: "applied", disposition: "applied",
      });
      if (composed) mergeNodeIds.push(nodeId);
      else if (generatorKind) generationNodeIds.push(nodeId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failure = placementFailureStatus(error);
      failures.push(`第 ${index + 1} 个产物：${message}`);
      createdNodes.push({
        ...(singleTaskId ? { taskId: singleTaskId } : {}),
        batchIndex: 0, path: item.path, mode: "created", ...failure, error: message,
      });
    }
  }
  const textConnections = textId && name === "generateVideo"
    ? generationNodeIds.map(target => ({ source: textId, sourceHandle: "text", target, targetHandle: "in" })) : [];
  let connectError: string | undefined;
  try {
    if (textConnections.length) {
      await canvas.call({ name: "connectNodes", args: { connections: textConnections } }, timeout);
    }
    if (generationNodeIds.length && matched.length) {
      // ACT: 生成类产物按本次真实 matched 输入补 flow 边（首帧/人物/场景/道具）；画布不能缺来源连线。
      await canvas.call({
        name: "connectNodes",
        args: { connections: generationNodeIds.flatMap(target => matched.map(source => ({ source: source.nodeId, sourceHandle: source.handle, target, targetHandle: "in" }))) },
      }, timeout);
    }
    if (mergeNodeIds.length && matched.length) {
      // ACT: 合成工具的片段来源画 derived 边（虚线、不进入生成输入）。
      await canvas.call({
        name: "connectNodes",
        args: { connections: mergeNodeIds.flatMap(target => matched.map(source => ({ source: source.nodeId, sourceHandle: source.handle, target, targetHandle: "in", kind: "derived" as const }))) },
      }, timeout);
    }
  } catch (error) {
    const message = connectError = error instanceof Error ? error.message : String(error);
    failures.push(`产物已写入，但输入来源连线未补齐：${message}`);
    (call.result.content ??= []).push({ type: "text", text: `产物已写入画布，但输入来源连线未补齐：${message}。版本与产物仍保留，请核对连线后无需重新生成。` });
  }
  if (connectError) {
    for (const node of createdNodes) {
      if (node.stage === "applied") { node.stage = "connectFailed"; node.error = connectError; }
    }
  }
  recordMediaPlacement(call, createdNodes, generatorKind ? "生成节点" : items.every(item => item.mediaType === "video") ? "视频节点" : "媒体节点");
  await focusPlacedNodes(canvas, [...generationNodeIds, ...mergeNodeIds], timeout);
}

async function placeBatchMedia(canvas: CanvasContext, call: MediaToolResult, timeout: AbortSignal, failures: string[], workspace?: string, createdReceipts: PlacementNodeReceipt[] = []) {
  const args = mediaParams(call.args);
  const results = batchResults(call.result.details);
  if (!results.length) {
    const record = call.result.details && typeof call.result.details === "object" && !Array.isArray(call.result.details)
      ? call.result.details as { blocked?: unknown } : {};
    if (record.blocked === true) return;
    const detail = attachPlacementError(call, "批量生成已成功，但结果里没有任何可落点的条目，未应用回画布");
    console.warn(`[画布落节点] ${call.toolCall.name} 未返回可落点产物：taskId=${detail.taskId ?? "未知"} error=${detail.message}`);
    (call.result.content ??= []).push({ type: "text", text: "批量生成已成功，但没有可落点的产物，未应用回画布、未创建画布节点；未重新提交供应商。" });
    return;
  }
  // ACT: 每条路线只使用它自己那份 prepared.request；缺失快照时宁可跳过，也不回退到原始 requests。
  // ACT: 批量只为缺证行查找来源；已有提交快照覆盖的路径不再触发全画布扫描。
  const rowPaths = new Map<object, string[]>();
  const missingSourcePaths = new Set<string>();
  for (const result of results) {
    if (result.error || result.pending || !result.media.length || !Object.keys(result.request).length) continue;
    const paths = collectArgPaths(result.request);
    rowPaths.set(result, paths);
    const recorded = recordedReferenceSources(result.request);
    for (const path of paths) {
      const key = sourcePathKey(path);
      if (!recorded.has(key)) missingSourcePaths.add(key);
    }
  }
  const scanned = missingSourcePaths.size ? await referenceSources(canvas, timeout, true, missingSourcePaths) : new Map<string, ReferenceSource[]>();
  const startY = await nextPlacementY(canvas, timeout);
  const total = results.length;
  let column = 0;
  const placementNodes: MediaPlacementNode[] = [];
  try {
  for (const result of results) {
    // ACT: 条目自身供应商错误已在工具文本中返回，不能改写成落点错误；成功条目缺媒体才记落点问题。
    if (result.error) continue;
    if (result.pending) {
      placementNodes.push({
        ...(result.taskId ? { taskId: result.taskId } : {}),
        batchIndex: result.index,
        ...(typeof result.request.targetNodeId === "string" && result.request.targetNodeId ? { nodeId: result.request.targetNodeId } : {}),
        mode: typeof result.request.targetNodeId === "string" && result.request.targetNodeId ? "writeBack" : "created",
        stage: "pending", disposition: "notExecuted",
      });
      continue;
    }
    if (!result.media.length) {
      failures.push(`第 ${result.index + 1} 条生成已成功但没有可落点产物`);
      placementNodes.push({
        ...(result.taskId ? { taskId: result.taskId } : {}),
        batchIndex: result.index, mode: "created", stage: "notExecuted", disposition: "notExecuted",
        error: "生成已成功但没有可落点产物",
      });
      continue;
    }
    try {
    const request = result.request;
    if (!Object.keys(request).length) {
      failures.push(`第 ${result.index + 1} 条缺少真实提交快照，已跳过落点`);
      placementNodes.push({
        ...(result.taskId ? { taskId: result.taskId } : {}),
        batchIndex: result.index, mode: "created", stage: "notExecuted", disposition: "notExecuted",
        error: "缺少真实提交快照",
      });
      continue;
    }
    const storedRequest = result.taskId && typeof request.taskId !== "string" ? { ...request, taskId: result.taskId } : request;
    const prompt = mediaPrompt(request);
    const sourceMatch = matchReferenceSources(rowPaths.get(result) ?? [], recordedReferenceSources(request), scanned);
    if (sourceMatch.ambiguous.length) {
      const message = sourceAmbiguityMessage(sourceMatch.ambiguous);
      failures.push(`第 ${result.index + 1} 条：${message}`);
      const target = typeof request.targetNodeId === "string" && request.targetNodeId.trim() ? request.targetNodeId.trim() : undefined;
      for (const item of result.media) {
        placementNodes.push({
          ...(result.taskId ? { taskId: result.taskId } : {}),
          batchIndex: result.index, ...(target ? { nodeId: target } : {}), path: item.path,
          mode: target ? "writeBack" : "created",
          stage: "reconcileRequired", disposition: "reconcileRequired", error: message,
        });
      }
      continue;
    }
    const matched = sourceMatch.sources;
    const mediaType = args.mediaType === "image" || args.mediaType === "video" || args.mediaType === "audio"
      ? args.mediaType
      : result.media[0]?.mediaType ?? "video";
    const role = mediaType === "video" ? "segmentVideo" : mediaType;
    const targetNodeId = request.targetNodeId;
    let targetGenerationNode: Awaited<ReturnType<typeof findGenerationNode>> | undefined;
    if (typeof targetNodeId === "string" && targetNodeId.trim()) {
      try {
        targetGenerationNode = await findGenerationNode(canvas, targetNodeId.trim(), mediaType, timeout);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const item of result.media) {
          placementNodes.push({
            ...(result.taskId ? { taskId: result.taskId } : {}),
            batchIndex: result.index, nodeId: targetNodeId.trim(), path: item.path, mode: "writeBack",
            stage: "notWritten", disposition: "notWritten", error: message,
          });
        }
        throw error;
      }
    }
    const requestedShotId = request.shotId;
    const labelInfo = { title: request.title, shotNumber: request.shotNumber };
    // ACT: 与单条路径一致：批次没显式给 shotId 时回退目标生成节点的 shotId，避免同镜生成丢血缘。
    const shotId = typeof requestedShotId === "string" && requestedShotId.trim()
      ? requestedShotId.trim()
      : result.media.find(item => item.shotId)?.shotId ?? targetGenerationNode?.shotId;
    if (targetGenerationNode) {
      if (!await targetBaselineStillCurrent(canvas, targetGenerationNode.id, request.targetBaseline, timeout, workspace).catch(() => false)) {
        const message = `第 ${result.index + 1} 条的目标节点 ${targetGenerationNode.id} 在生成期间已有更新或原版本无法确认；产物已保留，没有自动写回或覆盖节点。`;
        for (const item of result.media) {
          placementNodes.push({
            ...(result.taskId ? { taskId: result.taskId } : {}),
            batchIndex: result.index, nodeId: targetGenerationNode.id, path: item.path, mode: "writeBack",
            stage: "notWritten", disposition: "notWritten", error: message,
          });
        }
        (call.result.content ??= []).push({ type: "text", text: message });
        continue;
      }
      const incomingKeys = await incomingEdgeKeys(canvas, targetGenerationNode.id, timeout).catch(() => []);
      let connectError: string | undefined;
      try { await connectMissingInputs(canvas, targetGenerationNode.id, matched, incomingKeys, timeout); }
      catch (error) {
        connectError = error instanceof Error ? error.message : String(error);
        failures.push(`第 ${result.index + 1} 条目标节点输入连线未补齐：${connectError}`);
      }
      const finalIncomingKeys = await incomingEdgeKeys(canvas, targetGenerationNode.id, timeout).catch(() => incomingKeys);
      for (const [offset, item] of result.media.entries()) {
        try {
          const applied = await applyMediaNodeResult(canvas, timeout, targetGenerationNode.id, item, prompt, storedRequest, matched, shotId, call.toolCall.name, role, undefined, submittedReferenceKeys(storedRequest, matched, finalIncomingKeys));
          const placed: MediaPlacementNode = {
            nodeId: targetGenerationNode.id, path: item.path, ...(result.taskId ? { taskId: result.taskId } : {}), mode: "writeBack",
            batchIndex: result.index, ...(applied.version !== undefined ? { version: applied.version } : {}),
            ...(applied.revision ? { revision: applied.revision } : {}),
            ...(applied.duplicate ? { duplicate: true } : {}),
            stage: "applied", disposition: "applied",
          };
          const rowTaskId = result.taskId?.trim() || (typeof storedRequest.taskId === "string" ? storedRequest.taskId.trim() : "");
          const expectation: PlacementEvidenceExpectation = { ...(applied.version !== undefined ? { version: applied.version } : {}), ...(rowTaskId ? { taskId: rowTaskId } : {}), ...(shotId ? { shotId } : {}), sources: matched };
          if (applied.duplicate) {
            // ACT: 目标节点已有同路径输出时，先核对那一版是否本任务、当前 active 且来源一致，不能直接当成已应用。
            const verified = await verifyDuplicateTargetPlacement(canvas, timeout, targetGenerationNode.id, item, expectation);
            if (!verified.ok) {
              placementNodes.push({
                ...(result.taskId ? { taskId: result.taskId } : {}),
                batchIndex: result.index, nodeId: targetGenerationNode.id, path: item.path, mode: "writeBack",
                stage: verified.stage, disposition: verified.stage, error: verified.message,
              });
              failures.push(`第 ${result.index + 1} 条第 ${offset + 1} 个产物：${verified.message}`);
              continue;
            }
            placementNodes.push(placed);
          } else {
            placementNodes.push(placed);
            try { await readBackPlacedMedia(canvas, timeout, targetGenerationNode.id, item, expectation); }
            catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              placed.stage = "readBackWarning";
              placed.error = message;
              failures.push(`第 ${result.index + 1} 条第 ${offset + 1} 个产物已写入，但回读确认失败：${message}`);
            }
          }
          if (connectError && placed.stage === "applied") { placed.stage = "connectFailed"; placed.error = connectError; }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failure = placementFailureStatus(error);
          failures.push(`第 ${result.index + 1} 条第 ${offset + 1} 个产物写回目标节点：${message}`);
          placementNodes.push({
            ...(result.taskId ? { taskId: result.taskId } : {}),
            batchIndex: result.index, nodeId: targetGenerationNode.id, path: item.path, mode: "writeBack",
            ...failure, error: message,
          });
        }
      }
      // ACT: 与单条路径一致：写回完成后再做只读核对，不阻断、不改边。
      const wiringNotice = await shotWiringNotice(canvas, targetGenerationNode.id, shotId, AbortSignal.any([timeout, AbortSignal.timeout(2500)])).catch(() => undefined);
      if (wiringNotice) (call.result.content ??= []).push({ type: "text", text: wiringNotice });
      await focusPlacedNodes(canvas, [targetGenerationNode.id], timeout);
      continue;
    }
    const flowNodeIds: string[] = [];
    for (const [offset, item] of result.media.entries()) {
      try {
        const placed = await placeMediaNode(canvas, timeout, {
          media: item,
          position: { x: snap16(gridStartX + column * gridStepX), y: startY },
          label: mediaLabel(mediaType === "video" ? "视频" : mediaType === "audio" ? "音频" : "图片", result.index, total, labelInfo),
          prompt,
          params: storedRequest,
          tool: call.toolCall.name,
          role,
          sources: matched,
          provenanceSources: matched,
          shotId,
          generation: mediaType,
          onCreated: async (nodeId) => { createdReceipts.push(await createdNodeReceipt(canvas, nodeId, item.path, workspace)); },
        });
        if (!placed) {
          failures.push(`第 ${result.index + 1} 条第 ${offset + 1} 个产物未创建节点`);
          placementNodes.push({
            ...(result.taskId ? { taskId: result.taskId } : {}),
            batchIndex: result.index, path: item.path, mode: "created",
            stage: "notWritten", disposition: "notWritten", error: "未创建节点",
          });
          continue;
        }
        const nodeId = placed.nodeId;
        placementNodes.push({
          nodeId, path: item.path, ...(result.taskId ? { taskId: result.taskId } : {}), mode: "created", batchIndex: result.index,
          ...(placed.version !== undefined ? { version: placed.version } : {}),
          ...(placed.revision ? { revision: placed.revision } : {}),
          ...(placed.duplicate ? { duplicate: true } : {}),
          stage: "applied", disposition: "applied",
        });
        column += 1;
        if (mediaType === "video" || mediaType === "image") flowNodeIds.push(nodeId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failure = placementFailureStatus(error);
        failures.push(`第 ${result.index + 1} 条第 ${offset + 1} 个产物：${message}`);
        placementNodes.push({
          ...(result.taskId ? { taskId: result.taskId } : {}),
          batchIndex: result.index, path: item.path, mode: "created",
          ...failure, error: message,
        });
      }
    }
    if (flowNodeIds.length && matched.length) {
      // ACT: 批量的每个生成节点分别连接自己那次请求引用的首帧/参考素材，不把整批素材都连到每个节点。
      try {
        await canvas.call({
          name: "connectNodes",
          args: { connections: flowNodeIds.flatMap(target => matched.map(source => ({ source: source.nodeId, sourceHandle: source.handle, target, targetHandle: "in" }))) },
        }, timeout);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`第 ${result.index + 1} 条产物已写入，但输入来源连线未补齐：${message}`);
        for (const node of placementNodes) {
          if (node.batchIndex === result.index && node.stage === "applied" && node.nodeId && flowNodeIds.includes(node.nodeId)) {
            node.stage = "connectFailed"; node.error = message;
          }
        }
      }
    }
    await focusPlacedNodes(canvas, flowNodeIds, timeout);
    } catch (error) {
      failures.push(`第 ${result.index + 1} 条落点失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  } finally {
    recordMediaPlacement(call, placementNodes, "生成节点");
  }
}

export type ExistingMediaInput = {
  path: string;
  prompt?: string;
  label?: string;
  shotId?: string;
  taskId?: string;
};

export type ExistingMediaPlacementResult = {
  placed: { path: string; nodeId: string; version?: number }[];
  skipped: { path: string; nodeId: string }[];
  failures: string[];
  needsReview: { path: string; nodeIds: string[]; reason: string }[];
};

// ACT: 同一画布的补落点串行执行；并发调用要等前一次完成并重新扫描节点，避免同一路径建出两个节点。
const placementQueues = new Map<string, Promise<unknown>>();

export async function placeExistingMedia(canvas: CanvasContext, inputs: ExistingMediaInput[], signal?: AbortSignal): Promise<ExistingMediaPlacementResult> {
  const queueKey = canvasTargetPath(canvas);
  const previous = placementQueues.get(queueKey) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => placeExistingMediaLocked(canvas, inputs, signal));
  placementQueues.set(queueKey, current);
  try {
    return await current;
  } finally {
    if (placementQueues.get(queueKey) === current) placementQueues.delete(queueKey);
  }
}

type ExistingOutputVerdict = { nodeId: string; verified: boolean; reason?: string };

/**
 * ACT: 补落点命中同路径输出时必须核对任务归属、当前 active 版本、节点输出与来源约束；
 * 只能确认唯一可信节点时才算已应用，不能按扫描首项或任意同路径输出跳过。
 */
function existingOutputVerdict(holder: ReferenceSource, node: PlacementNodeEvidence | undefined, input: { path: string; taskId?: string; shotId?: string }, mediaType: "image" | "video" | "audio"): ExistingOutputVerdict {
  const nodeId = holder.nodeId;
  if (!node || typeof node.id !== "string" || !node.id) return { nodeId, verified: false, reason: "节点已不存在或无法读取" };
  const data = node.data ?? {};
  if (normalizedPlacementPath(data.outputs?.[mediaType]?.value?.url) !== normalizedPlacementPath(input.path)) {
    return { nodeId, verified: false, reason: `同路径不在节点的${mediaType}输出上` };
  }
  const versions = Array.isArray(data.versions) ? data.versions : [];
  if (!versions.length) {
    if (input.taskId) return { nodeId, verified: false, reason: "节点没有版本台账，无法确认任务归属" };
    if (input.shotId) {
      const savedShotId = nodeEvidenceShotId(node);
      if (savedShotId !== input.shotId) {
        return { nodeId, verified: false, reason: savedShotId ? `节点来源镜头为 ${savedShotId}，与本次 ${input.shotId} 不一致` : "节点没有来源镜头，无法确认本次来源" };
      }
    }
    return { nodeId, verified: true };
  }
  const active = versions.find(item => item.state === "active");
  if (!active) return { nodeId, verified: false, reason: "节点当前没有 active 版本" };
  if (normalizedPlacementPath(active.media?.url) !== normalizedPlacementPath(input.path)) {
    return { nodeId, verified: false, reason: "同路径不是节点当前展示的版本" };
  }
  const activeTaskId = versionTaskId(active);
  if (input.taskId && activeTaskId !== input.taskId) {
    return { nodeId, verified: false, reason: activeTaskId ? `当前版本属于任务 ${activeTaskId}，不是本次任务 ${input.taskId}` : "当前版本没有任务身份，无法确认属于本次任务" };
  }
  if (input.shotId) {
    const savedShotId = nodeEvidenceShotId(node, active);
    if (savedShotId !== input.shotId) {
      return { nodeId, verified: false, reason: savedShotId ? `当前版本来源镜头为 ${savedShotId}，与本次 ${input.shotId} 不一致` : "当前版本没有来源镜头，无法确认本次来源" };
    }
  }
  return { nodeId, verified: true };
}

// ACT: 补落点只登记工作区里已经生成好的文件，绝不调用供应商或新建订单；同路径输出经核对属于本任务且为当前版本时才跳过，
// 多候选或来源不符时拒绝猜测并返回需核对，不新增重复节点。每文件预留 2s 画布往返预算，超时/失败返回真实未落点。
async function placeExistingMediaLocked(canvas: CanvasContext, inputs: ExistingMediaInput[], signal?: AbortSignal): Promise<ExistingMediaPlacementResult> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(placementTimeout + inputs.length * 2000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const result: ExistingMediaPlacementResult = { placed: [], skipped: [], failures: [], needsReview: [] };
  const seenPaths = new Set<string>();
  const pending: { input: ExistingMediaInput; path: string; inferred: { mediaType: "image" | "video" | "audio"; mimeType: string } }[] = [];
  for (const input of inputs) {
    const path = sourcePathKey(input.path);
    if (seenPaths.has(path)) {
      result.failures.push(`${input.path}：同一批里重复出现，已跳过`);
      continue;
    }
    seenPaths.add(path);
    const extension = path.split(".").pop()?.toLowerCase() ?? "";
    const inferred = extensionMedia[extension];
    if (!inferred) {
      result.failures.push(`${input.path}：不支持的文件类型`);
      continue;
    }
    pending.push({ input, path, inferred });
  }
  if (!pending.length) return result;
  let sources: Map<string, ReferenceSource[]>;
  let startY: number;
  try {
    sources = await referenceSources(canvas, deadline, false);
    startY = await nextPlacementY(canvas, deadline);
  } catch (error) {
    const message = `读取画布现有节点失败，未落点、未新增节点（${error instanceof Error ? error.message : String(error)}）`;
    for (const item of pending) result.failures.push(`${item.path}：${message}`);
    return result;
  }
  let column = 0;
  for (const { input, path, inferred } of pending) {
    const holders = sources.get(path) ?? [];
    const holderIds = [...new Set(holders.map(holder => holder.nodeId))];
    if (holderIds.length) {
      let nodes: PlacementNodeEvidence[];
      try {
        nodes = await readPlacementNodes(canvas, deadline, holderIds);
      } catch (error) {
        const reason = `读取画布现有输出节点失败，无法确认同路径输出来源；未跳过、未新增节点（${error instanceof Error ? error.message : String(error)}）`;
        result.failures.push(`${input.path}：${reason}`);
        result.needsReview.push({ path, nodeIds: holderIds, reason });
        continue;
      }
      const byId = new Map(nodes.flatMap(node => typeof node.id === "string" ? [[node.id, node] as const] : []));
      const verdicts = holderIds.map(nodeId => existingOutputVerdict(holders.find(holder => holder.nodeId === nodeId)!, byId.get(nodeId), {
        path,
        ...(typeof input.taskId === "string" && input.taskId.trim() ? { taskId: input.taskId.trim() } : {}),
        ...(typeof input.shotId === "string" && input.shotId.trim() ? { shotId: input.shotId.trim() } : {}),
      }, inferred.mediaType));
      const verified = verdicts.filter(verdict => verdict.verified);
      if (verified.length === 1) {
        result.skipped.push({ path, nodeId: verified[0]!.nodeId });
        continue;
      }
      if (verified.length > 1) {
        const reason = `画布已有多个节点输出同一文件（${verified.map(verdict => verdict.nodeId).join("、")}），无法唯一确定原节点；未跳过、未新增节点`;
        result.failures.push(`${input.path}：${reason}，请核对`);
        result.needsReview.push({ path, nodeIds: verified.map(verdict => verdict.nodeId), reason });
        continue;
      }
      const reason = `画布已有同路径输出，但不能确认属于本次任务（${verdicts.map(verdict => `${verdict.nodeId}：${verdict.reason ?? "无法确认"}`).join("；")}）；未跳过、未新增节点，请核对任务、版本与来源`;
      result.failures.push(`${input.path}：${reason}`);
      result.needsReview.push({ path, nodeIds: holderIds, reason });
      continue;
    }
    const label = input.label?.trim() || (input.prompt ? mediaLabel(inferred.mediaType === "video" ? "视频" : inferred.mediaType === "audio" ? "音频" : "图片", 0, 1) : path.split("/").pop() || "已有产物");
    try {
      const placed = await placeMediaNode(canvas, deadline, {
        media: { path, ...inferred },
        position: { x: snap16(gridStartX + column * gridStepX), y: startY },
        label,
        prompt: input.prompt ?? "",
        params: {
          ...(input.prompt ? { prompt: input.prompt } : {}),
          ...(input.shotId ? { shotId: input.shotId } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
        },
        tool: "placeExistingMedia",
        role: inferred.mediaType === "video" ? "segmentVideo" : inferred.mediaType,
        sources: [],
        provenanceSources: [],
        shotId: input.shotId,
      });
      if (!placed) {
        result.failures.push(`${input.path}：未创建节点`);
        continue;
      }
      column += 1;
      try {
        await readBackPlacedMedia(canvas, deadline, placed.nodeId, { path, ...inferred }, {
          nodeKind: "media",
          ...(typeof input.taskId === "string" && input.taskId.trim() ? { taskId: input.taskId.trim() } : {}),
          ...(typeof input.shotId === "string" && input.shotId.trim() ? { shotId: input.shotId.trim() } : {}),
          sources: [],
        });
      } catch (error) {
        const reason = `节点 ${placed.nodeId} 已创建并写入版本，但回读确认失败（${error instanceof Error ? error.message : String(error)}）；未确认已应用，请核对`;
        result.failures.push(`${input.path}：${reason}`);
        result.needsReview.push({ path, nodeIds: [placed.nodeId], reason });
        continue;
      }
      result.placed.push({ path, nodeId: placed.nodeId, ...(placed.version !== undefined ? { version: placed.version } : {}) });
    } catch (error) {
      result.failures.push(`${input.path}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 落点等待超时后的有界自动恢复：只按原任务/原目标/原产物/本次 addNode 回执重新读取补写，
// 不按相似配置推断节点，不在恢复路径新建节点，不重新下单、不覆盖用户内容。
// ---------------------------------------------------------------------------

type PlacementRecoveryRow = {
  label: string;
  batchIndex: number;
  items: TaggedMedia[];
  prompt: string;
  storedParams: Record<string, unknown>;
  taskId?: string;
  targetNodeId?: string;
  requestedShotId?: string;
  matched: ReferenceSource[];
  toolName: string;
  role: string;
  mediaType: "image" | "video" | "audio";
  generation?: "image" | "video" | "audio";
  baseline?: unknown;
};
type PlacementRecoveryOutcome = { nodes: MediaPlacementNode[]; failures: string[]; notes: string[] };
type PlacementNodeReceipt = { nodeId: string; path: string; canvasPath: string; workspace?: string; ownerEpoch?: number; objectEpoch?: number };

function recoveryReconcileNodes(row: PlacementRecoveryRow, items: TaggedMedia[], message: string) {
  const taskId = nonEmptyText(row.taskId);
  return items.map(item => ({
    ...(taskId ? { taskId } : {}),
    batchIndex: row.batchIndex,
    ...(row.targetNodeId ? { nodeId: row.targetNodeId } : {}),
    path: item.path,
    mode: row.targetNodeId ? "writeBack" as const : "created" as const,
    stage: "reconcileRequired" as const,
    disposition: "reconcileRequired" as const,
    error: message,
  }));
}

async function recoverySources(canvas: CanvasContext, request: Record<string, unknown>, signal: AbortSignal) {
  const argPaths = collectArgPaths(request);
  const recorded = recordedReferenceSources(request);
  const missing = new Set(argPaths.map(sourcePathKey).filter(path => !recorded.has(path)));
  const scanned = missing.size ? await referenceSources(canvas, signal, true, missing) : new Map<string, ReferenceSource[]>();
  return matchReferenceSources(argPaths, recorded, scanned);
}

function recoveryShotId(row: PlacementRecoveryRow, targetShotId: string | undefined, sourceFallback: boolean) {
  const requested = nonEmptyText(row.requestedShotId);
  if (requested) return requested;
  const itemShot = row.items.find(item => item.shotId)?.shotId;
  if (itemShot) return itemShot;
  if (targetShotId) return targetShotId;
  if (!sourceFallback) return undefined;
  const sourceShots = [...new Set(row.matched.flatMap(source => source.shotId ? [source.shotId] : []))];
  return sourceShots.length === 1 ? sourceShots[0] : undefined;
}

async function createdNodeReceipt(canvas: CanvasContext, nodeId: string, path: string, workspace?: string): Promise<PlacementNodeReceipt> {
  const canvasPath = canvasTargetPath(canvas);
  const receipt: PlacementNodeReceipt = { nodeId, path, canvasPath, ...(workspace ? { workspace } : {}) };
  if (!workspace) return receipt;
  try {
    const owner = await readBridgeOwnerSnapshot(workspace, { canvasPath, objectIds: [nodeId] });
    receipt.ownerEpoch = owner.ownerEpoch;
    receipt.objectEpoch = owner.objectEpochs?.[nodeId] ?? 0;
  } catch { /* 接管基线缺失时该回执不作为补写依据 */ }
  return receipt;
}

/**
 * ACT: 只有本次 addNode 回执节点本身仍在原画布/工作区、类型一致、未被人工接管且仍为空时，才允许补写一次；
 * 回执节点被删除、替换或已有版本/输出时都不覆盖、不复活，也不在恢复路径另建节点。
 */
async function createdReceiptSafeToWrite(canvas: CanvasContext, row: PlacementRecoveryRow, receipt: PlacementNodeReceipt, node: PlacementNodeEvidence | undefined, workspace: string | undefined) {
  if (!node || node.id !== receipt.nodeId) return { safe: false as const, reason: "本次 addNode 回执节点已不存在" };
  if (!row.generation || node.type !== `remote-${row.generation}GenerationNode`) return { safe: false as const, reason: "本次 addNode 回执节点类型已变化" };
  if (canvasTargetPath(canvas) !== receipt.canvasPath) return { safe: false as const, reason: "当前画布已不是原画布" };
  if (typeof receipt.workspace === "string" || workspace) {
    if (normalizeLateTargetPath(receipt.workspace ?? "") !== normalizeLateTargetPath(workspace ?? "")) return { safe: false as const, reason: "工作区已不是原工作区" };
  }
  if (workspace) {
    if (typeof receipt.ownerEpoch !== "number" || typeof receipt.objectEpoch !== "number") return { safe: false as const, reason: "缺少接管基线，无法确认是否被人工接管" };
    try {
      const current = await readBridgeOwnerSnapshot(workspace, { canvasPath: receipt.canvasPath, objectIds: [receipt.nodeId] });
      if (current.ownerEpoch > receipt.ownerEpoch) return { safe: false as const, reason: "目标已被人工接管" };
      if ((current.objectEpochs?.[receipt.nodeId] ?? 0) > receipt.objectEpoch) return { safe: false as const, reason: "目标对象已被人工接管" };
    } catch { return { safe: false as const, reason: "无法读取接管状态" }; }
  }
  const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
  const hasOutput = Object.values(node.data?.outputs ?? {}).some(output => normalizedPlacementPath(output?.value?.url));
  if (versions.length || hasOutput) return { safe: false as const, reason: "本次 addNode 回执节点已有其它版本或输出" };
  return { safe: true as const };
}

/**
 * ACT: 自动补写前核对目标自提交以来只发生了本次任务自己的版本变化；用户/其他任务新版本、人工接管、
 * 画布/工作区/节点类型变化、缺基线且目标非空时都不得写。
 */
async function recoveryTargetSafeToWrite(canvas: CanvasContext, row: PlacementRecoveryRow, targetNodeId: string, taskId: string, node: PlacementNodeEvidence, workspace: string | undefined, signal: AbortSignal) {
  const baseline = row.baseline;
  const versions = Array.isArray(node.data?.versions) ? node.data.versions : [];
  const hasOutput = Object.values(node.data?.outputs ?? {}).some(output => normalizedPlacementPath(output?.value?.url));
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) {
    if (!versions.length && !hasOutput) return { safe: true as const };
    return { safe: false as const, reason: "缺少提交时目标基线，无法确认不会覆盖已有内容" };
  }
  const expected = baseline as {
    workspace?: unknown; canvasId?: unknown; nodeId?: unknown; nodeType?: unknown;
    maxVersion?: unknown; outputPath?: unknown; ownerEpoch?: unknown; objectEpoch?: unknown; activeTaskId?: unknown;
  };
  const canvasPath = canvasTargetPath(canvas);
  if (expected.canvasId !== undefined && normalizeLateTargetPath(expected.canvasId) !== normalizeLateTargetPath(canvasPath)) return { safe: false as const, reason: "目标画布已不是提交时的画布" };
  if (expected.nodeId !== undefined && expected.nodeId !== targetNodeId) return { safe: false as const, reason: "目标节点与提交时记录不一致" };
  if (typeof expected.workspace === "string" && workspace && normalizeLateTargetPath(expected.workspace) !== normalizeLateTargetPath(workspace)) return { safe: false as const, reason: "工作区已不是提交时的工作区" };
  if (typeof expected.nodeType === "string" && expected.nodeType && node.type !== expected.nodeType) return { safe: false as const, reason: "目标节点类型已变化" };
  if (workspace && (typeof expected.ownerEpoch === "number" || typeof expected.objectEpoch === "number")) {
    try {
      const current = await readBridgeOwnerSnapshot(workspace, { canvasPath, objectIds: [targetNodeId] });
      if (typeof expected.ownerEpoch === "number" && current.ownerEpoch > expected.ownerEpoch) return { safe: false as const, reason: "目标已被人工接管" };
      if (typeof expected.objectEpoch === "number" && (current.objectEpochs?.[targetNodeId] ?? 0) > expected.objectEpoch) return { safe: false as const, reason: "目标对象已被人工接管" };
    } catch { return { safe: false as const, reason: "无法读取接管状态" }; }
  }
  const baselineMax = typeof expected.maxVersion === "number" ? expected.maxVersion : 0;
  const added = versions.filter(version => typeof version.version === "number" && version.version > baselineMax);
  if (added.length) {
    if (!taskId) return { safe: false as const, reason: "缺少任务标识，无法确认新增版本归属" };
    if (added.some(version => versionTaskId(version) !== taskId)) return { safe: false as const, reason: "目标节点已有其他任务或用户的新版本" };
    if (added.some(version => !row.items.some(item => normalizedPlacementPath(item.path) === normalizedPlacementPath(version.media?.url)))) {
      return { safe: false as const, reason: "目标节点的新版本不是本次产物" };
    }
    const active = versions.find(version => version.state === "active");
    if (!active || versionTaskId(active) !== taskId) return { safe: false as const, reason: "目标节点当前版本不是本任务写入" };
    return { safe: true as const };
  }
  const current = await targetBaselineStillCurrent(canvas, targetNodeId, baseline, signal, workspace).catch(() => false);
  if (current) return { safe: true as const };
  return { safe: false as const, reason: "目标节点在等待期间已有更新或原状态无法确认" };
}

async function recoverTargetRow(canvas: CanvasContext, row: PlacementRecoveryRow, signal: AbortSignal, workspace?: string, sourceFallback = true): Promise<PlacementRecoveryOutcome> {
  const nodes: MediaPlacementNode[] = [];
  const failures: string[] = [];
  const notes: string[] = [];
  const tag = (text: string) => `${row.label}${text}`;
  const taskId = nonEmptyText(row.taskId);
  const targetNodeId = nonEmptyText(row.targetNodeId);
  const reconcile = (items: TaggedMedia[], message: string) => {
    nodes.push(...recoveryReconcileNodes(row, items, message));
    failures.push(tag(message));
  };
  if (!taskId) {
    reconcile(row.items, "自动补落未执行：缺少任务标识，无法确认原任务归属；未写入节点、未新建节点，未重新生成");
    return { nodes, failures, notes };
  }
  let target: Awaited<ReturnType<typeof findGenerationNode>>;
  try {
    target = await findGenerationNode(canvas, targetNodeId, row.mediaType, signal);
  } catch (error) {
    reconcile(row.items, `自动补落未执行：${error instanceof Error ? error.message : String(error)}`);
    return { nodes, failures, notes };
  }
  const shotId = recoveryShotId(row, target.shotId, sourceFallback);
  // ACT: 保留提交时的目标镜头归属校验，不把其它镜头的目标节点当作可写回目标。
  if (row.requestedShotId && target.shotId && target.shotId !== nonEmptyText(row.requestedShotId)) {
    reconcile(row.items, `自动补落未执行：目标生成节点 ${target.id} 已属于镜头 ${target.shotId}，与本次镜头 ${nonEmptyText(row.requestedShotId)} 不一致`);
    return { nodes, failures, notes };
  }
  let targetNode: PlacementNodeEvidence | undefined;
  try {
    targetNode = (await readPlacementNodes(canvas, signal, [target.id])).find(node => node.id === target.id);
  } catch (error) {
    reconcile(row.items, `自动补落未执行：重读目标节点失败（${error instanceof Error ? error.message : String(error)}）`);
    return { nodes, failures, notes };
  }
  if (!targetNode) {
    reconcile(row.items, `自动补落未执行：目标节点 ${target.id} 已不存在，未写入其它节点`);
    return { nodes, failures, notes };
  }
  const expectationBase: PlacementEvidenceExpectation = { ...(shotId ? { shotId } : {}), sources: row.matched };
  const pending: TaggedMedia[] = [];
  for (const item of row.items) {
    const verdict = verifyPlacedNodeVersion(targetNode, item, { ...expectationBase, taskId });
    if (verdict.ok) {
      nodes.push({
        nodeId: target.id, path: item.path, taskId, mode: "writeBack", batchIndex: row.batchIndex,
        ...(verdict.version !== undefined ? { version: verdict.version } : {}), duplicate: true, stage: "applied", disposition: "applied",
      });
      notes.push(`落点首次等待超时；自动重读核对：节点 ${target.id} 当前已是本次产物 ${item.path}${verdict.version !== undefined ? `（v${verdict.version}）` : ""}，未重复写入`);
    } else {
      pending.push(item);
    }
  }
  if (!pending.length) return { nodes, failures, notes };
  let safety: { safe: true } | { safe: false; reason: string };
  try {
    safety = await recoveryTargetSafeToWrite(canvas, row, target.id, taskId, targetNode, workspace, signal);
  } catch (error) {
    safety = { safe: false, reason: `无法核对目标基线（${error instanceof Error ? error.message : String(error)}）` };
  }
  if (!safety.safe) {
    reconcile(pending, `落点首次等待超时；自动重读核对后未补写：${safety.reason}，未覆盖当前版本；原产物保留，未重新生成`);
    return { nodes, failures, notes };
  }
  let incomingKeys: string[] = [];
  try {
    incomingKeys = await incomingEdgeKeys(canvas, target.id, signal).catch(() => []);
    try { await connectMissingInputs(canvas, target.id, row.matched, incomingKeys, signal); } catch { /* 连线不影响原产物落点本身 */ }
  } catch { /* 读取入边失败时按现有顺序补写 */ }
  const finalIncomingKeys = await incomingEdgeKeys(canvas, target.id, signal).catch(() => incomingKeys);
  const referenceOrder = submittedReferenceKeys(row.storedParams, row.matched, finalIncomingKeys);
  for (const item of pending) {
    if (signal.aborted) {
      reconcile([item], "自动补落等待超时，未继续补写；原产物保留，未重新生成");
      continue;
    }
    try {
      const applied = await applyMediaNodeResult(canvas, signal, target.id, item, row.prompt, row.storedParams, row.matched, shotId, row.toolName, row.role, undefined, referenceOrder);
      const expectation: PlacementEvidenceExpectation = {
        ...(applied.version !== undefined ? { version: applied.version } : {}), taskId, ...(shotId ? { shotId } : {}), sources: row.matched,
      };
      if (applied.duplicate) {
        const verified = await verifyDuplicateTargetPlacement(canvas, signal, target.id, item, expectation);
        if (!verified.ok) {
          reconcile([item], `自动重读未确认补写：${verified.message}；未覆盖当前版本`);
          continue;
        }
        nodes.push({
          nodeId: target.id, path: item.path, taskId, mode: "writeBack", batchIndex: row.batchIndex,
          ...(applied.version !== undefined ? { version: applied.version } : {}), ...(applied.revision ? { revision: applied.revision } : {}),
          duplicate: true, stage: "applied", disposition: "applied",
        });
        notes.push(`落点首次等待超时；自动重读核对：节点 ${target.id} 的同任务同产物已存在（${item.path}），未重复写入`);
        continue;
      }
      let readBackWarning: string | undefined;
      try {
        await readBackPlacedMedia(canvas, signal, target.id, item, expectation);
      } catch (error) {
        // ACT: 写入已成功、只是回读失败：保留真实已应用的版本并记警告，不能当成未写入再补写一次。
        readBackWarning = error instanceof Error ? error.message : String(error);
      }
      nodes.push({
        nodeId: target.id, path: item.path, taskId, mode: "writeBack", batchIndex: row.batchIndex,
        ...(applied.version !== undefined ? { version: applied.version } : {}), ...(applied.revision ? { revision: applied.revision } : {}),
        stage: readBackWarning ? "readBackWarning" : "applied", disposition: "applied",
        ...(readBackWarning ? { error: `自动补写后回读警告（${readBackWarning}）；已写入，原产物保留，未重新生成` } : {}),
      });
      if (readBackWarning) failures.push(tag(`自动补写已写入，但回读确认失败：${readBackWarning}；未重新生成`));
      notes.push(`落点首次等待超时；已按原任务与来源把 ${item.path} 自动补写到目标节点 ${target.id}${applied.version !== undefined ? `（v${applied.version}）` : ""}${readBackWarning ? "，回读有警告" : ""}，未重新生成或重新提交供应商`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failure = placementFailureStatus(error);
      const stage = signal.aborted ? "reconcileRequired" : failure.stage;
      const disposition = signal.aborted ? "reconcileRequired" : failure.disposition;
      nodes.push({
        ...(taskId ? { taskId } : {}), batchIndex: row.batchIndex, nodeId: target.id, path: item.path, mode: "writeBack",
        stage, disposition, error: message,
      });
      failures.push(tag(`自动补写未完成：${message}；未重新生成`));
    }
  }
  return { nodes, failures, notes };
}

async function recoverCreatedRow(canvas: CanvasContext, row: PlacementRecoveryRow, signal: AbortSignal, workspace?: string, receipts: PlacementNodeReceipt[] = []): Promise<PlacementRecoveryOutcome> {
  const nodes: MediaPlacementNode[] = [];
  const failures: string[] = [];
  const notes: string[] = [];
  const tag = (text: string) => `${row.label}${text}`;
  const taskId = nonEmptyText(row.taskId);
  const reconcile = (items: TaggedMedia[], message: string, nodeIds: string[] = []) => {
    for (const item of items) {
      nodes.push({
        ...(taskId ? { taskId } : {}), batchIndex: row.batchIndex, ...(nodeIds[0] ? { nodeId: nodeIds[0] } : {}), path: item.path, mode: "created",
        stage: "reconcileRequired", disposition: "reconcileRequired", error: message,
      });
    }
    failures.push(tag(message));
  };
  if (!taskId) {
    reconcile(row.items, "自动补落未执行：缺少任务标识，无法确认原任务归属；未写入节点、未新建节点，未重新生成");
    return { nodes, failures, notes };
  }
  // ACT: 恢复只认原画布/原工作区；本次 addNode 回执记录的路径与当前不一致时不再扫描或补写。
  const receiptCanvasPaths = [...new Set(receipts.map(receipt => receipt.canvasPath))];
  if (receiptCanvasPaths.length > 1 || (receiptCanvasPaths.length === 1 && receiptCanvasPaths[0] !== canvasTargetPath(canvas))) {
    reconcile(row.items, "自动补落未执行：当前画布已不是原画布；未写入节点、未新建节点，原产物与任务记录保留，未重新生成");
    return { nodes, failures, notes };
  }
  if (workspace && receipts.some(receipt => typeof receipt.workspace === "string" && normalizeLateTargetPath(receipt.workspace) !== normalizeLateTargetPath(workspace))) {
    reconcile(row.items, "自动补落未执行：当前工作区已不是原工作区；未写入节点、未新建节点，原产物与任务记录保留，未重新生成");
    return { nodes, failures, notes };
  }
  const wanted = new Set(row.items.map(item => sourcePathKey(item.path)));
  let scanned: Map<string, ReferenceSource[]>;
  try {
    scanned = await referenceSources(canvas, signal, false, wanted);
  } catch (error) {
    reconcile(row.items, `自动补落未执行：重读画布现有输出失败（${error instanceof Error ? error.message : String(error)}），未写入节点、未新建节点`);
    return { nodes, failures, notes };
  }
  const holderIds = [...new Set([...scanned.values()].flat().map(source => source.nodeId))];
  let evidence: PlacementNodeEvidence[] = [];
  if (holderIds.length) {
    try {
      evidence = await readPlacementNodes(canvas, signal, holderIds);
    } catch (error) {
      reconcile(row.items, `自动补落未执行：读取画布现有输出节点失败（${error instanceof Error ? error.message : String(error)}），未写入节点、未新建节点`);
      return { nodes, failures, notes };
    }
  }
  const byId = new Map(evidence.flatMap(node => typeof node.id === "string" ? [[node.id, node] as const] : []));
  const shotId = recoveryShotId(row, undefined, false);
  const expectationBase: PlacementEvidenceExpectation = {
    ...(shotId ? { shotId } : {}), sources: row.matched, ...(row.generation ? { nodeKind: "generation" as const } : {}),
  };
  const pending: TaggedMedia[] = [];
  for (const item of row.items) {
    if (!row.generation || item.mediaType !== row.generation) {
      reconcile([item], "自动补落未执行：该产物不是生成类节点产物，无法按原任务身份安全核对");
      continue;
    }
    const holders = [...new Set((scanned.get(sourcePathKey(item.path)) ?? []).map(source => source.nodeId))];
    const verified = holders.flatMap(nodeId => {
      const verdict = verifyPlacedNodeVersion(byId.get(nodeId), item, { ...expectationBase, taskId });
      return verdict.ok ? [{ nodeId, verdict }] : [];
    });
    if (verified.length === 1) {
      const found = verified[0]!;
      nodes.push({
        nodeId: found.nodeId, path: item.path, taskId, mode: "created", batchIndex: row.batchIndex,
        ...(found.verdict.version !== undefined ? { version: found.verdict.version } : {}), duplicate: true, stage: "applied", disposition: "applied",
      });
      notes.push(`落点首次等待超时；自动重读核对：画布节点 ${found.nodeId} 当前已是本次产物 ${item.path}${found.verdict.version !== undefined ? `（v${found.verdict.version}）` : ""}，未重复创建或写入`);
    } else if (verified.length > 1) {
      reconcile([item], `自动补落未执行：同路径输出命中多个可信节点（${verified.map(item => item.nodeId).join("、")}），无法唯一确认，未写入、未新建节点`, verified.map(item => item.nodeId));
    } else {
      pending.push(item);
    }
  }
  if (!pending.length) return { nodes, failures, notes };
  const appliedNodeIds: string[] = [];
  for (const item of pending) {
    if (signal.aborted) {
      reconcile([item], "自动补落等待超时，未继续补写；原产物与任务记录保留，未重新生成");
      continue;
    }
    const matches = receipts.filter(receipt => sourcePathKey(receipt.path) === sourcePathKey(item.path));
    if (!matches.length) {
      reconcile([item], "落点首次等待超时；没有本次 addNode 的真实回执，也没有可确认归属的同任务输出；未写入相似节点、未新建节点，原产物与任务记录保留，未重新生成");
      continue;
    }
    if (matches.length > 1) {
      reconcile([item], `落点首次等待超时；本次 addNode 回执不唯一（${matches.map(receipt => receipt.nodeId).join("、")}），无法确认原节点；未写入、未新建节点`, matches.map(receipt => receipt.nodeId));
      continue;
    }
    const receipt = matches[0]!;
    let targetNode: PlacementNodeEvidence | undefined;
    try {
      targetNode = (await readPlacementNodes(canvas, signal, [receipt.nodeId])).find(node => node.id === receipt.nodeId);
    } catch (error) {
      reconcile([item], `自动补落未执行：重读本次 addNode 回执节点失败（${error instanceof Error ? error.message : String(error)}），未写入、未新建节点`, [receipt.nodeId]);
      continue;
    }
    let safety: { safe: true } | { safe: false; reason: string };
    try {
      safety = await createdReceiptSafeToWrite(canvas, row, receipt, targetNode, workspace);
    } catch (error) {
      safety = { safe: false, reason: `无法核对回执节点状态（${error instanceof Error ? error.message : String(error)}）` };
    }
    if (!safety.safe) {
      reconcile([item], `落点首次等待超时；本次 addNode 回执节点不可补写：${safety.reason}，未覆盖当前版本、未新建节点；原产物与任务记录保留，未重新生成`, [receipt.nodeId]);
      continue;
    }
    const referenceOrder = submittedReferenceKeys(row.storedParams, row.matched, sourceReferenceKeys(row.matched));
    try {
      const applied = await applyMediaNodeResult(canvas, signal, receipt.nodeId, item, row.prompt, row.storedParams, row.matched, shotId, row.toolName, row.role, undefined, referenceOrder);
      const expectation: PlacementEvidenceExpectation = {
        ...(applied.version !== undefined ? { version: applied.version } : {}), taskId, ...(shotId ? { shotId } : {}), sources: row.matched, nodeKind: "generation",
      };
      if (applied.duplicate) {
        const verified = await verifyDuplicateTargetPlacement(canvas, signal, receipt.nodeId, item, expectation);
        if (!verified.ok) {
          reconcile([item], `自动重读未确认补写：${verified.message}；未覆盖当前版本、未新建节点`, [receipt.nodeId]);
          continue;
        }
      }
      let readBackWarning: string | undefined;
      if (!applied.duplicate) {
        try {
          await readBackPlacedMedia(canvas, signal, receipt.nodeId, item, expectation);
        } catch (error) {
          // ACT: 写入已成功、只是回读失败：保留真实已应用的版本并记警告，不能当成未写入再补写一次。
          readBackWarning = error instanceof Error ? error.message : String(error);
        }
      }
      appliedNodeIds.push(receipt.nodeId);
      nodes.push({
        nodeId: receipt.nodeId, path: item.path, taskId, mode: "created", batchIndex: row.batchIndex,
        ...(applied.version !== undefined ? { version: applied.version } : {}), ...(applied.revision ? { revision: applied.revision } : {}),
        stage: readBackWarning ? "readBackWarning" : "applied", disposition: "applied",
        ...(readBackWarning ? { error: `自动补写后回读警告（${readBackWarning}）；已写入，原产物与任务记录保留，未新建节点` } : {}),
      });
      if (readBackWarning) failures.push(tag(`自动补写已写入，但回读确认失败：${readBackWarning}；未新建节点，未重新生成`));
      notes.push(`落点首次等待超时；已按本次 addNode 真实回执把 ${item.path} 补写到原生成节点 ${receipt.nodeId}${applied.version !== undefined ? `（v${applied.version}）` : ""}${readBackWarning ? "，回读有警告" : ""}，未重复建节点，未重新生成`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failure = placementFailureStatus(error);
      nodes.push({
        ...(taskId ? { taskId } : {}), batchIndex: row.batchIndex, nodeId: receipt.nodeId, path: item.path, mode: "created",
        stage: signal.aborted ? "reconcileRequired" : failure.stage,
        disposition: signal.aborted ? "reconcileRequired" : failure.disposition,
        error: message,
      });
      failures.push(tag(`自动补写未完成：${message}；未新建节点，未重新生成`));
    }
  }
  if (appliedNodeIds.length && row.matched.length && !signal.aborted) {
    try {
      await canvas.call({
        name: "connectNodes",
        args: { connections: appliedNodeIds.flatMap(target => row.matched.map(source => ({ source: source.nodeId, sourceHandle: source.handle, target, targetHandle: "in" }))) },
      }, signal);
    } catch (error) {
      notes.push(`产物已写入，但来源连线未补齐：${error instanceof Error ? error.message : String(error)}; 版本与产物仍保留`);
    }
  }
  return { nodes, failures, notes };
}

async function recoverSingleAfterTimeout(canvas: CanvasContext, call: MediaToolResult, signal: AbortSignal, workspace?: string, receipts: PlacementNodeReceipt[] = []): Promise<PlacementRecoveryOutcome | undefined> {
  const details = call.result.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  if ((details as { pending?: unknown }).pending === true) return undefined;
  const name = call.toolCall.name;
  const generatorKind = name === "generateVideo" ? "video" as const : name === "generateImage" ? "image" as const : undefined;
  if (!generatorKind) return undefined;
  const items = mediaItems(details);
  if (!items.length) return undefined;
  const preparedRequest = "request" in details ? mediaParams((details as { request?: unknown }).request) : {};
  const params = Object.keys(preparedRequest).length ? preparedRequest : mediaParams(call.args);
  const prompt = mediaPrompt(preparedRequest) || mediaPrompt(call.args);
  const singleTaskId = typeof (details as { taskId?: unknown } | null)?.taskId === "string"
    ? (details as { taskId: string }).taskId
    : typeof preparedRequest.taskId === "string" ? preparedRequest.taskId : undefined;
  const storedParams = singleTaskId && typeof params.taskId !== "string" ? { ...params, taskId: singleTaskId } : params;
  const targetNodeIdRaw = preparedRequest.targetNodeId ?? (call.args as { targetNodeId?: unknown } | null)?.targetNodeId;
  const targetNodeId = typeof targetNodeIdRaw === "string" && targetNodeIdRaw.trim() ? targetNodeIdRaw.trim() : undefined;
  const reconcileAll = (message: string): PlacementRecoveryOutcome => {
    const row: PlacementRecoveryRow = {
      label: "", batchIndex: 0, items, prompt, storedParams, taskId: singleTaskId,
      ...(targetNodeId ? { targetNodeId } : {}), matched: [], toolName: name, role: "", mediaType: generatorKind,
    };
    return { nodes: recoveryReconcileNodes(row, items, message), failures: [message], notes: [] };
  };
  let sourceMatch: ReferenceSourceMatch;
  try {
    sourceMatch = await recoverySources(canvas, mediaParams(Object.keys(preparedRequest).length ? preparedRequest : call.args), signal);
  } catch (error) {
    return reconcileAll(`落点首次等待超时；自动重读来源失败（${error instanceof Error ? error.message : String(error)}），未自动补写，原产物保留，未重新生成`);
  }
  if (sourceMatch.ambiguous.length) {
    return reconcileAll(`落点首次等待超时；自动重读发现${sourceAmbiguityMessage(sourceMatch.ambiguous)}；未自动补写，未重新生成`);
  }
  const requestedRaw = preparedRequest.shotId ?? (call.args as { shotId?: unknown } | null)?.shotId;
  const row: PlacementRecoveryRow = {
    label: "", batchIndex: 0, items, prompt, storedParams, taskId: singleTaskId,
    ...(targetNodeId ? { targetNodeId } : {}),
    ...(typeof requestedRaw === "string" && requestedRaw ? { requestedShotId: requestedRaw } : {}),
    matched: sourceMatch.sources, toolName: name,
    role: name === "generateVideo" ? "segmentVideo" : (items[0]?.mediaType ?? "video"),
    mediaType: generatorKind,
    ...(generatorKind ? { generation: generatorKind } : {}),
    baseline: params.targetBaseline,
  };
  return targetNodeId ? recoverTargetRow(canvas, row, signal, workspace, true) : recoverCreatedRow(canvas, row, signal, workspace, receipts);
}

async function recoverBatchAfterTimeout(canvas: CanvasContext, call: MediaToolResult, signal: AbortSignal, workspace?: string, receipts: PlacementNodeReceipt[] = []): Promise<PlacementRecoveryOutcome | undefined> {
  const args = mediaParams(call.args);
  const results = batchResults(call.result.details);
  if (!results.length) return undefined;
  const nodes: MediaPlacementNode[] = [];
  const failures: string[] = [];
  const notes: string[] = [];
  const rowPaths = new Map<object, string[]>();
  const missingSourcePaths = new Set<string>();
  for (const result of results) {
    if (result.error || result.pending || !result.media.length || !Object.keys(result.request).length) continue;
    const paths = collectArgPaths(result.request);
    rowPaths.set(result, paths);
    const recorded = recordedReferenceSources(result.request);
    for (const path of paths) {
      const key = sourcePathKey(path);
      if (!recorded.has(key)) missingSourcePaths.add(key);
    }
  }
  let scanned: Map<string, ReferenceSource[]>;
  try {
    scanned = missingSourcePaths.size ? await referenceSources(canvas, signal, true, missingSourcePaths) : new Map<string, ReferenceSource[]>();
  } catch (error) {
    const message = `落点首次等待超时；自动重读来源失败（${error instanceof Error ? error.message : String(error)}），未自动补写，原产物保留，未重新生成`;
    for (const result of results) {
      if (result.error || result.pending || !result.media.length) continue;
      const taskId = nonEmptyText(result.taskId) || nonEmptyText(result.request.taskId);
      for (const item of result.media) {
        nodes.push({
          ...(taskId ? { taskId } : {}), batchIndex: result.index,
          ...(typeof result.request.targetNodeId === "string" && result.request.targetNodeId ? { nodeId: result.request.targetNodeId } : {}),
          path: item.path, mode: typeof result.request.targetNodeId === "string" && result.request.targetNodeId ? "writeBack" : "created",
          stage: "reconcileRequired", disposition: "reconcileRequired", error: message,
        });
      }
      failures.push(`第 ${result.index + 1} 条：${message}`);
    }
    return { nodes, failures, notes };
  }
  for (const result of results) {
    if (result.error) continue;
    if (result.pending) {
      nodes.push({
        ...(result.taskId ? { taskId: result.taskId } : {}),
        batchIndex: result.index,
        ...(typeof result.request.targetNodeId === "string" && result.request.targetNodeId ? { nodeId: result.request.targetNodeId } : {}),
        mode: typeof result.request.targetNodeId === "string" && result.request.targetNodeId ? "writeBack" : "created",
        stage: "pending", disposition: "notExecuted",
      });
      continue;
    }
    if (!result.media.length) {
      failures.push(`第 ${result.index + 1} 条生成已成功但没有可落点产物`);
      nodes.push({
        ...(result.taskId ? { taskId: result.taskId } : {}),
        batchIndex: result.index, mode: "created", stage: "notExecuted", disposition: "notExecuted",
        error: "生成已成功但没有可落点产物",
      });
      continue;
    }
    const request = result.request;
    if (!Object.keys(request).length) {
      failures.push(`第 ${result.index + 1} 条缺少真实提交快照，已跳过落点`);
      nodes.push({
        ...(result.taskId ? { taskId: result.taskId } : {}),
        batchIndex: result.index, mode: "created", stage: "notExecuted", disposition: "notExecuted",
        error: "缺少真实提交快照",
      });
      continue;
    }
    const storedRequest = result.taskId && typeof request.taskId !== "string" ? { ...request, taskId: result.taskId } : request;
    const taskId = nonEmptyText(result.taskId) || nonEmptyText(request.taskId);
    const mediaType: "image" | "video" | "audio" = args.mediaType === "image" || args.mediaType === "video" || args.mediaType === "audio"
      ? args.mediaType
      : result.media[0]?.mediaType ?? "video";
    const targetRaw = request.targetNodeId;
    const targetNodeId = typeof targetRaw === "string" && targetRaw.trim() ? targetRaw.trim() : undefined;
    const sourceMatch = matchReferenceSources(rowPaths.get(result) ?? [], recordedReferenceSources(request), scanned);
    if (sourceMatch.ambiguous.length) {
      const message = `落点首次等待超时；自动重读发现${sourceAmbiguityMessage(sourceMatch.ambiguous)}；未自动补写，未重新生成`;
      failures.push(`第 ${result.index + 1} 条：${message}`);
      for (const item of result.media) {
        nodes.push({
          ...(taskId ? { taskId } : {}), batchIndex: result.index, ...(targetNodeId ? { nodeId: targetNodeId } : {}), path: item.path,
          mode: targetNodeId ? "writeBack" : "created", stage: "reconcileRequired", disposition: "reconcileRequired", error: message,
        });
      }
      continue;
    }
    const row: PlacementRecoveryRow = {
      label: `第 ${result.index + 1} 条：`, batchIndex: result.index, items: result.media, prompt: mediaPrompt(request),
      storedParams: storedRequest, ...(taskId ? { taskId } : {}), ...(targetNodeId ? { targetNodeId } : {}),
      ...(typeof request.shotId === "string" && request.shotId ? { requestedShotId: request.shotId } : {}),
      matched: sourceMatch.sources, toolName: call.toolCall.name,
      role: mediaType === "video" ? "segmentVideo" : mediaType,
      mediaType, generation: mediaType,
      baseline: request.targetBaseline,
    };
    let outcome: PlacementRecoveryOutcome;
    try {
      outcome = targetNodeId ? await recoverTargetRow(canvas, row, signal, workspace, false) : await recoverCreatedRow(canvas, row, signal, workspace, receipts);
    } catch (error) {
      const message = `自动补落未完成：${error instanceof Error ? error.message : String(error)}；未重新生成`;
      outcome = { nodes: recoveryReconcileNodes(row, result.media, message), failures: [`第 ${result.index + 1} 条：${message}`], notes: [] };
    }
    nodes.push(...outcome.nodes);
    failures.push(...outcome.failures);
    notes.push(...outcome.notes);
  }
  return { nodes, failures, notes };
}

/**
 * ACT: 落点等待第一次超时后按原任务/原目标/原产物/本次 addNode 回执做一次有界重读与补写；不调用供应商、不新建订单。
 * 只有目标仍是提交时状态或只多了本次任务自己的版本时才补写；用户新版本、接管、身份不明都保留待核对事实。
 * 恢复路径不按相似配置认领空节点，也不新建节点。
 */
export async function recoverTimedOutPlacement(canvas: CanvasContext, call: MediaToolResult, workspace?: string, recoveryTimeoutMs = placementRecoveryTimeout, receipts: PlacementNodeReceipt[] = []): Promise<PlacementRecoveryOutcome | undefined> {
  const name = call.toolCall.name;
  if (name !== "generateImage" && name !== "generateVideo" && name !== "generateMediaBatch") return undefined;
  const signal = AbortSignal.timeout(recoveryTimeoutMs > 0 ? recoveryTimeoutMs : placementRecoveryTimeout);
  try {
    return name === "generateMediaBatch"
      ? await recoverBatchAfterTimeout(canvas, call, signal, workspace, receipts)
      : await recoverSingleAfterTimeout(canvas, call, signal, workspace, receipts);
  } catch (error) {
    console.warn(`[画布落节点] 落点超时后的自动补落核对未完成：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

async function nextPlacementY(canvas: CanvasContext, signal: AbortSignal) {
  const ids = (await findAllCanvasNodes(canvas, signal)).map(node => node.id);
  if (!ids.length) return gridStartY;
  let maxY = 0;
  for (let index = 0; index < ids.length; index += 20) {
    let cursor: string | undefined;
    do {
      const detail = await canvas.call({ name: "getCanvasNodes", args: { nodeIds: ids.slice(index, index + 20), fields: ["position"], ...(cursor ? { cursor } : {}) } }, signal) as { nodes?: { position?: { y?: unknown } }[]; hasMore?: boolean; nextCursor?: string | null };
      for (const node of detail.nodes ?? []) {
        const y = node.position?.y;
        if (typeof y === "number" && y > maxY) maxY = y;
      }
      cursor = detail.hasMore && detail.nextCursor ? detail.nextCursor : undefined;
    } while (cursor);
  }
  return snap16(maxY + gridGapY);
}
