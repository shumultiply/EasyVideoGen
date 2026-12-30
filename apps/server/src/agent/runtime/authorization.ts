import { z } from "zod";
import { posix } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isNodeReadTool } from "@easyvideogen/node-shared/agentBridgeProtocol";

// ACT: 委派授权是宿主签发的任务快照，不是模型可写的布尔值。字段名统一小驼峰；
// 一处定义能力、目标资源与身份，暴露工具时过滤一次、实际副作用前用同一判定入口复核一次。
export const agentCapabilities = [
  "read", "fileWrite", "canvasWrite", "timelineWrite", "mediaSubmit", "export", "delegate", "externalSend", "manage",
] as const;
export type AgentCapability = (typeof agentCapabilities)[number];
export type AgentCapabilityFlags = Record<AgentCapability, boolean>;
export type AgentCapabilityRequest = Partial<AgentCapabilityFlags>;

export const agentCapabilityRequestSchema = z.strictObject(
  Object.fromEntries(agentCapabilities.map(capability => [capability, z.boolean().optional()])) as Record<AgentCapability, z.ZodOptional<z.ZodBoolean>>,
);

export const agentResourceKinds = ["workspacePaths", "canvasPaths", "timelinePaths", "remoteDestinations"] as const;
export type AgentResourceKind = (typeof agentResourceKinds)[number];
export type AgentTargetResources = { [Kind in AgentResourceKind]?: string[] };

export const agentTargetResourcesSchema = z.strictObject({
  workspacePaths: z.array(z.string().trim().min(1).max(2048)).max(64).optional(),
  canvasPaths: z.array(z.string().trim().min(1).max(2048)).max(64).optional(),
  timelinePaths: z.array(z.string().trim().min(1).max(2048)).max(64).optional(),
  remoteDestinations: z.array(z.string().trim().min(1).max(2048)).max(64).optional(),
});

/** 委派请求：子任务可申请能力与目标资源范围；rootSessionFile/rootRunId/grantRevision 只用于核对父授权，不能改写归属。 */
export const agentDelegationRequestSchema = z.strictObject({
  capabilities: agentCapabilityRequestSchema.optional(),
  targetResources: agentTargetResourcesSchema.optional(),
  taskOwner: z.string().trim().min(1).max(512).optional(),
  rootSessionFile: z.string().trim().min(1).max(512).optional(),
  rootRunId: z.string().trim().min(1).max(512).optional(),
  grantRevision: z.number().int().nonnegative().optional(),
});
export type AgentDelegationRequest = z.infer<typeof agentDelegationRequestSchema>;

export type AgentTaskGrant = {
  /** 根会话文件；孙任务的 parentFile 不能冒充它。 */
  rootSessionFile: string;
  rootRunId: string;
  /** 实际执行者会话；团队协调者/成员没有独立会话文件时用服务端任务 ID 标识但仍保留根归属。 */
  sessionFile?: string;
  parentFile?: string;
  /** 派生任务归属（父任务 ID 或宿主签发的稳定任务标识）。 */
  taskOwner: string;
  taskId?: string;
  /** 根 0、后代 1–3；本授予自身所在的层数。 */
  depth: number;
  grantRevision: number;
  capabilities: AgentCapabilityFlags;
  /** 缺省表示父任务未声明资源边界（由宿主工具上下文本身限定）；声明后路径必须落在范围内。 */
  targetResources?: AgentTargetResources;
};

export type AgentMissingResource = { kind: AgentResourceKind; path: string };

/** 授权拒绝：错误里返回所缺能力/资源，调用方可在创建任何任务前拒绝。 */
export class AgentAuthorizationError extends Error {
  readonly code = "AGENT_CAPABILITY_DENIED";
  readonly status = 403;
  readonly missingCapabilities: AgentCapability[];
  readonly missingResources: AgentMissingResource[];
  constructor(message: string, details: { missingCapabilities?: AgentCapability[]; missingResources?: AgentMissingResource[] } = {}) {
    super(message);
    this.name = "AgentAuthorizationError";
    this.missingCapabilities = details.missingCapabilities ?? [];
    this.missingResources = details.missingResources ?? [];
  }
}

export function allAgentCapabilities(): AgentCapabilityFlags {
  return Object.fromEntries(agentCapabilities.map(capability => [capability, true])) as AgentCapabilityFlags;
}

export function readOnlyAgentCapabilities(): AgentCapabilityFlags {
  return Object.fromEntries(agentCapabilities.map(capability => [capability, capability === "read"])) as AgentCapabilityFlags;
}

