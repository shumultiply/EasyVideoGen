import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { lstat, mkdir, readFile, writeAtomic } from "@easyvideogen/file";
import {
  canvasTimelineDocumentPath,
  createEmptyTimeline,
  createMediaTime,
  emptyCanvasTimelineDocument,
  readCanvasTimelineDocument,
  serializeCanvasTimelineDocument,
  serializeTimeline,
  type Timeline,
  type TimelineClip,
} from "@easyvideogen/node-shared/timeline";
import u from "@/utils";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import { prepareWorkspaceFfmpeg } from "@/utils/ffmpeg";
import { exportTimelineViaService } from "@/utils/media/exportService";
import { exportReceiptPath, readExportReceiptFile } from "@/utils/media/exportReceipt";
import { probeVideo } from "@/utils/media/probe";
import { latestRunFile, readEvidenceFile } from "./http";
import { verifiedNarrationCandidates, type NarrationCandidate, type NarrationEvidence, type NarrationEvidenceTarget } from "./narrationCandidates";
import { readState, readTask } from "./store";

/**
 * 新闻预览成片：人工批准的两句已核旁白 + 对应证据媒体 → 真实的 2×1s、30fps 时间轴导出 → 成片与回执证据。
 * ACT: 只在来源仍通过当前证据核验、媒体资产可读时导出；任何一项失效都在登记任务前拒绝。
 */

export const newsPreviewCanvasPath = (taskId: string) => `workbench/news-preview-${taskId}.json`;

export const newsPreviewShotDurationSeconds = 1;
export const newsPreviewFps = 30;
export const newsPreviewExpectedFrames = newsPreviewShotDurationSeconds * 2 * newsPreviewFps;

export type NewsPreviewEvidenceTarget = NarrationEvidenceTarget & { assetPath?: string };
export type NewsPreviewTargetEvidence = NarrationEvidence & { targets?: readonly NewsPreviewEvidenceTarget[] };

export type NewsPreviewShot = {
  shotId: string;
  sourceId: string;
  candidateId: string;
  text: string;
  sourceHash: string;
  assetPath: string;
  startSeconds: number;
  endSeconds: number;
};

export type NewsPreviewReceiptEvidence = {
  outputHash: string;
  planHash: string;
  createdAt: string;
  probe?: { durationSeconds?: number; frameCount?: number; width?: number; height?: number };
};

export type NewsPreviewExportResult = {
  exportTaskId: string;
  outputPath: string;
  outputHash: string;
  receiptPath: string;
  receipt: NewsPreviewReceiptEvidence;
  durationSeconds: number;
  frameCount: number;
  shots: NewsPreviewShot[];
  /** 证据片段引用：源散列、起止 ticks 与目标 clipId；来源变更时只作废命中引用。 */
  references: NewsPreviewEvidenceReference[];
};

export type NewsPreviewEvidenceReference = {
  shotId: string;
  sourceId: string;
  sourceHash: string;
  startTicks: number;
  endTicks: number;
  clipId: string;
  status: "ready" | "pendingCheck";
};

export type NewsPreviewSourceDigest = { sourceId: string; sourceHash: string };

/**
 * 按证据片段记录源散列、起止 ticks 与目标 clipId：直接取自已构建的预览时间轴片段，
 * 来源变更时只把命中片段置为待核对，不把整份成片都当成失效。
 */
export function buildNewsPreviewEvidenceReferences(input: { shots: readonly NewsPreviewShot[]; timeline: Timeline }): NewsPreviewEvidenceReference[] {
  const clips = input.timeline.tracks.flatMap(track => track.clips);
  return input.shots.map((shot, index) => {
    const clip = clips[index];
    if (!clip) throw previewError("预览时间轴缺少对应镜头片段，无法记录证据引用", "NEWS_PREVIEW_REFERENCE_MISSING", 409);
    return {
      shotId: shot.shotId,
      sourceId: shot.sourceId,
      sourceHash: shot.sourceHash,
      startTicks: clip.start.ticks,
      endTicks: clip.start.ticks + clip.duration.ticks,
      clipId: clip.id,
      status: "ready",
    };
  });
}

/**
 * 生成前比较来源变更：只把散列变化或来源缺失命中的证据片段置为待核对，其它片段与散列保持原样。
 * 来源变更只提示人工核对，不自动重生成成片，也不发布仍待核对的引用。
 */
