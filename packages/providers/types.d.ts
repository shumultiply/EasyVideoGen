/// <reference types="bun" />

type ModelType = "text" | "image" | "video" | "audio";

type ImageMode = "text" | "singleImage" | "multiReference";

/**
 * 请求参数超出模型能力时的处理策略。
 * clamp：收敛到最近合法值并记录 adjustments；error：直接拒绝（默认，保守）。
 * ACT: 不实现 payMore 计费升级语义，本仓没有对应的升级计费链路。
 */
type MismatchPolicy = "clamp" | "error";
type VideoMode =
  | "singleImage"
  | "startEndRequired"
  | "endFrameOptional"
  | "startFrameOptional"
  | "text"
  | (`${"video" | "image" | "audio"}Reference:${number}`)[];

/** 版本化供应商适配器：协议、正文方言、修订号与可选的厂商写作 Skill。 */
interface MediaAdapter {
  /** 请求序列化与查询协议，例如 minimax.v2。 */
  protocol: string;
  /** 正文方言 profile，例如 seedance25、minimaxH3Base、wan27T2v。 */
  prompt: string;
  /** 方言修订号；同源正文与协议升级后必须重新编译和审阅。 */
  revision: number;
  /** 可选的厂商写作指导 Skill 名；缺失不影响硬协议。 */
  skill?: string;
}

interface ProviderModel<TRules extends readonly ProviderFormRule[] = readonly ProviderFormRule[]> {
  id: string;
  label: string;
  type: ModelType;
  /** 文本模型上下文窗口；未声明时由宿主按目录或默认值处理。 */
  contextWindow?: number;
  /** 文本模型最大输出 token；未声明时由宿主按目录或默认值处理。 */
  maxOutputTokens?: number;
  /** 版本化适配器；没有登记时宿主必须在计费前拒绝，不得回退 generic。 */
  adapter?: MediaAdapter;
  think?: boolean;
  mode?: (ImageMode | VideoMode)[];
  associationSkills?: string;
  audio?: "optional" | boolean;
  imageSizes?: string[];
  imageRatios?: string[];
  /** 模型级支持的画面比例；只声明确定支持的档位，未声明表示由供应商按模式决定。 */
  ratios?: string[];
  durationResolutionMap?: { duration: number[]; resolution: string[] }[];
  /**
   * 参考媒体上限。视频模型优先由 mode 中的 imageReference:N / videoReference:N / audioReference:N 派生；
   * 图片 mode 是 "text" | "singleImage" | "multiReference"，无法表达张数，必须在此显式声明，
   * 否则 UI/Agent 只能等到供应商适配器才报错。
   */
  referenceLimits?: { image?: number; video?: number; audio?: number };
  /** 请求未显式提供时补齐的模型默认值；仅在对应能力档位已声明且默认值合法时生效。 */
  defaults?: { duration?: number; resolution?: string; ratio?: string };
  /** 该模型禁用/不支持的参数名，UI 据此隐藏或禁用控件；服务端按 mismatchPolicy 忽略或拒绝。 */
  disabledParams?: string[];
  /** 参数超出能力时的处理策略；缺省 error。 */
  mismatchPolicy?: MismatchPolicy;
  voices?: { title: string; voice: string }[];
  /** 模型专属的 form-create JSON 规则，节点表单值作为 request.other 传入。 */
  rules?: TRules;
}

interface ProviderFormRule {
  field: string;
  value: unknown;
  [key: string]: unknown;
}

type ProviderConfig<TRules extends readonly ProviderFormRule[]> = {
  [TRule in TRules[number] as TRule["field"]]: TRule["value"];
};

interface ProviderContext<TConfig = Record<string, unknown>> {
  config: TConfig;
  signal?: AbortSignal;
  /** 宿主直接注入工具，供应商无需 import；FFmpeg 为按需安装的插件能力。 */
  tool: ProviderTools;
}

interface MediaRequest {
  model: string;
  /** 仅放供应商专属参数；公共字段的映射与支持范围由供应商校验。 */
  other?: Record<string, unknown>;
  /** 宿主解析出的版本化适配器；任务恢复时按此选择协议，不再按模型字符串重猜。 */
  adapter?: MediaAdapter;
}

