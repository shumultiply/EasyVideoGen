const rules = [
  {
    type: "input",
    field: "apiKey" as const,
    title: "API Key",
    value: "",
    props: { type: "password", showPassword: true, autocomplete: "off" },
  },
];

const baseUrl = "https://dashscope.aliyuncs.com";
const taskTimeout = 20 * 60 * 1000;

function retryAfterMsOf(response: Response) {
  const value = response.headers.get("Retry-After")?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

const modelLimits: Record<string, { duration: [number, number]; resolutions: string[]; ratios: string[]; defaultRatio: string }> = {
  "wan3.0-video": {
    duration: [2, 30],
    resolutions: ["480P", "720P", "1080P"],
    ratios: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
    defaultRatio: "adaptive",
  },
  "wan2.7-t2v": {
    duration: [2, 15],
    resolutions: ["720P", "1080P"],
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
    defaultRatio: "16:9",
  },
};
// ACT: models 由宿主按 JSON 字面量解析，模型项里的 adapter 必须内联；本表只给无
// adapter 快照的外部调用回退，不能反过来被 models 引用。
const fallbackAdapters: Record<string, MediaAdapter> = {
  "wan3.0-video": { protocol: "dashscope.wan3.media.v1", prompt: "wan30", revision: 1 },
  "wan2.7-t2v": { protocol: "dashscope.wan27.t2v.v1", prompt: "wan27T2v", revision: 1 },
};

/** 只登记已实现且官方可用的协议族；wan2.7-r2v 是另一协议，不并入 t2v。 */
export function supportsAliyunWanModel(id: string) {
  return id === "wan3.0-video" || id.startsWith("wan3.0-video-") || id === "wan2.7-t2v" || id.startsWith("wan2.7-t2v-");
}

function adapterOf(model: string, request?: VideoRequest) {
  if (request?.adapter) return request.adapter;
  if (model === "wan3.0-video" || model.startsWith("wan3.0-video-")) return fallbackAdapters["wan3.0-video"];
  if (model === "wan2.7-t2v" || model.startsWith("wan2.7-t2v-")) return fallbackAdapters["wan2.7-t2v"];
  return undefined;
}

function limitsFor(model: string) {
  return modelLimits[model]
    ?? (model.startsWith("wan3.0-video") ? modelLimits["wan3.0-video"] : model.startsWith("wan2.7-t2v") ? modelLimits["wan2.7-t2v"] : undefined);
}

type ReferencedVideoRequest = VideoRequest & {
  referenceOrder?: ({ type: "image" | "video" | "audio"; index: number; subjectId?: string } | { type: "firstFrame" | "lastFrame" | "text" })[];
};

/** 还需要在最终正文补身份映射的角色图片槽位：正文已有同一行「图N + subjectId」映射时不再重复。 */
function missingSubjectMappings(request: ReferencedVideoRequest) {
  const lines = request.prompt.split(/\r?\n/);
  return (request.referenceOrder ?? []).flatMap(reference => {
    if (reference.type !== "image" || !reference.subjectId) return [];
    const slot = reference.index + 1;
    const mapped = lines.some(line => line.includes(reference.subjectId!) && (line.includes(`图${slot}`) || line.includes(`图片${slot}`)));
    return mapped ? [] : [{ subjectId: reference.subjectId, slot }];
  });
}

// ACT: Wan 官方提示词用「图N/视频N/音频N」指代素材；与 Seedance 的「图片N」不同，方言必须按供应商分支。
export function wanPrompt(request: ReferencedVideoRequest) {
  const prompt = request.prompt.replace(/\{\{ref (\d+)\}\}/g, (marker, number: string) => {
    const reference = request.referenceOrder?.[Number(number) - 1];
    if (!reference) throw new Error(`引用标记 ${marker} 缺少素材映射，请更新视频节点或提供 referenceOrder`);
    if (reference.type === "text") return `参考 ${Number(number)}`;
    if (reference.type === "firstFrame") return "首帧画面";
    if (reference.type === "lastFrame") return "尾帧画面";
    if (!("index" in reference)) throw new Error(`引用标记 ${marker} 的素材类型无效`);
    const media = { image: request.images, video: request.videos, audio: request.audios };
    const labels = { image: "图", video: "视频", audio: "音频" };
    if (!Number.isSafeInteger(reference.index) || reference.index < 0 || !media[reference.type]?.[reference.index]) {
      throw new Error(`引用标记 ${marker} 对应的素材未提交，请重新选择引用`);
    }
    return `${labels[reference.type]}${reference.index + 1}`;
  });
  // ACT: 多人物身份映射必须进入 Wan 最终正文（「图N」指代），与 referenceOrder 的 subjectId→槽位一致。
  const missing = missingSubjectMappings(request);
  if (!missing.length) return prompt;
  return `${prompt}\n\n角色身份映射：${missing.map(item => `${item.subjectId} 使用图${item.slot}`).join("；")}。`;
}

const successStates = new Set(["succeeded", "success", "succeed", "completed", "complete", "finished", "done"]);
const failureStates = new Set(["failed", "failure", "error", "cancelled", "canceled", "expired", "timeout", "timedout", "rejected"]);
const pendingStates = new Set(["pending", "queued", "submitted", "waiting", "created"]);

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


export default {
  id: "aliyunWan",
  label: "阿里云 Wan",
  version: "1.1.0",
  readme: "阿里云百炼通义万相视频生成。与文本「阿里云百炼」使用同一把 DashScope API Key 与同一地域。wan3.0-video 使用 input.media 协议（2-30 秒）；wan2.7-t2v 使用独立文生视频协议（2-15 秒），支持一个音频输入和 negative_prompt。生成结果链接仅 24 小时有效，请及时下载保存。模型列表可自动发现；未收录模型只标注类型，分辨率、时长、比例等参数需手动补全。",
  modelsUrl: "https://dashscope.aliyuncs.com/api/v1/models",
  rules,
  models: [
    {
      id: "wan3.0-video",
      label: "Wan 3.0 视频 (2-30 秒)",
      type: "video",
      adapter: { protocol: "dashscope.wan3.media.v1", prompt: "wan30", revision: 1 },
      mode: ["text", "singleImage", "startEndRequired", ["imageReference:10", "videoReference:5", "audioReference:5"]],
      audio: "optional",
      disabledParams: ["negativePrompt"],
      ratios: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
      durationResolutionMap: [
        { duration: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30], resolution: ["480P", "720P", "1080P"] },
      ],
      // ACT: 与 generateVideo 的兜底一致（默认 5 秒 / 1080P / adaptive），让未指定参数的请求可审计。
      defaults: { duration: 5, resolution: "1080P", ratio: "adaptive" },
      mismatchPolicy: "clamp",
    },
    {
      id: "wan2.7-t2v",
      label: "Wan 2.7 文生视频 (2-15 秒)",
      type: "video",
      adapter: { protocol: "dashscope.wan27.t2v.v1", prompt: "wan27T2v", revision: 1 },
      // ACT: 2.7 支持独立音频输入；未传 audio_url 时会自动配乐/音效，固定有声。
      // 能力核对：https://help.aliyun.com/zh/model-studio/text-to-video-api-reference（2026-12-20）
      mode: ["text", ["audioReference:1"]],
      audio: true,
      ratios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
      durationResolutionMap: [
        { duration: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], resolution: ["720P", "1080P"] },
      ],
      // ACT: 官方没有音频开关，平台不向供应商发送 generateAudio；用户要无声只能后期去音轨。
      defaults: { duration: 5, resolution: "1080P", ratio: "16:9" },
      mismatchPolicy: "clamp",
    },
  ],

  // ACT: 提交后立即返回供应商句柄，由宿主持久轮询（getJob）；进程重启不再丢失订单身份。
  async generateVideo(this: ProviderContext<ProviderConfig<typeof rules>>, request: VideoRequest): Promise<ProviderJobHandle> {
    this.signal?.throwIfAborted();
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) throw new Error("请填写阿里云百炼 DashScope API Key（可与文本「阿里云百炼」使用同一把 Key）");
    if (!request.prompt?.trim()) throw new Error("提示词不能为空");

    const adapter = adapterOf(request.model, request);
    if (!adapter || adapter.protocol !== "dashscope.wan3.media.v1" && adapter.protocol !== "dashscope.wan27.t2v.v1") {
      throw new Error(`Wan 模型 ${request.model} 未登记版本化 adapter，已拒绝提交`);
    }
    const limits = limitsFor(request.model);
    if (!limits) throw new Error(`不支持的 Wan 模型：${request.model}`);
    if (adapter.protocol === "dashscope.wan3.media.v1" && request.negativePrompt?.trim()) {
      throw new Error("wan3.0-video 不支持独立负向提示词；请改为正向描述或改用 wan2.7-t2v");
    }
    const duration = request.duration ?? 5;
    if (duration < limits.duration[0] || duration > limits.duration[1]) {
      throw new Error(`Wan 模型 ${request.model} 的时长范围为 ${limits.duration[0]}-${limits.duration[1]} 秒`);
    }
    const resolution = (request.resolution || "1080P").toUpperCase();
    if (!limits.resolutions.includes(resolution)) {
      throw new Error(`Wan 模型 ${request.model} 支持的分辨率为 ${limits.resolutions.join("、")}`);
    }
    const ratio = request.ratio || limits.defaultRatio;
    if (!limits.ratios.includes(ratio)) throw new Error(`Wan 模型 ${request.model} 不支持画面比例 ${ratio}`);

    // ACT: 平台改写会覆盖编译结果，默认关闭；确有需要时通过 other.promptExtend 显式开启。
    const promptExtend = (request as unknown as { other?: { promptExtend?: unknown } }).other?.promptExtend === true;
    const parameters: Record<string, unknown> = {
      resolution,
      ratio,
      duration,
      prompt_extend: promptExtend,
      watermark: request.watermark ?? false,
    };

    let input: Record<string, unknown>;
    if (adapter.protocol === "dashscope.wan3.media.v1") {
      const media: Record<string, unknown>[] = [];
      if (request.firstFrame) media.push({ type: "first_frame", url: extractUrl(request.firstFrame) });
      if (request.lastFrame) media.push({ type: "last_frame", url: extractUrl(request.lastFrame) });
      for (const image of request.images ?? []) media.push({ type: "reference_image", url: extractUrl(image) });
      for (const video of request.videos ?? []) media.push({ type: "reference_video", url: extractUrl(video) });
      for (const audio of request.audios ?? []) media.push({ type: "reference_audio", url: extractUrl(audio) });
      input = { prompt: wanPrompt(request), ...(media.length ? { media } : {}) };
      if (typeof request.generateAudio === "boolean") parameters.audio = request.generateAudio;
      // ACT: 3.0 不凭空增加 2.7 的 negative_prompt 字段；负面描述只保留在正文。
    } else if (adapter.protocol === "dashscope.wan27.t2v.v1") {
      // ACT: 2.7 独立协议：输入只接受文本与可选音频；图/视频参考和 wan3.0 不是同一协议。
      if (request.firstFrame || request.lastFrame || request.images?.length || request.videos?.length) {
        throw new Error("wan2.7-t2v 不接受图片或视频参考素材；请改用 wan3.0-video，或由用户明确确认不使用参考素材后再生成。系统不会自动删除参考图");
      }
      if ((request.audios?.length ?? 0) > 1) throw new Error("wan2.7-t2v 只支持一个音频输入");
      input = {
        prompt: request.prompt,
        ...(request.audios?.length ? { audio_url: extractUrl(request.audios[0]) } : {}),
        // ACT: 官方 wan2.7 合同把 negative_prompt 放在 input，而不是 parameters。
        ...(request.negativePrompt?.trim() ? { negative_prompt: request.negativePrompt.trim() } : {}),
      };
    } else {
      throw new Error(`Wan 模型 ${request.model} 的协议 ${adapter.protocol} 没有适配器实现`);
    }

    const signal = this.signal ? AbortSignal.any([AbortSignal.timeout(taskTimeout), this.signal]) : AbortSignal.timeout(taskTimeout);
    const headers = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "X-DashScope-Async": "enable",
    };
    const response = await this.tool.fetch(`${baseUrl}/api/v1/services/aigc/video-generation/video-synthesis`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: request.model, input, parameters }),
      signal,
    });
    if (!response.ok) {
      const detail = this.tool.errorMessage(await response.text());
      const retryAfterMs = retryAfterMsOf(response);
      throw Object.assign(new Error(`提交 Wan 视频任务失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`), retryAfterMs !== undefined ? { retryAfterMs } : {});
    }

    const created = (await response.json()) as { output?: { task_id?: string }; task_id?: string };
    const taskId = created.output?.task_id ?? created.task_id;
    if (!taskId) throw new Error("阿里云 Wan 未返回任务 ID");
    // ACT: 拿到供应商句柄立即交回任务层持久化，由宿主独立轮询；进程在轮询期间重启也能按句柄续查，
    // 不会只剩 maybeSent 且无法对账。
    return { providerJobId: String(taskId) };
  },

  // ACT: 只读查询同一 Wan 任务；状态映射沿用同一套口径，链接 24 小时有效，宿主会立即下载。
  async getJob(this: ProviderContext<ProviderConfig<typeof rules>>, request: ProviderJobRequest): Promise<ProviderJobResult> {
    this.signal?.throwIfAborted();
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) throw new Error("请填写阿里云百炼 API Key");
    const queryUrl = `${baseUrl}/api/v1/tasks/${encodeURIComponent(request.providerJobId)}`;
    const query = await this.tool.fetch(queryUrl, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, signal: this.signal });
    if (!query.ok) {
      const detail = this.tool.errorMessage(await query.text());
      const message = `查询 Wan 视频任务失败（HTTP ${query.status}）${detail ? `：${detail}` : ""}`;
      const retryAfterMs = retryAfterMsOf(query);
      // 查询失败只说明暂未读到原订单，不证明订单失败；保留句柄继续退避查询。
      return { status: "attempt_failed", error: message, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    }
    const payload = (await query.json()) as Record<string, unknown>;
    const output = (payload.output && typeof payload.output === "object" ? payload.output : {}) as Record<string, unknown>;
    if (typeof output.video_url === "string" && output.video_url) {
      return { status: "succeeded", assets: [{ mediaType: "video", type: "url", url: output.video_url }] };
    }
    const status = output.task_status ?? payload.task_status;
    if (state(status) === "failure") {
      const detail = this.tool.errorMessage(output) || this.tool.errorMessage(payload);
      return { status: "failed", error: `Wan 生成失败${detail ? `：${detail}` : ""}（生成成功后的视频链接仅 24 小时有效，请及时下载）` };
    }
    if (state(status) === "success") return { status: "attempt_failed", error: "Wan 任务已完成但暂未返回视频地址" };
    const text = String(status ?? "").trim().toLowerCase();
    if (text === "running" || text === "processing" || text === "generating") return { status: "started" };
    if (pendingStates.has(text)) return { status: "pending" };
    // ACT: 未知/缺失状态可能仍已被平台受理，必须保留对账屏障，不能落成确定失败后允许新订单。
    return { status: "attempt_failed", error: `Wan 返回未知任务状态：${text || "空"}` };
  },
} satisfies ProviderDefinition<typeof rules>;