export function reconcileNewsPreviewEvidenceReferences(input: {
  references: readonly NewsPreviewEvidenceReference[];
  sources: readonly NewsPreviewSourceDigest[];
}): { references: NewsPreviewEvidenceReference[]; pendingCheck: string[]; published: number; regenerated: 0 } {
  const current = new Map(input.sources.map(source => [source.sourceId, source.sourceHash]));
  const references = input.references.map(reference => {
    const hash = current.get(reference.sourceId);
    const changed = hash === undefined || hash !== reference.sourceHash;
    return changed ? { ...reference, status: "pendingCheck" as const } : reference;
  });
  const pendingCheck = references.filter(reference => reference.status === "pendingCheck").map(reference => reference.shotId);
  return { references, pendingCheck, published: pendingCheck.length ? 0 : references.length, regenerated: 0 };
}

export type NewsPreviewInput = {
  directory: string;
  taskId: string;
  /** 人工批准的旁白候选 id；必须恰好两句且仍为已核候选。 */
  candidateIds: readonly string[];
  signal?: AbortSignal;
};

type NewsPreviewError = Error & { code: string; status: number; data?: unknown };

function previewError(message: string, code: string, status = 409, data?: unknown): NewsPreviewError {
  return Object.assign(new Error(message), { code, status, ...(data !== undefined ? { data } : {}) });
}

/** 当前已核旁白候选与证据媒体：沿用视图同一份最新证据，不信任请求方自报的文本或散列。 */
async function readVerifiedEvidence(directory: string, taskId: string) {
  // 读取任务定义也会校验任务存在且未损坏；损坏/缺失按工作台既有错误返回。
  const [, state] = await Promise.all([readTask(directory, taskId), readState(directory, taskId)]);
  const run = await latestRunFile(directory, taskId);
  const latestRunId = state.currentRunId ?? run?.id ?? null;
  const evidence = await readEvidenceFile(directory, taskId, latestRunId) as NewsPreviewTargetEvidence | undefined;
  if (!evidence || !Array.isArray(evidence.targets) || !evidence.targets.length) {
    throw previewError("当前任务还没有可用的已核证据，本次没有生成成片；请先完成一次采集", "NEWS_PREVIEW_EVIDENCE_MISSING", 409);
  }
  const candidates = verifiedNarrationCandidates(evidence);
  return { evidence, candidates };
}

/** 按采集顺序取出被批准的候选；任一 id 不在当前已核候选里（撤权/来源改写）即整体拒绝。 */
export function approvedNarrationCandidates(candidates: readonly NarrationCandidate[], candidateIds: readonly string[]): NarrationCandidate[] {
  if (candidateIds.length !== 2 || new Set(candidateIds).size !== 2) {
    throw previewError("预览成片需要恰好两句已核旁白，本次没有生成成片", "NEWS_PREVIEW_EVIDENCE_COUNT", 400);
  }
  const selected = candidates.filter(candidate => candidateIds.includes(candidate.candidateId));
  const missing = candidateIds.filter(id => !selected.some(candidate => candidate.candidateId === id));
  if (missing.length || selected.length !== 2) {
    throw previewError(`已批准旁白有 ${missing.length || 2 - selected.length} 句来源已失效或未核实，本次没有生成成片；请重新核对来源后再试`, "NEWS_PREVIEW_REVOKED", 409, { candidateIds: missing });
  }
  const sources = new Set(selected.map(candidate => candidate.sourceId));
  if (sources.size !== 2) {
    throw previewError("预览成片的两句旁白必须来自两条不同来源，本次没有生成成片", "NEWS_PREVIEW_SOURCE_DUPLICATE", 409);
  }
  return selected;
}

type ResolvedNewsMedia = {
  candidate: NarrationCandidate;
  assetPath: string;
  absolutePath: string;
  durationSeconds: number;
};

