import { readFile, readdir } from "@easyvideogen/file";
import { legacyCanvasMarkerKey } from "@/upgrade/legacyIdentityMigrate";
import { hasCanvasMarker } from "@/utils/workspace/canvasBrand";
import { resolveWorkspacePath } from "@/utils/workspace/files";

export type AgentToolName = { name?: string } | string;

const requiredCanvasTools = ["getCanvas", "findCanvasNodes", "getCanvasNodes", "getCanvasEdges", "addNode", "nodeTools", "connectNodes", "fitCanvas"];
const requiredWorkspaceTools = ["read", "ls"];
// ACT: 对应本轮制作真实需要的节点能力；缺任一项时不允许无人值守或 finalVideo 进入付费生成。
const requiredNodePlugins = [
  { file: "textNode.umd.js", label: "textNode（文本节点）" },
  { file: "imageNode.umd.js", label: "imageNode（图片节点）" },
  { file: "videoNode.umd.js", label: "videoNode（视频节点）" },
  { file: "imageGenerationNode.umd.js", label: "imageGenerationNode（图片生成节点）" },
  { file: "videoGenerationNode.umd.js", label: "videoGenerationNode（视频生成节点）" },
  { file: "characterAnchorNode.umd.js", label: "characterAnchorNode（角色锚点节点）" },
];

function toolNames(tools: readonly AgentToolName[]) {
  return new Set(tools.flatMap(tool => typeof tool === "string" ? (tool ? [tool] : []) : typeof tool.name === "string" && tool.name ? [tool.name] : []));
}

