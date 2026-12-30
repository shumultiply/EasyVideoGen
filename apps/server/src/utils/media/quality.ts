import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdir, readFile, writeAtomic } from "@easyvideogen/file";
import type { MediaGenerationRequest } from "@easyvideogen/tools-scaffold/runtime";

export type QualitySeverity = "blocker" | "major" | "minor";

export type QualityDefect = {
  type: "promptMissing" | "promptExtra" | "physics" | "identity" | "artifact" | "technical" | "other";
  severity: QualitySeverity;
  evidence: string;
  fix: string;
};

export type QualityContract = {
  mediaType: "image" | "video";
  prompt: string;
  required: string[];
  forbidden: string[];
  physics: string[];
  references: string[];
};

/** 一次素材独立审查的结论；只由服务端审查子 Agent 产出并经服务端校验后落盘。 */
export type MediaQualityReport = {
  assetPath: string;
  pass: boolean;
  score?: number;
  defects: QualityDefect[];
  revisedPrompt?: string;
  summary: string;
  /** 审查实际读取过的证据文件（工作区相对路径）；服务端校验后才写入。 */
  evidence?: string[];
  reviewedAt?: string;
};

/**
 * 经验库条目：先记录“失败候选 + 修订策略”，只有修订后的新候选通过审查才 verified。
 * ACT: id 由 provider/model/mediaType/adapter 版本键/defectType/修订策略正文共同决定，
 * 同一工作区可并存同一缺陷的多个修订版本；不同接口版本（protocol/prompt/revision）互不注入。
 * 旧经验没有 adapterKey，按空串保留为 legacy，只对无 adapter 的请求生效。
 */
export type QualityLesson = {
  id: string;
  key: string;
  providerId: string;
  modelId: string;
  mediaType: "image" | "video" | "audio" | "subtitle";
  /** 版本化接口适配器键（protocol|prompt|revision）；空串=legacy（未记录 adapter 的历史经验/请求）。 */
  adapterKey: string;
  defectType: QualityDefect["type"];
  rootCause: string;
  /** 修订策略（审查给出的修订 Prompt 或可执行的规避方法）。 */
  mitigation: string;
  /** 失败候选的实际提交 Prompt。 */
  failedPrompt?: string;
  /** 审查给出的修订 Prompt；用于验证“修订后新候选通过”。 */
  revisedPrompt?: string;
  slot?: string;
  candidateVersion?: number;
  candidatePath?: string;
  /** 只有“修订后的新候选通过”才置 true；未验证经验不自动注入。 */
  verified: boolean;
  success: number;
  failure: number;
  verifiedAt?: string;
  verifiedAssetPath?: string;
  updatedAt: string;
};

const lessonsFile = ".agent/quality/lessons.json";
const lessonLimit = 200;

/** 版本化接口适配器（protocol/prompt/revision）的只读形态；缺失字段按空串处理。 */
export type QualityAdapterIdentity = { protocol?: unknown; prompt?: unknown; revision?: unknown } | null | undefined;

/**
 * 经验隔离用的 adapter 版本键：同一 provider/model/mediaType 在不同接口版本下经验互不注入。
 * 缺失 adapter（或三字段都为空）返回空串，代表 legacy/无接口版本请求。
 */
export function qualityAdapterKey(adapter: QualityAdapterIdentity): string {
  const protocol = typeof adapter?.protocol === "string" ? adapter.protocol.trim() : "";
  const prompt = typeof adapter?.prompt === "string" ? adapter.prompt.trim() : "";
  const revision = typeof adapter?.revision === "number" && Number.isFinite(adapter.revision) ? String(adapter.revision) : "";
  return protocol || prompt || revision ? `${protocol}|${prompt}|${revision}` : "";
}

function lessonKey(providerId: string, modelId: string, mediaType: string, defectType: string, adapterKey: string) {
  return `${providerId}|${modelId}|${mediaType}|${adapterKey}|${defectType}`;
}

/** 经验条目稳定 id（不含时间），用于注入追踪与修订验证关联；adapterKey 参与 id，接口版本升级不会复用旧经验。 */
export function qualityLessonId(providerId: string, modelId: string, mediaType: string, defectType: string, mitigation: string, adapterKey = "") {
  return createHash("sha256").update(`${providerId}\u0000${modelId}\u0000${mediaType}\u0000${adapterKey}\u0000${defectType}\u0000${mitigation.trim()}`).digest("hex").slice(0, 16);
}

