import { t } from "@/lib/i18n";
import { supportsAliyunWanModel } from "@easyvideogen/providers";
import { z } from "zod";

/** 发现阶段只允许给出 id、显示名、媒体类型和粗分类提示；分辨率/时长/比例等参数一律不猜测。 */
export type DiscoveredMediaModel = {
  id: string;
  label: string;
  type: "image" | "video" | "audio";
  /** 粗分类：文生/图生/参考生，仅用于 UI 提示，不参与能力校验。 */
  capabilityHint?: "text-to-video" | "image-to-video" | "reference-to-video" | "text-to-image" | "text-to-audio";
};

export type MediaDiscoveryMode = "remote" | "static" | "unsupported";

export type MediaDiscoveryProfile = {
  /** remote：真实请求发现接口；static：供应商 API 不暴露媒体模型；unsupported：凭据形态不允许当前发现接口。 */
  mode: MediaDiscoveryMode;
  defaultModelsUrl?: string;
  /** 跳过的原因或界面提示。 */
  note?: string;
  discover(options: { apiKey: string; modelsUrl?: string; fetcher?: typeof fetch }): Promise<DiscoveredMediaModel[]>;
};

const aliyunModelsUrl = "https://dashscope.aliyuncs.com/api/v1/models";
const qianwenModelsUrl = "https://maas.qianwenaiapi.com/api/v1/models";
const openaiModelsUrl = "https://api.openai.com/v1/models";

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item.trim()).map(item => item.trim()) : [];
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error(t`模型列表返回的不是有效 JSON`);
  }
}

function assertOk(response: Response) {
  if (!response.ok) throw new Error(t`获取媒体模型列表失败（HTTP ${response.status}）`);
}

function aliyunHint(requestModality: string[]): NonNullable<DiscoveredMediaModel["capabilityHint"]> {
  const modalities = requestModality.map(item => item.toLowerCase());
  if (modalities.includes("video") || modalities.includes("audio")) return "reference-to-video";
  if (modalities.includes("image")) return "image-to-video";
  return "text-to-video";
}

function aliyunPageModels(value: unknown): { models: unknown[]; total?: number } {
  const root = record(value);
  const output = record(root.output ?? root.data);
  const models = output.models;
  if (!Array.isArray(models)) throw new Error(t`模型列表格式不正确`);
  const total = typeof output.total === "number" && Number.isFinite(output.total) ? output.total : undefined;
  return { models, total };
}

const aliyunModelSchema = z.object({
  model: z.string().min(1),
  name: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  inference_metadata: z.object({
    request_modality: z.array(z.string()).optional(),
    response_modality: z.array(z.string()).optional(),
  }).passthrough().optional(),
}).passthrough();

async function discoverAliyun({ apiKey, modelsUrl, fetcher = fetch }: { apiKey: string; modelsUrl?: string; fetcher?: typeof fetch }) {
  const endpoint = modelsUrl ?? aliyunModelsUrl;
  const collected = new Map<string, DiscoveredMediaModel>();
  const pageSize = 100;
  // ACT: 百炼列表分页；上限 20 页避免异常 total 导致无限请求。
  for (let page = 1; page <= 20; page++) {
    const url = new URL(endpoint);
    url.searchParams.set("providers", "wan");
    url.searchParams.set("capabilities", "VG");
    url.searchParams.set("page_no", String(page));
    url.searchParams.set("page_size", String(pageSize));
    const response = await fetcher(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30000), redirect: "error",
    });
    assertOk(response);
    const { models, total } = aliyunPageModels(await readJson(response));
    for (const item of models) {
      const parsed = aliyunModelSchema.safeParse(item);
      if (!parsed.success) continue;
      const model = parsed.data;
      const metadata = model.inference_metadata;
      const responseModality = strings(metadata?.response_modality);
      const capabilities = strings(model.capabilities).map(value => value.toUpperCase());
      // ACT: 有响应模态时以 response_modality=Video 为准；缺失时回落到 capabilities=VG。
      if (responseModality.length ? !responseModality.some(value => value.toLowerCase() === "video")
        : capabilities.length > 0 && !capabilities.includes("VG")) continue;
      // ACT: 适配器只实现 wan3.0-video / wan2.7-t2v 两套协议；其余模型不落表，避免 UI/agent 选中后在 generateVideo 才报“不支持的 Wan 模型”。
      if (!supportsAliyunWanModel(model.model)) continue;
      collected.set(model.model, {
        id: model.model,
        label: model.name?.trim() || model.model,
        type: "video",
        capabilityHint: aliyunHint(strings(metadata?.request_modality)),
      });
    }
    // ACT: 过滤发生在分页之后，本页没有新增受支持模型不代表后续页也没有；只在空页或已翻完 total 时停止。
    if (!models.length || (total !== undefined && page * pageSize >= total)) break;
  }
  return [...collected.values()];
}

