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

export const toolNameSchema = z.string().max(96).regex(/^[a-z][a-zA-Z0-9]*$/);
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
  call(request: NodeToolCall, signal?: AbortSignal): Promise<unknown>;
}

export interface CanvasToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface CanvasInfo {
  id: string;
  tools: NodeToolInfo[];
}

export interface CanvasContext extends CanvasInfo {
  getNodeLabel?(nodeId: string): string | undefined;
  call(request: CanvasToolCall, signal?: AbortSignal): Promise<unknown>;
}

export interface TimelineToolCall {
  name: string;
  args: Record<string, unknown>;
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
  /** 交付用途；图片 asset/characterMaster/shotKeyframe，视频 asset/narrativeShot/productShot。只决定提交前走哪套合同，不传给供应商。 */
  purpose?: "asset" | "characterMaster" | "shotKeyframe" | "narrativeShot" | "productShot";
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

export type MediaBatchItemResult =
  | { index: number; media: GeneratedMedia[]; error?: undefined; /** 实际提交给供应商的请求快照（含编译后的 Prompt 与解析后的模型参数）。 */ request?: MediaGenerationRequest; contextIr?: MediaPromptEnhancementReceipt }
  | { index: number; media?: undefined; error: string; request?: MediaGenerationRequest; contextIr?: MediaPromptEnhancementReceipt };

/** ACT: 批量整批只过一次条数门；被拦截时整批不提交，逐条结果用于模型定位失败行。 */
export type MediaBatchResult =
  | { blocked: true; estimateId: string; reason: string; totalQuantity: number; supplement?: string; hint?: string }
  | { blocked?: false; results: MediaBatchItemResult[] };

/** 单条生成的真实提交快照：request 是服务端最终解析/收敛后的参数，不得由调用方按原始 args 重建。 */
export type MediaGenerationOutcome =
  | { media: GeneratedMedia[]; request: MediaGenerationRequest & { providerId: string; modelId: string }; contextIr?: MediaPromptEnhancementReceipt }
  | MediaGenerationBlocked;

export interface MediaContext {
  listModels(): Promise<MediaModel[]>;
  /** 按用户选择、媒体偏好或能力匹配解析本次实际使用的 providerId 与 modelId，供提交前编译方言使用。 */
  resolveRequest(request: MediaGenerationRequest, mediaType: "image" | "video" | "audio"): Promise<MediaGenerationRequest & { providerId: string; modelId: string }>;
  generateImage(request: MediaGenerationRequest, signal?: AbortSignal): Promise<MediaGenerationOutcome>;
  generateVideo(request: MediaGenerationRequest, signal?: AbortSignal): Promise<MediaGenerationOutcome>;
  generateBatch(mediaType: "image" | "video" | "audio", requests: MediaGenerationRequest[], signal?: AbortSignal): Promise<MediaBatchResult>;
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
  /** ASK_USER_* 幂等/拒绝码；正常回答缺省。 */
  code?: AskUserCode;
}

export type ToolMediaState = "generated" | "partial" | "waitingConfirmation" | "confirmationRejected" | "unknown" | "canceled" | "blocked" | "failed";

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
