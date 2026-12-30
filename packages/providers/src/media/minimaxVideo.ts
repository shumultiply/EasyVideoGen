const rules = [
  {
    type: "input",
    field: "apiKey" as const,
    title: "API Key",
    value: "",
    props: { type: "password", showPassword: true, autocomplete: "off" },
  },
];

const baseUrl = "https://api.minimax.cn";
const pollInterval = 5000;
const taskTimeout = 15 * 60 * 1000;

function retryAfterMsOf(response: Response) {
  const value = response.headers.get("Retry-After")?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

const successStates = new Set(["succeeded", "success", "succeed", "completed", "complete", "finished", "done"]);
const failureStates = new Set(["failed", "failure", "error", "cancelled", "canceled", "expired", "timeout", "timedout", "rejected"]);

function state(value: unknown): "success" | "failure" | "pending" {
  const status = String(value ?? "").trim().toLowerCase();
  if (successStates.has(status)) return "success";
  if (failureStates.has(status)) return "failure";
  return "pending";
}

// ACT: 版本化 adapter 是协议唯一来源；旧任务没有快照时才回退本地协议表，未登记模型拒绝。
// models 元数据由宿主按字面量解析，因此各模型的 adapter 必须内联；本表只保留无快照任务的协议回退。
const fallbackProtocols: Record<string, string> = {
  "MiniMax-H3": "minimax.v2",
  "MiniMax-H3-Max": "minimax.v2",
  "MiniMax-Hailuo-2.3": "minimax.v1",
  "I2V-01-Director": "minimax.v1",
};

function protocolOf(request: { model: string; adapter?: MediaAdapter }) {
  return request.adapter?.protocol ?? fallbackProtocols[request.model];
}

function extractUrl(input?: MediaInput): string {
  if (!input) return "";
  if (input.type === "url") return input.url;
  if (input.type === "base64") return `data:${input.mimeType};base64,${input.data}`;
  return "";
}

export type ReferencedVideoRequest = VideoRequest & {
  referenceOrder?: ({ type: "image" | "video" | "audio"; index: number; subjectId?: string } | { type: "firstFrame" | "lastFrame" | "text" })[];
};

/**
 * ACT: 转换后的最终正文再按本次真实提交的槽位校验一次：只有 referenceOrder 声明了 subjectId 的图片槽位
 * 才能写成 <Subject N>，场景/产品/首尾帧/视频/音频槽位不能冒充角色；<Picture N>/<Video N>/<Audio N>
 * 也必须指向真实存在的素材。手写字面量 <Subject N> 不能借 {{ref N}} 转换绕过角色槽位。
 */
function assertMinimaxPromptSlots(prompt: string, request: ReferencedVideoRequest) {
  const order = request.referenceOrder ?? [];
  // ACT: 没有 referenceOrder 时没有任何槽位映射可供核对，字面量标记由工具层最终正文校验负责。
  if (!order.length) return;
  const subjectSlots = new Set(order.flatMap(reference => reference.type === "image" && reference.subjectId ? [reference.index + 1] : []));
  for (const match of prompt.matchAll(/<Subject (\d+)>/g)) {
    if (!subjectSlots.has(Number(match[1]))) {
      throw new Error(`最终 Prompt 的 <Subject ${match[1]}> 没有对应的角色参考槽位（场景/产品/首尾帧/视频/音频不能占角色槽位），请重新选择人物参考图或重新编译正文`);
    }
  }
  const pictureSlots = new Set(order.flatMap(reference => reference.type === "image" ? [reference.index + 1] : []));
  for (const match of prompt.matchAll(/<Picture (\d+)>/g)) {
    const number = Number(match[1]);
    if (number === 1 && request.firstFrame) continue;
    if (!pictureSlots.has(number)) throw new Error(`最终 Prompt 声明了不存在的图片槽位 <Picture ${match[1]}>，请重新选择参考素材`);
  }
  const videoSlots = new Set(order.flatMap(reference => reference.type === "video" ? [reference.index + 1] : []));
  for (const match of prompt.matchAll(/<Video (\d+)>/g)) {
    if (!videoSlots.has(Number(match[1]))) throw new Error(`最终 Prompt 声明了不存在的视频槽位 <Video ${match[1]}>，请重新选择参考视频`);
  }
  const audioSlots = new Set(order.flatMap(reference => reference.type === "audio" ? [reference.index + 1] : []));
  for (const match of prompt.matchAll(/<Audio (\d+)>/g)) {
    if (!audioSlots.has(Number(match[1]))) throw new Error(`最终 Prompt 声明了不存在的音频槽位 <Audio ${match[1]}>，请重新选择参考音频`);
  }
}

export function minimaxPrompt(request: ReferencedVideoRequest) {
  const prompt = request.prompt.replace(/\{\{ref (\d+)\}\}/g, (marker, value: string) => {
    const number = Number(value);
    const reference = request.referenceOrder?.[number - 1];
    if (!reference) throw new Error(`引用标记 ${marker} 缺少素材映射，请更新视频节点或提供 referenceOrder`);
    if (reference.type === "text") return `参考 ${number}`;
    if (reference.type === "firstFrame" || reference.type === "lastFrame") {
      if (!request[reference.type]) throw new Error(`引用标记 ${marker} 对应的首尾帧未提交`);
      return reference.type === "firstFrame" ? "首帧画面" : "尾帧画面";
    }
    if (!("index" in reference)) throw new Error(`引用标记 ${marker} 的素材类型无效`);
    if (!Number.isSafeInteger(reference.index) || reference.index < 0 || !request[`${reference.type}s`]?.[reference.index]) {
      throw new Error(`引用标记 ${marker} 对应的素材未提交，请重新选择引用`);
    }
    // ACT: <Subject N> 只来自角色 reference_image 的稳定 subjectId；场景/产品图用 <Picture N>，
    // 首尾帧、视频和音频不占角色槽位。不得按图片数量或数组位置推断人物身份。
    if (reference.type === "video") return `<Video ${reference.index + 1}>`;
    if (reference.type === "audio") return `<Audio ${reference.index + 1}>`;
    return reference.subjectId ? `<Subject ${reference.index + 1}>` : `<Picture ${reference.index + 1}>`;
  });
  assertMinimaxPromptSlots(prompt, request);
  return prompt;
}

function buildV2Content(request: VideoRequest, prompt: string): Record<string, unknown>[] {
  const content: Record<string, unknown>[] = [{ type: "text", text: prompt }];
  if (request.firstFrame) content.push({ type: "image_url", image_url: { url: extractUrl(request.firstFrame) }, role: "first_frame" });
  if (request.lastFrame) content.push({ type: "image_url", image_url: { url: extractUrl(request.lastFrame) }, role: "last_frame" });
  for (const image of request.images ?? []) {
    content.push({ type: "image_url", image_url: { url: extractUrl(image) }, role: "reference_image" });
  }
  for (const video of request.videos ?? []) {
    content.push({ type: "video_url", video_url: { url: extractUrl(video) }, role: "reference_video" });
  }
  for (const audio of request.audios ?? []) {
    content.push({ type: "audio_url", audio_url: { url: extractUrl(audio) }, role: "reference_audio" });
  }
  return content;
}

const contextIrTimeout = 3 * 60 * 1000;
// ACT: 与下方 MiniMax-H3 models.ratios 保持一致；模型元数据必须是字面量，不能引用同一个常量。
const contextIrRatios = new Set(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]);
const contextIrRatioText = "21:9、16:9、4:3、1:1、3:4、9:16";

