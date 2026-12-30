import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Rule } from "@form-create/element-ui";
import type { BrowserFfmpegRequest, FfmpegFactory, FfmpegRemoteEvent } from "@easyvideogen/ffmpeg/types";
import type { Stats } from "@easyvideogen/file";
import { z } from "zod";

export type { ToolDefinition } from "@earendil-works/pi-coding-agent";
export type { FfmpegFactory, FfmpegCommand, FfprobeData } from "@easyvideogen/ffmpeg/types";

export const asrRequestSchema = z.strictObject({
  path: z.string().min(1).max(4096).refine(path => !/^(?:[\\/]|[a-z][a-z\d+.-]*:)/i.test(path)
    && !path.replaceAll("\\", "/").split("/").includes(".."), "音频路径必须位于工作区内"),
  lang: z.string().min(1).max(100).optional(),
});

type ArgumentIssue = {
  code?: string;
  path?: readonly PropertyKey[];
  message?: string;
  expected?: string;
  keys?: readonly string[];
};

function argumentPath(path: readonly PropertyKey[]) {
  return path.reduce<string>((text, segment) => typeof segment === "number" ? `${text}[${segment}]` : text ? `${text}.${String(segment)}` : String(segment), "") || "参数";
}

function schemaNodeAt(schema: unknown, path: readonly PropertyKey[]): unknown {
  let node = schema as Record<string, unknown> | undefined;
  for (const segment of path) {
    if (!node) return undefined;
    if (typeof segment === "number") {
      const prefix = Array.isArray(node.prefixItems) ? node.prefixItems[segment] : undefined;
      node = (prefix ?? node.items) as Record<string, unknown> | undefined;
      if (!node) return undefined;
      continue;
    }
    const current = node;
    const properties = current.properties as Record<string, unknown> | undefined;
    let next = properties?.[String(segment)] as Record<string, unknown> | undefined;
    if (!next) {
      const branches = [...(Array.isArray(current.anyOf) ? current.anyOf : []), ...(Array.isArray(current.oneOf) ? current.oneOf : [])] as Record<string, unknown>[];
      const branch = branches.find(candidate => candidate && typeof candidate === "object" && (candidate.properties as Record<string, unknown> | undefined)?.[String(segment)]);
      next = (branch?.properties as Record<string, unknown> | undefined)?.[String(segment)] as Record<string, unknown> | undefined;
    }
    node = next;
  }
  return node;
}

function editDistance(left: string, right: string) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    let diagonal = previous[0]!;
    previous[0] = row;
    for (let column = 1; column <= right.length; column += 1) {
      const up = previous[column]!;
      previous[column] = Math.min(previous[column]! + 1, previous[column - 1]! + 1, diagonal + (left[row - 1] === right[column - 1] ? 0 : 1));
      diagonal = up;
    }
  }
  return previous[right.length]!;
}

export function formatToolArgumentIssues(issues: readonly ArgumentIssue[], schema?: unknown): string {
  const messages: string[] = [];
  for (const issue of issues) {
    const path = issue.path ?? [];
    if (issue.code === "unrecognized_keys") {
      const node = schemaNodeAt(schema, path) as { properties?: Record<string, unknown> } | undefined;
      const candidates = Object.keys(node?.properties ?? {});
      for (const key of issue.keys ?? []) {
        const fullPath = argumentPath([...path, key]);
        if (key === "characterId" && node?.properties && "attributes" in node.properties) {
          messages.push(`${fullPath} 字段不存在或不受支持；人物身份请写在 ${argumentPath([...path, "id"])}（等于角色 ID）或 ${argumentPath([...path, "attributes"])} 中，形如 { key: "characterId", value: "<角色ID>" }。`);
          continue;
        }
        const closest = candidates
          .map(candidate => ({ candidate, distance: editDistance(key.toLowerCase(), candidate.toLowerCase()) }))
          .sort((left, right) => left.distance - right.distance)[0];
        messages.push(closest && closest.distance <= 2
          ? `${fullPath} 字段不存在或不受支持；是否想写 ${argumentPath([...path, closest.candidate])}？`
          : `${fullPath} 字段不受支持，请移除此字段。`);
      }
      continue;
    }
    const where = argumentPath(path);
    if (issue.code === "invalid_type" && issue.message?.includes("received undefined")) {
      messages.push(`${where} 缺失。`);
      continue;
    }
    if (issue.code === "invalid_type") {
      messages.push(`${where} 类型不符合要求${issue.expected ? `，应为 ${issue.expected}` : ""}。`);
      continue;
    }
    if (issue.code === "invalid_union") {
      // Zod 的 union 只给 "Invalid input"；从同一份 JSON Schema 取任何合法候选项，
      // 让枚举约束在错误里直接给出完整合法集合，而不是让模型逐个试。
      const node = schemaNodeAt(schema, path) as { anyOf?: unknown[]; oneOf?: unknown[]; enum?: unknown[] } | undefined;
      const branches = [...(Array.isArray(node?.anyOf) ? node!.anyOf : []), ...(Array.isArray(node?.oneOf) ? node!.oneOf : [])] as Record<string, unknown>[];
      const candidates = [
        ...(Array.isArray(node?.enum) ? node!.enum : []),
        ...branches.map(branch => branch?.const).filter(value => value !== undefined),
      ];
      if (candidates.length) {
        const values = candidates.map(value => typeof value === "string" ? value : JSON.stringify(value));
        messages.push(`${where}：必须为 ${values.join("、")} 之一。`);
        continue;
      }
    }
    messages.push(`${where}：${issue.message ?? "不符合参数定义"}。`);
  }
  return messages.length ? messages.join("\n") : "参数不符合工具定义。";
}

