import { readdir } from "@easyvideogen/file";

export type AgentToolName = { name?: string };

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
  const names = new Set(tools.flatMap(tool => typeof tool.name === "string" && tool.name ? [tool.name] : []));
  const files = await installedNodeFiles(nodesDirectory);
  return {
    tools: [...requiredCanvasTools, ...requiredWorkspaceTools].filter(name => !names.has(name)),
    nodes: requiredNodePlugins.filter(node => !files.has(node.file)).map(node => node.label),
  };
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