/** 抽象层的媒体来源；供应商负责转换为平台需要的 URL、文件或字节。 */
type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type MediaAsset = MediaInput & {
  mediaType: "image" | "video" | "audio";
  /** 仅用于本次进程内下载的供应商鉴权头；不得写入任务快照、日志或模型上下文。 */
  downloadHeaders?: Record<string, string>;
};

type MediaImageInfo = { width: number; height: number; format: string };
type MediaImageResizeOptions = { width?: number; height?: number; format?: "jpeg" | "png" | "webp"; quality?: number };

interface AudioConvertOptions {
  format: "wav" | "mp3";
  /** 裁剪起点，单位秒，含边界；缺省为 0。 */
  startSeconds?: number;
  /** 裁剪终点，单位秒，不含边界；缺省为音频末尾。 */
  endSeconds?: number;
  /** 目标采样率；缺省保持原采样率。 */
  sampleRate?: number;
  /** mp3 比特率，单位 kbps；缺省 128，仅 format 为 mp3 时生效。 */
  bitrateKbps?: number;
}

/** 缺少可用 FFmpeg 时抛出；由宿主前端询问下载安装，供应商应继续向上抛出。 */
interface FfmpegRequiredError extends Error {
  name: "FfmpegRequiredError";
  code: "FFMPEG_REQUIRED";
  status: 424;
}

interface ProviderTools {
  fetch: typeof globalThis.fetch;
  /** 提取供应商错误正文中的可读原因，并隐藏配置中的密钥和 URL 查询参数。 */
  errorMessage(value: unknown): string;
  hash: typeof Bun.hash;
  image: typeof Bun.Image;
  /** 公共图片基础处理工具；供应商可在 processMedia 中按自身模型能力使用。 */
  media: {
    inspectImage(input: MediaInput): Promise<MediaImageInfo>;
    resizeImage(input: MediaInput, options: MediaImageResizeOptions): Promise<MediaInput>;
  };
  /**
   * 音频裁剪转码；仅接受 WAV 格式的内存字节并返回处理后的内存字节，不支持文件路径、URL 或其他压缩格式输入。
   */
  audio: {
    convert(input: Uint8Array, options: AudioConvertOptions): Promise<{ data: Uint8Array; mimeType: string }>;
  };
  /**
   * 获取绑定当前工作区的原生 @renmu/fluent-ffmpeg 工厂，沿用链式调用、事件、流和 ffprobe 回调。
   * 仅显式文件路径经过工作区边界检查；原始参数、滤镜及清单中的间接 I/O 不是沙箱。
   * 宿主始终注入此入口，调用时检查 FFmpeg/FFprobe；没有工作目录的调试上下文不能使用。
   * 缺失时抛出 FfmpegRequiredError，并通知在线前端询问下载；不会后台自动安装。
   * 安装后由用户重新发起操作，供应商不要捕获此错误后自动重试完整生成请求。
   * 输出覆盖行为沿用原生库；调用方负责文件命名、处理 end/error 及通过 command.kill 取消运行。
   * @throws {FfmpegRequiredError} 未安装或当前设置未找到可用的 FFmpeg。
   * @example const ffmpeg = await this.tool.ffmpeg(); const command = ffmpeg("assets/input.mp4").videoCodec("libx264");
   */
  ffmpeg(): Promise<import("@easyvideogen/ffmpeg/types").FfmpegFactory>;
}

interface ImageRequest extends MediaRequest {
  prompt: string;
  /** 参考图。 */
  images?: MediaInput[];
  mask?: MediaInput;
  /** 生成数量。 */
  n?: number;
  /** 画面宽高比，如 16:9。 */
  ratio?: string;
  /** 输出尺寸，如 1K、2K、4K 或 1024x1024；具体格式由供应商转换。 */
  size?: string;
  /** 画质档位，如 low、medium、high，由供应商映射。 */
  quality?: string;
  /** 输出编码格式，如 png、jpeg、webp。 */
  outputFormat?: string;
}

