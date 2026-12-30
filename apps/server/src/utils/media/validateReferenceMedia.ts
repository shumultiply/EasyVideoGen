import { open, stat } from "@easyvideogen/file";
import { dialectCapabilities, dialectOfModel } from "@easyvideogen/node-shared/shot";
import { validateVideoFrameRequest } from "@easyvideogen/node-shared/videoSettings";
import type { MediaGenerationRequest, MediaReference } from "@easyvideogen/tools-scaffold/runtime";
// ACT: 参考限额与请求回退解析都从 requestPolicy 叶模块取值，本文件不再导入 generation。
import { referenceLimits, resolveMediaRequestWithFallback } from "@/utils/media/requestPolicy";
import { detectMimeType } from "@/utils/media/priceReference";
import { probeVideo } from "@/utils/media/probe";
import { getMediaProvider } from "@/utils/media/provider";
import { resolveCapabilityPolicy, type CapabilityIssue, type CapabilityModel, type MismatchPolicy, type ParamAdjustment } from "@/utils/media/mismatchPolicy";
import { resolveWorkspacePath } from "@/utils/workspace/files";

// ACT: 生成入口只收图片/视频；参考文件校验还要识别视频请求里的 audios 音轨素材，因此单独保留音频判定。
type MediaType = "image" | "video";
type ReferenceType = MediaType | "audio";

export type ReferenceMediaIssue = CapabilityIssue;

export type ReferenceMediaValidation = {
  issues: ReferenceMediaIssue[];
  request: MediaGenerationRequest;
  adjustments: ParamAdjustment[];
  policy: MismatchPolicy;
};

const maxReferenceSize = 100 * 1024 * 1024;
const capabilityIssueCodes = new Set([
  "PARAM_DISABLED", "UNSUPPORTED_RATIO", "UNSUPPORTED_DURATION", "UNSUPPORTED_RESOLUTION",
  "UNSUPPORTED_DURATION_RESOLUTION", "UNSUPPORTED_IMAGE_SIZE",
]);
// ACT: 模式/参数/引用结构问题（首尾帧与参考媒体组合、framePlan、{{ref N}} 与 referenceOrder 不匹配）
// 根因在请求本身，不是参考素材文件不合格；否则会被引导去改图、换素材或重新做图。
const requestIssueCodes = new Set([
  "FRAME_REFERENCE_CONFLICT", "FRAME_PLAN_MISMATCH",
  "reference_marker_missing", "reference_marker_unmapped", "reference_marker_unsupported",
]);

/**
 * ACT: 校验失败按真实原因命名：能力/参数不受支持时不能统称“参考媒体不符合要求”，
 * 否则模型不可用或参数契约会被引导去改图/改素材；参考媒体问题的具体文件、大小与上限原样保留在文案中。
 */
export function referenceMediaValidationMessage(issues: readonly ReferenceMediaIssue[]) {
  const details = issues.map(issue => issue.message).join("；");
  if (!issues.length) return "参考媒体不符合目标模型要求：";
  const categories = new Set(issues.map(issue => capabilityIssueCodes.has(issue.code) ? "capability" : requestIssueCodes.has(issue.code) ? "request" : "reference"));
  if (categories.size === 1) {
    if (categories.has("capability")) return `当前模型能力不支持本次请求：${details}`;
    if (categories.has("request")) return `本次请求的模式、参数或引用结构不符合要求：${details}`;
    return `参考媒体不符合目标模型要求：${details}`;
  }
  // ACT: 只要混入真实参考文件问题就仍按“本次请求不符合目标模型要求”呈现，不掩盖文件缺失/过大/类型不符；
  // 仅能力与请求结构混合时不提参考媒体。
  if (categories.has("reference")) return `本次请求不符合目标模型要求：${details}`;
  return `本次请求的模式、参数或引用结构不符合要求：${details}`;
}

// ACT: 与 generation.ts 的 mediaExtensions 对齐；预校验只接受最终能保存和回传的媒体格式。
const supportedMimeTypes = new Set([
  "image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "image/bmp", "image/tiff",
  "video/mp4", "video/webm", "video/quicktime", "video/ogg",
  "audio/mpeg", "audio/wav", "audio/ogg", "audio/webm", "audio/flac", "audio/aac", "audio/mp4", "audio/opus", "audio/pcm",
]);