export function noAgentCapabilities(): AgentCapabilityFlags {
  return Object.fromEntries(agentCapabilities.map(capability => [capability, false])) as AgentCapabilityFlags;
}

export function createRootAgentGrant(options: {
  rootSessionFile: string; rootRunId?: string; sessionFile?: string; taskOwner?: string;
  capabilities?: AgentCapabilityFlags; targetResources?: AgentTargetResources; grantRevision?: number;
}): AgentTaskGrant {
  return {
    rootSessionFile: options.rootSessionFile,
    rootRunId: options.rootRunId ?? crypto.randomUUID(),
    ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
    taskOwner: options.taskOwner ?? options.sessionFile ?? "root",
    depth: 0,
    grantRevision: options.grantRevision ?? 0,
    capabilities: options.capabilities ?? allAgentCapabilities(),
    ...(options.targetResources ? { targetResources: options.targetResources } : {}),
  };
}

export function normalizeAgentPath(path: string) {
  const normalized = path.trim().replaceAll("\\", "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");
  return posix.normalize(normalized || ".");
}

export function agentPathWithin(path: string, base: string) {
  const normalizedPath = normalizeAgentPath(path);
  const normalizedBase = normalizeAgentPath(base);
  return normalizedPath === normalizedBase || normalizedPath.startsWith(`${normalizedBase}/`);
}

function pathMatchesKind(kind: AgentResourceKind, path: string, base: string) {
  return kind === "remoteDestinations"
    ? normalizeAgentPath(base) === normalizeAgentPath(path)
    : agentPathWithin(path, base);
}

// ACT: 父未声明某类边界 = 该类别不受路径范围限制；父声明空数组 = 该类别一律拒绝（交集可能收缩为空）。
function allowedByKind(parent: AgentTargetResources | undefined, kind: AgentResourceKind) {
  return parent ? parent[kind] : undefined;
}

function missingResourcesFor(requested: AgentTargetResources, parent: AgentTargetResources | undefined): AgentMissingResource[] {
  const missing: AgentMissingResource[] = [];
  for (const kind of agentResourceKinds) {
    const values = requested[kind];
    if (!values?.length) continue;
    const allowed = allowedByKind(parent, kind);
    if (allowed === undefined) continue;
    for (const path of values) {
      if (!allowed.some(item => pathMatchesKind(kind, path, item))) missing.push({ kind, path });
    }
  }
  return missing;
}

export function capabilitiesFromTools(tools: readonly { name?: string }[]): AgentCapabilityFlags {
  const capabilities = noAgentCapabilities();
  for (const tool of tools) {
    if (typeof tool.name !== "string" || !tool.name) continue;
    for (const capability of requiredCapabilitiesForTool(tool.name)) capabilities[capability] = true;
  }
  return capabilities;
}

/** 无 runtime 接线时的宿主授权回落：按当前真实装配的工具推导能力，绝不比宿主实际工具更宽。 */
export function createGrantFromTools(tools: readonly { name?: string }[], options: {
  rootSessionFile: string; rootRunId?: string; sessionFile?: string; taskOwner?: string; targetResources?: AgentTargetResources;
}): AgentTaskGrant {
  return createRootAgentGrant({ ...options, capabilities: capabilitiesFromTools(tools) });
}

export function assertGrantCapability(grant: AgentTaskGrant, capability: AgentCapability) {
  if (!grant.capabilities[capability]) {
    throw new AgentAuthorizationError(`当前任务缺少能力：${capability}`, { missingCapabilities: [capability] });
  }
}

// ACT: 会话到“原委派授权”的运行期索引：消息唤醒、直接打开旧子会话时用它与当前可委派范围取交集；
// 旧记录缺失时按只读处理，绝不把“同根会话树”当成继承授权的凭据。
const grantsBySession = new Map<string, AgentTaskGrant>();

function grantSessionKey(sessionFile: string) {
  return process.platform === "win32" ? sessionFile.toLowerCase() : sessionFile;
}

export function registerAgentGrant(grant: AgentTaskGrant) {
  if (grant.sessionFile) grantsBySession.set(grantSessionKey(grant.sessionFile), grant);
}

export function lookupAgentGrant(sessionFile: string) {
  return grantsBySession.get(grantSessionKey(sessionFile));
}

