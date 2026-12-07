import type { CanvasContext, GeneratedMedia } from "@easyvideogen/tools-scaffold/runtime";

type MediaToolResult = {
  toolCall: { id: string; name: string };
  args: unknown;
  result: { details?: unknown; content?: unknown[] };
  isError?: boolean;
};
type TaggedMedia = GeneratedMedia & { shotId?: string };

const mediaToolNames = new Set(["generateImage", "generateVideo", "ffmpeg", "videoComposer"]);
const gridStartX = 40;
const gridStartY = 40;
const gridStepX = 480;
const gridGapY = 480;
const placementTimeout = 10000;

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
  const source = details && typeof details === "object" && !Array.isArray(details) && Array.isArray((details as { media?: unknown }).media)
    ? (details as { media: unknown[] }).media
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
    for (const item of Object.values(value)) collectArgPaths(item, paths, depth + 1);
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
async function enrichReferenceSources(canvas: CanvasContext, sources: Map<string, ReferenceSource>, signal: AbortSignal) {
  const nodeIds = [...new Set([...sources.values()].map(source => source.nodeId))];
  for (const nodeId of nodeIds) {
    const nodeSources = [...sources.values()].filter(source => source.nodeId === nodeId);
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

// ACT: 反查只做归一化去前导斜杠后的精确匹配，匹配不上的路径直接放弃，不阻断落点。
async function referenceSources(canvas: CanvasContext, signal: AbortSignal, includeSourceMeta = true) {
  const sources = new Map<string, ReferenceSource>();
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
            const key = url.replace(/^\//, "");
            const shotId = node.data?.provenance?.shotId;
            if (!sources.has(key)) sources.set(key, { nodeId: node.id, handle, url, ...(typeof shotId === "string" && shotId ? { shotId } : {}) });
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

function matchSources(argPaths: string[], sources: Map<string, ReferenceSource>) {
  const seen = new Set<string>();
  const matched: ReferenceSource[] = [];
  for (const path of argPaths) {
    const source = sources.get(path.replace(/^\//, ""));
    if (!source) continue;
    const key = `${source.nodeId}:${source.handle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(source);
  }
  return matched;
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
    video: ["duration", "resolution", "ratio", "generateAudio", "other"],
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
    if (error instanceof Error && error.message.includes("节点不存在")) throw new Error(`目标生成节点 ${nodeId} 已不存在，产物已保留但未写入画布；请在任务中心恢复或重新指定节点`);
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

// ACT: 批量工具逐条落点；Prompt/模型/首帧只认服务端回传的真实提交快照，不再从原始 args.requests 重建。
// ACT: 失败条目保留真实的 error，不把供应商错误改写成“落点失败”；成功条目缺媒体才记落点问题。
function batchResults(details: unknown) {
  const results = (details as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return [];
  const items: { index: number; media: TaggedMedia[]; request: Record<string, unknown>; error?: string; raw: unknown }[] = [];
  for (const result of results) {
    if (typeof result !== "object" || result === null) continue;
    const record = result as { index?: unknown; media?: unknown; request?: unknown; error?: unknown };
    if (typeof record.index !== "number" || !Number.isInteger(record.index) || record.index < 0) continue;
    items.push({
      index: record.index,
      media: mediaItems(record.media),
      request: mediaParams(record.request),
      ...(typeof record.error === "string" && record.error ? { error: record.error } : {}),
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
};

// ACT: 所有可选字段必须条件展开；z.json() 不接受 undefined，传上去会让 applyResult 整条校验失败。
function applyResultArgs(media: TaggedMedia, prompt: string, params: Record<string, unknown>, provenance: ReturnType<typeof mediaProvenance>, lineage: ReturnType<typeof mediaLineage>, referenceOrder?: string[]) {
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
      ...params,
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

async function placeMediaNode(canvas: CanvasContext, signal: AbortSignal, target: PlacementNode) {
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
  try {
    // ACT: 自动落点主路径也必须按本次提交的 referenceOrder 保存，不能退回参数遍历顺序 [A,B]；
    // 否则 images=[A,B]、referenceOrder=[B,A] 时下一次 {{ref 1}} 会改指 A。
    const referenceOrder = target.generation
      ? target.referenceOrder ?? submittedReferenceKeys(target.params, target.provenanceSources ?? target.sources, sourceReferenceKeys(target.sources))
      : undefined;
    await applyMediaNodeResult(canvas, signal, nodeId, target.media, target.prompt, target.params, target.sources, target.shotId, target.tool, target.role, target.provenanceSources, referenceOrder);
  } catch (error) {
    // ACT: 写回失败不能留下空壳节点；删掉刚建的节点，把错误交给逐条记录，后续产物继续落点。
    await canvas.call({ name: "deleteNodes", args: { nodeIds: [nodeId] } }, signal).catch(() => {});
    throw error;
  }
  return nodeId;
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
) {
  await canvas.call({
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

// ACT: 落节点是生成后的增强动作：整体 10s 预算，失败只记日志、不重试、不阻断工具结果回传。
// 单条或批量中的某一条失败只记录该条；后续产物、后续工具调用继续尝试落点，不再整轮短路。
// ACT: lineage 结构与 @easyvideogen/node-scaffold/lineage 保持一致，server 侧只构造 JSON、不引依赖；
// role 由工具名粗粒度推断（segmentVideo/merge/image/audio），agent 可按画布执行规则自行细化。
export function createCanvasPlacement(canvas: CanvasContext | undefined, userPrompt = "") {
  const placed = new Set<string>();
  const promptText = userPrompt.trim();

  return async function placeGeneratedMedia(call: MediaToolResult, signal?: AbortSignal) {
    if (!canvas || call.isError || placed.has(call.toolCall.id)) return;
    const name = call.toolCall.name;
    const isBatch = name === "generateMediaBatch";
    if (!mediaToolNames.has(name) && !isBatch && name !== "exportTimeline") return;
    const timeout = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(placementTimeout)]);
    const failures: string[] = [];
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
            text: "导出已执行成功，但结果没有可落点的成片 outputPath 或合法视频产物，未应用回画布、未创建成片节点；请到任务中心核对真实产物路径，不要重新导出或重新生成媒体。",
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
            text: `成片已生成并保存为 ${film.path}，但未创建成片节点：本次导出没有任何可恢复的画布来源节点。${missingNote || "请检查时间轴片段的 canvasPath/nodeId。"} 恢复方法：补齐缺失片段的真实 canvasPath/nodeId（或历史版本/输出路径证据）后重新导出；不要重新生成媒体。`,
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
            text: `成片已生成并保存为 ${film.path}，但画布未返回节点 ID，未创建成片节点。${missingNote} 恢复方法：在任务中心核对产物，或重新导出并确认画布可用；不要重新生成媒体。`,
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
          await canvas.call({ name: "deleteNodes", args: { nodeIds: [nodeId] } }, timeout).catch(() => {});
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
      if (isBatch) await placeBatchMedia(canvas, call, timeout, failures);
      else await placeSingleMedia(canvas, call, timeout, failures, promptText);
      placed.add(call.toolCall.id);
      if (failures.length) {
        const message = failures.join("；");
        const detail = attachPlacementError(call, message);
        console.warn(`[画布落节点] ${name} 媒体已生成但应用回画布失败：taskId=${detail.taskId ?? "未知"} path=${detail.path ?? "未知"} error=${message}`);
        (call.result.content ??= []).push({
          type: "text",
          text: `媒体已经生成并保存，但应用回画布失败：${message}。不要重新生成或重新提交供应商；请先到任务中心用“应用回节点”基于已返回产物恢复，或告知用户产物路径。`,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const detail = attachPlacementError(call, message);
      console.warn(`[画布落节点] ${name} 媒体已生成但应用回画布失败：taskId=${detail.taskId ?? "未知"} path=${detail.path ?? "未知"} error=${message}`);
      (call.result.content ??= []).push({
        type: "text",
        text: `媒体已经生成并保存，但应用回画布失败：${message}。不要重新生成或重新提交供应商；请先到任务中心用“应用回节点”基于已返回产物恢复，或告知用户产物路径。`,
      });
    }
  };
}

async function placeSingleMedia(canvas: CanvasContext, call: MediaToolResult, timeout: AbortSignal, failures: string[], promptText: string) {
  const details = call.result.details;
  const items = mediaItems(details);
  if (!items.length) {
    const record = details && typeof details === "object" && !Array.isArray(details) ? details as { blocked?: unknown } : {};
    if (record.blocked === true) return;
    // ACT: availableEncoders/probe/准备/无文件输出等成功结果不应被当成落点失败；只有合同预期产出文件时才报。
    if (!expectsMediaOutput(call.toolCall.name, call.args, details)) return;
    const detail = attachPlacementError(call, "操作已成功，但结果没有可应用回画布的媒体产物路径，未应用回画布");
    console.warn(`[画布落节点] ${call.toolCall.name} 成功但未返回可落点产物：taskId=${detail.taskId ?? "未知"} error=${detail.message}`);
    (call.result.content ??= []).push({ type: "text", text: "操作已成功，但结果没有可落点的媒体产物路径，未应用回画布、未创建画布节点；请到任务中心核对真实产物，不要重复提交供应商或重复执行。" });
    return;
  }
  const name = call.toolCall.name;
  // ACT: 生成工具的 details.request 是服务端最终解析后的真实快照；旧工具没有快照时才退回 args。
  const preparedRequest = details && typeof details === "object" && !Array.isArray(details) && "request" in details
    ? mediaParams((details as { request?: unknown }).request) : {};
  const prompt = mediaPrompt(preparedRequest) || mediaPrompt(call.args);
  const params = Object.keys(preparedRequest).length ? preparedRequest : mediaParams(call.args);
  const labelInfo = {
    title: preparedRequest.title ?? (call.args as { title?: unknown } | null)?.title,
    shotNumber: preparedRequest.shotNumber ?? (call.args as { shotNumber?: unknown } | null)?.shotNumber,
  };
  const composed = name === "ffmpeg" || name === "videoComposer";
  const generatorKind = name === "generateVideo" ? "video" as const : name === "generateImage" ? "image" as const : undefined;
  const role = name === "generateVideo" ? "segmentVideo" : composed ? "merge" : (items[0]?.mediaType ?? "video");
  const argPaths = collectArgPaths(Object.keys(preparedRequest).length ? preparedRequest : call.args);
  const sources = argPaths.length ? await referenceSources(canvas, timeout) : new Map<string, ReferenceSource>();
  const matched = matchSources(argPaths, sources);
  // ACT: 携带 targetNodeId 的生成已在生成前注入上游文本；产物写回用户连线的目标节点，不再新建节点或补建文本节点。
  const targetNodeId = preparedRequest.targetNodeId ?? (call.args as { targetNodeId?: unknown } | null)?.targetNodeId;
  const targetGenerationNode = generatorKind && typeof targetNodeId === "string" && targetNodeId.trim()
    ? await findGenerationNode(canvas, targetNodeId.trim(), generatorKind, timeout)
    : undefined;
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
      throw new Error(`目标生成节点 ${targetGenerationNode.id} 已属于镜头 ${targetGenerationNode.shotId}，与本次镜头 ${requestedShotId.trim()} 不一致；产物已保留但未写入画布`);
    }
    const incomingKeys = await incomingEdgeKeys(canvas, targetGenerationNode.id, timeout).catch(() => []);
    for (const [index, item] of items.entries()) {
      try {
        await applyMediaNodeResult(canvas, timeout, targetGenerationNode.id, item, prompt, params, matched, shotId, name, role, undefined, submittedReferenceKeys(params, matched, incomingKeys));
      } catch (error) {
        failures.push(`第 ${index + 1} 个产物写回目标节点：${error instanceof Error ? error.message : String(error)}`);
      }
    }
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
  for (const [index, item] of items.entries()) {
    try {
      const sourceRefs = [...(textId && item.mediaType === "video" ? [{ nodeId: textId, handle: "text", url: promptText }] : []), ...matched];
      const nodeId = await placeMediaNode(canvas, timeout, {
        media: item,
        position: { x: snap16(gridStartX + (textId ? gridStepX : 0) + index * gridStepX), y: startY },
        label: mediaLabel(item.mediaType === "video" ? "视频" : item.mediaType === "audio" ? "音频" : "图片", index, items.length, labelInfo),
        prompt,
        params,
        tool: name,
        role,
        sources: sourceRefs,
        provenanceSources: matched,
        shotId,
        ...(generatorKind && !composed && item.mediaType === generatorKind ? { generation: generatorKind } : {}),
      });
      if (!nodeId) {
        failures.push(`第 ${index + 1} 个产物未创建节点`);
        continue;
      }
      if (composed) mergeNodeIds.push(nodeId);
      else if (generatorKind) generationNodeIds.push(nodeId);
    } catch (error) {
      failures.push(`第 ${index + 1} 个产物：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const textConnections = textId && name === "generateVideo"
    ? generationNodeIds.map(target => ({ source: textId, sourceHandle: "text", target, targetHandle: "in" })) : [];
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
  await focusPlacedNodes(canvas, [...generationNodeIds, ...mergeNodeIds], timeout);
}

async function placeBatchMedia(canvas: CanvasContext, call: MediaToolResult, timeout: AbortSignal, failures: string[]) {
  const args = mediaParams(call.args);
  const results = batchResults(call.result.details);
  if (!results.length) {
    const record = call.result.details && typeof call.result.details === "object" && !Array.isArray(call.result.details)
      ? call.result.details as { blocked?: unknown } : {};
    if (record.blocked === true) return;
    const detail = attachPlacementError(call, "批量生成已成功，但结果里没有任何可落点的条目，未应用回画布");
    console.warn(`[画布落节点] ${call.toolCall.name} 未返回可落点产物：taskId=${detail.taskId ?? "未知"} error=${detail.message}`);
    (call.result.content ??= []).push({ type: "text", text: "批量生成已成功，但没有可落点的产物，未应用回画布、未创建画布节点；请到任务中心核对真实产物，不要重复提交供应商。" });
    return;
  }
  // ACT: 每条路线只使用它自己那份 prepared.request；缺失快照时宁可跳过，也不回退到原始 requests。
  const argPaths = results.flatMap(result => collectArgPaths(result.request));
  const sources = argPaths.length ? await referenceSources(canvas, timeout) : new Map<string, ReferenceSource>();
  const startY = await nextPlacementY(canvas, timeout);
  const total = results.length;
  let column = 0;
  for (const result of results) {
    // ACT: 条目自身供应商错误已在工具文本中返回，不能改写成落点错误；成功条目缺媒体才记落点问题。
    if (result.error) continue;
    if (!result.media.length) {
      failures.push(`第 ${result.index + 1} 条生成已成功但没有可落点产物`);
      continue;
    }
    const request = result.request;
    if (!Object.keys(request).length) {
      failures.push(`第 ${result.index + 1} 条缺少真实提交快照，已跳过落点`);
      continue;
    }
    const prompt = mediaPrompt(request);
    const matched = matchSources(collectArgPaths(request), sources);
    const mediaType = args.mediaType === "image" || args.mediaType === "video" || args.mediaType === "audio"
      ? args.mediaType
      : result.media[0]?.mediaType ?? "video";
    const role = mediaType === "video" ? "segmentVideo" : mediaType;
    const targetNodeId = request.targetNodeId;
    const targetGenerationNode = typeof targetNodeId === "string" && targetNodeId.trim()
      ? await findGenerationNode(canvas, targetNodeId.trim(), mediaType, timeout)
      : undefined;
    const requestedShotId = request.shotId;
    const labelInfo = { title: request.title, shotNumber: request.shotNumber };
    // ACT: 与单条路径一致：批次没显式给 shotId 时回退目标生成节点的 shotId，避免同镜生成丢血缘。
    const shotId = typeof requestedShotId === "string" && requestedShotId.trim()
      ? requestedShotId.trim()
      : result.media.find(item => item.shotId)?.shotId ?? targetGenerationNode?.shotId;
    if (targetGenerationNode) {
      const incomingKeys = await incomingEdgeKeys(canvas, targetGenerationNode.id, timeout).catch(() => []);
      for (const [offset, item] of result.media.entries()) {
        try {
          await applyMediaNodeResult(canvas, timeout, targetGenerationNode.id, item, prompt, request, matched, shotId, call.toolCall.name, role, undefined, submittedReferenceKeys(request, matched, incomingKeys));
        } catch (error) {
          failures.push(`第 ${result.index + 1} 条第 ${offset + 1} 个产物写回目标节点：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await focusPlacedNodes(canvas, [targetGenerationNode.id], timeout);
      continue;
    }
    const flowNodeIds: string[] = [];
    for (const [offset, item] of result.media.entries()) {
      try {
        const nodeId = await placeMediaNode(canvas, timeout, {
          media: item,
          position: { x: snap16(gridStartX + column * gridStepX), y: startY },
          label: mediaLabel(mediaType === "video" ? "视频" : mediaType === "audio" ? "音频" : "图片", result.index, total, labelInfo),
          prompt,
          params: request,
          tool: call.toolCall.name,
          role,
          sources: matched,
          provenanceSources: matched,
          shotId,
          generation: mediaType,
        });
        if (!nodeId) {
          failures.push(`第 ${result.index + 1} 条第 ${offset + 1} 个产物未创建节点`);
          continue;
        }
        column += 1;
        if (mediaType === "video" || mediaType === "image") flowNodeIds.push(nodeId);
      } catch (error) {
        failures.push(`第 ${result.index + 1} 条第 ${offset + 1} 个产物：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (flowNodeIds.length && matched.length) {
      // ACT: 批量的每个生成节点分别连接自己那次请求引用的首帧/参考素材，不把整批素材都连到每个节点。
      await canvas.call({
        name: "connectNodes",
        args: { connections: flowNodeIds.flatMap(target => matched.map(source => ({ source: source.nodeId, sourceHandle: source.handle, target, targetHandle: "in" }))) },
      }, timeout);
    }
    await focusPlacedNodes(canvas, flowNodeIds, timeout);
  }
}

export type ExistingMediaInput = {
  path: string;
  prompt?: string;
  label?: string;
  shotId?: string;
};

export type ExistingMediaPlacementResult = {
  placed: { path: string; nodeId: string }[];
  skipped: { path: string; nodeId: string }[];
  failures: string[];
};

// ACT: 同一画布的补落点串行执行；并发调用要等前一次完成并重新扫描节点，避免同一路径建出两个节点。
const placementQueues = new Map<string, Promise<unknown>>();

export async function placeExistingMedia(canvas: CanvasContext, inputs: ExistingMediaInput[], signal?: AbortSignal): Promise<ExistingMediaPlacementResult> {
  const previous = placementQueues.get(canvas.id) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => placeExistingMediaLocked(canvas, inputs, signal));
  placementQueues.set(canvas.id, current);
  try {
    return await current;
  } finally {
    if (placementQueues.get(canvas.id) === current) placementQueues.delete(canvas.id);
  }
}

// ACT: 补落点只登记工作区里已经生成好的文件，绝不调用供应商；同路径已有输出节点时跳过，
// 避免重复建节点和“同一产物两份验收”。每文件预留 2s 画布往返预算，超时只记录失败。
async function placeExistingMediaLocked(canvas: CanvasContext, inputs: ExistingMediaInput[], signal?: AbortSignal): Promise<ExistingMediaPlacementResult> {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(placementTimeout + inputs.length * 2000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const sources = await referenceSources(canvas, deadline, false);
  const startY = await nextPlacementY(canvas, deadline);
  const result: ExistingMediaPlacementResult = { placed: [], skipped: [], failures: [] };
  const seenPaths = new Set<string>();
  let column = 0;
  for (const input of inputs) {
    const path = input.path.replaceAll("\\", "/").replace(/^\//, "");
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
    const existing = sources.get(path);
    if (existing) {
      result.skipped.push({ path, nodeId: existing.nodeId });
      continue;
    }
    const label = input.label?.trim() || (input.prompt ? mediaLabel(inferred.mediaType === "video" ? "视频" : inferred.mediaType === "audio" ? "音频" : "图片", 0, 1) : path.split("/").pop() || "已有产物");
    try {
      const nodeId = await placeMediaNode(canvas, deadline, {
        media: { path, ...inferred },
        position: { x: snap16(gridStartX + column * gridStepX), y: startY },
        label,
        prompt: input.prompt ?? "",
        params: {
          ...(input.prompt ? { prompt: input.prompt } : {}),
          ...(input.shotId ? { shotId: input.shotId } : {}),
        },
        tool: "placeExistingMedia",
        role: inferred.mediaType === "video" ? "segmentVideo" : inferred.mediaType,
        sources: [],
        provenanceSources: [],
        shotId: input.shotId,
      });
      if (!nodeId) {
        result.failures.push(`${input.path}：未创建节点`);
        continue;
      }
      column += 1;
      result.placed.push({ path, nodeId });
    } catch (error) {
      result.failures.push(`${input.path}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

async function nextPlacementY(canvas: CanvasContext, signal: AbortSignal) {
  const ids = (await findAllCanvasNodes(canvas, signal)).map(node => node.id);
  if (!ids.length) return gridStartY;
  let maxY = 0;
  for (let index = 0; index < ids.length; index += 20) {
    const detail = await canvas.call({ name: "getCanvasNodes", args: { nodeIds: ids.slice(index, index + 20), fields: ["position"] } }, signal) as { nodes?: { position?: { y?: unknown } }[] };
    for (const node of detail.nodes ?? []) {
      const y = node.position?.y;
      if (typeof y === "number" && y > maxY) maxY = y;
    }
  }
  return snap16(maxY + gridGapY);
}