function positive(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function validateReferenceMarkers(request: MediaGenerationRequest & { providerId?: string; modelId?: string }, issues: ReferenceMediaIssue[]) {
  const markers = [...(request.prompt ?? "").matchAll(/\{\{ref (\d+)\}\}/g)];
  if (!markers.length) return;
  const dialect = dialectOfModel(request.providerId, request.modelId, request.mode, request.adapter);
  if (!dialect || dialectCapabilities[dialect].referenceMarkers === "none") {
    issues.push({ field: "prompt", code: "reference_marker_unsupported", message: `模型 ${request.providerId ?? "（未指定）"}/${request.modelId ?? "（未指定）"} 未登记支持 {{ref N}} 的正文方言；请改用文字描述参考素材、切换到支持引用标记的模型，或更新供应商适配文件` });
    return;
  }
  const order = request.referenceOrder;
  if (!order?.length) {
    issues.push({ field: "referenceOrder", code: "reference_marker_missing", message: "提示词含 {{ref N}} 引用标记但缺少 referenceOrder；请按素材顺序补齐 referenceOrder（第 N 个标记对应第 N 项），或去掉未使用的 {{ref N}} 标记" });
    return;
  }
  for (const [marker, number] of markers.map(match => [match[0], Number(match[1])] as const)) {
    if (!Number.isSafeInteger(number) || number < 1 || !order[number - 1]) {
      issues.push({ field: "prompt", code: "reference_marker_unmapped", message: `引用标记 ${marker} 在 referenceOrder 中没有对应素材（当前 referenceOrder 共 ${order.length} 项）；请补齐对应素材与引用顺序，或去掉该引用标记` });
    }
  }
}

async function readHeader(path: string) {
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return header.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function validateFile(cwd: string, reference: MediaReference, expectedType: ReferenceType, field: string, probes: Map<string, ReturnType<typeof probeVideo>>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const issues: ReferenceMediaIssue[] = [];
  let path: string;
  try {
    ({ path } = await resolveWorkspacePath(cwd, reference.path));
  } catch {
    return [{ code: "REFERENCE_PATH_INVALID", field, actual: reference.path, message: `参考文件 ${reference.path} 不在工作区内或路径无效，请重新选择` }];
  }
  const info = await stat(path).catch(() => null);
  if (!info || !info.isFile()) {
    return [{ code: "REFERENCE_FILE_MISSING", field, actual: reference.path, message: `参考文件 ${reference.path} 不存在或不是文件，请重新选择` }];
  }
  if (!info.size) {
    return [{ code: "REFERENCE_FILE_EMPTY", field, actual: 0, message: `参考文件 ${reference.path} 是空文件，请重新选择` }];
  }
  if (info.size > maxReferenceSize) {
    return [{
      code: "REFERENCE_FILE_TOO_LARGE", field, limit: "100 MB", actual: `${(info.size / 1024 / 1024).toFixed(1)} MB`,
      message: `参考文件 ${reference.path} 为 ${(info.size / 1024 / 1024).toFixed(1)} MB，超过 100 MB 上限，请压缩或缩小后重试`,
    }];
  }
  const mimeType = detectMimeType(await readHeader(path), reference.mimeType);
  if (!mimeType.startsWith(`${expectedType}/`)) {
    issues.push({
      code: "REFERENCE_TYPE_MISMATCH", field, limit: `${expectedType}/*`, actual: mimeType,
      message: `参考文件 ${reference.path} 的实际类型为 ${mimeType}，此处需要${expectedType === "image" ? "图片" : expectedType === "video" ? "视频" : "音频"}`,
    });
    return issues;
  }
  if (!supportedMimeTypes.has(mimeType)) {
    issues.push({
      code: "UNSUPPORTED_FORMAT", field, actual: mimeType,
      message: `参考文件 ${reference.path} 的格式 ${mimeType} 不受支持，请转换为常用格式后重试`,
    });
    return issues;
  }
  if (expectedType === "video") {
    const probe = await (probes.get(path) ?? (() => {
      const pending = probeVideo(path, signal);
      probes.set(path, pending);
      return pending;
    })());
    // ACT: 只有 ffprobe 正常执行并判定无法解析时才拒绝；探测工具不可用时不能把参考视频误判为损坏。
    if (probe.available && !probe.degraded && !probe.valid) {
      issues.push({
        code: "REFERENCE_VIDEO_UNREADABLE", field, actual: reference.path,
        message: `参考视频 ${reference.path} 无法解析时长或分辨率，文件可能已损坏，请重新导出后重试`,
      });
    }
  }
  if (expectedType === "image") {
    try {
      const metadata = await new Bun.Image(path).metadata();
      if (!positive(metadata.width) || !positive(metadata.height)) throw new Error("missing dimensions");
    } catch {
      issues.push({
        code: "REFERENCE_IMAGE_UNREADABLE", field, actual: reference.path,
        message: `参考图片 ${reference.path} 无法解析宽高，文件可能已损坏，请重新导出后重试`,
      });
    }
  }
  return issues;
}

/**
 * 在提交计费任务前按目标模型能力归一化请求并校验参考媒体，issues 为空表示可以提交。
 * 返回的 request 已补默认值并按 mismatchPolicy 收敛；adjustments 记录所有实际改动。
 */
export async function validateReferenceMedia(cwd: string | undefined, mediaType: MediaType, request: MediaGenerationRequest, signal?: AbortSignal): Promise<ReferenceMediaValidation> {
  signal?.throwIfAborted();
  const resolved = await resolveMediaRequestWithFallback(request, mediaType);
  signal?.throwIfAborted();
  const provider = await getMediaProvider(resolved.providerId);
  const model = provider.models.find(item => item.id === resolved.modelId && item.type === mediaType) as CapabilityModel | undefined;
  if (!model) throw Object.assign(new Error("所选媒体模型不存在或类型不匹配，请重新选择"), { status: 400 });

  const capability = resolveCapabilityPolicy(model, mediaType, resolved);
  const normalized = capability.request;
  const issues = [...capability.issues];
  if (mediaType === "video") {
    try { validateVideoFrameRequest(normalized); }
    catch (error) { issues.push({ field: "framePlan", code: "FRAME_PLAN_MISMATCH", message: error instanceof Error ? error.message : String(error) }); }
  }
  // ACT: 图片 mode 无法表达张数时使用模型显式声明的 referenceLimits；视频仍优先由 mode 派生。
  const limits = referenceLimits(model.mode) ?? model.referenceLimits;
  const groups = [
    { field: "images" as const, type: "image" as const, items: normalized.images ?? [], limit: limits?.image, label: "参考图" },
    { field: "videos" as const, type: "video" as const, items: normalized.videos ?? [], limit: limits?.video, label: "参考视频" },
    { field: "audios" as const, type: "audio" as const, items: normalized.audios ?? [], limit: limits?.audio, label: "参考音频" },
  ];
  for (const group of groups) {
    if (group.limit !== undefined && group.items.length > group.limit) {
      issues.push({
        code: "REFERENCE_COUNT_EXCEEDED", field: group.field, limit: group.limit, actual: group.items.length,
        message: `${group.label}最多 ${group.limit} 个，当前提交 ${group.items.length} 个，请删除 ${group.items.length - group.limit} 个后重试`,
      });
    }
  }

  const hasFrames = Boolean(normalized.firstFrame || normalized.lastFrame);
  const referenceCount = groups.reduce((total, group) => total + group.items.length, 0);
  if (hasFrames && referenceCount > 0) {
    issues.push({
      code: "FRAME_REFERENCE_CONFLICT", field: "images",
      message: "首尾帧（firstFrame/lastFrame）与参考媒体（images/videos/audios）不能同时使用；请按本次生成模式只保留首尾帧或只保留参考媒体其中一种，调整请求参数组合即可，不需要更换素材文件",
    });
  }

  const files = [
    ...groups.map(group => ({ field: group.field, type: group.type, items: group.items })),
    ...(normalized.firstFrame ? [{ field: "firstFrame" as const, type: "image" as const, items: [normalized.firstFrame] }] : []),
    ...(normalized.lastFrame ? [{ field: "lastFrame" as const, type: "image" as const, items: [normalized.lastFrame] }] : []),
  ];
  if (files.some(item => item.items.length) && !cwd) {
    throw Object.assign(new Error("参考媒体需要工作目录"), { status: 400 });
  }
  if (cwd) {
    const probes = new Map<string, ReturnType<typeof probeVideo>>();
    const references = files.flatMap(group => group.items.map((reference, index) => ({
      reference,
      type: group.type,
      field: group.items.length > 1 || group.field === "videos" || group.field === "images" || group.field === "audios" ? `${group.field}[${index}]` : group.field,
    })));
    const results = new Array<ReferenceMediaIssue[]>(references.length);
    let nextIndex = 0;
    // ACT: 报价与提交共用预校验，最多并行 4 项，限制多素材请求同时启动的元信息探测数。
    const worker = async () => {
      while (true) {
        signal?.throwIfAborted();
        const index = nextIndex++;
        if (index >= references.length) return;
        const item = references[index];
        results[index] = await validateFile(cwd, item.reference, item.type, item.field, probes, signal);
      }
    };
    const outcomes = await Promise.allSettled(Array.from({ length: Math.min(4, references.length) }, worker));
    const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (failed) throw failed.reason;
    signal?.throwIfAborted();
    for (const result of results) {
      issues.push(...result);
    }
  }
  signal?.throwIfAborted();
  validateReferenceMarkers(normalized, issues);
  return { issues, request: normalized, adjustments: capability.adjustments, policy: capability.policy };
}