async function resolveNewsMedia(directory: string, evidence: NewsPreviewTargetEvidence, selected: readonly NarrationCandidate[], signal?: AbortSignal): Promise<ResolvedNewsMedia[]> {
  const targets = (evidence.targets ?? []) as readonly NewsPreviewEvidenceTarget[];
  const media: ResolvedNewsMedia[] = [];
  for (const candidate of selected) {
    const target = targets.find(item => item.id === candidate.sourceId);
    const assetPath = typeof target?.assetPath === "string" ? target.assetPath.trim().replaceAll("\\", "/") : "";
    if (!target || !assetPath) {
      throw previewError(`来源「${candidate.sourceId}」的已核证据没有可导出的本地媒体资产，本次没有生成成片`, "NEWS_PREVIEW_MEDIA_MISSING", 409, { sourceId: candidate.sourceId });
    }
    let absolutePath: string;
    try {
      absolutePath = (await resolveWorkspacePath(directory, assetPath)).path;
    } catch {
      throw previewError(`来源「${candidate.sourceId}」的媒体资产路径无效，本次没有生成成片`, "NEWS_PREVIEW_MEDIA_MISSING", 409, { sourceId: candidate.sourceId, assetPath });
    }
    const info = await lstat(absolutePath).catch(() => undefined);
    if (!info?.isFile()) {
      throw previewError(`来源「${candidate.sourceId}」的媒体资产不存在或不是文件，本次没有生成成片`, "NEWS_PREVIEW_MEDIA_MISSING", 409, { sourceId: candidate.sourceId, assetPath });
    }
    const probe = await probeVideo(absolutePath, signal);
    if (!probe.valid || !probe.duration || probe.duration < newsPreviewShotDurationSeconds) {
      throw previewError(`来源「${candidate.sourceId}」的媒体资产不是可解码的至少 1 秒视频，本次没有生成成片`, "NEWS_PREVIEW_MEDIA_UNREADABLE", 409, { sourceId: candidate.sourceId, assetPath });
    }
    media.push({ candidate, assetPath, absolutePath, durationSeconds: probe.duration });
  }
  return media;
}

/** 两句各 1 秒、30fps 的真实时间轴：片段沿用证据媒体，不改写原始资产。 */
export function buildNewsPreviewTimeline(media: readonly Pick<ResolvedNewsMedia, "candidate" | "assetPath">[]): Timeline {
  const timebase = createEmptyTimeline().timebase;
  const clips: TimelineClip[] = media.map((item, index) => ({
    id: `news-preview-${index + 1}`,
    name: `旁白 ${index + 1}`,
    assetRef: { assetId: `news-preview-asset-${index + 1}`, kind: "video", path: item.assetPath },
    start: createMediaTime(index * newsPreviewShotDurationSeconds * timebase, timebase),
    duration: createMediaTime(newsPreviewShotDurationSeconds * timebase, timebase),
    trimIn: createMediaTime(0, timebase),
    trimOut: createMediaTime(newsPreviewShotDurationSeconds * timebase, timebase),
  }));
  const timeline = createEmptyTimeline();
  timeline.tracks.push({ id: "video-main", kind: "video", name: "视频轨 1", clips });
  return timeline;
}

/**
 * 把预览时间轴写入现有画布时间轴文档，不覆盖其他画布条目；返回文档真实字节 revision 供导出冻结。
 * ACT: 与时间轴保存共用同一文件锁，避免与面板保存互相覆盖。
 */
export async function writeNewsPreviewTimeline(directory: string, canvasPath: string, timeline: Timeline): Promise<string> {
  const target = (await resolveWorkspacePath(directory, canvasTimelineDocumentPath, true)).path;
  const release = u.workspaceFile.lockWorkspaceFiles([target]);
  try {
    const existing = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    let document;
    if (existing === undefined) {
      document = emptyCanvasTimelineDocument();
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(existing);
      } catch {
        throw previewError("工作区的时间轴归属文件无法解析，本次没有生成成片；请先在时间轴面板确认后再试", "NEWS_PREVIEW_TIMELINE_INVALID", 409);
      }
      document = readCanvasTimelineDocument(parsed);
      if (!document) throw previewError("工作区的时间轴归属文件格式无效，本次没有生成成片；请先在时间轴面板确认后再试", "NEWS_PREVIEW_TIMELINE_INVALID", 409);
    }
    document.timelines[canvasPath] = JSON.parse(serializeTimeline(timeline));
    const content = serializeCanvasTimelineDocument(document);
    await mkdir(dirname(target), { recursive: true });
    await writeAtomic(target, content);
    return createHash("sha256").update(content).digest("hex");
  } finally {
    release();
  }
}