const schemaValidators = new WeakMap<object, z.ZodType>();

/**
 * SDK 在 beforeToolCall/tool.execute 之前才做参数校验。用同一份 parameters 定义提前给出字段路径，
 * 避免重复维护规则，也让模型不会被 SDK 的笼统错误要求猜测哪里写错。
 */
export function installToolArgumentPreparation<T extends ToolDefinition>(tool: T): T {
  if (tool.prepareArguments) return tool;
  let validator = schemaValidators.get(tool.parameters as object);
  if (!validator) {
    try {
      validator = z.fromJSONSchema(tool.parameters as never);
      schemaValidators.set(tool.parameters as object, validator);
    } catch {
      return tool;
    }
  }
  return {
    ...tool,
    prepareArguments(args: unknown) {
      const parsed = validator!.safeParse(args);
      if (!parsed.success) throw new Error(formatToolArgumentIssues(parsed.error.issues as ArgumentIssue[], tool.parameters));
      return args as never;
    },
  };
}

export const toolNameSchema = z.string().max(96).regex(/^[a-z][a-zA-Z0-9]*$/);

/**
 * 工具插件向时间轴宿主贡献的“动作”描述。
 * 只声明意图与原生命令，不携带 DOM、脚本或任意执行代码；宿主负责取选区、展示和走统一事务提交。
 */
export const timelineActionSchema = z.strictObject({
  id: z.string().min(1).max(64).regex(/^[a-z][a-zA-Z0-9]*$/, "动作 id 只能是小驼峰英文字母数字"),
  label: z.string().trim().min(1).max(64),
  description: z.string().trim().max(500).optional(),
  group: z.enum(["edit", "subtitle", "audio", "analysis", "other"]).optional(),
  requires: z.enum(["any", "clips", "tracks", "range"]).default("any"),
  command: z.strictObject({
    name: z.string().trim().min(1).max(64),
    args: z.record(z.string(), z.json()).optional(),
  }).optional(),
  suggestionOnly: z.boolean().optional().describe("true 表示只产出建议，必须由用户/Agent 复核后才能提交"),
});
export type TimelineActionContribution = z.infer<typeof timelineActionSchema>;

export const toolMetadataSchema = z.object({
  name: toolNameSchema,
  version: z.string().trim().min(1).max(100).default(""),
  displayName: z.string().trim().min(1).max(100),
  description: z.string().max(2000),
  prompt: z.string().max(20000).default(""),
  readme: z.string().max(200000).default(""),
  components: z.array(z.string().max(96).regex(/^[a-z][a-zA-Z0-9_]*$/)).max(100)
    .refine(names => new Set(names).size === names.length, "工具组件名称不能重复").default([]),
  author: z.string().max(100),
  github: z.string().refine(value => !value || (URL.canParse(value) && new URL(value).protocol === "https:" && !new URL(value).username && !new URL(value).password)),
  configRules: z.array(z.record(z.string(), z.json())).max(100),
  timelineActions: z.array(timelineActionSchema).max(20).default([])
    .refine(actions => new Set(actions.map(action => action.id)).size === actions.length, "时间轴动作 id 不能重复"),
});

export interface ToolMetadata {
  name: string;
  version?: string;
  displayName: string;
  description: string;
  prompt?: string;
  readme?: string;
  components?: string[];
  author: string;
  github: string;
  configRules: Rule[];
  timelineActions?: TimelineActionContribution[];
}

