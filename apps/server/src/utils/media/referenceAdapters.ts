import { createHash } from "node:crypto";
import {
  createEmptyTimeline,
  createMediaTime,
  type Timeline,
  type TimelineClip,
} from "@easyvideogen/node-shared/timeline";
import { projectAnalysisShots } from "@easyvideogen/node-shared/shotAnalysisImport";

/**
 * 来源分析工程适配器：把 breakdown.json 与 result.json 两种记录投影成同一份镜头候选。
 * ACT: 写盘前先全量验证；任一镜头非法则整批 0 写，并定位到具体条目的字段。
 */
export type ReferenceShotCandidate = { index: number; startSeconds: number; endSeconds: number; label?: string; assetPath?: string };

export type ShotIssue = { index: number; field: "startSeconds" | "endSeconds" | "order"; message: string };

export type ShotValidation = { ok: boolean; issues: ShotIssue[] };

/** 单条记录：接受秒或毫秒字段，统一换算成秒。 */
function readShot(record: unknown, index: number): ReferenceShotCandidate | ShotIssue {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { index, field: "startSeconds", message: `第 ${index + 1} 条镜头记录不是对象` };
  }
  const value = record as Record<string, unknown>;
  const start = numberField(value, ["start", "startSeconds", "startMs", "in"]);
  const end = numberField(value, ["end", "endSeconds", "endMs", "out"]);
  if (start === undefined) return { index, field: "startSeconds", message: `第 ${index + 1} 条镜头缺少起始时间` };
  if (end === undefined) return { index, field: "endSeconds", message: `第 ${index + 1} 条镜头缺少结束时间` };
  const label = typeof value.label === "string" ? value.label : typeof value.description === "string" ? value.description : undefined;
  const assetPath = typeof value.assetPath === "string" ? value.assetPath : typeof value.path === "string" ? value.path : undefined;
  return { index, startSeconds: start, endSeconds: end, ...(label ? { label } : {}), ...(assetPath ? { assetPath } : {}) };
}

function numberField(record: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    return /ms/i.test(key) ? raw / 1000 : raw;
  }
  return undefined;
}

function isIssue(value: ReferenceShotCandidate | ShotIssue): value is ShotIssue {
  return "message" in value;
}

function collect(rawRecords: unknown): { shots: ReferenceShotCandidate[]; issues: ShotIssue[] } {
  const records = Array.isArray(rawRecords) ? rawRecords : Array.isArray((rawRecords as { shots?: unknown })?.shots) ? (rawRecords as { shots: unknown[] }).shots : [];
  const shots: ReferenceShotCandidate[] = [];
  const issues: ShotIssue[] = [];
  records.forEach((record, index) => {
    const parsed = readShot(record, index);
    if (isIssue(parsed)) issues.push(parsed);
    else shots.push(parsed);
  });
  return { shots, issues };
}

/** 逐项校验：终点必须晚于起点，且条目顺序不能倒序。 */
export function validateReferenceShots(shots: readonly ReferenceShotCandidate[]): ShotValidation {
  const issues: ShotIssue[] = [];
  shots.forEach((shot, index) => {
    if (shot.endSeconds <= shot.startSeconds) {
      issues.push({ index, field: "endSeconds", message: `第 ${index + 1} 条镜头的终点不晚于起点（${shot.startSeconds}s → ${shot.endSeconds}s）` });
    }
    const previous = shots[index - 1];
    if (previous && shot.startSeconds < previous.startSeconds) {
      issues.push({ index, field: "order", message: `第 ${index + 1} 条镜头的起点早于上一条，顺序不一致` });
    }
  });
  return { ok: issues.length === 0, issues };
}

export type ReferenceProjection = {
  kind: "breakdown" | "result";
  shots: ReferenceShotCandidate[];
};

/** breakdown.json：顶层 shots 数组，时间以秒记录。 */
export function projectBreakdownJson(raw: unknown): ReferenceProjection {
  const { shots, issues } = collect(raw);
  if (issues.length) throw Object.assign(new Error(issues.map(issue => issue.message).join("；")), { code: "REFERENCE_SHOT_INVALID", issues });
  const validation = validateReferenceShots(shots);
  if (!validation.ok) throw Object.assign(new Error(validation.issues.map(issue => issue.message).join("；")), { code: "REFERENCE_SHOT_INVALID", issues: validation.issues });
  return { kind: "breakdown", shots };
}

/** result.json：顶层 scenes 或 shots 数组，时间可能是毫秒。 */
export function projectResultJson(raw: unknown): ReferenceProjection {
  const source = Array.isArray((raw as { scenes?: unknown })?.scenes) ? (raw as { scenes: unknown[] }).scenes : raw;
  const { shots, issues } = collect(source);
  if (issues.length) throw Object.assign(new Error(issues.map(issue => issue.message).join("；")), { code: "REFERENCE_SHOT_INVALID", issues });
  // 单份来源也要全量校验，坏副本不能先产出候选再被上层拦下。
  const validation = validateReferenceShots(shots);
  if (!validation.ok) throw Object.assign(new Error(validation.issues.map(issue => issue.message).join("；")), { code: "REFERENCE_SHOT_INVALID", issues: validation.issues });
  return { kind: "result", shots };
}

