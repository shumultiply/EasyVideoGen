import type { Timeline, TimelineClip } from "./types.ts";

/**
 * 剪映明文工程交换：只映射视频/音频/文字与起止微秒，原文件不覆盖。
 * ACT: 未知字段列为损失项；遇到加密或版本受限的草稿直接拒绝，不猜测、不写盘。
 */
export const draftExchangeLossFields = ["effects", "transitions", "keyframes", "masks", "speed"] as const;

export type PlainDraftClip = {
  kind: "video" | "audio" | "text";
  startMicros: number;
  endMicros: number;
  /** 素材引用保持原样，不改路径、不改 id。 */
  assetId: string;
  assetPath?: string;
  text?: string;
};

export type PlainDraftTrack = { kind: "video" | "audio" | "text"; clips: PlainDraftClip[] };

export type PlainDraft = { timebase: number; tracks: PlainDraftTrack[]; losses: string[] };

export type DraftExchangeResult = { ok: true; draft: PlainDraft; writes: number } | { ok: false; code: "encryptedDraft" | "versionLimited" | "unsupportedClip"; writes: 0; message: string };

/** ticks → 微秒：按时间基换算，1 秒 = 1_000_000 微秒。 */
export function ticksToMicros(ticks: number, timebase: number) {
  if (!Number.isFinite(ticks) || ticks < 0) throw Object.assign(new Error("时码必须是非负整数 tick"), { code: "DRAFT_TIME_INVALID" });
  if (!Number.isFinite(timebase) || timebase <= 0) throw Object.assign(new Error("时间基无效"), { code: "DRAFT_TIMEBASE_INVALID" });
  return Math.round((ticks / timebase) * 1_000_000);
}

function kindOfTrack(track: { kind: string }): "video" | "audio" | "text" | undefined {
  if (track.kind === "video" || track.kind === "audio" || track.kind === "text") return track.kind;
  return undefined;
}