interface VideoRequest extends MediaRequest {
  prompt: string;
  /** 服务端锁定标记：正文已完成最终确认，供应商不得再次改写；不写入 HTTP body。 */
  promptLocked?: boolean;
  /** 当前生成模式；参考模式数组声明各类参考媒体数量上限。 */
  mode?: VideoMode;
  /** 参考图；与 firstFrame、lastFrame 互斥，同时传入会被服务端拒绝。 */
  images?: MediaInput[];
  /** 参考视频；与 firstFrame、lastFrame 互斥。 */
  videos?: MediaInput[];
  /** 参考音频；与 firstFrame、lastFrame 互斥。 */
  audios?: MediaInput[];
  /** 首帧；与参考媒体（images/videos/audios）互斥。 */
  firstFrame?: MediaInput;
  /** 尾帧；与参考媒体（images/videos/audios）互斥。 */
  lastFrame?: MediaInput;
  /** 输出时长，单位秒；支持范围由供应商按模型校验。 */
  duration?: number;
  /** 画面宽高比，如 16:9。 */
  ratio?: string;
  /** 分辨率档位，如 720p、1080p。 */
  resolution?: string;
  generateAudio?: boolean;
  /** 独立负面提示词；供应商是否支持由 adapter 决定，不能只并进普通 prompt。 */
  negativePrompt?: string;
  watermark?: boolean;
}

/** 基础音频生成参数；text、prompt 至少提供一项，非空校验与模型能力检查由供应商负责。 */
type AudioRequest = MediaRequest & {
  /** 待朗读的文本，用于文本转语音。 */
  text?: string;
  /** 音频创作或语音风格提示词，可与待朗读的 text 分开传入。 */
  prompt?: string;
  /** 参考音频，可附带该段音频的准确转写文本；上传或复刻流程由供应商处理。 */
  audios?: (MediaInput & { text?: string })[];
  /** 音频创作参考图；数量以及能否与参考音频同传，由供应商按模型校验。 */
  images?: MediaInput[];
  /** 系统或已复刻的音色标识，由供应商映射到平台的音色参数。 */
  voice?: string;
  /** 语速倍率，1 为正常语速；供应商负责转换平台的语速刻度。 */
  speed?: number;
  /** 音量增益，单位 dB，0 为原始音量；供应商负责转换平台的音量刻度。 */
  volume?: number;
  /** 抽象层以半音表示音调偏移，0 为原音调；供应商负责映射平台刻度并校验支持范围。 */
  pitch?: number;
  /** 情绪，如 happy、sad、angry；由供应商映射并校验模型及音色是否支持。 */
  emotion?: string;
  /** 合成语言或方言，如 zh-CN、en、yue；由供应商映射，缺省沿用模型默认行为。 */
  language?: string;
  /** 是否规范化数字等文本的读法；支持语种与处理规则由供应商按模型校验。 */
  normalizeText?: boolean;
  /** 输出编码格式，如 mp3、wav、pcm、flac、opus；由供应商映射平台的格式名称。 */
  format?: string;
  /** 输出采样率，单位 Hz。 */
  sampleRate?: number;
  /** 输出编码码率，单位 kbps；仅适用于支持配置码率的格式，由供应商转换平台单位。 */
  bitrateKbps?: number;
} & ({ text: string } | { prompt: string });

/**
 * 供应商可选返回的 job handle：任务已提交、结果仍由供应商内部轮询时，可返回 providerJobId。
 * 不返回 handle 时宿主 providerJobId 为空，维持现有「供应商内部轮询并返回最终媒体数组」的行为。
 * 返回 handle 的供应商必须实现下方 getJob，宿主才能独立轮询并在重启后续轮询。
 * ACT: 本层仍以最终媒体数组为主；失败时抛出异常。
 */
type ProviderJobHandle = {
  providerJobId: string;
};

/** 异步任务查询状态：pending/started/attempt_failed 由宿主按 interval 继续轮询，succeeded/failed 为终态。 */
type ProviderJobStatus = "pending" | "started" | "attempt_failed" | "succeeded" | "failed";

