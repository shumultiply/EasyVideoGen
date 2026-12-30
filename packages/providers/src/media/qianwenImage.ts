type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type MediaAsset = MediaInput & { mediaType: "image" };

interface ImageRequest {
  model: string;
  prompt: string;
  images?: MediaInput[];
  mask?: MediaInput;
  n?: number;
  ratio?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  other?: Record<string, unknown>;
}

interface ProviderConfig {
  apiKey?: string;
  endpoint?: string;
}

interface ProviderContext {
  config: ProviderConfig;
  signal?: AbortSignal;
  tool: {
    fetch: typeof fetch;
    errorMessage(value: unknown): string;
  };
}

interface ModelCapability {
  maxReferenceImages: number;
  negativePrompt: boolean;
  promptExtend: boolean;
  promptExtendMode: boolean;
  thinking: boolean;
  customSize: boolean;
}

const ENDPOINT = "https://maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation";
// ACT: 略小于宿主 undici transport 的 600 秒静默上限（utils/network/transport.ts），
// 保证超时错误落到本文件"图像生成超时"文案，而不是竞跑失败后退化成笼统的 fetch failed。
const REQUEST_TIMEOUT_MS = 590000;
const ALLOWED_EXTRA_KEYS = ["negative_prompt", "prompt_extend", "prompt_extend_mode", "enable_thinking", "watermark", "seed"];

// ACT: 与其它媒体适配器同一口径解析 Retry-After（秒或 HTTP-date），随提交错误交给宿主退避。
function retryAfterMsOf(response: Response) {
  const value = response.headers.get("Retry-After")?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

const MODEL_CAPABILITIES: Record<string, ModelCapability> = {
  "qwen-image-2.0": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "wan2.7-image": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "wan2.7-image-pro": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "z-image-turbo": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "qwen-image-2.0-2026-03-03": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "qwen-image-2.0-pro": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "qwen-image-2.0-pro-2026-03-03": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "qwen-image-2.0-pro-2026-04-22": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "qwen-image-2.0-pro-2026-06-22": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: false,
    thinking: false,
    customSize: true,
  },
  "qwen-image-2.1-pro": {
    maxReferenceImages: 10,
    negativePrompt: false,
    promptExtend: true,
    promptExtendMode: true,
    thinking: true,
    customSize: true,
  },
  "qwen-image-2.1-turbo": {
    maxReferenceImages: 10,
    negativePrompt: false,
    promptExtend: false,
    promptExtendMode: false,
    thinking: false,
    customSize: false,
  },
  "qwen-image-3.0": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: true,
    thinking: true,
    customSize: true,
  },
  "qwen-image-3.0-pro": {
    maxReferenceImages: 3,
    negativePrompt: true,
    promptExtend: true,
    promptExtendMode: true,
    thinking: true,
    customSize: true,
  },
};

function roundTo8(value: number): number {
  return Math.max(8, Math.round(value / 8) * 8);
}

function floorTo8(value: number): number {
  return Math.max(8, Math.floor(value / 8) * 8);
}

// ACT: 平台约束是总像素介于 512x512 与 2048x2048 之间，单边可超过 2048（官方 16:9 推荐 2688x1536）。
// 不做单边 512-2048 夹取：那会把 21:9 的短边抬到 512 静默拉宽比例，也让宽幅比例拿不到推荐分辨率。
// 比例全程不变；超限收缩后改用向下取整到 8 的倍数，保证四舍五入不会突破总像素上限。
function fitSize(width: number, height: number): string {
  const minPixels = 512 * 512;
  const maxPixels = 2048 * 2048;
  let w = Number.isFinite(width) && width > 0 ? width : 1024;
  let h = Number.isFinite(height) && height > 0 ? height : 1024;
  const pixels = w * h;
  if (pixels > maxPixels || pixels < minPixels) {
    const scale = Math.sqrt((pixels > maxPixels ? maxPixels : minPixels) / pixels);
    w = w * scale;
    h = h * scale;
  }
  let outW = roundTo8(w);
  let outH = roundTo8(h);
  if (outW * outH > maxPixels) {
    const shrink = Math.sqrt(maxPixels / (outW * outH));
    outW = floorTo8(outW * shrink);
    outH = floorTo8(outH * shrink);
  }
  return outW + "*" + outH;
}