/** 两个来源的逐项起止一致性：同序号镜头的起止时间必须一致。 */
export function compareProjections(a: ReferenceProjection, b: ReferenceProjection) {
  const length = Math.min(a.shots.length, b.shots.length);
  const mismatches: { index: number; differences: string[] }[] = [];
  for (let index = 0; index < length; index += 1) {
    const left = a.shots[index]!;
    const right = b.shots[index]!;
    const differences: string[] = [];
    if (left.startSeconds !== right.startSeconds) differences.push("startSeconds");
    if (left.endSeconds !== right.endSeconds) differences.push("endSeconds");
    if (differences.length) mismatches.push({ index, differences });
  }
  return { consistent: mismatches.length === 0 && a.shots.length === b.shots.length, mismatches, compared: length };
}

/**
 * 导入草稿：先全量验证两份来源，再产出落位建议；失败时 writes 恒为 0。
 */
/** 分析域入口：与绑定条目共用同一份投影与校验（只读、非法区间整批 0 写）。 */
export function projectAnalysisReferenceShots(input: { sourcePath: string; sourceHash: string; startSeconds: number; endSeconds: number; label?: string }[]) {
  return projectAnalysisShots(input);
}

export function buildReferenceImportDraft(input: { breakdown?: unknown; result?: unknown }) {
  const projections: ReferenceProjection[] = [];
  try {
    if (input.breakdown !== undefined) projections.push(projectBreakdownJson(input.breakdown));
    if (input.result !== undefined) projections.push(projectResultJson(input.result));
  } catch (error) {
    return { ok: false as const, writes: 0, issues: ((error as { issues?: ShotIssue[] }).issues ?? []), message: (error as Error).message };
  }
  for (const projection of projections) {
    const validation = validateReferenceShots(projection.shots);
    if (!validation.ok) return { ok: false as const, writes: 0, issues: validation.issues, message: validation.issues.map(issue => issue.message).join("；") };
  }
  const comparison = projections.length === 2 ? compareProjections(projections[0]!, projections[1]!) : undefined;
  return { ok: true as const, writes: projections.length, projections, ...(comparison ? { comparison } : {}) };
}

/** 参考镜头来源版本：只由镜头内容（起止、标签、素材路径）决定，来源改写后旧版本即失效。 */
export function referenceShotsSourceHash(shots: readonly ReferenceShotCandidate[]): string {
  return createHash("sha256").update(JSON.stringify(shots.map(shot => ({
    startSeconds: shot.startSeconds,
    endSeconds: shot.endSeconds,
    ...(shot.label ? { label: shot.label } : {}),
    ...(shot.assetPath ? { assetPath: shot.assetPath } : {}),
  })))).digest("hex");
}

/** 把已校验的参考镜头投影成候选时间轴：每个镜头一段，顺时排在主视频轨上。 */
export function buildReferenceTimeline(
  shots: readonly ReferenceShotCandidate[],
  options: { timebase?: number; fps?: { numerator: number; denominator: number }; name?: string } = {},
): Timeline {
  if (!shots.length) throw Object.assign(new Error("参考片没有可投影的镜头，未生成候选时间轴"), { code: "REFERENCE_SHOT_EMPTY" });
  const validation = validateReferenceShots(shots);
  if (!validation.ok) throw Object.assign(new Error(validation.issues.map(issue => issue.message).join("；")), { code: "REFERENCE_SHOT_INVALID", issues: validation.issues });
  const timebase = options.timebase ?? createEmptyTimeline().timebase;
  const toTicks = (seconds: number) => Math.round(seconds * timebase);
  const timeline = createEmptyTimeline(options.name ?? "参考片候选时间轴");
  if (options.fps) timeline.fps = { ...options.fps };
  const clips: TimelineClip[] = shots.map((shot, index) => {
    const startTicks = toTicks(shot.startSeconds);
    const durationTicks = Math.max(1, toTicks(shot.endSeconds) - startTicks);
    return {
      id: `ref-clip-${index + 1}`,
      name: shot.label ?? `镜头 ${index + 1}`,
      assetRef: {
        assetId: `reference-shot-${index + 1}`,
        kind: "video",
        ...(shot.assetPath ? { path: shot.assetPath } : {}),
        sourceDuration: createMediaTime(durationTicks, timebase),
      },
      start: createMediaTime(startTicks, timebase),
      duration: createMediaTime(durationTicks, timebase),
      trimIn: createMediaTime(0, timebase),
      trimOut: createMediaTime(durationTicks, timebase),
    };
  });
  timeline.tracks.push({ id: "video-main", kind: "video", clips });
  return timeline;
}
