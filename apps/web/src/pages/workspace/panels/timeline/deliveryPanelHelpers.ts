// ACT: 交付面板的纯逻辑：设置归一与持久化、后期声音候选、交付合同构建、回执分组与定向复检合并。
// 组件只负责展示与交互，合同/回执的字段口径都收在这里，便于测试与两端对齐。
import type { Timeline } from "@easyvideogen/node-shared/timeline";

/** 交付设置持久化键；与效果偏好同样放在 localStorage，不进入时间轴文档。 */
export const deliverySettingsStorageKey = "easyvideogen.timelineDelivery";
/** 交付设置的工作区/画布作用域：项目素材路径不得跨画布共享。 */
export type DeliverySettingsScope = { directory: string; canvasPath: string };
export function deliverySettingsStorageKeyFor(directory: string, canvasPath: string) {
  return `${deliverySettingsStorageKey}:${encodeURIComponent(directory)}:${encodeURIComponent(canvasPath)}`;
}
/** 作用域不完整（未打开项目/画布）时不落盘，避免不同项目共用一个空作用域键。 */
function scopedStorageKey(scope?: DeliverySettingsScope) {
  if (!scope) return deliverySettingsStorageKey;
  if (!scope.directory || !scope.canvasPath) return undefined;
  return deliverySettingsStorageKeyFor(scope.directory, scope.canvasPath);
}
/** 单路后期媒体路径上限，与服务端 deliveryContractSchema 一致。 */
export const deliveryPathLimit = 64;

export type DeliverySoundMode = "native" | "post" | "none";
export type DeliveryPathCategory = "voiceover" | "music" | "sfx";

export interface DeliveryLoudnessSpec {
  targetLufs?: number;
  toleranceLufs?: number;
  maxTruePeakDbfs?: number;
  maxLra?: number;
}

export interface DeliveryIssue {
  code: string;
  severity: "error" | "warning";
  message: string;
  shotId?: string;
  path?: string;
}

/** 导出回执里的实测响度；只在合同声明了响度规格且真实测到时才由服务端带回。 */
export interface DeliveryLoudnessMeasurement {
  integratedLufs?: number;
  truePeakDbfs?: number;
  lra?: number;
}

export interface DeliveryReceipt {
  ok: boolean;
  issues: DeliveryIssue[];
  loudness?: DeliveryLoudnessMeasurement;
}

export interface DeliveryContract {
  shots: { id: string; label?: string }[];
  sound: {
    mode: DeliverySoundMode;
    voiceoverPaths: string[];
    sfxPaths: string[];
    musicPaths: string[];
    loudness?: DeliveryLoudnessSpec;
  };
  subtitles: boolean;
}

export interface DeliveryPostPath {
  path: string;
  category: DeliveryPathCategory;
}

export interface DeliverySettings {
  /** 关闭时按旧行为导出：不带交付合同，也不做交付核验。 */
  enabled: boolean;
  soundMode: DeliverySoundMode;
  subtitles: boolean;
  /** 留空的字段不做响度判定。 */
  loudness: DeliveryLoudnessSpec;
  /** 勾选的时间轴音频轨素材（含自动判定的类别）。 */
  postPaths: DeliveryPostPath[];
  /** 手动输入的工作区相对路径，无法判定类别，统一按音乐归入。 */
  manualPaths: string[];
}

export interface DeliverySettingsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function defaultDeliverySettings(): DeliverySettings {
  return { enabled: false, soundMode: "native", subtitles: false, loudness: {}, postPaths: [], manualPaths: [] };
}