export interface NodeToolInfo {
  nodeId: string;
  name: `node:${string}`;
  nodeLabel?: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface NodeToolCall {
  nodeId: string;
  name: `node:${string}`;
  args: Record<string, unknown>;
}

export interface NodeToolsContext {
  readonly tools: NodeToolInfo[];
  readonly version: number;
  list(nodeIds: string[], names?: string[]): IterableIterator<NodeToolInfo>;
  call(request: NodeToolCall, signal?: AbortSignal, context?: NodeToolExecutionContext): Promise<unknown>;
  /** 注册/卸载通知：发现端逐节点订阅，避免轮询等待慢挂载。 */
  subscribe?(listener: () => void): () => void;
}

/** ACT: 画布桥执行节点函数时带上的 Agent 运行归属（不进入画布 JSON/工具参数）。 */
export type NodeToolExecutionContext = {
  /** 宿主确认该调用是受信节点的纯读函数：跳过写执行器保护，不产生画布写入或保存。 */
  readOnly?: boolean;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
  /** ACT: 服务端登记的操作身份与冻结目标；节点生成提交时据此关联同一次执行见证。 */
  opId?: string;
  executorGeneration?: number;
  canvasPath?: string;
  /** ACT: 下发时冻结的文档基线与受控保存路径；节点写盘时作为桥接身份的一部分。 */
  expectedRevision?: string;
  documentPath?: string;
  /** ACT: 宿主认证的人工接管代次与模型散列；节点代码不得从 args 自行声明。 */
  ownerEpoch?: number;
  modelHash?: string;
};

export interface CanvasToolCall {
  name: string;
  args: Record<string, unknown>;
  /** 桥接调用标识；执行端用它查询/写入持久操作回执，避免重放时重复执行。 */
  callId?: string;
  /** 可重放操作 ID；当前与 callId 同值，缺省时执行端按 callId 处理。 */
  opId?: string;
  /** ACT: 服务端在入队/下发时冻结的执行目标画布（工作区相对路径）；新建/改名时是已存在的来源画布。 */
  canvasPath?: string;
  /** ACT: 新建/改名命名的来源画布；仅供审计，执行端按 canvasPath 加载实例。 */
  sourceCanvasPath?: string;
  /** ACT: 服务端冻结的目标意图；新建/改名不在尚不存在的目标上执行。 */
  targetIntent?: "existing" | "create" | "switch" | "rename";
  /** ACT: 服务端授予本次下发的执行端代次；回执必须原样带回，接管后旧代次作废。 */
  executorGeneration?: number;
  /** ACT: 下发时冻结的文档基线与受控保存路径；真实保存入口据此校验身份与做 CAS。 */
  expectedRevision?: string;
  documentPath?: string;
  /** 桥接协议版本；旧事件缺省，执行端按兼容路径处理。 */
  protocolVersion?: number;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
}

export interface CanvasInfo {
  id: string;
  tools: NodeToolInfo[];
}

export interface CanvasContext extends CanvasInfo {
  getNodeLabel?(nodeId: string): string | undefined;
  /** ACT: 最近一次成功写回执的持久化 revision；用于落点回执而不是拿节点版本号冒充。 */
  getLastWriteRevision?(): string | undefined;
  /** ACT: 桥接已确认的实际画布路径；canvas.id 可能停留在创建/切换前的旧目标，返回给调用方时应优先用本方法。 */
  getConfirmedCanvasPath?(): string;
  call(request: CanvasToolCall, signal?: AbortSignal): Promise<unknown>;
}

export interface TimelineToolCall {
  name: string;
  args: Record<string, unknown>;
  /** 桥接调用标识；执行端用它查询/写入持久操作回执，避免重放时重复执行。 */
  callId?: string;
  /** 可重放操作 ID；当前与 callId 同值，缺省时执行端按 callId 处理。 */
  opId?: string;
  /** 发起调用时的目标画布路径；编辑必须写回该画布，不能改用当前面板画布。 */
  canvasPath?: string;
  /** ACT: 服务端授予本次下发的执行端代次；回执必须原样带回，接管后旧代次作废。 */
  executorGeneration?: number;
  /** ACT: 下发时冻结的整份时间轴文档基线与受控保存路径；保存入口据此校验身份与做 CAS。 */
  expectedRevision?: string;
  documentPath?: string;
  protocolVersion?: number;
  /** ACT: 宿主下发的稳定窗口租约：同一执行窗口内跨请求不变，预览/确认据此绑定同一窗口。 */
  windowLease?: string;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
}

export interface TimelineContext {
  id: string;
  /** 当前画布工作区相对路径；省略时兼容旧的项目级时间轴读取。 */
  canvasPath?: string;
  call(request: TimelineToolCall, signal?: AbortSignal): Promise<unknown>;
}

export interface MediaAdapter {
  /** 请求序列化与查询协议，例如 minimax.v2。 */
  protocol: string;
  /** 正文方言 profile，例如 seedance25、minimaxH3Base、wan27T2v。 */
  prompt: string;
  /** 方言修订号；同源正文与协议升级后必须重新编译和审阅。 */
  revision: number;
  /** 可选的厂商写作指导 Skill 名；只影响写作建议，不影响硬协议。 */
  skill?: string;
}

export interface MediaModel {
  rules?: Rule[];
  supportsPrice?: boolean;
  providerId: string;
  providerLabel: string;
  modelId: string;
  label: string;
  type: "image" | "video" | "audio";
  /** 版本化供应商适配器；未登记时不得在计费前猜测协议。 */
  adapter?: MediaAdapter;
  /** 用户保存的媒体模型偏好；节点/Agent 只把它当偏好，不得据此覆盖本轮明确选择。 */
  preferred?: boolean;
  /** 能力来源：内置静态描述符、供应商自动发现、用户手动补充。 */
  capabilitySource?: "static" | "discovered" | "user";
  /** 仅发现到模型 id、尚未拿到参数能力时为 true，调用方不得猜测缺失参数。 */
  capabilitiesUnknown?: boolean;
  /** 发现阶段的粗分类提示（文生/图生/参考生），不参与参数校验。 */
  discoveryHint?: string;
  mode?: unknown;
  imageSizes?: string[];
  imageRatios?: string[];
  ratios?: string[];
  durationResolutionMap?: { duration: number[]; resolution: string[] }[];
  referenceLimits?: { image?: number; video?: number; audio?: number };
  defaults?: { duration?: number; resolution?: string; ratio?: string };
  disabledParams?: string[];
  mismatchPolicy?: "clamp" | "error";
  audio?: boolean | "optional";
  voices?: { title: string; voice: string }[];
}

export interface MediaReference {
  path: string;
  mimeType: string;
}

/** referenceOrder[0] 对应 {{ref 1}}；媒体 index 为分类数组的零基下标。 */
export type VideoReference = { type: "image" | "video" | "audio"; index: number; /** 图片引用对应的稳定角色 subjectId；只有角色 reference_image 槽位可以写 Subject 标记。 */ subjectId?: string }
  | { type: "firstFrame" | "lastFrame" | "text" };

export interface MediaGenerationRequest {
  /** 镜头血缘键；仅服务端任务追踪使用，不传给供应商。 */
  shotId?: string;
  /** 结果写回的目标生成节点；仅服务端路由/落点使用，不传给供应商。 */
  targetNodeId?: string;
  /** 提交时冻结的目标节点版本/输出/接管基线；晚到结果据此判断能否安全写回。 */
  targetBaseline?: {
    workspace?: string;
    canvasId?: string;
    nodeId?: string;
    nodeType?: string;
    maxVersion?: number;
    outputPath?: string;
    ownerEpoch?: number;
    objectEpoch?: number;
    activeTaskId?: string;
  };
  /** 显式新建生成节点：同一 shotId 已对应生成节点时也另建新节点并保留旧节点；不传给供应商。 */
  newNode?: boolean;
  /** 画布节点显示名提示；只用于展示名，不传给供应商，也不改变生成身份。 */
  title?: string;
  /** 镜头号提示；没有标题时用于生成「分镜 N」显示名。 */
  shotNumber?: number;
  /** 服务端内部：无人值守 run 标识，只参与预算哈希，不传给供应商。 */
  unattendedRunId?: string;
  /** 服务端内部：无人值守控制代次；切换开关或新输入后变化，旧自动授权不能复用。 */
  unattendedControlRevision?: number;
  /** 服务端内部：产品参考选择来自 auto 时绑定的 run；最终提交前复核，不传给供应商。 */
  productAuthorizationRunId?: string;
  /** 服务端内部：产品参考 auto 选择产生时的 controlRevision；关闭/重开或新输入后不得再提交。 */
  productAuthorizationControlRevision?: number;
  /**
   * 服务端内部：提交前算好的稳定素材槽锚（不含 Prompt 正文与产物路径）。
   * 随任务快照保存，重生成/重启后仍落在同一素材槽；不参与供应商请求，也不参与幂等键。
   */
  qualitySlotKey?: string;
  /** 交付用途；图片 asset/characterMaster/shotKeyframe，视频 asset/narrativeShot/productShot。只决定提交前走哪套合同，不传给供应商。 */
  purpose?: "asset" | "characterMaster" | "shotKeyframe" | "narrativeShot" | "productShot";
  /**
   * 服务端内部：本次实际作为人物身份母版使用的当前角色锚点（path 必填）。
   * 只在真实使用锚点时记录，不传给供应商，供制作记录/验收对比当前 active 版本。
   */
  /** 人物锚点证据；versioned 表示来自有版本台账的角色节点（active 必须带数值 version）。 */
  subjectAnchors?: { subjectId: string; characterId?: string; view?: "front" | "side" | "back"; nodeId?: string; version?: number; versioned?: boolean; path: string; mimeType?: string }[];
  /**
   * 服务端内部：本次实际绑定素材的节点身份（节点 ID、输出端口、版本与真实文件路径）。
   * 随请求快照保存，落点时按这里记录的来源归属；生成完成后不再按图片 URL 重新扫描猜测节点。
   */
  referenceSources?: { path: string; nodeId: string; handle?: string; version?: number }[];
  /** 服务端内部：本次镜头/图片声明的稳定人物主体 id；无人物主体时不写。不传给供应商。 */
  subjectIds?: string[];
  /** 服务端内部：无 shotId/targetNodeId 的普通素材稳定身份；不按 Prompt 或路径猜测。不传给供应商。 */
  assetId?: string;
  /** 服务端内部：角色母版的稳定角色 id；须与 view 一起确定身份。不传给供应商。 */
  characterId?: string;
  /** 服务端内部：角色母版视图（正/侧/背），与 characterId 共同确定素材槽。不传给供应商。 */
  view?: "front" | "side" | "back";
  /** 本轮真实解析出的版本化适配器；任务快照保存后，重启续查不再按供应商/模型字符串重猜。 */
  adapter?: MediaAdapter;
  /**
   * 服务端内部锁定标记：该正文已完成最终确认，供应商不得再次改写。
   * 由服务端产生，不是 Agent 可填参数；可进入任务快照与预算哈希，不写入供应商 HTTP body。
   */
  promptLocked?: boolean;
  // ACT: providerId/modelId 可省略，服务端回落到设置中的默认媒体模型偏好。
  providerId?: string;
  modelId?: string;
  prompt: string;
  other?: Record<string, unknown>;
  outputDirectory?: string;
  images?: MediaReference[];
  videos?: MediaReference[];
  audios?: MediaReference[];
  firstFrame?: MediaReference;
  lastFrame?: MediaReference;
  /** 片段的首尾帧决策，仅用于规划、校验和持久化，不传给供应商。 */
  framePlan?: { strategy: "none" | "first" | "firstLast"; reason: string; source: "auto" | "manual"; newImageCount?: number; continuationFromShotId?: string };
  /** 原引用顺序，媒体 index 为分类数组的零基下标。 */
  referenceOrder?: VideoReference[];
  ratio?: string;
  size?: string;
  resolution?: string;
  duration?: number;
  generateAudio?: boolean;
  /** 供应商支持的独立负面提示词；不并入普通 prompt。 */
  negativePrompt?: string;
  voice?: string;
  speed?: number;
  volume?: number;
  pitch?: number;
  language?: string;
  format?: string;
  sampleRate?: number;
  mode?: "singleImage" | "startEndRequired" | "endFrameOptional" | "startFrameOptional" | "text"
    | (`${"image" | "video" | "audio"}Reference:${number}`)[];
}

export interface GeneratedMedia {
  path: string;
  mimeType: string;
  mediaType: "image" | "video" | "audio";
  /** 产物文件字节的 sha256；用于核对复用首帧时文件内容未被同路径替换。 */
  sha256?: string;
  /** 本次授权的请求时长（秒）；与产物真实时长分开记录。 */
  requestedDurationSeconds?: number;
  /** 探测到的真实源时长（秒）；未知时省略，不能按请求时长伪造。 */
  durationSeconds?: number;
  width?: number;
  height?: number;
  /** 质量门降级或内容抽检提示；成功产物仍可用，不得据此自动重做。 */
  warning?: string;
  /** 命中历史成功结果缓存，未重新提交生成。 */
  cacheHit?: boolean;
}

export type MediaGenerationBlocked = { blocked: true; estimateId: string; reason: string; totalQuantity: number; /** 用户在最终 Prompt 确认卡提出的修改意见；只回传，不视为生成授权。 */ supplement?: string; /** 给模型的下一步指令；保持工具结果为合法 JSON，不把自然语言拼在 JSON 后面。 */ hint?: string };

/** 独立提示词预处理（如 ContextIR）的实际执行回执；只记录供应商真实返回，不估算 token 或费用。 */
export type MediaPromptEnhancementReceipt = {
  status: "succeeded" | "failed";
  /** 供应商实际返回的 usage；缺失时省略。 */
  usage?: Record<string, unknown>;
  /** 确定失败原因；成功时省略。 */
  warning?: string;
};

/** 宿主向供应商请求一次独立提示词预处理的结构化结果；unknown 表示状态不明，禁止自动重试。 */
export type MediaPromptEnhancement =
  | { status: "succeeded"; prompt: string; usage?: Record<string, unknown> }
  | { status: "failed"; error: string }
  | { status: "unknown"; error: string; taskId?: string }
  | { status: "disabled" };

/** 目标模型对请求的正常化/能力收敛；请求值到实际提交值必须可回显，不能只留在服务端日志。 */
export type MediaGenerationAdjustment = {
  field: string;
  from: unknown;
  to: unknown;
  reason: "default" | "clamp" | "disabled";
  message: string;
};

export type MediaBatchItemResult =
  | { index: number; taskId: string; status: "succeeded"; assets: GeneratedMedia[]; error?: undefined; cacheHit?: boolean; /** 实际提交给供应商的请求快照（含编译后的 Prompt 与解析后的模型参数）。 */ request?: MediaGenerationRequest; adjustments?: MediaGenerationAdjustment[]; contextIr?: MediaPromptEnhancementReceipt }
  | { index: number; media?: undefined; error: string; request?: MediaGenerationRequest; adjustments?: MediaGenerationAdjustment[]; contextIr?: MediaPromptEnhancementReceipt }
  /** 等待超预算但订单已提交：按任务中心原句柄继续查，不能当成失败重提。 */
  | { index: number; status: "running"; media?: undefined; pending: true; taskId: string; request?: MediaGenerationRequest; adjustments?: MediaGenerationAdjustment[]; contextIr?: MediaPromptEnhancementReceipt };

/** ACT: 批量整批只过一次条数门；被拦截时整批不提交，逐条结果用于模型定位失败行。 */
export type MediaBatchResult =
  | { blocked: true; estimateId: string; reason: string; totalQuantity: number; supplement?: string; hint?: string }
  | { blocked?: false; results: MediaBatchItemResult[] };

export type MediaGenerationOutcome =
  | { taskId: string; status: "succeeded"; assets: GeneratedMedia[]; request: MediaGenerationRequest & { providerId: string; modelId: string }; adjustments?: MediaGenerationAdjustment[]; contextIr?: MediaPromptEnhancementReceipt; cacheHit?: boolean }
  | { taskId: string; status: "running"; pending: true; request?: MediaGenerationRequest & { providerId: string; modelId: string }; adjustments?: MediaGenerationAdjustment[]; contextIr?: MediaPromptEnhancementReceipt }
  | MediaGenerationBlocked;

export type MediaCallOptions = { toolCallId?: string };

export interface MediaContext {
  listModels(): Promise<MediaModel[]>;
  /** 按用户选择、媒体偏好或能力匹配解析本次实际使用的 providerId 与 modelId，供提交前编译方言使用。 */
  resolveRequest(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio"): Promise<MediaGenerationRequest & { providerId: string; modelId: string }>;
  generateImage(request: MediaGenerationRequest, signal?: AbortSignal, options?: MediaCallOptions): Promise<MediaGenerationOutcome>;
  generateVideo(request: MediaGenerationRequest, signal?: AbortSignal, options?: MediaCallOptions): Promise<MediaGenerationOutcome>;
  generateBatch(mediaType: "image" | "video" | "audio", requests: MediaGenerationRequest[], signal?: AbortSignal, options?: MediaCallOptions): Promise<MediaBatchResult>;
}

export interface QuestionField {
  field: string;
  title: string;
  type: "input" | "textarea" | "radio" | "checkbox" | "select" | "inputNumber" | "switch";
  required?: boolean;
  options?: string[];
  placeholder?: string;
}

/** notice 只告知；choice 有默认项；confirm 为高危确认；blocking 必须由人回答。 */
export type AskUserLevel = "notice" | "choice" | "confirm" | "blocking";

export type AskUserTimeoutBehavior =
  | "continue"   // 记一条系统提示后继续，不产生用户回答
  | "default"    // 取 defaultValue 作为回答
  | "reject"     // 按拒绝处理（取消/不执行）
  | "skip";      // 按"用户未回答"返回，回合继续

export type AskUserOption = {
  value: string;
  label: string;
  description?: string;
};

export type AskUserResolution = {
  answered: boolean;
  value?: string;
  /** user / auto / timeout / unavailable / notice；auto 只能由服务端无人值守模式产生。 */
  by: "user" | "auto" | "timeout" | "unavailable" | "notice";
  level: AskUserLevel;
  /**
   * auto 回答产生时绑定的 run 与控制代次；消费方必须用 QuestionContext.isAutoAnswerCurrent 复核，
   * 关闭无人值守、重新开启、收到新输入或切换 run 后不得继续使用。
   */
  unattendedRunId?: string;
  unattendedControlRevision?: number;
  /**
   * 无人值守下运行时没有代替用户回答，而是把决定交还主 Agent。
   * 这不是用户确认，也不是跳过或失败；主 Agent 必须按当前有效要求自行决定并继续。
   */
  decision?: "mainAgent";
};

export type AskUserCode =
  | "ASK_USER_INVALID_CONFIRM_TIMEOUT"
  | "ASK_USER_INVALID_CONFIRM_OPTIONS"
  | "ASK_USER_INVALID_DEFAULT"
  | "ASK_USER_INVALID_NOTICE"
  | "ASK_USER_INVALID_TIMEOUT_BEHAVIOR"
  | "ASK_USER_INVALID_CHOICE_OPTIONS"
  | "ASK_USER_INVALID_OPEN_TEXT"
  | "ASK_USER_ALREADY_RESOLVED"
  | "ASK_USER_ALREADY_PENDING";

export interface QuestionRequest {
  title: string;
  question: string;
  /** 兼容旧字符串数组调用方；运行时统一归一为 AskUserOption。 */
  options?: (string | AskUserOption)[];
  fields?: QuestionField[];
  /** 分级；缺省按 blocking，保持旧调用方行为。 */
  level?: AskUserLevel;
  /** 调用方唯一标识；缺失或空串时由运行时生成，显式提供才参与跨调用去重。 */
  requestId?: string;
  /** 仅 choice 允许；必须出现在 options 里，只用于推荐与预选，不构成用户回答。 */
  defaultValue?: string;
  /** 开放式文本提问必须显式传 true；blocking 且没有 options/fields 时缺省即校验失败，避免漏传选项被当成开放式提问。 */
  freeText?: boolean;
  /** 缺省 settings.askUserTimeoutMs，显式值上限 30 分钟。 */
  timeoutMs?: number;
  /** 缺省按级别默认表；confirm 显式传入只能是 reject。 */
  timeoutBehavior?: AskUserTimeoutBehavior;
  /** confirm 级别必填：一句话说明放行后的影响范围。 */
  impact?: string;
  /** 运行时填充：ISO 截止时间，前端据此渲染倒计时。 */
  deadline?: string;
  /**
   * 服务端内部授权标记：无人值守模式只自动确认显式标记为 true 的常规生成/最终 Prompt 确认。
   * 不是模型参数，askUser 工具 schema 不接受该字段。
   */
  unattendedAllowed?: boolean;
}

export interface QuestionAnswer {
  answer: string;
  values?: Record<string, string | number | boolean | string[]>;
  /** confirm 结构化结果：只有用户明确点击确认才为 true。 */
  confirmed?: boolean;
  skipped?: boolean;
  reason?: "timeout" | "unavailable" | "cancelled" | "unattended";
  /** confirm 卡提交的修改意见；有值时本轮不构成确认，需要修改后重新询问。 */
  supplement?: string;
  /** 分级结果；授权判断必须同时检查 answered 与 by，不能只看 answer 字符串。 */
  resolution?: AskUserResolution;
  /**
   * 无人值守下由运行时交还主 Agent 自主决定：不是用户回答，不是 skipped，
   * 也不能当作任何授权凭据。主 Agent 应按最新有效要求自行判断并继续执行。
   */
  delegatedToAgent?: boolean;
  /** ASK_USER_* 幂等/拒绝码；正常回答缺省。 */
  code?: AskUserCode;
}

export type ToolMediaState = "generated" | "partial" | "pending" | "waitingConfirmation" | "confirmationRejected" | "unknown" | "canceled" | "blocked" | "failed";

/** 媒体工具的结构化终态；UI 用它判断真实产物，不再从结果文本猜 Markdown。 */
export type ToolMediaSummary = {
  state: ToolMediaState;
  artifacts?: number;
  incomplete?: number;
  reason?: string;
};

export type ToolCall = {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  status: "running" | "success" | "error" | "interrupted";
  result?: string;
  media?: ToolMediaSummary;
  question?: QuestionRequest & { callId: string };
};

export interface QuestionContext {
  ask(toolCallId: string, request: QuestionRequest, signal?: AbortSignal): Promise<QuestionAnswer>;
  /**
   * 实时复核 auto 回答是否仍属于当前无人值守 run 与控制代次；user 等非 auto 回答恒为 true。
   * ACT: auto 结果在用于修改合同或付费提交前必须调用；无人值守已关闭、已重开、收到新输入或切换 run 时为 false。
   */
  isAutoAnswerCurrent?(resolution: AskUserResolution): boolean;
  /**
   * 该值是否来自当前无人值守 run 的提问卡自动选择；用于防止 auto 预选被当成用户明确授权。
   * 只对当前 run 与控制代次有效，关闭/重开无人值守或收到新输入后返回 false。
   */
  isAutoChoiceValue?(value: string): boolean;
  /** 当前 run 的实时无人值守状态；运行中切换后下一次提问立即生效。 */
  readonly unattended?: boolean;
  /** 由 run 在启动后绑定控制对象；子 Agent 与父 run 共享同一引用。 */
  setRunControl?(control: unknown): void;
  /** 是否存在主 Agent 尚未处理的新用户输入；付费提交前检查。 */
  hasPendingInput?(): boolean;
  /** 无人值守模式下没有可靠答案时返回具体原因；普通模式永远为空。 */
  unattendedIncomplete?(): string | undefined;
  /** 本上下文已被无人值守交还主 Agent 自主决定的次数；用于结束前提醒仍有尚未消化的决策。 */
  unattendedDelegated?(): number;
}

export type SkillScope = "workspace" | "global";
export type SkillLocation = { name: string; scope?: SkillScope; path?: string };
export type SkillDocument = { name: string; scope: SkillScope; path: string; content: string };

export interface SkillContext {
  list(scope?: SkillScope): { name: string; description: string; scope: SkillScope; filePath: string; disableModelInvocation: boolean }[];
  read(request: SkillLocation, signal?: AbortSignal): Promise<SkillDocument>;
  create(request: SkillLocation & { content: string }, signal?: AbortSignal): Promise<Omit<SkillDocument, "content">>;
  update(request: SkillLocation & { content: string }, signal?: AbortSignal): Promise<Omit<SkillDocument, "content">>;
}

export interface ToolFiles {
  readFile(path: string, readOnly?: boolean, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<Buffer>;
  access(path: string, readOnly?: boolean): Promise<void>;
  stat(path: string, readOnly?: boolean): Promise<Stats>;
  readdir(path: string, readOnly?: boolean, signal?: AbortSignal): Promise<string[]>;
  detectImageMimeType(path: string, readOnly?: boolean): Promise<string | null>;
  writeFile(path: string, content: string | Uint8Array, exclusive?: boolean): Promise<void>;
  mkdir(path: string, recursive?: boolean): Promise<void>;
  rename(path: string, target: string): Promise<void>;
  remove(path: string, recursive?: boolean): Promise<void>;
  copyFile(path: string, target: string, exclusive?: boolean): Promise<void>;
  importImage(url: string): Promise<{ path: string; mimeType: string }>;
}

export interface ToolContext {
  asr: {
    transcribe(path: string, options?: { lang?: string; signal?: AbortSignal }): Promise<string>;
  };
  assets?: { execute: ToolDefinition["execute"] };
  sandbox?: { execute: ToolDefinition["execute"] };
  browser?: {
    execute(sessionId: string, args: Record<string, unknown>, config: Record<string, unknown>, signal?: AbortSignal,
      onUpdate?: Parameters<ToolDefinition["execute"]>[3]): ReturnType<ToolDefinition["execute"]>;
  };
  ffmpeg(signal?: AbortSignal): Promise<FfmpegFactory>;
  executeFfmpeg(request: BrowserFfmpegRequest, emit: (event: FfmpegRemoteEvent) => void, signal?: AbortSignal): Promise<void>;
  media?: MediaContext;
  canvas?: CanvasContext;
  timeline?: TimelineContext;
  question?: QuestionContext;
  skills?: SkillContext;
  cwd: string;
  config: Record<string, unknown>;
  files: ToolFiles;
  resolvePath(path: string, readOnly?: boolean): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  sdk: Pick<typeof import("@earendil-works/pi-coding-agent"),
    "defineTool" | "createReadToolDefinition" | "createWriteToolDefinition" |
    "createEditToolDefinition" | "createLsToolDefinition" | "detectSupportedImageMimeTypeFromFile">;
}

export interface ToolPlugin {
  validateConfig(config: Record<string, unknown>): Record<string, unknown>;
  createTools(context: ToolContext): ToolDefinition[] | Promise<ToolDefinition[]>;
}