/** 把生成请求转成可核对的素材契约；物理/空间与禁止项是视频/图片的通用检查点。 */
export function buildQualityContract(request: MediaGenerationRequest, mediaType: "image" | "video"): QualityContract {
  const prompt = typeof request.prompt === "string" ? request.prompt : "";
  const required = [
    "主体/角色数量与身份与 Prompt 一致",
    "服装、道具、场景、时间/天气与 Prompt 一致",
    "镜头景别、机位、朝向、构图与 Prompt 一致",
  ];
  const forbidden = [
    "Prompt 未提及的额外人物、物体、文字、水印、logo",
    "主体缺失、重复、替换或身份漂移",
  ];
  const physics = mediaType === "video"
    ? [
      "人物朝向、座位/椅子朝向、身体与家具接触关系合理",
      "无穿模、浮空、肢体穿插、物体穿透",
      "重力、支撑、碰撞、阴影与运动方向符合物理常识",
      "动作连续，无突然出现/消失的物体或跳变",
    ]
    : [
      "人物朝向、座位/椅子朝向、身体与家具接触关系合理",
      "无穿模、浮空、肢体数量错误、物体悬浮",
      "支撑、接触、阴影与透视关系合理",
    ];
  const references = Array.isArray(request.images)
    ? request.images.map((image, index) => `参考图 ${index + 1}：${image.path}`)
    : [];
  return { mediaType, prompt, required, forbidden, physics, references };
}

export type SubtitleCueHashInput = { clipId: string; text: string; startMs: number; endMs: number };

/**
 * 字幕清单内容 hash：登记（manifest 文件名/contentHash 字段）、文件内容与独立审查 reviewHash 共用同一函数。
 * ACT: 三处各算一个 hash 会让同一份字幕清单反复 pending/supersede；这里统一为 cues 的稳定序列化 hash。
 */
export function subtitleCuesHash(cues: SubtitleCueHashInput[]) {
  return createHash("sha256").update(JSON.stringify(cues)).digest("hex");
}

/** 字幕候选的审查去重 hash：路径 + 清单内容 hash（与图片/视频的 path + 文件内容 hash 口径一致）。 */
export function subtitleReviewHash(assetPath: string, cues: SubtitleCueHashInput[]) {
  return createHash("sha256").update(`${assetPath}\u0000${subtitleCuesHash(cues)}`).digest("hex");
}

export function formatQualityContract(contract: QualityContract) {
  return [
    `素材类型：${contract.mediaType}`,
    `Prompt：${contract.prompt}`,
    "必须满足：",
    ...contract.required.map(item => `- ${item}`),
    "禁止出现：",
    ...contract.forbidden.map(item => `- ${item}`),
    "物理/空间检查：",
    ...contract.physics.map(item => `- ${item}`),
    ...(contract.references.length ? ["参考素材：", ...contract.references.map(item => `- ${item}`)] : []),
  ].join("\n");
}

function normalizeLesson(raw: Partial<QualityLesson> & { key?: unknown }): QualityLesson | undefined {
  if (typeof raw.providerId !== "string" || typeof raw.modelId !== "string") return undefined;
  if (typeof raw.mediaType !== "string" || typeof raw.defectType !== "string") return undefined;
  if (typeof raw.mitigation !== "string" || !raw.mitigation.trim()) return undefined;
  const mediaType = raw.mediaType as QualityLesson["mediaType"];
  const defectType = raw.defectType as QualityDefect["type"];
  const mitigation = raw.mitigation.trim();
  const adapterKey = typeof raw.adapterKey === "string" ? raw.adapterKey : "";
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : qualityLessonId(raw.providerId, raw.modelId, mediaType, defectType, mitigation, adapterKey),
    key: typeof raw.key === "string" && raw.key ? raw.key : lessonKey(raw.providerId, raw.modelId, mediaType, defectType, adapterKey),
    providerId: raw.providerId,
    modelId: raw.modelId,
    mediaType,
    adapterKey,
    defectType,
    rootCause: typeof raw.rootCause === "string" ? raw.rootCause : "",
    mitigation,
    ...(typeof raw.failedPrompt === "string" ? { failedPrompt: raw.failedPrompt } : {}),
    ...(typeof raw.revisedPrompt === "string" ? { revisedPrompt: raw.revisedPrompt } : {}),
    ...(typeof raw.slot === "string" ? { slot: raw.slot } : {}),
    ...(typeof raw.candidateVersion === "number" ? { candidateVersion: raw.candidateVersion } : {}),
    ...(typeof raw.candidatePath === "string" ? { candidatePath: raw.candidatePath } : {}),
    verified: raw.verified === true,
    success: typeof raw.success === "number" && raw.success >= 0 ? raw.success : 0,
    failure: typeof raw.failure === "number" && raw.failure >= 0 ? raw.failure : 0,
    ...(typeof raw.verifiedAt === "string" ? { verifiedAt: raw.verifiedAt } : {}),
    ...(typeof raw.verifiedAssetPath === "string" ? { verifiedAssetPath: raw.verifiedAssetPath } : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
  };
}

