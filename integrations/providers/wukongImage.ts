type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type ImageRequest = {
  model: string;
  prompt: string;
  images?: MediaInput[];
  mask?: unknown;
  n?: number;
  ratio?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  other?: Record<string, unknown>;
};

type MediaAsset =
  | { mediaType: "image"; type: "url"; url: string; downloadHeaders?: Record<string, string> }
  | { mediaType: "image"; type: "base64"; data: string; mimeType: string };

type AppContext = {
  config: { apiKey?: string };
  signal?: AbortSignal;
  tool: {
    fetch: typeof fetch;
    errorMessage?(value: unknown): string;
  };
};

type ImageInfo = { format: string; width: number; height: number };

const API_URL = "https://wukong.support/v1/images/generations";
const MODEL_RATIO = "seedream-5.5";
const MODEL_PRO = "seedream-5-Pro";
const GENERATE_TIMEOUT_MS = 600000;
const MAX_REFS = 10;
const MAX_REF_BYTES = 30 * 1024 * 1024;
const MAX_REF_PIXELS = 36000000;
const MIN_REF_PIXELS = 196;
const MIN_REF_EDGE = 14;
const MIN_REF_ASPECT = 1 / 16;
const MAX_REF_ASPECT = 16;
const DEFAULT_RATIO = "1:1";
const RATIOS = ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"];
const DOWNLOAD_HEADERS = { "User-Agent": "Mozilla/5.0" };
const ALLOWED_FORMATS = ["jpeg", "png", "webp", "bmp", "tiff", "gif", "heic", "heif"];
const LEGACY_PIXEL_TO_RATIO: Record<string, string> = {
  "1024x1024": "1:1",
  "1536x1024": "3:2",
  "1024x1536": "2:3",
  "1792x1024": "16:9",
  "1024x1792": "9:16",
};

function combineSignal(userSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return userSignal ? AbortSignal.any([userSignal, timeout]) : timeout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(ctx: AppContext, status: number, payload: unknown): string {
  if (typeof ctx.tool.errorMessage === "function") {
    const extracted = ctx.tool.errorMessage(payload);
    if (extracted && extracted.trim()) return "出图失败：" + extracted.trim();
  }
  if (isRecord(payload)) {
    const inner = isRecord(payload.error) ? payload.error : payload;
    if (typeof inner.message === "string" && inner.message.trim()) return "出图失败：" + inner.message.trim();
  }
  return "出图失败，HTTP " + status;
}

function canonicalFormat(value: string): string {
  const format = value.trim().toLowerCase().replace(/^image\//, "");
  if (format === "jpg") return "jpeg";
  if (format === "tif") return "tiff";
  return format;
}

function imageMime(mimeType?: string): string {
  const format = canonicalFormat(mimeType || "");
  return ALLOWED_FORMATS.indexOf(format) >= 0 ? "image/" + format : "image/png";
}

function bytesOfBase64(data: string, label: string): Uint8Array {
  try {
    const bytes = Uint8Array.from(Buffer.from(data.replace(/\s+/g, ""), "base64"));
    if (!bytes.length) throw new Error(label + "数据为空");
    return bytes;
  } catch (error) {
    if (error instanceof Error && error.message.indexOf(label) === 0) throw error;
    throw new Error(label + "不是有效的图片内容");
  }
}

function u16(bytes: Uint8Array, offset: number, little: boolean): number {
  return little ? bytes[offset]! | (bytes[offset + 1]! << 8) : (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function u32(bytes: Uint8Array, offset: number, little: boolean): number {
  if (little) return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

function inspectPng(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 24) return undefined;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return undefined;
  return { format: "png", width: u32(bytes, 16, false), height: u32(bytes, 20, false) };
}

function inspectJpeg(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const size = u16(bytes, offset + 2, false);
    if (size < 2 || offset + 2 + size > bytes.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { format: "jpeg", width: u16(bytes, offset + 7, false), height: u16(bytes, offset + 5, false) };
    }
    offset += 2 + size;
  }
  return undefined;
}

function inspectGif(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 10) return undefined;
  const header = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!);
  if (header !== "GIF87a" && header !== "GIF89a") return undefined;
  return { format: "gif", width: u16(bytes, 6, true), height: u16(bytes, 8, true) };
}

function inspectBmp(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return undefined;
  return { format: "bmp", width: Math.abs(u32(bytes, 18, true) | 0), height: Math.abs(u32(bytes, 22, true) | 0) };
}

function inspectWebp(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 30) return undefined;
  const riff = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  const webp = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
  if (riff !== "RIFF" || webp !== "WEBP") return undefined;
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunk === "VP8X" && bytes.length >= 30) {
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return { format: "webp", width: width, height: height };
  }
  if (chunk === "VP8 " && bytes.length >= 30) {
    return { format: "webp", width: u16(bytes, 26, true) & 0x3fff, height: u16(bytes, 28, true) & 0x3fff };
  }
  if (chunk === "VP8L" && bytes.length >= 25) {
    const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);
    return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return undefined;
}