function defaultStorage(): DeliverySettingsStorage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/** 工作区相对路径归一：统一分隔符并去掉开头一层 ./ 或 /；绝对路径与越界段一律拒绝。 */
export function normalizeDeliveryPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.replaceAll("\\", "/").trim().replace(/^\.?\//, "");
  if (!path || path.length > 4096) return undefined;
  if (/^[a-z][a-z\d+.-]*:/i.test(path)) return undefined;
  if (path.split("/").some(part => part === ".." || part === "." || /[<>:"|?*\u0000-\u001f]/.test(part))) return undefined;
  return path;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampNumber(value: unknown, min: number, max: number): number | undefined {
  const number = finiteNumber(value);
  if (number === undefined) return undefined;
  return Math.min(max, Math.max(min, number));
}

/** 响度规格归一：只保留合法字段并按服务端范围夹取；全部为空时返回 undefined（不做判定）。 */
export function normalizeLoudnessSpec(value: unknown): DeliveryLoudnessSpec | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const targetLufs = clampNumber(record.targetLufs, -70, 0);
  const toleranceLufs = clampNumber(record.toleranceLufs, 0, 30);
  const maxTruePeakDbfs = clampNumber(record.maxTruePeakDbfs, -70, 20);
  const maxLra = clampNumber(record.maxLra, 0, 60);
  const spec: DeliveryLoudnessSpec = {
    ...(targetLufs !== undefined ? { targetLufs } : {}),
    ...(toleranceLufs !== undefined ? { toleranceLufs } : {}),
    ...(maxTruePeakDbfs !== undefined ? { maxTruePeakDbfs } : {}),
    ...(maxLra !== undefined ? { maxLra } : {}),
  };
  return Object.keys(spec).length ? spec : undefined;
}

function normalizePostPaths(value: unknown): DeliveryPostPath[] {
  if (!Array.isArray(value)) return [];
  const result: DeliveryPostPath[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as { path?: unknown; category?: unknown };
    const path = normalizeDeliveryPath(record.path);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    result.push({ path, category: record.category === "voiceover" || record.category === "sfx" ? record.category : "music" });
    if (result.length >= deliveryPathLimit) break;
  }
  return result;
}

function normalizeManualPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const path = normalizeDeliveryPath(item);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    result.push(path);
    if (result.length >= deliveryPathLimit) break;
  }
  return result;
}

/** 读取持久化设置：解析失败或字段非法都回落到默认值，不抛错。 */
export function loadDeliverySettings(storage?: DeliverySettingsStorage | null, scope?: DeliverySettingsScope): DeliverySettings {
  const target = storage === undefined ? defaultStorage() : storage ?? undefined;
  if (!target) return defaultDeliverySettings();
  const key = scopedStorageKey(scope);
  if (!key) return defaultDeliverySettings();
  try {
    const raw = target.getItem(key);
    if (raw) return normalizeDeliverySettings(JSON.parse(raw));
    if (!scope) return defaultDeliverySettings();
    // ACT: 旧全局键只迁移通用开关与响度；项目素材路径不能带进另一张画布。
    const legacyRaw = target.getItem(deliverySettingsStorageKey);
    if (!legacyRaw) return defaultDeliverySettings();
    const legacy = normalizeDeliverySettings(JSON.parse(legacyRaw));
    return { ...legacy, postPaths: [], manualPaths: [] };
  } catch {
    return defaultDeliverySettings();
  }
}

/** 保存设置；localStorage 不可用或写满时静默降级（导出仍按内存状态工作）。 */
export function saveDeliverySettings(settings: DeliverySettings, storage?: DeliverySettingsStorage | null, scope?: DeliverySettingsScope): void {
  const target = storage === undefined ? defaultStorage() : storage ?? undefined;
  if (!target) return;
  const key = scopedStorageKey(scope);
  if (!key) return;
  try {
    target.setItem(key, JSON.stringify(settings));
  } catch {
    // ACT: 隐私模式/配额不足时不阻断导出，只放弃持久化。
  }
}

/** 任意输入归一为可用设置：布尔/枚举按白名单，路径与响度按合同口径清洗。 */
export function normalizeDeliverySettings(value: unknown): DeliverySettings {
  const fallback = defaultDeliverySettings();
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const record = value as Record<string, unknown>;
  const soundMode: DeliverySoundMode = record.soundMode === "post" || record.soundMode === "none" ? record.soundMode : "native";
  return {
    enabled: record.enabled === true,
    soundMode,
    subtitles: record.subtitles === true,
    loudness: normalizeLoudnessSpec(record.loudness) ?? {},
    postPaths: normalizePostPaths(record.postPaths),
    manualPaths: normalizeManualPaths(record.manualPaths),
  };
}

const voiceoverPattern = /配音|旁白|人声|口播|解说|对白|voice|voiceover|narration|\bvo[_-]|\bdub\b/i;
const sfxPattern = /音效|特效|环境音|拟音|sfx|sound\s*effect|\bfx\b|foley|ambience/i;

/** 按片段名称与路径推断后期声音类别；无法判定时按音乐处理。 */
export function classifyDeliveryAudioPath(path: string, name?: string): DeliveryPathCategory {
  const text = `${name ?? ""} ${path}`;
  if (voiceoverPattern.test(text)) return "voiceover";
  if (sfxPattern.test(text)) return "sfx";
  return "music";
}

export interface DeliveryAudioCandidate {
  path: string;
  category: DeliveryPathCategory;
  name?: string;
}

/** 从时间轴音频轨片段提取后期声音候选：去重、跳过禁用片段，类别无法判定时按音乐处理。 */
export function collectPostAudioCandidates(timeline: Timeline): DeliveryAudioCandidate[] {
  const seen = new Set<string>();
  const result: DeliveryAudioCandidate[] = [];
  for (const track of timeline.tracks) {
    if (track.kind !== "audio") continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const path = clip.assetRef.path ? normalizeDeliveryPath(clip.assetRef.path) : undefined;
      if (!path || seen.has(path)) continue;
      seen.add(path);
      const name = clip.name?.trim() || undefined;
      result.push({ path, category: classifyDeliveryAudioPath(path, name), ...(name ? { name } : {}) });
      if (result.length >= deliveryPathLimit) return result;
    }
  }
  return result;
}