const qualityLocks = new Map<string, Promise<unknown>>();

/** 同工作区经验文件串行读改写，避免并发 run/子 Agent 丢更新。 */
async function withQualityLock<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
  const previous = qualityLocks.get(cwd) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  const guard = next.catch(() => undefined);
  qualityLocks.set(cwd, guard);
  try { return await next; }
  finally { if (qualityLocks.get(cwd) === guard) qualityLocks.delete(cwd); }
}

async function readLessonsFile(cwd: string) {
  try {
    const parsed = JSON.parse(await readFile(join(cwd, lessonsFile), "utf8")) as { lessons?: unknown[] };
    return (parsed.lessons ?? []).flatMap(item => item && typeof item === "object" ? [normalizeLesson(item as Partial<QualityLesson>)] : []).filter((item): item is QualityLesson => Boolean(item));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [] as QualityLesson[];
  }
}

async function writeLessonsFile(cwd: string, lessons: QualityLesson[]) {
  await mkdir(join(cwd, ".agent/quality"), { recursive: true });
  await writeAtomic(join(cwd, lessonsFile), JSON.stringify({ lessons }, null, 2), { mode: 0o600 });
}

/** 记录一次素材审查发现：失败候选与修订策略先进入未验证状态，供后续“新候选通过”关联。新写入必须带当前 adapter 版本键。 */
export async function recordQualityLesson(cwd: string, lesson: {
  providerId: string;
  modelId: string;
  mediaType: QualityLesson["mediaType"];
  defectType: QualityDefect["type"];
  rootCause: string;
  mitigation: string;
  /** 当前请求实际使用的接口版本；缺省时按无 adapter（legacy 键）记录。 */
  adapter?: QualityAdapterIdentity;
  adapterKey?: string;
  failedPrompt?: string;
  revisedPrompt?: string;
  slot?: string;
  candidateVersion?: number;
  candidatePath?: string;
}) {
  return withQualityLock(cwd, async () => {
    const adapterKey = lesson.adapterKey ?? qualityAdapterKey(lesson.adapter);
    const lessons = await readLessonsFile(cwd);
    const id = qualityLessonId(lesson.providerId, lesson.modelId, lesson.mediaType, lesson.defectType, lesson.mitigation, adapterKey);
    const existing = lessons.find(item => item.id === id);
    const next: QualityLesson = {
      id,
      key: lessonKey(lesson.providerId, lesson.modelId, lesson.mediaType, lesson.defectType, adapterKey),
      providerId: lesson.providerId,
      modelId: lesson.modelId,
      mediaType: lesson.mediaType,
      adapterKey,
      defectType: lesson.defectType,
      rootCause: lesson.rootCause,
      mitigation: lesson.mitigation.trim(),
      ...(lesson.failedPrompt ? { failedPrompt: lesson.failedPrompt } : existing?.failedPrompt ? { failedPrompt: existing.failedPrompt } : {}),
      ...(lesson.revisedPrompt ? { revisedPrompt: lesson.revisedPrompt } : existing?.revisedPrompt ? { revisedPrompt: existing.revisedPrompt } : {}),
      ...(lesson.slot ? { slot: lesson.slot } : existing?.slot ? { slot: existing.slot } : {}),
      ...(lesson.candidateVersion !== undefined ? { candidateVersion: lesson.candidateVersion } : existing?.candidateVersion !== undefined ? { candidateVersion: existing.candidateVersion } : {}),
      ...(lesson.candidatePath ? { candidatePath: lesson.candidatePath } : existing?.candidatePath ? { candidatePath: existing.candidatePath } : {}),
      verified: existing?.verified === true,
      success: existing?.success ?? 0,
      failure: (existing?.failure ?? 0) + 1,
      ...(existing?.verifiedAt ? { verifiedAt: existing.verifiedAt } : {}),
      ...(existing?.verifiedAssetPath ? { verifiedAssetPath: existing.verifiedAssetPath } : {}),
      updatedAt: new Date().toISOString(),
    };
    const nextLessons = [next, ...lessons.filter(item => item.id !== id)].slice(0, lessonLimit);
    await writeLessonsFile(cwd, nextLessons);
    return next;
  });
}

