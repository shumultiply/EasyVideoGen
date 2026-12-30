const rules = [
  {
    type: "input",
    field: "apiKey" as const,
    title: "API Key",
    value: "",
    props: { type: "password", showPassword: true, autocomplete: "off" },
  },
];

const baseUrl = "https://ark.cn-beijing.volces.com/api/v3";
const taskTimeout = 20 * 60 * 1000;

function retryAfterMsOf(response: Response) {
  const value = response.headers.get("Retry-After")?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

const modelLimits: Record<string, { duration: [number, number]; resolutions: string[] }> = {
  "doubao-seedance-2-5-260628": { duration: [4, 30], resolutions: ["480p", "720p", "1080p"] },
  "doubao-seedance-2-0-260128": { duration: [4, 15], resolutions: ["480p", "720p", "1080p", "4k"] },
};
const ratios = new Set(["16:9", "4:3", "1:1", "3:4", "9:16", "21:9", "adaptive"]);

// ACT: models 由宿主按 JSON 字面量解析，模型项里的 adapter 必须内联；本表只给无
// adapter 快照的外部调用回退，不能反过来被 models 引用。
const fallbackAdapters: Record<string, MediaAdapter> = {
  "doubao-seedance-2-5-260628": { protocol: "ark.contentGeneration.v3", prompt: "seedance25", revision: 1 },
  "doubao-seedance-2-0-260128": { protocol: "ark.contentGeneration.v3", prompt: "seedance20", revision: 1 },
};

function adapterOf(request: VideoRequest) {
  return request.adapter ?? fallbackAdapters[request.model];
}
const successStates = new Set(["succeeded", "success", "succeed", "completed", "complete", "finished", "done"]);
const failureStates = new Set(["failed", "failure", "error", "cancelled", "canceled", "expired", "timeout", "timedout", "rejected"]);

function state(value: unknown): "success" | "failure" | "pending" {
  const status = String(value ?? "").trim().toLowerCase();
  if (successStates.has(status)) return "success";
  if (failureStates.has(status)) return "failure";
  return "pending";
}

function extractUrl(input?: MediaInput): string {
  if (!input) return "";
  if (input.type === "url") return input.url;
  if (input.type === "base64") return `data:${input.mimeType};base64,${input.data}`;
  return "";
}

type ReferencedVideoRequest = VideoRequest & {
  referenceOrder?: ({ type: "image" | "video" | "audio"; index: number } | { type: "firstFrame" | "lastFrame" | "text" })[];
};

type SubjectReferencedVideoRequest = VideoRequest & {
  referenceOrder?: ({ type: "image" | "video" | "audio"; index: number; subjectId?: string } | { type: "firstFrame" | "lastFrame" | "text" })[];
};

/** 还需要在最终正文补身份映射的角色图片槽位：正文已有同一行「图片N + subjectId」映射时不再重复。 */
function missingSubjectMappings(request: SubjectReferencedVideoRequest, label: "图片" | "图") {
  const lines = request.prompt.split(/\r?\n/);
  return (request.referenceOrder ?? []).flatMap(reference => {
    if (reference.type !== "image" || !reference.subjectId) return [];
    const slot = reference.index + 1;
    const labels = label === "图" ? [`图${slot}`, `图片${slot}`] : [`图片${slot}`];
    const mapped = lines.some(line => line.includes(reference.subjectId!) && labels.some(item => line.includes(item)));
    return mapped ? [] : [{ subjectId: reference.subjectId, slot }];
  });
}

export function seedancePrompt(request: ReferencedVideoRequest, mode: VideoMode) {
  // ACT: singleImage 现在按首帧提交（节点与直连工具都会补 firstFrame），标记校验与比例收敛都要按首帧任务处理，
  // 否则含 {{ref N}} 的提示词会被判成「首尾帧未提交」。
  const isFrames = mode === "singleImage" || mode === "startEndRequired" || mode === "endFrameOptional" || mode === "startFrameOptional";
  const prompt = request.prompt.replace(/\{\{ref (\d+)\}\}/g, (marker, number: string) => {
    const reference = request.referenceOrder?.[Number(number) - 1];
    if (!reference) throw new Error(`引用标记 ${marker} 缺少素材映射，请更新视频节点或提供 referenceOrder`);
    if (reference.type === "text") return `参考 ${Number(number)}`;
    if (reference.type === "firstFrame" || reference.type === "lastFrame") {
      if (!isFrames || !request[reference.type]) throw new Error(`引用标记 ${marker} 对应的首尾帧未提交`);
      return `图片${reference.type === "lastFrame" && request.firstFrame ? 2 : 1}`;
    }
    if (!("index" in reference)) throw new Error(`引用标记 ${marker} 的素材类型无效`);
    const media = { image: request.images, video: request.videos, audio: request.audios };
    const labels = { image: "图片", video: "视频", audio: "音频" };
    const included = Array.isArray(mode) || (reference.type === "image"
      && (mode === "singleImage" || (isFrames && !request.firstFrame && !request.lastFrame)));
    if (!included || !Number.isSafeInteger(reference.index) || reference.index < 0 || !media[reference.type]?.[reference.index]) {
      throw new Error(`引用标记 ${marker} 对应的素材未提交，请重新选择引用`);
    }
    return `${labels[reference.type]}${reference.index + 1}`;
  });
  // ACT: Seedance 正文用「图片N」指代参考图；显式 subjectId 必须映射进最终供应商正文，不能只留泛化的图片编号。
  const missing = missingSubjectMappings(request, "图片");
  if (!missing.length) return prompt;
  return `${prompt}\n\n角色身份映射：${missing.map(item => `${item.subjectId} 使用图片${item.slot}`).join("；")}。`;
}

export default {
  id: "volcengineSeedance",
  label: "火山引擎 Seedance",
  version: "1.2.0",
  readme: "火山方舟 Seedance 视频生成。与文本「火山引擎」共用同一把 Ark API Key，但需在此单独填写。账户可用余额须大于 200 元并已开通所选模型。生成结果中的 content.video_url 仅 24 小时有效，请及时下载保存。火山模型发现接口 ListFoundationModels 需要 AK/SK 控制面凭据，当前仅配置 Ark API Key 时使用内置静态能力表。",
  rules,
  models: [
    {
      id: "doubao-seedance-2-5-260628",
      label: "Doubao Seedance 2.5",
      type: "video",
      adapter: { protocol: "ark.contentGeneration.v3", prompt: "seedance25", revision: 1 },
      mode: ["text", "singleImage", "startEndRequired", ["imageReference:30", "videoReference:10", "audioReference:10"]],
      audio: "optional",
      disabledParams: ["negativePrompt"],
      ratios: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      durationResolutionMap: [
        { duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], resolution: ["480p", "720p", "1080p"] },
      ],
      // ACT: 与 generateVideo 的兜底一致（默认 5 秒 / 720p），让未指定参数的请求可审计。
      defaults: { duration: 5, resolution: "720p" },
      mismatchPolicy: "clamp",
    },
    {
      id: "doubao-seedance-2-0-260128",
      label: "Doubao Seedance 2.0 (最高 4K)",
      type: "video",
      adapter: { protocol: "ark.contentGeneration.v3", prompt: "seedance20", revision: 1 },
      mode: ["text", "singleImage", "startEndRequired", ["imageReference:9", "videoReference:3", "audioReference:3"]],
      audio: "optional",
      disabledParams: ["negativePrompt"],
      ratios: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      durationResolutionMap: [
        { duration: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["480p", "720p", "1080p", "4k"] },
      ],
      defaults: { duration: 5, resolution: "720p" },
      mismatchPolicy: "clamp",
    },
  ],

  async generateVideo(this: ProviderContext<ProviderConfig<typeof rules>>, request: ReferencedVideoRequest): Promise<ProviderJobHandle> {
    this.signal?.throwIfAborted();
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) throw new Error("请填写火山引擎 Ark API Key（可与文本「火山引擎」使用同一把 Key，但需在此单独填写）");
    if (!request.prompt?.trim()) throw new Error("提示词不能为空");
    if (request.negativePrompt?.trim()) throw new Error("当前 Seedance 适配器不支持独立负向提示词；请改为正向描述或切换支持负向提示词的模型");

    const adapter = adapterOf(request);
    if (!adapter) throw new Error(`Seedance 模型 ${request.model} 未登记版本化 adapter，已拒绝提交`);
    if (adapter.protocol !== "ark.contentGeneration.v3") throw new Error(`Seedance 模型 ${request.model} 的协议 ${adapter.protocol} 没有适配器实现`);
    const limits = modelLimits[request.model];
    if (!limits) throw new Error(`不支持的 Seedance 模型：${request.model}`);
    // ACT: Seedance 2.0 仅支持音视频组合参考，不接受纯音频或文本+音频；2.5 的参考能力不同，不能共用判断。
    if (adapter.prompt === "seedance20" && request.audios?.length && !request.images?.length && !request.videos?.length && !request.firstFrame && !request.lastFrame) {
      throw new Error("Seedance 2.0 不支持纯音频或文本+音频参考；请补充图片/视频参考或改用 Seedance 2.5");
    }
    const duration = request.duration ?? 5;
    if (duration < limits.duration[0] || duration > limits.duration[1]) {
      throw new Error(`Seedance 模型 ${request.model} 的时长范围为 ${limits.duration[0]}-${limits.duration[1]} 秒`);
    }
    const resolution = (request.resolution || "720p").toLowerCase();
    if (!limits.resolutions.includes(resolution)) {
      throw new Error(`Seedance 模型 ${request.model} 支持的分辨率为 ${limits.resolutions.join("、")}`);
    }
    if (request.ratio && !ratios.has(request.ratio)) throw new Error(`不支持的画面比例：${request.ratio}`);

    const hasFrame = Boolean(request.firstFrame || request.lastFrame);
    const mode = request.mode ?? (hasFrame ? "endFrameOptional" : request.videos?.length || request.audios?.length ? [] : request.images?.length ? "singleImage" : "text");
    // ACT: 仅转换本次执行副本，保留任务清单中的原始引用标记；Seedance 2.0/2.5 共用原生媒体编号协议。
    const content: Record<string, unknown>[] = [{ type: "text", text: seedancePrompt(request, mode) }];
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

    const body: Record<string, unknown> = { model: request.model, content, duration, resolution, watermark: request.watermark ?? false };
    // ACT: Seedance 2.5 的首帧/首尾帧任务只接受 adaptive；能力层已在确认前归一，这里不能再覆盖显式锁定值。
    if (hasFrame && adapter.prompt === "seedance25") {
      if (request.ratio && request.ratio.trim().toLowerCase() !== "adaptive") {
        throw new Error(`Seedance 2.5 首帧/首尾帧只支持 adaptive，不能按 ${request.ratio} 提交`);
      }
      body.ratio = "adaptive";
    }
    else if (request.ratio) body.ratio = request.ratio;
    if (typeof request.generateAudio === "boolean") body.generate_audio = request.generateAudio;

    const signal = this.signal ? AbortSignal.any([AbortSignal.timeout(taskTimeout), this.signal]) : AbortSignal.timeout(taskTimeout);
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const response = await this.tool.fetch(`${baseUrl}/contents/generations/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const detail = this.tool.errorMessage(await response.text());
      const retryAfterMs = retryAfterMsOf(response);
      throw Object.assign(new Error(`提交 Seedance 视频任务失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}。火山引擎视频生成要求账户可用余额大于 200 元，并已开通所选模型`), retryAfterMs !== undefined ? { retryAfterMs } : {});
    }

    const created = (await response.json()) as { id?: string; task_id?: string };
    const taskId = created.id ?? created.task_id;
    if (!taskId) throw new Error("火山引擎未返回任务 ID");
    // ACT: 提交成功即返回句柄，由宿主独立轮询；这样进程重启后仍能继续查询，不会重复提交计费任务。
    return { providerJobId: String(taskId) };
  },

  async getJob(this: ProviderContext<ProviderConfig<typeof rules>>, request: ProviderJobRequest): Promise<ProviderJobResult> {
    this.signal?.throwIfAborted();
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) throw new Error("请填写火山引擎 Ark API Key（可与文本「火山引擎」使用同一把 Key，但需在此单独填写）");
    const queryUrl = `${baseUrl}/contents/generations/tasks/${encodeURIComponent(request.providerJobId)}`;
    const query = await this.tool.fetch(queryUrl, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, signal: this.signal });
    if (!query.ok) {
      const detail = this.tool.errorMessage(await query.text());
      const message = `查询 Seedance 任务失败（HTTP ${query.status}）${detail ? `：${detail}` : ""}`;
      const retryAfterMs = retryAfterMsOf(query);
      // 查询失败不证明订单失败；保留原句柄继续退避查询，绝不重新提交。
      return { status: "attempt_failed", error: message, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    }

    const payload = (await query.json()) as Record<string, unknown>;
    const content = (payload.content && typeof payload.content === "object" ? payload.content : {}) as Record<string, unknown>;
    if (typeof content.video_url === "string" && content.video_url) {
      // ACT: 平台链接 24 小时失效，宿主会立即下载；这里仅保证直接调用时也返回可下载地址。
      return { status: "succeeded", assets: [{ mediaType: "video", type: "url", url: content.video_url }] };
    }
    const status = String(payload.status ?? "").trim().toLowerCase();
    if (state(status) === "failure") {
      const detail = this.tool.errorMessage(payload.error);
      return { status: "failed", error: `Seedance 生成失败${detail ? `：${detail}` : ""}（生成成功后的视频链接仅 24 小时有效，请及时下载）` };
    }
    if (status === "queued" || status === "pending" || status === "created") return { status: "pending" };
    if (status === "running" || status === "processing") return { status: "started" };
    // ACT: 成功态却没有视频地址或状态未知都按瞬时异常处理，交宿主有界重试，避免误判成功或立即失败。
    return { status: "attempt_failed", error: state(status) === "success" ? "Seedance 任务已完成但暂未返回视频地址" : `Seedance 返回未知任务状态：${status || "空"}` };
  },
} satisfies ProviderDefinition<typeof rules>;