/**
 * ACT: 资源范围按 2.3 交集语义合并，且结果与授权输入顺序无关。
 * 语义是「每份授权声明路径的子树并集」求交，而不是逐条路径配对：
 * - 层级路径：候选取所有授权声明过的路径；保留被每份授权覆盖的候选后，只丢掉已被更宽候选覆盖的**后代**
 *   （宽候选本身也完整落在交集里，保留它才能继续覆盖同层其他子树）。例如
 *   根 assets ∩ 接收者 [assets, assets/shotA] = assets；根 assets ∩ 接收者 assets/shotA = assets/shotA；
 *   assets ∩ [shotA, shotB] = [shotA, shotB]；assets ∩ images = []。
 * - remoteDestinations 保持精确匹配：交集是各份授权都声明过的同一目的地。
 * - 任一份声明空数组即整体为空；全部未声明才返回 undefined（不受限）。
 * - 输出按规范化路径排序，保证交换/冗余声明不影响结果顺序（delegation 取 canvasPaths[0] 也稳定）。
 */
function intersectResourcePaths(kind: AgentResourceKind, lists: readonly string[][]): string[] {
  const candidates = new Map<string, string>();
  for (const list of lists) {
    for (const path of list) {
      const key = normalizeAgentPath(path);
      if (!candidates.has(key)) candidates.set(key, path);
    }
  }
  const matched = [...candidates.entries()].filter(([, path]) => lists.every(list => list.some(basePath => pathMatchesKind(kind, path, basePath))));
  // 层级路径只保留最宽的已覆盖子树；后代已被同一子树完全覆盖，保留只会造成重复且丢失同层兄弟覆盖。
  const maximal = kind === "remoteDestinations"
    ? matched
    : matched.filter(([key]) => !matched.some(([other]) => other !== key && agentPathWithin(key, other)));
  return maximal
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, path]) => path);
}

export function intersectAgentGrants(grants: readonly AgentTaskGrant[]): AgentTaskGrant {
  const base = grants[0]!;
  const capabilities = noAgentCapabilities();
  for (const capability of agentCapabilities) {
    capabilities[capability] = grants.every(grant => grant.capabilities[capability]);
  }
  // ACT: 资源范围也取交集：任一方声明了边界，结果只能落在所有已声明边界的公共子集；两边都未声明才不受限。
  let targetResources: AgentTargetResources | undefined;
  for (const kind of agentResourceKinds) {
    const scoped = grants.map(grant => grant.targetResources?.[kind]).filter((value): value is string[] => value !== undefined);
    if (!scoped.length) continue;
    targetResources = { ...targetResources, [kind]: intersectResourcePaths(kind, scoped) };
  }
  return { ...base, capabilities, ...(targetResources ? { targetResources } : {}) };
}

/** 只读 + 上报的唤醒回落授权；用于没有可核实原授权的旧接收者。 */
export function readOnlyAgentGrant(options: { rootSessionFile: string; rootRunId: string; sessionFile?: string }): AgentTaskGrant {
  return createRootAgentGrant({
    rootSessionFile: options.rootSessionFile,
    rootRunId: options.rootRunId,
    ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
    capabilities: readOnlyAgentCapabilities(),
  });
}

/** 无原授权的唤醒只能读取本条消息并回复；通用 read 会暴露整个工作区，不能作为这里的回落。 */
export function messageOnlyAgentGrant(options: { rootSessionFile: string; rootRunId: string; sessionFile?: string }): AgentTaskGrant {
  return createRootAgentGrant({
    rootSessionFile: options.rootSessionFile,
    rootRunId: options.rootRunId,
    ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
    capabilities: noAgentCapabilities(),
    targetResources: { workspacePaths: [], canvasPaths: [], timelinePaths: [], remoteDestinations: [] },
  });
}

export function narrowAgentGrant(parent: AgentTaskGrant, options: {
  taskOwner?: string; taskId?: string; sessionFile?: string; parentFile?: string; targetResources?: AgentTargetResources;
  /** 子任务能力 = 父授权 ∩ 请求；必须由调用方显式传入，缺省继承父授权会把父能力整套下放。 */
  capabilities: AgentCapabilityFlags;
}): AgentTaskGrant {
  return {
    ...parent,
    capabilities: options.capabilities,
    taskOwner: options.taskOwner ?? parent.taskId ?? parent.taskOwner,
    ...(options.taskId ? { taskId: options.taskId } : {}),
    ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
    ...(options.parentFile ? { parentFile: options.parentFile } : {}),
    depth: parent.depth + 1,
    grantRevision: parent.grantRevision + 1,
    targetResources: options.targetResources ?? parent.targetResources,
  };
}