function normalizePromptText(value: string | undefined) {
  return (value ?? "").replace(/\s+/g, "").replace(/[，。；：、,.;:!?！？"'“”‘’（）()【】\[\]-]/g, "").toLowerCase();
}

/**
 * “修订后的新候选通过”才把对应经验标 verified/success。
 * 关联口径：同一 provider/model/媒体类型 + 同一接口版本（adapter 键），同一素材槽的最近失败候选，且新候选实际提交的 Prompt
 * 包含审查给出的修订 Prompt（前 80 字归一化比较）；匹配不上则保持未验证，不能凭“同槽通过”冒充，也不能跨接口版本冒充。
 */
export async function verifyQualityLessons(cwd: string, input: {
  providerId: string;
  modelId: string;
  mediaType: QualityLesson["mediaType"];
  slot: string;
  submittedPrompt?: string;
  assetPath: string;
  /** 当前请求/候选实际使用的接口版本；缺省时只验证无 adapter 的 legacy 经验。 */
  adapter?: QualityAdapterIdentity;
  adapterKey?: string;
}) {
  return withQualityLock(cwd, async () => {
    const adapterKey = input.adapterKey ?? qualityAdapterKey(input.adapter);
    const lessons = await readLessonsFile(cwd);
    const submitted = normalizePromptText(input.submittedPrompt);
    const verified: QualityLesson[] = [];
    if (!submitted) return verified;
    for (const lesson of lessons) {
      if (lesson.verified) continue;
      if (lesson.providerId !== input.providerId || lesson.modelId !== input.modelId || lesson.mediaType !== input.mediaType) continue;
      if (lesson.adapterKey !== adapterKey) continue;
      if (lesson.slot !== input.slot) continue;
      const revision = normalizePromptText(lesson.revisedPrompt ?? lesson.mitigation).slice(0, 80);
      if (revision.length < 4 || !submitted.includes(revision)) continue;
      lesson.verified = true;
      lesson.success += 1;
      lesson.verifiedAt = new Date().toISOString();
      lesson.verifiedAssetPath = input.assetPath;
      lesson.updatedAt = lesson.verifiedAt;
      verified.push(lesson);
    }
    if (verified.length) await writeLessonsFile(cwd, lessons);
    return verified;
  });
}

/** 已注入 Prompt 的已验证经验重新生效时累计 success，便于区分“被复用”和“仅存在”。 */
export async function noteQualityLessonReuse(cwd: string, lessonIds: string[]) {
  if (!lessonIds.length) return;
  await withQualityLock(cwd, async () => {
    const lessons = await readLessonsFile(cwd);
    let changed = false;
    for (const lesson of lessons) {
      if (!lessonIds.includes(lesson.id) || !lesson.verified) continue;
      lesson.success += 1;
      lesson.updatedAt = new Date().toISOString();
      changed = true;
    }
    if (changed) await writeLessonsFile(cwd, lessons);
  });
}

export function qualityReportSummary(report: MediaQualityReport) {
  const blockers = report.defects.filter(item => item.severity === "blocker" || item.severity === "major");
  return [
    `素材：${report.assetPath}`,
    `结论：${report.pass ? "通过" : "不通过"}`,
    ...(report.score !== undefined ? [`评分：${report.score}`] : []),
    ...blockers.map(item => `- [${item.severity}] ${item.type}：${item.evidence}；修复：${item.fix}`),
    ...(report.revisedPrompt ? [`建议修订 Prompt：${report.revisedPrompt}`] : []),
  ].join("\n");
}

/** 素材路径的稳定标识，用于 run 级质检账本去重。 */
export function qualityAssetId(path: string) {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}
