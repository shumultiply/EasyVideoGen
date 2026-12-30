import { z } from "zod";

export const VIDEO_RATIOS = ["auto", "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] as const;
export type VideoRatio = typeof VIDEO_RATIOS[number];

export const VIDEO_FRAME_POLICIES = ["auto", "first", "firstLast", "none"] as const;
export const VIDEO_FRAME_LABELS = { auto: "自动判断", first: "仅首帧", firstLast: "首尾帧", none: "不额外生成" } as const;
export const videoFramePolicySchema = z.enum(VIDEO_FRAME_POLICIES);
export type VideoFramePolicy = z.infer<typeof videoFramePolicySchema>;
export const videoFramePlanSchema = z.strictObject({
  strategy: z.enum(["none", "first", "firstLast"]),
  reason: z.string().trim().min(1).max(600),
  source: z.enum(["auto", "manual"]),
  newImageCount: z.number().int().min(0).max(2).optional(),
  /** 首帧来自上一段已采用视频的最后一帧；只在剧情连续、不换场、不跳时间且不硬切时声明。 */
  continuationFromShotId: z.string().trim().min(1).max(128).optional().describe("仅当本段按分镜顺序紧邻上一段、上一段已有当前已采用视频、同场同时空且无换场/时间跳跃/硬切并确需衔接时填写上一段 shotId；必须与实际续接首帧的 provenance.continuation.fromShotId 一致"),
});
export type VideoFramePlan = z.infer<typeof videoFramePlanSchema>;

export const videoContinuationSchema = z.strictObject({
  fromShotId: z.string().trim().min(1).max(128).describe("来源镜头 shotId；必须是分镜顺序上紧邻的上一镜"),
  fromVideoNodeId: z.string().trim().min(1).max(256).describe("来源视频节点的画布 nodeId"),
  fromVideoVersion: z.number().int().positive().describe("来源视频节点当前已采用（active）版本号"),
  atSeconds: z.number().nonnegative().describe("取帧时间点（秒），一般为来源视频最后一帧"),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).transform(value => value.toLowerCase()).describe("该首帧图片文件内容的 sha256（64 位十六进制）"),
});
export type VideoContinuation = z.infer<typeof videoContinuationSchema>;