function contextIrContractError(message: string) {
  return Object.assign(new Error(message), { code: "CONTEXT_IR_CONTRACT" });
}

function isSupportedContextIrRatio(value: string) {
  return contextIrRatios.has(value.trim().toLowerCase());
}

// ACT: H3-Context-IR 的请求合同按实际提交的媒体内容区分，不只依赖可省略的 mode：
// T2VA 没有任何视觉/参考素材，ratio 必填且不能 adaptive；I2VA 有首/尾帧，比例由图片决定；
// R2VA 有 reference_image/video/audio，ratio 可选并按官方默认 adaptive。这里只做纯预检，
// 不读媒体、不发请求；ContextIR 与后续视频提交始终使用同一个 resolved ratio。
function validateContextIrRequest(request: VideoPromptEnhancementRequest) {
  const hasFrame = request.hasFirstFrame || request.hasLastFrame;
  const hasReference = request.imageCount > 0 || request.videoCount > 0 || request.audioCount > 0;
  if (hasFrame || hasReference) return;
  const source = request.sourceRatio?.trim();
  const ratio = request.ratio?.trim();
  if (source && source.toLowerCase() === "adaptive") {
    throw contextIrContractError(`T2VA 的 ContextIR 不接受 adaptive 比例；请显式设置 ratio（${contextIrRatioText}）后重试`);
  }
  if (source && !isSupportedContextIrRatio(source)) {
    throw contextIrContractError(`T2VA 的 ContextIR 比例「${source}」不合法；请显式设置 ratio（${contextIrRatioText}）后重试`);
  }
  if (!ratio) {
    throw contextIrContractError(`T2VA 的 ContextIR 需要显式 ratio；当前没有可用比例，请设置 ${contextIrRatioText} 之一后重试`);
  }
  if (ratio.toLowerCase() === "adaptive") {
    throw contextIrContractError(`T2VA 的 ContextIR 不接受 adaptive 比例；请显式设置 ratio（${contextIrRatioText}）后重试`);
  }
  if (!isSupportedContextIrRatio(ratio)) {
    throw contextIrContractError(`T2VA 的 ContextIR 比例「${ratio}」不受支持；请设置 ${contextIrRatioText} 之一后重试`);
  }
}