function parseRatioValue(ratio?: string): number | undefined {
  if (typeof ratio !== "string") return undefined;
  const text = ratio.trim();
  if (!text) return undefined;
  const matched = text.match(/^(\d+(?:\.\d+)?)\s*[:：/]\s*(\d+(?:\.\d+)?)$/);
  if (!matched) return undefined;
  const widthUnit = Number(matched[1]);
  const heightUnit = Number(matched[2]);
  if (!(widthUnit > 0) || !(heightUnit > 0)) return undefined;
  const value = widthUnit / heightUnit;
  if (value < 0.125 || value > 8) {
    throw new Error("画面比例需在 1:8 到 8:1 之间，当前为 " + text);
  }
  return value;
}

function resolveSize(size?: string, ratio?: string): string | undefined {
  const ratioValue = parseRatioValue(ratio);
  if (typeof size === "string" && size.trim()) {
    const text = size.trim();
    const pixels = text.match(/^(\d+)\s*[xX*×]\s*(\d+)$/);
    if (pixels) return fitSize(Number(pixels[1]), Number(pixels[2]));
    const preset = text.match(/^(\d+(?:\.\d+)?)\s*[kK]$/);
    if (preset) {
      const longSide = Number(preset[1]) * 1024;
      const factor = ratioValue && ratioValue > 0 ? ratioValue : 1;
      return fitSize(factor >= 1 ? longSide : longSide * factor, factor >= 1 ? longSide / factor : longSide);
    }
    throw new Error("无法识别的尺寸「" + text + "」，请使用 1024x1024 这样的宽高，或 1K、2K 这样的档位");
  }
  if (ratioValue && ratioValue > 0) {
    const longSide = 2048;
    return fitSize(ratioValue >= 1 ? longSide : longSide * ratioValue, ratioValue >= 1 ? longSide / ratioValue : longSide);
  }
  return undefined;
}

function toImageReference(input: MediaInput): string {
  if (!input || typeof input !== "object") throw new Error("参考图内容无法识别");
  if (input.type === "url") {
    const url = typeof input.url === "string" ? input.url.trim() : "";
    if (!URL.canParse(url)) throw new Error("参考图地址无效，请改用可公开访问的图片链接");
    const protocol = new URL(url).protocol;
    if (protocol !== "http:" && protocol !== "https:") throw new Error("参考图地址必须是 http 或 https 链接");
    return url;
  }
  if (input.type === "base64") {
    const data = typeof input.data === "string" ? input.data.trim() : "";
    if (!data) throw new Error("参考图的 Base64 内容为空");
    if (data.startsWith("data:")) return data;
    const mime = typeof input.mimeType === "string" && input.mimeType.trim() ? input.mimeType.trim() : "image/png";
    return "data:" + mime + ";base64," + data;
  }
  if (input.type === "binary") {
    const bytes = input.data;
    if (!bytes || bytes.byteLength === 0) throw new Error("参考图的二进制内容为空");
    const mime = typeof input.mimeType === "string" && input.mimeType.trim() ? input.mimeType.trim() : "image/png";
    return "data:" + mime + ";base64," + Buffer.from(bytes).toString("base64");
  }
  throw new Error("无法识别的参考图类型");
}

function collectImageUrls(payload: unknown): string[] {
  const urls: string[] = [];
  if (!payload || typeof payload !== "object") return urls;
  const output = (payload as { output?: unknown }).output;
  if (!output || typeof output !== "object") return urls;
  const choices = (output as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return urls;
  for (const choice of choices) {
    if (!choice || typeof choice !== "object") continue;
    const message = (choice as { message?: unknown }).message;
    if (!message || typeof message !== "object") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const image = (part as { image?: unknown }).image;
      if (typeof image === "string" && image.trim()) urls.push(image.trim());
    }
  }
  return urls;
}

function readApiError(payload: unknown): { code: string; message: string } {
  let code = "";
  let message = "";
  if (payload && typeof payload === "object") {
    const source = payload as { code?: unknown; message?: unknown; error?: unknown };
    if (typeof source.code === "string") code = source.code.trim();
    if (typeof source.message === "string") message = source.message.trim();
    if (source.error && typeof source.error === "object") {
      const nested = source.error as { code?: unknown; message?: unknown };
      if (!code && typeof nested.code === "string") code = nested.code.trim();
      if (!message && typeof nested.message === "string") message = nested.message.trim();
    }
  }
  return { code: code, message: message };
}