/** getJob 的查询入参；供应商不得借此创建新任务。 */
type ProviderJobRequest = {
  /** generate* 返回的 providerJobId，在同一供应商内唯一。 */
  providerJobId: string;
  mediaType: "image" | "video" | "audio";
  /** 原生成请求的模型标识；部分平台查询接口需要回传模型。 */
  model: string;
  /** 原任务保存的版本化 adapter；重启续查按快照选择协议。 */
  adapter?: MediaAdapter;
};

/**
 * 单次查询结果。attempt_failed 表示可重试的瞬时错误（网络、5xx、限流等），
 * 由宿主做有界重试；不可重试的错误直接返回 failed。
 */
type ProviderJobResult =
  | { status: "pending" | "started"; error?: string }
  | { status: "attempt_failed"; error?: string; retryAfterMs?: number }
  | { status: "succeeded"; assets: MediaAsset[] }
  | { status: "failed"; error: string };

type GenerateMedia<TRequest, TConfig = Record<string, unknown>> = (
  this: ProviderContext<TConfig>,
  request: TRequest,
) => Promise<MediaAsset[] | ProviderJobHandle>;

/**
 * 独立提示词预处理结果（例如 MiniMax ContextIR）。
 * failed 表示已创建前被明确拒绝，或供应商任务明确失败，可回落原正文；
 * unknown 表示请求可能已到达供应商或任务状态不明，宿主必须停止并且不得自动重试或重复提交。
 */
type VideoPromptEnhancement =
  | { status: "succeeded"; prompt: string; usage?: Record<string, unknown> }
  | { status: "failed"; error: string }
  | { status: "unknown"; error: string; taskId?: string };

/** 视频生成前的独立、单独计费的提示词预处理；由宿主在用户授权后调用。 */
interface VideoPromptEnhancementRequest {
  model: string;
  /** 能力层收敛后的最终 ratio，也就是后续视频提交使用的同一个值。 */
  ratio?: string;
  /** 能力层收敛前的原始 ratio，只用于识别 adaptive/非法值，不进入供应商请求。 */
  sourceRatio?: string;
  promptLocked?: boolean;
  hasFirstFrame: boolean;
  hasLastFrame: boolean;
  imageCount: number;
  videoCount: number;
  audioCount: number;
}

interface VideoPromptEnhancer {
  /** 只读判断当前配置和请求是否会执行预处理；不得发请求。 */
  enabled(request: VideoPromptEnhancementRequest): boolean;
  /** 纯预检：按实际媒体内容校验 ContextIR 请求合同；不读媒体、不发请求。 */
  validate(request: VideoPromptEnhancementRequest): void;
  /** 执行一次预处理；不创建视频任务，不自动重试或重复提交；合同预检失败抛出 code=CONTEXT_IR_CONTRACT。 */
  run(request: VideoRequest): Promise<VideoPromptEnhancement>;
}

interface ProviderUpdateInfo {
  hasUpdate: boolean;
  latestVersion: string;
  notice: string;
}