function contextIrEnabledFor(request: VideoPromptEnhancementRequest, config: Record<string, unknown>) {
  return request.model === "MiniMax-H3" && request.promptLocked !== true && config.contextIr === true;
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// ACT: ContextIR 是视频生成前独立、单独按 token 计费的提示词编译步骤；这里只提交一次并查询同一个任务，
// 不在任何分支自动重试或重复提交。4xx 是创建前明确拒绝；网络异常、5xx/429、缺任务 ID、轮询超时都可能是
// 已受理但状态不明，返回 unknown 由宿主阻止后续视频提交，不能静默回落再发起一次可能计费的请求。
async function runContextIr(ctx: ProviderContext<ProviderConfig<typeof rules>>, request: VideoRequest, apiKey: string, signal: AbortSignal): Promise<VideoPromptEnhancement> {
  let response: Response;
  try {
    response = await ctx.tool.fetch(`${baseUrl}/v2/h3_context_ir`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: request.model,
        content: buildV2Content(request, request.prompt),
        duration: request.duration || 5,
        // ACT: 与后续视频提交使用同一个 request.ratio；Agent 确认的 ContextIR 路径会在授权前用
        // validateContextIrRequest 保证 T2VA 必填，自动增强路径保持“失败回落原文”的行为。
        ...(request.ratio ? { ratio: request.ratio } : {}),
      }),
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    return { status: "unknown", error: `ContextIR 请求状态不明：${messageOf(error)}` };
  }
  if (!response.ok) {
    const detail = await response.text().then(text => ctx.tool.errorMessage(text)).catch(() => "");
    const message = `ContextIR 提交失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`;
    return response.status >= 400 && response.status < 500 ? { status: "failed", error: message } : { status: "unknown", error: message };
  }
  let created: { task_id?: string };
  try {
    created = (await response.json()) as { task_id?: string };
  } catch (error) {
    return { status: "unknown", error: `ContextIR 已提交但响应无法解析，任务状态不明：${messageOf(error)}` };
  }
  const taskId = typeof created.task_id === "string" ? created.task_id.trim() : "";
  if (!taskId) return { status: "unknown", error: "ContextIR 已提交但供应商未返回任务 ID，无法确认任务状态" };

  const queryUrl = `${baseUrl}/v2/query/video_generation/${encodeURIComponent(taskId)}?task_type=h3_context_ir`;
  const startedAt = Date.now();
  let lastError = "";
  while (Date.now() - startedAt < contextIrTimeout) {
    await wait(pollInterval, signal);
    let query: Response;
    try {
      query = await ctx.tool.fetch(queryUrl, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, signal });
    } catch (error) {
      if (signal.aborted) throw error;
      lastError = messageOf(error);
      continue;
    }
    if (!query.ok) {
      lastError = `HTTP ${query.status}`;
      continue;
    }
    let payload: Record<string, unknown>;
    try {
      payload = (await query.json()) as Record<string, unknown>;
    } catch (error) {
      lastError = messageOf(error);
      continue;
    }
    const task = (payload.task && typeof payload.task === "object" ? payload.task : payload) as Record<string, unknown>;
    if (state(task.status) === "failure") {
      const detail = ctx.tool.errorMessage(task.error);
      return { status: "failed", error: `ContextIR 任务失败${detail ? `：${detail}` : ""}` };
    }
    const content = (task.content && typeof task.content === "object" ? task.content : {}) as Record<string, unknown>;
    const prompt = typeof content.prompt === "string" ? content.prompt.trim() : "";
    if (prompt) {
      // ACT: 只保留供应商真实返回的 usage；缺失就省略，不猜测 token 数或费用。
      const usage = [task.usage, payload.usage, content.usage].find(item => item && typeof item === "object" && !Array.isArray(item)) as Record<string, unknown> | undefined;
      return { status: "succeeded", prompt, ...(usage ? { usage } : {}) };
    }
    if (state(task.status) === "success") return { status: "failed", error: "ContextIR 任务已完成但未返回增强 Prompt" };
  }
  return {
    status: "unknown",
    error: `ContextIR 轮询超时（${Math.round(contextIrTimeout / 1000)} 秒）${lastError ? `，最后一次查询错误：${lastError}` : ""}`,
    taskId,
  };
}