const qianwenModelSchema = z.object({
  id: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  name: z.string().optional(),
}).passthrough().refine(value => !!(value.id || value.model));

async function discoverQianwen({ apiKey, modelsUrl, fetcher = fetch }: { apiKey: string; modelsUrl?: string; fetcher?: typeof fetch }) {
  const endpoint = modelsUrl ?? qianwenModelsUrl;
  const collected = new Map<string, DiscoveredMediaModel>();
  const pageSize = 100;
  const generationPrefixes = ["qwen-image", "wan2.7-image", "wan2.6-image", "z-image", "wanx", "qwen-mt-image"];
  const excludedModels = new Set(["image-instance-segmentation", "image-erase-completion", "wanx-sketch-to-image-lite"]);

  for (let page = 1; page <= 4; page++) {
    const url = new URL(endpoint);
    url.searchParams.set("page_no", String(page));
    url.searchParams.set("page_size", String(pageSize));
    const response = await fetcher(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30000), redirect: "error",
    });
    assertOk(response);
    const root = record(await readJson(response));
    const output = record(root.output ?? root.data);
    if (!Array.isArray(output.models)) throw new Error(t`模型列表格式不正确`);
    const models = output.models;
    const total = typeof output.total === "number" && Number.isFinite(output.total) ? output.total : undefined;

    for (const item of models) {
      const parsed = qianwenModelSchema.safeParse(item);
      if (!parsed.success) continue;
      const model = parsed.data;
      const id = model.id?.trim() || model.model?.trim() || "";
      if (!id.includes("image") || !generationPrefixes.some(prefix => id.startsWith(prefix))
        || id.startsWith("kling/") || id.startsWith("vidu/") || id.startsWith("Tripo/") || excludedModels.has(id)) continue;
      collected.set(id, { id: id, label: model.name?.trim() || id, type: "image" });
    }
    if (!models.length || (total !== undefined && page * pageSize >= total)) break;
  }

  return [...collected.values()];
}

const openaiModelSchema = z.object({ id: z.string().min(1) }).passthrough();

function openaiType(id: string): "video" | "image" | "audio" | "text" {
  if (/^(?:sora|video-|gpt-4o-video|gpt-video)/i.test(id)) return "video";
  if (/^(?:dall-e|gpt-image|image-|imagen-)/i.test(id)) return "image";
  if (/^(?:whisper|tts-|gpt-4o-audio|gpt-4o-mini-tts|audio-)/i.test(id)) return "audio";
  return "text";
}

function openaiHint(type: "video" | "image" | "audio"): DiscoveredMediaModel["capabilityHint"] {
  if (type === "image") return "text-to-image";
  if (type === "audio") return "text-to-audio";
  return "text-to-video";
}

async function discoverOpenai({ apiKey, modelsUrl, fetcher = fetch }: { apiKey: string; modelsUrl?: string; fetcher?: typeof fetch }) {
  const response = await fetcher(modelsUrl ?? openaiModelsUrl, {
    headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(30000), redirect: "error",
  });
  assertOk(response);
  const parsed = z.object({ data: z.array(openaiModelSchema) }).safeParse(await readJson(response));
  if (!parsed.success) throw new Error(t`模型列表格式不正确`);
  return parsed.data.data.flatMap(model => {
    const type = openaiType(model.id);
    // ACT: 媒体侧只收图片/视频/音频；文本模型不进入媒体模型列表。
    return type === "text" ? [] : [{ id: model.id, label: model.id, type, capabilityHint: openaiHint(type) }];
  });
}

async function staticOnly(): Promise<DiscoveredMediaModel[]> {
  return [];
}

const profiles: Record<string, MediaDiscoveryProfile> = {
  aliyunWan: { mode: "remote", defaultModelsUrl: aliyunModelsUrl, discover: discoverAliyun },
  qianwenImage: { mode: "remote", defaultModelsUrl: qianwenModelsUrl, discover: discoverQianwen },
  // ACT: OpenAI 视频模型已下线，但保留 /v1/models 通道与粗分类，未来恢复时无需再改链路。
  openai: { mode: "remote", defaultModelsUrl: openaiModelsUrl, discover: discoverOpenai },
  openaiVideo: { mode: "remote", defaultModelsUrl: openaiModelsUrl, discover: discoverOpenai },
  minimaxVideo: {
    mode: "static",
    get note() { return t`MiniMax API 不暴露视频模型，已使用内置静态能力表，可直接手动补全参数。`; },
    discover: staticOnly,
  },
  volcengineSeedance: {
    mode: "unsupported",
    get note() { return t`火山 ListFoundationModels 需要 AK/SK 控制面凭据，当前仅配置 Ark API Key，已跳过模型发现并保留内置静态能力表。`; },
    discover: staticOnly,
  },
};

export function getMediaDiscoveryProfile(providerId: string): MediaDiscoveryProfile | undefined {
  return profiles[providerId];
}