export function readVideoContinuation(value: unknown): VideoContinuation | undefined {
  const result = videoContinuationSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

export function readVideoFramePlan(value: unknown): VideoFramePlan | undefined {
  const result = videoFramePlanSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

export const videoContinuationFrameToleranceSeconds = 0.25;

export type VideoContinuationSourceVersion = {
  state?: string;
  shotIds: string[];
  mimeType?: string;
  mediaUrl?: string;
  durationSeconds?: number;
};

export type VideoContinuationValidationInput = {
  continuation: VideoContinuation;
  declaredFromShotId?: string;
  currentShotId?: string;
  inheritedSources: readonly { nodeId: string; version: number }[];
  sourceNodeType?: string;
  sourceVersion?: VideoContinuationSourceVersion;
  currentShotNumbers: readonly number[];
  previousShotNumbers: readonly number[];
  actualSha256?: string;
};

/** Agent 与手工路由共用的续接首帧纯校验；画布/磁盘读取由调用方适配成事实后传入。 */
export function videoContinuationFrameProblems(input: VideoContinuationValidationInput): string[] {
  const { continuation, currentShotId, sourceVersion } = input;
  const problems: string[] = [];
  if (input.declaredFromShotId !== continuation.fromShotId) problems.push("framePlan 的续接声明与首帧的续接来源不一致");
  if (!currentShotId) problems.push("当前镜头缺少 shotId，无法确认续接来源");
  else if (continuation.fromShotId === currentShotId) problems.push("续接来源不能是当前镜头自己");
  if (!input.inheritedSources.some(source => source.nodeId === continuation.fromVideoNodeId && source.version === continuation.fromVideoVersion)) {
    problems.push("首帧的来源记录没有指向所声明的来源视频节点与版本");
  }
  if (!input.sourceNodeType) problems.push(`找不到续接来源视频节点 ${continuation.fromVideoNodeId}`);
  else if (!/(?:videoGenerationNode|videoNode)$/.test(input.sourceNodeType)) problems.push("续接来源不是当前画布的视频节点");
  if (!sourceVersion) {
    problems.push(`找不到续接来源视频的 v${continuation.fromVideoVersion}`);
  } else {
    if (sourceVersion.state !== "active") problems.push("续接来源视频版本不是当前已采用版本");
    if (sourceVersion.shotIds.length !== 1 || sourceVersion.shotIds[0] !== continuation.fromShotId) {
      problems.push(`续接来源视频所属镜头与续接声明不一致`);
    }
    if (typeof sourceVersion.mimeType !== "string" || !sourceVersion.mimeType.startsWith("video/")) problems.push("续接来源版本的媒体类型不是视频");
    if (!sourceVersion.mediaUrl) problems.push("续接来源视频版本没有可用媒体地址");
    if (sourceVersion.durationSeconds === undefined) {
      problems.push("来源视频缺少真实时长记录，无法证明取的是最后一帧");
    } else if (continuation.atSeconds > sourceVersion.durationSeconds + videoContinuationFrameToleranceSeconds) {
      problems.push(`续接取帧时间 ${continuation.atSeconds.toFixed(3)}s 超过来源视频实际时长 ${sourceVersion.durationSeconds.toFixed(3)}s`);
    } else if (sourceVersion.durationSeconds - continuation.atSeconds > videoContinuationFrameToleranceSeconds) {
      problems.push(`续接取帧时间 ${continuation.atSeconds.toFixed(3)}s 不是来源视频 ${sourceVersion.durationSeconds.toFixed(3)}s 的最后一帧`);
    }
  }
  if (!input.currentShotNumbers.length || !input.previousShotNumbers.length) {
    problems.push("无法从分镜确认当前镜头与续接来源的镜头号，不能证明两者相邻");
  } else if (!input.previousShotNumbers.some(previous => input.currentShotNumbers.some(current => previous === current - 1))) {
    problems.push(`镜头 ${continuation.fromShotId} 不是当前镜头 ${currentShotId ?? "未登记"} 在分镜顺序上的上一镜`);
  }
  if (!input.actualSha256) problems.push("续接首帧文件不可读，无法核对帧 hash");
  else if (input.actualSha256 !== continuation.sha256) problems.push("续接首帧的实际内容 hash 与续接来源记录不一致");
  return problems;
}

/** AI 重新规划、结果回写不能覆盖用户在片段上的手动选择。 */
export function mergeVideoFramePlan(current: unknown, proposed: VideoFramePlan): VideoFramePlan {
  const saved = readVideoFramePlan(current);
  return saved?.source === "manual" ? saved : videoFramePlanSchema.parse(proposed);
}

export function supportsVideoFrameStrategy(strategy: VideoFramePlan["strategy"], modes: readonly unknown[]): boolean {
  return modes.some(mode => strategy === "none" ? mode === "text" || Array.isArray(mode)
    || typeof mode === "string" && /(?:image|video|audio)Reference(?::\d+)?/i.test(mode)
    : strategy === "first" ? mode === "singleImage" || mode === "endFrameOptional"
      : mode === "startEndRequired" || mode === "endFrameOptional" || mode === "startFrameOptional");
}

/** 同时供手动节点、单条与批量生成使用；图片是否作为帧由真实提交模式决定。 */
export function validateVideoFrameRequest(request: {
  mode?: unknown; images?: readonly unknown[]; firstFrame?: unknown; lastFrame?: unknown; framePlan?: unknown;
}, policy?: VideoFramePolicy): VideoFramePlan | undefined {
  if (request.framePlan === undefined) {
    if (policy) throw new Error("请先为此片段确定首尾帧方案并填写判断理由，再生成视频。");
    return;
  }
  const plan = videoFramePlanSchema.parse(request.framePlan);
  if (policy && policy !== "auto" && plan.source !== "manual" && plan.strategy !== policy) {
    throw new Error(`本次首尾帧策略为「${VIDEO_FRAME_LABELS[policy]}」，请按设置规划，或在片段上手动修改。`);
  }
  let mode = request.mode;
  if (typeof mode === "string") {
    try { mode = JSON.parse(mode); } catch { /* 兼容未 JSON 编码的模式名。 */ }
  }
  const imageCount = request.images?.length ?? 0;
  const frameMode = ["singleImage", "startEndRequired", "endFrameOptional", "startFrameOptional"].includes(String(mode));
  const first = Boolean(request.firstFrame) || frameMode && (mode === "startFrameOptional" ? imageCount > 1 : imageCount > 0);
  const last = Boolean(request.lastFrame) || frameMode && mode !== "singleImage" && (mode === "startFrameOptional" ? imageCount > 0 : imageCount > 1);
  const modeFits = plan.strategy === "none" ? !frameMode
    : plan.strategy === "first" ? mode === "singleImage" || mode === "endFrameOptional"
      : ["startEndRequired", "endFrameOptional", "startFrameOptional"].includes(String(mode));
  const issues = [
    ...(plan.strategy !== "none" && !first ? ["缺少首帧（firstFrame）"] : []),
    ...(plan.strategy === "firstLast" && !last ? ["缺少尾帧（lastFrame）"] : []),
    ...(plan.strategy !== "firstLast" && last ? ["多提交了尾帧"] : []),
    ...(plan.strategy === "none" && first ? ["多提交了首帧"] : []),
    ...(modeFits ? [] : [`生成模式为 ${mode === undefined ? "未设置" : Array.isArray(mode) ? "多图参考" : String(mode)}，不适用于该方案`]),
  ];
  if (issues.length) throw new Error(`此片段选择「${VIDEO_FRAME_LABELS[plan.strategy]}」，但本次请求${issues.join("、")}；请补齐素材或修改片段方案。`);
  if (plan.continuationFromShotId && !first) throw new Error("此片段声明了从上一段尾帧续接首帧，但本次没有提交首帧素材；请先建立续接来源或修改片段方案。");
  return plan;
}

/** 整剧本逐镜解析首尾帧方案时的单镜输入：真实模式、首尾帧引用与已有方案。 */
export type ShotFramePlanRequest = {
  framePlan?: unknown;
  mode?: unknown;
  firstFrame?: unknown;
  lastFrame?: unknown;
  images?: readonly unknown[];
};

const framePlanReasons: Record<VideoFramePlan["strategy"], string> = {
  none: "整剧本帧策略解析：不额外制作首尾帧",
  first: "整剧本帧策略解析：仅首帧",
  firstLast: "整剧本帧策略解析：首尾帧",
};

function framePresence(shot: ShotFramePlanRequest) {
  let mode = shot.mode;
  if (typeof mode === "string") {
    try { mode = JSON.parse(mode); } catch { /* 保留未 JSON 编码的模式名。 */ }
  }
  const imageCount = shot.images?.length ?? 0;
  const frameMode = ["singleImage", "startEndRequired", "endFrameOptional", "startFrameOptional"].includes(String(mode));
  const hasFirst = Boolean(shot.firstFrame) || frameMode && (mode === "startFrameOptional" ? imageCount > 1 : imageCount > 0);
  const hasLast = Boolean(shot.lastFrame) || frameMode && mode !== "singleImage" && (mode === "startFrameOptional" ? imageCount > 0 : imageCount > 1);
  return { mode, frameMode, hasFirst, hasLast };
}

function frameReferencesMatch(strategy: VideoFramePlan["strategy"], frames: ReturnType<typeof framePresence>) {
  if (strategy === "none") return !frames.hasFirst && !frames.hasLast && !frames.frameMode;
  if (strategy === "first") return frames.hasFirst && !frames.hasLast && (frames.mode === "singleImage" || frames.mode === "endFrameOptional");
  return frames.hasFirst && frames.hasLast && ["startEndRequired", "endFrameOptional", "startFrameOptional"].includes(String(frames.mode));
}

/**
 * ACT: 把整剧本默认策略逐镜解析为模型真实支持的帧策略。
 * - 手选（source=manual）原样保留，但模型不支持该组合时仍在提交前拒绝；
 * - 已保存的 auto first/firstLast 方案必须兑现，素材缺失或模型不支持时直接拒绝，不降级为 none；
 * - 没有已保存方案时才按实际首/尾帧引用选择模型支持的模式，缺少尾帧不补造引用。
 */
export function resolveShotFramePlan(policy: VideoFramePolicy | undefined, shot: ShotFramePlanRequest, modes: readonly unknown[] = []): VideoFramePlan {
  const stored = readVideoFramePlan(shot.framePlan);
  if (shot.framePlan !== undefined && !stored) throw new Error("首尾帧方案格式无效，请重新提交有效的 framePlan");
  if (stored?.source === "manual") {
    if (modes.length && !supportsVideoFrameStrategy(stored.strategy, modes)) {
      throw new Error(`当前视频模型不支持已手选的「${VIDEO_FRAME_LABELS[stored.strategy]}」组合，请切换模型或调整片段方案；本次没有提交付费任务`);
    }
    return stored;
  }
  const frames = framePresence(shot);
  const explicitPolicy = policy && policy !== "auto" ? policy : undefined;
  // ACT: AI 已明确规划的帧策略不能因为素材暂时缺失就悄悄降级为无帧；缺帧必须在提交前阻断并提示补齐。
  if (!explicitPolicy && stored && stored.strategy !== "none") {
    if (modes.length && !supportsVideoFrameStrategy(stored.strategy, modes)) {
      throw new Error(`当前视频模型不支持已规划的「${VIDEO_FRAME_LABELS[stored.strategy]}」帧策略，请切换模型或调整片段方案；本次没有提交付费任务`);
    }
    if (!frameReferencesMatch(stored.strategy, frames)) {
      throw new Error(`本片段已按「${VIDEO_FRAME_LABELS[stored.strategy]}」规划，但实际首/尾帧引用不完整；请补齐素材或修改片段方案，不会自动降级为无帧；本次没有提交付费任务`);
    }
    return {
      strategy: stored.strategy,
      reason: stored.reason,
      source: "auto",
      newImageCount: stored.newImageCount ?? 0,
      ...(stored.continuationFromShotId ? { continuationFromShotId: stored.continuationFromShotId } : {}),
    };
  }
  const candidates: VideoFramePlan["strategy"][] = [];
  const push = (strategy: VideoFramePlan["strategy"]) => { if (!candidates.includes(strategy)) candidates.push(strategy); };
  if (explicitPolicy) push(explicitPolicy);
  else {
    if (stored) push(stored.strategy);
    if (frames.hasFirst && frames.hasLast) push("firstLast");
    if (frames.hasFirst) push("first");
    push("none");
  }
  for (const strategy of candidates) {
    if (modes.length && !supportsVideoFrameStrategy(strategy, modes)) continue;
    if (!frameReferencesMatch(strategy, frames)) continue;
    return {
      strategy,
      reason: stored && stored.strategy === strategy ? stored.reason : framePlanReasons[strategy],
      source: "auto",
      newImageCount: stored && stored.strategy === strategy && stored.newImageCount !== undefined ? stored.newImageCount : 0,
      ...(stored && stored.strategy === strategy && stored.continuationFromShotId ? { continuationFromShotId: stored.continuationFromShotId } : {}),
    };
  }
  const wanted = candidates[0] ?? "none";
  if (!frameReferencesMatch(wanted, frames)) {
    throw new Error(`本片段需要「${VIDEO_FRAME_LABELS[wanted]}」但首/尾帧引用不完整；不会自动捏造引用，请补齐素材或调整片段方案；本次没有提交付费任务`);
  }
  throw new Error(`当前视频模型不支持「${VIDEO_FRAME_LABELS[wanted]}」帧策略（${modes.join("、") || "未声明模式"}），请切换模型或调整片段方案；本次没有提交付费任务`);
}

/** 整剧本逐镜输出策略，手选不变，任一镜不支持则在提交前整体拒绝。 */
export function resolveShotFramePlans(policy: VideoFramePolicy | undefined, shots: readonly ShotFramePlanRequest[], modes: readonly unknown[] = []): VideoFramePlan[] {
  return shots.map(shot => resolveShotFramePlan(policy, shot, modes));
}

export type VideoSettings = {
  ratio: VideoRatio;
  targetDuration: { mode: "auto" } | { mode: "custom"; seconds: number };
  resolution: "auto" | string;
  audio?: { mode: "auto" | "native" | "post" | "none" };
  framePolicy?: VideoFramePolicy;
};

const targetDurationSchema = z.union([
  z.strictObject({ mode: z.literal("auto") }),
  z.strictObject({ mode: z.literal("custom"), seconds: z.number().int().positive() }),
]);

export const videoSettingsSchema = z.strictObject({
  ratio: z.enum(VIDEO_RATIOS),
  targetDuration: targetDurationSchema,
  resolution: z.union([z.literal("auto"), z.string().min(1)]),
  audio: z.strictObject({ mode: z.enum(["auto", "native", "post", "none"]) }).optional(),
  framePolicy: videoFramePolicySchema.optional(),
});

export const DEFAULT_VIDEO_SETTINGS: VideoSettings = {
  ratio: "auto",
  targetDuration: { mode: "auto" },
  resolution: "auto",
  framePolicy: "first",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function normalizeVideoSettings(value: unknown): VideoSettings {
  if (!isRecord(value)) return { ...DEFAULT_VIDEO_SETTINGS, targetDuration: { ...DEFAULT_VIDEO_SETTINGS.targetDuration } };
  const ratio = (VIDEO_RATIOS as readonly string[]).includes(value.ratio as string) ? value.ratio as VideoRatio : "auto";
  const resolution = value.resolution === "auto" || typeof value.resolution === "string" && value.resolution.trim()
    ? value.resolution as string : "auto";
  const rawDuration = value.targetDuration;
  const targetDuration = isRecord(rawDuration) && rawDuration.mode === "custom" && Number.isInteger(rawDuration.seconds) && (rawDuration.seconds as number) > 0
    ? { mode: "custom" as const, seconds: rawDuration.seconds as number }
    : { mode: "auto" as const };
  const audio = isRecord(value.audio) && ["auto", "native", "post", "none"].includes(value.audio.mode as string)
    ? { mode: value.audio.mode as "auto" | "native" | "post" | "none" } : undefined;
  const framePolicy = videoFramePolicySchema.safeParse(value.framePolicy);
  return { ratio, targetDuration, resolution, ...(audio ? { audio } : {}), framePolicy: framePolicy.success ? framePolicy.data : DEFAULT_VIDEO_SETTINGS.framePolicy };
}

/** 用户锁定的目标成片总时长（秒）；自动模式返回 undefined，不做时长校验。 */
export function lockedTargetDurationSeconds(settings: VideoSettings | undefined): number | undefined {
  const duration = settings?.targetDuration;
  return duration?.mode === "custom" ? duration.seconds : undefined;
}

/** 成片与目标总时长的允许误差（秒）：只覆盖帧/容器时间基舍入，不掩盖按秒计的真实偏差。 */
export const videoTargetDurationToleranceSeconds = 0.5;

export function videoTargetDurationMatches(targetSeconds: number, actualSeconds: number): boolean {
  return Number.isFinite(actualSeconds) && Math.abs(actualSeconds - targetSeconds) <= videoTargetDurationToleranceSeconds + 1e-9;
}

export function formatVideoSettingsSummary(value: unknown): string {
  const settings = normalizeVideoSettings(value);
  const parts: string[] = [];
  if (settings.ratio !== "auto") parts.push(settings.ratio);
  if (settings.targetDuration.mode === "custom") parts.push(`目标 ${settings.targetDuration.seconds} 秒`);
  if (settings.resolution !== "auto") parts.push(settings.resolution);
  if (settings.framePolicy && settings.framePolicy !== "auto") parts.push(VIDEO_FRAME_LABELS[settings.framePolicy]);
  return parts.length ? `视频设置 · ${parts.join(" · ")}` : "视频设置";
}