// ACT: 非 Agent 确认路径（手动节点、asset、productShot）自动增强，失败或状态不明时回落原正文。
// 状态不明时也只提交一次视频，不再重试 ContextIR；Agent 剧情镜头必须在宿主确认后走 videoPromptEnhancer。
async function enhancePromptWithContextIr(ctx: ProviderContext<ProviderConfig<typeof rules>>, request: VideoRequest, apiKey: string, signal: AbortSignal): Promise<string> {
  try {
    const outcome = await runContextIr(ctx, request, apiKey, signal);
    return outcome.status === "succeeded" ? outcome.prompt : request.prompt;
  } catch (error) {
    if (signal.aborted) throw error;
    return request.prompt;
  }
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

// ACT: 各 V2 模型的兜底分辨率与下方 models 中 defaults.resolution 一一对应；新增 V2 模型时在此补登，禁止按模型名嗅探。
const v2FallbackResolution: Record<string, string> = { "MiniMax-H3": "2K", "MiniMax-H3-Max": "768P" };

export default {
  id: "minimaxVideo",
  label: "MiniMax 视频生成",
  version: "2.2.0",
  readme: "MiniMax 官方视频接口，V2 支持 H3/H3-Max 文生视频、首尾帧与多模态参考，并支持原生音频（generate_audio 默认开启，可显式关闭）；V1 仅保留图生视频。生成结果链接有效期以官方为准，请及时下载保存。MiniMax API 不暴露视频模型列表，本页使用内置静态能力表，可按需手动补全。配置 contextIr=true 时，H3 视频会在生成前调用独立的 ContextIR 提示词编译，按 token 单独计费；Agent 剧情镜头会先单独确认 ContextIR，再展示其实际返回并锁定的增强正文；取消视频生成不退还已经发生的 ContextIR 费用。",
  rules,
  models: [
    // 能力核对（H3/H3-Max）：https://platform.minimax.cn/docs/api-reference/video-generation-v2-create.md（2026-12-19）
    {
      id: "MiniMax-H3",
      label: "MiniMax-H3 (全功能 V2)",
      type: "video",
      adapter: { protocol: "minimax.v2", prompt: "minimaxH3Base", revision: 1 },
      mode: ["text", "singleImage", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]],
      // ACT: 官方 generate_audio 默认 true、可显式关闭；H3 不再是“无音频”模型。
      audio: "optional",
      ratios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      disabledParams: ["negativePrompt"],
      durationResolutionMap: [
        { duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["768P", "2K"] },
      ],
      // ACT: 与 generateVideo 的兜底一致（默认 5 秒 / 2K），让未指定参数的请求可审计。
      defaults: { duration: 5, resolution: "2K" },
      mismatchPolicy: "clamp",
    },
    {
      id: "MiniMax-H3-Max",
      label: "MiniMax-H3-Max (极速 V2)",
      type: "video",
      adapter: { protocol: "minimax.v2", prompt: "minimaxH3Base", revision: 1 },
      mode: ["text", "singleImage", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]],
      audio: "optional",
      ratios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      disabledParams: ["negativePrompt"],
      durationResolutionMap: [
        { duration: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["480P", "768P"] },
      ],
      defaults: { duration: 5, resolution: "768P" },
      mismatchPolicy: "clamp",
    },
    {
      id: "MiniMax-Hailuo-2.3",
      label: "MiniMax-Hailuo-2.3 (V1)",
      type: "video",
      adapter: { protocol: "minimax.v1", prompt: "minimaxV1", revision: 1 },
      mode: ["text", "singleImage"],
      audio: false,
      durationResolutionMap: [
        { duration: [6], resolution: ["768P", "1080P"] },
        { duration: [10], resolution: ["768P"] },
      ],
      // ACT: V1 协议只提交首帧、时长与分辨率，比例和音频参数会被静默忽略，需在能力层收敛。
      disabledParams: ["ratio", "generateAudio", "negativePrompt"],
      mismatchPolicy: "clamp",
    },
    {
      id: "I2V-01-Director",
      label: "I2V-01-Director (图生视频 V1)",
      type: "video",
      adapter: { protocol: "minimax.v1", prompt: "minimaxV1", revision: 1 },
      mode: ["singleImage"],
      audio: false,
      durationResolutionMap: [
        { duration: [6], resolution: ["720P"] },
      ],
      disabledParams: ["ratio", "generateAudio", "negativePrompt"],
      mismatchPolicy: "clamp",
    },
  ],

  // ACT: Agent 剧情镜头先由宿主单独授权并执行 ContextIR，再把增强正文写回最终确认卡；这里复用同一份
  // minimaxPrompt 标记转换与 buildV2Content，保证预处理和视频提交使用同一模型、adapter、时长、比例和参考媒体。
  videoPromptEnhancer: {
    enabled(this: ProviderContext<ProviderConfig<typeof rules>>, request: VideoPromptEnhancementRequest) {
      return contextIrEnabledFor(request, this.config as Record<string, unknown>);
    },
    validate(this: ProviderContext<ProviderConfig<typeof rules>>, request: VideoPromptEnhancementRequest) {
      if (!contextIrEnabledFor(request, this.config as Record<string, unknown>)) return;
      validateContextIrRequest(request);
    },
    async run(this: ProviderContext<ProviderConfig<typeof rules>>, request: VideoRequest): Promise<VideoPromptEnhancement> {
      const check: VideoPromptEnhancementRequest = {
        model: request.model,
        ...(request.ratio !== undefined ? { ratio: request.ratio } : {}),
        ...(request.promptLocked ? { promptLocked: true } : {}),
        hasFirstFrame: Boolean(request.firstFrame),
        hasLastFrame: Boolean(request.lastFrame),
        imageCount: request.images?.length ?? 0,
        videoCount: request.videos?.length ?? 0,
        audioCount: request.audios?.length ?? 0,
      };
      if (!contextIrEnabledFor(check, this.config as Record<string, unknown>)) {
        return { status: "failed", error: "当前请求未启用 ContextIR 预处理" };
      }
      // ACT: run 是供应商公共边界，网络请求前再执行同一个纯预检；首次授权前还会由宿主调用 validate
      // 并带上能力层收敛前的 sourceRatio，识别 adaptive/非法值。
      validateContextIrRequest(check);
      const apiKey = this.config.apiKey?.trim();
      if (!apiKey) return { status: "failed", error: "请填写 MiniMax API Key" };
      // ACT: 标记映射错误发生在任何网络请求之前，属于创建前确定失败，可以带警告回落原正文。
      let translated: VideoRequest;
      try {
        translated = { ...request, prompt: minimaxPrompt(request as ReferencedVideoRequest) };
      } catch (error) {
        return { status: "failed", error: messageOf(error) };
      }
      const timeout = AbortSignal.timeout(contextIrTimeout + 30_000);
      const signal = this.signal ? AbortSignal.any([timeout, this.signal]) : timeout;
      return runContextIr(this, translated, apiKey, signal);
    },
  },

  async generateVideo(this: ProviderContext<ProviderConfig<typeof rules>>, request: VideoRequest): Promise<MediaAsset[] | ProviderJobHandle> {
    this.signal?.throwIfAborted();
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) throw new Error("请填写 MiniMax API Key");
    if (!request.prompt?.trim()) throw new Error("提示词不能为空");
    if (request.negativePrompt?.trim()) throw new Error("当前 MiniMax 适配器不支持独立负向提示词；请改为正向描述或切换支持负向提示词的模型");

    const protocol = protocolOf(request);
    if (!protocol) throw new Error(`MiniMax 模型 ${request.model} 未登记版本化 adapter，已拒绝提交`);
    const isV1 = protocol === "minimax.v1";
    if (!isV1 && protocol !== "minimax.v2") throw new Error(`MiniMax 模型 ${request.model} 的协议 ${protocol} 没有适配器实现`);
    if (isV1 && /\{\{ref \d+\}\}/.test(request.prompt)) {
      throw new Error("MiniMax V1 模型不支持 {{ref N}} 参考标记，请移除标记或改用 MiniMax-H3/H3-Max V2");
    }
    const signal = this.signal ? AbortSignal.any([AbortSignal.timeout(taskTimeout), this.signal]) : AbortSignal.timeout(taskTimeout);
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

    let url = "";
    let body: Record<string, unknown> = {};

    if (isV1) {
      const firstFrame = request.firstFrame ?? request.images?.[0];
      const imageUrl = extractUrl(firstFrame);
      const canTextToVideo = request.model === "MiniMax-Hailuo-2.3";
      if (!imageUrl && !canTextToVideo) throw new Error("V1 图生视频模型必须提供首帧图片");
      url = `${baseUrl}/v1/video_generation`;
      body = {
        model: request.model,
        prompt: request.prompt,
        ...(imageUrl ? { first_frame_image: imageUrl } : {}),
      };
      if (request.duration) body.duration = request.duration;
      if (request.resolution) body.resolution = request.resolution;
    } else {
      url = `${baseUrl}/v2/video_generation`;
      const translatedRequest = { ...request, prompt: minimaxPrompt(request as ReferencedVideoRequest) };
      let prompt = translatedRequest.prompt;
      // ACT: 已完成最终确认并锁定的正文只允许必要的确定性 {{ref N}} 转换，禁止再调用 ContextIR 改写；
      // 未锁定的手动节点/asset/productShot 保持原本的自动增强行为。
      if (request.promptLocked !== true && request.model === "MiniMax-H3" && (this.config as Record<string, unknown>).contextIr === true) {
        prompt = await enhancePromptWithContextIr(this, translatedRequest, apiKey, signal);
      }
      const content = buildV2Content(translatedRequest, prompt);
      body = {
        model: request.model,
        content,
        resolution: request.resolution ?? v2FallbackResolution[request.model] ?? "2K",
        duration: request.duration || 5,
      };
      if (request.ratio) body.ratio = request.ratio;
      // ACT: 官方 generate_audio 默认 true；显式发送，保证“有声”是可审计的交付合同。
      body.generate_audio = request.generateAudio ?? true;
      // ACT: watermark 尚未提供 UI 开关，不发送；官方默认不加。
    }

    const response = await this.tool.fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
    if (!response.ok) {
      const detail = this.tool.errorMessage(await response.text());
      const retryAfterMs = retryAfterMsOf(response);
      throw Object.assign(new Error(`提交 MiniMax 视频任务失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`), retryAfterMs !== undefined ? { retryAfterMs } : {});
    }

    const created = (await response.json()) as { task_id?: string };
    const taskId = created.task_id;
    if (!taskId) throw new Error("MiniMax 未返回任务 ID");

    // ACT: V1/V2 提交成功都立即返回句柄，由宿主独立轮询并在进程重启后按 providerJobId 续查；
    // V1 的 task_id 本身可用于 /v1/query/video_generation 查询，不再在适配器内部私有轮询。
    return { providerJobId: String(taskId) };
  },

  async getJob(this: ProviderContext<ProviderConfig<typeof rules>>, request: ProviderJobRequest): Promise<ProviderJobResult> {
    this.signal?.throwIfAborted();
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) throw new Error("请填写 MiniMax API Key");
    // ACT: V1 的 task_id 可通过官方 query 接口续查；查完 file_id 还要换一次下载地址。
    if (protocolOf(request) === "minimax.v1") {
      const queryUrl = `${baseUrl}/v1/query/video_generation?task_id=${encodeURIComponent(request.providerJobId)}`;
      const query = await this.tool.fetch(queryUrl, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, signal: this.signal });
      if (!query.ok) {
        const detail = this.tool.errorMessage(await query.text());
        const message = `查询 MiniMax V1 视频任务失败（HTTP ${query.status}）${detail ? `：${detail}` : ""}`;
        const retryAfterMs = retryAfterMsOf(query);
        // 查询失败只说明暂未读到原订单，保留句柄继续退避查询。
        return { status: "attempt_failed", error: message, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
      }
      const payload = (await query.json()) as Record<string, unknown>;
      const detail = this.tool.errorMessage(payload.base_resp);
      if (state(payload.status) === "failure") return { status: "failed", error: `MiniMax V1 生成失败${detail ? `：${detail}` : ""}` };
      const fileId = typeof payload.file_id === "string" ? payload.file_id : "";
      if (!fileId) {
        return state(payload.status) === "success"
          ? { status: "attempt_failed", error: "MiniMax V1 任务已完成但暂未返回 file_id" }
          : { status: String(payload.status ?? "").toLowerCase() === "processing" ? "started" : "pending" };
      }
      const retrieveUrl = `${baseUrl}/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`;
      const file = await this.tool.fetch(retrieveUrl, { headers: { Authorization: `Bearer ${apiKey}` }, signal: this.signal });
      if (!file.ok) {
        const fileDetail = this.tool.errorMessage(await file.text());
        return { status: "attempt_failed", error: `MiniMax V1 换下载地址失败（HTTP ${file.status}）${fileDetail ? `：${fileDetail}` : ""}` };
      }
      const data = (await file.json()) as { file?: { download_url?: string } };
      const downloadUrl = data.file?.download_url;
      if (!downloadUrl) return { status: "attempt_failed", error: "MiniMax V1 文件记录已完成但暂未返回下载地址" };
      return { status: "succeeded", assets: [{ mediaType: "video", type: "url", url: downloadUrl }] };
    }

    const queryUrl = `${baseUrl}/v2/query/video_generation/${encodeURIComponent(request.providerJobId)}`;
    const query = await this.tool.fetch(queryUrl, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, signal: this.signal });
    if (!query.ok) {
      const detail = this.tool.errorMessage(await query.text());
      const message = `查询 MiniMax 视频任务失败（HTTP ${query.status}）${detail ? `：${detail}` : ""}`;
      const retryAfterMs = retryAfterMsOf(query);
      // 查询 HTTP 错误不是供应商业务失败（包括 404、鉴权/配置错误）；保留原句柄继续核对。
      return { status: "attempt_failed", error: message, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    }

    const payload = (await query.json()) as Record<string, unknown>;
    const task = (payload.task && typeof payload.task === "object" ? payload.task : payload) as Record<string, unknown>;
    const content = (task.content && typeof task.content === "object" ? task.content : {}) as Record<string, unknown>;
    if (typeof content.url === "string" && content.url) {
      return { status: "succeeded", assets: [{ mediaType: "video", type: "url", url: content.url }] };
    }
    const status = String(task.status ?? "").trim().toLowerCase();
    if (state(status) === "failure") {
      const detail = this.tool.errorMessage(task.error);
      return { status: "failed", error: `MiniMax 生成失败${detail ? `：${detail}` : ""}` };
    }
    if (["queued", "queueing", "pending", "created", "waiting"].includes(status)) return { status: "pending" };
    if (["running", "processing", "generating"].includes(status)) return { status: "started" };
    // ACT: 完成态却暂无下载地址、或未知状态都按瞬时异常处理，交宿主有界重试，避免误判成功或立即失败。
    return { status: "attempt_failed", error: state(status) === "success" ? "MiniMax 任务已完成但暂未返回视频地址" : `MiniMax 返回未知任务状态：${status || "空"}` };
  },
} satisfies ProviderDefinition<typeof rules>;