/**
 * 服务端计算父授权 ∩ 请求 ∩ 资源归属：
 * - 未显式请求能力时只给“读取 + 上报”，不给任何写入/付费/委派/外发。
 * - 显式请求超出父范围的能力或资源时整批拒绝，并在错误里返回所缺项；不会静默收窄后放行。
 * - rootSessionFile/rootRunId 只能与父一致，grantRevision 过期的请求不能继续。
 */
export function resolveDelegationGrant(options: {
  parent: AgentTaskGrant; request?: AgentDelegationRequest; taskOwner?: string; taskId?: string; sessionFile?: string; parentFile?: string;
}): AgentTaskGrant {
  const { parent, request } = options;
  if (request?.rootSessionFile !== undefined && request.rootSessionFile !== parent.rootSessionFile) {
    throw new AgentAuthorizationError("派生任务不能指定其他根会话的授权");
  }
  if (request?.rootRunId !== undefined && request.rootRunId !== parent.rootRunId) {
    throw new AgentAuthorizationError("派生任务不能使用其他根运行的授权");
  }
  if (request?.grantRevision !== undefined && request.grantRevision !== parent.grantRevision) {
    // ACT: 授权代次不一致说明父授权已被替换/撤销；旧请求按过期处理，禁止拿旧代次继续申请范围。
    throw new AgentAuthorizationError("派遣依据的授权代次已过期，请按当前授权重新申请");
  }
  const taskOwner = request?.taskOwner ?? options.taskOwner ?? parent.taskId ?? parent.taskOwner;
  if (!taskOwner?.trim()) throw new AgentAuthorizationError("派生任务缺少任务归属（taskOwner）");
  const capabilities = noAgentCapabilities();
  const missingCapabilities: AgentCapability[] = [];
  const requestedCapabilities = request?.capabilities;
  if (!requestedCapabilities) {
    // 缺省授权：只读 + 上报；即使父有更多能力也不下放。
    capabilities.read = parent.capabilities.read;
    if (!capabilities.read) missingCapabilities.push("read");
  } else {
    for (const capability of agentCapabilities) {
      if (requestedCapabilities[capability] !== true) continue;
      if (parent.capabilities[capability]) capabilities[capability] = true;
      else missingCapabilities.push(capability);
    }
  }
  const missingResources = request?.targetResources ? missingResourcesFor(request.targetResources, parent.targetResources) : [];
  if (missingCapabilities.length || missingResources.length) {
    const details = {
      ...(missingCapabilities.length ? { missingCapabilities } : {}),
      ...(missingResources.length ? { missingResources } : {}),
    };
    const parts = [
      ...(missingCapabilities.length ? [`缺少权限：${missingCapabilities.join("、")}`] : []),
      ...(missingResources.length ? [`缺少目标资源：${missingResources.map(item => `${item.kind}:${item.path}`).join("、")}`] : []),
    ];
    throw new AgentAuthorizationError(`委派请求超出父任务授权范围（${parts.join("；")}）`, details);
  }
  return narrowAgentGrant(parent, {
    // ACT: 交集中的 capabilities 必须真的写进子授权；只改资源/归属/深度会让子任务继承父级全部能力。
    capabilities,
    taskOwner,
    ...(options.taskId ? { taskId: options.taskId } : {}),
    ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
    ...(options.parentFile ? { parentFile: options.parentFile } : {}),
    // ACT: 未申请的类别沿用父级边界；只请求工作区路径不能顺手丢掉父级的 remoteDestinations 白名单。
    ...(request?.targetResources ? { targetResources: { ...parent.targetResources, ...request.targetResources } } : {}),
  });
}