/** 检测加密草稿：明文 JSON 之外的结构（含密文字段/二进制头）一律拒绝。 */
export function detectDraftObstacle(raw: unknown): "encryptedDraft" | "versionLimited" | undefined {
  if (typeof raw === "string") {
    if (/ENC|encrypted|cipher/i.test(raw)) return "encryptedDraft";
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (record.encrypted === true || typeof record.cipherText === "string") return "encryptedDraft";
  if (typeof record.draftVersion === "number" && record.draftVersion > 1) return "versionLimited";
  return undefined;
}

/** 原生时间轴 → 明文草稿：未知字段进损失项，素材引用保持不变。 */
export function timelineToPlainDraft(timeline: Timeline): DraftExchangeResult {
  const obstacle = detectDraftObstacle(timeline);
  if (obstacle === "encryptedDraft") return { ok: false, code: "encryptedDraft", writes: 0, message: "草稿是加密结构，无法以明文交换；请先在原工具导出明文工程" };
  if (obstacle === "versionLimited") return { ok: false, code: "versionLimited", writes: 0, message: "草稿版本高于当前支持范围，已拒绝转换" };
  const losses = new Set<string>();
  const tracks: PlainDraftTrack[] = [];
  for (const track of timeline.tracks) {
    const kind = kindOfTrack(track);
    if (!kind) { losses.add("trackKind"); continue; }
    const clips: PlainDraftClip[] = [];
    for (const clip of track.clips) {
      const mapped = mapClip(clip, kind, timeline.timebase, losses);
      if (mapped) clips.push(mapped);
    }
    if (clips.length) tracks.push({ kind, clips });
  }
  return { ok: true, draft: { timebase: timeline.timebase, tracks, losses: [...losses] }, writes: 0 };
}

function mapClip(clip: TimelineClip, kind: "video" | "audio" | "text", timebase: number, losses: Set<string>): PlainDraftClip | undefined {
  if (clip.effects?.length) losses.add("effects");
  if (clip.speed !== undefined && clip.speed !== 1) losses.add("speed");
  // ACT: 起止时间按片段在时间轴上的位置换算成微秒。
  const startMicros = ticksToMicros(clip.start.ticks, timebase);
  const endMicros = ticksToMicros(clip.start.ticks + clip.duration.ticks, timebase);
  const base = { kind, startMicros, endMicros, assetId: clip.assetRef.assetId, ...(clip.assetRef.path ? { assetPath: clip.assetRef.path } : {}) };
  if (kind === "text") return { ...base, ...(clip.text !== undefined ? { text: clip.text } : {}) };
  return base;
}

/** 明文草稿 → 落位建议：只返回文本，由调用方写新文件；原文件永不覆盖。 */
export function exportPlainDraft(input: { draft: PlainDraft; originalPath: string; targetPath: string }) {
  if (input.originalPath === input.targetPath) {
    throw Object.assign(new Error("交换输出不能覆盖原草稿，请另存为新文件"), { code: "DRAFT_OVERWRITE_REJECTED" });
  }
  return { content: `${JSON.stringify(input.draft, null, 2)}\n`, targetPath: input.targetPath, overwritesOriginal: false as const };
}

/** 明文草稿回读：微秒 → 整数 tick，拒绝穿越路径与密文，三类片段都可重编辑。 */
export type RestoredClip = {
  id: string;
  kind: "video" | "audio" | "text";
  startTicks: number;
  durationTicks: number;
  assetRef: { assetId: string; path?: string };
  text?: string;
};

export type DraftRestoreResult = { ok: true; clips: RestoredClip[]; writes: 0 } | { ok: false; code: "encryptedDraft" | "pathTraversal" | "invalidTime"; writes: 0; message: string };

/** 微秒 → tick：1 秒 = 1_000_000 微秒 = timebase tick。 */
export function microsToTicks(micros: number, timebase: number) {
  if (!Number.isFinite(micros) || micros < 0) throw Object.assign(new Error("起止微秒必须是非负数值"), { code: "DRAFT_TIME_INVALID" });
  if (!Number.isFinite(timebase) || timebase <= 0) throw Object.assign(new Error("时间基无效"), { code: "DRAFT_TIMEBASE_INVALID" });
  return Math.round((micros / 1_000_000) * timebase);
}

function safeAssetPath(path: string | undefined) {
  if (path === undefined) return true;
  if (!path.trim()) return false;
  if (/^[a-zA-Z]:[\\/]/.test(path) || path.startsWith("/") || path.startsWith("\\")) return false;
  return !path.replaceAll("\\", "/").split("/").some(part => part === "..");
}

/** 回读明文草稿：素材根内才允许，越界整体拒绝且 0 写。 */
export function plainDraftToClips(input: { draft: PlainDraft; timebase: number }): DraftRestoreResult {
  const obstacle = detectDraftObstacle(input.draft);
  if (obstacle === "encryptedDraft") return { ok: false, code: "encryptedDraft", writes: 0, message: "草稿是加密结构，无法回读" };
  if (obstacle === "versionLimited") return { ok: false, code: "encryptedDraft", writes: 0, message: "草稿版本受限，无法回读" };
  const clips: RestoredClip[] = [];
  for (const track of input.draft.tracks) {
    for (const [index, clip] of track.clips.entries()) {
      if (!safeAssetPath(clip.assetPath)) {
        return { ok: false, code: "pathTraversal", writes: 0, message: `第 ${index + 1} 条片段的素材路径越界，已拒绝回读` };
      }
      const startTicks = microsToTicks(clip.startMicros, input.timebase);
      const endTicks = microsToTicks(clip.endMicros, input.timebase);
      if (endTicks < startTicks) return { ok: false, code: "invalidTime", writes: 0, message: `第 ${index + 1} 条片段的结束早于开始` };
      clips.push({
        id: `${track.kind}-${index + 1}`,
        kind: clip.kind,
        startTicks,
        durationTicks: endTicks - startTicks,
        assetRef: { assetId: clip.assetId, ...(clip.assetPath ? { path: clip.assetPath } : {}) },
        ...(clip.text !== undefined ? { text: clip.text } : {}),
      });
    }
  }
  return { ok: true, clips, writes: 0 };
}

// ---------------------------------------------------------------------------
// 明文/受保护草稿分流：只受理已授权的明文结构；未知版本或受保护内容交回官方导出入口，
// 不破解加密、不覆盖原文件；官方导出的明文替代文件可通过同一入口导入。
// ---------------------------------------------------------------------------
export type DraftExchangeEntry = {
  mode: "officialExport";
  /** 请在原工具里导出明文的合法交换入口；不是解密入口。 */
  action: "exportPlainDraftFromOriginalTool";
  sourcePath: string;
  outputPath: string;
  overwritesOriginal: false;
  instructions: string;
};

export type DraftExchangeOutcome =
  | {
    status: "plain";
    authorized: true;
    draft: PlainDraft;
    clips: RestoredClip[];
    clipCount: number;
    output: { content: string; targetPath: string; overwritesOriginal: false };
    writes: 0;
    decryptions: 0;
    sourceUnchanged: true;
  }
  | {
    status: "needsOfficialExport";
    needsOfficialExport: true;
    code: "encryptedDraft" | "versionLimited" | "authorizationRequired" | "invalidDraft";
    message: string;
    exchangeEntry: DraftExchangeEntry;
    writes: 0;
    decryptions: 0;
    sourceUnchanged: true;
    /** 已拿到官方导出的明文替代文件时，可在不触碰受保护原字节的前提下导入它。 */
    alternative?: { draft: PlainDraft; clips: RestoredClip[]; clipCount: number; output: { content: string; targetPath: string; overwritesOriginal: false } };
  };

function exchangeEntryFor(originalPath: string, targetPath: string): DraftExchangeEntry {
  return {
    mode: "officialExport",
    action: "exportPlainDraftFromOriginalTool",
    sourcePath: originalPath,
    outputPath: targetPath,
    overwritesOriginal: false,
    instructions: "请在原工具中导出明文工程或官方交换文件，再通过官方导出导入入口载入替代文件；不破解加密、不覆盖原草稿。",
  };
}

function decodeDraftText(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function parsePlainDraft(raw: unknown): PlainDraft | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.tracks) || !Number.isFinite(record.timebase) || (record.timebase as number) <= 0) return undefined;
  const tracks: PlainDraftTrack[] = [];
  for (const track of record.tracks) {
    if (!track || typeof track !== "object") return undefined;
    const candidate = track as { kind?: unknown; clips?: unknown };
    if (candidate.kind !== "video" && candidate.kind !== "audio" && candidate.kind !== "text") return undefined;
    if (!Array.isArray(candidate.clips)) return undefined;
    const clips: PlainDraftClip[] = [];
    for (const clip of candidate.clips) {
      if (!clip || typeof clip !== "object") return undefined;
      const value = clip as Partial<PlainDraftClip>;
      if (value.kind !== "video" && value.kind !== "audio" && value.kind !== "text") return undefined;
      if (typeof value.startMicros !== "number" || typeof value.endMicros !== "number" || typeof value.assetId !== "string") return undefined;
      clips.push({
        kind: value.kind,
        startMicros: value.startMicros,
        endMicros: value.endMicros,
        assetId: value.assetId,
        ...(value.assetPath !== undefined ? { assetPath: value.assetPath } : {}),
        ...(value.text !== undefined ? { text: value.text } : {}),
      });
    }
    tracks.push({ kind: candidate.kind, clips });
  }
  return {
    timebase: record.timebase as number,
    tracks,
    losses: Array.isArray(record.losses) ? record.losses.filter((item): item is string => typeof item === "string") : [],
  };
}