interface ProviderDefinition<TRules extends readonly ProviderFormRule[] = readonly ProviderFormRule[]> {
  id: string;
  label: string;
  /** 供应商品牌图标，支持图片 URL 或 data:image/...;base64,...。 */
  icon?: string;
  /** 适配文件版本，独立于模型版本；新增供应商应填写，缺省仅兼容旧文件。 */
  version?: string;
  apiUrl?: string;
  /**
   * 媒体模型列表 GET 地址，使用配置的 apiKey 作为 Bearer 凭据，返回 { data: 模型数组 }。
   * 模型须含 id，type 可由 URL 的 type 参数或同名已有模型补全。
   * 可选 modelInfo 对象提供模型能力（如 mode、audio、durationResolutionMap、imageSizes、imageRatios），获取时合并至模型顶层。
   * 提供此字段后可手动获取；部分平台支持手动获取图片、视频、音频，并在有 key 的程序启动时自动更新。
   */
  modelsUrl?: string;
  protocol?: "openai-completions" | "openai-responses" | "anthropic-messages";
  /** 厂商说明的 Markdown 内容。 */
  readme?: string;
  rules: TRules;
  models: ProviderModel[];
  /** 检查供应商适配文件是否有更新。 */
  checkForUpdates?: (this: ProviderContext<ProviderConfig<TRules>>) => Promise<ProviderUpdateInfo>;
  /** 获取更新文件的完整源码；写入与应用由宿主负责。 */
  updateVendor?: (this: ProviderContext<ProviderConfig<TRules>>) => Promise<string>;
  /**
   * 只读估价，不创建生成任务或扣费。request.type 区分图片、视频和音频。
   * 参考素材只传元信息，不传文件内容或地址；其余参数与对应生成请求一致。
   * 返回 { price, tips }，由供应商自由提供价格展示文本与提示；null 表示当前参数无法估价，节点保留占位。
   */
  getPrice?: (this: ProviderContext<ProviderConfig<TRules>>, request: ProviderPriceRequest) => Promise<ProviderPrice | null>;
  /** 查询当前配置账户的余额；计价单位由供应商返回。 */
  getBalance?: (this: ProviderContext<ProviderConfig<TRules>>) => Promise<ProviderBalance>;
  /** 未实现的方法保持缺省，调用方据此判断能力是否可用。 */
  generateImage?: GenerateMedia<ImageRequest, ProviderConfig<TRules>>;
  generateVideo?: GenerateMedia<VideoRequest, ProviderConfig<TRules>>;
  generateAudio?: GenerateMedia<AudioRequest, ProviderConfig<TRules>>;
  /** 可选的独立提示词预处理；宿主只在用户授权后调用，不能并入 generateVideo 自动执行。 */
  videoPromptEnhancer?: VideoPromptEnhancer & ThisType<ProviderContext<ProviderConfig<TRules>>>;
  /**
   * 查询 generate* 返回的任务句柄；返回句柄的供应商必须实现，宿主据此独立轮询并在重启后续轮询。
   * 只做只读查询，不得创建新任务；不可重试错误返回 failed，瞬时错误返回 attempt_failed 交宿主有界重试。
   */
  getJob?: (this: ProviderContext<ProviderConfig<TRules>>, request: ProviderJobRequest) => Promise<ProviderJobResult>;
  /** 可选的供应商媒体预处理；未实现时保持原请求。 */
  processMedia?: (this: ProviderContext<ProviderConfig<TRules>>, request: ImageRequest | VideoRequest | AudioRequest) => Promise<ImageRequest | VideoRequest | AudioRequest>;
}

/** 仅用于展示，不参与余额计算；没有额外提示时 tips 返回空字符串。 */
interface ProviderPrice {
  price: string;
  tips: string;
}

/** 估价专用素材元信息；不包含 base64、二进制、URL 或本地路径。未知字段省略，不能视作 0。 */
interface ProviderPriceReference {
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  /** 参考视频或音频的时长，单位秒；不是输出时长。 */
  duration?: number;
  frameRate?: number;
}

/** 按实际参考素材的类别、数量和元信息计价；mode 仅描述生成模式，不能代替实际参考内容。 */
type ProviderPriceRequest =
  | ({ type: "image"; images?: ProviderPriceReference[]; mask?: ProviderPriceReference } & Omit<ImageRequest, "images" | "mask">)
  | ({ type: "video"; images?: ProviderPriceReference[]; videos?: ProviderPriceReference[]; audios?: ProviderPriceReference[]; firstFrame?: ProviderPriceReference; lastFrame?: ProviderPriceReference } & Omit<VideoRequest, "images" | "videos" | "audios" | "firstFrame" | "lastFrame">)
  | ({ type: "audio"; images?: ProviderPriceReference[]; audios?: (ProviderPriceReference & { text?: string })[] } & Omit<AudioRequest, "images" | "audios">);

interface ProviderBalance {
  balance: number;
  unit: string;
  /** null 表示密钥额度无限制；缺省表示供应商不提供独立密钥额度。 */
  keyBalance?: number | null;
  totalConsumption?: number;
  totalRecharge?: number;
}