// ACT: 工具名到能力的映射按插件来源与真实动作登记；未登记的工具在受限委派里只能靠 manage 使用，
// 避免新装插件默认绕过任务范围。动作可需多项能力时取全部交集。
const toolCapabilityMap: Record<string, readonly AgentCapability[]> = {
  read: ["read"], ls: ["read"], glob: ["read"], grep: ["read"], find: ["read"],
  getCanvas: ["read"], findCanvasNodes: ["read"], getCanvasNodes: ["read"], getCanvasEdges: ["read"], getNodeTools: ["read"],
  getTimeline: ["read"], showTimeline: ["read"], getClip: ["read"], readNodeTool: ["read"], renderTimelineFrame: ["read"], exportTimelineOtio: ["export"], exportTimelineFcpxml: ["export"], exportTimelineEdl: ["export"], exportTimelineMlt: ["export"], importTimelineOtio: ["read"], importTimelineFcpxml: ["read"], importTimelineEdl: ["read"], importTimelineMlt: ["read"], getTranscript: ["read"], alignScriptToTranscript: ["read"], suggestRoughCut: ["read"], inspectReferenceProject: ["read"], analyzeSilenceSuggestions: ["read"], analyzeSceneSuggestions: ["read"], getAudioWaveform: ["read"], analyzeBeats: ["read"], listCommands: ["read"], describeCommand: ["read"],
  previewTimelineEdits: ["read"], suggestTimelineEdits: ["read"], listMediaModels: ["read"], shotPlanCheck: ["read"], ffprobe: ["read"],
  // ACT: FFmpeg 分析工具只读媒体、不落盘；受限委派与 MCP 只读令牌都应可用。
  detectSilence: ["read"], detectScenes: ["read"], analyzeLoudness: ["read"],
  assetOperator: ["read"], web_search: ["read", "externalSend"], web_fetch: ["read", "externalSend"], listAgents: ["read"],
  reviewFinalCut: ["read", "mediaSubmit"], recordMediaQuality: ["manage"],
  write: ["fileWrite"], edit: ["fileWrite"], ffmpeg: ["fileWrite"], extractFrames: ["read", "fileWrite"], downloadImage: ["fileWrite", "externalSend"], skillOperator: ["manage"],
  addCanvas: ["canvasWrite"], switchCanvas: ["canvasWrite"], renameCanvas: ["canvasWrite"],
  addNode: ["canvasWrite"], deleteNodes: ["canvasWrite"], moveNodes: ["canvasWrite"], renameNodes: ["canvasWrite"],
  connectNodes: ["canvasWrite"], deleteEdges: ["canvasWrite"], selectNodes: ["canvasWrite"],
  arrangeCanvas: ["canvasWrite"], fitCanvas: ["canvasWrite"], nodeTools: ["canvasWrite"], placeExistingMedia: ["canvasWrite"],
  storyboardUpsert: ["canvasWrite", "fileWrite"],
  insertClip: ["timelineWrite"], addTrack: ["timelineWrite"], moveClip: ["timelineWrite"],
  updateClipTrim: ["timelineWrite"], updateClipTiming: ["timelineWrite"], updateClipSettings: ["timelineWrite"],
  updateTrackSettings: ["timelineWrite"], updateMasterAudio: ["timelineWrite"], removeClip: ["timelineWrite"], splitClipAt: ["timelineWrite"],
  relinkClipAsset: ["timelineWrite"], applySourceDuration: ["timelineWrite"], createPlaceholderClip: ["timelineWrite"],
  renameTrack: ["timelineWrite"], removeTrack: ["timelineWrite"], moveTrack: ["timelineWrite"],
  insertKeyframe: ["timelineWrite"], updateKeyframe: ["timelineWrite"], removeKeyframe: ["timelineWrite"],
  splitTextClip: ["timelineWrite"], mergeTextClips: ["timelineWrite"], updateClipSpeed: ["timelineWrite"],
  updateClipTimeMap: ["timelineWrite"], addMulticamGroup: ["timelineWrite"], updateMulticamGroup: ["timelineWrite"], removeMulticamGroup: ["timelineWrite"], setMulticamSwitches: ["timelineWrite"],
  addClipEffect: ["timelineWrite"], updateClipEffect: ["timelineWrite"], moveClipEffect: ["timelineWrite"], removeClipEffect: ["timelineWrite"],
  addMasterEffect: ["timelineWrite"], updateMasterEffect: ["timelineWrite"], removeMasterEffect: ["timelineWrite"],
  addMarker: ["timelineWrite"], updateMarker: ["timelineWrite"], removeMarker: ["timelineWrite"],
  addSeamTransition: ["timelineWrite"], updateSeamTransition: ["timelineWrite"], removeSeamTransition: ["timelineWrite"],
  listKeyframes: ["read"], checkSubtitles: ["read"],
  applyTimelineEdits: ["timelineWrite"], applyTimelineSuggestion: ["timelineWrite"], runTimelineCommand: ["timelineWrite"], undoTimeline: ["timelineWrite"], redoTimeline: ["timelineWrite"],
  exportTimeline: ["export"],
  generateImage: ["mediaSubmit"], generateVideo: ["mediaSubmit"], generateMediaBatch: ["mediaSubmit"],
  // ACT: 本地同根成员通信不走外网，独立于 externalSend；成员归属由 getAgentTeam 的会话树校验限制。
  browser: ["externalSend"], sendAgentMessage: [],
  subAgent: ["delegate"], delegate: ["delegate"],
  memory: ["manage"], sandbox: ["manage"],
  createAlternatives: ["manage"], useAlternativeBranch: ["manage"],
  // 回复、上报、等待补充不修改工作区，也不是对外发送；只读委派仍可使用。
  askUser: [], report: [], requestInput: [],
};