async function installedNodeFiles(nodesDirectory: string) {
  const entries = await readdir(nodesDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
}

export type MissingCoreCapabilities = {
  tools: string[];
  nodes: string[];
};

/** 检查本轮真实工具列表与已安装节点文件；只做能力判断，不依赖模型配置或前端状态。 */
export async function findMissingCoreCapabilities(tools: readonly AgentToolName[], nodesDirectory: string): Promise<MissingCoreCapabilities> {
  const names = toolNames(tools);
  const files = await installedNodeFiles(nodesDirectory);
  return {
    tools: [...requiredCanvasTools, ...requiredWorkspaceTools].filter(name => !names.has(name)),
    nodes: requiredNodePlugins.filter(node => !files.has(node.file)).map(node => node.label),
  };
}

/** 导演计划额外要求的能力：节点插件、发现函数与执行端探测；普通制作不因此提高门槛。 */
export const directorNodePluginFile = "director3dNode.umd.js";
const directorRequiredTools = ["getCanvas", "getNodeTools", "nodeTools", "readNodeTool"];

export type DirectorCapabilityBlocker = "missingPlugin" | "missingDiscovery" | "missingExecutor";

export type MissingDirectorCapabilities = {
  reason?: DirectorCapabilityBlocker;
  tools: string[];
  nodes: string[];
  executor: boolean;
};

/** 只有包含导演动作的计划才调用这里：缺插件、缺发现函数或无执行端都在执行前返回明确原因。 */
export async function findMissingDirectorCapabilities(
  tools: readonly AgentToolName[],
  nodesDirectory: string,
  options: { requireExecutor?: boolean; executorAvailable?: boolean } = {},
): Promise<MissingDirectorCapabilities> {
  const names = toolNames(tools);
  const files = await installedNodeFiles(nodesDirectory);
  const toolsMissing = directorRequiredTools.filter(name => !names.has(name));
  const nodesMissing = files.has(directorNodePluginFile) ? [] : [directorNodePluginFile];
  const executorMissing = options.requireExecutor === true && options.executorAvailable === false;
  const reason: DirectorCapabilityBlocker | undefined = nodesMissing.length
    ? "missingPlugin"
    : toolsMissing.includes("getNodeTools")
    ? "missingDiscovery"
    : executorMissing
    ? "missingExecutor"
    : !toolsMissing.length ? undefined : "missingDiscovery";
  return { ...(reason ? { reason } : {}), tools: toolsMissing, nodes: nodesMissing, executor: !executorMissing };
}

export function missingDirectorCapabilitiesMessage(missing: MissingDirectorCapabilities) {
  const detail = missing.reason === "missingPlugin"
    ? `缺少导演台节点插件（${directorNodePluginFile}）`
    : missing.reason === "missingDiscovery"
    ? `缺少节点函数发现能力（${missing.tools.join("、") || "getNodeTools"}）`
    : missing.reason === "missingExecutor"
    ? "当前没有已挂载的画布执行端"
    : "导演台能力不完整";
  return `导演台计划未执行：${detail}。本次没有创建付费媒体任务，也没有写入任何输出；请先补齐插件或等待工作区执行窗口后再试。`;
}

const directorNodeTypes = new Set(["director3dNode", "remote-director3dNode"]);

function countDirectorNodes(nodes: readonly unknown[]) {
  return nodes.filter(node => Boolean(node) && typeof node === "object" && !Array.isArray(node)
    && (node as { type?: unknown }).type !== undefined && directorNodeTypes.has(String((node as { type?: unknown }).type))).length;
}

/** 未知旧标记交给既有迁移口径归一；只在内存中构造读视图，不写回原件。 */
function normalizedCanvasSnapshot(document: unknown): { nodes: unknown[] } | undefined {
  if (!document || typeof document !== "object" || Array.isArray(document)) return undefined;
  if (!hasCanvasMarker(document)) return undefined;
  const snapshot = document as Record<string, unknown>;
  if (!Array.isArray(snapshot.nodes)) return undefined;
  const normalized: Record<string, unknown> = { ...snapshot, easyvideogenCanvas: true };
  delete normalized[legacyCanvasMarkerKey()];
  return { nodes: normalized.nodes as unknown[] };
}

/** 判断画布文档是否为明确包含导演节点的计划；现版标记与可迁旧版标记都按迁移口径归一后判断。 */
export function canvasDocumentHasDirectorNode(document: unknown): boolean {
  const snapshot = normalizedCanvasSnapshot(document);
  return snapshot ? countDirectorNodes(snapshot.nodes) > 0 : false;
}

export type BoundCanvasDirectorInspection = {
  status: "unbound" | "plain" | "director" | "blocked";
  blocked: boolean;
  directorNodes: number;
  reason?: "targetUnreadable";
  detail?: "missing" | "outOfBounds" | "readDenied" | "invalidJson" | "invalidCanvas";
};

/**
 * 会话绑定的画布目标：无绑定返回空结果；绑定目标按工作区安全解析并只读检查原件。
 * 损坏、越界、拒读都归为 targetUnreadable 阻断，不能静默按“不含导演”放行。
 */
export async function inspectBoundCanvasDirectorTarget(cwd: string, canvasPath: string | undefined): Promise<BoundCanvasDirectorInspection> {
  const raw = canvasPath?.trim();
  if (!raw) return { status: "unbound", blocked: false, directorNodes: 0 };
  const normalized = raw.replaceAll("\\", "/").replace(/^\.?\//, "");
  let absolute: string;
  try {
    absolute = (await resolveWorkspacePath(cwd, normalized)).path;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    return { status: "blocked", blocked: true, directorNodes: 0, reason: "targetUnreadable", detail: code === "ENOENT" ? "missing" : "outOfBounds" };
  }
  let text: string;
  try {
    text = await readFile(absolute, "utf8");
  } catch {
    return { status: "blocked", blocked: true, directorNodes: 0, reason: "targetUnreadable", detail: "readDenied" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "blocked", blocked: true, directorNodes: 0, reason: "targetUnreadable", detail: "invalidJson" };
  }
  const snapshot = normalizedCanvasSnapshot(parsed);
  if (!snapshot) return { status: "blocked", blocked: true, directorNodes: 0, reason: "targetUnreadable", detail: "invalidCanvas" };
  const nodes = countDirectorNodes(snapshot.nodes);
  return nodes > 0
    ? { status: "director", blocked: false, directorNodes: nodes }
    : { status: "plain", blocked: false, directorNodes: 0 };
}

/** 只从工作区内的画布 JSON 判断计划是否含导演节点；不可读、越界或非画布一律按不含处理。 */
export async function canvasFileHasDirectorNode(cwd: string, canvasPath: string | undefined): Promise<boolean> {
  return (await inspectBoundCanvasDirectorTarget(cwd, canvasPath)).status === "director";
}

/** 多个候选画布（绑定画布、分支画布、制作记录目标）任一明确含导演节点即视为导演计划。 */
export async function canvasPlanHasDirectorNode(cwd: string, canvasPaths: readonly (string | undefined)[]): Promise<boolean> {
  const seen = new Set<string>();
  for (const canvasPath of canvasPaths) {
    const raw = canvasPath?.trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    if (await canvasFileHasDirectorNode(cwd, raw)) return true;
  }
  return false;
}

/** 导演计划的能力门：执行前定位缺口，失败时按具体原因阻断，不降级成普通写。 */
export async function assertDirectorPlanCapabilities(
  tools: readonly AgentToolName[],
  nodesDirectory: string,
  options: { requireExecutor?: boolean; executorAvailable?: boolean } = {},
) {
  const missing = await findMissingDirectorCapabilities(tools, nodesDirectory, options);
  if (!missing.reason) return missing;
  throw Object.assign(new Error(missingDirectorCapabilitiesMessage(missing)), {
    status: 400,
    code: "AGENT_DIRECTOR_CAPABILITY_MISSING",
    data: { reason: missing.reason, ...missing },
  });
}

export function missingCoreCapabilitiesMessage(missing: MissingCoreCapabilities) {
  const details = [
    ...(missing.tools.length ? [`缺少工具：${missing.tools.join("、")}`] : []),
    ...(missing.nodes.length ? [`缺少节点：${missing.nodes.join("、")}`] : []),
  ];
  return [
    `核心制作能力不完整，已阻断本次无人值守／最终成片制作：${details.join("；")}。`,
    "本次没有创建任何付费媒体任务，也没有调用供应商，不能声称制作完成。",
    "请先完成画布、工作区、文本、图片、视频、图片生成、视频生成和角色锚点插件的构建与同步：在仓库根目录执行 `bun run build:tools`、`bun run build:nodes` 后重启服务；开发环境也可执行 `bun run dev:plugins`。",
    "普通聊天仍可使用；修复插件后重新发起制作即可。",
  ].join("");
}

/** 启动、运行中开启无人值守和自动付费动作共用的能力门；失败直接抛出可展示的阻断错误。 */
export async function assertCoreCapabilities(tools: readonly AgentToolName[], nodesDirectory: string) {
  const missing = await findMissingCoreCapabilities(tools, nodesDirectory);
  if (missing.tools.length || missing.nodes.length) {
    throw Object.assign(new Error(missingCoreCapabilitiesMessage(missing)), { status: 400, code: "AGENT_CORE_CAPABILITY_MISSING" });
  }
}