/**
 * 由面板设置构建交付合同；未启用时返回 undefined（导出保持旧行为）。
 * shots 由 Agent 制作流程维护，手动导出固定传空数组。
 */
export function buildDeliveryContract(settings: DeliverySettings): DeliveryContract | undefined {
  if (!settings.enabled) return undefined;
  const categories = new Map<string, DeliveryPathCategory>();
  for (const item of [...settings.postPaths, ...settings.manualPaths.map(path => ({ path, category: "music" as const }))]) {
    const path = normalizeDeliveryPath(item.path);
    if (path && !categories.has(path)) categories.set(path, item.category);
  }
  const pathsOf = (category: DeliveryPathCategory) => [...categories]
    .filter(([, itemCategory]) => itemCategory === category)
    .map(([path]) => path)
    .slice(0, deliveryPathLimit);
  const sound = settings.soundMode === "post"
    ? {
      mode: settings.soundMode,
      voiceoverPaths: pathsOf("voiceover"),
      sfxPaths: pathsOf("sfx"),
      musicPaths: pathsOf("music"),
    }
    : { mode: settings.soundMode, voiceoverPaths: [], sfxPaths: [], musicPaths: [] };
  // ACT: 无声成片无法满足响度规格；mode=none 时不提交 loudness，避免必然失败的合同。
  const loudness = settings.soundMode === "none" ? undefined : normalizeLoudnessSpec(settings.loudness);
  return {
    shots: [],
    sound: { ...sound, ...(loudness ? { loudness } : {}) },
    subtitles: settings.subtitles,
  };
}

/** 回执按严重度分组展示：error 是阻断项，warning 是需注意项。 */
export function groupDeliveryIssues(issues: readonly DeliveryIssue[]): { errors: DeliveryIssue[]; warnings: DeliveryIssue[] } {
  const errors: DeliveryIssue[] = [];
  const warnings: DeliveryIssue[] = [];
  for (const issue of issues) {
    if (issue.severity === "error") errors.push(issue);
    else warnings.push(issue);
  }
  return { errors, warnings };
}

/**
 * 定向复检结果合并：只替换该 code 的问题，其余 finding 原样保留，并按剩余 error 重算 ok。
 * 复检后该 code 不再有问题时，对应的 finding 从回执里消失。
 */
export function applyFindingRecheck(receipt: DeliveryReceipt, code: string, issues: readonly DeliveryIssue[]): DeliveryReceipt {
  const next: DeliveryIssue[] = [];
  let inserted = false;
  for (const issue of receipt.issues) {
    if (issue.code !== code) {
      next.push(issue);
      continue;
    }
    if (!inserted) {
      next.push(...issues);
      inserted = true;
    }
  }
  if (!inserted) next.push(...issues);
  return { ...receipt, issues: next, ok: !next.some(issue => issue.severity === "error") };
}