export function requiredCapabilitiesForTool(toolName: string): readonly AgentCapability[] {
  return toolCapabilityMap[toolName] ?? ["manage"];
}

/**
 * 导演插件注册的全部 23 个节点动作（5 读 + 18 写）显式能力表。
 * ACT: 撤销事务会改写模型引用，必须同时具备画布写与文件写；重试落点先读原件再写画布；
 * 关节与镜头卡复位只改画布数据；新增注册名若不在此表登记会落回默认画布写并被权限差集阻塞。
 */
export const directorNodeToolCapabilities: Readonly<Record<string, readonly AgentCapability[]>> = {
  "node:getShotPlan": ["read"], "node:listPlans": ["read"], "node:listAnchors": ["read"], "node:readDirector": ["read"], "node:getDirectorJob": ["read"],
  "node:beginDraft": ["canvasWrite"], "node:editDraft": ["canvasWrite"], "node:previewDraft": ["canvasWrite"], "node:discardDraft": ["canvasWrite"],
  "node:selectPlan": ["canvasWrite"], "node:setShotCard": ["canvasWrite"], "node:captureAnchor": ["canvasWrite"],
  "node:editJointPose": ["canvasWrite"], "node:resetShotCard": ["canvasWrite"],
  "node:commitDraft": ["canvasWrite", "fileWrite"], "node:undoDirectorTransaction": ["canvasWrite", "fileWrite"],
  "node:exportVideo": ["canvasWrite", "fileWrite"], "node:exportFrame": ["canvasWrite", "fileWrite"],
  "node:retryDirectorPlacement": ["read", "canvasWrite"],
  // ACT: 入轨/撤销入轨经本机时间轴端口写入并落片段，画布写与时间轴写缺一不可，必须在桥派发前拒绝。
  "node:insertToTimeline": ["canvasWrite", "timelineWrite"],
  "node:undoInsertToTimeline": ["canvasWrite", "timelineWrite"],
  "node:generatePlan": ["canvasWrite", "mediaSubmit"], "node:cancelDirectorJob": ["canvasWrite"],
};

/** nodeTools 子动作能力映射；未登记的节点函数只算画布编辑（生成/写文件必须显式登记）。 */
const nodeToolCapabilityMap: Record<string, readonly AgentCapability[]> = {
  ...directorNodeToolCapabilities,
  // ACT: 其他内置节点的节点函数沿用原有能力判定；未登记的普通第三方节点函数仍只算画布编辑。
  "node:removeAnchor": ["canvasWrite"], "node:addMannequin": ["canvasWrite"], "node:setSceneSettings": ["canvasWrite"], "node:placeMedia": ["canvasWrite"],
  "node:generateImage": ["canvasWrite", "mediaSubmit"], "node:generateVideo": ["canvasWrite", "mediaSubmit"], "node:generateAudio": ["canvasWrite", "mediaSubmit"],
  "node:createCharacter": ["canvasWrite", "fileWrite"], "node:adoptReference": ["canvasWrite", "fileWrite"],
};

/** 导演长动作的能力表：查询为纯读，生成含模型调用，提交/导出还写工作区文件。 */
export type DirectorAction = "getDirectorJob" | "generatePlan" | "exportVideo" | "commitDraft";

const directorActionCapabilities: Record<DirectorAction, readonly AgentCapability[]> = {
  getDirectorJob: ["read"],
  generatePlan: ["canvasWrite", "mediaSubmit"],
  exportVideo: ["canvasWrite", "fileWrite"],
  commitDraft: ["canvasWrite", "fileWrite"],
};

export function requiredCapabilitiesForDirectorAction(action: DirectorAction) {
  return directorActionCapabilities[action];
}

/** 执行前统一复核：缺任一能力都必须在产生副作用前拒绝，不能按默认写降级。 */
export function assertDirectorActionAllowed(grant: AgentTaskGrant, action: DirectorAction) {
  for (const capability of requiredCapabilitiesForDirectorAction(action)) assertGrantCapability(grant, capability);
}