export default {
  id: "qianwenImage",
  label: "千问兼容网关 · 图像",
  version: "2.0.0",
  // ACT: readme 与 rules 属于元数据，provider.ts 的静态 literal() 不接受模板串插值与标识符，
  // 这两个值必须写成字面量；URL 与下方 ENDPOINT 常量重复是有意为之，不要改回引用。
  readme: `## 千问兼容网关（qwen-image 系列）

在供应商配置中填入兼容网关的 API Key 即可使用。默认接口地址为 \`https://maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation\`，也可填写自定义 HTTPS 接口地址。模型走网关同步接口 \`POST /api/v1/services/aigc/multimodal-generation/generation\`，与 OpenAI 兼容的 \`/images/generations\` 不是同一个入口，后者只开放 3.0 与 2.1 系列。

刷新模型列表使用同源的 /api/v1/models，不要填写 OpenAI compatible-mode 地址。

### 支持的能力

- 纯文字生图：只填写提示词。
- 参考图编辑：\`qwen-image-2.1\` 系列传入 1-10 张参考图，\`qwen-image-2.0\` / \`qwen-image-3.0\` 系列传入 1-3 张，再写编辑指令，例如「图 1 的人物穿上图 2 的衣服」。参考图会自动转成公开链接或 Base64 数据提交。
- 输出尺寸：可填 \`1024x1024\` 这类宽高，或 \`1K\`/\`2K\` 档位；只给画面比例时按 2048 长边推算。总像素会收敛在 512x512 到 2048x2048 之间，比例保持不变，单边可以超过 2048（如 16:9 可直接填官方推荐的 \`2688x1536\`）。

### 参数说明

- 画质档位（quality）与输出格式（outputFormat）不受接口支持，生成结果固定为 PNG，这两项会被忽略。
- \`qwen-image-2.1-turbo\` 不支持自定义尺寸，尺寸参数会被忽略，由模型决定输出分辨率。
- \`qwen-image-2.1\` 系列不支持反向提示词。
- 扩展参数可通过 other 传入：negative_prompt、prompt_extend、prompt_extend_mode、enable_thinking、watermark、seed。

### 注意

接口返回的图片链接有效期为 24 小时，请在 EasyVideoGen 中及时保存生成结果。`,
  rules: [
    {
      type: "input",
      field: "apiKey",
      title: "API Key",
      value: "",
      props: {
        type: "password",
        showPassword: true,
        autocomplete: "off",
        placeholder: "sk-...",
      },
      validate: [{ required: true, message: "请填写千问兼容网关 API Key" }],
    },
    {
      type: "input",
      field: "endpoint",
      title: "接口地址（可选）",
      value: "",
      props: {
        type: "text",
        autocomplete: "url",
        placeholder: "https://maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation",
      },
    },
  ],
  models: [
    {
      "id": "qwen-image-2.0",
      "label": "千问图像 2.0",
      "type": "image",
      "referenceLimits": { "image": 3 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "4:3",
        "3:4",
        "16:9",
        "9:16"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-2.0-2026-03-03",
      "label": "千问图像 2.0（2026-03-03 快照）",
      "type": "image",
      "referenceLimits": { "image": 3 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "4:3",
        "3:4",
        "16:9",
        "9:16"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-2.0-pro",
      "label": "千问图像 2.0 Pro",
      "type": "image",
      "referenceLimits": { "image": 3 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "4:3",
        "3:4",
        "16:9",
        "9:16"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-2.0-pro-2026-03-03",
      "label": "千问图像 2.0 Pro（2026-03-03 快照）",
      "type": "image",
      "referenceLimits": { "image": 3 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "4:3",
        "3:4",
        "16:9",
        "9:16"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-2.0-pro-2026-04-22",
      "label": "千问图像 2.0 Pro（2026-04-22 快照）",
      "type": "image",
      "referenceLimits": { "image": 3 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "4:3",
        "3:4",
        "16:9",
        "9:16"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-2.0-pro-2026-06-22",
      "label": "千问图像 2.0 Pro（2026-06-22 快照）",
      "type": "image",
      "referenceLimits": { "image": 3 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "4:3",
        "3:4",
        "16:9",
        "9:16"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-2.1-pro",
      "label": "千问图像 2.1 Pro",
      "type": "image",
      "referenceLimits": { "image": 10 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "2:3",
        "3:2",
        "3:4",
        "4:3",
        "9:16",
        "16:9",
        "21:9"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-2.1-turbo",
      "label": "千问图像 2.1 Turbo",
      "type": "image",
      "referenceLimits": { "image": 10 },
      "disabledParams": [
        "size",
        "ratio"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-3.0",
      "label": "千问图像 3.0",
      "type": "image",
      "referenceLimits": { "image": 3 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "2:3",
        "3:2",
        "3:4",
        "4:3",
        "9:16",
        "16:9",
        "21:9"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    },
    {
      "id": "qwen-image-3.0-pro",
      "label": "千问图像 3.0 Pro",
      "type": "image",
      "referenceLimits": { "image": 3 },
      "imageSizes": [
        "1K",
        "2K"
      ],
      "imageRatios": [
        "1:1",
        "2:3",
        "3:2",
        "3:4",
        "4:3",
        "9:16",
        "16:9",
        "21:9"
      ],
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ]
    }
  ],

  async generateImage(this: ProviderContext, request: ImageRequest): Promise<MediaAsset[]> {
    if (this.signal?.aborted) throw new Error("图像生成已取消");

    const apiKey = typeof this.config?.apiKey === "string" ? this.config.apiKey.trim() : "";
    if (!apiKey) throw new Error("请先在供应商设置中填写千问兼容网关 API Key");

    const configuredEndpoint = typeof this.config?.endpoint === "string" ? this.config.endpoint.trim() : "";
    const endpoint = configuredEndpoint || ENDPOINT;
    let endpointUrl: URL;
    try {
      endpointUrl = new URL(endpoint);
    } catch {
      throw new Error("千问兼容网关接口地址必须是有效且不包含账号密码的 HTTPS URL");
    }
    if (endpointUrl.protocol !== "https:" || endpointUrl.username || endpointUrl.password) {
      throw new Error("千问兼容网关接口地址必须是有效且不包含账号密码的 HTTPS URL");
    }

    const model = typeof request?.model === "string" ? request.model.trim() : "";
    const knownCapability = MODEL_CAPABILITIES[model];
    // ACT: 未收录模型不再本地拒绝（内置表必然会滞后于供应商），按最宽松的图像能力提交，由供应商判定并回报可归因错误。
    const capability = knownCapability ?? MODEL_CAPABILITIES["qwen-image-2.0"]!;
    if (!knownCapability) console.warn(`[千问图像] 未收录模型 ${model}，按通用图像能力提交`);

    const prompt = typeof request.prompt === "string" ? request.prompt.trim() : "";
    if (!prompt) throw new Error("请填写提示词");

    const images = Array.isArray(request.images) ? request.images : [];
    if (knownCapability && images.length > capability.maxReferenceImages) {
      throw new Error(model + " 最多支持 " + capability.maxReferenceImages + " 张参考图，当前传入 " + images.length + " 张");
    }
    if (request.mask) {
      throw new Error("千问图像接口不支持蒙版（mask），请改用参考图并在提示词中描述需要修改的区域");
    }

    const other = request.other && typeof request.other === "object" ? request.other : {};
    for (const key of Object.keys(other)) {
      if (!ALLOWED_EXTRA_KEYS.includes(key)) {
        throw new Error("不支持的参数：" + key + "，可用参数为 " + ALLOWED_EXTRA_KEYS.join("、"));
      }
    }

    const parameters: Record<string, unknown> = {};

    if (other.negative_prompt !== undefined) {
      if (knownCapability && !capability.negativePrompt) throw new Error(model + " 不支持反向提示词（negative_prompt）");
      if (typeof other.negative_prompt !== "string") throw new Error("negative_prompt 需为文本");
      const negative = other.negative_prompt.trim();
      if (negative) parameters.negative_prompt = negative.slice(0, 500);
    }
    if (other.prompt_extend !== undefined) {
      if (knownCapability && !capability.promptExtend) throw new Error(model + " 不支持提示词改写开关（prompt_extend）");
      if (typeof other.prompt_extend !== "boolean") throw new Error("prompt_extend 需为 true 或 false");
      parameters.prompt_extend = other.prompt_extend;
    }
    if (other.prompt_extend_mode !== undefined) {
      if (knownCapability && !capability.promptExtendMode) throw new Error(model + " 不支持提示词改写方式（prompt_extend_mode）");
      const mode = String(other.prompt_extend_mode).trim();
      if (mode !== "direct" && mode !== "agent") throw new Error("prompt_extend_mode 仅支持 direct 或 agent");
      if (mode === "agent" && images.length > 0) throw new Error("图像编辑场景仅支持 prompt_extend_mode=direct");
      parameters.prompt_extend_mode = mode;
    }
    if (other.enable_thinking !== undefined) {
      if (knownCapability && !capability.thinking) throw new Error(model + " 不支持思考模式（enable_thinking）");
      if (typeof other.enable_thinking !== "boolean") throw new Error("enable_thinking 需为 true 或 false");
      parameters.enable_thinking = other.enable_thinking;
    }
    if (other.watermark !== undefined) {
      if (typeof other.watermark !== "boolean") throw new Error("watermark 需为 true 或 false");
      parameters.watermark = other.watermark;
    }
    if (other.seed !== undefined) {
      const seed = Number(other.seed);
      if (!Number.isInteger(seed) || seed < 0 || seed > 2147483647) {
        throw new Error("seed 需为 0 到 2147483647 之间的整数");
      }
      parameters.seed = seed;
    }

    if (capability.customSize) {
      const resolvedSize = resolveSize(request.size, request.ratio);
      if (resolvedSize) parameters.size = resolvedSize;
    }

    const content: { image?: string; text?: string }[] = [];
    for (const image of images) {
      content.push({ image: toImageReference(image) });
    }
    content.push({ text: prompt });

    const body = {
      model: model,
      input: {
        messages: [{ role: "user", content: content }],
      },
      parameters: parameters,
    };

    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = this.signal ? AbortSignal.any([this.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await this.tool.fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + apiKey,
        },
        body: JSON.stringify(body),
        signal: signal,
      });
    } catch (error) {
      if (this.signal?.aborted) throw new Error("图像生成已取消");
      if (timeoutSignal.aborted) throw new Error("图像生成超时；同步接口中断后平台侧任务可能仍在生成并计费，请先在千问AI平台核对任务与账单，再决定是否重试");
      throw new Error("请求千问AI平台失败：" + this.tool.errorMessage(error));
    }

    let rawText = "";
    try {
      rawText = await response.text();
    } catch (error) {
      if (this.signal?.aborted) throw new Error("图像生成已取消");
      throw new Error("读取千问AI平台返回内容失败：" + this.tool.errorMessage(error));
    }

    let payload: unknown = null;
    if (rawText.trim()) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        payload = null;
      }
    }

    const apiError = readApiError(payload);

    if (!response.ok) {
      const detail = [apiError.code, apiError.message].filter((item) => item).join("：");
      const reason = detail || this.tool.errorMessage(rawText || "HTTP " + response.status);
      // ACT: 空细节不拼冒号，否则宿主按状态码合并上游错误正文的正则无法命中（对齐 aliyunWan 的条件拼接）。
      // 429/503 等响应带上 Retry-After，宿主按供应商要求退避而不是固定默认值。
      const retryAfterMs = retryAfterMsOf(response);
      throw Object.assign(new Error("图像生成失败（HTTP " + response.status + "）" + (reason ? "：" + reason : "")), retryAfterMs !== undefined ? { retryAfterMs } : {});
    }

    if (payload === null) {
      throw new Error("千问AI平台返回内容无法解析，请稍后重试");
    }

    const urls = collectImageUrls(payload);
    const validUrls: string[] = [];
    for (const url of urls) {
      if (!URL.canParse(url)) continue;
      const protocol = new URL(url).protocol;
      if (protocol === "http:" || protocol === "https:") validUrls.push(url);
    }

    if (!validUrls.length) {
      const detail = [apiError.code, apiError.message].filter((item) => item).join("：");
      throw new Error("接口未返回可用的图片地址" + (detail ? "（" + detail + "）" : ""));
    }

    if (this.signal?.aborted) throw new Error("图像生成已取消");

    const assets: MediaAsset[] = [];
    for (const url of validUrls) {
      assets.push({ mediaType: "image", type: "url", url: url });
    }
    return assets;
  },
};