function inspectTiff(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 8) return undefined;
  const little = bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00;
  const big = bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a;
  if (!little && !big) return undefined;
  const ifd = u32(bytes, 4, little);
  if (ifd + 2 > bytes.length) return undefined;
  const count = u16(bytes, ifd, little);
  let width = 0;
  let height = 0;
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > bytes.length) break;
    const tag = u16(bytes, entry, little);
    const type = u16(bytes, entry + 2, little);
    const value = type === 3 ? u16(bytes, entry + 8, little) : u32(bytes, entry + 8, little);
    if (tag === 256) width = value;
    if (tag === 257) height = value;
  }
  if (!width || !height) return undefined;
  return { format: "tiff", width: width, height: height };
}

function inspectHeif(bytes: Uint8Array): ImageInfo | undefined {
  if (bytes.length < 16) return undefined;
  if (String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!) !== "ftyp") return undefined;
  const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!).toLowerCase();
  if (["heic", "heif", "mif1", "msf1", "heix"].indexOf(brand) < 0) return undefined;
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const size = u32(bytes, offset, false);
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    if (size < 8 || offset + size > bytes.length) break;
    if (type === "meta" || type === "iprp" || type === "ipco" || type === "moov") {
      offset += 8;
      continue;
    }
    if (type === "ispe" && size >= 20) {
      return { format: brand === "heif" || brand === "mif1" ? "heif" : "heic", width: u32(bytes, offset + 12, false), height: u32(bytes, offset + 16, false) };
    }
    offset += size;
  }
  return { format: brand === "heif" || brand === "mif1" ? "heif" : "heic", width: 0, height: 0 };
}

function inspectImage(bytes: Uint8Array): ImageInfo | undefined {
  return inspectPng(bytes) || inspectJpeg(bytes) || inspectGif(bytes) || inspectBmp(bytes) || inspectWebp(bytes) || inspectTiff(bytes) || inspectHeif(bytes);
}

function assertReferenceImage(bytes: Uint8Array, label: string): string {
  if (bytes.length > MAX_REF_BYTES) throw new Error(label + "超过 30 MB");
  const info = inspectImage(bytes);
  if (!info || ALLOWED_FORMATS.indexOf(info.format) < 0) throw new Error(label + "格式仅支持 jpeg、png、webp、bmp、tiff、gif、heic、heif");
  if (!info.width || !info.height) throw new Error(label + "无法解析宽高，请改用 jpeg、png 或 webp");
  if (info.width <= MIN_REF_EDGE || info.height <= MIN_REF_EDGE) throw new Error(label + "宽高都须大于 14 像素");
  const aspect = info.width / info.height;
  if (aspect < MIN_REF_ASPECT || aspect > MAX_REF_ASPECT) throw new Error(label + "宽高比须在 1:16 到 16:1 之间");
  const pixels = info.width * info.height;
  if (pixels < MIN_REF_PIXELS || pixels > MAX_REF_PIXELS) throw new Error(label + "总像素须在 196 到 3600 万之间");
  return "data:image/" + info.format + ";base64," + Buffer.from(bytes).toString("base64");
}