/** 复合工具必须按真实子动作复核；工具名只用于暴露过滤，不能代表一次调用的全部副作用。 */
export function requiredCapabilitiesForToolCall(toolName: string, params?: unknown): readonly AgentCapability[] {
  if (toolName === "nodeTools") {
    const action = (params as { name?: unknown } | undefined)?.name;
    // ACT: 节点函数按真实副作用细分：生成阻塞到供应商终态并计费（mediaSubmit），
    // 写工作区文件（导出关键帧、角色库）需要 fileWrite，其余只改画布数据。
    if (typeof action === "string" && nodeToolCapabilityMap[action]) return nodeToolCapabilityMap[action];
    return requiredCapabilitiesForTool(toolName);
  }
  if (toolName === "readNodeTool") {
    // ACT: 只读通道只接受宿主预登记的纯读动作；写动作或同名第三方节点不能借读权限执行。
    const action = (params as { name?: unknown } | undefined)?.name;
    const normalized = typeof action === "string" ? action.replace(/^node:/, "") : "";
    if (!isNodeReadTool(normalized)) throw new AgentAuthorizationError("只读通道只接受预登记的纯读动作，本次调用被拒绝", { missingCapabilities: ["read"] });
    return ["read"];
  }
  if (toolName === "runTimelineCommand") {
    // ACT: 预览不落盘，只读委派可用；提交/带 previewId 的调用按时间轴写处理。
    const preview = (params as { preview?: unknown } | undefined)?.preview;
    return preview === true ? ["read"] : ["timelineWrite"];
  }
  if (toolName === "assetOperator") {
    const action = (params as { action?: unknown } | undefined)?.action;
    if (action === "list" || action === "read") return ["read"];
    if (action === "import") return ["read", "fileWrite"];
    if (["create", "update", "mkdir", "move", "delete"].includes(String(action))) return ["fileWrite", "manage"];
  }
  return requiredCapabilitiesForTool(toolName);
}

export function grantAllowsTool(grant: AgentTaskGrant, toolName: string) {
  return requiredCapabilitiesForTool(toolName).every(capability => grant.capabilities[capability]);
}

const resourcePathKeys: Record<AgentResourceKind, readonly string[]> = {
  workspacePaths: ["path", "filePath", "paths", "files", "sourcePath", "outputPath", "outputDirectory", "target", "targetPath", "workspacePath", "textPath", "referencePath"],
  canvasPaths: ["canvasPath", "canvasPaths", "canvasId"],
  timelinePaths: ["timelinePath", "timelinePaths"],
  remoteDestinations: ["destination", "destinationUrl", "url", "targetUrl"],
};

const mediaReferenceKeys = ["images", "videos", "audios", "firstFrame", "lastFrame"] as const;
const soundContractKeys = ["voiceoverPaths", "sfxPaths", "musicPaths", "musicPath"] as const;

// ACT: 固定键 + 已知复合参数白名单；不能全量递归，否则 prompt、nodeId 会被误当路径。
function collectResourcePaths(params: unknown, kind: AgentResourceKind, toolName?: string): string[] {
  if (!params || typeof params !== "object") return [];
  const paths: string[] = [];
  const collectValue = (value: unknown) => {
    if (typeof value === "string" && value.trim()) paths.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) collectValue(item);
    } else if (value && typeof value === "object" && typeof (value as { path?: unknown }).path === "string") {
      paths.push((value as { path: string }).path);
    }
  };
  // 单条媒体请求的真实读取/外发材料与输出目录；批量工具的每一行按同一套键收集。
  const collectMediaRequest = (request: Record<string, unknown>) => {
    for (const key of mediaReferenceKeys) collectValue(request[key]);
    collectValue(request.outputDirectory);
    const plan = request.imagePlan;
    const product = plan && typeof plan === "object" ? (plan as { product?: unknown }).product : undefined;
    if (product && typeof product === "object") collectValue((product as { referencePath?: unknown }).referencePath);
  };
  const record = params as Record<string, unknown>;
  for (const key of resourcePathKeys[kind]) {
    if (toolName === "sendAgentMessage" && key === "target") continue;
    if (key in record) collectValue(record[key]);
  }
  if (kind === "workspacePaths") {
    // 媒体引用与首尾帧均为真实读取/外发材料；输出目录也必须落在获准范围。
    collectMediaRequest(record);
    // ACT: generateMediaBatch 把每行请求嵌在 requests[] 内；嵌套行不能绕过素材范围。
    if (Array.isArray(record.requests)) {
      for (const item of record.requests) {
        if (item && typeof item === "object" && !Array.isArray(item)) collectMediaRequest(item as Record<string, unknown>);
      }
    }
    // ACT: 时间轴写入引用工作区素材（insertClip/relinkClipAsset.assetRef.path）；
    // 导出合同里的声音素材（music/sfx/voiceover）同样是真实读取材料，必须收集。
    collectValue(record.assetRef);
    const contract = record.contract;
    if (contract && typeof contract === "object") {
      const sound = (contract as { sound?: unknown }).sound;
      if (sound && typeof sound === "object") for (const key of soundContractKeys) collectValue((sound as Record<string, unknown>)[key]);
    }
    for (const key of soundContractKeys) collectValue(record[key]);
  }
  if (toolName === "nodeTools") paths.push(...collectResourcePaths(record.args, kind));
  if (toolName === "ffmpeg" && kind === "workspacePaths") {
    const options = record.options;
    if (options && typeof options === "object") {
      collectValue((options as { source?: unknown }).source);
      collectValue((options as { cwd?: unknown }).cwd);
    }
    const pathMethods = new Set(["input", "output", "save", "screenshots", "concat", "mergeToFile"]);
    const steps = Array.isArray(record.steps) ? record.steps : [];
    for (const step of steps) {
      if (!step || typeof step !== "object") continue;
      const value = step as { method?: unknown; args?: unknown };
      if (!pathMethods.has(String(value.method)) || !Array.isArray(value.args)) continue;
      for (const arg of value.args) if (typeof arg === "string") paths.push(arg);
    }
  }
  return paths;
}