function restorePlainDraft(draft: PlainDraft, timebase: number, originalPath: string, targetPath: string) {
  if (originalPath === targetPath) return { ok: false as const, reason: "overwrite" as const };
  const restored = plainDraftToClips({ draft, timebase });
  if (!restored.ok) return { ok: false as const, reason: restored.code };
  const output = exportPlainDraft({ draft, originalPath, targetPath });
  return { ok: true as const, clips: restored.clips, clipCount: restored.clips.length, output: { content: output.content, targetPath: output.targetPath, overwritesOriginal: false as const } };
}

/**
 * 草稿交换统一分流：仅受理已授权的明文结构；受保护内容/未知版本/未授权返回 needsOfficialExport 与合法交换入口。
 * ACT: 全程不破解加密、不改写输入字节、不覆盖原文件；已在同一请求里拿到官方导出替代文件时可直接导入替代文件。
 */
export function exchangeDraft(input: {
  bytes: Uint8Array;
  authorized: boolean;
  originalPath: string;
  targetPath: string;
  timebase?: number;
  /** 官方工具导出的明文替代文件；不改变原受保护输入。 */
  officialExportBytes?: Uint8Array;
}): DraftExchangeOutcome {
  if (!(input.bytes instanceof Uint8Array)) throw Object.assign(new Error("草稿输入必须是字节"), { code: "DRAFT_INPUT_INVALID" });
  const text = decodeDraftText(input.bytes);
  let parsed: unknown;
  if (text !== undefined) {
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  }
  const needsOfficial = (code: "encryptedDraft" | "versionLimited" | "authorizationRequired" | "invalidDraft", message: string): DraftExchangeOutcome => {
    const outcome: Extract<DraftExchangeOutcome, { status: "needsOfficialExport" }> = {
      status: "needsOfficialExport",
      needsOfficialExport: true,
      code,
      message,
      exchangeEntry: exchangeEntryFor(input.originalPath, input.targetPath),
      writes: 0,
      decryptions: 0,
      sourceUnchanged: true,
    };
    if (input.officialExportBytes) {
      const alternative = importOfficialDraftExport({
        bytes: input.officialExportBytes,
        authorized: true,
        originalPath: input.originalPath,
        targetPath: input.targetPath,
        ...(input.timebase !== undefined ? { timebase: input.timebase } : {}),
      });
      if (alternative.status === "plain") {
        outcome.alternative = { draft: alternative.draft, clips: alternative.clips, clipCount: alternative.clipCount, output: alternative.output };
      }
    }
    return outcome;
  };

  // 非明文 JSON 字节或密文标记：一律视为受保护草稿，不做任何解密尝试。
  if (text === undefined) return needsOfficial("encryptedDraft", "草稿不是可读的明文 JSON（可能为加密或二进制工程），不尝试解密；请使用原工具导出明文文件");
  if (/encrypted|cipher/i.test(text) && parsed === undefined) return needsOfficial("encryptedDraft", "草稿包含受保护内容，不尝试解密；请使用原工具导出明文文件");
  if (!parsed || typeof parsed !== "object") return needsOfficial("encryptedDraft", "草稿包含受保护内容，不尝试解密；请使用原工具导出明文文件");
  const obstacle = detectDraftObstacle(parsed);
  if (obstacle === "encryptedDraft") return needsOfficial("encryptedDraft", "草稿是加密/受保护结构，不尝试解密；请使用原工具导出明文文件");
  if (obstacle === "versionLimited") return needsOfficial("versionLimited", "草稿版本高于当前可读范围，请使用原工具导出兼容的明文交换文件");
  const draft = parsePlainDraft(parsed);
  if (!draft) return needsOfficial("invalidDraft", "草稿不是受支持的明文结构；请使用原工具导出合法明文交换文件");
  if (input.authorized !== true) return needsOfficial("authorizationRequired", "尚未获得本人对明文草稿的授权；确认授权或使用官方导出替代文件后再导入");
  const timebase = input.timebase ?? draft.timebase;
  const restored = restorePlainDraft(draft, timebase, input.originalPath, input.targetPath);
  if (!restored.ok) return needsOfficial(restored.reason === "overwrite" ? "invalidDraft" : "invalidDraft", restored.reason === "overwrite" ? "交换输出不能覆盖原草稿，请另存为新文件" : "明文草稿回读校验失败，请核对时间与媒体路径");
  return {
    status: "plain",
    authorized: true,
    draft,
    clips: restored.clips,
    clipCount: restored.clipCount,
    output: restored.output,
    writes: 0,
    decryptions: 0,
    sourceUnchanged: true,
  };
}

/** 官方导出替代文件入口：只导入已授权的明文替代文件，不接触受保护原文件。 */
export function importOfficialDraftExport(input: {
  bytes: Uint8Array;
  authorized: boolean;
  originalPath: string;
  targetPath: string;
  timebase?: number;
}): DraftExchangeOutcome {
  return exchangeDraft(input);
}
