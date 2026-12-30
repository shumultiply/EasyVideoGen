type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type MediaAsset =
  | { mediaType: "video"; type: "url"; url: string }
  | { mediaType: "video"; type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type ReferenceOrderItem =
  | { type: "image" | "video" | "audio"; index: number }
  | { type: "firstFrame" | "lastFrame" | "text" };

type VideoRequest = {
  model: string;
  prompt: string;
  mode?: unknown;
  images?: MediaInput[];
  videos?: unknown[];
  audios?: unknown[];
  firstFrame?: MediaInput;
  lastFrame?: MediaInput;
  referenceOrder?: ReferenceOrderItem[];
  duration?: number;
  ratio?: string;
  resolution?: string;
  generateAudio?: boolean;
  negativePrompt?: string;
  watermark?: boolean;
  other?: Record<string, unknown>;
};

type AppContext = {
  config: { apiKey?: string };
  signal?: AbortSignal;
  tool: {
    fetch: typeof fetch;
    errorMessage?(value: unknown): string;
  };
};

const VIDEOS_URL = "https://wukong.support/v1/videos";
const MODEL_KEY = "seedance-2.5-720p-满参";
const CREATE_TIMEOUT_MS = 120000;
const POLL_TIMEOUT_MS = 60000;
const CONTENT_TIMEOUT_MS = 300000;
const POLL_INTERVAL_MS = 10000;
const POLL_BUDGET_MS = 30 * 60 * 1000;
const DEFAULT_DURATION = 5;
const DEFAULT_RESOLUTION = "720p";
const DEFAULT_RATIO = "16:9";
const RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function combineSignal(userSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return userSignal ? AbortSignal.any([userSignal, timeout]) : timeout;
}

function readErrorText(ctx: AppContext, value: unknown): string {
  if (typeof ctx.tool.errorMessage === "function") {
    const extracted = ctx.tool.errorMessage(value);
    if (extracted && extracted.trim()) return extracted.trim();
  }
  if (typeof value === "string") return value.trim();
  if (isRecord(value)) {
    if (typeof value.message === "string" && value.message.trim()) return value.message.trim();
    if (value.error !== undefined) return readErrorText(ctx, value.error);
    if (typeof value.reason === "string" && value.reason.trim()) return value.reason.trim();
    if (typeof value.code === "string" && value.code.trim()) return value.code.trim();
  }
  return "";
}

async function readJson(response: Response): Promise<unknown> {
  const raw = await response.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function failureReason(ctx: AppContext, response: Response, payload: unknown): string {
  const message = readErrorText(ctx, payload);
  return message ? "HTTP " + response.status + "：" + message : "HTTP " + response.status;
}

function newRequestId(): string {
  return "evg-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
}

function imageMime(mimeType?: string): string {
  const value = (mimeType || "").trim().toLowerCase();
  if (value === "image/jpg") return "image/jpeg";
  return value.indexOf("image/") === 0 ? value : "image/png";
}

function toFrameValue(input: MediaInput, label: string): string {
  if (input.type === "url") {
    const url = input.url.trim();
    if (/^https?:\/\//i.test(url) || /^data:image\//i.test(url)) return url;
    throw new Error(label + "不是可访问的图片地址");
  }
  if (input.type === "base64") {
    const trimmed = input.data.trim();
    if (/^data:image\//i.test(trimmed)) return trimmed;
    const data = trimmed.replace(/\s+/g, "");
    if (!data) throw new Error(label + "数据为空");
    return "data:" + imageMime(input.mimeType) + ";base64," + data;
  }
  const bytes = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data);
  if (!bytes.length) throw new Error(label + "数据为空");
  return "data:" + imageMime(input.mimeType) + ";base64," + Buffer.from(bytes).toString("base64");
}

function secondsOf(duration?: number): number {
  if (duration === undefined || duration === null) return DEFAULT_DURATION;
  const value = Math.round(Number(duration));
  if (!Number.isFinite(value) || value < 4 || value > 30) throw new Error("时长需为 4～30 秒的整数");
  return value;
}

function resolutionOf(resolution?: string): string {
  const value = (resolution || DEFAULT_RESOLUTION).trim().toLowerCase();
  if (value !== "720p") throw new Error("当前模型清晰度仅支持 720p");
  return "720p";
}

function ratioOf(ratio?: string): string {
  const value = (ratio || DEFAULT_RATIO).trim();
  if (RATIOS.indexOf(value) < 0) throw new Error("画面比例不支持：" + value);
  return value;
}

function firstFrameOf(request: VideoRequest): MediaInput | undefined {
  if (request.firstFrame) return request.firstFrame;
  if (request.images && request.images.length === 1 && !request.lastFrame) return request.images[0];
  return undefined;
}

function translatePrompt(request: VideoRequest, hasFirstFrame: boolean): string {
  const prompt = (request.prompt || "").trim();
  if (!prompt) throw new Error("请填写提示词");
  if (!/\{\{ref \d+\}\}/.test(prompt)) return prompt;
  if (!hasFirstFrame) throw new Error("文生视频不支持 {{ref N}} 标记，请直接用文字描述画面");
  return prompt.replace(/\{\{ref (\d+)\}\}/g, (marker, value: string) => {
    const number = Number(value);
    const reference = request.referenceOrder && request.referenceOrder[number - 1];
    if (!reference) {
      if (number === 1) return "首帧画面";
      throw new Error("引用标记 " + marker + " 没有对应素材");
    }
    if (reference.type === "text") return "参考 " + number;
    if (reference.type === "firstFrame") return "首帧画面";
    throw new Error("引用标记 " + marker + " 不是首帧，当前只支持首帧生视频");
  });
}

function buildBody(request: VideoRequest): Record<string, unknown> {
  if (request.videos && request.videos.length) throw new Error("当前适配不支持参考视频");
  if (request.audios && request.audios.length) throw new Error("当前适配不支持参考音频");
  if (request.lastFrame) throw new Error("当前适配只支持首帧生视频，不支持尾帧");
  if (request.images && request.images.length > 1) throw new Error("当前适配只支持一张首帧图");
  if (request.images && request.images.length && request.firstFrame) throw new Error("首帧和参考图不能同时提交");
  if (request.negativePrompt && request.negativePrompt.trim()) throw new Error("当前适配不支持独立负面提示词");
  if (request.other && Object.keys(request.other).length) throw new Error("当前适配不支持额外参数");

  const firstFrame = firstFrameOf(request);
  const body: Record<string, unknown> = {
    model: MODEL_KEY,
    prompt: translatePrompt(request, Boolean(firstFrame)),
    duration: secondsOf(request.duration),
    resolution: resolutionOf(request.resolution),
  };
  if (firstFrame) {
    body.first_frame = toFrameValue(firstFrame, "首帧图片");
  } else {
    if (request.images && request.images.length) throw new Error("当前适配不支持普通参考图，请改用首帧");
    body.aspect_ratio = ratioOf(request.ratio);
  }
  return body;
}

async function sleep(signal: AbortSignal | undefined, ms: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("生成已取消"));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new Error("生成已取消"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function taskIdOf(payload: unknown): string {
  if (!isRecord(payload)) return "";
  const data = isRecord(payload.data) ? payload.data : undefined;
  const candidates = [payload.id, payload.task_id, payload.video_id, data && data.id, data && data.task_id];
  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) return item.trim();
  }
  return "";
}

function statusOf(payload: unknown): string {
  if (!isRecord(payload)) return "";
  const data = isRecord(payload.data) ? payload.data : undefined;
  const raw = payload.status !== undefined ? payload.status : data && data.status;
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function pollDelayOf(payload: unknown): number {
  if (!isRecord(payload)) return POLL_INTERVAL_MS;
  const value = payload.poll_after_ms;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : POLL_INTERVAL_MS;
}

function urlOf(payload: unknown): string {
  if (!isRecord(payload)) return "";
  const data = isRecord(payload.data) ? payload.data : undefined;
  const metadata = isRecord(payload.metadata) ? payload.metadata : undefined;
  const output = isRecord(payload.output) ? payload.output : undefined;
  const result = isRecord(payload.result) ? payload.result : undefined;
  const sources = [payload, data, metadata, output, result];
  for (const source of sources) {
    if (!source) continue;
    for (const key of ["url", "video_url", "videoUrl", "download_url", "content_url"]) {
      const value = source[key];
      if (typeof value === "string" && /^https?:\/\//i.test(value.trim())) return value.trim();
    }
  }
  return "";
}

async function createTask(ctx: AppContext, apiKey: string, body: Record<string, unknown>): Promise<{ id: string; pollAfterMs: number }> {
  const response = await ctx.tool.fetch(VIDEOS_URL, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
      "Idempotency-Key": newRequestId(),
    },
    body: JSON.stringify(body),
    signal: combineSignal(ctx.signal, CREATE_TIMEOUT_MS),
  });
  const payload = await readJson(response);
  if (!response.ok) throw new Error("创建视频任务失败，" + failureReason(ctx, response, payload));
  const id = taskIdOf(payload);
  if (!id) throw new Error("创建视频任务失败：接口未返回任务编号");
  const status = statusOf(payload);
  if (status === "failed" || status === "error") {
    throw new Error("视频生成失败：" + (readErrorText(ctx, isRecord(payload) ? payload.error : undefined) || "未知原因"));
  }
  return { id: id, pollAfterMs: pollDelayOf(payload) };
}

async function pollTask(ctx: AppContext, apiKey: string, taskId: string, firstDelayMs: number): Promise<unknown> {
  const deadline = Date.now() + POLL_BUDGET_MS;
  let delay = firstDelayMs;
  for (;;) {
    if (ctx.signal && ctx.signal.aborted) throw new Error("生成已取消");
    await sleep(ctx.signal, delay);
    const response = await ctx.tool.fetch(VIDEOS_URL + "/" + encodeURIComponent(taskId), {
      method: "GET",
      headers: { Authorization: "Bearer " + apiKey },
      signal: combineSignal(ctx.signal, POLL_TIMEOUT_MS),
    });
    const payload = await readJson(response);
    if (response.ok) {
      const status = statusOf(payload);
      if (["completed", "succeeded", "success", "done", "finished"].indexOf(status) >= 0) return payload;
      if (["failed", "failure", "error", "cancelled", "canceled", "expired", "deleted"].indexOf(status) >= 0) {
        const reason = isRecord(payload) ? readErrorText(ctx, payload.error !== undefined ? payload.error : payload) : "";
        throw new Error("视频生成失败：" + (reason || "状态 " + status));
      }
      delay = pollDelayOf(payload);
    } else if (response.status !== 429 && response.status < 500) {
      throw new Error("查询视频任务失败，" + failureReason(ctx, response, payload));
    }
    if (Date.now() > deadline) throw new Error("视频生成等待超时");
  }
}

async function fetchContent(ctx: AppContext, apiKey: string, taskId: string): Promise<MediaAsset> {
  const response = await ctx.tool.fetch(VIDEOS_URL + "/" + encodeURIComponent(taskId) + "/content", {
    method: "GET",
    headers: { Authorization: "Bearer " + apiKey },
    signal: combineSignal(ctx.signal, CONTENT_TIMEOUT_MS),
  });
  if (!response.ok) {
    const payload = await readJson(response);
    throw new Error("下载视频失败，" + failureReason(ctx, response, payload));
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new Error("下载视频失败：内容为空");
  return { mediaType: "video", type: "binary", data: bytes, mimeType: "video/mp4", name: taskId + ".mp4" };
}

export default {
  id: "wukongVideo",
  label: "悟空 Seedance 视频",
  version: "5.0.0",
  apiUrl: "https://wukong.support",
  readme: "接入 wukong.support 的 Seedance 2.5（720p 满参）。支持文生视频，以及用一张图作为首帧生成视频。时长、清晰度和比例按节点里选择的参数提交：时长 4～30 秒，未选时默认 5 秒；清晰度 720p；文生视频默认 16:9。首帧生视频时画幅跟随首帧，不再另传比例。不支持尾帧、普通参考图、参考视频、参考音频和负面提示词。API Key 填平台给的密钥（不要带 Bearer 前缀）。",
  rules: [
    {
      type: "input",
      field: "apiKey",
      title: "API Key",
      value: "",
      props: { type: "password", showPassword: true, autocomplete: "off" },
      validate: [{ required: true, message: "请填写 API Key" }],
    },
  ],
  models: [
    {
      "id": "seedance-2.5-720p-满参",
      "label": "Seedance 2.5 720p 满参",
      "type": "video",
      "adapter": {
        "protocol": "wukong.videos.v1",
        "prompt": "seedance25",
        "revision": 1
      },
      "ratios": [
        "21:9",
        "16:9",
        "4:3",
        "1:1",
        "3:4",
        "9:16"
      ],
      "defaults": {
        "duration": 5,
        "resolution": "720p",
        "ratio": "16:9"
      },
      "disabledParams": [
        "negativePrompt",
        "watermark"
      ],
      "mismatchPolicy": "clamp",
      "capabilitySource": "user",
      "mode": [
        "text",
        "singleImage"
      ],
      "audio": true,
      "durationResolutionMap": [
        {
          "duration": [
            4,
            5,
            6,
            7,
            8,
            9,
            10,
            11,
            12,
            13,
            14,
            15,
            16,
            17,
            18,
            19,
            20,
            21,
            22,
            23,
            24,
            25,
            26,
            27,
            28,
            29,
            30
          ],
          "resolution": [
            "720p"
          ]
        }
      ]
    }
  ],
  async generateVideo(this: AppContext, request: VideoRequest): Promise<MediaAsset[]> {
    if (this.signal && this.signal.aborted) throw new Error("生成已取消");
    const apiKey = (this.config.apiKey || "").trim().replace(/^Bearer\s+/i, "");
    if (!apiKey) throw new Error("请填写 API Key");
    if (request.model !== MODEL_KEY) throw new Error("不支持的模型：" + request.model);
    const body = buildBody(request);
    const created = await createTask(this, apiKey, body);
    const finished = await pollTask(this, apiKey, created.id, created.pollAfterMs);
    const url = urlOf(finished);
    if (url) return [{ mediaType: "video", type: "url", url: url }];
    return [await fetchContent(this, apiKey, created.id)];
  },
};