export function assertGrantAllowsPath(grant: AgentTaskGrant, kind: AgentResourceKind, path: string) {
  const allowed = allowedByKind(grant.targetResources, kind);
  if (allowed === undefined) return;
  if (!allowed.some(item => pathMatchesKind(kind, path, item))) {
    throw new AgentAuthorizationError(`目标资源不在当前任务授权范围：${kind}:${path}`, { missingResources: [{ kind, path }] });
  }
}

/**
 * 远端 A2A/对外发送前的统一判定：必须具备 externalSend，且目标落在获准的 remoteDestinations 内。
 * ACT: 远端团队名不是目的地，真正的目的地是已配置的 cardUrl；必须在发出任务文本前核对。
 */
export function assertGrantAllowsRemoteSend(grant: AgentTaskGrant, destination: string) {
  assertGrantCapability(grant, "externalSend");
  assertGrantAllowsPath(grant, "remoteDestinations", destination);
}

/** 实际副作用前的统一判定入口：能力、根归属与目标资源；工具执行包装与团队私有工具共用它。 */
export function assertGrantAllowsToolCall(grant: AgentTaskGrant, toolName: string, params?: unknown) {
  const required = requiredCapabilitiesForToolCall(toolName, params);
  const missingCapabilities = required.filter(capability => !grant.capabilities[capability]);
  if (missingCapabilities.length) {
    throw new AgentAuthorizationError(`工具 ${toolName} 需要的能力不在当前任务授权范围：${missingCapabilities.join("、")}`, { missingCapabilities: [...missingCapabilities] });
  }
  for (const kind of agentResourceKinds) {
    for (const path of collectResourcePaths(params, kind, toolName)) assertGrantAllowsPath(grant, kind, path);
  }
}

export function filterToolsByGrant(tools: readonly ToolDefinition[], grant: AgentTaskGrant): ToolDefinition[] {
  return tools.filter(tool => typeof tool.name === "string" && tool.name !== "" && grantAllowsTool(grant, tool.name));
}

/** 先过滤暴露给模型的工具，再在每个工具的实际执行入口复核同一判定；排队/重试/恢复都走这里。 */
export function guardToolsByGrant(tools: readonly ToolDefinition[], grant: AgentTaskGrant): ToolDefinition[] {
  return tools.map(tool => {
    if (!tool.name) return tool;
    const execute = tool.execute;
    return {
      ...tool,
      async execute(...args: Parameters<ToolDefinition["execute"]>) {
        assertGrantAllowsToolCall(grant, tool.name!, args[1]);
        return execute(...args);
      },
    } as ToolDefinition;
  });
}

// ACT: 信任边界统一复用同一份授权判定与脱敏；本文件只提供宿主已有的能力/资源表。
export { authorizeAction, redactLog, runAuthorized } from "@easyvideogen/node-shared/securityAuthorization";
export type { SecurityAction, SecurityDecision, SecurityGrant } from "@easyvideogen/node-shared/securityAuthorization";