function toImageValue(input: MediaInput, label: string): string {
  if (input.type === "url") {
    const url = input.url.trim();
    if (/^https?:\/\//i.test(url)) return url;
    const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i.exec(url);
    if (!match) throw new Error(label + "不是可访问的图片地址");
    return assertReferenceImage(bytesOfBase64(match[2]!, label), label);
  }
  if (input.type === "base64") {
    const trimmed = input.data.trim();
    const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i.exec(trimmed);
    return assertReferenceImage(bytesOfBase64(match ? match[2]! : trimmed, label), label);
  }
  const bytes = input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data);
  if (!bytes.length) throw new Error(label + "数据为空");
  return assertReferenceImage(bytes, label);
}

function ratioValue(ratio: string): number | undefined {
  const matched = /^([1-9]\d{0,3}):([1-9]\d{0,3})$/.exec(ratio);
  if (!matched) return undefined;
  return Number(matched[1]) / Number(matched[2]);
}

function nearestRatio(width: number, height: number): string {
  const target = width / height;
  let best = DEFAULT_RATIO;
  let bestDiff = Infinity;
  for (const ratio of RATIOS) {
    const value = ratioValue(ratio);
    if (value === undefined) continue;
    const diff = Math.abs(Math.log(value / target));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = ratio;
    }
  }
  return best;
}

function ratioFromSize(size: string): string | undefined {
  if (RATIOS.indexOf(size) >= 0) return size;
  const legacy = LEGACY_PIXEL_TO_RATIO[size];
  if (legacy) return legacy;
  const matched = /^(\d+)x(\d+)$/.exec(size);
  if (!matched) return undefined;
  const width = Number(matched[1]);
  const height = Number(matched[2]);
  if (!width || !height) return undefined;
  return nearestRatio(width, height);
}

function resolveRatio(request: ImageRequest): string {
  const ratio = (request.ratio || "").trim();
  const size = (request.size || "").trim().toLowerCase().replace(/×/g, "x").replace(/\s+/g, "");
  if (ratio) {
    if (RATIOS.indexOf(ratio) < 0) throw new Error("当前模型比例仅支持 " + RATIOS.join("、"));
    return ratio;
  }
  if (size) {
    const mapped = ratioFromSize(size);
    if (!mapped) throw new Error("当前模型请使用比例 " + RATIOS.join("、"));
    return mapped;
  }
  return DEFAULT_RATIO;
}

function httpUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim()) ? value.trim() : undefined;
}

function assetFromRow(row: Record<string, unknown>): MediaAsset | undefined {
  if (typeof row.b64_json === "string" && row.b64_json.trim()) {
    const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(row.b64_json.trim());
    const data = (match ? match[2] : row.b64_json).replace(/\s+/g, "");
    return { mediaType: "image", type: "base64", data: data, mimeType: match ? imageMime(match[1]) : "image/png" };
  }
  const url = httpUrl(row.url);
  if (url) return { mediaType: "image", type: "url", url: url, downloadHeaders: DOWNLOAD_HEADERS };
  return undefined;
}

function collectAssets(payload: Record<string, unknown>): MediaAsset[] {
  const assets: MediaAsset[] = [];
  if (Array.isArray(payload.data)) {
    for (const row of payload.data) {
      if (!isRecord(row)) throw new Error("接口返回的图片格式不正确");
      const asset = assetFromRow(row);
      if (!asset) throw new Error("接口未返回可用的图片内容");
      assets.push(asset);
    }
  }
  if (assets.length) return assets;
  if (!Array.isArray(payload.candidates)) return assets;
  for (const candidate of payload.candidates) {
    if (!isRecord(candidate) || !isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) continue;
    for (const part of candidate.content.parts) {
      if (!isRecord(part)) continue;
      const inline = isRecord(part.inlineData) ? part.inlineData : undefined;
      const fileData = isRecord(part.fileData) ? part.fileData : undefined;
      if (inline && typeof inline.data === "string" && inline.data.trim()) {
        assets.push({ mediaType: "image", type: "base64", data: inline.data.replace(/\s+/g, ""), mimeType: imageMime(typeof inline.mimeType === "string" ? inline.mimeType : "image/png") });
        continue;
      }
      const url = httpUrl(part.url) || httpUrl(fileData && fileData.fileUri) || httpUrl(inline && inline.oss_url);
      if (url) assets.push({ mediaType: "image", type: "url", url: url, downloadHeaders: DOWNLOAD_HEADERS });
    }
  }
  return assets;
}