/** 用 ffprobe 实际解码数帧：只认解码后的视频帧数，不用时长×帧率估算。 */
export async function countDecodedFrames(ffprobePath: string, file: string, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const child = Bun.spawn([ffprobePath, "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "default=noprint_wrappers=1:nokey=1", file], {
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  signal?.throwIfAborted();
  if (exitCode !== 0) throw previewError(`成片解码核验失败：${stderr.trim().slice(0, 300) || `ffprobe 退出码 ${exitCode}`}`, "NEWS_PREVIEW_DECODE_FAILED", 500);
  const frames = Number(stdout.trim().split("\n").at(-1)?.trim());
  if (!Number.isInteger(frames) || frames <= 0) throw previewError("成片解码核验失败：ffprobe 未返回有效帧数", "NEWS_PREVIEW_DECODE_FAILED", 500);
  return frames;
}

async function readActualOutputHash(directory: string, outputPath: string) {
  const absolute = (await resolveWorkspacePath(directory, outputPath)).path;
  const bytes = await readFile(absolute);
  return { absolute, bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * 真实预览导出：校验两名已核旁白与证据媒体 → 写 2×1s 30fps 时间轴 → 走现有导出服务与回执 →
 * 用成片实际字节重算 SHA-256、ffprobe 实际解码数帧，全部一致才返回回执证据。
 */
export async function exportNewsPreview(input: NewsPreviewInput): Promise<NewsPreviewExportResult> {
  const { directory, taskId, candidateIds, signal } = input;
  signal?.throwIfAborted();
  const { evidence, candidates } = await readVerifiedEvidence(directory, taskId);
  const selected = approvedNarrationCandidates(candidates, candidateIds);
  const media = await resolveNewsMedia(directory, evidence, selected, signal);
  // 必须与候选顺序一致，保证 2×1s 时间轴与批准顺序相同。
  const ordered = selected.map(candidate => media.find(item => item.candidate.candidateId === candidate.candidateId)!);
  const timeline = buildNewsPreviewTimeline(ordered);
  const canvasPath = newsPreviewCanvasPath(taskId);
  const timelineRevision = await writeNewsPreviewTimeline(directory, canvasPath, timeline);
  signal?.throwIfAborted();

  const exportTaskId = crypto.randomUUID();
  const completed = await exportTimelineViaService(directory, signal, {
    canvasPath,
    expectedTimelineRevision: timelineRevision,
    exportTaskId,
    agentExport: false,
  });
  signal?.throwIfAborted();

  const receipt = await readExportReceiptFile(directory, exportTaskId);
  if (!receipt) {
    throw previewError("成片已生成，但交付回执未能写入；本次不能作为预览证据，请重新导出", "NEWS_PREVIEW_RECEIPT_MISSING", 409, { exportTaskId, outputPath: completed.outputPath });
  }
  if (receipt.outputPath && receipt.outputPath.replaceAll("\\", "/") !== completed.outputPath.replaceAll("\\", "/")) {
    throw previewError("交付回执绑定的成片路径与本次输出不一致，本次不能作为预览证据", "NEWS_PREVIEW_RECEIPT_MISMATCH", 409, { exportTaskId });
  }
  const actual = await readActualOutputHash(directory, completed.outputPath);
  if (actual.hash !== receipt.outputHash) {
    throw previewError("成片实际字节散列与交付回执不一致，本次不能作为预览证据", "NEWS_PREVIEW_HASH_MISMATCH", 409, { exportTaskId, actualHash: actual.hash, receiptHash: receipt.outputHash });
  }
  const { ffprobe } = await prepareWorkspaceFfmpeg(signal);
  const frameCount = await countDecodedFrames(ffprobe, actual.absolute, signal);
  if (frameCount !== newsPreviewExpectedFrames) {
    throw previewError(`成片实际解码为 ${frameCount} 帧，不是预期的 ${newsPreviewExpectedFrames} 帧（2 秒 × 30fps），本次不能作为预览证据`, "NEWS_PREVIEW_FRAME_COUNT_MISMATCH", 409, { exportTaskId, frameCount });
  }
  if (Math.abs(completed.durationSeconds - 2) > 0.1) {
    throw previewError(`成片实际时长为 ${completed.durationSeconds} 秒，不是预期的 2 秒，本次不能作为预览证据`, "NEWS_PREVIEW_DURATION_MISMATCH", 409, { exportTaskId, durationSeconds: completed.durationSeconds });
  }

  const shots: NewsPreviewShot[] = ordered.map((item, index) => ({
    shotId: `shot-${index + 1}`,
    sourceId: item.candidate.sourceId,
    candidateId: item.candidate.candidateId,
    text: item.candidate.text,
    sourceHash: item.candidate.sourceHash,
    assetPath: item.assetPath,
    startSeconds: index * newsPreviewShotDurationSeconds,
    endSeconds: (index + 1) * newsPreviewShotDurationSeconds,
  }));
  const references = buildNewsPreviewEvidenceReferences({ shots, timeline });
  return {
    exportTaskId,
    outputPath: completed.outputPath,
    outputHash: actual.hash,
    receiptPath: exportReceiptPath(exportTaskId),
    receipt: {
      outputHash: receipt.outputHash,
      planHash: receipt.planHash,
      createdAt: receipt.createdAt,
      ...(receipt.probe ? { probe: receipt.probe } : {}),
    },
    durationSeconds: completed.durationSeconds,
    frameCount,
    shots,
    references,
  };
}