export default {
  id: "wukongImage",
  label: "悟空 Seedream 生图",
  version: "3.5.0",
  apiUrl: "https://wukong.support",
  readme: "接入 wukong.support 的 Seedream 生图。seedream-5.5 支持按比例出图，默认 1:1，并支持最多 10 张参考图。seedream-5-Pro 当前只能在不传尺寸时出图，产物固定为横图，不能指定 9:16；图生图可用，但不会跟随参考图比例。参考图可传公网地址或图片内容，单张不超过 30 MB，宽高都须大于 14 像素，宽高比须在 1:16 到 16:1 之间。不支持遮罩，每次生成 1 张。API Key 填平台给的密钥（不要带 Bearer 前缀）。",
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
      "id": "seedream-5.5",
      "label": "Seedream 5.5",
      "type": "image",
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ],
      "imageRatios": [
        "1:1",
        "3:2",
        "2:3",
        "4:3",
        "3:4",
        "16:9",
        "9:16",
        "21:9"
      ],
      "ratios": [
        "1:1",
        "3:2",
        "2:3",
        "4:3",
        "3:4",
        "16:9",
        "9:16",
        "21:9"
      ],
      "defaults": {
        "ratio": "1:1"
      },
      "referenceLimits": {
        "image": 10
      },
      "disabledParams": [
        "mask",
        "quality"
      ],
      "mismatchPolicy": "clamp"
    },
    {
      "id": "seedream-5-Pro",
      "label": "Seedream 5 Pro",
      "type": "image",
      "mode": [
        "text",
        "singleImage",
        "multiReference"
      ],
      "referenceLimits": {
        "image": 10
      },
      "disabledParams": [
        "mask",
        "quality"
      ],
      "mismatchPolicy": "clamp"
    }
  ],
  async generateImage(this: AppContext, request: ImageRequest): Promise<MediaAsset[]> {
    if (this.signal && this.signal.aborted) throw new Error("已取消出图");
    const apiKey = (this.config.apiKey || "").trim().replace(/^Bearer\s+/i, "");
    if (!apiKey) throw new Error("请填写 API Key");
    if (request.model !== MODEL_RATIO && request.model !== MODEL_PRO) throw new Error("不支持的模型：" + request.model);
    const prompt = (request.prompt || "").trim();
    if (!prompt) throw new Error("请填写画面描述");
    if (request.mask) throw new Error("当前适配不支持遮罩改图");
    if (request.other && Object.keys(request.other).length) throw new Error("当前适配不支持额外参数");
    const images = request.images || [];
    if (images.length > MAX_REFS) throw new Error("当前图生图最多支持 " + MAX_REFS + " 张参考图");
    if (request.n !== undefined && request.n !== 1) throw new Error("当前适配每次只生成 1 张图");

    const body: Record<string, unknown> = {
      model: request.model,
      prompt: prompt,
      response_format: "url",
    };
    if (request.model === MODEL_RATIO) {
      body.size = resolveRatio(request);
    } else {
      const ratio = (request.ratio || "").trim();
      if (ratio && ratio !== "16:9") {
        throw new Error("seedream-5-Pro 当前不能指定画面比例，请改用 seedream-5.5");
      }
    }
    if (images.length) body.image = images.map((image, index) => toImageValue(image, "第 " + (index + 1) + " 张参考图"));

    const signal = combineSignal(this.signal, GENERATE_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.tool.fetch(API_URL, {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: signal,
      });
    } catch (error) {
      if (this.signal && this.signal.aborted) throw new Error("已取消出图");
      if (signal.aborted) throw new Error("出图超时，请稍后重试");
      throw new Error("出图请求失败：" + (error instanceof Error ? error.message : String(error)));
    }
    const raw = await response.text();
    let payload: unknown = null;
    try {
      payload = raw ? JSON.parse(raw) : null;
    } catch {
      payload = { message: raw.slice(0, 300) };
    }
    if (!response.ok) throw new Error(errorText(this, response.status, payload));
    if (!isRecord(payload)) throw new Error("接口没有返回图片");
    const assets = collectAssets(payload);
    if (!assets.length) throw new Error("接口没有返回图片");
    return assets;
  },
};
