import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createReadStream, mkdir, mkdirSync, readFile, readFileSync, readdir, stat, unlink, writeAtomic, writeAtomicSync } from "@easyvideogen/file";
import type { MediaGenerationRequest, GeneratedMedia } from "@easyvideogen/tools-scaffold/runtime";
import { qualityAdapterKey, qualityAssetId, subtitleCuesHash } from "@/utils/media/quality";
import { stableStringify } from "@/utils/media/modelOverrides";
import { fileContentHash, referenceContentHashes } from "@/utils/media/contentHash";
import { getAgentRunControlBySessionId, readUnattendedPreference, type AgentRunControl } from "@/agent/runtime/control";
import { readCurrentSubjectAnchors } from "@/agent/runtime/subjectAnchors";
import { normalizeVideoSettings, type VideoSettings } from "@easyvideogen/node-shared/videoSettings";
import { getExportTask, listExportTasks } from "@/utils/media/exportTasks";
import { registerStopRecoveryHook } from "@/agent/runtime/stopRecovery";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";
import {
  canvasTimelineDocumentPath,
  canvasTimelineKey,
  clipText,
  emptyCanvasTimelineDocument,
  normalizeCanvasPath,
  normalizeTimeline,
  readCanvasTimelineDocument,
  serializeCanvasTimelineDocument,
  type Timeline,
} from "@easyvideogen/node-shared/timeline";
import { getStatus as getFfmpegStatus } from "@/utils/ffmpeg";
import { resolveWorkspacePath, writeWorkspaceFile } from "@/utils/workspace/files";
import { readExportReceiptFile } from "@/utils/media/exportReceipt";
import {
  buildReferenceImportDraft,
  buildReferenceTimeline,
  referenceShotsSourceHash,
  type ReferenceShotCandidate,
} from "@/utils/media/referenceAdapters";
import { exportSourceSnapshotPath, readExportSourceSnapshot, readExportSourceSnapshotFile, verifyExportSourceSnapshotContent, type ExportSourceEntry } from "@/utils/media/exportSourceSnapshot";
import { probeMedia } from "@/utils/media/probe";
import { targetAspectRatioMatches } from "@/utils/media/timelineExport";
import { getMediaTask, getMediaTaskCompletionVersion, getMediaTaskRecord, type MediaTask } from "@/utils/media/tasks";
import { projectAnalysisShots } from "@easyvideogen/node-shared/shotAnalysisImport";
import conf from "@/utils/conf";

export type ProductionOrigin = "tool" | "node" | "api";
export type ProductionAssetMediaType = "image" | "video" | "audio" | "subtitle";
/** selectedAtCap：10 轮仍不合格时按独立审查 score 正式选中的最佳候选；保留缺陷但允许入轴/导出。 */
/** abandoned：显式放弃/归档的素材槽（服务端校验并记录 gap），不再阻断导出，也不冒充“已通过”。 */
export type ProductionAssetStatus = "registered" | "pendingQuality" | "passed" | "failed" | "selectedAtCap" | "capped" | "superseded" | "abandoned";

export type ProductionAssetReview = {
  pass: boolean;
  score?: number;
  summary: string;
  defects: { type: string; severity: string; evidence: string; fix: string }[];
  evidence: string[];
  revisedPrompt?: string;
  reviewedAt: string;
  /** 候选内容 hash；同一内容重复审查不增加轮次。 */
  hash: string;
  /**
   * ACT: 本次审查实际使用的参考素材内容 hash。同一路径替换参考图后 hash 变化，
   * 旧结论失去复用资格；旧记录没有该字段时按缺少证据处理，重新核验。
   */
  referenceHashes?: { kind: string; path: string; subjectId?: string; hash: string }[];
  /** 审查实际读取的证据路径（服务端记录）。 */
  reads?: string[];
  /** 经服务端校验的逐条质量契约结论；缓存复用前复核覆盖、否定语义与空洞 note。 */
  checkedContract?: { id: string; verdict: "pass" | "fail" | "unknown"; note?: string }[];
  /** 本次审查真正返回图像块的 read 路径；缓存复用时证明模型确实看到证据图像。 */
  mediaPaths?: string[];
  /** 本次审查的素材类型；缓存复用时与当前候选类型比对。 */
  mediaType?: ProductionAssetMediaType;
  /** 本次审查确认的生成时人物锚点与审查当时读取到的 current active 锚点；任一变化旧结论不可复用。 */
  subjectIds?: string[];
  subjectAnchors?: SubjectAnchor[];
  currentSubjectAnchors?: SubjectAnchor[];
  /** 本次独立审查使用的有效用户要求文本 hash；要求变化后旧审查结论不得复用。 */
  requirementHash?: string;
};
export type ProductionOperationStatus = "submitted" | "succeeded" | "failed" | "unknown" | "canceled";
export type ProductionExportStatus = "exported" | "pendingAcceptance" | "accepted" | "rejected" | "stale";

/** 交付状态三态：独立验收通过 / 交付最佳版本并附差距 / 当前没有任何技术有效的可播放成片。 */
export type ProductionDeliveryStatus = "delivered" | "passed" | "deliveredWithGaps" | "cannotDeliverPlayable";

/** 成片缺陷：必须能定位到镜头或时间点（technical 类允许只给服务端可复核的技术事实）。 */
export type ProductionExportReviewDefect = {
  type: string;
  severity: "blocker" | "major" | "minor";
  evidence: string;
  timecodeSeconds?: number;
  shotId?: string;
  framePath?: string;
};

/** 成片验收证据：frame=本次导出抽帧；audio/subtitle/transcript=本次导出证据目录内的服务端证据；video=成片文件本身。 */
export type ProductionExportReviewEvidence = {
  kind: string;
  path?: string;
  atSeconds?: number;
  text?: string;
};

/** 一次独立成片验收结论（只由服务端独立子 Agent 报告经校验后写入）。 */
export type ProductionExportReview = {
  /** 轮次 = 已独立验收的不同导出版本数（同一版本重复验收不增加）。 */
  round: number;
  pass: boolean;
  score?: number;
  summary: string;
  defects: ProductionExportReviewDefect[];
  evidence: ProductionExportReviewEvidence[];
  deliveryStatus: ProductionDeliveryStatus;
  reviewedAt: string;
  /** 成片文件 + 源 revision + 证据内容 hash；同一导出内容变化会被识别。 */
  contentHash: string;
  /** (导出版本, 报告内容) hash；重复报告不推进轮次。 */
  reviewHash: string;
  evidenceDir: string;
  reportPath?: string;
  /** 证据清单（含每个证据文件的 sha256 与 outputPath+revision 绑定）；复用旧结论前复核。 */
  evidenceManifestPath?: string;
  /** 成片验收报告文件的 sha256。 */
  reportSha256?: string;
  /** ACT: 本次验收绑定的导出任务 id；重算证据身份/复用旧结论时按它核对归属。 */
  exportTaskId?: string;
  reviewerUsage?: { input?: number; output?: number; totalTokens?: number; cost?: number };
  reads?: string[];
  /** 本次成片独立验收使用的有效用户要求文本 hash；要求变化后旧验收结论不得复用。 */
  requirementHash?: string;
};

export type ProductionReference = {
  kind: "image" | "video" | "audio" | "firstFrame" | "lastFrame";
  path: string;
  subjectId?: string;
};

/**
 * 人物身份锚点：生成时实际作为母版使用，或审查时从当前画布读取到的 active 版本。
 * ACT: 版本变化后旧候选不得继续按旧锚点验收；生成与当前两侧必须按同一字段核对。
 */
export type SubjectAnchor = {
  subjectId: string;
  characterId?: string;
  /** 角色母版视图；默认只有 front。 */
  view?: "front" | "side" | "back";
  nodeId?: string;
  version?: number;
  /** 该锚点来自有 versions 台账的角色节点：active 必须带有效数值 version；旧版无台账锚点缺省。 */
  versioned?: boolean;
  path: string;
  mimeType?: string;
};

function subjectAnchorKeys(anchor: SubjectAnchor): string[] {
  return [...new Set([anchor.subjectId, anchor.characterId].map(value => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function normalizedSubjectAnchor(anchor: SubjectAnchor) {
  return {
    subjectId: anchor.subjectId.trim(),
    ...(anchor.characterId?.trim() ? { characterId: anchor.characterId.trim() } : {}),
    ...(anchor.view ? { view: anchor.view } : {}),
    ...(anchor.nodeId?.trim() ? { nodeId: anchor.nodeId.trim() } : {}),
    ...(anchor.version !== undefined ? { version: anchor.version } : {}),
    ...(anchor.versioned === true ? { versioned: true } : {}),
    path: normalizeMediaAssetPath(anchor.path),
    ...(anchor.mimeType?.trim() ? { mimeType: anchor.mimeType.trim() } : {}),
  };
}

/** 需要人物锚点覆盖的主体：显式 subjectIds、带 subjectId 的参考、生成时 subjectAnchors 自身的主体。 */
export function subjectAnchorRequiredIds(input: {
  subjectIds?: readonly string[];
  references?: readonly { subjectId?: string }[];
  subjectAnchors?: readonly SubjectAnchor[];
}): string[] {
  const ids = new Set<string>();
  for (const id of input.subjectIds ?? []) if (id?.trim()) ids.add(id.trim());
  for (const reference of input.references ?? []) if (reference?.subjectId?.trim()) ids.add(reference.subjectId.trim());
  for (const anchor of input.subjectAnchors ?? []) for (const key of subjectAnchorKeys(anchor)) ids.add(key);
  return [...ids];
}

/**
 * 人物锚点一致性：生成时使用的锚点必须覆盖全部人物主体、存在、且仍是当前 active 版本。
 * ACT: 缺失生成锚点证据、缺少当前 active 读取结果、版本/路径/节点不一致都返回明确问题；
 * subjectIds 与 references 都没有主体时返回空（兼容确实无人物主体的通用 asset 候选）。
 */
export function subjectAnchorIssues(input: {
  subjectIds?: readonly string[];
  references?: readonly { subjectId?: string }[];
  subjectAnchors?: readonly SubjectAnchor[];
  currentSubjectAnchors?: readonly SubjectAnchor[];
}): string[] {
  const required = subjectAnchorRequiredIds(input);
  if (!required.length) return [];
  const generation = input.subjectAnchors ?? [];
  const current = input.currentSubjectAnchors ?? [];
  const issues: string[] = [];
  if (!generation.length) {
    return [`人物候选缺少生成时人物锚点记录（subjectAnchors），无法证明使用了当前有效人物版本：${required.slice(0, 4).join("、")}`];
  }
  const uncovered = required.filter(id => !generation.some(anchor => subjectAnchorKeys(anchor).includes(id)));
  if (uncovered.length) issues.push(`生成时人物锚点未覆盖人物主体：${uncovered.slice(0, 4).join("、")}`);
  if (!current.length) {
    issues.push("缺少当前有效人物锚点读取结果，无法验证生成时人物锚点仍是当前 active 版本");
    return [...new Set(issues)];
  }
  const hasNumericVersion = (anchor: SubjectAnchor) => typeof anchor.version === "number" && Number.isSafeInteger(anchor.version) && anchor.version > 0;
  const versionRequired = (anchor: SubjectAnchor) => anchor.versioned === true || Boolean(anchor.characterId);
  for (const anchor of generation) {
    const keys = subjectAnchorKeys(anchor);
    const label = `${anchor.subjectId}${anchor.characterId && anchor.characterId !== anchor.subjectId ? `（characterId=${anchor.characterId}）` : ""}`;
    // ACT: 有版本台账/稳定 characterId 的锚点缺少数值版本号时不能把“两边都缺版本”当作同一版本放行。
    if (versionRequired(anchor) && !hasNumericVersion(anchor)) {
      issues.push(`生成时人物锚点缺少数值版本号：${label}；有版本台账的角色锚点必须记录当前 active 版本，无法证明生成时人物版本，请重新采用角色锚点并重新生成候选后再验收`);
      continue;
    }
    if (!anchor.path?.trim()) {
      issues.push(`生成时人物锚点缺少路径：${label}`);
      continue;
    }
    const generationPath = normalizeMediaAssetPath(anchor.path);
    if (!generationPath || generationPath.startsWith("..") || generationPath.startsWith("/")) {
      issues.push(`生成时人物锚点路径非法：${anchor.path}`);
      continue;
    }
    const candidates = current.filter(item => subjectAnchorKeys(item).some(key => keys.includes(key)));
    if (!candidates.length) {
      issues.push(`当前画布已无该人物的 active 锚点：${label}；旧候选不得按失效锚点验收，请重新生成候选`);
      continue;
    }
    const matched = candidates.some(item => {
      if (versionRequired(item) && !hasNumericVersion(item)) return false;
      if (normalizeMediaAssetPath(item.path) !== generationPath) return false;
      if ((item.version ?? null) !== (anchor.version ?? null)) return false;
      if (anchor.nodeId && item.nodeId && anchor.nodeId !== item.nodeId) return false;
      if (anchor.characterId && item.characterId && anchor.characterId !== item.characterId) return false;
      return true;
    });
    if (!matched) {
      const currentMissingVersion = candidates.some(item => versionRequired(item) && !hasNumericVersion(item)
        && normalizeMediaAssetPath(item.path) === generationPath);
      if (currentMissingVersion) {
        issues.push(`当前人物锚点缺少数值版本号：${label}；有版本台账的角色锚点 active 版本未登记数值版本，无法核对生成时人物版本，请修复/重新采用当前角色锚点后再验收`);
        continue;
      }
      const currentLabel = candidates
        .slice(0, 3)
        .map(item => `${normalizeMediaAssetPath(item.path)}${item.version !== undefined ? `@v${item.version}` : ""}${item.nodeId ? `/${item.nodeId}` : ""}`)
        .join("、");
      issues.push(`生成时人物锚点已不是当前有效版本：${label}；生成 ${generationPath}${anchor.version !== undefined ? `@v${anchor.version}` : ""}${anchor.nodeId ? `/${anchor.nodeId}` : ""}，当前 ${currentLabel}；旧候选必须重新生成后再审查`);
    }
  }
  return [...new Set(issues)];
}

export function assetSubjectAnchorIssues(asset: Pick<ProductionAsset, "subjectIds" | "references" | "subjectAnchors" | "review">, currentSubjectAnchors: readonly SubjectAnchor[] | undefined): string[] {
  return subjectAnchorIssues({
    ...(asset.subjectIds ? { subjectIds: asset.subjectIds } : {}),
    ...(asset.references ? { references: asset.references } : {}),
    ...(asset.subjectAnchors?.length ? { subjectAnchors: asset.subjectAnchors } : {}),
    ...(currentSubjectAnchors?.length ? { currentSubjectAnchors } : {}),
  });
}

/** 生成时人物锚点文件内容 hash 核对：文件缺失/被替换/缺基线都按锚点失效处理。 */
export async function assetSubjectAnchorHashIssues(cwd: string, asset: Pick<ProductionAsset, "subjectAnchors" | "subjectAnchorHashes">): Promise<string[]> {
  if (!asset.subjectAnchors?.length) return [];
  const issues: string[] = [];
  const expected = new Map<string, string>();
  for (const item of asset.subjectAnchorHashes ?? []) expected.set(normalizeMediaAssetPath(item.path), item.hash);
  for (const anchor of asset.subjectAnchors) {
    const relative = workspaceMediaAssetPath(cwd, anchor.path) ?? normalizeMediaAssetPath(anchor.path);
    const baseline = expected.get(relative);
    if (!baseline) {
      issues.push(`人物锚点缺少生成时内容 hash：${anchor.path}`);
      continue;
    }
    const actual = await fileContentHash(resolve(cwd, relative)).catch(() => undefined);
    if (!actual) issues.push(`人物锚点文件缺失/不可读：${anchor.path}`);
    else if (actual !== baseline) issues.push(`人物锚点内容与生成时不一致：${anchor.path}`);
  }
  return issues;
}

/** 当前画布 active 锚点与候选生成/审查时锚点不一致时，旧候选及其成片交付必须失效。 */
export async function currentAssetSubjectAnchorIssues(
  cwd: string,
  record: Pick<ProductionRecord, "canvasPath" | "canvasId">,
  asset: Pick<ProductionAsset, "canvasPath" | "subjectIds" | "subjectAnchors" | "references" | "review">,
): Promise<string[]> {
  if (!(asset.subjectIds?.length || asset.subjectAnchors?.length || asset.review?.subjectAnchors?.length)) return [];
  const canvasPath = asset.canvasPath ?? record.canvasPath ?? record.canvasId;
  const current = await readCurrentSubjectAnchors(cwd, canvasPath, {
    ...(asset.subjectIds ? { subjectIds: asset.subjectIds } : {}),
    generationAnchors: asset.subjectAnchors ?? asset.review?.subjectAnchors ?? [],
  });
  return assetSubjectAnchorIssues(asset, current);
}

/** 候选素材：生成成功即登记，质检只更新结论，不新建记录。 */
export type ProductionAsset = {
  path: string;
  mediaType: ProductionAssetMediaType;
  status: ProductionAssetStatus;
  /** 质量轮次；生成完成未质检时为 0。 */
  qualityRounds: number;
  /** 兼容旧字段名：与 qualityRounds 同值。 */
  attempts: number;
  /** 逻辑素材槽：同镜头/同用途的候选共用一个槽，重生成时旧候选标记 superseded。 */
  slot: string;
  /** 同一槽内的版本序号，从 1 开始。 */
  version: number;
  /** 多产出请求内的产出序号；同 shot 的首帧/视频/多产出各自独立成槽。 */
  outputIndex?: number;
  adopted: boolean;
  origin: ProductionOrigin;
  createdAt: string;
  updatedAt: string;
  shotId?: string;
  taskId?: string;
  providerId?: string;
  modelId?: string;
  purpose?: string;
  /** 原需求 Prompt。 */
  prompt?: string;
  /** 实际提交给供应商的 Prompt（可能被 ContextIR/经验注入修订）。 */
  submittedPrompt?: string;
  /** 本次生成实际采用的经验策略 revision（不含时间，参与媒体请求身份）。 */
  strategyRevision?: string;
  /** 本次生成实际请求的接口版本键（adapter protocol|prompt|revision）；审查写回/验证经验按同一键隔离。 */
  adapterKey?: string;
  /** 本次生成实际注入的已验证经验（可追溯到经验 id/hash）。 */
  appliedLessons?: { id: string; defectType: string; mitigation: string; verified: boolean }[];
  /** 任务快照中记录的经验 id（节点/API 路径只用 id 追溯）。 */
  appliedLessonIds?: string[];
  references?: ProductionReference[];
  /**
   * ACT：登记候选时按 references 路径计算并持久化的参考素材内容 hash。
   * 旧记录缺省时回退首次审查写回的 review.referenceHashes；hash 为空串表示读不到，按缺证据处理。
   */
  referenceHashes?: { kind: string; path: string; subjectId?: string; hash: string }[];
  /**
   * ACT: 本次候选真实生成时使用的参考素材内容 hash（首次生成/内容更新时写入，sync/重复登记/缓存关联不覆盖）。
   * 验收必须与生成版本一致：当前 referenceHashes 与这里不一致时不得复用/落盘通过结论；旧记录缺省时回退 referenceHashes。
   */
  generationReferenceHashes?: { kind: string; path: string; subjectId?: string; hash: string }[];
  targetNodeId?: string;
  canvasPath?: string;
  branchId?: string;
  revision?: string;
  defects?: { type: string; severity: string; evidence: string; fix: string }[];
  evidence?: string[];
  summary?: string;
  /** 独立审查结论（只由服务端审查写入）。 */
  review?: ProductionAssetReview;
  reviewedAt?: string;
  /** 登记/审查时记录的真实文件内容 sha256（与审查使用同一算法）；采用门/导出前会重算复核。 */
  contentHash?: string;
  contentHashAt?: string;
  /** 内容被替换/变更导致旧审查通过失效的时间与说明（不冒充“已通过”；恢复原内容后采用门重新放行）。 */
  contentStaleAt?: string;
  contentStaleReason?: string;
  /** 达到 10 轮上限被正式选中时的差距说明。 */
  capGap?: string;
  /** 稳定槽锚（不含 Prompt 正文与产物路径）；无 shotId/targetNodeId 时跨重生成复用同一槽。 */
  anchor?: string;
  /** 视频请求的首帧/尾帧条件；用于区分同 shot 同用途的首尾帧候选（不能互相覆盖）。 */
  frameRole?: "firstFrame" | "lastFrame";
  /** 引用素材中的角色/主体标识（若请求/画布节点可得），参与槽锚。 */
  subjectIds?: string[];
  /** 无 shot/target 的普通资产稳定身份（来自请求快照）。 */
  assetId?: string;
  /** 角色母版的稳定角色与视图身份。 */
  characterId?: string;
  view?: "front" | "side" | "back";
  /** 生成时实际使用的人物身份锚点（来自请求快照）；与当前 active 锚点不一致时旧候选失效。 */
  subjectAnchors?: SubjectAnchor[];
  /** 生成时人物锚点文件的真实内容 hash；锚点文件被原地替换时旧候选/旧结论失效。 */
  subjectAnchorHashes?: { path: string; hash: string }[];
  /** 显式放弃该候选/槽的时间与原因（服务端审计）。 */
  abandonedAt?: string;
  abandonReason?: string;
  /**
   * ACT：缓存命中关联的已消费版本/候选。只供评审与导出采用门按路径识别，
   * 不自动入待审质量队列、不复制其他制作的质量结论。
   * ACT：缓存命中已有 hash 直接复用不占新名额；首次采用的新内容 hash 仍占内容版本名额（同 hash 只算一次），
   * 登记前与正常预留同口径裁决，超限/读不到内容 hash 时拒绝关联并写明确 gap。
   */
  cacheAssociated?: boolean;
  /** 交付后补登记的真实产物（原任务/新结算版本），标为未入片，不改动已交付清单。 */
  notInCut?: boolean;
  postDelivery?: boolean;
  postDeliverySettlementVersion?: number;
};

/** 付费操作身份：提交前落盘，拿到 taskId 后补齐；同一 opId 重复登记只更新不新增。 */
export type ProductionOperation = {
  opId: string;
  kind: "media" | "export";
  status: ProductionOperationStatus;
  origin: ProductionOrigin;
  requestHash: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  slot?: string;
  shotId?: string;
  branchId?: string;
  purpose?: string;
  targetNodeId?: string;
  providerId?: string;
  modelId?: string;
  mediaType?: "image" | "video";
  prompt?: string;
  submittedPrompt?: string;
  references?: ProductionReference[];
  taskId?: string;
  exportTaskId?: string;
  outputPath?: string;
  timelineRevision?: string;
  targetRatio?: string;
  canvasPath?: string;
  /** ACT: 尝试名额是否已真正消耗；false=登记/预留后尚未发往供应商，attemptUsage 跳过；undefined 视为旧记录照旧计数。 */
  attemptConsumed?: boolean;
  error?: string;
};

export type ProductionExportVersion = {
  version: number;
  outputPath: string;
  assetPath?: string | null;
  timelineRevision: string;
  canvasPath?: string;
  branchId?: string;
  targetRatio?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  hasAudio?: boolean;
  /** 本次正式导出已通过全解码技术核验。 */
  decodeVerified?: boolean;
  /** 入出点范围导出（tick）；整轴导出缺省。 */
  rangeStartTicks?: number;
  rangeEndTicks?: number;
  /** 本次交付合同快照，用于重启后核对验收绑定。 */
  delivery?: unknown;
  exportTaskId?: string;
  sourceIntegrity?: {
    visualClipCount?: number;
    compositionNodeCount?: number;
    sourceIdentityMissing?: { clipId: string; shotId?: string; path?: string; reason?: string }[];
  };
  reviewPath?: string;
  warnings?: unknown[];
  status: ProductionExportStatus;
  createdAt: string;
  updatedAt: string;
  acceptedAt?: string;
  finalRound?: number;
  /** 导出文件字节 sha256（成片内容版本按实际 hash 去重）；复选时重算命。 */
  fileHash?: string;
  /**
   * ACT: 导出时冻结的源时间轴入片清单证据（工作区相对路径 + revision + 清单 hash）。
   * 评审/交付只读它，不再重新读取当前时间轴；旧记录缺这项时退回“当前 revision 必须等于导出 revision”的保守核对。
   */
  sourceSnapshot?: { path: string; revision: string; capturedAt: string; entryHash: string };
  /**
   * ACT: 导出时冻结源证据的结果。缺省=旧记录（没有 v2 内容证据，不能声明 passed）；
   * missing/corrupt/unreadable/legacy/changed 都必须按 gap 处理并阻止 passed。
   */
  sourceEvidence?: {
    status: "frozen" | "missing" | "corrupt" | "unreadable" | "legacy" | "unverified" | "changed";
    detail?: string;
  };
  /** 成片审查身份（制作/分支/exportTaskId/内容 hash/源 revision/合同 hash）。 */
  reviewIdentity?: string;
  /** 一次真实导出对应的独立成片验收结论；同一版本重复验收复用，不覆盖历史候选。 */
  review?: ProductionExportReview;
  /** 被更新的导出/变更后的时间轴取代：旧证据不得用于新结论，但候选与验收历史保留。 */
  staleAt?: string;
  staleReason?: string;
};

/**
 * 交付前核对清单：实际入片引用、采用版本、成功未入片/未挂槽产物、待对账项。
 * ACT: 只有清单里没有 failedReferences（入片引用失效）且合同/技术/独立评审通过，才能声明 passed。
 */
export type ProductionDeliveryChecklist = {
  evaluatedAt: string;
  /** 交付主成片（实际要交付的那一版）；无合格可播放产物时为空。 */
  cut?: {
    version: number;
    outputPath: string;
    timelineRevision: string;
    canvasPath?: string;
    contentHash?: string;
    /** ACT: 导出任务/源快照/成片 hash/合同 hash 的实际绑定。 */
    exportTaskId?: string;
    sourceEntryHash?: string;
    finalHash?: string;
    contractHash?: string;
    /** ACT: 交付前用 ffprobe 实际证明成片可播放；passed 必须有这项证据。 */
    playable?: boolean;
  };
  /** 实际入片引用（来自导出时绑定的源时间轴快照）。 */
  references: {
    path: string;
    slot?: string;
    adopted: boolean;
    assetVersion?: number;
    status?: ProductionAssetStatus;
    reviewPass?: boolean;
    fileExists: boolean;
    contentValid: boolean;
    reasons: string[];
  }[];
  /** 通过采用门的具体版本（槽 → 采用候选）。 */
  adopted: { slot: string; path: string; version: number; status: ProductionAssetStatus; score?: number; contentHash?: string }[];
  /** 成功但未入片的产物（保留备料，列入清单）。 */
  notInCut: { path: string; slot: string; version: number; status: ProductionAssetStatus }[];
  /** 未挂槽/未采用的备料（失败、待审、放弃等），保留并列入清单。 */
  spare: { path: string; slot: string; version: number; status: ProductionAssetStatus; abandonReason?: string }[];
  /** 待对账项：未结清的订单/操作（状态不明/待核对；pendingTasks 的在途状态也算未结清）；不能用交付三态冒充已结清。 */
  reconcile: { kind: "mediaTask" | "operation" | "export" | "reservation"; id: string; detail?: string }[];
  /** 入片引用失效项（非空时不得声明 passed，应先修引用或重导）。 */
  failedReferences: { path: string; reasons: string[] }[];
  /** 合同是否可用于交付判定（缺合同快照时不能声明 passed）。 */
  contractValid: boolean;
  ok: boolean;
};

/** 旧记录中的持久待审队列项：保留字段与读取兼容，不再自动入队或由宿主调度。 */
export type ProductionReviewKind = "asset" | "final";
export type ProductionReviewStatus = "pending" | "inFlight" | "settled" | "suspended";
export type ProductionReviewQueueItem = {
  /** 审查身份 hash：同一身份 = 同一份内容 + 同一规格/合同。 */
  id: string;
  kind: ProductionReviewKind;
  productionId: string;
  branchId?: string;
  status: ProductionReviewStatus;
  contentHash: string;
  specHash?: string;
  /** 素材：槽/路径/版本/任务。 */
  slot?: string;
  assetPath?: string;
  assetVersion?: number;
  taskId?: string;
  /** 成片：导出版本/输出/导出任务/源 revision。 */
  outputPath?: string;
  exportVersion?: number;
  exportTaskId?: string;
  timelineRevision?: string;
  /** 已开始的独立执行次数（同一身份上限 3）与无效报告次数。 */
  executions: number;
  invalidReports: number;
  /** 本次执行的投递标识：重复投递同一 deliveryId 不追加执行次数。 */
  deliveryId?: string;
  lastReason?: string;
  lastExecutionAt?: string;
  lastReportAt?: string;
  /** ACT: 执行租约到期时间；inFlight 且未过期时，另一入口不得并发启动同一审查身份的付费审查。 */
  leaseUntil?: string;
  createdAt: string;
  updatedAt: string;
};

/** 审查执行占额：按审查身份持久化，换会话/路径/工具都不重置。 */
export type ProductionReviewBudget = {
  id: string;
  kind: ProductionReviewKind;
  executions: number;
  invalidReports: number;
  status: "open" | "settled" | "suspended";
  lastDeliveryId?: string;
  lastAt: string;
  lastReason?: string;
};

/** 内容版本/尝试名额的持久预留：同一制作状态锁内按 opId 原子预留，锁释放后才可发出。 */
export type ProductionReservationStatus = "reserved" | "settled" | "released" | "unknown";
export type ProductionReservation = {
  opId: string;
  kind: "media" | "export";
  status: ProductionReservationStatus;
  /** 占用的内容名额（可能返回多个候选时按最大候选数占；无上界时拆每行一个）。 */
  contentSlots: number;
  /** 是否占用尝试名额：发出前预留，明确未执行才释放。 */
  attemptReserved: boolean;
  branchId?: string;
  slot?: string;
  /** 结算后的实际内容 hash（新 hash 转版本、重复 hash 释放内容名额）。 */
  contentHashes?: string[];
  /**
   * ACT: 服务端按“规范化请求 + 引用素材内容 hash”计算的请求内容版本；
   * 预留与缓存查询同源，命中已产出过同一请求内容时按 cacheHit 免尝试/免内容名额。
   */
  contentVersion?: string;
  /** ACT: 该预留是否真的产出过新内容（content 结算）；缓存命中/未执行不算。 */
  contentProduced?: boolean;
  createdAt: string;
  updatedAt: string;
  lastReason?: string;
};

export type ProductionFinal = {
  outputPath: string;
  pass: boolean;
  capped?: boolean;
  summary: string;
  rounds: number;
  updatedAt: string;
  /** 交付三态；旧记录缺省时由 pass/capped 推导。 */
  deliveryStatus?: ProductionDeliveryStatus;
  score?: number;
  /** 达到上限或异常收尾时正式选中的历史候选版本号。 */
  bestVersion?: number;
  /** 全部候选的验收排名（分数/缺陷严重度/版本），不随最终选择删除。 */
  ranking?: {
    version: number;
    outputPath: string;
    status: ProductionExportStatus;
    reviewed: boolean;
    pass: boolean;
    score?: number;
    blockers: number;
    majors: number;
    deliveryStatus?: ProductionDeliveryStatus;
    technicallyValid: boolean;
    invalidReasons?: string[];
  }[];
  /** 未解决差距清单（结构化文本），交付时必须明确列出。 */
  gaps?: string[];
  /** 交付物清单：主成片 + 成片验收报告 + 每素材验收报告汇总 + 差距清单文件。 */
  deliverables?: {
    manifestPath: string;
    finalReviewPath?: string;
    gapsPath?: string;
    /** 交付前核对清单（实际入片/采用版本/未入片/待对账）；随清单文件一起持久化。 */
    checklist?: ProductionDeliveryChecklist;
    assetReports: {
      slot: string;
      path: string;
      mediaType?: ProductionAssetMediaType;
      status: ProductionAssetStatus;
      adopted?: boolean;
      version?: number;
      score?: number;
      summary?: string;
      /** 缺陷条数（兼容旧字段）。 */
      defects: number;
      /** 证据条数（兼容旧字段）。 */
      evidence: number;
      /** 每素材验收报告文件（工作区相对路径）。 */
      reportPath?: string;
      /** 报告绑定的内容 hash / 审查 hash（复选时核实际文件 hash）。 */
      contentHash?: string;
      reviewHash?: string;
      /** 缺陷明细（不只数量）。 */
      defectDetails?: { type: string; severity: string; evidence: string; fix?: string }[];
      /** 审查实际引用的证据路径。 */
      evidencePaths?: string[];
      capGap?: string;
      abandonReason?: string;
      reviewedAt?: string | null;
    }[];
  };
};

export type ProductionGap = {
  id: string;
  reason: string;
  createdAt: string;
  slot?: string;
  taskId?: string;
  detail?: string;
  /** ACT: gap 可解除但保留可追溯记录；交付清单/进度只列未解除项。 */
  resolvedAt?: string;
  resolution?: string;
};

/** ACT: 恢复阻断的结构化原因；与 ProductionRecoveryStatus 分开，状态保持原枚举不变。 */
export type ProductionRecoveryBlockKind = "missingPlugin" | "corrupt" | "eacces" | "preferenceConflict" | "reconcileRequired";
export type ProductionRecoveryBlock = {
  kind: ProductionRecoveryBlockKind;
  retryable: boolean;
  detail?: string;
};
/** 落盘形态：原因 + 发生时间 + 归属制作；记录损坏/不可读时写旁路文件，同样跨重启保留。 */
export type ProductionRecoveryBlockRecord = ProductionRecoveryBlock & { at: string; productionId?: string };
const productionRecoveryBlockKinds = new Set<ProductionRecoveryBlockKind>(["missingPlugin", "corrupt", "eacces", "preferenceConflict", "reconcileRequired"]);

/** ACT: 偏好记录损坏/结构不符才属于“偏好冲突”，可由用户显式继续越过；读取失败（权限/IO）仍按访问阻断处理。 */
export function isPreferenceConflictReason(reason: string) {
  return /格式|版本|结构/.test(reason);
}

export type ProductionPendingTask = {
  taskId: string;
  status: string;
  origin: ProductionOrigin;
  updatedAt: string;
  slot?: string;
  opId?: string;
  /** ACT: 本条目对应的结算版本；旧租约消费者晚到时不得用更小版本覆盖已写好的新结算。 */
  settlementVersion?: number;
};

/** 根制作状态：运行/等执行端/待对账/中断/用户停止/交付终态/失败；有独立可运行步骤时根仍算运行。 */
export type ProductionRootState = "running" | "waitingExecutor" | "reconcileRequired" | "interrupted" | "userStopped" | "delivered" | "failed";

export type ProductionStepKind = "media" | "review" | "export" | "finalReview" | "timeline" | "branch" | "deliver" | "bridge";

/** 面向用户的步骤/审查名称；用户界面不展示内部 stepId、kind 枚举或任务编号。 */
export function productionStepKindLabel(kind: ProductionStepKind | string) {
  switch (kind) {
    case "media": return "素材生成";
    case "review": return "素材审查";
    case "export": return "成片导出";
    case "finalReview": return "成片验收";
    case "timeline": return "时间轴编辑";
    case "branch": return "分支准备";
    case "deliver": return "成片交付";
    case "bridge": return "画布操作";
    default: return "制作步骤";
  }
}
export type ProductionStepStatus = "pending" | "running" | "waitingExecutor" | "reconcileRequired" | "suspended" | "done" | "failed";

/** 步骤级检查点：挂起只影响本步骤，其余槽/步骤可继续；opId/taskId 用于重启后按原订单对账。 */
export type ProductionStep = {
  stepId: string;
  kind: ProductionStepKind;
  status: ProductionStepStatus;
  opId?: string;
  taskId?: string;
  exportTaskId?: string;
  slot?: string;
  /** 依赖浏览器执行端的步骤：所有窗口关闭时进入 waitingExecutor，接回后重新可调度。 */
  browserBound?: boolean;
  /** 同一可执行步骤连续恢复无进展次数；只有真实前进才清零。 */
  staleCount: number;
  /** 连续无进展上限，默认 3。 */
  staleLimit?: number;
  lastProgressAt?: string;
  /** 上次真实前进时的内容版本/供应商状态/审查/导出/分支状态指纹；相同即视为没有前进。 */
  lastProgressMark?: string;
  lastReason?: string;
  updatedAt: string;
};

/** 显式停止/关闭自动模式先落盘的阻止重启标志；只有新的用户继续意图可解除。 */
export type ProductionStopFlag = { autoresume: false; reason: string; at: string; by: "user" | "preference" | "server" };

/** 停止身份比较：同一停止标记要求来源/原因/时间完全一致；版本不同视为期间写入了新的停止。 */
export function sameProductionStop(left: Pick<ProductionStopFlag, "autoresume" | "by" | "reason" | "at"> | undefined, right: Pick<ProductionStopFlag, "autoresume" | "by" | "reason" | "at"> | undefined) {
  return left?.autoresume === right?.autoresume && left?.by === right?.by && left?.reason === right?.reason && left?.at === right?.at;
}

/** 停止原因面向用户展示；不直接把 userStop/preferenceDisabled 等内部码透给用户。 */
export function productionStopReasonLabel(stop: Pick<ProductionStopFlag, "reason" | "by">): string {
  if (stop.by === "user" || /userStop|用户停止/i.test(stop.reason)) return "你已停止本轮制作";
  if (stop.by === "preference" || /preferenceDisabled/i.test(stop.reason)) return "自动模式已关闭";
  if (stop.by === "server") return "服务端已暂停制作";
  // 旧记录里可能是已经写给用户的中文原因；无法判断来源的英文/内部码一律不直出。
  return /[\u4e00-\u9fff]/.test(stop.reason) ? stop.reason : "制作已暂停";
}

/** 唯一执行权：同一制作同时只有一个根 run 可恢复执行；租约到期后新 run 可接手。 */
export type ProductionExecutionClaim = { runId: string; /** 服务进程实例标识：同一实例内的租约互斥，跨实例（崩溃/重启）可接管。 */ instanceId?: string; claimedAt: string; leaseExpiresAt: string; clientId?: string; executorAvailable?: boolean };

/** 制作检查点：稳定制作/根会话身份、上一根 runId、目标/分支、模型选择、停止标志、步骤、计数与最后进度。 */
export type ProductionCheckpoint = {
  version: 1;
  rootSessionFile: string;
  rootSessionId?: string;
  /** 与偏好记录同一版本；启动只自动恢复两边版本匹配且都允许的记录。 */
  preferenceVersion?: number;
  target?: { goal?: string; canvasId?: string; branchId?: string; canvasPath?: string };
  model?: { providerId: string; modelId: string; thinkingLevel?: string };
  lastRootRunId?: string;
  previousRootRunId?: string;
  execution?: ProductionExecutionClaim;
  stop?: ProductionStopFlag;
  rootState: ProductionRootState;
  steps: Record<string, ProductionStep>;
  counts: { recoveries: number; noProgress: number };
  lastProgress?: { at: string; summary: string };
};

export const productionStepStaleLimit = 3;
const productionExecutionLeaseMs = 15 * 60_000;

/** 一份制作（session + canvas + branch 为归属键）；完成后归档，后续新制作新建记录，不继承旧轮次。 */
export type ProductionRecord = {
  productionId: string;
  targetKey: string;
  sessionFile: string;
  status: "active" | "completed" | "archived";
  goal?: string;
  /** 本次创作实际生效的视频设置；恢复和继续制作时沿用，避免前端漏传后回到自动值。 */
  videoSettings?: VideoSettings;
  /** 视频设置的写入版本：每次权威设置写入递增；陈旧版本的全量快照不得覆盖更高版本。 */
  videoSettingsRevision?: number;
  canvasId?: string;
  canvasPath?: string;
  branchId?: string;
  /** 制作级额度归属：主稿自身即 productionId；备选分支记录指向主稿 productionId，额度按该主稿聚合。 */
  rootProductionId?: string;
  runId?: string;
  startedAt: string;
  updatedAt: string;
  archivedAt?: string;
  assets: Record<string, ProductionAsset>;
  operations: Record<string, ProductionOperation>;
  exports: ProductionExportVersion[];
  pendingTasks: Record<string, ProductionPendingTask>;
  gaps: ProductionGap[];
  final?: ProductionFinal;
  checkpoint?: ProductionCheckpoint;
  /** 旧记录兼容的待审队列字段：只读取/结算既有项，不再自动入队或调度。 */
  reviewQueue?: Record<string, ProductionReviewQueueItem>;
  /** 审查执行占额（按审查身份，上限 3 次独立执行）。 */
  reviewBudgets?: Record<string, ProductionReviewBudget>;
  /** 内容版本/尝试名额的持久预留（opId 原子占额）。 */
  reservations?: Record<string, ProductionReservation>;
  /** ACT: 最近一次恢复阻断原因；跨重启保留，恢复成功或阻断条件消失后清除。 */
  recoveryBlock?: ProductionRecoveryBlockRecord;
  /** 已交付后补到的真实产物：只按原制作/原任务/新结算版本补登记并标未入片。 */
  postDeliveryAssets?: {
    path: string;
    taskId: string;
    settlementVersion: number;
    contentHash?: string;
    at: string;
    /** ACT: 制作收尾后完成的导出只追加证据，不改写已交付版本与清单。 */
    sourceSnapshot?: { path: string; revision: string; entryHash: string };
    sourceEvidence?: { status: "frozen" | "missing" | "corrupt" | "unreadable" | "legacy" | "unverified" | "changed"; detail?: string };
  }[];
};

export type ProductionState = {
  version: 2;
  sessionFile: string;
  updatedAt: string;
  activeProductionId?: string;
  productions: ProductionRecord[];
  /** 备选分支（`画布键\u0000branchId`）→ 主稿 productionId；建支时登记，制作级额度按该主稿聚合。 */
  branchRoots?: Record<string, string>;
  /**
   * 历史建支无法确定主稿归属的分支键（与 branchRoots 同一键语义：`主画布路径\u0000branchId`）。
   * 存在即只读/待核对：禁止付费生成，也不自动扣到任何主稿；补登记成功后清除。
   */
  branchOwnershipUnknown?: Record<string, true>;
  /** 旧版（assets 映射）成功解析并原子写入后才有值；同一份写里带着迁移标志。 */
  migratedFrom?: 1;
  migratedAt?: string;
};

export type ProductionSlotView = {
  slot: string;
  shotId?: string;
  status: ProductionAssetStatus;
  rounds: number;
  adoptedPath?: string;
  score?: number;
  candidates: {
    path: string;
    status: ProductionAssetStatus;
    version: number;
    qualityRounds: number;
    adopted: boolean;
    taskId?: string;
    score?: number;
    capGap?: string;
    prompt?: string;
    createdAt: string;
  }[];
};

export type ProductionProgress = {
  sessionFile: string;
  updatedAt: string;
  productionId: string;
  goal?: string;
  canvasId?: string;
  branchId?: string;
  canvasPath?: string;
  status: ProductionRecord["status"];
  startedAt: string;
  pendingQuality: number;
  slots: ProductionSlotView[];
  exports: {
    version: number;
    outputPath: string;
    timelineRevision: string;
    targetRatio?: string;
    width?: number;
    height?: number;
    durationSeconds?: number;
    status: ProductionExportStatus;
    createdAt: string;
    reviewPath?: string;
    staleReason?: string;
    /** 独立成片验收摘要：轮次、结论、评分、交付状态与缺陷/证据数量（完整证据留在制作记录里）。 */
    review?: {
      round: number;
      pass: boolean;
      score?: number;
      summary: string;
      deliveryStatus?: ProductionDeliveryStatus;
      defects: number;
      evidence: number;
      evidenceDir: string;
      reviewedAt: string;
    };
  }[];
  final: ProductionFinal | null;
  /** ACT: 根状态（checkpoint 同一投影）：有可运行步骤=running，等执行端/待对账等按步骤聚合。 */
  rootState: ProductionRootState;
  /** ACT: 等浏览器执行端接回的步骤 id；前端据此提示“等待执行端”而不是“验证通过”。 */
  waitingExecutorSteps: string[];
  /** ACT: 待对账步骤 id（发送结果不明，只能按原订单核对，禁止自动重投）。 */
  reconcileSteps: string[];
  /** 用户/偏好/系统落盘的停止标志；前端据此提供“继续制作”入口。 */
  stopped?: { reason: string; at: string; by: ProductionStopFlag["by"] };
  /** 制作级自动提交额度用量（按主稿，含其备选分支；跨重启）；limit=0 表示未限制。 */
  submissionBudget: { used: number; limit: number };
  gaps: ProductionGap[];
  pendingTasks: ProductionPendingTask[];
  archived: {
    productionId: string;
    goal?: string;
    branchId?: string;
    status: ProductionRecord["status"];
    startedAt: string;
    final?: Pick<ProductionFinal, "pass" | "capped" | "rounds" | "outputPath">;
    exportCount: number;
  }[];
};

export type ProductionRestoreResult = {
  production: ProductionRecord;
  pendingQuality: string[];
  restoredExport?: {
    outputPath: string;
    revision: string;
    timelineRevision: string;
    targetRatio?: string;
    width?: number;
    height?: number;
    durationSeconds?: number;
    exportTaskId?: string;
    version: number;
  };
  gaps: ProductionGap[];
  superseded: number;
  /** 旧记录中仍标为待审的项（只读兼容；不再自动调度）。 */
  pendingReviews: { id: string; kind: ProductionReviewKind; slot?: string; assetPath?: string; outputPath?: string; version?: number }[];
};

/** ACT: 创建制作时把当前 run 的偏好版本写入检查点；只有显式变更才会换版本，启动不再制造版本漂移。 */
export type ProductionScope = {
  /** ACT: 显式制作归属（导出重试/结算补写）；存在时只精确命中该记录，找不到不得回退新建。 */
  productionId?: string;
  /** 主稿制作 ID：备选分支建支/写回时传入，用于把分支记录归属到同一主稿额度。 */
  rootProductionId?: string;
  goal?: string;
  canvasId?: string;
  branchId?: string;
  canvasPath?: string;
  preferenceVersion?: number;
  model?: ProductionCheckpoint["model"];
  /** 本次写入携带的视频设置；只在显式提供时更新制作记录。 */
  videoSettings?: VideoSettings;
  /** 与 videoSettings 配对的控制视图版本；显式携带时只有不低于记录当前版本才覆盖设置。 */
  videoSettingsRevision?: number;
};

/** 画布手动节点的付费产物没有会话归属时落到工作区级制作记录，保证删节点后仍可认领。 */
export const workspaceProductionKey = "_workspace";

// ACT: 执行权租约只用于同一服务进程内的并发互斥；进程重启后凭不同的 instanceId 接管旧 claim。
const processExecutionInstance = crypto.randomUUID();
/** 进程内活动执行权（cwd+sessionFile → runId）：不依赖落盘时序，保证并发 recover 只有一个成为根。 */
const liveExecutionClaims = new Map<string, string>();
/** claim 的进程内互斥：并发 recover 即使同时通过预检，也必须串行写检查点。 */
const executionClaimChains = new Map<string, Promise<void>>();

const stateLocks = new Map<string, Promise<unknown>>();
const statePath = (cwd: string, sessionFile: string) => join(cwd, ".agent/production", `${basename(sessionFile)}.json`);
const nowIso = () => new Date().toISOString();
const productionLimit = 30;

function normalizeCanvas(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed.replaceAll("\\", "/").replace(/^\.?\//, "") : undefined;
}

function recordKey(canvasId: string | undefined, branchId: string | undefined) {
  return `${normalizeCanvas(canvasId) ?? ""}\u0000${branchId?.trim() ?? ""}`;
}

function isClosed(record: ProductionRecord) {
  // ACT: 旧记录只有 completed 状态而没有 final/交付证据时不算已交付，不能凭状态字阻止继续制作。
  if (record.status === "archived") return true;
  if (record.final && (record.final.pass || record.final.capped
    // ACT: 交付三态都是终态：passed 通过；deliveredWithGaps/cannotDeliverPlayable 已明确差距，不能靠继续自动重导冒充通过。
    || record.final.deliveryStatus === "deliveredWithGaps" || record.final.deliveryStatus === "delivered"
    || record.final.deliveryStatus === "cannotDeliverPlayable")) return true;
  return record.status === "completed" && Boolean(record.final);
}

/** 兼容旧记录：final 缺 deliveryStatus 时由 pass/capped 推导交付三态。 */
/** ACT: 旧记录 final 可能只有 pass/capped 而没有 deliveryStatus，统一由该 helper 推导。 */
export function deliveryStatusOf(final: ProductionFinal | undefined): ProductionDeliveryStatus | undefined {
  if (!final) return undefined;
  if (final.deliveryStatus) return final.deliveryStatus;
  return final.pass ? "passed" : final.capped ? "deliveredWithGaps" : undefined;
}

function archiveRecord(record: ProductionRecord) {
  if (record.status === "archived") return;
  record.status = "archived";
  record.archivedAt = nowIso();
}

function emptyProduction(sessionFile: string, scope: ProductionScope): ProductionRecord {
  const at = nowIso();
  const productionId = crypto.randomUUID();
  return {
    productionId,
    targetKey: `${sessionFile}\u0000${recordKey(scope.canvasId, scope.branchId)}`,
    sessionFile,
    status: "active",
    ...(scope.goal ? { goal: scope.goal } : {}),
    ...(normalizeCanvas(scope.canvasId) ? { canvasId: normalizeCanvas(scope.canvasId) } : {}),
    ...(scope.canvasPath ? { canvasPath: scope.canvasPath } : {}),
    ...(scope.branchId?.trim() ? { branchId: scope.branchId.trim() } : {}),
    // ACT: 主稿自身即额度归属；备选分支建支时通过 scope 传入主稿 ID，未传入时先归属自身，后续按登记映射校正。
    rootProductionId: scope.rootProductionId?.trim() || productionId,
    startedAt: at,
    updatedAt: at,
    assets: {},
    operations: {},
    exports: [],
    pendingTasks: {},
    gaps: [],
    // ACT: 制作可能在首条消息的 run 中途创建，创建时就把根身份/偏好版本/模型写进检查点，
    // 否则进程中断后既无法按偏好版本恢复，也无法在启动续跑时确定原模型。
    checkpoint: {
      version: 1,
      rootSessionFile: sessionFile,
      rootState: "running",
      // ACT: 新记录的目标、画布与分支与记录本体同源写入，避免只有一侧声明 finalVideo 被旧口径降级。
      ...(scope.goal || scope.canvasId || scope.branchId || scope.canvasPath ? {
        target: {
          ...(scope.goal ? { goal: scope.goal } : {}),
          ...(normalizeCanvas(scope.canvasId) ? { canvasId: normalizeCanvas(scope.canvasId) } : {}),
          ...(scope.branchId?.trim() ? { branchId: scope.branchId.trim() } : {}),
          ...(scope.canvasPath ? { canvasPath: scope.canvasPath } : {}),
        },
      } : {}),
      ...(scope.preferenceVersion !== undefined ? { preferenceVersion: scope.preferenceVersion } : {}),
      ...(scope.model?.providerId && scope.model.modelId ? { model: scope.model } : {}),
      steps: {},
      counts: { recoveries: 0, noProgress: 0 },
    },
  };
}

function scopeMatches(record: ProductionRecord, scope: ProductionScope) {
  if (record.status === "archived") return false;
  // ACT: 显式 productionId 是精确归属键，必须与记录一致；其余画布/分支条件继续同时约束。
  if (scope.productionId && record.productionId !== scope.productionId) return false;
  const canvasId = normalizeCanvas(scope.canvasId);
  if (canvasId && normalizeCanvas(record.canvasId) && normalizeCanvas(record.canvasId) !== canvasId) return false;
  return (record.branchId ?? "") === (scope.branchId?.trim() ?? "");
}

/**
 * ACT: 备选分支归属登记与消费共用的唯一键（主画布路径 + branchId）。
 * 静态自检：登记（registerAlternativeBranchRoot）与查询（branchRootForScope / 未知归属闸门）都只经本函数派生键，
 * 且 `scope.canvasId` 始终来自会话绑定主画布（分支切换只改 control.branchId，不改 canvasId）。
 * 因此不会出现“登记用分支画布、消费用主画布”的漂移；禁止在任一侧手写键字符串。
 */
export function alternativeBranchRootKey(mainCanvasPath: string | undefined, branchId: string) {
  return `${normalizeCanvas(mainCanvasPath) ?? ""}\u0000${branchId.trim()}`;
}

/** 备选分支建支时登记的额度归属（主画布路径键 + branchId → 主稿 productionId）。 */
function branchRootForScope(state: ProductionState, scope: ProductionScope) {
  const branchId = scope.branchId?.trim();
  if (!branchId) return undefined;
  const mapped = state.branchRoots?.[alternativeBranchRootKey(scope.canvasId, branchId)];
  if (!mapped) return undefined;
  return state.productions.some(item => item.productionId === mapped) ? mapped : undefined;
}

/** 该 scope 是否命中“历史建支无法确定归属”的只读分支（禁止付费生成）。 */
function unknownBranchOwnership(state: ProductionState, scope: ProductionScope) {
  const branchId = scope.branchId?.trim();
  if (!branchId) return false;
  // ACT: 优先精确主画布键；历史清单可能没有主画布路径，登记时用空画布键兜底，闸门同样识别。
  return state.branchOwnershipUnknown?.[alternativeBranchRootKey(scope.canvasId, branchId)] === true
    || state.branchOwnershipUnknown?.[alternativeBranchRootKey("", branchId)] === true;
}

/** 写记录时落额度归属：显式 scope 优先，其次建支登记映射；主稿自身即 productionId。 */
function applyRootProductionId(state: ProductionState, record: ProductionRecord, scope: ProductionScope) {
  const root = scope.rootProductionId?.trim() || branchRootForScope(state, scope);
  if (root) record.rootProductionId = root;
  else if (!record.rootProductionId) record.rootProductionId = record.productionId;
}

/**
 * ACT: 视频设置按版本写入：显式携带版本时只有不低于记录当前版本才覆盖（相等视为幂等重放）；
 * 未带版本的旧调用只允许写尚未版本化的记录，避免绕过高版本权威值。
 */
function applyScopeVideoSettings(record: ProductionRecord, scope: Pick<ProductionScope, "videoSettings" | "videoSettingsRevision">) {
  if (!scope.videoSettings) return;
  const settings = normalizeVideoSettings(scope.videoSettings);
  if (scope.videoSettingsRevision === undefined) {
    if (record.videoSettingsRevision !== undefined) return;
    record.videoSettings = settings;
    return;
  }
  const current = record.videoSettingsRevision ?? 0;
  if (scope.videoSettingsRevision < current) return;
  record.videoSettings = settings;
  record.videoSettingsRevision = Math.max(current, scope.videoSettingsRevision);
}

/** 目标同源写入：两侧一致时同步更新，已有 finalVideo 不因普通聊天降级；旧记录不一致时保持原样。 */
function applyProductionGoal(record: ProductionRecord, goal: string | undefined) {
  if (!goal) return;
  const declared = record.goal;
  const checkpointGoal = record.checkpoint?.target?.goal;
  // ACT: 旧记录一侧缺失或两侧冲突时保留原字段，不凭本次 run 的 goal 扩大授权或抹掉旧信息。
  if (declared !== checkpointGoal) return;
  const next = declared === "finalVideo" || goal === "finalVideo" ? "finalVideo" : goal;
  record.goal = next;
  const checkpoint = ensureCheckpoint(record);
  checkpoint.target = { ...(checkpoint.target ?? {}), goal: next };
}

/** 只在记录两侧都尚未声明目标时补写，旧记录已有任一目标不被新参数改写。 */
function fillProductionGoal(record: ProductionRecord, goal: string | undefined) {
  if (!goal || record.goal || record.checkpoint?.target?.goal) return;
  record.goal = goal;
  const checkpoint = ensureCheckpoint(record);
  checkpoint.target = { ...(checkpoint.target ?? {}), goal };
}

/**
 * 选出/创建本次写入所属的制作记录。
 * ACT: 已完成的制作不再复用：下一次真实生成会归档旧记录并新建 productionId，轮次从 0 开始。
 */
function resolveProduction(state: ProductionState, sessionFile: string, scope: ProductionScope, create: boolean) {
  // ACT: 显式 productionId 时只精确命中该记录，命中后不再归档/新建（否则导出重试会把付费操作写到另一份制作，
  // 结算也就找不到原订单）；找不到或不匹配时 create 场景直接抛出明确错误，由调用方按原归属对账。
  if (scope.productionId) {
    const exact = state.productions.find(item => item.productionId === scope.productionId);
    if (!exact) {
      if (!create) return undefined;
      throw Object.assign(new Error(`制作记录不存在：${scope.productionId}；已拒绝回退新建，请按原订单核对`), { status: 404, code: "AGENT_PRODUCTION_NOT_FOUND", data: { productionId: scope.productionId } });
    }
    if (!scopeMatches(exact, scope)) {
      if (!create) return undefined;
      throw Object.assign(new Error(`制作记录归属不匹配：${scope.productionId}（画布/分支/归档状态与本次调用不一致）；已拒绝回退新建，请按原订单核对`), {
        status: 409,
        code: "AGENT_PRODUCTION_SCOPE_MISMATCH",
        data: { productionId: scope.productionId, canvasId: exact.canvasId, branchId: exact.branchId, status: exact.status },
      });
    }
    // ACT: 显式归属的补写不切 activeProductionId，避免旧制作被重新当成“当前制作”。
    applyProductionGoal(exact, scope.goal);
    if (normalizeCanvas(scope.canvasId)) exact.canvasId = normalizeCanvas(scope.canvasId);
    if (scope.canvasPath) exact.canvasPath = scope.canvasPath;
    exact.branchId = scope.branchId?.trim() || exact.branchId;
    applyScopeVideoSettings(exact, scope);
    applyRootProductionId(state, exact, scope);
    return exact;
  }
  const matching = state.productions
    .filter(record => scopeMatches(record, scope))
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  let record: ProductionRecord | undefined = matching[0];
  if (record && isClosed(record)) {
    if (!create) return undefined;
    archiveRecord(record);
    record = undefined;
  }
  if (!record) {
    if (!create) return undefined;
    // ACT: 没有明确画布/分支的调用方（服务端离线消费者、认领接口）先落到最近一份未完成制作，
    // 避免在重启/无 run 时把同一会话的新事件拆成第二份制作记录。
    if (!normalizeCanvas(scope.canvasId) && !scope.branchId?.trim()) {
      const latestActive = state.productions
        .filter(item => item.status !== "archived" && !isClosed(item))
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
      if (latestActive) {
        applyProductionGoal(latestActive, scope.goal);
        if (scope.canvasPath) latestActive.canvasPath = scope.canvasPath;
        applyScopeVideoSettings(latestActive, scope);
        applyRootProductionId(state, latestActive, scope);
        state.activeProductionId = latestActive.productionId;
        return latestActive;
      }
    }
    record = emptyProduction(sessionFile, scope);
    // ACT: 创建制作时写当前偏好版本；重启只按显式变更后的版本比对，不从缺失值静默补版本。
    if (scope.preferenceVersion !== undefined) ensureCheckpoint(record).preferenceVersion = scope.preferenceVersion;
    state.productions.push(record);
    if (state.productions.length > productionLimit) {
      // ACT: 只保留最近若干份制作（含归档）；删除时优先丢弃最老的归档记录，活动记录不丢。
      const archived = state.productions.filter(item => item.status === "archived").sort((left, right) => left.startedAt.localeCompare(right.startedAt));
      const overflow = state.productions.length - productionLimit;
      for (const stale of archived.slice(0, Math.max(0, overflow))) {
        state.productions = state.productions.filter(item => item !== stale);
      }
    }
  }
  applyProductionGoal(record, scope.goal);
  if (normalizeCanvas(scope.canvasId)) record.canvasId = normalizeCanvas(scope.canvasId);
  if (scope.canvasPath) record.canvasPath = scope.canvasPath;
  record.branchId = scope.branchId?.trim() || record.branchId;
  applyScopeVideoSettings(record, scope);
  applyRootProductionId(state, record, scope);
  state.activeProductionId = record.productionId;
  return record;
}

function normalizeAsset(raw: Record<string, unknown>): ProductionAsset | undefined {
  if (!raw || typeof raw.path !== "string" || !raw.path) return undefined;
  const status = raw.status === "pending" ? "pendingQuality" : raw.status;
  if (status !== "registered" && status !== "pendingQuality" && status !== "passed" && status !== "failed" && status !== "selectedAtCap" && status !== "capped" && status !== "superseded" && status !== "abandoned") return undefined;
  const qualityRounds = typeof raw.qualityRounds === "number" ? raw.qualityRounds : typeof raw.attempts === "number" ? raw.attempts : 0;
  const mediaType: ProductionAssetMediaType = raw.mediaType === "image" || raw.mediaType === "audio" || raw.mediaType === "subtitle" ? raw.mediaType : "video";
  return {
    ...(raw as unknown as ProductionAsset),
    path: raw.path,
    mediaType,
    status,
    qualityRounds,
    attempts: qualityRounds,
    slot: typeof raw.slot === "string" && raw.slot ? raw.slot : qualityAssetId(raw.path),
    version: typeof raw.version === "number" ? raw.version : 1,
    // ACT: 采用与否只能由 adopted 表达；显式值优先（历史通过的旧版本被取消采用后不能在重读时复活）。
    // 只有完全缺 adopted 字段的旧记录才按历史状态（passed/selectedAtCap/capped）迁移一次。
    adopted: typeof raw.adopted === "boolean" ? raw.adopted : isAdoptedStatus(status),
    origin: raw.origin === "tool" || raw.origin === "api" || raw.origin === "node" ? raw.origin : "tool",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso(),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso(),
  };
}

function migrateLegacyState(raw: Record<string, unknown>, sessionFile: string): ProductionState | undefined {
  if (!raw.assets || typeof raw.assets !== "object" || Array.isArray(raw.assets)) return undefined;
  const at = nowIso();
  const scope: ProductionScope = {
    ...(typeof raw.goal === "string" ? { goal: raw.goal } : {}),
    ...(typeof raw.canvasId === "string" ? { canvasId: raw.canvasId } : {}),
  };
  const record = emptyProduction(sessionFile, scope);
  record.startedAt = at;
  for (const [key, value] of Object.entries(raw.assets as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`旧版素材 ${key} 结构损坏`);
    const asset = normalizeAsset({ path: key, ...(value as Record<string, unknown>) });
    if (!asset) throw new Error(`旧版素材 ${key} 字段非法`);
    record.assets[asset.path] = asset;
  }
  canonicalizeAssetAdoption(record.assets);
  const legacyFinal = raw.final as Record<string, unknown> | undefined;
  if (legacyFinal && typeof legacyFinal.outputPath === "string") {
    record.final = {
      outputPath: legacyFinal.outputPath,
      pass: legacyFinal.pass === true,
      ...(legacyFinal.capped === true ? { capped: true } : {}),
      summary: typeof legacyFinal.summary === "string" ? legacyFinal.summary : "",
      rounds: typeof legacyFinal.rounds === "number" ? legacyFinal.rounds : 0,
      updatedAt: typeof legacyFinal.updatedAt === "string" ? legacyFinal.updatedAt : at,
    };
    if (record.final.pass || record.final.capped) record.status = "completed";
  }
  if (typeof raw.runId === "string") record.runId = raw.runId;
  return { version: 2, sessionFile, updatedAt: at, activeProductionId: record.productionId, productions: [record] };
}

function normalizeCheckpoint(raw: unknown, record: ProductionRecord): ProductionCheckpoint | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("checkpoint 结构损坏");
  const value = raw as Record<string, unknown>;
  if (value.version !== undefined && value.version !== 1) throw new Error("checkpoint 版本不受支持");
  if (value.rootState !== undefined && !(["running", "waitingExecutor", "reconcileRequired", "interrupted", "userStopped", "delivered", "failed"] as const).includes(value.rootState as ProductionRootState)) throw new Error("checkpoint.rootState 非法");
  if (value.counts !== undefined && (typeof value.counts !== "object" || value.counts === null || Array.isArray(value.counts))) throw new Error("checkpoint.counts 结构损坏");
  const rawCounts = value.counts as { recoveries?: unknown; noProgress?: unknown } | undefined;
  for (const count of [rawCounts?.recoveries, rawCounts?.noProgress]) {
    if (count !== undefined && (typeof count !== "number" || !Number.isFinite(count) || count < 0)) throw new Error("checkpoint 计数非法");
  }
  const checkpoint: ProductionCheckpoint = {
    version: 1,
    rootSessionFile: typeof value.rootSessionFile === "string" && value.rootSessionFile ? value.rootSessionFile : record.sessionFile,
    rootState: (["running", "waitingExecutor", "reconcileRequired", "interrupted", "userStopped", "delivered", "failed"] as const)
      .includes(value.rootState as ProductionRootState) ? value.rootState as ProductionRootState : "interrupted",
    steps: {},
    counts: {
      recoveries: typeof (value.counts as { recoveries?: unknown } | undefined)?.recoveries === "number" ? Math.max(0, Number((value.counts as { recoveries?: number }).recoveries)) : 0,
      noProgress: typeof (value.counts as { noProgress?: unknown } | undefined)?.noProgress === "number" ? Math.max(0, Number((value.counts as { noProgress?: number }).noProgress)) : 0,
    },
  };
  if (typeof value.rootSessionId === "string") checkpoint.rootSessionId = value.rootSessionId;
  if (typeof value.preferenceVersion === "number") checkpoint.preferenceVersion = value.preferenceVersion;
  if (value.target !== undefined && (typeof value.target !== "object" || value.target === null || Array.isArray(value.target))) throw new Error("checkpoint.target 结构损坏");
  if (value.target && typeof value.target === "object") checkpoint.target = value.target as ProductionCheckpoint["target"];
  if (value.model !== undefined && (typeof value.model !== "object" || value.model === null || Array.isArray(value.model))) throw new Error("checkpoint.model 结构损坏");
  if (value.model && typeof value.model === "object") {
    const model = value.model as { providerId?: unknown; modelId?: unknown; thinkingLevel?: unknown };
    if (typeof model.providerId === "string" && typeof model.modelId === "string") {
      checkpoint.model = {
        providerId: model.providerId, modelId: model.modelId,
        ...(typeof model.thinkingLevel === "string" ? { thinkingLevel: model.thinkingLevel } : {}),
      };
    } else throw new Error("checkpoint.model 缺少 providerId/modelId");
  }
  if (typeof value.lastRootRunId === "string") checkpoint.lastRootRunId = value.lastRootRunId;
  if (typeof value.previousRootRunId === "string") checkpoint.previousRootRunId = value.previousRootRunId;
  if (value.execution && typeof value.execution === "object") {
    const execution = value.execution as { runId?: unknown; instanceId?: unknown; claimedAt?: unknown; leaseExpiresAt?: unknown; clientId?: unknown; executorAvailable?: unknown };
    if (typeof execution.runId === "string" && typeof execution.claimedAt === "string" && typeof execution.leaseExpiresAt === "string") {
      checkpoint.execution = {
        runId: execution.runId,
        // ACT: 进程实例标识必须随记录往返；丢失后同一实例的租约会被误判为跨进程，重启可接管判定失真。
        ...(typeof execution.instanceId === "string" ? { instanceId: execution.instanceId } : {}),
        claimedAt: execution.claimedAt, leaseExpiresAt: execution.leaseExpiresAt,
        ...(typeof execution.clientId === "string" ? { clientId: execution.clientId } : {}),
        ...(typeof execution.executorAvailable === "boolean" ? { executorAvailable: execution.executorAvailable } : {}),
      };
    } else throw new Error("checkpoint.execution 缺少执行权字段");
  }
  if (value.stop !== undefined && (typeof value.stop !== "object" || value.stop === null || Array.isArray(value.stop))) throw new Error("checkpoint.stop 结构损坏");
  if (value.stop && typeof value.stop === "object") {
    const stop = value.stop as { autoresume?: unknown; reason?: unknown; at?: unknown; by?: unknown };
    // ACT: 停止标志决定重启是否允许自动付费，损坏/非 false 的 autoresume 不能静默丢弃后按“未停止”恢复。
    if (stop.autoresume !== false) throw new Error("checkpoint.stop 结构损坏：autoresume 只能为 false");
    checkpoint.stop = {
      autoresume: false,
      reason: typeof stop.reason === "string" ? stop.reason : "userStop",
      at: typeof stop.at === "string" ? stop.at : nowIso(),
      by: stop.by === "user" || stop.by === "preference" || stop.by === "server" ? stop.by : "server",
    };
  }
  if (value.steps !== undefined && (typeof value.steps !== "object" || value.steps === null || Array.isArray(value.steps))) throw new Error("checkpoint.steps 结构损坏");
  if (value.steps && typeof value.steps === "object") {
    for (const [stepId, rawStep] of Object.entries(value.steps as Record<string, unknown>)) {
      if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep) || !stepId) throw new Error("checkpoint.step 结构损坏");
      const step = rawStep as Partial<ProductionStep>;
      if (!(["media", "review", "export", "finalReview", "timeline", "branch", "deliver", "bridge"].includes(step.kind as string)
        && ["pending", "running", "waitingExecutor", "reconcileRequired", "suspended", "done", "failed"].includes(step.status as string))) throw new Error(`checkpoint.step ${stepId} 类型或状态非法`);
      const kind = step.kind as ProductionStepKind;
      const status = step.status as ProductionStepStatus;
      checkpoint.steps[stepId] = {
        stepId,
        kind,
        status,
        staleCount: typeof step.staleCount === "number" ? Math.max(0, step.staleCount) : 0,
        updatedAt: typeof step.updatedAt === "string" ? step.updatedAt : nowIso(),
        ...(typeof step.staleLimit === "number" ? { staleLimit: step.staleLimit } : {}),
        ...(typeof step.opId === "string" ? { opId: step.opId } : {}),
        ...(typeof step.taskId === "string" ? { taskId: step.taskId } : {}),
        ...(typeof step.exportTaskId === "string" ? { exportTaskId: step.exportTaskId } : {}),
        ...(typeof step.slot === "string" ? { slot: step.slot } : {}),
        ...(typeof step.browserBound === "boolean" ? { browserBound: step.browserBound } : {}),
        ...(typeof step.lastProgressAt === "string" ? { lastProgressAt: step.lastProgressAt } : {}),
        ...(typeof step.lastProgressMark === "string" ? { lastProgressMark: step.lastProgressMark } : {}),
        ...(typeof step.lastReason === "string" ? { lastReason: step.lastReason } : {}),
      };
    }
  }
  if (value.lastProgress && typeof value.lastProgress === "object" && typeof (value.lastProgress as { at?: unknown }).at === "string") {
    const lastProgress = value.lastProgress as { at: string; summary?: unknown };
    checkpoint.lastProgress = { at: lastProgress.at, summary: typeof lastProgress.summary === "string" ? lastProgress.summary : "" };
  }
  return checkpoint;
}

/** 阻断记录归一化：kind 非法视为没有阻断（不扩大阻断面），其余字段按最小白名单保留。 */
function normalizeRecoveryBlock(raw: unknown): ProductionRecoveryBlockRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (!productionRecoveryBlockKinds.has(value.kind as ProductionRecoveryBlockKind)) return undefined;
  return {
    kind: value.kind as ProductionRecoveryBlockKind,
    retryable: value.retryable === true,
    at: typeof value.at === "string" ? value.at : nowIso(),
    ...(typeof value.detail === "string" && value.detail ? { detail: value.detail.slice(0, 2000) } : {}),
    ...(typeof value.productionId === "string" && value.productionId ? { productionId: value.productionId } : {}),
  };
}

function normalizeState(raw: unknown, sessionFile: string): { state?: ProductionState; legacy: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("制作状态根结构损坏");
  const value = raw as Record<string, unknown>;
  if (value.productions !== undefined && !Array.isArray(value.productions)) throw new Error("productions 结构损坏");
  if (Array.isArray(value.productions)) {
    if (value.version !== 2) throw new Error(`制作状态版本不受支持：${String(value.version)}`);
    const productions = value.productions.map(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("制作项结构损坏");
      const record = item as ProductionRecord;
      if (typeof record.productionId !== "string" || !record.productionId) throw new Error("制作项缺少 productionId");
      if (!["active", "completed", "archived"].includes(record.status)) throw new Error(`制作项 ${record.productionId} 状态非法`);
      if (record.assets !== undefined && (typeof record.assets !== "object" || record.assets === null || Array.isArray(record.assets))) throw new Error("assets 结构损坏");
      const assets: Record<string, ProductionAsset> = {};
      for (const [key, asset] of Object.entries(record.assets && typeof record.assets === "object" ? record.assets : {})) {
        if (!asset || typeof asset !== "object" || Array.isArray(asset)) throw new Error(`素材 ${key} 结构损坏`);
        const normalized = normalizeAsset({ path: key, ...(asset as unknown as Record<string, unknown>) });
        if (!normalized) throw new Error(`素材 ${key} 字段非法`);
        assets[normalized.path] = normalized;
      }
      canonicalizeAssetAdoption(assets);
      for (const [field, collection] of Object.entries({ operations: record.operations, pendingTasks: record.pendingTasks, reservations: record.reservations, reviewQueue: record.reviewQueue, reviewBudgets: record.reviewBudgets })) {
        if (collection !== undefined && (typeof collection !== "object" || collection === null || Array.isArray(collection))) throw new Error(`${field} 结构损坏`);
      }
      for (const operation of Object.values(record.operations ?? {})) {
        if (!operation || typeof operation.opId !== "string" || !["media", "export"].includes(operation.kind)
          || !["submitted", "succeeded", "failed", "unknown", "canceled"].includes(operation.status)) throw new Error("制作操作字段非法");
      }
      if (record.exports !== undefined && !Array.isArray(record.exports)) throw new Error("exports 结构损坏");
      for (const version of record.exports ?? []) {
        if (!version || typeof version.version !== "number" || typeof version.outputPath !== "string" || typeof version.timelineRevision !== "string"
          || !["exported", "pendingAcceptance", "accepted", "rejected", "stale"].includes(version.status)) throw new Error("导出版本字段非法");
      }
      for (const [taskId, task] of Object.entries(record.pendingTasks ?? {})) {
        if (!task || typeof task.taskId !== "string" || task.taskId !== taskId || typeof task.status !== "string") throw new Error("待对账任务字段非法");
      }
      if (record.gaps !== undefined && (!Array.isArray(record.gaps) || record.gaps.some(gap => !gap || typeof gap.reason !== "string"))) throw new Error("gaps 结构损坏");
      const merged: ProductionRecord = {
        ...emptyProduction(sessionFile, {}),
        ...record,
        status: record.status,
        assets,
        operations: record.operations ?? {},
        exports: record.exports ?? [],
        pendingTasks: record.pendingTasks ?? {},
        gaps: record.gaps ?? [],
      };
      const checkpoint = normalizeCheckpoint(record.checkpoint, merged);
      if (checkpoint) merged.checkpoint = checkpoint;
      else delete merged.checkpoint;
      // ACT: 阻断原因是恢复入口的持久输入，结构非法时按“没有阻断”处理并由下一次恢复重写。
      const recoveryBlock = normalizeRecoveryBlock(record.recoveryBlock);
      if (recoveryBlock) merged.recoveryBlock = recoveryBlock;
      else delete merged.recoveryBlock;
      // ACT: 旧记录缺额度归属时按自身 productionId 补（主稿/历史分支各自独立），后续建支映射会校正分支归属。
      merged.rootProductionId = typeof record.rootProductionId === "string" && record.rootProductionId.trim()
        ? record.rootProductionId.trim()
        : merged.productionId;
      return merged;
    });
    const productionIds = new Set(productions.map(item => item.productionId));
    const branchRoots: Record<string, string> = {};
    if (value.branchRoots !== undefined) {
      if (!value.branchRoots || typeof value.branchRoots !== "object" || Array.isArray(value.branchRoots)) throw new Error("branchRoots 结构损坏");
      for (const [key, root] of Object.entries(value.branchRoots)) {
        // 只保留仍指向在场制作记录的映射，避免恢复已删记录的主稿归属。
        if (typeof root === "string" && productionIds.has(root)) branchRoots[key] = root;
      }
    }
    const branchOwnershipUnknown: Record<string, true> = {};
    if (value.branchOwnershipUnknown !== undefined) {
      if (!value.branchOwnershipUnknown || typeof value.branchOwnershipUnknown !== "object" || Array.isArray(value.branchOwnershipUnknown)) throw new Error("branchOwnershipUnknown 结构损坏");
      for (const key of Object.keys(value.branchOwnershipUnknown)) {
        // 只认显式 true 的键；其余按“没有登记”处理，避免损坏数据扩大阻断面。
        if ((value.branchOwnershipUnknown as Record<string, unknown>)[key] === true) branchOwnershipUnknown[key] = true;
      }
    }
    return {
      legacy: false,
      state: {
        version: 2,
        sessionFile,
        updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : nowIso(),
        ...(typeof value.activeProductionId === "string" ? { activeProductionId: value.activeProductionId } : {}),
        ...(Object.keys(branchRoots).length ? { branchRoots } : {}),
        ...(Object.keys(branchOwnershipUnknown).length ? { branchOwnershipUnknown } : {}),
        ...(value.migratedFrom === 1 ? { migratedFrom: 1 as const, migratedAt: typeof value.migratedAt === "string" ? value.migratedAt : nowIso() } : {}),
        productions,
      },
    };
  }
  if (value.version !== undefined && value.version !== 1) throw new Error(`制作状态版本不受支持：${String(value.version)}`);
  const legacy = migrateLegacyState(value, sessionFile);
  if (!legacy) throw new Error("不是完整受支持的旧版制作状态");
  return { legacy: true, state: legacy };
}

/** 读取制作状态的结果：只有 ENOENT 才是“未创建”，损坏/权限/IO 都是明确阻断。 */
export type ProductionStateInspection =
  | { kind: "ok"; state?: ProductionState; legacy: boolean }
  | { kind: "missing" }
  | { kind: "corrupt"; reason: string }
  | { kind: "unreadable"; reason: string };

function unreadableCode(code: string | undefined) {
  return code === "EACCES" || code === "EPERM" || code === "EIO" || code === "EMFILE" || code === "ENFILE" || code === "EBUSY" || code === "EROFS";
}

/** 读取制作状态但不改名、不写入：调用方必须按 kind 显式处理阻断，不得把损坏折成“没有记录”。 */
export async function inspectProductionState(cwd: string, sessionFile: string): Promise<ProductionStateInspection> {
  let text: string;
  try {
    text = await readFile(statePath(cwd, sessionFile), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", reason: unreadableCode(code) ? `读取制作记录失败：${code}` : `读取制作记录失败：${code ?? (error instanceof Error ? error.message : String(error))}` };
  }
  try {
    const normalized = normalizeState(JSON.parse(text), sessionFile);
    return { kind: "ok", legacy: normalized.legacy, ...(normalized.state && normalized.state.productions.length ? { state: normalized.state } : {}) };
  } catch (error) {
    return { kind: "corrupt", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** 旧版结构只在成功解析后才迁移；迁移内容与迁移标志同一次原子写落盘，写入成功才算完成。 */
export async function migrateProductionStateIfNeeded(cwd: string, sessionFile: string): Promise<boolean> {
  const loaded = await inspectProductionState(cwd, sessionFile);
  if (loaded.kind !== "ok" || !loaded.legacy) return false;
  // updateState 会在同一份写里补 migratedFrom/migratedAt；读失败/损坏仍按阻断抛错。
  await updateState(cwd, sessionFile, () => undefined);
  return true;
}

export async function readProductionState(cwd: string, sessionFile: string): Promise<ProductionState | undefined> {
  const loaded = await inspectProductionState(cwd, sessionFile);
  if (loaded.kind === "ok") return loaded.state;
  if (loaded.kind === "missing") return undefined;
  throw loaded.kind === "corrupt" ? productionStateCorruptError() : productionStateUnreadableError(loaded.reason);
}

/** 读取制作状态供写前判断：损坏/不可读显式阻断，只有 ENOENT 视为未创建。 */
async function readStateOrBlock(cwd: string, sessionFile: string, corruptError?: Error): Promise<ProductionState | undefined> {
  const loaded = await inspectProductionState(cwd, sessionFile);
  if (loaded.kind === "corrupt") throw corruptError ?? productionStateCorruptError();
  if (loaded.kind === "unreadable") throw productionStateUnreadableError(loaded.reason);
  return loaded.kind === "ok" ? loaded.state : undefined;
}

async function updateState<T>(cwd: string, sessionFile: string, mutate: (state: ProductionState) => T | Promise<T>): Promise<T> {
  const key = `${cwd}\u0000${sessionFile}`;
  const previous = stateLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const loaded = await inspectProductionState(cwd, sessionFile);
    // ACT: 普通写入口不再把损坏记录改名隔离后用空记录继续付费/导出；损坏或不可读一律阻断。
    if (loaded.kind === "corrupt") throw productionStateCorruptError();
    if (loaded.kind === "unreadable") throw productionStateUnreadableError(loaded.reason);
    const state = loaded.kind === "ok" && loaded.state
      ? loaded.state
      : { version: 2 as const, sessionFile, updatedAt: nowIso(), productions: [] as ProductionRecord[] };
    // ACT: 旧版成功解析后按原版本迁移；标志与内容同一次原子写落盘，写成功才算迁移完成。
    if (loaded.kind === "ok" && loaded.legacy) {
      state.migratedFrom = 1;
      state.migratedAt = nowIso();
    }
    const result = await mutate(state);
    state.updatedAt = nowIso();
    // ACT: 采用是同槽唯一的当前选择；写入前统一收敛，避免读改写过程中再次落成同槽多个 adopted。
    for (const record of state.productions) canonicalizeAssetAdoption(record.assets);
    // ACT: 每次真实状态变化都同步步骤投影，不再只在 restore 时投影；否则活跑期崩溃后检查点没有步骤，
    // 启动只读预检会判「无可运行步骤」跳过整份制作恢复。已归档/已交付记录不投影，避免复活终态。
    for (const record of state.productions) {
      if (record.status === "archived" || isClosed(record)) continue;
      syncProductionCheckpointSteps(record);
    }
    await mkdir(join(cwd, ".agent/production"), { recursive: true });
    await writeAtomic(statePath(cwd, sessionFile), JSON.stringify(state, null, 2), { mode: 0o600 });
    return result;
  });
  const guard = next.catch(() => undefined);
  stateLocks.set(key, guard);
  try { return await next; }
  finally { if (stateLocks.get(key) === guard) stateLocks.delete(key); }
}

export async function updateProductionState(cwd: string, sessionFile: string, update: (state: ProductionState) => void) {
  await updateState(cwd, sessionFile, state => { update(state); });
}

/** 画布移动后，同步制作归属与恢复目标；已生成的历史素材和导出证据仍保留原始路径。 */
export async function renameProductionCanvasTargets(cwd: string, sessionFile: string, from: string, to: string) {
  const nextPath = (path: string | undefined) => {
    const normalized = normalizeCanvas(path);
    return normalized && (normalized === from || normalized.startsWith(`${from}/`)) ? `${to}${normalized.slice(from.length)}` : undefined;
  };
  const state = await readProductionState(cwd, sessionFile);
  if (!state) return false;
  const matchesRecord = (record: ProductionRecord) => [record.canvasId, record.canvasPath, record.checkpoint?.target?.canvasId,
    record.checkpoint?.target?.canvasPath].some(path => nextPath(path));
  const matchesKey = (key: string) => Boolean(nextPath(key.split("\u0000")[0]));
  if (!state.productions.some(matchesRecord) && !Object.keys(state.branchRoots ?? {}).some(matchesKey)
    && !Object.keys(state.branchOwnershipUnknown ?? {}).some(matchesKey)) return false;
  await updateState(cwd, sessionFile, current => {
    const renameKeys = <T>(entries: Record<string, T> | undefined) => {
      if (!entries) return;
      for (const [key, value] of Object.entries(entries)) {
        const [path, branchId] = key.split("\u0000");
        const next = nextPath(path);
        if (!next) continue;
        const targetKey = recordKey(next, branchId);
        if (Object.hasOwn(entries, targetKey) && entries[targetKey] !== value) throw Object.assign(new Error("制作分支归属冲突，无法同步画布改名"), { status: 409 });
        entries[targetKey] = value;
        delete entries[key];
      }
    };
    for (const record of current.productions) {
      const id = nextPath(record.canvasId);
      const path = nextPath(record.canvasPath);
      if (id) {
        record.canvasId = id;
        record.targetKey = `${sessionFile}\u0000${recordKey(id, record.branchId)}`;
      }
      if (path) record.canvasPath = path;
      const target = record.checkpoint?.target;
      if (target) {
        const targetId = nextPath(target.canvasId);
        const targetPath = nextPath(target.canvasPath);
        if (targetId) target.canvasId = targetId;
        if (targetPath) target.canvasPath = targetPath;
      }
    }
    renameKeys(current.branchRoots);
    renameKeys(current.branchOwnershipUnknown);
  });
  return true;
}

export type VideoSettingsPersistResult = { revision: number; applied: boolean; authoritative?: VideoSettings };

type VersionedRunControl = AgentRunControl & { videoSettingsRevision?: number };

/** 控制视图上的视频设置版本；旧控制对象缺省表示尚未进入版本化写入。 */
function controlVideoSettingsRevision(control: AgentRunControl | undefined) {
  return (control as VersionedRunControl | undefined)?.videoSettingsRevision;
}

/**
 * 运行中补充消息携带新视频设置时，同步到当前制作记录，供后续生成和继续/恢复使用。
 * 只更新已有记录；普通聊天没有制作记录时不创建空记录。
 * ACT: 每次写入带单调版本：未显式传 revision 时在当前记录版本上 +1；
 * 显式传 revision 时只有不低于当前记录版本才写入，陈旧快照返回权威值且不覆盖。
 */
export async function persistRunVideoSettings(
  cwd: string,
  sessionFile: string,
  control: AgentRunControl,
  videoSettings: VideoSettings,
  options: { revision?: number } = {},
): Promise<VideoSettingsPersistResult> {
  const settings = normalizeVideoSettings(videoSettings);
  const existing = await readProductionState(cwd, sessionFile).catch(() => undefined);
  if (!existing?.productions.length) return { revision: options.revision ?? 0, applied: false };
  return updateState(cwd, sessionFile, state => {
    const { videoSettings: _videoSettings, videoSettingsRevision: _videoSettingsRevision, ...controlScope } = scopeFromControl(control);
    const record = resolveProduction(state, sessionFile, controlScope, false);
    if (!record) return { revision: options.revision ?? 0, applied: false };
    const currentRevision = record.videoSettingsRevision ?? 0;
    if (options.revision !== undefined && options.revision < currentRevision) {
      return {
        revision: currentRevision,
        applied: false,
        ...(record.videoSettings ? { authoritative: record.videoSettings } : {}),
      };
    }
    const revision = options.revision === undefined ? currentRevision + 1 : Math.max(currentRevision, options.revision);
    record.videoSettings = settings;
    record.videoSettingsRevision = revision;
    record.updatedAt = nowIso();
    return { revision, applied: true, authoritative: settings };
  });
}

function scopeFromControl(control: AgentRunControl | undefined): ProductionScope {
  if (!control) return {};
  const videoSettingsRevision = controlVideoSettingsRevision(control);
  return {
    goal: control.goal,
    ...(normalizeCanvas(control.canvasId) ? { canvasId: control.canvasId } : {}),
    ...(control.branchId?.trim() ? { branchId: control.branchId } : {}),
    ...(control.preferenceRevision !== undefined ? { preferenceVersion: control.preferenceRevision } : {}),
    ...(control.videoSettings ? { videoSettings: control.videoSettings } : {}),
    ...(control.videoSettings && videoSettingsRevision !== undefined ? { videoSettingsRevision } : {}),
  };
}

function resolveScope(sessionFile: string, explicit?: ProductionScope): ProductionScope {
  const control = sessionFile === workspaceProductionKey ? undefined : getAgentRunControlBySessionId(sessionFile);
  return { ...scopeFromControl(control), ...(explicit ?? {}) };
}

function productionForWrite(state: ProductionState, sessionFile: string, scope: ProductionScope) {
  return resolveProduction(state, sessionFile, scope, true)!;
}

/**
 * 备选分支建支时登记额度归属：同一主稿（rootProductionId）下的分支记录共享 30 次制作级额度。
 * 只登记映射并同步已存在的分支记录，不创建/结算任何制作记录。
 * ACT: 入参 mainCanvasPath 必须是“消费侧 scope.canvasId 的同一来源”（会话绑定主画布），
 * 键统一经 alternativeBranchRootKey 派生；root 必须已存在，否则明确返回 false（调用方不得发布可执行 manifest）。
 */
export async function registerAlternativeBranchRoot(cwd: string, sessionFile: string, input: { mainCanvasPath: string; branchId: string; rootProductionId: string }) {
  const branchId = input.branchId.trim();
  const mainCanvasPath = normalizeCanvas(input.mainCanvasPath);
  const rootProductionId = input.rootProductionId.trim();
  if (!branchId || !mainCanvasPath || !rootProductionId) return false;
  const key = alternativeBranchRootKey(mainCanvasPath, branchId);
  return updateState(cwd, sessionFile, state => {
    if (!state.productions.some(item => item.productionId === rootProductionId)) return false;
    state.branchRoots ??= {};
    state.branchRoots[key] = rootProductionId;
    // 补登记成功后清除“历史归属不明”标记（含历史清单遗留的空画布兜底键）：同键两侧同源，不留下旧闸门。
    if (state.branchOwnershipUnknown) {
      delete state.branchOwnershipUnknown[key];
      delete state.branchOwnershipUnknown[alternativeBranchRootKey("", branchId)];
      if (!Object.keys(state.branchOwnershipUnknown).length) delete state.branchOwnershipUnknown;
    }
    for (const record of state.productions) {
      if ((record.branchId ?? "").trim() !== branchId) continue;
      // 消费侧 canvasId 来自会话绑定主画布；分支记录落盘时也用它，登记/同步必须按同一键。
      if (normalizeCanvas(record.canvasId) !== mainCanvasPath) continue;
      record.rootProductionId = rootProductionId;
    }
    return true;
  });
}

/** ACT: 历史无法确定归属的分支标记为只读/待核对；付费生成入口据此拒绝（不自动扣任何主稿）。 */
export async function markAlternativeBranchOwnershipUnknown(cwd: string, sessionFile: string, input: { mainCanvasPath: string; branchId: string }) {
  const branchId = input.branchId.trim();
  // 允许空主画布键兜底（历史清单没有主画布路径时仍能标记只读，付费闸门同键识别）。
  const mainCanvasPath = normalizeCanvas(input.mainCanvasPath) ?? "";
  if (!branchId) return false;
  const key = alternativeBranchRootKey(mainCanvasPath, branchId);
  return updateState(cwd, sessionFile, state => {
    // 已登记到明确主稿的分支不再降级为未知；只有缺失/无效映射才标记。
    if (state.branchRoots?.[alternativeBranchRootKey(mainCanvasPath || "", branchId)] || branchRootForScope(state, { canvasId: mainCanvasPath, branchId })) return false;
    state.branchOwnershipUnknown ??= {};
    state.branchOwnershipUnknown[key] = true;
    return true;
  });
}

/**
 * ACT: 建支前确保会话有一份可用的主制作记录（与首条消息/继续制作同一 productionState 建记录入口），
 * 返回其 productionId。显式按会话绑定主画布匹配，不读 activeProductionId，也不猜“最新主稿”。
 */
/**
 * ACT: 建支前解析/创建“可引用的主稿 root”，与普通生成写路径分离：
 * - 优先用本次 run/obligation 显式传入的 productionId（必须存在且是主稿记录）；
 * - 否则按会话绑定主画布精确找同一画布、未收尾/未归档的主稿记录；
 * - 已收尾/归档主稿不复用（也不归档它）：显式传入时报错待核对，自动匹配时跳过并新建 root；
 * - 只有确实没有可用主记录时才新建；canvasId 缺失直接报错，不猜分支画布/不走 resolveProduction 的归档逻辑。
 */
export async function ensureMainProductionRecord(cwd: string, sessionFile: string, input: { canvasId?: string; productionId?: string; goal?: string }) {
  const canvasId = normalizeCanvas(input.canvasId);
  const explicitProductionId = input.productionId?.trim();
  return updateState(cwd, sessionFile, state => {
    const scope: ProductionScope = {
      ...(input.goal ? { goal: input.goal } : {}),
      ...(canvasId ? { canvasId: input.canvasId } : {}),
    };
    if (explicitProductionId) {
      const exact = state.productions.find(item => item.productionId === explicitProductionId);
      if (!exact) throw Object.assign(new Error(`本次 run 指定的主制作记录不存在：${explicitProductionId}；已拒绝建支归属，请按原制作记录核对`), { status: 404, code: "AGENT_PRODUCTION_NOT_FOUND", data: { productionId: explicitProductionId } });
      const closedRootError = (record: { productionId: string; status?: string }) => Object.assign(new Error(`本次 run 指定的制作记录 ${record.productionId} 已收尾/归档（status=${record.status ?? "closed"}），不能作为建支主稿 root；已拒绝建支归属，请按原制作记录核对或开启新制作`), {
        status: 409,
        code: "AGENT_PRODUCTION_ROOT_CLOSED",
        data: { productionId: record.productionId, status: record.status ?? null },
      });
      // 显式 productionId 若是备选分支记录，root 用它的 rootProductionId（同一次 run 的显式归属链），
      // 但仍必须是存在的主稿记录；不能把分支记录本身当 root。
      if (exact.branchId?.trim()) {
        const rootId = (exact.rootProductionId || "").trim();
        if (exact.status === "archived" || isClosed(exact)) throw closedRootError(exact);
        const rootRecord = rootId ? state.productions.find(item => item.productionId === rootId && !item.branchId?.trim()) : undefined;
        if (!rootRecord) throw Object.assign(new Error(`本次 run 指定的制作记录是备选分支（${exact.productionId}），但其主稿 root 不存在（rootProductionId=${rootId || "缺失"}）；已拒绝建支归属`), { status: 409, code: "AGENT_PRODUCTION_ROOT_NOT_MAIN", data: { productionId: explicitProductionId, branchId: exact.branchId, rootProductionId: rootId || null } });
        if (rootRecord.status === "archived" || isClosed(rootRecord)) throw closedRootError(rootRecord);
        fillProductionGoal(rootRecord, input.goal);
        applyRootProductionId(state, rootRecord, scope);
        return rootRecord.productionId;
      }
      if (exact.status === "archived" || isClosed(exact)) throw closedRootError(exact);
      fillProductionGoal(exact, input.goal);
      applyRootProductionId(state, exact, scope);
      return exact.productionId;
    }
    if (!canvasId) {
      throw Object.assign(new Error("无法确定会话绑定主画布，拒绝猜测建支主稿归属；请先为会话绑定主画布后重试"), { status: 409, code: "AGENT_PRODUCTION_CANVAS_BINDING_REQUIRED" });
    }
    const candidates = state.productions
      .filter(record => record.status !== "archived" && !isClosed(record) && !record.branchId?.trim() && normalizeCanvas(record.canvasId) === canvasId)
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    // ACT: 同画布只有一份可复用主稿才允许复用；存在多份时不得按时间猜——
    // 必须由 run/操作上下文显式指定 productionId（由调用方传入），否则返回歧义错误让用户选择。
    if (candidates.length > 1) {
      throw Object.assign(new Error(`同画布存在 ${candidates.length} 份可复用主稿（${candidates.map(record => `${record.productionId}@${record.startedAt}`).join("、")}），无法安全确定建支 root；已拒绝建支归属，请显式指定 productionId 后重试`), {
        status: 409,
        code: "AGENT_PRODUCTION_ROOT_AMBIGUOUS",
        data: {
          canvasId,
          candidates: candidates.map(record => ({ productionId: record.productionId, startedAt: record.startedAt, goal: record.goal ?? null })),
        },
      });
    }
    const main = candidates[0];
    if (main) {
      // ACT：唯一未收尾主稿直接复用；已收尾/归档主稿不复用也不归档（上面的过滤保证）。
      fillProductionGoal(main, input.goal);
      applyRootProductionId(state, main, scope);
      return main.productionId;
    }
    // 没有主记录：只创建一个可引用 root，不改 activeProductionId、不归档任何既有记录。
    const record = emptyProduction(sessionFile, scope);
    state.productions.push(record);
    if (state.productions.length > productionLimit) {
      const archived = state.productions.filter(item => item.status === "archived").sort((left, right) => left.startedAt.localeCompare(right.startedAt));
      const overflow = state.productions.length - productionLimit;
      for (const stale of archived.slice(0, Math.max(0, overflow))) {
        state.productions = state.productions.filter(item => item !== stale);
      }
    }
    return record.productionId;
  });
}

/** 精确制作身份：始终来自会话记录/显式操作归属，禁止用 activeProductionId 兜底。 */
export type ProductionIdentity = {
  productionId: string;
  rootProductionId: string;
  branchId?: string;
  canvasId?: string;
};

function productionIdentityOf(state: ProductionState, scope: ProductionScope): ProductionIdentity | undefined {
  // 显式 productionId 优先（导出重试/结算补写/任务行归属）。
  if (scope.productionId) {
    const exact = state.productions.find(item => item.productionId === scope.productionId);
    if (!exact) return undefined;
    return {
      productionId: exact.productionId,
      rootProductionId: productionRootId(exact),
      ...(exact.branchId ? { branchId: exact.branchId } : {}),
      ...(normalizeCanvas(exact.canvasId) ? { canvasId: normalizeCanvas(exact.canvasId) } : {}),
    };
  }
  const canvasId = normalizeCanvas(scope.canvasId);
  const branchId = scope.branchId?.trim();
  // ACT: 没有显式画布/分支时无法证明“当前轮制作”，返回 undefined 由调用方按原订单核对，
  // 绝不读 activeProductionId（它只服务 UI 默认展示）。
  if (!canvasId && !branchId) return undefined;
  const matched = state.productions
    .filter(record => scopeMatches(record, scope))
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
  if (!matched) return undefined;
  return {
    productionId: matched.productionId,
    rootProductionId: productionRootId(matched),
    ...(matched.branchId ? { branchId: matched.branchId } : {}),
    ...(normalizeCanvas(matched.canvasId) ? { canvasId: normalizeCanvas(matched.canvasId) } : {}),
  };
}

/** 读取当前轮制作的精确身份（不读 activeProductionId）；记录尚未创建时返回 undefined。 */
export async function readProductionIdentity(cwd: string, sessionFile: string, scope?: ProductionScope): Promise<ProductionIdentity | undefined> {
  const state = await readStateOrBlock(cwd, sessionFile).catch(() => undefined);
  if (!state) return undefined;
  return productionIdentityOf(state, { ...scopeFromControl(sessionFile === workspaceProductionKey ? undefined : getAgentRunControlBySessionId(sessionFile)), ...(scope ?? {}) });
}

/**
 * ACT: 按明确 productionId 跨制作记录文件定位制作记录。
 * 子会话/离线消费者传入的是子 sessionFile，而额度/归属记录写在根会话文件里；只有定位到根记录，
 * 结算/重试/闸门才能沿用同一 canvasId/branchId/rootProductionId，不再按子会话或 active 猜。
 */
export async function locateProductionRecord(cwd: string, productionId: string, preferredSessionFile?: string) {
  const id = productionId.trim();
  if (!id) return undefined;
  const pick = (state: ProductionState, sessionFile: string) => {
    const record = state.productions.find(item => item.productionId === id);
    return record ? { record, sessionFile } : undefined;
  };
  if (preferredSessionFile && preferredSessionFile !== workspaceProductionKey) {
    const preferred = await inspectProductionState(cwd, preferredSessionFile).catch(() => undefined);
    if (preferred?.kind === "ok" && preferred.state) {
      const local = pick(preferred.state, preferredSessionFile);
      if (local) return local;
    }
  }
  const recordFiles = await productionRecordFileNames(cwd);
  for (const name of [...(recordFiles ?? [])].sort()) {
    const sessionFile = name.replace(/\.json$/, "");
    if (preferredSessionFile && name === `${basename(preferredSessionFile)}.json`) continue;
    const other = await inspectProductionState(cwd, sessionFile);
    if (other.kind !== "ok" || !other.state) continue;
    const located = pick(other.state, sessionFile);
    if (located) return located;
  }
  return undefined;
}

/**
 * ACT: 缓存命中时在当前制作记录里做幂等候选关联（不新建任务行、不扣生成额度）。
 * 用 sync 模式复用现有 registerProductionAsset：同路径已登记则直接复用，新登记只补候选与参考证据，
 * 不取代同槽其他候选；跨分支/跨制作/跨会话命中时采用门仍能按路径找到候选。
 * ACT：首次采用缓存内容仍占内容版本名额（同 hash 复用不占）；超限或读不到真实内容 hash
 * 时拒绝关联（409 + gap，零登记、零计费），不能成为无限“零版本”旁路。
 */
export async function linkCachedMediaCandidate(cwd: string, sessionFile: string, input: {
  productionId: string;
  branchId?: string;
  canvasPath?: string;
  path: string;
  mediaType: ProductionAssetMediaType;
  origin?: ProductionOrigin;
  taskId?: string;
  request?: MediaGenerationRequest;
}) {
  const fields = input.request ? taskRequestFields(input.request) : {};
  return registerProductionAsset(cwd, sessionFile, {
    productionId: input.productionId,
    path: input.path,
    mediaType: input.mediaType,
    origin: input.origin ?? "tool",
    mode: "sync",
    // ACT：缓存关联不新增付费审查/不重复计费；内容版本名额在 registerProductionAsset 内按同一把锁裁决。
    cacheAssociated: true,
    outputIndex: 0,
    ...(input.branchId ? { branchId: input.branchId } : {}),
    ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...fields,
  });
}

function findActiveProduction(state: ProductionState, scope: ProductionScope) {
  const matched = state.productions.filter(record => scopeMatches(record, scope)).sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  if (matched[0]) return matched[0];
  // ACT: 明确指定制作/画布/分支时不得回落到别的记录，避免把其他制作当成当前进度。
  if (scope.productionId?.trim() || normalizeCanvas(scope.canvasId) || scope.branchId?.trim()) return undefined;
  return state.productions.find(record => record.productionId === state.activeProductionId && record.status !== "archived");
}

function gapId(reason: string, slot?: string, taskId?: string) {
  return createHash("sha256").update(`${reason}\u0000${slot ?? ""}\u0000${taskId ?? ""}`).digest("hex").slice(0, 16);
}

function recordGap(record: ProductionRecord, input: { reason: string; slot?: string; taskId?: string; detail?: string }) {
  const id = gapId(input.reason, input.slot, input.taskId);
  const existing = record.gaps.find(gap => gap.id === id);
  const at = nowIso();
  if (existing) {
    existing.detail = input.detail ?? existing.detail;
    existing.createdAt = existing.createdAt || at;
    // ACT: 同一 gap 再次出现说明问题复发，重新打开；解除只按明确的接回/补登动作发生。
    if (existing.resolvedAt) {
      delete existing.resolvedAt;
      delete existing.resolution;
    }
    return existing;
  }
  const gap: ProductionGap = { id, reason: input.reason, createdAt: at, ...(input.slot ? { slot: input.slot } : {}), ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.detail ? { detail: input.detail } : {}) };
  record.gaps.push(gap);
  if (record.gaps.length > 100) record.gaps = record.gaps.slice(-100);
  return gap;
}

/**
 * ACT: 接回/补登成功后解除对应 gap（保留可追溯记录，交付清单只列未解除项）；幂等。
 * 按 reason + taskId(+slot) 匹配：历史 gap 的 slot 可能来自缺失/不同的操作身份，不能因 slot 漂移就解不掉。
 */
function resolveGap(record: ProductionRecord, input: { reason: string; slot?: string; taskId?: string; resolution?: string }) {
  // ACT: 先按 reason+taskId+slot 精确匹配；slot 漂移（缺失/换操作身份）时再退到 reason+taskId 一次，
  // taskId 仍作为约束，不能误解除其它任务的同类 gap。
  const candidates = record.gaps.filter(gap => gap.reason === input.reason
    && (input.taskId === undefined || gap.taskId === input.taskId));
  let matched = input.slot === undefined ? candidates : candidates.filter(gap => gap.slot === input.slot);
  if (!matched.length && input.slot !== undefined) matched = candidates;
  const at = nowIso();
  for (const gap of matched) {
    if (gap.resolvedAt) continue;
    gap.resolvedAt = at;
    gap.resolution = input.resolution ?? "已按原订单接回/补登记";
  }
  return matched[0];
}

function activeGaps(record: ProductionRecord) {
  return record.gaps.filter(gap => {
    if (gap.resolvedAt) return false;
    // ACT: 旧数据里人工确认无产物后仍留有未写 resolvedAt 的 mediaTaskUnknown；
    // 对应 pendingTasks 已结清为 failed/succeeded/canceled 时不能再当成当前阻断（原始记录仍保留）。
    if (gap.reason === "mediaTaskUnknown" && gap.taskId) {
      const settlement = record.pendingTasks[gap.taskId];
      if (settlement && settlement.status !== "unknown" && settlement.status !== "reconcileRequired") return false;
    }
    return true;
  });
}

/**
 * ACT: 导出源证据重新绑定为 frozen 后，解除同一 exportTaskId 的“证据类”gap（幂等）。
 * 只看 reason 前缀 sourceEvidence* 外加 sourceChangedDuringExport，并限定 taskId=exportTaskId，
 * 不会误解除其它导出/其它制作的问题；resolved 记录保留可追溯。
 */
function resolveSourceEvidenceGaps(record: ProductionRecord, exportTaskId: string | undefined, resolution: string) {
  if (!exportTaskId) return;
  for (const reason of ["sourceEvidenceMissing", "sourceEvidenceCorrupt", "sourceEvidenceUnreadable", "sourceEvidenceLegacy", "sourceEvidenceUnverified", "sourceChangedDuringExport"]) {
    resolveGap(record, { reason, taskId: exportTaskId, resolution });
  }
}

export function mediaRequestReferences(request: MediaGenerationRequest): ProductionReference[] {
  const references: ProductionReference[] = [];
  const input = request as MediaGenerationRequest & {
    firstFrame?: { path?: unknown };
    lastFrame?: { path?: unknown };
  };
  for (const image of request.images ?? []) {
    if (typeof image?.path === "string") references.push({ kind: "image", path: image.path });
  }
  for (const order of request.referenceOrder ?? []) {
    if (order.type !== "image" || typeof order.subjectId !== "string" || !order.subjectId) continue;
    const target = references.find(reference => reference.kind === "image" && reference.path === request.images?.[order.index]?.path);
    if (target) target.subjectId = order.subjectId;
  }
  for (const video of request.videos ?? []) {
    if (typeof video?.path === "string") references.push({ kind: "video", path: video.path });
  }
  for (const audio of request.audios ?? []) {
    if (typeof audio?.path === "string") references.push({ kind: "audio", path: audio.path });
  }
  if (typeof input.firstFrame?.path === "string") references.push({ kind: "firstFrame", path: input.firstFrame.path });
  if (typeof input.lastFrame?.path === "string") references.push({ kind: "lastFrame", path: input.lastFrame.path });
  return references;
}

function stableMediaRequest(request: MediaGenerationRequest) {
  const stable = { ...request } as Record<string, unknown>;
  delete stable.unattendedRunId;
  delete stable.unattendedControlRevision;
  delete stable.productAuthorizationRunId;
  delete stable.productAuthorizationControlRevision;
  // ACT: 槽锚是服务端派生的内部身份（由 purpose/引用/主体等已参与身份的内容决定），
  // 只随任务快照保存用于跨重生成复用槽，不参与幂等键计算。
  delete stable.qualitySlotKey;
  // 目标节点提交时的版本基线只用于晚到结果核对，不改变生成内容或幂等身份。
  delete stable.targetBaseline;
  // 素材来源节点身份只用于落点归属，不改变生成内容与操作身份。
  delete stable.referenceSources;
  // ACT: 生成策略（已验证经验 revision/实际注入正文）是真实提交内容的一部分，必须参与操作身份；
  // 否则改策略后会命中旧的成功缓存/旧操作。授权代次仍然从身份里剔除，不能恢复“授权字段进键”的旧问题。
  return stable;
}

/** 实际请求快照 hash：内容相同（忽略授权代次与本地经验注入）即视为同一次操作。 */
export function mediaRequestHash(request: MediaGenerationRequest) {
  return createHash("sha256").update(stableStringify(stableMediaRequest(request))).digest("hex");
}

/**
 * ACT: 服务端计算的请求内容版本 = 规范化请求 + 引用素材真实内容 hash。
 * - 只由服务端计算：客户端传的 hash/字段不参与免额（内容版本本身不来自请求参数）；
 * - 引用路径统一换算成工作区相对路径并按内容 hash 登记，参考图被替换后内容版本自动变化；
 * - 任一引用无法读取时返回 undefined（保守：不享受缓存/内容版本免额，按新内容正常取额）。
 * 工具、节点批次、重试、批量入口共用本函数，保证“预留/查询/提交核对”同源。
 */
export async function mediaRequestContentVersion(cwd: string, mediaType: "image" | "video" | "audio" | string, request: MediaGenerationRequest): Promise<string | undefined> {
  const references: { kind: string; path: string; subjectId?: string; hash: string }[] = [];
  for (const reference of mediaRequestReferences(request)) {
    const relative = workspaceMediaAssetPath(cwd, reference.path);
    if (!relative) return undefined;
    const hash = await fileContentHash(resolve(cwd, relative)).catch(() => undefined);
    if (!hash) return undefined;
    references.push({ kind: reference.kind, path: relative, ...(reference.subjectId ? { subjectId: reference.subjectId } : {}), hash });
  }
  references.sort((left, right) => `${left.kind}\u0000${left.path}\u0000${left.subjectId ?? ""}`.localeCompare(`${right.kind}\u0000${right.path}\u0000${right.subjectId ?? ""}`));
  return createHash("sha256").update(stableStringify({ mediaType, request: stableMediaRequest(request), references })).digest("hex");
}

/**
 * 时间轴采用门与导出预检共用的路径归一化：统一分隔符、去掉 ./、折叠重复 /、按平台收敛大小写。
 * ACT: 只做词法归一化（工作区相对路径）；越界判定由 workspaceMediaAssetPath 负责。
 */
export function normalizeMediaAssetPath(path: string) {
  const stack: string[] = [];
  let escaped = false;
  for (const part of path.trim().replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length) stack.pop();
      else escaped = true;
      continue;
    }
    stack.push(part);
  }
  const normalized = `${escaped ? "../" : ""}${stack.join("/")}`;
  return process.platform === "win32" || process.platform === "darwin" ? normalized.toLowerCase() : normalized;
}

/** 收敛为工作区相对路径；绝对路径按工作区守卫换算，越界/非法路径返回 undefined。 */
export function workspaceMediaAssetPath(cwd: string, path: string) {
  const trimmed = path.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed) || /^[a-z]:[\\/]/i.test(trimmed)) {
    const value = relative(resolve(cwd), resolve(trimmed)).replaceAll("\\", "/");
    if (!value || value.startsWith("..") || isAbsolute(value)) return undefined;
    return normalizeMediaAssetPath(value);
  }
  const normalized = normalizeMediaAssetPath(trimmed);
  if (!normalized || normalized.startsWith("..") || normalized.startsWith("/")) return undefined;
  return normalized;
}

/**
 * 落盘用的工作区相对路径：与 workspaceMediaAssetPath 同样换算绝对路径/去掉 ./，但保留原大小写。
 * ACT: 落盘 key 必须保留真实文件名大小写（macOS/Windows 大小写不敏感比较由 workspaceMediaAssetPath 负责），
 * 否则登记后的路径会与供应商返回的真实产物路径大小写不一致。
 */
function canonicalMediaAssetPath(cwd: string, path: string) {
  const trimmed = path.trim();
  if (!trimmed) return "";
  let value = trimmed;
  if (isAbsolute(trimmed) || /^[a-z]:[\\/]/i.test(trimmed)) {
    const relativePath = relative(resolve(cwd), resolve(trimmed)).replaceAll("\\", "/");
    if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) return "";
    value = relativePath;
  }
  const stack: string[] = [];
  let escaped = false;
  for (const part of value.replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length) stack.pop();
      else escaped = true;
      continue;
    }
    stack.push(part);
  }
  return escaped ? "" : stack.join("/");
}

/**
 * 明显属于工作区生成输出、但制作记录里查不到的引用：不能静默放行。
 * ACT: 除固定生成目录外，把“制作记录里出现过的产物目录”（自定义 outputDirectory、assets/<nodeId> 节点产出目录）
 * 也算生成目录；用户自己的素材目录（如 assets/upload、assets/chat）只要没有被登记为产物就不会误伤。
 */
export function isGeneratedMediaAssetPath(path: string, generatedDirectories: string[] = []) {
  const normalized = normalizeMediaAssetPath(path);
  if (normalized.startsWith("assets/generated/") || normalized.startsWith("assets/timeline/") || normalized.startsWith(".agent/production/")) return true;
  return generatedDirectories.some(directory => {
    const normalizedDirectory = normalizeMediaAssetPath(directory);
    return Boolean(normalizedDirectory) && normalized.startsWith(`${normalizedDirectory}/`);
  });
}

/**
 * 记录候选的真实文件内容 hash（与独立审查同一算法）。
 * ACT: 首次真实计算（大文件流式），之后按 path+size+mtime/ctime 命中缓存；文件不存在时返回 undefined
 * （登记阶段缺文件由后续导出闸门/文件缺失 gap 处理，不在这里伪造成“无内容”）。
 */
async function assetContentHashOf(cwd: string, assetPath: string) {
  if (!(await fileExists(cwd, assetPath))) return undefined;
  return fileContentHash(resolve(cwd, assetPath)).catch(() => undefined);
}

export type MediaSlotIdentityInput = {
  branchId?: string;
  shotId?: string;
  targetNodeId?: string;
  purpose?: string;
  mediaType: ProductionAssetMediaType;
  outputIndex?: number;
  providerId?: string;
  modelId?: string;
  references?: ProductionReference[];
  subjectIds?: string[];
  assetId?: string;
  characterId?: string;
  view?: "front" | "side" | "back";
  /** 视频请求的首帧/尾帧条件；同 shot/purpose 的首尾帧不能互相覆盖。 */
  frameRole?: "firstFrame" | "lastFrame";
  /** 服务端在提交前算好并持久到请求快照的稳定锚；存在时优先使用。 */
  assetKey?: string;
  /**
   * 真实素材身份（如既有音频的归一化路径 hash）：同一 shot 的配音/音效/多段字幕是不同素材，
   * 必须各自独立成槽；只有同身份同槽的新版本才允许取代旧版本。
   */
  materialKey?: string;
};

/**
 * 稳定槽锚（不含 Prompt 正文与产物路径）：branch/purpose/provider/model/mediaType/引用素材/角色主体/首尾帧。
 * ACT: 无 shotId/targetNodeId 的受支持入口（characterMaster/asset）重生成必须落在同一槽，
 * 否则轮次不累计、10 轮上限永不触发，失败槽还会永久阻断导出。
 */
export function mediaSlotAnchorKey(input: MediaSlotIdentityInput) {
  const references = [...(input.references ?? [])]
    .map(reference => `${reference.kind}:${normalizeMediaAssetPath(reference.path)}:${reference.subjectId ?? ""}`)
    .sort();
  const subjectIds = [...new Set((input.subjectIds ?? []).map(item => item.trim()).filter(Boolean))].sort();
  return createHash("sha256").update(stableStringify({
    shotId: input.shotId?.trim() ?? "",
    targetNodeId: input.targetNodeId?.trim() ?? "",
    purpose: input.purpose?.trim() || "asset",
    mediaType: input.mediaType,
    providerId: input.providerId ?? "",
    modelId: input.modelId ?? "",
    references,
    subjectIds,
    // ACT: 角色母版的身份只由 characterId + view 决定；换 assetId 不能另开槽绕过 10 次额度。
    assetId: input.characterId?.trim() ? "" : input.assetId?.trim() ?? "",
    characterId: input.characterId?.trim() ?? "",
    view: input.view ?? "",
    frameRole: input.frameRole ?? "",
  })).digest("hex").slice(0, 16);
}

/**
 * 稳定素材身份：branchId | shotId/targetNodeId/稳定槽锚 | purpose | mediaType | outputIndex | 首尾帧。
 * ACT: 同一 shot 的首帧图、视频、字幕、不同分支、多产出请求必须各自独立成槽；后到产物不能覆盖别的槽。
 * ACT: targetNodeId / materialKey 是产出位与真实素材身份，参与槽身份但不改变前 5 段（shot 段保持 shotId），
 * 这样同 shot 的关键帧（不同画布输出节点）与既有音频（不同文件）各自独立成槽，重生成仍可累计版本。
 */
export function mediaAssetSlot(input: MediaSlotIdentityInput & { path?: string; taskId?: string }) {
  const branch = input.branchId?.trim() ?? "";
  const anchor = input.assetKey?.trim() || mediaSlotAnchorKey(input);
  const identified = Boolean(input.purpose?.trim() || input.providerId || input.modelId || input.references?.length || input.subjectIds?.length || input.frameRole);
  const fallback = identified ? `asset:${anchor}` : input.path ? `asset:${qualityAssetId(input.path)}` : input.taskId ? `task:${input.taskId}` : "asset";
  const shot = input.shotId?.trim() || input.targetNodeId?.trim() || fallback;
  return [
    branch, shot, input.purpose?.trim() || "asset", input.mediaType, String(input.outputIndex ?? 0), ...(input.frameRole ? [input.frameRole] : []),
    ...(input.targetNodeId?.trim() ? [`node:${input.targetNodeId.trim()}`] : []),
    ...(input.materialKey?.trim() ? [`material:${input.materialKey.trim()}`] : []),
  ].join("|");
}

/** 从真实请求提取角色/主体标识（referenceOrder subjectId + ImagePlan/ShotIR subject id）。 */
export function mediaRequestSubjectIds(request: MediaGenerationRequest) {
  const ids = new Set<string>();
  for (const reference of request.referenceOrder ?? []) {
    if (reference.type !== "text" && "subjectId" in reference && typeof reference.subjectId === "string" && reference.subjectId.trim()) ids.add(reference.subjectId.trim());
  }
  const plan = (request as unknown as { imagePlan?: { subject?: { id?: unknown; attributes?: { key?: unknown; value?: unknown }[] }[] }; shotPlan?: { subject?: unknown } }).imagePlan;
  for (const subject of plan?.subject ?? []) {
    if (typeof subject?.id === "string" && subject.id.trim()) ids.add(subject.id.trim());
    for (const attribute of subject?.attributes ?? []) {
      if (attribute?.key === "characterId" && typeof attribute.value === "string" && attribute.value.trim()) ids.add(attribute.value.trim());
    }
  }
  // ACT: 帧模式下 referenceOrder 只有 firstFrame/lastFrame，主体仍由内部 subjectIds 快照声明。
  const declared = (request as MediaGenerationRequest & { subjectIds?: unknown }).subjectIds;
  if (Array.isArray(declared)) for (const value of declared) if (typeof value === "string" && value.trim()) ids.add(value.trim());
  return [...ids];
}

/** 视频请求的首尾帧条件；同 shot 的首帧/尾帧候选不能进同一个槽。 */
export function mediaRequestFrameRole(request: MediaGenerationRequest): "firstFrame" | "lastFrame" | undefined {
  if (request.firstFrame) return "firstFrame";
  if (request.lastFrame) return "lastFrame";
  return undefined;
}

function assetSlotIdentity(asset: ProductionAsset): MediaSlotIdentityInput {
  return {
    shotId: asset.shotId,
    targetNodeId: asset.targetNodeId,
    purpose: asset.purpose,
    mediaType: asset.mediaType,
    outputIndex: asset.outputIndex,
    providerId: asset.providerId,
    modelId: asset.modelId,
    references: asset.references,
    subjectIds: asset.subjectIds,
    assetId: asset.assetId,
    characterId: asset.characterId,
    view: asset.view,
    frameRole: asset.frameRole,
  };
}

/** 旧记录按路径兜底的槽能否归并到同一稳定锚。 */
function legacySlotAnchor(asset: ProductionAsset) {
  if (asset.shotId || asset.targetNodeId) return undefined;
  if (!asset.slot.includes("|asset:") && !asset.slot.includes("|task:")) return undefined;
  // ACT: 旧手动图片节点没有 assetId；按产物所在 assets/<nodeId>/ 目录归并到稳定节点槽，避免重生成另开额度。
  const nodeAssetId = /^assets\/([^/]+)\//.exec(normalizeMediaAssetPath(asset.path))?.[1];
  return mediaSlotAnchorKey({ ...assetSlotIdentity(asset), ...(nodeAssetId ? { assetId: nodeAssetId } : {}) });
}

function scopedOperationId(sessionFile: string, kind: ProductionOperation["kind"], origin: ProductionOrigin, identity: string) {
  return createHash("sha256").update(stableStringify({ sessionFile, kind, origin, identity })).digest("hex").slice(0, 24);
}

// ---------------------------------------------------------------------------
// E：有界评审与交付（内容版本/尝试/审查执行三个数、审查身份、待审队列、交付核对）
// ---------------------------------------------------------------------------

/** ① 每个制作分支、素材槽/成片最多 10 个不同内容版本（按实际 hash 去重）。 */
export const productionContentVersionLimit = 10;
/** ② 同一范围最多 10 次新的生成/导出尝试（发出前按稳定 opId 原子预留）。 */
export const productionAttemptLimit = 10;
/** ④ 同一制作（跨分支、跨重启）的自动付费提交总次数默认上限；可在 settings.unattended.maxSubmissionsPerProduction 覆盖，0 表示不限制。 */
export const productionSubmissionLimitDefault = 30;
/** ③ 每个审查身份最多 3 次独立执行（报告无效也耗一次）。 */
export const productionReviewExecutionLimit = 3;

/** 交付合同 hash：只认导出时持久化的合同快照；缺失时按空合同（不能声明 passed）。 */
export function finalDeliveryContractHash(delivery: unknown) {
  return delivery === undefined || delivery === null
    ? ""
    : createHash("sha256").update(stableStringify(delivery)).digest("hex");
}

/** 成片审查身份：制作 + 分支 + exportTaskId + 输出内容 hash + 源时间轴 revision + 合同 hash。 */
export function finalReviewIdentityHash(input: {
  productionId?: string;
  branchId?: string;
  exportTaskId?: string;
  /** 输出文件字节 sha256（不含路径，结果与存放位置无关）。 */
  fileHash: string;
  timelineRevision: string;
  contractHash: string;
}) {
  return createHash("sha256").update(stableStringify({
    kind: "final",
    productionId: input.productionId ?? "",
    branchId: input.branchId ?? "",
    exportTaskId: input.exportTaskId ?? "",
    fileHash: input.fileHash,
    timelineRevision: input.timelineRevision,
    contractHash: input.contractHash,
  })).digest("hex");
}

/** 内容版本计数：assets 按实际文件 hash 去重（无 hash 的旧记录按路径兜底）。 */
function assetContentKey(asset: ProductionAsset) {
  return asset.contentHash ? `hash:${asset.contentHash}` : `path:${normalizeMediaAssetPath(asset.path)}`;
}

/** 素材槽内容版本占用明细：已登记内容键（按实际 hash 去重）+ 未决内容预留数。 */
function slotContentUsageKeys(record: ProductionRecord, slot: string, ignoreReservation?: string) {
  const hashKeys = new Set<string>();
  for (const asset of Object.values(record.assets)) {
    if (asset.slot !== slot) continue;
    // ACT：内容版本数统计已登记的全部不同内容（含 superseded/failed/abandoned 的历史版本）；
    // 缓存关联候选的“首次采用”同样按实际内容 hash 计入名额，同一 hash 只算一次（不再整类跳过）。
    hashKeys.add(assetContentKey(asset));
  }
  let pendingSlots = 0;
  for (const reservation of Object.values(record.reservations ?? {})) {
    if (reservation.kind !== "media" || reservation.slot !== slot) continue;
    if (reservation.opId === ignoreReservation) continue;
    if (reservation.status === "released") continue;
    if (reservation.contentHashes?.length) {
      // 已登记的同一 hash 只算一次；尚未登记的新 hash 计入占用。
      for (const hash of reservation.contentHashes) hashKeys.add(`hash:${hash}`);
      continue;
    }
    if (reservation.status === "reserved" || reservation.status === "unknown") pendingSlots += Math.max(1, reservation.contentSlots);
  }
  return { hashKeys, pendingSlots };
}

/** 素材槽内容版本占用 = 已登记不同内容数 + 未决内容预留数（同锁内判定）。 */
function slotContentUsage(record: ProductionRecord, slot: string, ignoreReservation?: string) {
  const { hashKeys, pendingSlots } = slotContentUsageKeys(record, slot, ignoreReservation);
  return hashKeys.size + pendingSlots;
}

/** 成片内容版本占用（按分支制作记录）：实际文件 hash 去重 + 未决导出预留。 */
function finalCutContentUsage(record: ProductionRecord, ignoreReservation?: string) {
  const keys = new Set<string>();
  for (const version of record.exports) keys.add(version.fileHash ? `hash:${version.fileHash}` : `path:${normalizeMediaAssetPath(version.outputPath)}@${version.timelineRevision}`);
  let pendingSlots = 0;
  for (const reservation of Object.values(record.reservations ?? {})) {
    if (reservation.kind !== "export") continue;
    if (reservation.opId === ignoreReservation) continue;
    if (reservation.status === "released") continue;
    if (reservation.contentHashes?.length) {
      for (const hash of reservation.contentHashes) if (!keys.has(`hash:${hash}`)) keys.add(`hash:${hash}`);
      continue;
    }
    if (reservation.status === "reserved" || reservation.status === "unknown") pendingSlots += Math.max(1, reservation.contentSlots);
  }
  return keys.size + pendingSlots;
}

/**
 * 尝试次数（同一范围）：新预留按 opId 与制作操作同一身份去重，避免同一尝试双计。
 * ACT: 已执行但无产物仍占尝试；只有明确未执行才释放。
 */
function attemptUsage(record: ProductionRecord, kind: "media" | "export", scope: { slot?: string; branchId?: string }) {
  const ids = new Set<string>();
  for (const operation of Object.values(record.operations)) {
    if (operation.kind !== kind) continue;
    // ACT: 明确未执行的登记/预留不占尝试名额；undefined 是旧记录，照旧按已发出计数。
    if (operation.attemptConsumed === false) continue;
    if (kind === "media" && scope.slot !== undefined && operation.slot !== scope.slot) continue;
    if (operation.branchId && scope.branchId !== undefined && operation.branchId !== scope.branchId) continue;
    ids.add(`op:${operation.opId}`);
  }
  for (const reservation of Object.values(record.reservations ?? {})) {
    if (reservation.kind !== kind || !reservation.attemptReserved) continue;
    if (reservation.status === "released") continue;
    if (kind === "media" && scope.slot !== undefined && reservation.slot !== scope.slot) continue;
    if (scope.branchId !== undefined && reservation.branchId !== undefined && reservation.branchId !== scope.branchId) continue;
    // ACT: 预留与制作操作约定同一 opId；同 id 只算一次。
    ids.add(`op:${reservation.opId}`);
  }
  return ids.size;
}

/**
 * 制作级自动提交总额度：按主稿 productionId（含其全部备选分支记录）聚合媒体成功/在途尝试，
 * 跨重启由制作 JSON 持久化承载。返回 0 表示不限制。
 */
export function readProductionSubmissionLimit() {
  const settings = conf.get("settings", {}) as { unattended?: { maxSubmissionsPerProduction?: unknown } };
  const value = settings.unattended?.maxSubmissionsPerProduction;
  if (value === 0) return 0;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : productionSubmissionLimitDefault;
}

function productionRootId(record: ProductionRecord) {
  return record.rootProductionId || record.productionId;
}

/** 制作级额度族：主稿自身 + 其备选分支（按 rootProductionId 聚合，不再按“同会话 + 同 goal”）。 */
function productionFamilyRecords(state: ProductionState, record: ProductionRecord) {
  const root = productionRootId(record);
  return state.productions.filter(item => productionRootId(item) === root);
}

/** 同 root 制作族已登记的已知内容键：素材内容/预留内容 hash/成片文件 hash，用于跨分支缓存复用。 */

/**
 * ACT: 同 root 制作族已真正产出过的请求内容版本。
 * 只认 content 结算（contentProduced=true，说明同内容真的生成过），缓存命中/未执行不算；
 * 与 SQLite 缓存查询同源（键都是服务端计算的 contentVersion），客户端传值无法制造命中。
 */
function familyKnownRequestContentVersions(state: ProductionState, record: ProductionRecord, kind: "media" | "export") {
  const versions = new Set<string>();
  for (const item of productionFamilyRecords(state, record)) {
    for (const reservation of Object.values(item.reservations ?? {})) {
      if (reservation.kind !== kind) continue;
      if (reservation.contentProduced === true && reservation.contentVersion) versions.add(reservation.contentVersion);
    }
  }
  return versions;
}

function familyMediaUsage(state: ProductionState, record: ProductionRecord) {
  return productionFamilyRecords(state, record).reduce((total, item) => total + attemptUsage(item, "media", {}), 0);
}

/** 分支/制作级三数快照（分支独立计数与展示用）。 */
export function readProductionCounters(record: ProductionRecord) {
  const slots = new Set(Object.values(record.assets).map(asset => asset.slot));
  let contentVersions = 0;
  for (const slot of slots) contentVersions += slotContentUsage(record, slot);
  return {
    contentVersions,
    finalCutContentVersions: finalCutContentUsage(record),
    mediaAttempts: attemptUsage(record, "media", {}),
    exportAttempts: attemptUsage(record, "export", {}),
    reviewExecutions: Object.values(record.reviewBudgets ?? {}).reduce((total, budget) => total + budget.executions, 0),
    pendingReviews: Object.values(record.reviewQueue ?? {}).filter(item => (item.status === "pending" || item.status === "inFlight") && reviewQueueItemCandidateLive(record, item)).length,
    limits: {
      contentVersions: productionContentVersionLimit,
      attempts: productionAttemptLimit,
      reviewExecutions: productionReviewExecutionLimit,
    },
  };
}

/** 成片内容 hash：outputPath + 源 revision + 文件字节（与 finalReview.finalContentHash 同算法）。 */
async function exportContentHash(cwd: string, outputPath: string, timelineRevision: string) {
  const target = isAbsolute(outputPath) ? outputPath : resolve(cwd, outputPath);
  const info = await stat(target).catch(() => undefined);
  if (!info?.isFile()) throw Object.assign(new Error(`成片文件不存在或不可读：${outputPath}`), { code: "AGENT_PRODUCTION_FILE_MISSING" });
  const content = createHash("sha256");
  const file = createHash("sha256");
  content.update(`${normalizeMediaAssetPath(outputPath)}\u0000${timelineRevision}\u0000`);
  for await (const chunk of createReadStream(target)) {
    content.update(chunk as Buffer);
    file.update(chunk as Buffer);
  }
  return { contentHash: content.digest("hex"), fileHash: file.digest("hex") };
}

export type FinalReviewFileIdentityCheck =
  | { ok: true; fileHash: string }
  | { ok: false; status: 409; code: string; message: string; data?: Record<string, string> };

/**
 * ACT: 验收结论只能落在“导出登记的那份成片”上。导出登记后文件被替换、记录缺少登记 hash（无法证明
 * 当前文件就是导出产物）、或源证据快照与制作记录绑定不一致时一律拒绝，绝不按当前路径字节回填 fileHash。
 */
export function verifyFinalReviewFileIdentity(input: {
  version: Pick<ProductionExportVersion, "outputPath" | "fileHash" | "timelineRevision" | "exportTaskId" | "sourceSnapshot">;
  actual: { fileHash: string };
  sourceSnapshot?: { exportTaskId?: string; entryHash?: string; timelineRevision?: string };
}): FinalReviewFileIdentityCheck {
  const outputPath = input.version.outputPath;
  if (!input.version.fileHash) {
    return {
      ok: false,
      status: 409,
      code: "AGENT_FINAL_REVIEW_IDENTITY_UNVERIFIED",
      message: `导出版本没有登记导出时的成片文件 hash，无法证明当前文件就是本次导出产物：${outputPath}；本次结论未落盘，请重新导出后再验收`,
      data: { outputPath },
    };
  }
  if (input.version.fileHash !== input.actual.fileHash) {
    return {
      ok: false,
      status: 409,
      code: "AGENT_FINAL_REVIEW_CONTENT_CHANGED",
      message: `成片文件在导出登记后被替换：${outputPath}（登记 ${input.version.fileHash.slice(0, 16)}，当前 ${input.actual.fileHash.slice(0, 16)}）；旧导出证据不得用于替换后的文件，请重新导出后再验收`,
      data: { outputPath, recorded: input.version.fileHash.slice(0, 16), actual: input.actual.fileHash.slice(0, 16) },
    };
  }
  const recorded = input.version.sourceSnapshot;
  if (recorded) {
    const snapshot = input.sourceSnapshot;
    const mismatch = !snapshot
      ? "导出时冻结的源证据快照不可读"
      : snapshot.entryHash !== recorded.entryHash
        ? "源证据快照 entryHash 与制作记录不一致"
        : input.version.exportTaskId && snapshot.exportTaskId !== input.version.exportTaskId
          ? `源证据快照 exportTaskId（${snapshot.exportTaskId ?? "无"}）与制作记录（${input.version.exportTaskId}）不一致`
          : snapshot.timelineRevision !== recorded.revision
            ? "源证据快照 revision 与制作记录不一致"
            : undefined;
    if (mismatch) {
      return {
        ok: false,
        status: 409,
        code: "AGENT_FINAL_REVIEW_EVIDENCE_STALE",
        message: `${mismatch}：${outputPath}；本次结论未落盘，请重新导出后再验收`,
        data: { outputPath },
      };
    }
  }
  return { ok: true, fileHash: input.version.fileHash };
}

/** 同制作/分支内按槽阻断新付费动作；已知其他独立槽不受局部挂起影响。 */
function productionCapacityHoldReason(record: ProductionRecord, kind: "media" | "export", slot?: string) {
  if (record.checkpoint?.stop?.autoresume === false) return `制作已停止：${productionStopReasonLabel(record.checkpoint.stop)}；需要继续时请直接发送新的消息说明接下来要做的内容`;
  // 媒体动作只按实际素材槽拦截：同一槽改参数不能绕过；无关槽和其他媒体动作仍可继续。
  const affectsAction = (item: { slot?: string }) => kind === "export" || !item.slot || !slot || item.slot === slot;
  const ambiguousTask = Object.values(record.pendingTasks).find(task => affectsAction(task) && (task.status === "unknown" || task.status === "reconcileRequired"));
  if (ambiguousTask) return "该素材槽有媒体任务状态不明或待对账：先到任务中心按原订单核对后再继续，其他独立素材可继续";
  const ambiguousOperation = Object.values(record.operations).find(operation => affectsAction(operation) && operation.status === "unknown");
  if (ambiguousOperation) return "该素材槽有操作的状态不明：先按原订单核对后再继续，其他独立素材可继续";
  const ambiguousReservation = Object.values(record.reservations ?? {}).find(reservation => affectsAction(reservation) && reservation.status === "unknown");
  if (ambiguousReservation) return "该素材槽有操作的发送结果不明：先核对原单再继续，其他独立素材可继续";
  for (const step of Object.values(record.checkpoint?.steps ?? {})) {
    if (step.status !== "suspended" && step.status !== "reconcileRequired") continue;
    const sameScope = kind === "export"
      ? !step.slot && ["export", "finalReview", "deliver"].includes(step.kind)
      : step.slot ? step.slot === slot : step.kind === "media" || step.kind === "review";
    if (sameScope) return `${productionStepKindLabel(step.kind)}步骤当前${step.status === "reconcileRequired" ? "待对账" : "已挂起"}：${step.lastReason ?? "需先核对或解除挂起"}`;
  }
  for (const item of Object.values(record.reviewQueue ?? {})) {
    if (item.status !== "suspended" || item.kind !== "final") continue;
    if (kind === "export") return `成片验收已挂起：${item.lastReason ?? "需先处理待核对项"}`;
  }
  return undefined;
}

function assertProductionCapacityOpen(record: ProductionRecord, kind: "media" | "export", slot?: string) {
  const reason = productionCapacityHoldReason(record, kind, slot);
  if (reason) throw Object.assign(new Error(reason), { status: 409, code: "AGENT_PRODUCTION_STEP_BLOCKED", data: { kind, ...(slot ? { slot } : {}) } });
}

export type ProductionReserveInput = {
  /** 稳定业务 opId：预留、任务建单与恢复对账共用同一身份（崩溃后先查原单）。 */
  opId: string;
  kind: "media" | "export";
  /** 本次请求可能返回的最大候选数（无上界时调用方按每行 1 个依次预留）。 */
  candidates?: number;
  /**
   * ACT: 服务端按“规范化请求 + 引用素材内容 hash”算出的请求内容版本。
   * 同一主稿族已产出过该内容版本时按 cacheHit 免尝试/免内容名额；必须与 SQLite 缓存查询同源，
   * 客户端不得直接传 hash 取得免额。force 重生成时调用方不传本字段。
   */
  contentVersion?: string;
  slot?: string;
  branchId?: string;
  scope?: ProductionScope;
};

export type ProductionReserveResult = {
  opId: string;
  kind: "media" | "export";
  duplicate: boolean;
  contentSlots: number;
  contentVersionsUsed: number;
  contentVersionsLimit: number;
  attemptsUsed: number;
  attemptsLimit: number;
  /** 命中已有内容 hash：复用已有版本，不占内容名额。 */
  cacheHit: boolean;
  /** ACT: 本次预留实际命中的精确制作身份；任务行/操作/结算必须沿用同一组 ID。 */
  productionId: string;
  rootProductionId: string;
  branchId?: string;
};

/**
 * 最后一个名额裁决：「已登记不同内容数 + 未决内容预留数」与 10、尝试余额在同一制作状态锁内比较；
 * 全部通过才按 opId 持久预留，锁释放后才可发出。抢占失败抛 409 且零提交。
 */
export async function reserveProductionCapacity(cwd: string, sessionFile: string, input: ProductionReserveInput): Promise<ProductionReserveResult> {
  const preference = await readUnattendedPreference(cwd, sessionFile).catch(() => undefined);
  const preferenceVersion = input.scope?.preferenceVersion ?? (preference?.kind === "ok" ? preference.record?.revision : undefined);
  const scope: ProductionScope = { ...(input.scope ?? {}), ...(input.branchId ? { branchId: input.branchId } : {}), ...(preferenceVersion !== undefined ? { preferenceVersion } : {}) };
  return updateState(cwd, sessionFile, state => {
    // ACT: 历史无法确定主稿归属的分支只读/待核对，付费生成入口直接拒绝（不自动扣任何主稿）。
    if (unknownBranchOwnership(state, scope)) {
      throw Object.assign(new Error(`该备选分支（${input.branchId ?? scope.branchId ?? "未知"}）的额度归属未确认（历史建支无法确定主稿），已阻止本次付费生成。请重新执行建支完成归属登记，或用新分支表达新意图；分支已有文件保留。`), {
        status: 409,
        code: "AGENT_BRANCH_OWNERSHIP_UNKNOWN",
        data: { branchId: input.branchId ?? scope.branchId ?? null, kind: input.kind },
      });
    }
    const record = productionForWrite(state, sessionFile, scope);
    applyRecordCheckpointIdentity(record, sessionFile, { ...(preferenceVersion !== undefined ? { preferenceVersion } : {}) });
    const identity: Pick<ProductionReserveResult, "productionId" | "rootProductionId" | "branchId"> = {
      productionId: record.productionId,
      rootProductionId: productionRootId(record),
      ...(record.branchId ? { branchId: record.branchId } : {}),
    };
    const requestedSlot = input.kind === "media" ? (input.slot?.trim() || (record.branchId ?? "default")) : undefined;
    assertProductionCapacityOpen(record, input.kind, requestedSlot);
    record.reservations ??= {};
    const existing = record.reservations[input.opId];
    if (existing && existing.status !== "released") {
      const contentVersionsUsed = existing.kind === "media"
        ? (existing.slot ? slotContentUsage(record, existing.slot, input.opId) : 0)
        : finalCutContentUsage(record, input.opId);
      return {
        opId: input.opId, kind: existing.kind, duplicate: true, contentSlots: existing.contentSlots,
        contentVersionsUsed, contentVersionsLimit: productionContentVersionLimit,
        attemptsUsed: attemptUsage(record, existing.kind, { ...(existing.slot ? { slot: existing.slot } : {}) }),
        attemptsLimit: productionAttemptLimit,
        cacheHit: existing.contentProduced !== true && !existing.contentSlots && !existing.attemptReserved,
        ...identity,
      };
    }
    const candidates = Math.max(1, Math.trunc(input.candidates ?? 1));
    const isMedia = input.kind === "media";
    const slot = isMedia ? (input.slot?.trim() || (record.branchId ?? "default")) : undefined;
    // ACT: 缓存免额只认“服务端内容版本已在本制作族真正产出过”（同一键也用于 SQLite 缓存查询）；
    // 预留自身保留该免额语义以防并发双重扣额，但调用方提交前仍必须用同一 contentVersion 复核 SQLite 真实产物。
    const cacheHit = Boolean(input.contentVersion && familyKnownRequestContentVersions(state, record, input.kind).has(input.contentVersion));
    const contentSlots = cacheHit ? 0 : candidates;
    // ACT: 制作级总额度在最后名额裁决同一把状态锁内检查；缓存命中/同 opId 重放不扣，发送不明保留占额。
    if (isMedia && !cacheHit) {
      const submissionLimit = readProductionSubmissionLimit();
      if (submissionLimit > 0) {
        const familyUsed = familyMediaUsage(state, record);
        if (familyUsed + 1 > submissionLimit) {
          throw Object.assign(new Error(
            `制作级自动提交额度已用完：本制作（含分支）已自动提交 ${familyUsed} 次付费生成（上限 ${submissionLimit}），本次已拒绝且零扣费。请复用已有素材完成导出/交付，或按现有三态如实交付差距。`,
          ), { status: 409, code: "AGENT_PRODUCTION_SUBMIT_LIMIT", data: { used: familyUsed, limit: submissionLimit } });
        }
      }
    }
    const contentVersionsUsed = isMedia && slot ? slotContentUsage(record, slot, input.opId) : finalCutContentUsage(record, input.opId);
    // ACT: 已知缓存命中不新增内容版本、不占尝试与提交额度，未决预留也不能把它挡在门外。
    if (!cacheHit && contentVersionsUsed + contentSlots > productionContentVersionLimit) {
      throw Object.assign(new Error(
        `内容版本配额已满：${isMedia ? `素材槽 ${slot}` : "本分支成片"} 已登记 ${contentVersionsUsed} 个不同内容版本（上限 ${productionContentVersionLimit}），本次还需 ${contentSlots} 个；已拒绝，零提交。请先复用已有内容/缓存结果或按现有三态如实交付差距；如确需继续生成，由用户显式确认新建制作/重新制作（保留旧制作与证据），无人值守流程不得自行新建制作重置配额。`,
      ), { status: 409, code: "AGENT_CONTENT_VERSION_LIMIT", data: { slot, used: contentVersionsUsed, requested: contentSlots, limit: productionContentVersionLimit } });
    }
    const attemptsUsed = attemptUsage(record, input.kind, { ...(isMedia && slot ? { slot } : {}), ...(input.branchId ? { branchId: input.branchId } : {}) });
    // ACT: 已知缓存命中不占尝试余额；余额为零时仍可复用已有内容。
    if (!cacheHit && attemptsUsed + 1 > productionAttemptLimit) {
      throw Object.assign(new Error(
        `尝试次数名额已满：${isMedia ? `素材槽 ${slot}` : "本分支成片"} 已发出 ${attemptsUsed} 次新${isMedia ? "生成" : "导出"}尝试（上限 ${productionAttemptLimit}）；已拒绝，零提交。请复用已有产物或按明确未执行释放未发出的预留。`,
      ), { status: 409, code: "AGENT_ATTEMPT_LIMIT", data: { slot, used: attemptsUsed, limit: productionAttemptLimit } });
    }
    const at = nowIso();
    record.reservations[input.opId] = {
      opId: input.opId,
      kind: input.kind,
      // 缓存命中是零成本复用：直接结算为已占用内容（不占名额），且不预留尝试。
      status: cacheHit ? "settled" : "reserved",
      contentSlots,
      attemptReserved: !cacheHit,
      ...(input.branchId ? { branchId: input.branchId } : {}),
      ...(slot ? { slot } : {}),
      createdAt: at,
      updatedAt: at,
      // ACT: 内容版本随预留持久化，结算 content 时置 contentProduced，供同族后续请求免额；
      // contentHashes 仍只存真实产物内容 hash，不复用请求内容版本（两者语义不同）。
      ...(input.contentVersion ? { contentVersion: input.contentVersion } : {}),
      ...(cacheHit ? { lastReason: "cacheHit" } : {}),
    };
    return {
      opId: input.opId,
      kind: input.kind,
      duplicate: false,
      contentSlots,
      contentVersionsUsed: contentVersionsUsed + contentSlots,
      contentVersionsLimit: productionContentVersionLimit,
      attemptsUsed: cacheHit ? attemptsUsed : attemptsUsed + 1,
      attemptsLimit: productionAttemptLimit,
      cacheHit,
      ...identity,
    };
  });
}

/**
 * ACT: 预留时判为 cacheHit，但提交前 SQLite 复核发现缓存失效/产物缺失时，重新取得真实额度。
 * 只把同 opId 的免额预留转为一次真实预留（重新过内容/尝试/提交上限），不重复扣额、不以 0 尝试额度生成。
 */
export async function reacquireProductionCapacity(cwd: string, sessionFile: string, input: { opId: string; reason?: string }): Promise<ProductionReserveResult> {
  return updateState(cwd, sessionFile, state => {
    const record = state.productions.find(item => item.reservations?.[input.opId]);
    const reservation = record?.reservations?.[input.opId];
    if (!record || !reservation) {
      throw Object.assign(new Error(`预留不存在，无法重新取得额度：${input.opId}`), { status: 409, code: "AGENT_PRODUCTION_RESERVATION_MISSING", data: { opId: input.opId } });
    }
    const identity: Pick<ProductionReserveResult, "productionId" | "rootProductionId" | "branchId"> = {
      productionId: record.productionId,
      rootProductionId: productionRootId(record),
      ...(record.branchId ? { branchId: record.branchId } : {}),
    };
    if (reservation.contentSlots > 0 && reservation.attemptReserved) {
      return {
        opId: input.opId, kind: reservation.kind, duplicate: true, contentSlots: reservation.contentSlots,
        contentVersionsUsed: reservation.slot ? slotContentUsage(record, reservation.slot, input.opId) : finalCutContentUsage(record, input.opId),
        contentVersionsLimit: productionContentVersionLimit,
        attemptsUsed: attemptUsage(record, reservation.kind, { ...(reservation.slot ? { slot: reservation.slot } : {}) }),
        attemptsLimit: productionAttemptLimit, cacheHit: false, ...identity,
      };
    }
    const isMedia = reservation.kind === "media";
    const slot = reservation.slot;
    assertProductionCapacityOpen(record, reservation.kind, slot);
    if (isMedia) {
      const submissionLimit = readProductionSubmissionLimit();
      if (submissionLimit > 0) {
        const familyUsed = familyMediaUsage(state, record);
        if (familyUsed + 1 > submissionLimit) {
          throw Object.assign(new Error(
            `制作级自动提交额度已用完：本制作（含分支）已自动提交 ${familyUsed} 次付费生成（上限 ${submissionLimit}）；缓存已失效，本次已拒绝且零扣费。`,
          ), { status: 409, code: "AGENT_PRODUCTION_SUBMIT_LIMIT", data: { used: familyUsed, limit: submissionLimit } });
        }
      }
    }
    const contentVersionsUsed = isMedia && slot ? slotContentUsage(record, slot, input.opId) : finalCutContentUsage(record, input.opId);
    if (contentVersionsUsed + 1 > productionContentVersionLimit) {
      throw Object.assign(new Error(
        `内容版本配额已满：${isMedia ? `素材槽 ${slot}` : "本分支成片"} 已登记 ${contentVersionsUsed} 个不同内容版本（上限 ${productionContentVersionLimit}）；缓存已失效，本次已拒绝，零提交。请先复用已有内容/缓存结果或按现有三态如实交付差距；如确需继续生成，由用户显式确认新建制作/重新制作（保留旧制作与证据），无人值守流程不得自行新建制作重置配额。`,
      ), { status: 409, code: "AGENT_CONTENT_VERSION_LIMIT", data: { slot, used: contentVersionsUsed, requested: 1, limit: productionContentVersionLimit } });
    }
    const attemptsUsed = attemptUsage(record, reservation.kind, { ...(isMedia && slot ? { slot } : {}) });
    if (attemptsUsed + 1 > productionAttemptLimit) {
      throw Object.assign(new Error(
        `尝试次数名额已满：${isMedia ? `素材槽 ${slot}` : "本分支成片"} 已发出 ${attemptsUsed} 次尝试（上限 ${productionAttemptLimit}）；缓存已失效，本次已拒绝，零提交。`,
      ), { status: 409, code: "AGENT_ATTEMPT_LIMIT", data: { slot, used: attemptsUsed, limit: productionAttemptLimit } });
    }
    reservation.status = "reserved";
    reservation.contentSlots = 1;
    reservation.attemptReserved = true;
    reservation.contentProduced = false;
    reservation.updatedAt = nowIso();
    if (input.reason) reservation.lastReason = input.reason.slice(0, 500);
    return {
      opId: input.opId, kind: reservation.kind, duplicate: false, contentSlots: 1,
      contentVersionsUsed: contentVersionsUsed + 1, contentVersionsLimit: productionContentVersionLimit,
      attemptsUsed: attemptsUsed + 1, attemptsLimit: productionAttemptLimit, cacheHit: false, ...identity,
    };
  });
}

export type ProductionReservationOutcome = "content" | "cacheHit" | "noArtifact" | "notExecuted" | "unknown";

/**
 * 结算预留：得到新 hash 预留转版本；重复 hash 释放内容预留；明确无产物释放内容预留（保留尝试）；
 * 只有明确未执行才同时释放尝试；未知保留两类占额。
 */
export async function resolveProductionCapacity(cwd: string, sessionFile: string, input: {
  opId: string;
  outcome: ProductionReservationOutcome;
  contentHashes?: string[];
  reason?: string;
  scope?: ProductionScope;
}) {
  return updateState(cwd, sessionFile, state => {
    const record = state.productions.find(item => item.reservations?.[input.opId]);
    const reservation = record?.reservations?.[input.opId];
    if (!record || !reservation) return undefined;
    const at = nowIso();
    const hashes = (input.contentHashes ?? []).filter(hash => typeof hash === "string" && hash);
    reservation.updatedAt = at;
    if (input.reason) reservation.lastReason = input.reason.slice(0, 500);
    if (input.outcome === "notExecuted") {
      // 只有明确未执行才释放尝试名额；内容占额同时释放。
      reservation.status = "released";
      reservation.contentSlots = 0;
      reservation.attemptReserved = false;
      // ACT: 同 opId 的制作操作也必须标成“尝试未消耗”，否则 attemptUsage 仍按已发出计一次。
      for (const item of state.productions) {
        const operation = item.operations[reservation.opId];
        if (!operation) continue;
        operation.attemptConsumed = false;
        operation.updatedAt = at;
        break;
      }
      return { opId: reservation.opId, status: reservation.status };
    }
    if (input.outcome === "cacheHit") {
      // ACT: 缓存命中是零成本复用：内容名额不占，尝试名额也必须释放，不能把一次命中算作一次已尝试。
      reservation.status = "settled";
      reservation.contentSlots = 0;
      reservation.attemptReserved = false;
      if (hashes.length) reservation.contentHashes = hashes;
      return { opId: reservation.opId, status: reservation.status };
    }
    if (input.outcome === "noArtifact") {
      // 明确无产物：释放内容预留；尝试已发生（或不明）继续占用。
      reservation.status = "settled";
      reservation.contentSlots = 0;
      reservation.lastReason = reservation.lastReason ?? "noArtifact";
      return { opId: reservation.opId, status: reservation.status };
    }
    if (input.outcome === "content") {
      reservation.status = "settled";
      reservation.contentSlots = 0;
      // ACT: 只有真正产出新内容才登记 contentProduced，供同族后续同 contentVersion 请求免额；
      // 内容 hash 仍按真实产物登记，请求内容版本留在 contentVersion 字段。
      reservation.contentProduced = true;
      if (hashes.length) reservation.contentHashes = [...new Set([...(reservation.contentHashes ?? []), ...hashes])];
      return { opId: reservation.opId, status: reservation.status };
    }
    // unknown：发送结果不明，两类占额都保留到核对完成。
    reservation.status = "unknown";
    if (hashes.length) reservation.contentHashes = [...new Set([...(reservation.contentHashes ?? []), ...hashes])];
    return { opId: reservation.opId, status: reservation.status };
  });
}

/** 手动 reviewFinalCut 直接调用时始终先按审查身份持久占额。 */
export function isHostReviewClaimActive() {
  return false;
}

/**
 * ACT: 手动 reviewFinalCut 直接调用时，付费审查必须先按审查身份持久占额。
 * 按审查身份 id 共享同一份 reviewBudgets，3 次独立执行上限跨重启、换路径与重复调用都生效。
 * 不要求旧待审队列项存在：旧记录中的队列外候选也能被同一预算约束。
 */
export async function claimReviewExecution(cwd: string, sessionFile: string, input: {
  id: string;
  kind: ProductionReviewKind;
  productionId?: string;
}): Promise<{ id: string; execution: number; remainingExecutions: number }> {
  // ACT: 占额/挂起必须落盘后再抛错；在 updateState 回调里直接 throw 会让挂起与 gap 一起回滚。
  type Outcome = { ok: true; execution: number; remaining: number } | { ok: false; status: number; code: string; message: string; data?: Record<string, unknown> };
  const outcome = await updateState<Outcome>(cwd, sessionFile, state => {
    const record = (input.productionId ? state.productions.find(item => item.productionId === input.productionId) : undefined)
      ?? state.productions.find(item => item.reviewQueue?.[input.id] || item.reviewBudgets?.[input.id]);
    if (!record) return { ok: false, status: 404, code: "AGENT_REVIEW_QUEUE_UNKNOWN", message: `审查身份不在任何制作记录里：${input.id}` };
    record.reviewBudgets ??= {};
    const item = record.reviewQueue?.[input.id];
    const budget = record.reviewBudgets[input.id] ?? {
      id: input.id, kind: input.kind, executions: 0, invalidReports: 0, status: "open" as const, lastAt: nowIso(),
    };
    record.reviewBudgets[input.id] = budget;
    if (item?.status === "settled" && record.final?.deliveryStatus !== "delivered") {
      return { ok: false, status: 409, code: "AGENT_REVIEW_SETTLED", message: `该审查身份已结算，不能重复启动付费评审：${input.id}` };
    }
    if (item?.status === "suspended" || budget.status === "suspended") {
      return { ok: false, status: 409, code: "AGENT_REVIEW_SUSPENDED", message: `该审查身份已挂起：${item?.lastReason ?? budget.lastReason ?? "审查执行耗尽"}；换会话/换路径/重复调用工具都不会重置审查预算。` };
    }
    // ACT: 同一身份已有执行中且租约未过期的付费审查时，直调工具不能再起一次；租约到期才允许接手。
    if (item?.status === "inFlight" && item.leaseUntil && Date.parse(item.leaseUntil) > Date.now()) {
      return { ok: false, status: 409, code: "AGENT_REVIEW_IN_FLIGHT", message: `该审查身份已有执行中的付费审查（租约到 ${item.leaseUntil}），不能并发重复启动：${input.id}` };
    }
    const executions = Math.max(item?.executions ?? 0, budget.executions);
    if (executions >= productionReviewExecutionLimit) {
      const reason = `${input.kind === "asset" ? "素材" : "成片"}审查身份已执行 ${executions}/${productionReviewExecutionLimit} 次独立审查仍无有效结论（报告无效也耗一次）；挂起并记录 gap，不再继续付费评审。`;
      budget.status = "suspended";
      budget.lastReason = reason;
      budget.lastAt = nowIso();
      if (item) {
        item.status = "suspended";
        item.lastReason = reason;
        item.updatedAt = nowIso();
      }
      recordGap(record, { reason: "reviewExecutionExhausted", ...(item?.slot ? { slot: item.slot } : {}), ...(item?.taskId ? { taskId: item.taskId } : {}), detail: reason });
      return { ok: false, status: 409, code: "AGENT_REVIEW_EXECUTION_LIMIT", message: reason, data: { id: input.id, executions, limit: productionReviewExecutionLimit } };
    }
    const at = nowIso();
    const nextExecution = executions + 1;
    budget.executions = nextExecution;
    budget.lastAt = at;
    budget.lastReason = "directToolExecution";
    if (item) {
      item.executions = nextExecution;
      item.lastExecutionAt = at;
      item.updatedAt = at;
    }
    record.updatedAt = at;
    return { ok: true, execution: nextExecution, remaining: Math.max(0, productionReviewExecutionLimit - nextExecution) };
  });
  if (!outcome.ok) throw Object.assign(new Error(outcome.message), { status: outcome.status, code: outcome.code, ...(outcome.data ? { data: outcome.data } : {}) });
  return { id: input.id, execution: outcome.execution, remainingExecutions: outcome.remaining };
}

/** 待审项对应的候选/导出版本是否仍然可审；被同槽新版本取代或显式放弃的候选不再可审。 */
function reviewQueueItemCandidateLive(record: ProductionRecord, item: ProductionReviewQueueItem): boolean {
  if (item.kind === "asset") {
    const asset = item.assetPath ? record.assets[item.assetPath] : undefined;
    return !!asset && asset.status !== "superseded" && asset.status !== "abandoned";
  }
  const version = record.exports.find(entry => entry.version === item.exportVersion);
  return !!version && version.status !== "stale";
}

export type BeginMediaOperationInput = {
  mediaType: "image" | "video";
  origin: ProductionOrigin;
  request: MediaGenerationRequest & { providerId: string; modelId: string };
  slot?: string;
  shotId?: string;
  targetNodeId?: string;
  purpose?: string;
  requestedPrompt?: string;
  scope?: ProductionScope;
  /** 与 reserveProductionCapacity 相同的稳定 opId；两者同 id，尝试次数只计一次。 */
  opId?: string;
};

/** 提交前登记操作身份与目标；重复调用（同一内容）按 opId 幂等，只累加尝试次数。 */
export async function beginMediaOperation(cwd: string, sessionFile: string, input: BeginMediaOperationInput) {
  const preference = await readUnattendedPreference(cwd, sessionFile).catch(() => undefined);
  const scope = resolveScope(sessionFile, {
    ...input.scope,
    ...(input.scope?.preferenceVersion === undefined && preference?.kind === "ok" && preference.record?.revision !== undefined
      ? { preferenceVersion: preference.record.revision }
      : {}),
  });
  const slot = input.slot?.trim() || mediaAssetSlot({
    branchId: scope.branchId,
    shotId: input.shotId ?? input.request.shotId ?? undefined,
    targetNodeId: input.targetNodeId,
    purpose: input.purpose ?? input.request.purpose ?? undefined,
    mediaType: input.mediaType,
    providerId: input.request.providerId,
    modelId: input.request.modelId,
    references: mediaRequestReferences(input.request),
    subjectIds: mediaRequestSubjectIds(input.request),
    frameRole: mediaRequestFrameRole(input.request),
    ...(input.request.qualitySlotKey ? { assetKey: input.request.qualitySlotKey } : {}),
  });
  const requestHash = mediaRequestHash(input.request);
  const opId = input.opId?.trim() || scopedOperationId(sessionFile, "media", input.origin, `${input.mediaType}\u0000${slot}\u0000${requestHash}\u0000${input.targetNodeId ?? ""}`);
  const at = nowIso();
  await updateState(cwd, sessionFile, state => {
    const record = productionForWrite(state, sessionFile, scope);
    applyRecordCheckpointIdentity(record, sessionFile, { ...(scope.preferenceVersion !== undefined ? { preferenceVersion: scope.preferenceVersion } : {}) });
    const existing = record.operations[opId];
    const base: ProductionOperation = existing ?? {
      opId, kind: "media", status: "submitted", origin: input.origin, requestHash,
      attempts: 0, createdAt: at, updatedAt: at,
    };
    base.status = "submitted";
    base.attempts += 1;
    // ACT: 登记/重新提交时尝试尚未真正发出；只有 started 投影确认发往供应商后才置 true。
    base.attemptConsumed = false;
    base.updatedAt = at;
    base.slot = slot;
    base.branchId = scope.branchId;
    base.mediaType = input.mediaType;
    base.providerId = input.request.providerId;
    base.modelId = input.request.modelId;
    if (input.shotId ?? input.request.shotId) base.shotId = input.shotId ?? input.request.shotId;
    if (input.purpose ?? input.request.purpose) base.purpose = input.purpose ?? input.request.purpose;
    if (input.targetNodeId) base.targetNodeId = input.targetNodeId;
    if (input.requestedPrompt ?? input.request.prompt) base.prompt = input.requestedPrompt ?? input.request.prompt;
    if (input.request.prompt) base.submittedPrompt = input.request.prompt;
    const references = mediaRequestReferences(input.request);
    if (references.length) base.references = references;
    record.operations[opId] = base;
  });
  return opId;
}

/**
 * 拿到 taskId 后补齐操作记录，并把任务挂进待对账列表。
 * ACT: 先按 opId 跨全部制作记录查原 operation，找到才绑定；找不到返回 false 由调用方保留订单待核对，
 * 绝不改投 activeProductionId / 当前活动制作。
 */
export async function bindMediaOperationTask(cwd: string, sessionFile: string, opId: string, taskId: string) {
  return updateState(cwd, sessionFile, state => {
    const record = state.productions.find(item => item.operations[opId]);
    const operation = record?.operations[opId];
    if (!record || !operation) return false;
    operation.taskId = taskId;
    operation.updatedAt = nowIso();
    record.pendingTasks[taskId] = {
      taskId, status: "submitted", origin: operation.origin, updatedAt: operation.updatedAt,
      ...(operation.slot ? { slot: operation.slot } : {}), opId,
    };
    return true;
  });
}

export async function completeMediaOperation(cwd: string, sessionFile: string, opId: string, status: ProductionOperationStatus, options: { taskId?: string; error?: string } = {}) {
  await updateState(cwd, sessionFile, state => {
    const record = state.productions.find(item => item.operations[opId]);
    const operation = record?.operations[opId];
    if (!record || !operation) return;
    operation.status = status;
    operation.updatedAt = nowIso();
    if (options.taskId) operation.taskId = options.taskId;
    if (options.error) operation.error = options.error.slice(0, 2000);
    if (operation.taskId && record.pendingTasks[operation.taskId]) {
      record.pendingTasks[operation.taskId]!.status = status;
      record.pendingTasks[operation.taskId]!.updatedAt = operation.updatedAt;
    }
  });
}

export type ExportOperationInput = {
  canvasPath: string;
  timelineRevision: string;
  targetRatio?: string;
  delivery: unknown;
  origin?: ProductionOrigin;
  branchId?: string;
  /** 提交前预生成的导出任务 id：写入操作身份，恢复对账按精确 id 匹配，不再靠时间窗猜。 */
  exportTaskId?: string;
  scope?: ProductionScope;
  /** 与 reserveProductionCapacity 相同的稳定 opId；两者同 id，尝试次数只计一次。 */
  opId?: string;
};

export async function beginExportOperation(cwd: string, sessionFile: string, input: ExportOperationInput) {
  const scope = resolveScope(sessionFile, { ...input.scope, ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}) });
  const requestHash = createHash("sha256").update(stableStringify({ canvasPath: input.canvasPath, timelineRevision: input.timelineRevision, targetRatio: input.targetRatio ?? "", delivery: input.delivery })).digest("hex");
  // ACT: 每次真实导出都是独立操作身份；预生成 exportTaskId 参与 opId，同画布近时两次导出不会互相覆盖/串单。
  const opId = input.opId?.trim() || scopedOperationId(sessionFile, "export", input.origin ?? "tool", `${input.canvasPath}\u0000${requestHash}\u0000${input.exportTaskId ?? ""}`);
  const at = nowIso();
  await updateState(cwd, sessionFile, state => {
    const record = productionForWrite(state, sessionFile, scope);
    const existing = record.operations[opId];
    const operation: ProductionOperation = existing ?? {
      opId, kind: "export", status: "submitted", origin: input.origin ?? "tool", requestHash,
      attempts: 0, createdAt: at, updatedAt: at,
    };
    operation.status = "submitted";
    operation.attempts += 1;
    // ACT: 导出提交前先落盘身份，尝试尚未真正发出；失败在预检阶段可按 notExecuted 释放。
    operation.attemptConsumed = false;
    operation.updatedAt = at;
    operation.canvasPath = input.canvasPath;
    operation.timelineRevision = input.timelineRevision;
    if (input.exportTaskId) operation.exportTaskId = input.exportTaskId;
    if (input.targetRatio) operation.targetRatio = input.targetRatio;
    if (input.branchId) operation.branchId = input.branchId;
    record.operations[opId] = operation;
  });
  return opId;
}

export async function completeExportOperation(cwd: string, sessionFile: string, opId: string, status: ProductionOperationStatus, options: { exportTaskId?: string; outputPath?: string; timelineRevision?: string; error?: string } = {}) {
  await updateState(cwd, sessionFile, state => {
    const record = state.productions.find(item => item.operations[opId]);
    const operation = record?.operations[opId];
    if (!record || !operation) return;
    operation.status = status;
    operation.updatedAt = nowIso();
    if (options.exportTaskId) operation.exportTaskId = options.exportTaskId;
    if (options.outputPath) operation.outputPath = options.outputPath;
    if (options.timelineRevision) operation.timelineRevision = options.timelineRevision;
    if (options.error) operation.error = options.error.slice(0, 2000);
    else delete operation.error;
  });
}

export type RegisterAssetInput = {
  /** 内部结算归属：已按 taskId 找到原制作时，第二阶段仍写同一记录。 */
  productionId?: string;
  path: string;
  mediaType: ProductionAssetMediaType;
  origin: ProductionOrigin;
  scope?: ProductionScope;
  slot?: string;
  shotId?: string;
  taskId?: string;
  providerId?: string;
  modelId?: string;
  purpose?: string;
  prompt?: string;
  submittedPrompt?: string;
  strategyRevision?: string;
  /** 实际请求的接口版本键（adapter protocol|prompt|revision）；缺省/空串表示无 adapter（legacy）。 */
  adapterKey?: string;
  appliedLessons?: { id: string; defectType: string; mitigation: string; verified: boolean }[];
  appliedLessonIds?: string[];
  references?: ProductionReference[];
  targetNodeId?: string;
  canvasPath?: string;
  branchId?: string;
  outputIndex?: number;
  qualityRounds?: number;
  /** 提交前算好的稳定槽锚（随任务快照保存）；没有 shotId/targetNodeId 时用于跨重生成复用同一槽。 */
  assetKey?: string;
  /** 视频请求首帧/尾帧条件。 */
  frameRole?: "firstFrame" | "lastFrame";
  /** 引用素材里的角色/主体标识。 */
  subjectIds?: string[];
  assetId?: string;
  characterId?: string;
  view?: "front" | "side" | "back";
  /** 生成时实际使用的人物身份锚点（由请求快照进入）；参与审查身份，版本变化后旧结论不得复用。 */
  subjectAnchors?: SubjectAnchor[];
  /**
   * create（默认）：真实生成结果登记，新候选取代同槽旧版本；
   * sync：导出前把时间轴既有媒体登记/刷新（幂等，不改结论、不取代任何候选）。
   */
  mode?: "create" | "sync";
  /**
   * ACT：缓存命中关联模式。只登记候选/已消费版本供评审与导出采用门识别：
   * 缓存命中已有 hash 直接复用不占新名额，首次采用的新内容 hash 仍占内容版本名额（按实际 hash 去重）；
   * 超限或读不到真实内容 hash 时拒绝登记（409 + gap，零登记、零计费）；不自动入待审质量队列、不重复计费。
   */
  cacheAssociated?: boolean;
};

export type RegisteredAsset = { productionId: string; asset: ProductionAsset; created: boolean };

/**
 * ACT：缓存关联登记被拒（零关联、零计费）。拒绝时先在状态锁内把明确 gap 落盘，再向调用方抛 409；
 * 不能用异常直接回滚整次写，否则 gap 也一起丢失。
 */
type RegisterAssetRejection = {
  rejected: true;
  code: "AGENT_CONTENT_VERSION_LIMIT" | "AGENT_CONTENT_VERSION_UNVERIFIED";
  message: string;
  slot: string;
  used: number;
  limit: number;
};

/**
 * 生成成功立即登记候选素材（待质检），不等质检报告。
 * ACT: 同一路径重复登记只合并元数据，不重置已经得出的质检结论；create 模式下同槽新候选把旧候选标记 superseded，
 * sync 模式（导出前刷新时间轴既有媒体）幂等、不改结论、不取代任何候选。
 */
export async function registerProductionAsset(cwd: string, sessionFile: string, input: RegisterAssetInput): Promise<RegisteredAsset | undefined> {
  const scope = resolveScope(sessionFile, { ...input.scope, ...(input.branchId ? { branchId: input.branchId } : {}), ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}) });
  const at = nowIso();
  const mode = input.mode ?? "create";
  // ACT: 登记前统一归一化为工作区相对路径：同一文件的 ./、反斜杠、绝对路径不能产生重复候选/重复槽，
  // 否则 sync 会再次把已通过候选标 superseded，按原路径审查还会命中错误条目。
  const assetPath = canonicalMediaAssetPath(cwd, input.path) || input.path.trim();
  const pathKey = workspaceMediaAssetPath(cwd, assetPath) ?? normalizeMediaAssetPath(assetPath);
  const samePath = (path: string) => (workspaceMediaAssetPath(cwd, path) ?? normalizeMediaAssetPath(path)) === pathKey;
  // ACT: 登记/刷新时记录真实文件内容 hash；采用门与成片验收使用同一算法，文件被替换后才能识别“旧通过失效”。
  const registeredContentHash = await assetContentHashOf(cwd, assetPath);
  // ACT：参考素材内容 hash 在登记时一次算好并持久到 asset.referenceHashes，只保留一份登记来源。
  // 读不到的参考不是伪造内容：保留空串 hash（下游按缺证据重新核验），并写 gap 供核对。
  const registeredReferenceHashes = input.references?.length ? await referenceContentHashes(cwd, input.references) : undefined;
  // ACT: 人物锚点文件同样登记真实内容 hash；路径不变但内容被替换时，旧候选的锚点证据失效。
  const registeredSubjectAnchorHashes = input.subjectAnchors?.length
    ? await Promise.all(input.subjectAnchors.map(async anchor => {
      const relative = workspaceMediaAssetPath(cwd, anchor.path) ?? normalizeMediaAssetPath(anchor.path);
      const hash = await fileContentHash(resolve(cwd, relative)).catch(() => undefined);
      return { path: relative, hash: hash ?? "" };
    }))
    : undefined;
  const result = await updateState<RegisteredAsset | RegisterAssetRejection>(cwd, sessionFile, state => {
    let record: ProductionRecord | undefined;
    if (input.productionId) {
      record = state.productions.find(item => item.productionId === input.productionId);
      if (!record) throw Object.assign(new Error(`原制作记录不存在：${input.productionId}`), { code: "AGENT_PRODUCTION_OWNER_MISSING" });
      // ACT: 显式 productionId 不能绕过归属校验；登记写入的画布/分支必须与该记录一致，避免把异分支素材记进别的制作。
      if (!scopeMatches(record, { ...scope, productionId: input.productionId })) {
        throw Object.assign(new Error(`制作记录归属不匹配：${input.productionId}（画布/分支与本次登记不一致）；已拒绝登记，请按原制作身份核对`), {
          status: 409,
          code: "AGENT_PRODUCTION_SCOPE_MISMATCH",
          data: { productionId: input.productionId, canvasId: record.canvasId, branchId: record.branchId },
        });
      }
    } else {
      record = productionForWrite(state, sessionFile, scope);
    }
    // ACT: 手动图片节点请求没有 shot/target/assetId；用产物目录 assets/<nodeId>/ 作为稳定节点身份，
    // 否则不同节点同模型同参考会共用一个槽，互相取代并共享 10 版额度。
    const nodeAssetId = !input.assetId?.trim() && input.origin === "node" && !input.shotId?.trim() && !input.targetNodeId?.trim()
      ? /^assets\/([^/]+)\//.exec(pathKey)?.[1]
      : undefined;
    const identity: MediaSlotIdentityInput = {
      branchId: scope.branchId,
      shotId: input.shotId,
      targetNodeId: input.targetNodeId,
      purpose: input.purpose,
      mediaType: input.mediaType,
      outputIndex: input.outputIndex,
      providerId: input.providerId,
      modelId: input.modelId,
      references: input.references,
      subjectIds: input.subjectIds,
      assetId: input.assetId?.trim() || nodeAssetId,
      characterId: input.characterId,
      view: input.view,
      frameRole: input.frameRole,
      ...(input.assetKey ? { assetKey: input.assetKey } : {}),
    };
    const anchor = input.assetKey?.trim() || (!input.shotId?.trim() && !input.targetNodeId?.trim() ? mediaSlotAnchorKey(identity) : undefined);
    const slot = input.slot?.trim() || mediaAssetSlot({ ...identity, ...(anchor ? { assetKey: anchor } : {}), path: assetPath, taskId: input.taskId });
    // ACT: 兼容迁移既有按产物路径兜底的槽：同锚点的旧槽归并到稳定槽，避免历史 failed 槽永久阻断导出。
    if (anchor) {
      for (const asset of Object.values(record.assets)) {
        if (samePath(asset.path) || asset.slot === slot) continue;
        if (legacySlotAnchor(asset) !== anchor) continue;
        asset.slot = slot;
        asset.anchor = anchor;
        asset.updatedAt = at;
      }
    }
    // ACT：缓存关联不是无限“零版本”旁路：缓存命中已有 hash 直接复用不占新名额，
    // 首次采用的新内容仍占本槽内容版本名额（按实际 hash 去重），与正常预留同一把状态锁内裁决；
    // 超限或读不到真实内容 hash 时拒绝关联（零登记、零计费），并把明确 gap 落盘。
    if (input.cacheAssociated) {
      const { hashKeys, pendingSlots } = slotContentUsageKeys(record, slot);
      const used = hashKeys.size + pendingSlots;
      if (!registeredContentHash) {
        // ACT：fail-closed——内容 hash 读不到就无法证明是否已占名额，不能按 0 元放行。
        recordGap(record, {
          reason: "cacheCandidateContentHashUnverified",
          slot,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          detail: `${assetPath}：缓存关联登记前读不到真实文件内容 hash，无法核算内容版本名额；已拒绝关联（零登记、零计费）`,
        });
        return {
          rejected: true,
          code: "AGENT_CONTENT_VERSION_UNVERIFIED",
          message: `缓存命中候选无法登记：${assetPath} 读取不到真实文件内容 hash，不能核算内容版本名额；已拒绝关联、零登记、零计费。请确认缓存产物文件存在且可读后重试，或改为正常生成。`,
          slot, used, limit: productionContentVersionLimit,
        };
      }
      if (!hashKeys.has(`hash:${registeredContentHash}`) && used + 1 > productionContentVersionLimit) {
        recordGap(record, {
          reason: "cacheCandidateContentVersionLimit",
          slot,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          detail: `${assetPath}：缓存关联将新增第 ${used + 1} 个内容版本（上限 ${productionContentVersionLimit}），槽已用 ${used}；已拒绝关联（零登记、零计费）`,
        });
        return {
          rejected: true,
          code: "AGENT_CONTENT_VERSION_LIMIT",
          message: `内容版本配额已满：素材槽 ${slot} 已登记 ${used} 个不同内容版本（上限 ${productionContentVersionLimit}）；缓存命中候选 ${assetPath} 是新内容，首次采用仍需内容版本配额，已拒绝关联、零登记、零计费。请先复用该槽已有内容版本/缓存或保留现有差距；如确需继续，由用户显式确认新建制作/重新制作（保留旧制作与证据）。`,
          slot, used, limit: productionContentVersionLimit,
        };
      }
    }
    const slotAssets = Object.values(record.assets).filter(asset => asset.slot === slot).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const existing = Object.values(record.assets).find(asset => samePath(asset.path));
    const version = existing?.version ?? slotAssets.length + 1;
    // ACT: 只有 create 模式下的真正新候选才取代同槽旧版本（同身份同槽）；sync 模式是导出前幂等刷新，
    // 重复登记（任务重放、重复生成事件）也必须幂等：不能把同槽候选重置为 pendingQuality 或标 superseded。
    // 素材审查已关闭，登记即视为采用，create 模式的新候选照旧取代同槽旧版本。
    if (!existing && mode === "create") {
      for (const asset of slotAssets) {
        if (samePath(asset.path) || asset.status === "superseded") continue;
        asset.status = "superseded";
        asset.adopted = false;
        asset.updatedAt = at;
      }
    }
    const asset: ProductionAsset = existing ?? {
      path: assetPath,
      mediaType: input.mediaType,
      status: "pendingQuality",
      qualityRounds: input.qualityRounds ?? 0,
      attempts: input.qualityRounds ?? 0,
      slot,
      version,
      adopted: false,
      origin: input.origin,
      createdAt: at,
      updatedAt: at,
    };
    if (asset.path !== assetPath) {
      asset.path = assetPath;
      for (const [key, value] of Object.entries(record.assets)) if (value === asset && key !== assetPath) delete record.assets[key];
    }
    asset.mediaType = input.mediaType;
    asset.slot = slot;
    asset.origin = input.origin;
    asset.updatedAt = at;
    // ACT: 同一路径之后被真实登记（非缓存关联）时清除轻量标记，
    // 否则会永久不计内容版本、也不进待审质量队列。
    if (existing && !input.cacheAssociated) delete asset.cacheAssociated;
    if (!existing) {
      asset.createdAt = at;
      asset.version = version;
      asset.qualityRounds = input.qualityRounds ?? 0;
      asset.attempts = asset.qualityRounds;
      asset.adopted = false;
      asset.status = "pendingQuality";
      // ACT: 缓存关联候选：供评审/采用门按路径识别，但不占内容版本、不自动入待审队列。
      if (input.cacheAssociated) asset.cacheAssociated = true;
    }
    if (input.shotId) asset.shotId = input.shotId;
    if (input.taskId) asset.taskId = input.taskId;
    if (input.providerId) asset.providerId = input.providerId;
    if (input.modelId) asset.modelId = input.modelId;
    if (input.purpose) asset.purpose = input.purpose;
    if (input.prompt) asset.prompt = input.prompt;
    if (input.submittedPrompt) asset.submittedPrompt = input.submittedPrompt;
    if (input.strategyRevision) asset.strategyRevision = input.strategyRevision;
    if (input.adapterKey !== undefined) asset.adapterKey = input.adapterKey;
    if (input.appliedLessons?.length) asset.appliedLessons = input.appliedLessons;
    if (input.appliedLessonIds?.length) asset.appliedLessonIds = input.appliedLessonIds;
    if (input.references?.length) asset.references = input.references;
    // ACT: 生成时参考版本基线只在新生成/内容变化时固化；同步刷新、同内容重复登记、缓存关联不得改写它。
    const generationContentChanged = Boolean(existing && registeredContentHash && (
      (existing.contentHash && existing.contentHash !== registeredContentHash) || (!existing.contentHash && existing.review)
    ));
    const newGeneration = !existing
      || generationContentChanged
      || (mode === "create" && !input.cacheAssociated && Boolean(input.taskId) && existing?.taskId !== input.taskId)
      || (!asset.generationReferenceHashes && mode === "create" && !input.cacheAssociated && !existing?.review);
    // ACT：参考素材内容 hash 与登记同一提交落盘；后续 sync/重复登记会按当前参考内容刷新，
    // 参考图内容变化 → 新 hash → 新审查身份（允许新一轮），候选路径变化但内容/参考不变则身份不变。
    if (registeredReferenceHashes?.length) {
      asset.referenceHashes = registeredReferenceHashes;
      if (newGeneration) asset.generationReferenceHashes = registeredReferenceHashes;
      const unreadable = registeredReferenceHashes.filter(item => !item.hash);
      if (unreadable.length) {
        recordGap(record, {
          reason: "assetReferenceUnreadable",
          slot,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          detail: `${assetPath}：参考素材内容 hash 读不到/越界（${unreadable.map(item => item.path).join("、")}）；按缺证据登记，复用旧审查结论前必须重新核验`,
        });
      }
    }
    if (input.outputIndex !== undefined) asset.outputIndex = input.outputIndex;
    if (input.targetNodeId) asset.targetNodeId = input.targetNodeId;
    if (input.canvasPath) asset.canvasPath = input.canvasPath;
    if (scope.branchId) asset.branchId = scope.branchId;
    if (anchor) asset.anchor = anchor;
    if (input.frameRole) asset.frameRole = input.frameRole;
    if (input.assetId?.trim()) asset.assetId = input.assetId.trim();
    if (input.characterId?.trim()) asset.characterId = input.characterId.trim();
    if (input.view) asset.view = input.view;
    // ACT: 显式 [] 表示“确认无人物主体”，必须与旧记录缺声明区分；空数组也要落盘。
    if (input.subjectIds !== undefined) {
      asset.subjectIds = [...new Set(input.subjectIds.map(value => value.trim()).filter(Boolean))].sort();
    }
    if (input.subjectAnchors?.length) asset.subjectAnchors = input.subjectAnchors;
    if (registeredSubjectAnchorHashes?.length) asset.subjectAnchorHashes = registeredSubjectAnchorHashes;
    // ACT: 文件内容 hash 变化 = 旧审查通过失效：不能把新内容当成“已通过”；恢复原内容前采用门会拒绝。
    // 内容没变（重复登记/sync 刷新）只补记录 hash，不改变审查结论。
    if (registeredContentHash) {
      // ACT: 旧记录没有 contentHash 时无法证明旧审查对应哪份内容；已审候选再次登记按“身份未知”保守失效，
      // 只触发一次复审（复审成功后写回 contentHash），不让旧通过对新文件继续生效。
      const changed = generationContentChanged;
      asset.contentHash = registeredContentHash;
      asset.contentHashAt = at;
      if (changed && asset.review) {
        asset.status = "pendingQuality";
        asset.adopted = false;
        asset.contentStaleAt = at;
        asset.contentStaleReason = "contentChanged";
        recordGap(record, {
          reason: "assetContentChanged",
          slot,
          ...(asset.taskId ? { taskId: asset.taskId } : {}),
          detail: `${assetPath}：登记/刷新时发现内容与上次审查不一致（旧审查通过已失效，需重新审查）`,
        });
      }
    }
    // ACT: 素材独立审查已关闭：没有真实审查结论的候选只登记为可用，不再伪造审查通过；
    // 已有历史审查结论的保留原状态，内容已变更的旧结论不能用在新内容上。
    if (!asset.review || asset.contentStaleAt) asset.status = "registered";
    asset.adopted = true;
    record.assets[assetPath] = asset;
    return { productionId: record.productionId, asset: { ...asset }, created: !existing };
  });
  // ACT：拒绝发生在状态锁内，gap 已随本次写落盘；这里才抛 409，保证“零关联”与“留明确 gap”同时成立。
  if (result && "rejected" in result) {
    throw Object.assign(new Error(result.message), {
      status: 409,
      code: result.code,
      data: { slot: result.slot, used: result.used, requested: 1, limit: result.limit },
    });
  }
  if (result && !input.cacheAssociated && result.asset.status === "pendingQuality") {
    const control = sessionFile === workspaceProductionKey ? undefined : getAgentRunControlBySessionId(sessionFile);
    if (control) {
      const assetId = qualityAssetId(result.asset.path);
      control.qualityPending.add(assetId);
      control.qualitySlots.set(result.asset.slot, assetId);
      control.qualityAssetSlots.set(assetId, result.asset.slot);
      control.qualityAttempts.set(result.asset.slot, result.asset.qualityRounds);
      if (result.asset.taskId) control.qualityTaskIds.set(assetId, result.asset.taskId);
    }
  }
  return result;
}

export type ProductionQualityGate = {
  invalid: boolean;
};

function slotAssets(record: ProductionRecord, slot: string) {
  return Object.values(record.assets)
    .filter(asset => asset.slot === slot)
    .sort((left, right) => (left.version - right.version) || left.createdAt.localeCompare(right.createdAt));
}

/** 导出前确认制作记录本身可读；素材可用性由实际入片引用和文件 hash 校验。 */
export async function readProductionQualityGate(cwd: string, sessionFile: string, scope?: ProductionScope): Promise<ProductionQualityGate> {
  try {
    await loadWorkspaceProduction(cwd, sessionFile);
  } catch {
    // ACT: 只有明确没有制作记录（旧项目）才放行；记录损坏/读取异常无法证明状态，必须 fail-closed 并给可操作错误。
    return { invalid: true };
  }
  void scope;
  return { invalid: false };
}

/**
 * 历史状态口径（passed/selectedAtCap/capped）：只用于旧记录缺 adopted 字段时的迁移与展示分类。
 * ACT: 采用判定必须统一走 isAssetAdopted，禁止再用 status 或裸 adopted 布尔值另判。
 */
export function isAdoptedStatus(status: ProductionAssetStatus) {
  return status === "passed" || status === "selectedAtCap" || status === "capped";
}

/**
 * 素材采用判定的唯一入口：显式 adopted 值优先；只有缺该字段的旧记录才按历史状态迁移一次。
 * 「通过评审」与「被采用」是两件事：同槽历史通过版本可以保留 review.pass=true 而 adopted=false。
 */
export function isAssetAdopted(asset: { adopted?: boolean; status?: ProductionAssetStatus | string }): boolean {
  if (typeof asset.adopted === "boolean") return asset.adopted;
  return isAdoptedStatus(asset.status as ProductionAssetStatus);
}

/**
 * 素材独立审查已关闭：除已取代/已放弃的版本外，候选无需审查结论也可入轴、导出。
 * ACT: 只放宽审查结论前置，文件内容 hash 与已取代/已放弃状态仍然生效。
 */
export function isAssetUsableForCut(asset: { status?: string }) {
  return asset.status !== "superseded" && asset.status !== "abandoned";
}

/**
 * 入片素材的评审/锚点状态问题：没有 review 只表示没有审查结论，不是缺陷；
 * 历史真实存在的审查未通过（含 capped/selectedAtCap 上限选中）或人物锚点已失效仍要留下差距。
 * ACT: 保留候选原始 review.pass 与缺陷，只作为交付差距返回，不改写审查结论。
 */
export function cutAssetReviewIssues(asset: Pick<ProductionAsset, "status" | "review" | "subjectIds" | "references" | "subjectAnchors" | "capGap">): string[] {
  const reasons: string[] = [];
  const capped = asset.status === "selectedAtCap" || asset.status === "capped";
  if (capped) reasons.push("cappedSelected：达到上限选中的最佳版本，原始独立审查未通过，保留缺陷与差距（不声明合格）");
  if (!asset.review) {
    return reasons;
  }
  if (asset.review.pass !== true) {
    reasons.push(`reviewNotPassed：独立审查未通过${asset.review.score !== undefined ? `（评分 ${asset.review.score}）` : ""}，保留原始缺陷与差距`);
  }
  const anchorActive = asset.subjectIds?.length || asset.subjectAnchors?.length || asset.review.subjectAnchors?.length || asset.review.currentSubjectAnchors?.length
    || asset.references?.some(reference => Boolean(reference.subjectId));
  if (anchorActive) {
    const normalizeAnchorList = (anchors: SubjectAnchor[]) =>
      stableStringify(anchors.map(anchor => normalizedSubjectAnchor(anchor)).sort((left, right) => `${left.subjectId}:${left.path}`.localeCompare(`${right.subjectId}:${right.path}`)));
    if (asset.subjectAnchors?.length && asset.review.subjectAnchors?.length
      && normalizeAnchorList(asset.subjectAnchors) !== normalizeAnchorList(asset.review.subjectAnchors)) {
      reasons.push("subjectAnchorsChanged：审查时人物锚点与当前候选生成锚点不一致，旧结论已失效");
    }
    const anchorIssues = subjectAnchorIssues({
      ...(asset.subjectIds ? { subjectIds: asset.subjectIds } : {}),
      ...(asset.references ? { references: asset.references } : {}),
      ...(asset.subjectAnchors?.length ? { subjectAnchors: asset.subjectAnchors } : {}),
      ...(asset.review.currentSubjectAnchors?.length ? { currentSubjectAnchors: asset.review.currentSubjectAnchors } : {}),
    });
    reasons.push(...anchorIssues.map(issue => `subjectAnchor：${issue}`));
  }
  return reasons;
}

/**
 * 同槽只允许一个“当前采用版本”：多个 adopted 时按最近采用（updatedAt 最新，同时间取版本高）保留一个，
 * 其余只置 adopted=false，原始 status/review 保持不变（历史通过版本仍可审计，但不再能入轴/交付）。
 */
function canonicalizeAssetAdoption(assets: Record<string, ProductionAsset>) {
  const slots = new Map<string, ProductionAsset[]>();
  for (const asset of Object.values(assets)) {
    if (!isAssetAdopted(asset)) continue;
    slots.set(asset.slot, [...(slots.get(asset.slot) ?? []), asset]);
  }
  for (const candidates of slots.values()) {
    if (candidates.length < 2) continue;
    const winner = [...candidates].sort((left, right) =>
      (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "")
      || right.version - left.version
      || left.path.localeCompare(right.path))[0]!;
    for (const asset of candidates) {
      if (asset === winner) continue;
      asset.adopted = false;
    }
  }
}

type AdoptionLookup = {
  assets: ProductionAsset[];
  byPath: Map<string, ProductionAsset>;
  legacy: boolean;
  /** 制作记录里出现过的产物目录（含自定义 outputDirectory；节点产出目录也在此），用于识别生成目录未知引用。 */
  generatedDirectories: string[];
};

/**
 * 工作区级制作记录文件清单（`.agent/production/*.json`）。
 * ACT: legacy 兼容按“工作区是否有制作记录”判断，不能只看当前会话文件；目录读不出来时按“有记录”处理（fail-closed）。
 */
async function productionRecordFileNames(cwd: string): Promise<string[] | undefined> {
  try {
    const entries = await readdir(join(cwd, ".agent/production"), { withFileTypes: true });
    return entries.filter(entry => entry.isFile() && entry.name.endsWith(".json")).map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return undefined;
  }
}

/**
 * ACT: 导出任务重试入口按 exportTaskId 反查拥有该操作的制作记录会话键；
 * 只有未收尾制作才受内容/尝试上限约束，已收尾记录的重试按人工任务中心路径处理。
 */
export async function findProductionExportOwner(cwd: string, exportTaskId: string): Promise<{
  sessionFile: string; productionId: string; branchId?: string; /** ACT: 导出重试按完整归属写回操作记录，不能只靠会话回落。 */ canvasId?: string; canvasPath?: string; closed: boolean;
} | undefined> {
  const recordFiles = await productionRecordFileNames(cwd);
  for (const name of recordFiles ?? []) {
    const sessionFile = name.replace(/\.json$/, "");
    const inspected = await inspectProductionState(cwd, sessionFile);
    if (inspected.kind !== "ok" || !inspected.state) continue;
    for (const record of inspected.state.productions) {
      const owns = Object.values(record.operations).some(operation => operation.exportTaskId === exportTaskId)
        || record.exports.some(version => version.exportTaskId === exportTaskId);
      if (!owns) continue;
      return {
        sessionFile,
        productionId: record.productionId,
        ...(record.branchId ? { branchId: record.branchId } : {}),
        ...(record.canvasId ? { canvasId: record.canvasId } : {}),
        ...(record.canvasPath ? { canvasPath: record.canvasPath } : {}),
        closed: isClosed(record),
      };
    }
  }
  return undefined;
}

type WorkspaceProduction = {
  /** 当前会话的制作记录（可能不存在）。 */
  current?: ProductionState;
  /** 工作区全部制作记录，当前会话记录在前，其余会话/工作区级记录按文件名排序。 */
  states: ProductionState[];
  /** 工作区没有任何制作记录文件（旧项目兼容口径，不能用当前会话有无记录代替）。 */
  legacy: boolean;
};

function productionStateCorruptError() {
  // ACT: 损坏记录不再由普通写入口改名隔离后用空记录继续；需要人工修复或移出后才能继续付费/导出。
  return Object.assign(new Error("制作记录损坏，无法确认制作与候选状态；已阻止入轴/导出/自动恢复。请检查 .agent/production 下的记录文件：需要修复或人工移出后再继续。"), { code: "AGENT_PRODUCTION_STATE_CORRUPT" });
}

/** 权限/IO 读取失败同样是明确阻断：无法证明状态时不得当作“没有制作记录”放行。 */
function productionStateUnreadableError(reason: string) {
  return Object.assign(new Error(`制作记录无法读取（${reason}）；已阻止入轴/导出/自动恢复。请检查工作区权限与 .agent/production 目录。`), { code: "AGENT_PRODUCTION_STATE_UNREADABLE" });
}

const productionAssetsOf = (state: ProductionState) => state.productions.flatMap(record => Object.values(record.assets));
const isAdoptedLike = (asset: ProductionAsset) => isAssetAdopted(asset);

/**
 * 载入工作区全部制作记录（`*.json`，含 `_workspace.json`）。
 * ACT: 采用反查/导出闸门必须始终合并工作区全部记录，不能以“当前会话有没有制作记录”为开关：
 * 否则当前会话只要生成过自己的素材，其他会话/节点产物目录里的 superseded 候选就会被当成外部素材放行。
 * legacy 只按“工作区 0 个记录文件”判定；任一记录损坏都无法证明采用状态，按损坏 fail-closed。
 */
async function loadWorkspaceProduction(cwd: string, sessionFile: string): Promise<WorkspaceProduction> {
  const current = await readStateOrBlock(cwd, sessionFile);
  const recordFiles = await productionRecordFileNames(cwd);
  const legacy = recordFiles !== undefined && recordFiles.length === 0;
  const currentFile = `${basename(sessionFile)}.json`;
  const states: ProductionState[] = current ? [current] : [];
  for (const name of [...(recordFiles ?? [])].sort()) {
    if (name === currentFile) continue;
    const other = await readStateOrBlock(cwd, name.replace(/\.json$/, ""));
    if (other) states.push(other);
  }
  return { ...(current ? { current } : {}), states, legacy };
}

async function loadAdoptionLookup(cwd: string, sessionFile: string): Promise<AdoptionLookup> {
  const workspace = await loadWorkspaceProduction(cwd, sessionFile);
  const currentAssets = workspace.current ? productionAssetsOf(workspace.current) : [];
  const otherStates = workspace.current ? workspace.states.slice(1) : workspace.states;
  const otherAssets = otherStates.flatMap(productionAssetsOf);
  // ACT: 同一归一化路径的冲突以当前会话记录优先（当前会话已通过不能被其他记录的 superseded/failed 判成未采用）；
  // 当前会话没有该路径时，其他记录里已通过/已选中的候选优先（已通过候选跨会话继续可用），其余状态按记录顺序兜底。
  const ordered = [
    ...currentAssets,
    ...otherAssets.filter(isAdoptedLike),
    ...otherAssets.filter(asset => !isAdoptedLike(asset)),
  ];
  const assets: ProductionAsset[] = [];
  const byPath = new Map<string, ProductionAsset>();
  const seenAssets = new Set<ProductionAsset>();
  for (const asset of ordered) {
    if (seenAssets.has(asset)) continue;
    seenAssets.add(asset);
    const key = workspaceMediaAssetPath(cwd, asset.path);
    if (key && byPath.has(key)) continue;
    assets.push(asset);
    if (key) byPath.set(key, asset);
  }
  const generatedDirectories = [...new Set(assets.flatMap(asset => {
    const key = workspaceMediaAssetPath(cwd, asset.path);
    const separator = key?.lastIndexOf("/") ?? -1;
    return key && separator > 0 ? [key.slice(0, separator)] : [];
  }))];
  return { assets, byPath, legacy: workspace.legacy, generatedDirectories };
}

function adoptedSiblingOf(assets: ProductionAsset[], asset: ProductionAsset) {
  return assets.find(item => item.slot === asset.slot && isAssetAdopted(item) && item.path !== asset.path);
}

function notAdoptedError(asset: ProductionAsset, assets: ProductionAsset[]): Error {
  const adopted = adoptedSiblingOf(assets, asset);
  const abandoned = asset.status === "abandoned";
  const suggestion = abandoned
    ? "该候选已被显式放弃；放弃只解除该候选的闸门，时间轴仍引用它时导出预检会继续拒绝。请从时间轴移除该片段、静音所在轨道，或重新链接到当前可用的版本。"
    : adopted
      ? `请改用当前可用的版本：${adopted.path}`
      : "请改用当前可用的版本，或重新生成候选后再导出。";
  // ACT: 图片请求没有首/尾关键帧字段；同 shot 两张关键帧若共用一槽会互相取代。
  // 优先用不同 targetNodeId（画布输出节点）分槽；仍共用同槽时在报错里明确提示，不能静默覆盖已通过候选。
  const keyframeHint = asset.mediaType === "image" && adopted && !asset.targetNodeId
    ? " 注意：同一镜头的首/尾关键帧需要显式区分——请分别生成到不同的 targetNodeId（画布输出节点）或显式传入 assetKey，避免共用同一素材槽。"
    : "";
  return Object.assign(new Error(`候选 ${asset.path}（${asset.status}）当前不可入轴/导出。${suggestion}${keyframeHint}`), {
    code: "AGENT_ASSET_NOT_ADOPTED",
    data: { path: asset.path, status: asset.status, slot: asset.slot, ...(adopted ? { adoptedPath: adopted.path } : {}) },
  });
}

function missingGeneratedError(path: string): Error {
  return Object.assign(new Error(`生成产物 ${path} 不在制作记录中，无法确认它是当前可用的生成候选；已阻止入轴/导出。请重新生成，或改用工作区里已有的可用素材。`), {
    code: "AGENT_ASSET_NOT_ADOPTED",
    data: { path },
  });
}

function unresolvedNodeError(nodeId: string): Error {
  return Object.assign(new Error(`素材引用只给了 nodeId=${nodeId} 而没有 path/canvasPath，无法反查画布输出，制作记录里也查不到该节点产物；已阻止入轴/导出。请提供真实素材路径，或提供 canvasPath 让服务端读取该画布节点输出。`), {
    code: "AGENT_ASSET_NOT_ADOPTED",
    data: { nodeId },
  });
}

/** 按画布节点输出反查引用路径（assetRef 缺省 path 时使用；读取失败按无法反查处理）。 */
async function resolveCanvasReferencePaths(cwd: string, canvasPath: string | undefined, selector: { nodeId?: string; assetId?: string }) {
  if (!canvasPath) return [] as string[];
  const safe = workspaceMediaAssetPath(cwd, canvasPath);
  if (!safe) return [] as string[];
  let document: { easyvideogenCanvas?: unknown; nodes?: unknown[] } | undefined;
  try {
    document = JSON.parse(await readFile(resolve(cwd, safe), "utf8"));
  } catch { return [] as string[]; }
  if (!document || document.easyvideogenCanvas !== true || !Array.isArray(document.nodes)) return [] as string[];
  const paths = new Set<string>();
  for (const item of document.nodes) {
    const node = item as { id?: unknown; data?: { outputs?: Record<string, { value?: { url?: unknown; path?: unknown; assetId?: unknown; id?: unknown } }> } };
    const id = typeof node?.id === "string" ? node.id : "";
    const outputs = Object.values(node?.data?.outputs ?? {});
    const matchesNode = Boolean(selector.nodeId && id === selector.nodeId);
    const matchesAsset = selector.assetId
      ? id === selector.assetId || outputs.some(output => output?.value?.assetId === selector.assetId || output?.value?.id === selector.assetId)
      : false;
    if (!matchesNode && !matchesAsset) continue;
    for (const output of outputs) {
      for (const value of [output?.value?.url, output?.value?.path]) {
        if (typeof value !== "string" || !value) continue;
        const key = workspaceMediaAssetPath(cwd, value);
        if (key) paths.add(key);
      }
    }
  }
  return [...paths];
}

type TimelineRef = { path?: string; nodeId?: string; assetId?: string; shotId?: string; canvasPath?: string; kind?: string };

type RefResolution = { asset?: ProductionAsset; missingPath?: string; ambiguousShot?: string; unresolvedNode?: string; adoptedPath?: string };

/**
 * 把时间轴引用解析到制作记录候选：
 * - 有 path：精确（归一化后）匹配；
 * - 无 path：按 nodeId/assetId 反查画布节点输出，再按 targetNodeId / shotId+mediaType 反查记录；
 * - 生成目录里的文件查不到记录 → missingPath（不能静默放行）；外部/手工资产 → 空结果（按既有策略放行）。
 * ACT: 缺省 path 且只有 nodeId、又没有 canvasPath（或画布反查不到输出）时不能 fail-open：
 * 画布节点产出都是生成素材，反查不到就必须 fail-closed 并给出可操作错误。
 */
async function resolveTimelineRefAsset(cwd: string, lookup: AdoptionLookup, ref: TimelineRef, mediaType: ProductionAssetMediaType): Promise<RefResolution> {
  if (ref.path) {
    const key = workspaceMediaAssetPath(cwd, ref.path);
    if (!key) return { missingPath: `${ref.path}（不是工作区相对路径）` };
    const asset = lookup.byPath.get(key);
    if (asset) return { asset };
    return isGeneratedMediaAssetPath(key, lookup.generatedDirectories) ? { missingPath: ref.path } : {};
  }
  if (ref.nodeId || ref.assetId) {
    const paths = await resolveCanvasReferencePaths(cwd, ref.canvasPath, { ...(ref.nodeId ? { nodeId: ref.nodeId } : {}), ...(ref.assetId ? { assetId: ref.assetId } : {}) });
    for (const path of paths) {
      const asset = lookup.byPath.get(path);
      if (asset) return { asset };
      if (isGeneratedMediaAssetPath(path, lookup.generatedDirectories)) return { missingPath: path };
    }
    if (ref.nodeId && !ref.canvasPath) {
      // 只能按制作记录里的 targetNodeId 反查；查不到就拒绝，不能把未知生成引用当外部素材放行。
      const nodeMatches = lookup.assets.filter(asset => asset.targetNodeId === ref.nodeId && asset.mediaType === mediaType
        && asset.status !== "superseded" && asset.status !== "abandoned");
      const adopted = nodeMatches.find(asset => isAssetAdopted(asset));
      if (adopted) return { asset: adopted };
      if (nodeMatches.length === 1) return { asset: nodeMatches[0] };
      if (nodeMatches.length > 1) return { ambiguousShot: `nodeId:${ref.nodeId}` };
      return { unresolvedNode: ref.nodeId };
    }
  }
  if (ref.shotId) {
    const matches = lookup.assets.filter(asset => asset.shotId === ref.shotId && asset.mediaType === mediaType
      && asset.status !== "superseded" && asset.status !== "abandoned");
    if (matches.length) {
      const adopted = matches.find(asset => isAssetAdopted(asset));
      // ACT: 没有 path 就无法确认引用的是哪个候选版本（即使槽内已有 adopted 版本）；
      // 不能静默放行，必须要求引用给出真实路径或采用版本路径。
      return { ambiguousShot: ref.shotId, ...(adopted ? { adoptedPath: adopted.path } : {}) };
    }
  }
  return {};
}

/**
 * 内容 hash 复核结果：
 * - ok：与登记/审查时一致（旧审查通过继续有效）；
 * - changed：文件内容已变（旧通过失效，已标 stale 并写 gap）；
 * - missing：文件缺失/不可读（无法证明仍是通过审查的同一份内容）；
 * - unreadable：读文件 hash 失败（权限/IO），同样不能证明内容未变，采用门/导出必须按 violation 拒绝。
 */
type AssetContentCheck = { state: "ok" | "changed" | "missing" | "unreadable"; expectedHash?: string; actualHash?: string };

type AssetContentOwner = { recordSessionFile: string; productionId: string };

async function findAssetContentOwner(cwd: string, sessionFile: string, assetPath: string): Promise<AssetContentOwner | undefined> {
  const state = await readStateOrBlock(cwd, sessionFile);
  const normalized = workspaceMediaAssetPath(cwd, assetPath) ?? normalizeMediaAssetPath(assetPath);
  const matches = (asset: ProductionAsset) => (workspaceMediaAssetPath(cwd, asset.path) ?? normalizeMediaAssetPath(asset.path)) === normalized;
  const local = state?.productions.find(record => Object.values(record.assets).some(matches));
  if (local) return { recordSessionFile: sessionFile, productionId: local.productionId };
  const recordFiles = await productionRecordFileNames(cwd);
  for (const name of [...(recordFiles ?? [])].sort()) {
    if (name === `${basename(sessionFile)}.json`) continue;
    const other = await readStateOrBlock(cwd, name.replace(/\.json$/, ""));
    const record = other?.productions.find(item => Object.values(item.assets).some(matches));
    if (record) return { recordSessionFile: name.replace(/\.json$/, ""), productionId: record.productionId };
  }
  return undefined;
}

async function updateAssetContentRecord(cwd: string, owner: AssetContentOwner, assetPath: string, mutate: (asset: ProductionAsset, record: ProductionRecord) => void) {
  const normalized = workspaceMediaAssetPath(cwd, assetPath) ?? normalizeMediaAssetPath(assetPath);
  await updateState(cwd, owner.recordSessionFile, state => {
    const record = state.productions.find(item => item.productionId === owner.productionId);
    if (!record) return;
    const asset = Object.values(record.assets).find(item => (workspaceMediaAssetPath(cwd, item.path) ?? normalizeMediaAssetPath(item.path)) === normalized);
    if (!asset) return;
    mutate(asset, record);
  });
}

/**
 * 采用门/导出前复核候选内容：文件内容与登记/审查时的 contentHash 必须一致。
 * ACT: 只查路径和“通过状态”会让替换后的文件继续沿用旧质检通过；这里按真实内容 hash 重算。
 * 旧记录没有 contentHash 时首次补记（迁移），之后替换即可识别。内容恢复原样后采用门重新放行（不算新审查）。
 */
export async function verifyProductionAssetContent(cwd: string, sessionFile: string, asset: ProductionAsset): Promise<AssetContentCheck> {
  const target = resolve(cwd, asset.path);
  let actualHash: string;
  try {
    actualHash = await fileContentHash(target);
  } catch {
    // ACT: 读 hash 失败（缺失/权限/IO）不能当成“内容未变”放行——无法证明仍是审查通过的那份内容，
    // 返回 unreadable 由采用门/导出预检按 violation 拒绝（缺失也不在这里吞掉）。
    return { state: "unreadable" };
  }
  if (!asset.contentHash) {
    // ACT: 旧记录首次复核时补记 hash；这只是迁移，不改变审查结论。
    try {
      const owner = await findAssetContentOwner(cwd, sessionFile, asset.path);
      if (owner) {
        await updateAssetContentRecord(cwd, owner, asset.path, targetAsset => {
          targetAsset.contentHash = actualHash;
          targetAsset.contentHashAt = nowIso();
        });
      }
    } catch (error) {
      console.warn("[agent] 补记素材内容 hash 失败：", error);
    }
    asset.contentHash = actualHash;
    return { state: "ok", actualHash };
  }
  if (asset.contentHash === actualHash) {
    if (asset.contentStaleAt) {
      try {
        const owner = await findAssetContentOwner(cwd, sessionFile, asset.path);
        if (owner) {
          await updateAssetContentRecord(cwd, owner, asset.path, targetAsset => {
            delete targetAsset.contentStaleAt;
            delete targetAsset.contentStaleReason;
          });
        }
      } catch (error) {
        console.warn("[agent] 清除素材内容失效标记失败：", error);
      }
      delete asset.contentStaleAt;
      delete asset.contentStaleReason;
    }
    return { state: "ok", expectedHash: asset.contentHash, actualHash };
  }
  // ACT: 内容变了旧通过失效：标 stale（保留原状态与历史审查记录供审计）+ 写 gap，由调用方拒绝入轴/导出。
  const at = nowIso();
  asset.contentStaleAt = at;
  asset.contentStaleReason = "contentChanged";
  try {
    const owner = await findAssetContentOwner(cwd, sessionFile, asset.path);
    if (owner) {
      await updateAssetContentRecord(cwd, owner, asset.path, (targetAsset, record) => {
        targetAsset.contentStaleAt = targetAsset.contentStaleAt ?? at;
        targetAsset.contentStaleReason = "contentChanged";
        recordGap(record, {
          reason: "assetContentChanged",
          slot: targetAsset.slot,
          ...(targetAsset.taskId ? { taskId: targetAsset.taskId } : {}),
          detail: `${targetAsset.path}：文件内容与审查时不一致（${asset.contentHash?.slice(0, 16)} → ${actualHash.slice(0, 16)}），旧审查通过已失效；恢复原内容或重新审查后才能入轴/导出`,
        });
      });
    } else {
      // 工作区级记录都找不到时也要留可审计 gap（采用门仍会拒绝）。
      await recordProductionGap(cwd, sessionFile, { reason: "assetContentChanged", slot: asset.slot, detail: `${asset.path}：文件内容与审查时不一致，旧审查通过已失效` }).catch(() => {});
    }
  } catch (error) {
    console.warn("[agent] 记录素材内容变化失败：", error);
  }
  return { state: "changed", expectedHash: asset.contentHash, actualHash };
}

function assetContentChangedError(check: AssetContentCheck, asset: ProductionAsset): Error {
  const detail = check.state === "changed"
    ? `文件内容已被替换（审查时 hash ${check.expectedHash?.slice(0, 16) ?? "无"}，当前 ${check.actualHash?.slice(0, 16) ?? "无"}）`
    : `文件缺失或不可读，无法证明仍是审查通过的那份内容（登记 hash ${check.expectedHash?.slice(0, 16) ?? "无"}）`;
  return Object.assign(new Error(`素材 ${asset.path} ${detail}；旧审查通过已失效，已记录 assetContentChanged gap 并阻止入轴/导出。请恢复原文件内容，或重新生成/重新审查新内容后再用。`), {
    code: "AGENT_ASSET_CONTENT_CHANGED",
    data: { path: asset.path, slot: asset.slot, expectedHash: check.expectedHash, actualHash: check.actualHash },
  });
}

/**
 * 时间轴采用门：制作记录中的候选必须已 adopted；槽已有 adopted 时拒绝 pending/failed 版本。
 * ACT: 同时复核真实文件内容 hash（内容被替换后旧通过失效）。
 */
export async function assertMediaAssetAdopted(cwd: string, sessionFile: string, input: { assetPath?: string; assetId?: string; nodeId?: string; shotId?: string; mediaType?: ProductionAssetMediaType; canvasPath?: string; scope?: ProductionScope }) {
  // ACT: 字幕文本引用没有文件路径（正文在片段 name 里），字幕槽由时间轴快照登记后走记录级闸门，不在这里误伤。
  if (!input.assetPath && input.mediaType === "subtitle") return;
  const lookup = await loadAdoptionLookup(cwd, sessionFile);
  // ACT: 旧项目没有制作记录时保持既有行为（外部/手工素材可入轴）；一旦有制作记录，生成目录里的未知引用必须拒绝。
  if (lookup.legacy && lookup.assets.length === 0) return;
  if (input.assetPath) {
    const key = workspaceMediaAssetPath(cwd, input.assetPath);
    if (!key) throw Object.assign(new Error(`素材路径不是工作区内的合法相对路径：${input.assetPath}`), { code: "AGENT_ASSET_PATH_INVALID" });
    const asset = lookup.byPath.get(key);
    if (asset) {
      if (!isAssetUsableForCut(asset)) throw notAdoptedError(asset, lookup.assets);
      const content = await verifyProductionAssetContent(cwd, sessionFile, asset);
      if (content.state !== "ok") throw assetContentChangedError(content, asset);
      return;
    }
    if (isGeneratedMediaAssetPath(key, lookup.generatedDirectories)) throw missingGeneratedError(input.assetPath);
    return;
  }
  const mediaType = input.mediaType ?? "video";
  const resolution = await resolveTimelineRefAsset(cwd, lookup, {
    ...(input.assetId ? { assetId: input.assetId } : {}),
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(input.shotId ? { shotId: input.shotId } : {}),
    ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
  }, mediaType);
  if (resolution.asset) {
    if (!isAssetUsableForCut(resolution.asset)) throw notAdoptedError(resolution.asset, lookup.assets);
    const content = await verifyProductionAssetContent(cwd, sessionFile, resolution.asset);
    if (content.state !== "ok") throw assetContentChangedError(content, resolution.asset);
    return;
  }
  if (resolution.missingPath) throw missingGeneratedError(resolution.missingPath);
  if (resolution.unresolvedNode) throw unresolvedNodeError(resolution.unresolvedNode);
  if (resolution.ambiguousShot) {
    const suggestion = resolution.adoptedPath ? `请改用已通过/已选中的版本：${resolution.adoptedPath}` : "请先对该槽完成独立审查";
    throw Object.assign(new Error(`素材引用只给了 shotId=${resolution.ambiguousShot} 而没有 path，无法确认它对应哪个候选版本（未被采用，已阻止入轴/导出）。请提供真实素材路径，或使用 adopted 版本。${suggestion}`), {
      code: "AGENT_ASSET_NOT_ADOPTED",
      data: { shotId: resolution.ambiguousShot, ...(resolution.adoptedPath ? { adoptedPath: resolution.adoptedPath } : {}) },
    });
  }
  // 制作记录里查不到、且不属于生成目录：外部/手工资产按既有策略放行。
}

/**
 * 导出前对“实际要导出的 canvasPath 时间轴快照”逐条交叉校验视觉/音频引用：
 * 采用门只看制作记录槽，导出还可以指定别的 canvasPath；这里按真实入片引用再校验一次，防止旧 failed/superseded 候选混入成片。
 */
export async function assertTimelineMediaAdopted(cwd: string, sessionFile: string, input: { canvasPath: string }) {
  const lookup = await loadAdoptionLookup(cwd, sessionFile);
  // ACT: 明确没有制作记录的旧项目不做生成产物来源校验（无法证明是本次无人值守产出）；有记录时逐条交叉校验。
  if (lookup.legacy && lookup.assets.length === 0) return;
  const snapshot = await readTimelineSnapshot(cwd, input.canvasPath).catch(() => undefined);
  if (!snapshot || snapshot.status !== "loaded") {
    throw Object.assign(new Error(`无法读取要导出的时间轴快照（${input.canvasPath}），不能完成素材采用校验；请先打开或修复该时间轴后重试`), { code: "AGENT_TIMELINE_SNAPSHOT_UNAVAILABLE" });
  }
  const violations: string[] = [];
  const contentViolations: string[] = [];
  for (const track of snapshot.timeline.tracks) {
    if (track.hidden) continue;
    if (track.kind !== "video" && track.kind !== "audio") continue;
    if (track.kind === "audio" && track.muted) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      const ref = clip.assetRef as TimelineRef;
      if (!ref || ref.kind === "text") continue;
      const mediaType: ProductionAssetMediaType = ref.kind === "audio" ? "audio" : ref.kind === "image" ? "image" : "video";
      const resolution = await resolveTimelineRefAsset(cwd, lookup, ref, mediaType);
      if (resolution.asset) {
        if (!isAssetUsableForCut(resolution.asset)) {
          const adopted = adoptedSiblingOf(lookup.assets, resolution.asset);
          const hint = resolution.asset.status === "abandoned"
            ? "；该候选已被显式放弃，放弃只解除候选闸门，时间轴仍引用它时导出会继续拒绝，请从时间轴移除/静音/重链到已通过版本"
            : adopted ? `；应改用 ${adopted.path}` : "";
          violations.push(`片段 ${clip.id} 引用了未采用候选 ${resolution.asset.path}（${resolution.asset.status}）${hint}`);
          continue;
        }
        // ACT: 逐引用重算真实文件内容 hash；内容被替换后旧审查通过失效，阻止导出。
        const content = await verifyProductionAssetContent(cwd, sessionFile, resolution.asset);
        if (content.state !== "ok") contentViolations.push(`片段 ${clip.id} 引用的素材 ${resolution.asset.path} ${content.state === "changed" ? "文件内容已被替换" : "文件缺失/不可读"}（审查 hash ${content.expectedHash?.slice(0, 16) ?? "无"}，当前 ${content.actualHash?.slice(0, 16) ?? "无"}）`);
        continue;
      }
      if (resolution.missingPath) {
        violations.push(`片段 ${clip.id} 引用的生成产物不在制作记录中：${resolution.missingPath}`);
        continue;
      }
      if (resolution.unresolvedNode) {
        violations.push(`片段 ${clip.id} 只给了 nodeId=${resolution.unresolvedNode} 而没有真实路径/canvasPath，无法反查画布输出，也不能确认引用的是哪个候选版本`);
        continue;
      }
      if (resolution.ambiguousShot) {
        violations.push(`片段 ${clip.id} 只给了 shotId=${resolution.ambiguousShot} 而没有真实路径，无法确认引用的是哪个候选版本`);
      }
    }
  }
  if (contentViolations.length) {
    throw Object.assign(new Error(`导出前素材内容校验失败：${contentViolations.slice(0, 10).join("；")}。文件内容与登记时不一致（或文件缺失），当前候选不可用；请恢复原内容或重新生成后再导出。`), {
      code: "AGENT_ASSET_CONTENT_CHANGED",
      data: { canvasPath: input.canvasPath, violations: contentViolations },
    });
  }
  if (violations.length) {
    throw Object.assign(new Error(`导出前素材引用校验失败：${violations.slice(0, 10).join("；")}。时间轴只能引用当前可用的版本；请改用可用版本、重新生成，或从时间轴移除引用后再导出。`), {
      code: "AGENT_ASSET_NOT_ADOPTED",
      data: { canvasPath: input.canvasPath, violations },
    });
  }
}

export type AbandonAssetResult = { slot: string; reason: string; abandoned: { path: string; assetId: string }[] };

/**
 * 显式放弃/归档一个无法继续的素材槽：服务端校验槽内没有 adopted 候选、只放弃 failed/pendingQuality 候选，
 * 记录可审计 gap（assetSlotAbandoned），之后该槽不再阻断导出。不能用来让“失败也放行”通过审查结论。
 * ACT: 放弃只解除该候选/槽的记录级闸门；时间轴仍引用被放弃候选时，导出预检会继续拒绝（需移除/静音/重链）。
 */
export async function abandonProductionAsset(cwd: string, sessionFile: string, input: { assetPath?: string; slot?: string; taskId?: string; reason: string; scope?: ProductionScope }): Promise<AbandonAssetResult> {
  const reason = input.reason.trim();
  if (reason.length < 8) {
    throw Object.assign(new Error("放弃素材槽必须给出可审计的原因（至少 8 个字符），并记录到制作记录 gaps"), { code: "AGENT_ASSET_ABANDON_REASON" });
  }
  const normalizedPath = input.assetPath ? workspaceMediaAssetPath(cwd, input.assetPath) : undefined;
  const pick = (assets: ProductionAsset[]) => {
    if (input.assetPath) {
      return normalizedPath ? assets.find(asset => workspaceMediaAssetPath(cwd, asset.path) === normalizedPath) : assets.find(asset => asset.path === input.assetPath);
    }
    if (input.taskId) return assets.filter(asset => asset.taskId === input.taskId).sort((left, right) => right.version - left.version)[0];
    if (input.slot) return assets.filter(asset => asset.slot === input.slot && (asset.status === "failed" || asset.status === "pendingQuality")).sort((left, right) => right.version - left.version)[0];
    return undefined;
  };
  const state = await readStateOrBlock(cwd, sessionFile);
  let ownerFile = sessionFile;
  let ownerProductionId: string | undefined;
  let target: ProductionAsset | undefined;
  const currentRecord = state ? findActiveProduction(state, resolveScope(sessionFile, input.scope)) : undefined;
  if (currentRecord) {
    target = pick(Object.values(currentRecord.assets));
    if (target) ownerProductionId = currentRecord.productionId;
  }
  if (!target) {
    // ACT: 与审查一致，工作区级记录（_workspace 手动画布产物/其他会话候选）也必须能显式放弃，否则会永久阻断导出。
    const workspace = await loadWorkspaceProduction(cwd, sessionFile);
    for (const state of workspace.states) {
      if (workspace.current && state === workspace.current) continue;
      for (const candidateRecord of [...state.productions].reverse()) {
        const asset = pick(Object.values(candidateRecord.assets));
        if (!asset) continue;
        ownerFile = state.sessionFile;
        ownerProductionId = candidateRecord.productionId;
        target = asset;
        break;
      }
      if (target) break;
    }
  }
  if (!target || !ownerProductionId) {
    throw Object.assign(new Error(`要放弃的候选不在当前或工作区制作记录中：${input.assetPath ?? input.slot ?? input.taskId ?? "未指定"}`), { code: "AGENT_QUALITY_UNKNOWN_ASSET" });
  }
  return updateState(cwd, ownerFile, state => {
    const record = state.productions.find(item => item.productionId === ownerProductionId);
    if (!record) throw Object.assign(new Error("候选所属制作记录已变化，请重新读取进度后再放弃"), { code: "AGENT_QUALITY_UNKNOWN_ASSET" });
    const assets = Object.values(record.assets);
    const resolvedTarget = pick(assets);
    if (!resolvedTarget) throw Object.assign(new Error(`要放弃的候选不在当前制作记录中：${input.assetPath ?? input.slot ?? input.taskId ?? "未指定"}`), { code: "AGENT_QUALITY_UNKNOWN_ASSET" });
    const candidates = slotAssets(record, resolvedTarget.slot).filter(asset => asset.status !== "superseded");
    if (candidates.some(asset => isAssetAdopted(asset))) {
      throw Object.assign(new Error(`素材槽 ${resolvedTarget.slot} 已有通过/上限选中的版本，不能放弃；请直接使用已 adopted 的候选，或按用户明确的新要求新建制作`), { code: "AGENT_ASSET_ABANDON_ADOPTED" });
    }
    if (resolvedTarget.status !== "failed" && resolvedTarget.status !== "pendingQuality") {
      throw Object.assign(new Error(`候选 ${resolvedTarget.path} 当前状态为 ${resolvedTarget.status}，只有未通过的 failed/pendingQuality 候选可以显式放弃`), { code: "AGENT_ASSET_ABANDON_STATUS", data: { path: resolvedTarget.path, status: resolvedTarget.status } });
    }
    const at = nowIso();
    const abandoned: AbandonAssetResult["abandoned"] = [];
    for (const asset of candidates) {
      if (asset.status !== "failed" && asset.status !== "pendingQuality") continue;
      asset.status = "abandoned";
      asset.adopted = false;
      asset.abandonedAt = at;
      asset.abandonReason = reason;
      asset.updatedAt = at;
      abandoned.push({ path: asset.path, assetId: qualityAssetId(asset.path) });
    }
    recordGap(record, {
      reason: "assetSlotAbandoned",
      slot: resolvedTarget.slot,
      detail: `放弃槽内候选：${abandoned.map(item => item.path).join("、")}；原因：${reason}`,
    });
    return { slot: resolvedTarget.slot, reason, abandoned };
  });
}

/** 达到 10 轮上限并已选出最佳候选后，不再自动重生成同一槽（模型传 force 也不能绕过）。 */
export async function assertSlotRegenerationAllowed(cwd: string, sessionFile: string, input: { slot: string; scope?: ProductionScope }) {
  const state = await readProductionState(cwd, sessionFile);
  if (!state) return;
  const record = findActiveProduction(state, resolveScope(sessionFile, input.scope));
  if (!record) return;
  const selected = Object.values(record.assets).find(asset => asset.slot === input.slot && asset.status === "selectedAtCap");
  if (!selected) return;
  throw Object.assign(new Error(`素材槽 ${input.slot} 已到 10 轮上限并选中第 ${selected.version} 版（${selected.path}）；该槽内容版本配额已满（${productionContentVersionLimit}/${productionContentVersionLimit}），不会自动重生成，模型传 force 也不能绕过。请使用该版本入轴/导出并保留差距；如用户明确要求继续改进，请由用户显式选择新建制作/重新制作（保留旧制作与证据），不能在自动流程里自行重生成或新建制作重置配额。`), {
    code: "AGENT_SLOT_CAP_REACHED",
    data: { slot: input.slot, path: selected.path, version: selected.version, score: selected.review?.score },
  });
}

/**
 * 导出前把时间轴里的既有字幕/音频登记为独立素材槽：
 * - 字幕：文本+时码来自时间轴快照（无服务端 ASR 时如实标注，不冒充转写）；
 * - 音频：真实文件路径 + ffprobe 声轨/时长/响度证据。
 * 返回本次新登记为 pendingQuality 的候选，供导出闸门阻断后提示主 Agent 逐个请求审查。
 */
export async function syncTimelineMediaCandidates(cwd: string, sessionFile: string, input: { canvasPath?: string; branchId?: string; scope?: ProductionScope }) {
  const registered: ProductionAsset[] = [];
  if (!input.canvasPath) return { registered };
  const snapshot = await readTimelineSnapshot(cwd, input.canvasPath).catch(() => undefined);
  if (!snapshot || snapshot.status !== "loaded") return { registered };
  const scope: ProductionScope = { ...resolveScope(sessionFile, input.scope), canvasPath: input.canvasPath };
  const branchId = scope.branchId;
  const timebase = snapshot.timeline.timebase;
  const lookup = await loadAdoptionLookup(cwd, sessionFile);
  const cueGroups = new Map<string, { shotId?: string; cues: { clipId: string; text: string; startMs: number; endMs: number }[] }>();
  const audioClips: { clipId: string; path: string; shotId?: string }[] = [];
  for (const track of snapshot.timeline.tracks) {
    if (track.hidden) continue;
    if (track.kind === "text") {
      for (const clip of track.clips) {
        if (clip.enabled === false) continue;
        const text = clipText(clip).trim();
        if (!text) continue;
        const shotId = clip.assetRef.shotId?.trim() || undefined;
        const key = shotId ?? "__untagged";
        const group = cueGroups.get(key) ?? { ...(shotId ? { shotId } : {}), cues: [] };
        group.cues.push({
          clipId: clip.id,
          text,
          startMs: Math.round((clip.start.ticks / timebase) * 1000),
          endMs: Math.round(((clip.start.ticks + clip.duration.ticks) / timebase) * 1000),
        });
        cueGroups.set(key, group);
      }
    } else if (track.kind === "audio" && !track.muted) {
      for (const clip of track.clips) {
        if (clip.enabled === false || !clip.assetRef.path) continue;
        audioClips.push({ clipId: clip.id, path: clip.assetRef.path, ...(clip.assetRef.shotId ? { shotId: clip.assetRef.shotId } : {}) });
      }
    }
  }
  for (const [key, group] of cueGroups) {
    const cues = group.cues.sort((left, right) => left.startMs - right.startMs);
    const shotPart = group.shotId ?? `canvas:${qualityAssetId(input.canvasPath)}`;
    const slot = mediaAssetSlot({ branchId, shotId: shotPart, purpose: "subtitle", mediaType: "subtitle" });
    const contentHash = subtitleCuesHash(cues);
    const manifestPath = `.agent/production/subtitles/sub-${qualityAssetId(`${slot}\u0000${contentHash}`)}.json`;
    await mkdir(join(cwd, ".agent/production/subtitles"), { recursive: true });
    await writeAtomic(join(cwd, manifestPath), `${JSON.stringify({ version: 1, canvasPath: input.canvasPath, branchId, ...(group.shotId ? { shotId: group.shotId } : {}), cues, contentHash }, null, 2)}\n`, { mode: 0o600 });
    const result = await registerProductionAsset(cwd, sessionFile, {
      path: manifestPath,
      mediaType: "subtitle",
      origin: "tool",
      slot,
      ...(group.shotId ? { shotId: group.shotId } : {}),
      purpose: "subtitle",
      prompt: cues.map(cue => cue.text).join(" / ").slice(0, 2000),
      scope,
    }).catch(error => {
      console.warn("[agent] 字幕候选登记失败：", error);
      return undefined;
    });
    if (result && result.asset.status === "pendingQuality") registered.push(result.asset);
    void key;
  }
  for (const clip of audioClips) {
    const exists = await fileExists(cwd, clip.path);
    if (!exists) continue;
    // ACT: 既有音频的槽身份必须带真实素材身份（归一化路径 hash），不能只用 shotId：
    // 同镜头配音+音效等多段是不同素材，必须各自独立成槽、独立结论。
    const materialKey = workspaceMediaAssetPath(cwd, clip.path) ?? normalizeMediaAssetPath(clip.path);
    // ACT: 用户直接拖入的音频是可信输入，不是生成候选；已有制作记录或生成目录之外的文件不登记、不待审。
    if (!lookup.byPath.has(materialKey) && !isGeneratedMediaAssetPath(materialKey, lookup.generatedDirectories)) continue;
    const slot = mediaAssetSlot({ branchId, shotId: clip.shotId ?? `asset:${qualityAssetId(clip.path)}`, purpose: "audio", mediaType: "audio", materialKey });
    const result = await registerProductionAsset(cwd, sessionFile, {
      path: clip.path,
      mediaType: "audio",
      origin: "tool",
      slot,
      mode: "sync",
      ...(clip.shotId ? { shotId: clip.shotId } : {}),
      purpose: "audio",
      scope,
    }).catch(error => {
      console.warn("[agent] 音频候选登记失败：", error);
      return undefined;
    });
    if (result && result.asset.status === "pendingQuality") registered.push(result.asset);
    void clip.clipId;
  }
  return { registered };
}

/**
 * ACT: 读取某导出版本冻结的入片清单证据。缺失/损坏/不可读/旧版/被改写/内容变化都显式失败，
 * 调用方不得再回退“当前时间轴 + revision 相等”自动通过；旧导出只能重导/重核后才能通过。
 */
export type ProductionExportSourceEntriesResult =
  | { ok: true; entries: ExportSourceEntry[]; entryHash: string; revision: string }
  | { ok: false; reason: "missing" | "corrupt" | "unreadable" | "legacy" | "unverified" | "contentChanged" | "modified" | "stale"; detail?: string };

export async function productionExportSourceEntries(cwd: string, version: ProductionExportVersion | undefined): Promise<ProductionExportSourceEntriesResult> {
  if (!version) return { ok: false, reason: "missing", detail: "导出版本不存在" };
  // ACT: 证据有效性与制作记录状态必须自洽——已失效版本或未标记 frozen 的版本，
  // 即使快照文件自身一致也不能返回 ok（调用方按 fail-closed 处理，避免“stale 却通过”）。
  if (version.staleAt || version.status === "stale") {
    return { ok: false, reason: "stale", detail: `导出版本已失效（${version.staleReason ?? "stale"}），旧证据不得用于通过结论` };
  }
  if (version.sourceEvidence?.status !== "frozen") {
    return { ok: false, reason: "unverified", detail: version.sourceEvidence?.detail ?? "制作记录没有标记导出源证据已冻结复核（sourceEvidence !== frozen）" };
  }
  if (!version.sourceSnapshot) {
    return { ok: false, reason: "missing", detail: version.sourceEvidence.detail ?? "导出版本没有 v2 源证据快照" };
  }
  const read = await readExportSourceSnapshotFile(cwd, version.sourceSnapshot.path);
  if (!read.ok) return { ok: false, reason: read.reason };
  const snapshot = read.snapshot;
  if (snapshot.version !== 2) return { ok: false, reason: "legacy", detail: "旧版 v1 快照没有内容 hash 证据" };
  if (snapshot.entryHash !== version.sourceSnapshot.entryHash) return { ok: false, reason: "modified", detail: "快照 entryHash 与制作记录不一致" };
  if (snapshot.timelineRevision !== version.sourceSnapshot.revision || snapshot.timelineRevision !== version.timelineRevision) {
    return { ok: false, reason: "modified", detail: `快照 revision ${snapshot.timelineRevision}，导出版本 ${version.timelineRevision}` };
  }
  if (!snapshot.verification) return { ok: false, reason: "unverified", detail: "快照没有导出结束复核结果" };
  if (!snapshot.verification.ok) return { ok: false, reason: "modified", detail: snapshot.verification.reasons.join("；").slice(0, 1000) };
  const failures = await verifyExportSourceSnapshotContent(cwd, snapshot);
  if (failures.length) return { ok: false, reason: "contentChanged", detail: failures.join("；").slice(0, 1000) };
  return { ok: true, entries: snapshot.entries, entryHash: snapshot.entryHash, revision: snapshot.timelineRevision };
}

export type RegisterExportInput = {
  outputPath: string;
  timelineRevision: string;
  timelineCanvasPath?: string;
  branchId?: string;
  targetRatio?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  hasAudio?: boolean;
  decodeVerified?: boolean;
  rangeStartTicks?: number;
  rangeEndTicks?: number;
  delivery?: unknown;
  exportTaskId?: string;
  sourceIntegrity?: ProductionExportVersion["sourceIntegrity"];
  reviewPath?: string;
  warnings?: unknown[];
  assetPath?: string | null;
  scope?: ProductionScope;
};

/**
 * ACT: 导出成功后登记独立版本；同一 outputPath + revision 只保留一条。
 * - 已收尾制作不追加会改写 final/manifest 的新交付版本，晚到导出只记 postDeliveryAssets/证据，不标 stale 已交付版本、不重跑评审；
 * - 源证据快照缺失/损坏/不可读/旧版/导出期间变化 → 记 gap 并让该版本不能 passed（可交付但带 gap）。
 */
export type RecordExportVersionResult = {
  productionId: string;
  version: ProductionExportVersion;
  created: boolean;
  /** true=已收尾制作收到的晚到导出，只追加交付后证据。 */
  postDelivery?: boolean;
};

const sourceEvidenceGapReason: Record<NonNullable<ProductionExportVersion["sourceEvidence"]>["status"], string> = {
  frozen: "",
  missing: "sourceEvidenceMissing",
  corrupt: "sourceEvidenceCorrupt",
  unreadable: "sourceEvidenceUnreadable",
  legacy: "sourceEvidenceLegacy",
  unverified: "sourceEvidenceUnverified",
  changed: "sourceChangedDuringExport",
};

type BoundExportSourceEvidence = {
  sourceSnapshot?: ProductionExportVersion["sourceSnapshot"];
  sourceEvidence: NonNullable<ProductionExportVersion["sourceEvidence"]>;
  staleReason?: string;
};

/**
 * ACT: 导出源证据装配的唯一口径：正常登记（recordExportVersion）与崩溃恢复对账
 * （reconcileExportOperations）共用。快照缺失/损坏/不可读/旧版/导出期间内容或时间轴变化都必须如实带出，
 * 调用方不得把它折成“没有快照”或静默丢证据。
 */
async function bindExportSourceEvidence(cwd: string, input: {
  exportTaskId?: string;
  timelineRevision: string;
  timelineCanvasPath?: string;
}): Promise<BoundExportSourceEvidence> {
  if (!input.exportTaskId) {
    return { sourceEvidence: { status: "missing", detail: "导出没有导出任务标识，无法绑定源证据快照" } };
  }
  const snapshotRead = await readExportSourceSnapshot(cwd, input.exportTaskId);
  if (!snapshotRead.ok) {
    return {
      sourceEvidence: {
        status: snapshotRead.reason === "corrupt" ? "corrupt" : snapshotRead.reason === "unreadable" ? "unreadable" : "missing",
        detail: snapshotRead.reason === "missing"
          ? "导出时冻结的源证据快照缺失，无法证明成片绑定本次导出"
          : snapshotRead.reason === "corrupt" ? "源证据快照损坏/结构非法" : "源证据快照不可读",
      },
    };
  }
  const snapshot = snapshotRead.snapshot;
  if (snapshot.version !== 2) return { sourceEvidence: { status: "legacy", detail: "旧版 v1 快照没有内容 hash 证据" } };
  if (snapshot.exportTaskId !== input.exportTaskId) {
    return { sourceEvidence: { status: "corrupt", detail: `快照 exportTaskId ${snapshot.exportTaskId} 与本次导出不一致` } };
  }
  const sourceSnapshot = {
    path: exportSourceSnapshotPath(snapshot.exportTaskId),
    revision: snapshot.timelineRevision,
    capturedAt: snapshot.capturedAt,
    entryHash: snapshot.entryHash,
  };
  if (snapshot.timelineRevision !== input.timelineRevision) {
    return { sourceSnapshot, sourceEvidence: { status: "changed", detail: `快照 revision ${snapshot.timelineRevision}，登记 revision ${input.timelineRevision}` }, staleReason: "timelineChangedDuringExport" };
  }
  if (!snapshot.verification) {
    return { sourceSnapshot, sourceEvidence: { status: "unverified", detail: "快照缺少导出结束复核结果，不能证明导出期间源版本未变" } };
  }
  if (!snapshot.verification.ok) {
    return { sourceSnapshot, sourceEvidence: { status: "changed", detail: (snapshot.verification.reasons.join("；") || "导出结束复核未通过").slice(0, 1000) }, staleReason: "sourceChangedDuringExport" };
  }
  // ACT: 登记时再核对当前时间轴 revision；导出结束到登记之间源被改动 → 旧导出 stale/待重导。
  const currentTimelineRevision = input.timelineCanvasPath
    ? await readTimelineSnapshot(cwd, input.timelineCanvasPath).then(item => item.revision).catch(() => undefined)
    : undefined;
  if (input.timelineCanvasPath && currentTimelineRevision !== input.timelineRevision) {
    return {
      sourceSnapshot,
      sourceEvidence: { status: "changed", detail: `导出登记时源时间轴 revision ${currentTimelineRevision ?? "不可读"} 与导出时 ${input.timelineRevision} 不一致；旧导出须重导后再验收/交付` },
      staleReason: "timelineChanged",
    };
  }
  return { sourceSnapshot, sourceEvidence: { status: "frozen" } };
}

export async function recordExportVersion(cwd: string, sessionFile: string, input: RegisterExportInput): Promise<RecordExportVersionResult> {
  const scope = resolveScope(sessionFile, { ...input.scope, ...(input.timelineCanvasPath ? { canvasPath: input.timelineCanvasPath } : {}), ...(input.branchId ? { branchId: input.branchId } : {}) });
  // ACT: 成片内容版本按实际文件字节 hash 去重；登记时记录 fileHash，复选/内容版本上限都用它。
  const fileHash = await fileContentHash(isAbsolute(input.outputPath) ? input.outputPath : resolve(cwd, input.outputPath)).catch(() => undefined);
  // ACT: 源证据装配与崩溃恢复共用同一口径（缺失/损坏/旧版/变化都要如实带出）。
  const boundEvidence = await bindExportSourceEvidence(cwd, {
    exportTaskId: input.exportTaskId,
    timelineRevision: input.timelineRevision,
    ...(input.timelineCanvasPath ? { timelineCanvasPath: input.timelineCanvasPath } : {}),
  });
  return updateState(cwd, sessionFile, state => {
    const at = nowIso();
    // ACT: 已收尾制作是终态。晚到导出只补登记交付后证据，不改写交付版本、final/manifest 与评审结论。
    // 已归档的收尾记录也要能接住晚到导出（scopeMatches 会排除 archived，这里按同一归属键单独匹配）。
    const matching = state.productions
      .filter(item => {
        if (scope.productionId && item.productionId !== scope.productionId) return false;
        const canvasId = normalizeCanvas(scope.canvasId);
        if (canvasId && normalizeCanvas(item.canvasId) && normalizeCanvas(item.canvasId) !== canvasId) return false;
        return (item.branchId ?? "") === (scope.branchId?.trim() ?? "");
      })
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    const activeRecord = matching.find(item => !isClosed(item));
    const settled = matching.find(item => isClosed(item));
    // ACT: 先按导出操作身份精确定位“这份晚到导出属于哪份已收尾制作”（操作在导出前就已落盘），
    // 命中时即使同一画布已经开了新制作，也不能把旧制作的导出挂到新制作上；只有找不到精确归属才按 scope 兜底。
    const lateOwner = input.exportTaskId
      ? state.productions.find(item => isClosed(item)
        && Object.values(item.operations).some(operation => operation.kind === "export" && operation.exportTaskId === input.exportTaskId))
      : undefined;
    const postDeliveryRecord = lateOwner ?? (!activeRecord ? settled : undefined);
    if (postDeliveryRecord) {
      const taskKey = input.exportTaskId ?? `late-export:${input.outputPath}`;
      postDeliveryRecord.postDeliveryAssets ??= [];
      // ACT: 晚到导出也只按公共装配结果补登源证据（含缺失/损坏/变化原因），不静默丢证据。
      const evidence = {
        ...(boundEvidence.sourceEvidence.status === "frozen" && boundEvidence.sourceSnapshot ? { sourceSnapshot: boundEvidence.sourceSnapshot } : {}),
        sourceEvidence: boundEvidence.sourceEvidence,
      };
      // ACT: 只补登一次（同输出+同导出任务），不改已交付版本/清单，也不重跑 final review。
      if (!postDeliveryRecord.postDeliveryAssets.some(item => item.path === input.outputPath && item.taskId === taskKey)) {
        postDeliveryRecord.postDeliveryAssets.push({
          path: input.outputPath,
          taskId: taskKey,
          settlementVersion: postDeliveryRecord.exports.length + 1,
          ...(fileHash ? { contentHash: fileHash } : {}),
          at,
          ...evidence,
        });
        recordGap(postDeliveryRecord, {
          reason: "postDeliveryExport",
          ...(input.timelineCanvasPath ? { slot: input.timelineCanvasPath } : {}),
          ...(input.exportTaskId ? { taskId: input.exportTaskId } : {}),
          detail: `${input.outputPath}：制作收尾后完成的导出只登记交付后证据并标未入片；已交付版本、清单与验收结论不变`,
        });
      }
      postDeliveryRecord.updatedAt = at;
      const postVersion: ProductionExportVersion = {
        version: postDeliveryRecord.exports.length + 1,
        outputPath: input.outputPath,
        timelineRevision: input.timelineRevision,
        status: "stale",
        staleAt: at,
        staleReason: "postDeliveryExport",
        createdAt: at,
        updatedAt: at,
        ...(fileHash ? { fileHash } : {}),
        ...evidence,
      };
      return { productionId: postDeliveryRecord.productionId, version: postVersion, created: false, postDelivery: true };
    }
    const record = productionForWrite(state, sessionFile, scope);
    const existing = record.exports.find(item => item.outputPath === input.outputPath && item.timelineRevision === input.timelineRevision);
    const version: ProductionExportVersion = existing ?? {
      version: record.exports.length + 1,
      outputPath: input.outputPath,
      timelineRevision: input.timelineRevision,
      status: "pendingAcceptance",
      createdAt: at,
      updatedAt: at,
    };
    if (!existing) record.exports.push(version);
    // ACT: 每次真实导出是独立版本；同一画布下更早的导出被新版本取代后标记 stale（旧证据不得用于新结论），
    // 但保留其验收结论与文件，供 10 轮上限时从历史候选比较选择。
    for (const older of record.exports) {
      if (older === version || older.outputPath === input.outputPath) continue;
      if (input.timelineCanvasPath && older.canvasPath && older.canvasPath !== input.timelineCanvasPath) continue;
      older.staleAt = at;
      older.staleReason = older.timelineRevision !== input.timelineRevision ? "timelineChanged" : "newerExport";
      older.status = "stale";
      older.updatedAt = at;
    }
    version.outputPath = input.outputPath;
    version.timelineRevision = input.timelineRevision;
    version.updatedAt = at;
    if (input.assetPath !== undefined) version.assetPath = input.assetPath;
    if (input.timelineCanvasPath) version.canvasPath = input.timelineCanvasPath;
    if (input.branchId) version.branchId = input.branchId;
    if (input.targetRatio) version.targetRatio = input.targetRatio;
    if (input.width) version.width = input.width;
    if (input.height) version.height = input.height;
    if (input.durationSeconds !== undefined) version.durationSeconds = input.durationSeconds;
    if (input.hasAudio !== undefined) version.hasAudio = input.hasAudio;
    if (input.decodeVerified !== undefined) version.decodeVerified = input.decodeVerified;
    if (input.rangeStartTicks !== undefined) version.rangeStartTicks = input.rangeStartTicks;
    if (input.rangeEndTicks !== undefined) version.rangeEndTicks = input.rangeEndTicks;
    if (input.delivery !== undefined) version.delivery = input.delivery;
    if (input.exportTaskId) version.exportTaskId = input.exportTaskId;
    // ACT: 绑定导出时冻结的 v2 源证据；导出期间源内容/时间轴变化的快照不能当作有效证据。
    const evidence = boundEvidence.sourceEvidence;
    // 同一输出+revision 已有冻结证据时，不因补登记的坏证据把它降级；新的冻结证据仍可补齐状态。
    if (!existing?.sourceSnapshot || evidence.status === "frozen") {
      if (boundEvidence.sourceSnapshot && (!existing?.sourceSnapshot || evidence.status === "frozen")) version.sourceSnapshot = boundEvidence.sourceSnapshot;
      version.sourceEvidence = evidence;
      if (evidence.status === "frozen") {
        // ACT: 证据成功冻结/复核通过时解除同一导出任务此前记录的源证据缺口。
        resolveSourceEvidenceGaps(record, input.exportTaskId, `导出源证据已冻结并复核通过（revision ${version.timelineRevision}）`);
      }
      if (evidence.status !== "frozen") {
        recordGap(record, {
          reason: sourceEvidenceGapReason[evidence.status],
          ...(input.timelineCanvasPath ? { slot: input.timelineCanvasPath } : {}),
          ...(input.exportTaskId ? { taskId: input.exportTaskId } : {}),
          detail: evidence.detail,
        });
      }
      if (boundEvidence.staleReason) {
        version.staleAt = at;
        version.staleReason = boundEvidence.staleReason;
        version.status = "stale";
      }
    }
    if (input.sourceIntegrity) version.sourceIntegrity = input.sourceIntegrity;
    if (input.reviewPath) version.reviewPath = input.reviewPath;
    if (input.warnings?.length) version.warnings = input.warnings;
    if (fileHash) version.fileHash = fileHash;
    if (version.status === "exported") version.status = "pendingAcceptance";
    return { productionId: record.productionId, version: { ...version }, created: !existing };
  });
}

/**
 * 兼容入口：只允许在“尚无独立成片验收结论”时写入自报 final（旧恢复链路）。
 * ACT: final 只能由 recordFinalReviewResult / finalizeProductionDelivery 产生；此入口不得用于绕过独立验收。
 */
export async function recordProductionFinal(cwd: string, sessionFile: string, final: ProductionFinal, scopeOverride?: ProductionScope) {
  const scope = resolveScope(sessionFile, scopeOverride);
  await updateState(cwd, sessionFile, state => {
    const existing = findActiveProduction(state, scope) ?? findSettledProduction(state, scope);
    const reviewed = existing && (existing.exports.some(version => Boolean(version.review)) || Boolean(existing.final?.deliverables));
    if (reviewed) {
      throw Object.assign(new Error("该入口已被独立成片验收取代，制作已有独立验收结论，不能用自报结果覆盖"), { code: "AGENT_FINAL_REVIEW_BYPASS" });
    }
    const record = productionForWrite(state, sessionFile, scope);
    if (record.exports.some(version => Boolean(version.review)) || record.final?.deliverables) {
      throw Object.assign(new Error("该入口已被独立成片验收取代，制作已有独立验收结论，不能用自报结果覆盖"), { code: "AGENT_FINAL_REVIEW_BYPASS" });
    }
    record.final = final;
    record.updatedAt = nowIso();
    const delivered = final.pass || final.capped || final.deliveryStatus === "deliveredWithGaps" || final.deliveryStatus === "delivered" || final.deliveryStatus === "cannotDeliverPlayable";
    for (const version of record.exports) {
      if (version.outputPath !== final.outputPath) continue;
      version.status = final.pass ? "accepted" : "rejected";
      version.acceptedAt = nowIso();
      version.finalRound = final.rounds;
      version.updatedAt = nowIso();
    }
    if (delivered) record.status = "completed";
  });
}

// ---------------------------------------------------------------------------
// 独立成片验收、候选排名与交付三态
// ---------------------------------------------------------------------------

export const finalReviewRoundLimit = 10;

/** 「已通过基本技术检查」的判定结果：文件存在、可 probe、revision 与合同有记录、来源链完整。 */
export type ExportTechnicalCheck = {
  ok: boolean;
  reasons: string[];
  /** ACT: 真实 ffprobe 证明“有可解码视频流且有正时长”；passed 必须以此为依据。 */
  playable?: boolean;
  probe?: { width?: number; height?: number; duration?: number; hasAudio?: boolean; audioStreams?: number };
};

/**
 * 基本技术检查：只认真实文件与 ffprobe，不信任记录里的自报尺寸。
 * ACT: 这是「10 轮上限时从历史候选选最佳」的唯一准入口径；探测不可用按失败处理（fail-closed），
 * 不能因为 ffprobe 缺失就宣称成片技术有效。
 */
export async function inspectExportTechnical(cwd: string, version: ProductionExportVersion): Promise<ExportTechnicalCheck> {
  const reasons: string[] = [];
  if (!version.outputPath) reasons.push("outputPathMissing");
  if (!version.timelineRevision) reasons.push("timelineRevisionMissing");
  if (version.delivery === undefined || version.delivery === null) reasons.push("deliveryContractMissing");
  if (version.sourceIntegrity?.sourceIdentityMissing?.length) reasons.push("sourceIdentityMissing");
  if (!version.outputPath) return { ok: false, reasons, playable: false };
  if (!await fileExists(cwd, version.outputPath)) return { ok: false, reasons: [...reasons, "fileMissing"], playable: false };
  const target = isAbsolute(version.outputPath) ? version.outputPath : join(cwd, version.outputPath);
  const probe = await probeMedia(target, "video").catch(() => undefined);
  if (!probe || !probe.available) return { ok: false, reasons: [...reasons, "probeUnavailable"], playable: false };
  if (!probe.hasStream) return { ok: false, reasons: [...reasons, "probeNoVideoStream"], playable: false, probe: { ...(probe.width ? { width: probe.width } : {}), ...(probe.height ? { height: probe.height } : {}), ...(probe.duration ? { duration: probe.duration } : {}), hasAudio: probe.audioStreams.length > 0 } };
  if (!probe.width || !probe.height) reasons.push("probeNoSize");
  if (!probe.duration || probe.duration <= 0) reasons.push("probeNoDuration");
  return {
    ok: reasons.length === 0,
    reasons,
    // ACT: 只有真实读到正时长才算可播放；尺寸缺失虽影响 ok，但不改变“能解码播放”的证据。
    playable: Boolean(probe.duration && probe.duration > 0),
    probe: {
      ...(probe.width ? { width: probe.width } : {}),
      ...(probe.height ? { height: probe.height } : {}),
      ...(probe.duration ? { duration: probe.duration } : {}),
      hasAudio: probe.audioStreams.length > 0,
      audioStreams: probe.audioStreams.length,
    },
  };
}

function candidateRankEntry(version: ProductionExportVersion, check: ExportTechnicalCheck): NonNullable<ProductionFinal["ranking"]>[number] {
  const review = version.review;
  return {
    version: version.version,
    outputPath: version.outputPath,
    status: version.status,
    reviewed: Boolean(review),
    pass: review?.pass === true,
    ...(review?.score !== undefined ? { score: review.score } : {}),
    blockers: review?.defects.filter(defect => defect.severity === "blocker").length ?? 0,
    majors: review?.defects.filter(defect => defect.severity === "major").length ?? 0,
    ...(review?.deliveryStatus ? { deliveryStatus: review.deliveryStatus } : {}),
    technicallyValid: check.ok,
    ...(check.reasons.length ? { invalidReasons: check.reasons } : {}),
  };
}

/** 候选排序：独立通过 > 评分高 > blocker 少 > major 少 > 版本号小。 */
function compareDeliveryCandidates(left: ProductionExportVersion, right: ProductionExportVersion) {
  const leftPass = left.review?.pass === true ? 1 : 0;
  const rightPass = right.review?.pass === true ? 1 : 0;
  if (leftPass !== rightPass) return rightPass - leftPass;
  const leftScore = left.review?.score ?? -1;
  const rightScore = right.review?.score ?? -1;
  if (leftScore !== rightScore) return rightScore - leftScore;
  const leftBlockers = left.review?.defects.filter(defect => defect.severity === "blocker").length ?? 0;
  const rightBlockers = right.review?.defects.filter(defect => defect.severity === "blocker").length ?? 0;
  if (leftBlockers !== rightBlockers) return leftBlockers - rightBlockers;
  const leftMajors = left.review?.defects.filter(defect => defect.severity === "major").length ?? 0;
  const rightMajors = right.review?.defects.filter(defect => defect.severity === "major").length ?? 0;
  if (leftMajors !== rightMajors) return leftMajors - rightMajors;
  return left.version - right.version;
}

function describeReviewDefect(defect: ProductionExportReviewDefect) {
  const location = defect.shotId
    ? `镜头 ${defect.shotId}`
    : defect.timecodeSeconds !== undefined
      ? `${defect.timecodeSeconds.toFixed(2)}s`
      : defect.framePath ?? "未定位";
  return `[${defect.severity}] ${defect.type} @ ${location}：${defect.evidence.slice(0, 300)}`;
}

type DeliverySelection = {
  status: ProductionDeliveryStatus;
  chosen?: ProductionExportVersion;
  ranking: NonNullable<ProductionFinal["ranking"]>;
  gaps: string[];
  summary: string;
};

/**
 * 复选/交付前复核成片验收结论仍属于当前文件：有完整交付证据绑定时统一走 verifyStoredFinalReview
 * （逐项证据 sha256、报告 sha256、证据目录归属），缺绑定/旧记录再按内容 hash + 证据文件存在性复核。
 * ACT: 失效或证据不足者退出排名，不静默复用旧结论。
 */
async function verifyStoredReviewBinding(cwd: string, input: {
  outputPath: string;
  timelineRevision: string;
  review?: { pass?: boolean; requirementHash?: string; contentHash?: string; evidenceDir?: string; evidenceManifestPath?: string; reportPath?: string; reportSha256?: string };
}): Promise<boolean> {
  const review = input.review;
  if (!review) return true;
  // ACT: 生产链路写出的审查结论带证据清单/报告绑定，交付复选必须做完整证据复核；
  // 旧记录/直接落盘的最小结论没有这些字段时按内容 hash + 文件存在性核对（不伪造证据）。
  const hasDeliveryEvidence = Boolean(review.evidenceManifestPath && review.reportPath && review.reportSha256);
  // ACT: 旧的最小通过结论没有有效需求依据/完整交付证据时不能参与交付复选，必须重新生成并重新导出验收。
  if (review.pass === true && (!hasDeliveryEvidence || !review.requirementHash)) return false;
  if (hasDeliveryEvidence) {
    try {
      // ACT: 动态导入避免 productionState 与 finalReview 的静态循环依赖。
      const { verifyStoredFinalReview } = await import("@/agent/runtime/finalReview");
      await verifyStoredFinalReview(cwd, review as unknown as Parameters<typeof verifyStoredFinalReview>[1]);
    } catch {
      return false;
    }
  }
  if (review.contentHash) {
    const actual = await exportContentHash(cwd, input.outputPath, input.timelineRevision).catch(() => undefined);
    if (!actual || actual.contentHash !== review.contentHash) return false;
  }
  for (const path of [review.reportPath, review.evidenceManifestPath]) {
    if (!path) continue;
    if (!await fileExists(cwd, path)) return false;
  }
  return true;
}

/**
 * ACT: 已写入 final 的旧通过结论也要核对独立验收身份；缺需求依据或交付证据时不能继续展示为 passed。
 * 新结论在写入前已完成复核，这里只对旧的最小通过结论做降级并给出重新导出验收的下一步。
 */
async function legacyFinalReviewGap(cwd: string, record: ProductionRecord, final: ProductionFinal | undefined): Promise<string | undefined> {
  if (!final || final.pass !== true) return undefined;
  const version = record.exports.find(item => item.outputPath === final.outputPath)
    ?? (final.bestVersion !== undefined ? record.exports.find(item => item.version === final.bestVersion) : undefined);
  if (!version?.review) return "旧成片通过结论缺少可核对的独立验收记录；请重新生成并重新导出后验收（旧通过结论不再复用）。";
  const hasDeliveryEvidence = Boolean(version.review.evidenceManifestPath && version.review.reportPath && version.review.reportSha256);
  if (!version.review.requirementHash || !hasDeliveryEvidence) {
    return "旧成片验收结论缺少有效需求依据或完整交付证据；请重新生成并重新导出后验收（旧通过结论不再复用）。";
  }
  // ACT: 旧 final 的 passed 也必须重新核对实际入片素材：capped/selectedAtCap 或人物锚点失效的素材入片时，
  // 交付三态不能继续显示 passed（保留原始审查结论与缺陷，不伪改 review.pass）。
  const source = await productionExportSourceEntries(cwd, version).catch(() => undefined);
  if (!source?.ok) {
    return `当前成片通过结论无法复核入片源证据（${source?.detail ?? source?.reason ?? "导出源证据不可用"}），不能继续声明 passed；请重新导出并重新验收。`;
  }
  {
    const assetsByPath = new Map<string, ProductionAsset>();
    for (const asset of Object.values(record.assets)) {
      const key = workspaceMediaAssetPath(cwd, asset.path) ?? normalizeMediaAssetPath(asset.path);
      assetsByPath.set(key, asset);
    }
    const issues: string[] = [];
    for (const entry of source.entries) {
      if (!entry.path) continue;
      const key = workspaceMediaAssetPath(cwd, entry.path) ?? normalizeMediaAssetPath(entry.path);
      const asset = assetsByPath.get(key);
      if (!asset) continue;
      for (const issue of cutAssetReviewIssues(asset)) issues.push(`${asset.path}：${issue}`);
      for (const issue of await assetSubjectAnchorHashIssues(cwd, asset)) issues.push(`${asset.path}：${issue}`);
      for (const issue of await currentAssetSubjectAnchorIssues(cwd, record, asset)) issues.push(`${asset.path}：${issue}`);
    }
    if (issues.length) {
      return `旧成片通过结论包含未通过独立审查/人物锚点失效的入片素材，不能继续声明 passed（保留原始审查结论与缺陷与差距）：${[...new Set(issues)].slice(0, 6).join("；")}；请重新生成修订并重新导出后验收`;
    }
  }
  return undefined;
}

/**
 * 从历史导出候选里选交付版本：只比较「基本技术有效」的候选；有独立通过版本时直接交付该版本，
 * 否则按评分/缺陷严重度选最佳并交付 deliveredWithGaps；一个有效候选都没有时 cannotDeliverPlayable。
 * ACT: 已达到上限也不能伪装通过；不得只保留“当前路径”，必须比较全部历史候选。
 */
async function selectBestDelivery(cwd: string, record: ProductionRecord, rounds: number, reason: string): Promise<DeliverySelection> {
  const ranking: NonNullable<ProductionFinal["ranking"]> = [];
  const candidates: ProductionExportVersion[] = [];
  for (const version of record.exports) {
    const check = await inspectExportTechnical(cwd, version);
    // ACT: 复选时重新检查实际文件 hash 与报告身份；失效/证据不足者退出排名（不可被选中）。
    const reviewValid = version.review
      ? await verifyStoredReviewBinding(cwd, { outputPath: version.outputPath, timelineRevision: version.timelineRevision, review: version.review })
      : true;
    const entry = candidateRankEntry(version, check);
    if (!reviewValid) {
      entry.technicallyValid = false;
      entry.invalidReasons = [...(entry.invalidReasons ?? []), "reviewEvidenceStale（旧验收结论缺少有效需求依据、参考基线或完整逐项清单，请重新生成并重新导出后验收）"];
    }
    // ACT: 已失效导出不得作为 passed 候选；保留在历史候选里用于明示差距的兜底交付。
    const staleCandidate = Boolean(version.staleAt || version.status === "stale");
    if (staleCandidate) entry.invalidReasons = [...(entry.invalidReasons ?? []), `exportStale:${version.staleReason ?? "stale"}`];
    ranking.push(entry);
    if (check.ok && reviewValid) candidates.push(version);
  }
  const reviewed = record.exports.filter(version => version.review);
  const passed = candidates
    .filter(version => version.review?.pass === true && !version.staleAt && version.status !== "stale")
    .sort(compareDeliveryCandidates);
  const winner = passed[0] ?? [...candidates].sort(compareDeliveryCandidates)[0];
  const roundsNote = `已独立验收 ${rounds}/${finalReviewRoundLimit} 个不同导出版本`;
  if (!winner) {
    const invalid = ranking.filter(item => !item.technicallyValid);
    const detail = invalid.slice(0, 8).map(item => `第 ${item.version} 版 ${item.outputPath}：${(item.invalidReasons ?? []).join("、") || "技术检查失败"}`).join("；");
    const quotaGap = rounds >= finalReviewRoundLimit
      ? `成片内容版本配额已满（${productionContentVersionLimit}/${productionContentVersionLimit}），不再自动重导；可由用户确认新建制作/重新制作（保留旧制作与证据）`
      : undefined;
    return {
      status: "cannotDeliverPlayable",
      ranking,
      gaps: [`没有任何技术有效且可播放的历史成片（${record.exports.length} 个导出版本${detail ? `；${detail}` : ""}）`, reason, ...(quotaGap ? [quotaGap] : [])],
      summary: `交付状态 cannotDeliverPlayable：${record.exports.length} 个导出版本均未通过基本技术检查${detail ? `（${detail}）` : ""}；不交付不可播放的成片，也不宣称验收通过${quotaGap ? `；${quotaGap}` : ""}。`,
    };
  }
  const review = winner.review;
  const gaps: string[] = [reason];
  if (review?.defects.length) gaps.push(...review.defects.map(describeReviewDefect));
  if (!review) gaps.push(`交付候选第 ${winner.version} 版 ${winner.outputPath} 没有独立成片验收结论（仅通过基本技术检查）`);
  if (winner.staleAt) gaps.push(`交付候选第 ${winner.version} 版已被更新的导出取代（${winner.staleReason ?? "stale"}），按历史候选交付，源 revision ${winner.timelineRevision} 与当前时间轴可能不同`);
  const failedRounds = reviewed.filter(version => version.review?.pass !== true).length;
  if (failedRounds) {
    const quotaNote = rounds >= finalReviewRoundLimit
      ? `成片内容版本配额已满（${productionContentVersionLimit}/${productionContentVersionLimit}）`
      : `成片内容版本配额上限 ${productionContentVersionLimit}（已用 ${rounds}）`;
    gaps.push(`${roundsNote}，其中 ${failedRounds} 个版本独立验收未通过；${quotaNote}，不再自动重导；可复用当前最佳交付并保留差距，或由用户确认新建制作/重新制作（保留旧制作与证据）`);
  }
  if (passed.length && review?.pass === true) {
    return {
      status: "passed",
      chosen: winner,
      ranking,
      gaps: [],
      summary: `独立成片验收通过：第 ${winner.version} 版 ${winner.outputPath}（第 ${review.round} 轮，评分 ${review.score ?? "无"}）。`,
    };
  }
  return {
    status: "deliveredWithGaps",
    chosen: winner,
    ranking,
    gaps,
    summary: `${reason}；${roundsNote}。按独立评分从 ${candidates.length} 个技术有效历史候选中交付第 ${winner.version} 版 ${winner.outputPath}（${review?.score ?? "无"} 分，${review?.defects.length ?? 0} 条缺陷）；交付状态 deliveredWithGaps，不宣称验收通过。`,
  };
}

/**
 * ACT: 交付对账“未结清”的唯一口径（与恢复端一致）。
 * - pendingTasks：只有 succeeded/failed/canceled 是明确终态、算结清；其余 pending/running/submitted/dispatched/
 *   unknown/reconcileRequired 都可能仍有真实供应商订单或产物未落账，交付前必须列入 reconcile，不能声明 passed。
 *   reconcileRequired 是恢复端标记的“账本缺失/待核对”，unknown 是“发送结果不明”，二者都不可自动结清。
 * - operations/reservations：状态枚举里没有 reconcileRequired 变体；unknown（发送结果不明）是唯一
 *   需要人工对账的状态，已由下面各自的收集覆盖；submitted/reserved 等有明确句柄的在途账本由结算回执推进。
 */
const settledPendingTaskStatuses = new Set(["succeeded", "failed", "canceled"]);
function isUnsettledPendingTask(task: ProductionPendingTask) {
  return !settledPendingTaskStatuses.has(task.status);
}

/**
 * 交付前核对：实际入片引用 vs 通过采用的版本、成功未入片/未挂槽产物、待对账项。
 * ACT: 入片引用失效（文件缺失/内容变化/未采用）时不得声明 passed；先修引用或重导。
 */
async function buildDeliveryChecklist(cwd: string, record: ProductionRecord, chosen: ProductionExportVersion | undefined): Promise<ProductionDeliveryChecklist> {
  const at = nowIso();
  const normalizedAssets = new Map<string, ProductionAsset>();
  for (const asset of Object.values(record.assets)) {
    const key = workspaceMediaAssetPath(cwd, asset.path);
    if (key) normalizedAssets.set(key, asset);
  }
  const generatedDirectories = [...new Set(Object.values(record.assets).flatMap(asset => {
    const key = workspaceMediaAssetPath(cwd, asset.path);
    const separator = key?.lastIndexOf("/") ?? -1;
    return key && separator > 0 ? [key.slice(0, separator)] : [];
  }))];
  const references: ProductionDeliveryChecklist["references"] = [];
  const referencedPaths = new Set<string>();
  // ACT: 入片清单只认导出前冻结的 v2 源证据；缺失/损坏/不可读/旧版/被改写/内容变化
  // 一律 fail-closed，绝不回退“当前时间轴 + revision 相等”自动通过；旧导出只能重导/重核后通过。
  const bindingFailures: string[] = [];
  let sourceEntries: ExportSourceEntry[] = [];
  let sourceEntryHash: string | undefined;
  // ACT: 没有可核验的 v2 源证据时，“未入片”只能未知，不能把所有已采用素材误报成未入片。
  let sourceEvidenceOk = false;
  let finalHash: string | undefined;
  let contractHash: string | undefined;
  let playable: boolean | undefined;
  if (chosen) {
    // ACT: 源证据/源版本不成立时把该导出标 stale（旧导出待重导），不只是记 gap。
    const markSourceStale = (reason: string) => {
      if (!chosen.staleAt) chosen.staleAt = at;
      if (!chosen.staleReason) chosen.staleReason = reason;
      if (!chosen.review) chosen.status = "stale";
    };
    if (chosen.staleAt || chosen.status === "stale") {
      bindingFailures.push(`exportStale：导出版本已失效（${chosen.staleReason ?? "stale"}），旧导出不得作为通过候选`);
    }
    const evidence = await productionExportSourceEntries(cwd, chosen);
    if (evidence.ok) {
      sourceEntries = evidence.entries;
      sourceEntryHash = evidence.entryHash;
      sourceEvidenceOk = true;
    } else {
      const label = evidence.reason === "missing" ? "sourceEvidenceMissing"
        : evidence.reason === "corrupt" ? "sourceEvidenceCorrupt"
        : evidence.reason === "unreadable" ? "sourceEvidenceUnreadable"
        : evidence.reason === "legacy" ? "sourceEvidenceLegacy"
        : evidence.reason === "unverified" ? "sourceEvidenceUnverified"
        : evidence.reason === "modified" ? "sourceSnapshotTampered"
        : evidence.reason === "stale" ? "sourceEvidenceStale"
        : "sourceContentChanged";
      bindingFailures.push(`${label}：${evidence.detail ?? "导出源证据不可用，不能证明成片绑定本次导出"}`);
      markSourceStale(evidence.reason === "stale" ? "stale" : evidence.reason === "contentChanged" ? "sourceContentChanged" : `sourceEvidence:${evidence.reason}`);
    }
    // ACT: 交付结算前源版本改变 → 旧导出 stale/待重导。这里只做 revision 比对，不用当前时间轴当证据。
    if (chosen.canvasPath) {
      const currentRevision = await readTimelineSnapshot(cwd, chosen.canvasPath).then(snapshot => snapshot.revision).catch(() => undefined);
      if (!currentRevision) {
        bindingFailures.push("timelineUnreadable：当前时间轴不可读，无法确认导出后源版本未变");
      } else if (currentRevision !== chosen.timelineRevision) {
        bindingFailures.push(`sourceRevisionChanged：导出时 revision ${chosen.timelineRevision}，当前 ${currentRevision}，旧成片须重导后再交付`);
        markSourceStale("timelineChanged");
      }
    }
    // ACT: 可播放必须是真实 ffprobe 证据（正时长视频流），不能靠“记录里有成片路径”推断。
    const technical = await inspectExportTechnical(cwd, chosen);
    playable = technical.playable === true;
    if (!playable) {
      const playableReasons = technical.reasons.filter(reason => ["outputPathMissing", "fileMissing", "probeUnavailable", "probeNoVideoStream", "probeNoDuration"].includes(reason));
      bindingFailures.push(`notPlayable：成片无法证明可播放（${playableReasons.join("、") || "ffprobe 未给出可播放证据"}）`);
    }
    // ACT: 成片 hash 必须与记录绑定；旧记录缺 hash 时按本次实际文件补记（评审结论仍有 review.contentHash 复核）。
    finalHash = await fileContentHash(isAbsolute(chosen.outputPath) ? chosen.outputPath : resolve(cwd, chosen.outputPath)).catch(() => undefined);
    if (!finalHash) {
      bindingFailures.push("finalFileMissing：交付成片文件缺失/不可读");
    } else if (chosen.fileHash && chosen.fileHash !== finalHash) {
      bindingFailures.push(`finalContentChanged：记录 ${chosen.fileHash.slice(0, 16)}，实际 ${finalHash.slice(0, 16)}`);
    } else if (!chosen.fileHash) {
      chosen.fileHash = finalHash;
    }
    contractHash = finalDeliveryContractHash(chosen.delivery);
    if (chosen.review?.exportTaskId && chosen.exportTaskId && chosen.review.exportTaskId !== chosen.exportTaskId) {
      bindingFailures.push("exportTaskMismatch：验收结论绑定的导出任务与导出版本不一致");
    }
  }
  for (const entry of sourceEntries) {
    if (!entry.path) continue;
    const path = workspaceMediaAssetPath(cwd, entry.path) ?? normalizeMediaAssetPath(entry.path);
    if (!path || referencedPaths.has(path)) continue;
    referencedPaths.add(path);
    const asset = normalizedAssets.get(path);
    const reasons: string[] = [];
    let exists = await fileExists(cwd, path);
    let contentValid = asset ? Boolean(asset.contentHash) : Boolean(entry.contentHash);
    if (!asset) {
      // ACT: 用户直接提供的素材不属于生成候选，无需制作记录或审查结论；只有生成目录里查不到的产物才继续阻断。
      if (isGeneratedMediaAssetPath(path, generatedDirectories)) reasons.push("notInProduction：生成产物不在本制作记录里，无法确认来源");
    } else {
      if (!isAssetUsableForCut(asset)) reasons.push(`notAdopted：候选状态 ${asset.status}`);
      // ACT: 素材独立审查已关闭，入片只核对内容 hash 与当前人物锚点，不再因缺审查结论降级交付。
      reasons.push(...(await assetSubjectAnchorHashIssues(cwd, asset)).map(issue => `subjectAnchorHash：${issue}`));
      reasons.push(...(await currentAssetSubjectAnchorIssues(cwd, record, asset)).map(issue => `subjectAnchorCurrent：${issue}`));
      if (asset.contentHash) {
        const actual = await fileContentHash(resolve(cwd, asset.path)).catch(() => undefined);
        if (!actual) { exists = false; contentValid = false; reasons.push("fileMissing：入片引用文件缺失/不可读"); }
        else if (actual !== asset.contentHash) { contentValid = false; reasons.push("contentChanged：文件内容与审查时不一致，旧通过失效"); }
      } else reasons.push("contentHashMissing：没有可核对的内容 hash");
    }
    references.push({
      path,
      ...(asset?.slot ? { slot: asset.slot } : {}),
      adopted: Boolean(asset && isAssetAdopted(asset)),
      ...(asset ? { assetVersion: asset.version } : {}),
      ...(asset ? { status: asset.status } : {}),
      ...(asset?.review ? { reviewPass: asset.review.pass } : {}),
      fileExists: exists,
      contentValid,
      reasons,
    });
  }
  const adopted: ProductionDeliveryChecklist["adopted"] = [];
  const notInCut: ProductionDeliveryChecklist["notInCut"] = [];
  const spare: ProductionDeliveryChecklist["spare"] = [];
  for (const asset of Object.values(record.assets)) {
    const key = workspaceMediaAssetPath(cwd, asset.path) ?? normalizeMediaAssetPath(asset.path);
    if (isAssetAdopted(asset)) {
      adopted.push({
        slot: asset.slot,
        path: asset.path,
        version: asset.version,
        status: asset.status,
        ...(asset.review?.score !== undefined ? { score: asset.review.score } : {}),
        ...(asset.contentHash ? { contentHash: asset.contentHash } : {}),
      });
      if (chosen && sourceEvidenceOk && !referencedPaths.has(key)) notInCut.push({ path: asset.path, slot: asset.slot, version: asset.version, status: asset.status });
      continue;
    }
    // 未采用备料/失败候选保留，并列入清单（未挂槽也单列）。
    spare.push({
      path: asset.path,
      slot: asset.slot,
      version: asset.version,
      status: asset.status,
      ...(asset.abandonReason ? { abandonReason: asset.abandonReason } : {}),
    });
  }
  const reconcile: ProductionDeliveryChecklist["reconcile"] = [];
  for (const task of Object.values(record.pendingTasks)) {
    // ACT: unknown/reconcileRequired 与所有在途状态都算未结清，只有成功/失败/取消是明确终态。
    if (!isUnsettledPendingTask(task)) continue;
    reconcile.push({ kind: "mediaTask", id: task.taskId, ...(task.slot ? { detail: task.slot } : {}) });
  }
  for (const operation of Object.values(record.operations)) {
    // ACT: ProductionOperationStatus 没有 reconcileRequired 变体；unknown 是唯一发送结果不明的状态。
    if (operation.status !== "unknown") continue;
    reconcile.push({ kind: "operation", id: operation.opId, ...(operation.error ? { detail: operation.error.slice(0, 200) } : {}) });
  }
  // ACT: 发送结果不明的容量预留同样占着内容/尝试名额，交付前对账清单必须单列，不能只报任务与操作。
  for (const reservation of Object.values(record.reservations ?? {})) {
    if (reservation.status !== "unknown") continue;
    reconcile.push({ kind: "reservation", id: reservation.opId, ...(reservation.lastReason ? { detail: reservation.lastReason.slice(0, 200) } : {}) });
  }
  for (const version of record.exports) {
    if (version.staleAt && version === chosen) reconcile.push({ kind: "export", id: `${version.version}:${version.outputPath}`, detail: version.staleReason ?? "stale" });
  }
  const failedReferences = references.filter(reference => reference.reasons.length).map(reference => ({ path: reference.path, reasons: [...reference.reasons] }));
  // ACT: 冻结快照/revision/成片 hash/导出任务任一不匹配都不得声明通过。
  if (bindingFailures.length) failedReferences.push({ path: chosen?.outputPath ?? "exportVersion", reasons: bindingFailures });
  const contractValid = Boolean(chosen && chosen.delivery !== undefined && chosen.delivery !== null);
  return {
    evaluatedAt: at,
    ...(chosen ? {
      cut: {
        version: chosen.version,
        outputPath: chosen.outputPath,
        timelineRevision: chosen.timelineRevision,
        ...(chosen.canvasPath ? { canvasPath: chosen.canvasPath } : {}),
        ...(chosen.fileHash ? { contentHash: chosen.fileHash } : {}),
        ...(chosen.exportTaskId ? { exportTaskId: chosen.exportTaskId } : {}),
        ...(sourceEntryHash ? { sourceEntryHash } : {}),
        ...(finalHash ? { finalHash } : {}),
        ...(contractHash ? { contractHash } : {}),
        ...(playable !== undefined ? { playable } : {}),
      },
    } : {}),
    references,
    adopted,
    notInCut,
    spare,
    reconcile,
    failedReferences,
    contractValid,
    // ACT: passed 还要求订单/证据 reconcile 为空，且必须有可播放的交付主成片；
    // 没有 chosen（无成片/不可播放）时 ok 必须为 false，不能仅凭空清单“通过”。
    ok: Boolean(chosen) && contractValid && failedReferences.length === 0 && reconcile.length === 0,
  };
}

/**
 * 无人值守技术交付结算：真实导出成功且现有技术核验/交付清单全部通过 → 写 delivered 终态。
 * 不调用独立成片验收，不产生审查任务；同时关闭残留的 finalReview step 与待审队列。
 */
export async function settleUnattendedTechnicalDelivery(cwd: string, sessionFile: string, input: {
  outputPath: string;
  timelineRevision: string;
  scope?: ProductionScope;
  /** 提交写盘前重新确认当前输入/控制代次仍有效；旧导出不得写进新要求。 */
  isCurrent?: () => boolean;
}): Promise<{ ok: true; productionId: string; outputPath: string } | { ok: false; reason: string }> {
  return updateState(cwd, sessionFile, async state => {
    const assertCurrent = () => {
      if (input.isCurrent && !input.isCurrent()) {
        throw Object.assign(new Error("完成结算前用户输入或控制代次已变化，旧导出不写入当前要求"), { code: "AGENT_SETTLEMENT_STALE" });
      }
    };
    assertCurrent();
    const scope = resolveScope(sessionFile, input.scope);
    // ACT: 结算必须命中本次制作/画布/分支的精确记录；带选择器时不得回退到 active，
    // 否则并发制作或切分支后的旧导出可能把另一份制作写成 delivered。
    const hasExplicitScope = Boolean(scope.productionId || normalizeCanvas(scope.canvasId) || scope.branchId?.trim());
    const record = findActiveProduction(state, scope)
      ?? (hasExplicitScope ? undefined : state.productions.find(item => item.productionId === state.activeProductionId && item.status !== "archived"));
    if (!record) return { ok: false as const, reason: "没有可结算的制作记录" };
    const normalized = workspaceMediaAssetPath(cwd, input.outputPath);
    const version = record.exports.find(item =>
      (item.outputPath === input.outputPath || (normalized !== undefined && workspaceMediaAssetPath(cwd, item.outputPath) === normalized))
      && item.timelineRevision === input.timelineRevision);
    if (!version) return { ok: false as const, reason: "未找到本次导出的制作版本（路径或源时间轴不一致）" };
    if (record.final) {
      const status = deliveryStatusOf(record.final);
      if (status === "delivered" && record.final.outputPath === version.outputPath) {
        return { ok: true as const, productionId: record.productionId, outputPath: record.final.outputPath };
      }
      return { ok: false as const, reason: `制作已收尾（${status ?? "未知状态"}），不能重复结算` };
    }
    if (version.review) return { ok: false as const, reason: "该导出版本已有独立验收结论，不按无人值守技术验收结算" };
    if (version.staleAt || version.status === "stale") return { ok: false as const, reason: "导出版本已失效" };
    const technical = await inspectExportTechnical(cwd, version);
    if (!technical.ok) return { ok: false as const, reason: `成片技术核验未通过：${technical.reasons.join("、")}` };
    if (technical.playable !== true) return { ok: false as const, reason: "成片不可播放" };
    if (version.decodeVerified !== true) return { ok: false as const, reason: "成片尚未通过全解码核验（decodeVerified）" };
    if (!version.targetRatio) return { ok: false as const, reason: "导出成片没有明确目标画幅，无法证明实际宽高与目标一致" };
    if (!technical.probe?.width || !technical.probe?.height
      || !targetAspectRatioMatches(technical.probe.width, technical.probe.height, version.targetRatio)) {
      return { ok: false as const, reason: `导出成片实际画幅与目标不一致：目标 ${version.targetRatio}，实际 ${technical.probe?.width ?? "?"}×${technical.probe?.height ?? "?"}` };
    }
    const checklist = await buildDeliveryChecklist(cwd, record, version);
    if (!checklist.ok || checklist.cut?.playable === false) {
      const reasons = [
        ...checklist.failedReferences.map(item => `${item.path}：${item.reasons.join("、")}`),
        ...checklist.reconcile.map(item => `${item.kind}:${item.id}`),
        ...(checklist.contractValid ? [] : ["交付合同缺失"]),
        ...(checklist.cut?.playable === false ? ["交付清单判定不可播放"] : []),
      ];
      return { ok: false as const, reason: `交付技术核对未通过：${reasons.slice(0, 5).join("；") || "交付清单不通过"}` };
    }
    assertCurrent();
    const at = nowIso();
    record.final = {
      outputPath: version.outputPath,
      pass: false,
      capped: false,
      summary: "无人值守：成片导出成功并通过技术核验（文件可读、全解码、交付合同/源快照与内容 hash 有效）；按技术核验交付，未做独立成片验收。",
      rounds: 0,
      updatedAt: at,
      deliveryStatus: "delivered",
      bestVersion: version.version,
    };
    record.status = "completed";
    record.updatedAt = at;
    for (const [stepId, step] of Object.entries(record.checkpoint?.steps ?? {})) {
      if (step.kind !== "finalReview" || step.status === "done" || step.status === "failed") continue;
      step.status = "done";
      step.lastReason = "无人值守按技术核验交付，无需独立成片验收";
      step.updatedAt = at;
    }
    for (const item of Object.values(record.reviewQueue ?? {})) {
      if (item.kind !== "final" || (item.status !== "pending" && item.status !== "inFlight")) continue;
      item.status = "settled";
      item.lastReason = "无人值守按技术核验交付，无需独立成片验收";
      item.updatedAt = at;
    }
    return { ok: true as const, productionId: record.productionId, outputPath: version.outputPath };
  });
}

/**
 * ACT: 交付选择声明 passed 前必须重做一次交付前核对；任何调用 selectBestDelivery 的入口
 * （10 轮上限收尾、异常收尾）都不能靠“曾经通过过”绕过时间轴/资产可读性。
 */
async function gateDeliverySelection(cwd: string, record: ProductionRecord, selection: DeliverySelection): Promise<DeliverySelection> {
  if (selection.status !== "passed") return selection;
  // ACT: passed 定义要求“有可播放成片”；无 chosen/已 stale 的成片只能按差距交付。
  if (!selection.chosen || selection.chosen.staleAt || selection.chosen.status === "stale") {
    const reason = !selection.chosen ? "交付选择没有可播放的成片版本（无 chosen）" : `交付候选已失效（${selection.chosen.staleReason ?? "stale"}）`;
    recordGap(record, { reason: "deliveryCandidateUnplayable", detail: reason });
    return {
      status: "deliveredWithGaps",
      ...(selection.chosen ? { chosen: selection.chosen } : {}),
      ranking: selection.ranking,
      gaps: [reason, ...selection.gaps],
      summary: `独立成片验收结论为通过，但${reason}；按 deliveredWithGaps 交付并保留差距，不声明 passed。`,
    };
  }
  const checklist = await buildDeliveryChecklist(cwd, record, selection.chosen);
  if (checklist.ok) return selection;
  const reasons = checklist.failedReferences.map(item => `${item.path}：${item.reasons.join("、")}`);
  // ACT: 订单/证据 reconcile 未清同样是差距，不能因为独立评审通过就声明 passed。
  const reconcileReasons = checklist.reconcile.map(item => `${item.kind}:${item.id}${item.detail ? `（${item.detail}）` : ""}`);
  recordGap(record, {
    reason: reasons.length ? "deliveryReferenceInvalid" : "deliveryReconcilePending",
    detail: [...reasons, ...reconcileReasons].join("；").slice(0, 1000),
  });
  const gaps = reasons.length
    ? ["交付前核对未通过：入片引用/源证据失效，先修引用或重导后再声明通过", ...reasons, ...reconcileReasons]
    : ["交付前核对未通过：仍有未结清订单/证据缺口（reconcile），按 deliveredWithGaps 交付并保留差距", ...reconcileReasons];
  return {
    status: "deliveredWithGaps",
    chosen: selection.chosen,
    ranking: selection.ranking,
    gaps,
    summary: `独立成片验收结论为通过，但交付前核对未通过（${[...reasons, ...reconcileReasons].slice(0, 3).join("；") || "证据/对账未清"}）；按 deliveredWithGaps 交付并保留差距，不声明 passed。`,
  };
}

async function writeDeliveryManifest(cwd: string, record: ProductionRecord, final: ProductionFinal, chosen: ProductionExportVersion | undefined) {
  const dir = ".agent/production/deliveries";
  await mkdir(join(cwd, dir), { recursive: true });
  const manifestPath = `${dir}/${record.productionId}.json`;
  const gapsPath = `${dir}/${record.productionId}-gaps.md`;
  const assetReportDir = `${dir}/${record.productionId}-assets`;
  const checklist = await buildDeliveryChecklist(cwd, record, chosen);
  const assetReports: NonNullable<ProductionFinal["deliverables"]>["assetReports"] = [];
  for (const asset of Object.values(record.assets).filter(item => item.review || isAssetAdopted(item) || item.status === "abandoned")) {
    // ACT: 每素材验收报告落独立文件（缺陷明细/证据路径/审查读取记录），manifest 只引用报告路径与关键结论。
    let reportPath: string | undefined;
    if (asset.review) {
      await mkdir(join(cwd, assetReportDir), { recursive: true });
      // ACT: 历史报告按制作/槽/版本/内容身份存放，不再只按槽名覆盖同槽其它版本的报告。
      const contentKey = (asset.contentHash ?? asset.review.hash ?? "").slice(0, 12) || "nocontent";
      reportPath = `${assetReportDir}/${qualityAssetId(asset.slot)}-v${asset.version}-${contentKey}.json`;
      await writeAtomic(join(cwd, reportPath), `${JSON.stringify({
        version: 1,
        kind: "assetReviewReport",
        productionId: record.productionId,
        ...(record.branchId ? { branchId: record.branchId } : {}),
        slot: asset.slot,
        ...(asset.shotId ? { shotId: asset.shotId } : {}),
        path: asset.path,
        mediaType: asset.mediaType,
        status: asset.status,
        adopted: isAssetAdopted(asset),
        assetVersion: asset.version,
        ...(asset.contentHash ? { contentHash: asset.contentHash } : {}),
        ...(asset.review.hash ? { reviewHash: asset.review.hash } : {}),
        ...(asset.prompt ? { prompt: asset.prompt } : {}),
        ...(asset.submittedPrompt ? { submittedPrompt: asset.submittedPrompt } : {}),
        ...(asset.references?.length ? { references: asset.references } : {}),
        review: asset.review,
        defects: asset.review.defects,
        evidencePaths: asset.review.evidence,
        ...(asset.review.reads?.length ? { reads: asset.review.reads } : {}),
        reviewedAt: asset.review.reviewedAt,
      }, null, 2)}\n`, { mode: 0o600 });
    }
    assetReports.push({
      slot: asset.slot,
      ...(asset.shotId ? { shotId: asset.shotId } : {}),
      path: asset.path,
      mediaType: asset.mediaType,
      status: asset.status,
      adopted: isAssetAdopted(asset),
      version: asset.version,
      ...(asset.review?.score !== undefined ? { score: asset.review.score } : {}),
      ...(asset.review?.pass !== undefined ? { pass: asset.review.pass } : {}),
      ...(asset.review?.summary ? { summary: asset.review.summary.slice(0, 1000) } : {}),
      defects: asset.review?.defects?.length ?? 0,
      evidence: asset.review?.evidence?.length ?? 0,
      ...(reportPath ? { reportPath } : {}),
      ...(asset.contentHash ? { contentHash: asset.contentHash } : {}),
      ...(asset.review?.hash ? { reviewHash: asset.review.hash } : {}),
      ...(asset.review?.defects?.length ? { defectDetails: asset.review.defects } : {}),
      ...(asset.review?.evidence?.length ? { evidencePaths: asset.review.evidence } : {}),
      ...(asset.capGap ? { capGap: asset.capGap } : {}),
      ...(asset.abandonReason ? { abandonReason: asset.abandonReason } : {}),
      reviewedAt: asset.review?.reviewedAt ?? asset.reviewedAt ?? null,
    });
  }
  // ACT: 已解除 gap 保留可追溯记录，但不再进入交付清单/未解决差距。
  const gaps = [...new Set([...(final.gaps ?? []), ...activeGaps(record).map(gap => `${gap.reason}${gap.detail ? `：${gap.detail}` : ""}`)])];
  const payload = {
    version: 1,
    productionId: record.productionId,
    ...(record.goal ? { goal: record.goal } : {}),
    ...(record.canvasId ? { canvasId: record.canvasId } : {}),
    ...(record.branchId ? { branchId: record.branchId } : {}),
    deliveryStatus: deliveryStatusOf(final) ?? null,
    rounds: final.rounds,
    createdAt: new Date().toISOString(),
    mainCut: chosen
      ? {
        version: chosen.version,
        outputPath: chosen.outputPath,
        timelineRevision: chosen.timelineRevision,
        ...(chosen.targetRatio ? { targetRatio: chosen.targetRatio } : {}),
        ...(chosen.width ? { width: chosen.width } : {}),
        ...(chosen.height ? { height: chosen.height } : {}),
        ...(chosen.durationSeconds !== undefined ? { durationSeconds: chosen.durationSeconds } : {}),
        ...(chosen.hasAudio !== undefined ? { hasAudio: chosen.hasAudio } : {}),
        status: chosen.status,
        ...(chosen.staleReason ? { staleReason: chosen.staleReason } : {}),
      }
      : null,
    finalReview: chosen?.review ?? null,
    candidates: record.exports.map(version => ({
      version: version.version,
      outputPath: version.outputPath,
      timelineRevision: version.timelineRevision,
      status: version.status,
      ...(version.staleReason ? { staleReason: version.staleReason } : {}),
      reviewed: Boolean(version.review),
      ...(version.review ? {
        pass: version.review.pass,
        ...(version.review.score !== undefined ? { score: version.review.score } : {}),
        deliveryStatus: version.review.deliveryStatus,
        round: version.review.round,
        defects: version.review.defects,
        evidence: version.review.evidence,
        evidenceDir: version.review.evidenceDir,
        ...(version.review.evidenceManifestPath ? { evidenceManifestPath: version.review.evidenceManifestPath } : {}),
        ...(version.review.reportPath ? { reportPath: version.review.reportPath } : {}),
      } : {}),
    })),
    assetReportDir,
    assetReports,
    /** 交付前核对清单（实际入片引用 / 采用版本 / 成功未入片 / 未挂槽备料 / 待对账）。 */
    checklist,
    unresolvedGaps: final.gaps ?? [],
    gaps,
  };
  await writeAtomic(join(cwd, manifestPath), `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  await writeAtomic(join(cwd, gapsPath), `# 未解决差距（${record.productionId}）\n\n${gaps.length ? gaps.map((gap, index) => `${index + 1}. ${gap}`).join("\n") : "无"}\n`, { mode: 0o600 });
  return { manifestPath, gapsPath, finalReviewPath: chosen?.review?.reportPath, assetReports, checklist };
}

function finalFromSelection(selection: DeliverySelection, rounds: number, chosenReview: ProductionExportReview | undefined): ProductionFinal {
  const at = nowIso();
  if (selection.status === "passed" && selection.chosen && chosenReview && !selection.chosen.staleAt && selection.chosen.status !== "stale") {
    return {
      outputPath: selection.chosen.outputPath,
      pass: true,
      summary: selection.summary,
      rounds,
      updatedAt: at,
      deliveryStatus: "passed",
      ...(chosenReview.score !== undefined ? { score: chosenReview.score } : {}),
      bestVersion: selection.chosen.version,
      ranking: selection.ranking,
      gaps: [],
    };
  }
  if (selection.status === "cannotDeliverPlayable") {
    return {
      outputPath: "",
      pass: false,
      capped: true,
      summary: selection.summary,
      rounds,
      updatedAt: at,
      deliveryStatus: "cannotDeliverPlayable",
      ranking: selection.ranking,
      gaps: selection.gaps,
    };
  }
  return {
    outputPath: selection.chosen?.outputPath ?? "",
    pass: false,
    capped: true,
    summary: selection.summary,
    rounds,
    updatedAt: at,
    deliveryStatus: "deliveredWithGaps",
    ...(selection.chosen?.review?.score !== undefined ? { score: selection.chosen.review.score } : {}),
    ...(selection.chosen ? { bestVersion: selection.chosen.version } : {}),
    ranking: selection.ranking,
    gaps: selection.gaps,
  };
}

export type FinalReviewTarget = {
  productionId: string;
  production: ProductionRecord;
  version: ProductionExportVersion;
  /** 制作记录文件的会话键；验收结论必须写回拥有该导出的记录。 */
  recordSessionFile: string;
  cached: boolean;
};

/**
 * 解析“要对哪个导出版本做成片验收”：主 Agent 只能请求本制作最新 pendingAcceptance/exported 版本。
 * 旧版本、已 stale、不存在的版本一律拒绝；已验收过的同一版本按缓存返回（不推进轮次）。
 */
/** 已收尾制作（completed/archived 且有 final）：用于终态下读回旧交付结论；不用于新建/覆盖记录。 */
function findSettledProduction(state: ProductionState | undefined, scope: ProductionScope) {
  if (!state) return undefined;
  const canvasId = normalizeCanvas(scope.canvasId);
  const branchId = scope.branchId?.trim() ?? "";
  return [...state.productions]
    .filter(record => isClosed(record) && Boolean(record.final))
    .filter(record => !canvasId || !normalizeCanvas(record.canvasId) || normalizeCanvas(record.canvasId) === canvasId)
    .filter(record => (record.branchId ?? "") === branchId)
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
}

export async function findFinalReviewTarget(cwd: string, sessionFile: string, input: { outputPath?: string; scope?: ProductionScope }): Promise<FinalReviewTarget> {
  const state = await readStateOrBlock(cwd, sessionFile, Object.assign(new Error("制作记录损坏，无法确认导出版本；已阻止成片验收。请检查 .agent/production 下的记录文件后重新导出。"), { code: "AGENT_PRODUCTION_STATE_CORRUPT" }));
  const scope = resolveScope(sessionFile, input.scope);
  // ACT: 制作收尾后可能已被下一次 run 启动归档；终态交付结论仍要能从最近的已完成记录读回，
  // 但只允许返回已有独立验收结论，未验收候选仍按终态拒绝，不再抽帧。
  const record = (state ? findActiveProduction(state, scope) : undefined) ?? findSettledProduction(state, scope);
  if (!record || !record.exports.length) {
    throw Object.assign(new Error("当前制作没有可验收的导出版本：请先 exportTimeline 导出真实 MP4，再调用 reviewFinalCut 请求独立成片验收。"), { code: "AGENT_FINAL_REVIEW_UNKNOWN" });
  }
  const pending = [...record.exports].reverse().find(item => item.status === "pendingAcceptance" || item.status === "exported");
  const latest = record.exports[record.exports.length - 1];
  const normalized = input.outputPath ? workspaceMediaAssetPath(cwd, input.outputPath) : undefined;
  const byPath = (path: string) => normalized ? workspaceMediaAssetPath(cwd, path) === normalized : path === input.outputPath;
  let version: ProductionExportVersion | undefined;
  if (input.outputPath) {
    version = record.exports.find(item => byPath(item.outputPath));
    if (!version) {
      throw Object.assign(new Error(`成片验收必须绑定本制作当前待验收的导出版本；${input.outputPath} 不在本制作记录里。请先 exportTimeline，再对返回的真实 outputPath 请求验收。`), { code: "AGENT_FINAL_REVIEW_STALE" });
    }
    if (pending && pending !== version) {
      throw Object.assign(new Error(`成片验收只能绑定本制作最新待验收的导出版本 ${pending.outputPath}（第 ${pending.version} 版）；${input.outputPath} 不是最新版本，旧导出的证据不能用于新结论。`), { code: "AGENT_FINAL_REVIEW_STALE" });
    }
    if (!pending && version !== latest) {
      throw Object.assign(new Error(`成片验收只能绑定本制作最新的导出版本 ${latest.outputPath}；${input.outputPath} 已被更新的导出取代，旧证据不得用于新结论。`), { code: "AGENT_FINAL_REVIEW_STALE" });
    }
  } else {
    version = pending ?? latest;
  }
  if (version.status === "stale") {
    throw Object.assign(new Error(`导出版本 ${version.outputPath} 已失效（${version.staleReason ?? "stale"}）：时间轴或导出已变化，旧证据不得用于新结论。请重新 exportTimeline 后再验收。`), { code: "AGENT_FINAL_REVIEW_STALE", data: { outputPath: version.outputPath, staleReason: version.staleReason } });
  }
  if (version.review) return { productionId: record.productionId, production: record, version, recordSessionFile: sessionFile, cached: true };
  // ACT: 制作已收尾（passed/deliveredWithGaps/cannotDeliverPlayable 都是终态）时，未独立验收的技术有效候选
  // 不能在 find 阶段被当作“待验收”继续抽帧；直接返回已交付结论/终态拒绝，避免先抽帧再报 stale。
  if (record.final) {
    const final = record.final;
    const status = deliveryStatusOf(final) ?? (final.pass ? "passed" : "deliveredWithGaps");
    if (status === "delivered" && workspaceMediaAssetPath(cwd, version.outputPath) === workspaceMediaAssetPath(cwd, final.outputPath)) {
      // ACT: 无人值守已按技术核验交付的成片，允许人工模式下追加独立验收（只针对交付的那一版）。
      return { productionId: record.productionId, production: record, version, recordSessionFile: sessionFile, cached: false };
    }
    throw Object.assign(new Error(`制作已收尾（交付状态 ${status}）：${final.summary}${final.bestVersion !== undefined ? `；交付版本第 ${final.bestVersion} 版 ${final.outputPath}` : ""}。第 ${version.version} 版 ${version.outputPath} 未经过独立验收，终态下不再自动抽帧/重审；如需新成片请重新 exportTimeline 产生新制作。`), {
      code: "AGENT_FINAL_REVIEW_SETTLED",
      data: { deliveryStatus: status, outputPath: final.outputPath, rounds: final.rounds, ...(final.bestVersion !== undefined ? { bestVersion: final.bestVersion } : {}), summary: final.summary, gaps: final.gaps ?? [] },
    });
  }
  return { productionId: record.productionId, production: record, version, recordSessionFile: sessionFile, cached: false };
}

/** 把导出版本标记为 stale 并记录 gap（时间轴 revision 变化、文件缺失、被新导出取代）。 */
export async function markExportStale(cwd: string, sessionFile: string, input: { outputPath: string; reason: string; detail?: string }, scopeOverride?: ProductionScope) {
  const scope = resolveScope(sessionFile, scopeOverride);
  return updateState(cwd, sessionFile, state => {
    const record = findActiveProduction(state, scope);
    if (!record) return undefined;
    const normalized = workspaceMediaAssetPath(cwd, input.outputPath);
    const version = (normalized ? record.exports.find(item => workspaceMediaAssetPath(cwd, item.outputPath) === normalized) : undefined)
      ?? record.exports.find(item => item.outputPath === input.outputPath);
    if (!version) return undefined;
    version.staleAt = nowIso();
    version.staleReason = input.reason;
    if (!version.review) version.status = "stale";
    version.updatedAt = nowIso();
    recordGap(record, { reason: `exportStale:${input.reason}`, detail: input.detail ?? input.outputPath });
    record.updatedAt = nowIso();
    return version.version;
  });
}

export type FinalReviewRecordInput = {
  outputPath: string;
  report: {
    pass: boolean;
    score?: number;
    summary: string;
    defects: ProductionExportReviewDefect[];
    evidence: ProductionExportReviewEvidence[];
    deliveryStatus: ProductionDeliveryStatus;
  };
  reviewHash: string;
  contentHash: string;
  evidenceDir: string;
  reportPath?: string;
  evidenceManifestPath?: string;
  reportSha256?: string;
  reads?: string[];
  reviewerUsage?: ProductionExportReview["reviewerUsage"];
  /** 本次成片独立验收使用的有效用户要求文本 hash。 */
  requirementHash?: string;
  scope?: ProductionScope;
};

export type FinalReviewRecordResult = {
  productionId: string;
  version: number;
  outputPath: string;
  rounds: number;
  duplicate: boolean;
  /** ACT: 有效通过 = 独立评审通过且实际交付状态为 passed；reconcile 降级时这里为 false。 */
  pass: boolean;
  /** ACT: 独立评审本身的结论（与交付三态分开），调用方文案必须分开显示。 */
  reviewPass: boolean;
  capped: boolean;
  deliveryStatus: ProductionDeliveryStatus;
  summary: string;
  score?: number;
  final?: ProductionFinal;
  best?: { version: number; outputPath: string; score?: number; summary?: string; deliveryStatus: ProductionDeliveryStatus; gaps: string[] };
};

/** 同一导出版本重复验收（含相同失败报告）不推进轮次、不改写历史结论。 */
function duplicateFinalReviewResult(record: ProductionRecord, version: ProductionExportVersion): FinalReviewRecordResult {
  const review = version.review!;
  const rounds = record.exports.filter(item => item.review).length;
  const final = record.final;
  const deliveryStatus = deliveryStatusOf(final) ?? review.deliveryStatus;
  return {
    productionId: record.productionId,
    version: version.version,
    outputPath: version.outputPath,
    rounds,
    duplicate: true,
    pass: Boolean(review.pass && deliveryStatus === "passed"),
    reviewPass: review.pass,
    capped: Boolean(final?.capped),
    deliveryStatus,
    summary: review.summary,
    ...(review.score !== undefined ? { score: review.score } : {}),
    ...(final ? { final } : {}),
  };
}

/**
 * 落盘一次经服务端校验的独立成片验收结论：
 * - 轮次 = 已独立验收的不同导出版本数（同一导出版本重复报告不增加，直接复用原结论）；
 * - 通过 → final passed；未通过且第 10 个不同版本 → 从历史候选选最佳并 deliveredWithGaps（或 cannotDeliverPlayable）；
 * - 全部候选与验收结论保留，不覆盖历史。
 */
export async function recordFinalReviewResult(cwd: string, sessionFile: string, input: FinalReviewRecordInput): Promise<FinalReviewRecordResult> {
  const scope = resolveScope(sessionFile, input.scope);
  // ACT: 写结论前的源 revision 复核结果。updateState 的 mutate 抛错不会落盘，
  // 因此 mutate 里只记下待标记证据，等写锁释放后再用 markExportStale 落盘并原样抛出。
  let staleBeforeWrite: { outputPath: string; expectedRevision: string; currentRevision?: string } | undefined;
  try {
  return await updateState(cwd, sessionFile, async state => {
    const normalized = workspaceMediaAssetPath(cwd, input.outputPath);
    const locate = (record: ProductionRecord) => (normalized ? record.exports.find(item => workspaceMediaAssetPath(cwd, item.outputPath) === normalized) : undefined)
      ?? record.exports.find(item => item.outputPath === input.outputPath);
    // ACT: 已收尾制作是终态：已验收版本按重复结论返回；未独立验收的技术有效候选不能补写新结论（防绕过独立验收）。
    const existing = findActiveProduction(state, scope) ?? findSettledProduction(state, scope);
    let record: ProductionRecord;
    if (existing?.final) {
      const settledVersion = locate(existing);
      if (settledVersion?.review) return duplicateFinalReviewResult(existing, settledVersion);
      const status = deliveryStatusOf(existing.final) ?? (existing.final.pass ? "passed" : "deliveredWithGaps");
      if (status !== "delivered" || !settledVersion
        || workspaceMediaAssetPath(cwd, settledVersion.outputPath) !== workspaceMediaAssetPath(cwd, existing.final.outputPath)) {
        throw Object.assign(new Error(`制作已收尾（交付状态 ${status}）：${existing.final.summary}。${settledVersion ? `第 ${settledVersion.version} 版 ${settledVersion.outputPath} 未经过独立验收，` : ""}终态下不能补写成片验收结论；如需新成片请重新 exportTimeline 产生新制作。`), {
          code: "AGENT_FINAL_REVIEW_SETTLED",
          data: { deliveryStatus: status, outputPath: existing.final.outputPath, rounds: existing.final.rounds, ...(existing.final.bestVersion !== undefined ? { bestVersion: existing.final.bestVersion } : {}) },
        });
      }
      record = existing;
    } else {
      record = productionForWrite(state, sessionFile, scope);
    }
    const version = locate(record);
    if (!version) throw Object.assign(new Error(`导出版本不在制作记录中：${input.outputPath}`), { code: "AGENT_FINAL_REVIEW_STALE" });
    if (version.status === "stale") throw Object.assign(new Error(`导出版本 ${version.outputPath} 已失效（${version.staleReason ?? "stale"}）；旧证据不得用于新结论，请重新导出后再验收。`), { code: "AGENT_FINAL_REVIEW_STALE" });
    const at = nowIso();
    if (version.review) return duplicateFinalReviewResult(record, version);
    // ACT: 落盘前用实际成片文件复算 hash，并核对它仍是导出登记的那份文件；调用方传入的 hash 只做一致性校验，
    // 不能覆盖导出登记的 fileHash（否则“旧时间轴证据 + 替换后的新文件”会被当成同一次验收）。
    const actual = await exportContentHash(cwd, version.outputPath, version.timelineRevision).catch(() => undefined);
    if (!actual) {
      throw Object.assign(new Error(`成片文件不存在或不可读，无法核对验收内容：${version.outputPath}；本次结论未落盘`), { status: 409, code: "AGENT_FINAL_REVIEW_FILE_MISSING" });
    }
    const sourceSnapshot = version.sourceSnapshot
      ? await readExportSourceSnapshot(cwd, version.exportTaskId ?? "").then(read => (read.ok ? read.snapshot : undefined)).catch(() => undefined)
      : undefined;
    const identity = verifyFinalReviewFileIdentity({
      version,
      actual,
      ...(sourceSnapshot ? { sourceSnapshot: { exportTaskId: sourceSnapshot.exportTaskId, entryHash: sourceSnapshot.entryHash, timelineRevision: sourceSnapshot.timelineRevision } } : {}),
    });
    if (!identity.ok) {
      throw Object.assign(new Error(identity.message), { status: identity.status, code: identity.code, ...(identity.data ? { data: identity.data } : {}) });
    }
    if (input.contentHash && input.contentHash !== actual.contentHash) {
      throw Object.assign(new Error(`成片实际文件内容与本次验收记录不一致：${version.outputPath}；拒绝落盘旧证据结论，请重新导出并验收`), {
        status: 409, code: "AGENT_FINAL_REVIEW_CONTENT_CHANGED",
        data: { outputPath: version.outputPath, recorded: input.contentHash.slice(0, 16), actual: actual.contentHash.slice(0, 16) },
      });
    }
    // ACT: 写最终结论前再复核一次源时间轴。评审开始后源被修改时旧导出证据作废，
    // 必须转 stale 并要求重导，不能把基于旧源的结论写进最终交付。
    if (version.canvasPath) {
      const expectedRevision = version.sourceSnapshot?.revision ?? version.timelineRevision;
      const currentRevision = await readTimelineSnapshot(cwd, version.canvasPath).then(snapshot => snapshot.revision).catch(() => undefined);
      if (!currentRevision || currentRevision !== expectedRevision) {
        staleBeforeWrite = { outputPath: version.outputPath, expectedRevision, ...(currentRevision ? { currentRevision } : {}) };
        throw Object.assign(new Error(`验收结算前源时间轴已变化（导出时 revision ${expectedRevision}，当前 ${currentRevision ?? "不可读"}）：旧成片证据已作废，请重新 exportTimeline 后再验收/交付。`), {
          code: "AGENT_FINAL_REVIEW_STALE",
          data: { outputPath: version.outputPath, expectedRevision, currentRevision },
        });
      }
    }
    // ACT: 带交付证据绑定时，落盘前统一复核证据 sha256/报告 sha256/证据目录归属；不一致直接拒绝。
    if (input.evidenceManifestPath || input.reportPath || input.reportSha256) {
      const bindingValid = await verifyStoredReviewBinding(cwd, {
        outputPath: version.outputPath,
        timelineRevision: version.timelineRevision,
        review: {
          contentHash: actual.contentHash,
          // ACT: 证据目录/报告绑定按本次导出任务身份复核；漏传 exportTaskId 会让真实导出后的
          // 证据目录重算不一致，导致验收结论无法落盘。
          ...(version.exportTaskId ? { exportTaskId: version.exportTaskId } : {}),
          ...(input.evidenceDir ? { evidenceDir: input.evidenceDir } : {}),
          ...(input.evidenceManifestPath ? { evidenceManifestPath: input.evidenceManifestPath } : {}),
          ...(input.reportPath ? { reportPath: input.reportPath } : {}),
          ...(input.reportSha256 ? { reportSha256: input.reportSha256 } : {}),
        },
      });
      if (!bindingValid) {
        throw Object.assign(new Error(`成片验收证据未通过交付前复核（证据 sha256/报告 sha256/证据目录归属不一致）：${version.outputPath}；本次结论未落盘`), { status: 409, code: "AGENT_FINAL_REVIEW_EVIDENCE_STALE" });
      }
    }
    const rounds = record.exports.filter(item => item.review).length + 1;
    const deliveryStatus: ProductionDeliveryStatus = input.report.pass
      ? "passed"
      : input.report.deliveryStatus === "cannotDeliverPlayable" ? "cannotDeliverPlayable" : "deliveredWithGaps";
    version.review = {
      round: rounds,
      pass: input.report.pass,
      ...(input.report.score !== undefined ? { score: input.report.score } : {}),
      summary: input.report.summary,
      defects: input.report.defects,
      evidence: input.report.evidence,
      deliveryStatus,
      reviewedAt: at,
      contentHash: actual.contentHash,
      reviewHash: input.reviewHash,
      evidenceDir: input.evidenceDir,
      // ACT: 验收结论必须绑定本次导出任务身份，证据目录/复核重算才能按同一 exportTaskId 校验。
      ...(version.exportTaskId ? { exportTaskId: version.exportTaskId } : {}),
      ...(input.reportPath ? { reportPath: input.reportPath } : {}),
      ...(input.evidenceManifestPath ? { evidenceManifestPath: input.evidenceManifestPath } : {}),
      ...(input.reportSha256 ? { reportSha256: input.reportSha256 } : {}),
      ...(input.reviewerUsage ? { reviewerUsage: input.reviewerUsage } : {}),
      ...(input.reads?.length ? { reads: input.reads } : {}),
      ...(input.requirementHash ? { requirementHash: input.requirementHash } : {}),
    };
    version.finalRound = rounds;
    version.updatedAt = at;
    version.status = input.report.pass ? "accepted" : "rejected";
    if (input.report.pass) version.acceptedAt = at;
    const branchId = version.branchId ?? record.branchId;
    version.reviewIdentity = finalReviewIdentityHash({
      productionId: record.productionId,
      ...(branchId ? { branchId } : {}),
      ...(version.exportTaskId ? { exportTaskId: version.exportTaskId } : {}),
      fileHash: identity.fileHash,
      timelineRevision: version.timelineRevision,
      contractHash: finalDeliveryContractHash(version.delivery),
    });
    record.updatedAt = at;
    // ACT: 该导出版本已有有效结论，关闭其待审项；按审查身份/内容 hash 精确匹配，避免同版本号换内容结算旧项。
    const finalItem = (version.reviewIdentity ? record.reviewQueue?.[version.reviewIdentity] : undefined)
      ?? Object.values(record.reviewQueue ?? {}).find(item => item.kind === "final"
        && item.exportVersion === version.version
        && (version.fileHash === undefined || item.contentHash === version.fileHash));
    if (finalItem && finalItem.status !== "suspended") {
      finalItem.status = "settled";
      finalItem.updatedAt = at;
    }
    let final: ProductionFinal | undefined;
    if (input.report.pass) {
      // ACT: 通过时也保留全部历史候选的排名与验收结果（不覆盖历史），交付报告可回看每次候选。
      const ranking = await Promise.all(record.exports.map(async item => candidateRankEntry(item, item === version ? { ok: true, reasons: [] } : await inspectExportTechnical(cwd, item))));
      let selection: DeliverySelection = {
        status: "passed",
        chosen: version,
        ranking,
        gaps: [],
        summary: `独立成片验收通过：第 ${version.version} 版 ${version.outputPath}（第 ${rounds} 轮，评分 ${input.report.score ?? "无"}）。`,
      };
      // ACT: 交付前核对实际入片引用/采用版本/未入片/待对账与 v2 源证据；任何一项不通过都不得声明 passed。
      const checklist = await buildDeliveryChecklist(cwd, record, version);
      if (!checklist.ok) {
        const reasons = checklist.failedReferences.map(item => `${item.path}：${item.reasons.join("、")}`);
        const reconcileReasons = checklist.reconcile.map(item => `${item.kind}:${item.id}${item.detail ? `（${item.detail}）` : ""}`);
        selection = {
          status: "deliveredWithGaps",
          chosen: version,
          ranking,
          gaps: reasons.length
            ? ["交付前核对未通过：入片引用/源证据失效，先修引用或重导后再声明通过", ...reasons, ...reconcileReasons]
            : ["交付前核对未通过：仍有未结清订单/证据缺口（reconcile），按 deliveredWithGaps 交付", ...reconcileReasons],
          summary: `独立成片验收结论为通过，但交付前核对未通过（${[...reasons, ...reconcileReasons].slice(0, 3).join("；") || "证据/对账未清"}）；按 deliveredWithGaps 交付并保留差距，不声明 passed。`,
        };
        recordGap(record, {
          reason: reasons.length ? "deliveryReferenceInvalid" : "deliveryReconcilePending",
          detail: [...reasons, ...reconcileReasons].join("；").slice(0, 1000),
        });
      }
      final = finalFromSelection(selection, rounds, version.review);
      // ACT: 评审结论上的交付状态必须反映实际交付三态（reconcile 未清时不能仍显示 passed）。
      version.review.deliveryStatus = deliveryStatusOf(final) ?? deliveryStatus;
      final.deliverables = await writeDeliveryManifest(cwd, record, final, version);
      record.final = final;
      record.status = "completed";
    } else if (rounds >= finalReviewRoundLimit) {
      const selection = await gateDeliverySelection(cwd, record, await selectBestDelivery(cwd, record, rounds, `已到 ${finalReviewRoundLimit} 轮上限仍未通过独立成片验收`));
      final = finalFromSelection(selection, rounds, selection.chosen?.review);
      if (selection.chosen?.review) selection.chosen.review.deliveryStatus = deliveryStatusOf(final) ?? selection.chosen.review.deliveryStatus;
      if (final.deliveryStatus === "deliveredWithGaps" && final.gaps?.length) recordGap(record, { reason: "finalDeliveryWithGaps", detail: final.summary.slice(0, 1000) });
      if (final.deliveryStatus === "cannotDeliverPlayable") recordGap(record, { reason: "finalCannotDeliverPlayable", detail: final.summary.slice(0, 1000) });
      if (selection.chosen) {
        selection.chosen.status = "accepted";
        selection.chosen.acceptedAt = at;
        selection.chosen.finalRound = rounds;
      }
      final.deliverables = await writeDeliveryManifest(cwd, record, final, selection.chosen);
      record.final = final;
      record.status = "completed";
    }
    // ACT: 交付三态可能因 reconcile/证据被降级；返回的 pass 只是“有效通过”，
    // 独立评审结论单独用 reviewPass 表达，避免回执与 final.deliveryStatus 自相矛盾。
    const resultDeliveryStatus = final ? deliveryStatusOf(final) ?? deliveryStatus : deliveryStatus;
    return {
      productionId: record.productionId,
      version: version.version,
      outputPath: version.outputPath,
      rounds,
      duplicate: false,
      pass: Boolean(input.report.pass && resultDeliveryStatus === "passed"),
      reviewPass: input.report.pass,
      capped: Boolean(final?.capped),
      deliveryStatus: resultDeliveryStatus,
      summary: input.report.summary,
      ...(input.report.score !== undefined ? { score: input.report.score } : {}),
      ...(final ? { final } : {}),
      ...(final?.deliveryStatus === "deliveredWithGaps" && final.bestVersion !== undefined
        ? { best: { version: final.bestVersion, outputPath: final.outputPath, ...(final.score !== undefined ? { score: final.score } : {}), ...(final.summary ? { summary: final.summary } : {}), deliveryStatus: "deliveredWithGaps" as const, gaps: final.gaps ?? [] } }
        : {}),
    };
  });
  } catch (error) {
    if (staleBeforeWrite) {
      await markExportStale(cwd, sessionFile, {
        outputPath: staleBeforeWrite.outputPath,
        reason: "timelineChanged",
        detail: `验收结算前复核：导出时 revision ${staleBeforeWrite.expectedRevision}，当前 ${staleBeforeWrite.currentRevision ?? "不可读"}`,
      }, scope).catch(markError => console.warn("[agent] 标记验收失效失败：", markError));
    }
    throw error;
  }
}

export type ProductionDeliveryEnd = {
  productionId?: string;
  final?: ProductionFinal;
  rounds: number;
  alreadySettled: boolean;
};

/**
 * 异常/导出失败收尾：服务端自主从历史候选选最佳并记录交付三态；绝不保留“当前路径”，也不假装通过。
 * ACT: 已达到上限、导出反复失败、时间轴不可用等场景由服务端统一收尾，主 Agent 不能自述结束。
 */
export async function finalizeProductionDelivery(cwd: string, sessionFile: string, input: { reason: string; detail?: string; scope?: ProductionScope; isCurrent?: () => boolean }): Promise<ProductionDeliveryEnd> {
  const scope = resolveScope(sessionFile, input.scope);
  // ACT: 普通空聊天不创建制作记录——没有正式制作目标且没有可收尾记录时直接返回，不落空记录文件。
  if (scope.goal !== "finalVideo") {
    const existing = await readStateOrBlock(cwd, sessionFile).catch(() => undefined);
    const record = existing ? findActiveProduction(existing, scope) ?? findSettledProduction(existing, scope) : undefined;
    if (!record) return { rounds: 0, alreadySettled: false };
  }
  return updateState(cwd, sessionFile, async state => {
    const assertCurrent = () => {
      if (input.isCurrent && !input.isCurrent()) {
        throw Object.assign(new Error("完成写盘前用户输入或控制代次已变化，旧复核不写入当前要求"), { code: "AGENT_SETTLEMENT_STALE" });
      }
    };
    assertCurrent();
    // ACT: 明确指定画布/分支时不得回落到其他分支/主画布的制作记录；已归档（已完成交付）的记录不算当前制作。
    const explicitScope = Boolean(normalizeCanvas(scope.canvasId) || scope.branchId?.trim());
    let record = findActiveProduction(state, scope)
      ?? (explicitScope ? undefined : state.productions.find(item => item.productionId === state.activeProductionId && item.status !== "archived"));
    // ACT: 正式制作（goal=finalVideo）即使 0 素材、0 导出也要写出最后状态与原因；普通空聊天不创建制作记录。
    if (!record && scope.goal === "finalVideo") record = productionForWrite(state, sessionFile, scope);
    if (!record) return { rounds: 0, alreadySettled: false };
    const rounds = record.exports.filter(item => item.review).length;
    if (record.final) {
      const legacyGap = await legacyFinalReviewGap(cwd, record, record.final);
      const final = legacyGap
        ? { ...record.final, pass: false, deliveryStatus: "deliveredWithGaps" as const, gaps: [...(record.final.gaps ?? []), legacyGap] }
        : record.final;
      return { productionId: record.productionId, final, rounds: Math.max(rounds, record.final.rounds), alreadySettled: true };
    }
    if (!record.exports.length) {
      // ACT: 连一次有效导出都没有时也必须把“当前无法交付可播放成片”持久化，不能只留一句主 Agent 自述。
      const final: ProductionFinal = {
        outputPath: "",
        pass: false,
        capped: true,
        summary: `交付状态 cannotDeliverPlayable：制作记录里没有任何真实导出（${input.reason}${input.detail ? `；${input.detail}` : ""}），不交付不可播放的成片，也不宣称验收通过。`,
        rounds: Math.max(rounds, 1),
        updatedAt: nowIso(),
        deliveryStatus: "cannotDeliverPlayable",
        ranking: [],
        gaps: [input.reason, ...(input.detail ? [input.detail.slice(0, 1000)] : [])],
      };
      recordGap(record, { reason: "finalCannotDeliverPlayable", detail: `${input.reason}${input.detail ? `：${input.detail}` : ""}`.slice(0, 1000) });
      assertCurrent();
      final.deliverables = await writeDeliveryManifest(cwd, record, final, undefined);
      assertCurrent();
      record.final = final;
      record.status = "completed";
      record.updatedAt = nowIso();
      return { productionId: record.productionId, final, rounds: final.rounds, alreadySettled: false };
    }
    const selection = await gateDeliverySelection(cwd, record, await selectBestDelivery(cwd, record, rounds, input.reason));
    const final = finalFromSelection(selection, Math.max(rounds, 1), selection.chosen?.review);
    if (input.detail) final.gaps = [...(final.gaps ?? []), input.detail.slice(0, 1000)];
    if (final.deliveryStatus === "deliveredWithGaps") recordGap(record, { reason: "finalDeliveryWithGaps", detail: `${input.reason}${input.detail ? `：${input.detail}` : ""}`.slice(0, 1000) });
    if (final.deliveryStatus === "cannotDeliverPlayable") recordGap(record, { reason: "finalCannotDeliverPlayable", detail: `${input.reason}${input.detail ? `：${input.detail}` : ""}`.slice(0, 1000) });
    if (selection.chosen) {
      selection.chosen.status = "accepted";
      selection.chosen.acceptedAt = nowIso();
      selection.chosen.finalRound = final.rounds;
    }
    assertCurrent();
    final.deliverables = await writeDeliveryManifest(cwd, record, final, selection.chosen);
    assertCurrent();
    record.final = final;
    record.status = "completed";
    record.updatedAt = nowIso();
    return { productionId: record.productionId, final, rounds: final.rounds, alreadySettled: false };
  });
}

export type ProductionDeliveryView = {
  productionId: string;
  rounds: number;
  final?: ProductionFinal;
  deliveryStatus?: ProductionDeliveryStatus;
  latestExport?: {
    version: number;
    outputPath: string;
    timelineRevision: string;
    status: ProductionExportStatus;
    staleReason?: string;
    reviewed: boolean;
    pass?: boolean;
    score?: number;
    summary?: string;
    defects: ProductionExportReviewDefect[];
  };
  pendingReview: { version: number; outputPath: string; timelineRevision: string }[];
  reviewedVersions: number;
  gaps: string[];
};

/** 只读交付状态：无人值守收尾/会话快照/进度接口都从这里读，不依赖内存自报字段。 */
export async function readProductionDelivery(cwd: string, sessionFile: string, scopeOverride?: ProductionScope): Promise<ProductionDeliveryView | undefined> {
  const state = await readProductionState(cwd, sessionFile);
  if (!state) return undefined;
  // ACT: 分支/画布必须命中自己的制作记录；已归档交付记录不冒充当前交付状态。
  const scope = resolveScope(sessionFile, scopeOverride);
  const explicitScope = Boolean(normalizeCanvas(scope.canvasId) || scope.branchId?.trim());
  const record = findActiveProduction(state, scope)
    ?? (explicitScope ? undefined : state.productions.find(item => item.productionId === state.activeProductionId && item.status !== "archived"));
  if (!record) return undefined;
  const reviewedVersions = record.exports.filter(item => item.review).length;
  const latest = record.exports[record.exports.length - 1];
  let final = record.final;
  const legacyGap = await legacyFinalReviewGap(cwd, record, final);
  if (final && legacyGap) {
    final = { ...final, pass: false, deliveryStatus: "deliveredWithGaps" as const, gaps: [...(final.gaps ?? []), legacyGap] };
  }
  return {
    productionId: record.productionId,
    rounds: final ? Math.max(reviewedVersions, final.rounds) : reviewedVersions,
    ...(final ? { final } : {}),
    ...(deliveryStatusOf(final) ? { deliveryStatus: deliveryStatusOf(final) } : {}),
    ...(latest ? {
      latestExport: {
        version: latest.version,
        outputPath: latest.outputPath,
        timelineRevision: latest.timelineRevision,
        status: latest.status,
        ...(latest.staleReason ? { staleReason: latest.staleReason } : {}),
        reviewed: Boolean(latest.review),
        ...(latest.review ? {
          pass: latest.review.pass,
          ...(latest.review.score !== undefined ? { score: latest.review.score } : {}),
          summary: latest.review.summary,
          defects: latest.review.defects,
        } : { defects: [] }),
      },
    } : {}),
    pendingReview: record.exports
      .filter(item => !item.review && (item.status === "pendingAcceptance" || item.status === "exported"))
      .map(item => ({ version: item.version, outputPath: item.outputPath, timelineRevision: item.timelineRevision })),
    reviewedVersions,
    gaps: record.final?.gaps ?? activeGaps(record).slice(-10).map(gap => `${gap.reason}${gap.detail ? `：${gap.detail}` : ""}`),
  };
}

export async function recordProductionGap(cwd: string, sessionFile: string, input: { reason: string; slot?: string; taskId?: string; detail?: string; productionId?: string }, scopeOverride?: ProductionScope) {
  const scope = resolveScope(sessionFile, scopeOverride);
  await updateState(cwd, sessionFile, state => {
    const record = input.productionId
      ? state.productions.find(item => item.productionId === input.productionId)
      : productionForWrite(state, sessionFile, scope);
    if (!record) return;
    recordGap(record, input);
  });
}

// ---------------------------------------------------------------------------
// 持久检查点、步骤级挂起、唯一执行权与工作区待恢复索引
// ---------------------------------------------------------------------------

/** 无进展挂起原因前缀；只有它会在真实前进时自动解除，缺材料/人工确认等其他挂起要显式恢复。 */
export const productionNoProgressReason = "连续恢复无进展";

/** ACT: 制作可能在 run 中途创建；补齐根身份/偏好版本/模型，重启恢复与启动续跑才有依据。 */
function applyRecordCheckpointIdentity(record: ProductionRecord, sessionFile: string, extra: { preferenceVersion?: number }) {
  const checkpoint = ensureCheckpoint(record);
  if (!checkpoint.rootSessionFile) checkpoint.rootSessionFile = sessionFile;
  if (!checkpoint.rootState) checkpoint.rootState = "running";
  if (checkpoint.preferenceVersion === undefined && extra.preferenceVersion !== undefined) checkpoint.preferenceVersion = extra.preferenceVersion;
  // 只记录文本 Agent 模型；媒体供应商/模型属于产物身份，不能当作续跑 run 的模型。
  const liveModel = getAgentRunControlBySessionId(sessionFile)?.model;
  if (!checkpoint.model && liveModel) checkpoint.model = liveModel;
}

function ensureCheckpoint(record: ProductionRecord): ProductionCheckpoint {
  if (!record.checkpoint) {
    record.checkpoint = {
      version: 1,
      rootSessionFile: record.sessionFile,
      rootState: "interrupted",
      steps: {},
      counts: { recoveries: 0, noProgress: 0 },
    };
  }
  return record.checkpoint;
}

function recordForCheckpoint(state: ProductionState, productionId?: string): ProductionRecord | undefined {
  if (productionId) return state.productions.find(item => item.productionId === productionId);
  const active = state.activeProductionId
    ? state.productions.find(item => item.productionId === state.activeProductionId && item.status !== "archived")
    : undefined;
  if (active) return active;
  return [...state.productions].filter(item => item.status !== "archived").sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
}

/** ACT: 恢复复核判定证据失效时的步骤原因前缀；同步投影遇到该前缀的待核对步骤不得改写回 done。 */
export const productionStepEvidenceReconcilePrefix = "恢复复核证据失效";

const runnableStepStatuses = new Set<ProductionStepStatus>(["pending", "running"]);

/** 根状态：用户停止/交付终态优先；只要还有独立可运行步骤，根仍算运行（不被其他步骤挂起拖死）。 */
export function deriveRootState(record: ProductionRecord): ProductionRootState {
  const checkpoint = record.checkpoint;
  if (checkpoint?.stop?.autoresume === false) return "userStopped";
  if (record.final && deliveryStatusOf(record.final)) return "delivered";
  // ACT: 没有 final/真实交付证据的旧 completed 不能冒充 delivered；按步骤与中断状态继续核对或接续。
  const steps = Object.values(checkpoint?.steps ?? {});
  if (steps.some(step => runnableStepStatuses.has(step.status))) return "running";
  if (steps.some(step => step.status === "reconcileRequired")) return "reconcileRequired";
  if (steps.some(step => step.status === "waitingExecutor")) return "waitingExecutor";
  if (steps.some(step => step.status === "failed")) return "failed";
  if (steps.length) return "interrupted";
  // ACT: userStopped 只能由 checkpoint.stop 派生；停止标记已删除（用户显式继续）后，
  // 不能再用上一周期的持久 rootState 把制作重新说成“已停止”。
  if (checkpoint?.rootState === "delivered") return "delivered";
  return "interrupted";
}

export function refreshProductionRootState(record: ProductionRecord): ProductionRootState {
  const checkpoint = ensureCheckpoint(record);
  checkpoint.rootState = deriveRootState(record);
  return checkpoint.rootState;
}

/**
 * 从制作记录的真实状态投影步骤（幂等）：素材审查、在途媒体任务、导出对账、成片验收。
 * 只新增/更新未终态步骤；已 done/failed 的步骤不因重读被重置。
 */
export function syncProductionCheckpointSteps(record: ProductionRecord) {
  const checkpoint = ensureCheckpoint(record);
  const at = nowIso();
  const terminal: ProductionStepStatus[] = ["done", "failed"];
  const held: ProductionStepStatus[] = ["suspended", "waitingExecutor", "reconcileRequired"];
  const ensure = (stepId: string, kind: ProductionStepKind, patch: Partial<ProductionStep>) => {
    const existing = checkpoint.steps[stepId];
    if (existing && terminal.includes(existing.status)) return existing;
    // ACT: 恢复投影不能把持久挂起/等执行端/待对账降级成 pending；只有真实完成或新的明确核对结果可推进。
    if (existing && held.includes(existing.status) && patch.status === "pending") return existing;
    const step: ProductionStep = existing ?? { stepId, kind, status: "pending", staleCount: 0, updatedAt: at };
    step.kind = kind;
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) (step as unknown as Record<string, unknown>)[key] = value;
    }
    step.updatedAt = at;
    checkpoint.steps[stepId] = step;
    return step;
  };
  const slots = new Map<string, ProductionAsset[]>();
  for (const asset of Object.values(record.assets)) {
    const slot = asset.slot || qualityAssetId(asset.path);
    slots.set(slot, [...(slots.get(slot) ?? []), asset]);
  }
  for (const [slot, assets] of slots) {
    const sorted = [...assets].sort((left, right) => (left.version - right.version) || left.createdAt.localeCompare(right.createdAt));
    // ACT: 素材独立审查已关闭，旧 pendingQuality/failed 状态不再生成待审步骤；
    // 历史遗留的 review 步骤也不能再以 pending 卡住续轮。
    const step = checkpoint.steps[`review:${slot}`];
    if (step && !terminal.includes(step.status)) step.status = "done";
  }
  for (const pending of Object.values(record.pendingTasks)) {
    const stepId = `media:${pending.taskId}`;
    const registered = Object.values(record.assets).some(asset => asset.taskId === pending.taskId && asset.status !== "superseded");
    if (pending.status === "succeeded") {
      if (registered) {
        const step = checkpoint.steps[stepId];
        // ACT: 取消/失败后按更新结算版本认领成功时，同一 taskId 的最新事实是成功，不能停在旧 failed。
        if (step && !terminal.includes(step.status)) step.status = "done";
        else if (step && step.status === "failed" && (pending.settlementVersion ?? 1) > 1) {
          step.status = "done";
          delete step.lastReason;
          step.updatedAt = at;
        }
      } else {
        // ACT: 认领写制作后未确认：回执已落 pendingTasks 但产物未登记，留待恢复端按同一 taskId 幂等补登。
        ensure(stepId, "media", { taskId: pending.taskId, status: "pending", lastReason: "回执已结算但产物未登记，需按原 taskId 幂等补登" });
      }
      continue;
    }
    if (pending.status === "failed" || pending.status === "canceled") {
      const step = checkpoint.steps[stepId];
      if (step) step.status = "failed";
      else ensure(stepId, "media", { taskId: pending.taskId, status: "failed", ...(pending.slot ? { slot: pending.slot } : {}) });
      continue;
    }
    if (pending.status === "unknown" || pending.status === "reconcileRequired") {
      ensure(stepId, "media", {
        taskId: pending.taskId,
        status: "reconcileRequired",
        ...(pending.slot ? { slot: pending.slot } : {}),
        ...(pending.opId ? { opId: pending.opId } : {}),
        lastReason: "供应商订单状态不明：只按原句柄/账本核对，禁止自动重投",
      });
      continue;
    }
    ensure(stepId, "media", {
      taskId: pending.taskId,
      status: "pending",
      ...(pending.slot ? { slot: pending.slot } : {}),
      ...(pending.opId ? { opId: pending.opId } : {}),
      lastReason: "已登记任务在途：只核对已有订单，不自动重投",
    });
  }
  for (const operation of Object.values(record.operations)) {
    if (operation.kind !== "export") continue;
    const stepId = `export:${operation.opId}`;
    if (operation.status === "submitted") {
      ensure(stepId, "export", {
        status: "pending",
        opId: operation.opId,
        ...(operation.exportTaskId ? { exportTaskId: operation.exportTaskId } : {}),
        lastReason: "导出任务在途：只按已有 exportTaskId 对账",
      });
    } else if (operation.status === "unknown") {
      ensure(stepId, "export", { status: "reconcileRequired", opId: operation.opId, lastReason: "导出任务账本不确定：保留证据待核对" });
    } else if (operation.status === "failed" || operation.status === "canceled") {
      const step = checkpoint.steps[stepId];
      if (step) step.status = "failed";
    } else {
      const step = checkpoint.steps[stepId];
      // ACT: 只有“恢复复核判定证据失效”的待核对步骤不能被操作 succeeded 重新算成 done
      // （成片文件可能已被删除）；其它待核对（如订单状态不明）仍按既有语义在账本恢复后转为完成。
      const evidenceHold = step?.status === "reconcileRequired" && step.lastReason?.startsWith(productionStepEvidenceReconcilePrefix);
      if (step && !terminal.includes(step.status) && !evidenceHold) step.status = "done";
    }
  }
  for (const version of record.exports) {
    if (record.final) continue;
    if (version.review) continue;
    if (version.status !== "pendingAcceptance" && version.status !== "exported") continue;
    const stepId = `finalReview:${version.version}`;
    // ACT: 无 v2 源证据的版本不能建 pending 的成片验收步骤，否则 deriveRootState 一直报 running，
    // 恢复/无人值守会围着永远无法通过的步骤打转。标 reconcileRequired + gap，让根状态变成待对账。
    if (version.sourceEvidence?.status !== "frozen" || !version.sourceSnapshot) {
      ensure(stepId, "finalReview", { status: "reconcileRequired", lastReason: "导出缺少可核验的 v2 源证据：禁止自动评审，需重导/重核" });
      recordGap(record, {
        reason: sourceEvidenceGapReason[version.sourceEvidence?.status ?? "missing"],
        ...(version.canvasPath ? { slot: version.canvasPath } : {}),
        ...(version.exportTaskId ? { taskId: version.exportTaskId } : {}),
        detail: version.sourceEvidence?.detail ?? "导出版本没有可核验的 v2 源证据",
      });
      continue;
    }
    // 证据后来补齐（恢复对账重新绑定成功）时，只把“因源证据缺失而挂起”的步骤放回 pending，不动其它待对账原因。
    const heldStep = checkpoint.steps[stepId];
    if (heldStep?.status === "reconcileRequired" && heldStep.lastReason?.includes("源证据")) {
      heldStep.status = "pending";
      heldStep.updatedAt = at;
    }
    ensure(stepId, "finalReview", { status: "pending", lastReason: "导出完成待独立成片验收" });
  }
  // ACT: 成片验收步骤只对“仍待验收且未出结论”的导出版本有效。
  // 已出评审结论即视为该步骤已完成（通过/不通过都是结论）；stale/不存在由交付清单与 gap 表达，
  // 不能保留 pending/reconcileRequired 步骤让 rootState 永远停在 running/待对账。
  for (const [stepId, step] of Object.entries(checkpoint.steps)) {
    if (step.kind !== "finalReview" || terminal.includes(step.status)) continue;
    // ACT: 恢复复核判定验收证据失效（reconcileRequired）时不能被“导出版本不存在/已失效就关闭”的
    // 既有语义改写回 done，否则等于凭检查点伪造完成。
    if (step.status === "reconcileRequired" && step.lastReason?.startsWith(productionStepEvidenceReconcilePrefix)) continue;
    const versionNumber = Number(stepId.slice("finalReview:".length));
    const version = record.exports.find(item => item.version === versionNumber);
    if (version && !version.review && (version.status === "pendingAcceptance" || version.status === "exported")) continue;
    step.status = "done";
    step.lastReason = !version
      ? "导出版本已不存在，成片验收步骤关闭"
      : version.review
        ? `导出版本已出独立评审结论（${version.review.pass ? "通过" : "未通过"}），成片验收步骤关闭`
        : `导出版本已失效（${version.staleReason ?? version.status}），成片验收步骤关闭`;
    step.updatedAt = at;
  }
  // ACT: 已完成的桥步骤不沉积在检查点；waiting/reconcile/pending 保留给窗口接回与对账。
  for (const [stepId, step] of Object.entries(checkpoint.steps)) {
    if (step.kind === "bridge" && step.status === "done") delete checkpoint.steps[stepId];
  }
  refreshProductionRootState(record);
}

export type ProductionStepInput = {
  productionId?: string;
  stepId: string;
  kind?: ProductionStepKind;
  status?: ProductionStepStatus;
  opId?: string;
  taskId?: string;
  exportTaskId?: string;
  slot?: string;
  browserBound?: boolean;
  reason?: string;
};

function applyStepInput(step: ProductionStep, input: ProductionStepInput, at: string) {
  if (input.kind) step.kind = input.kind;
  if (input.status) step.status = input.status;
  if (input.opId) step.opId = input.opId;
  if (input.taskId) step.taskId = input.taskId;
  if (input.exportTaskId) step.exportTaskId = input.exportTaskId;
  if (input.slot) step.slot = input.slot;
  if (input.browserBound !== undefined) step.browserBound = input.browserBound;
  if (input.reason !== undefined) step.lastReason = input.reason;
  step.updatedAt = at;
}

/** 登记/更新一个可恢复步骤；不创建制作记录（恢复端只操作已有记录）。 */
export async function upsertProductionStep(cwd: string, sessionFile: string, input: ProductionStepInput): Promise<ProductionStep | undefined> {
  return updateState(cwd, sessionFile, state => {
    const record = recordForCheckpoint(state, input.productionId);
    if (!record) return undefined;
    const checkpoint = ensureCheckpoint(record);
    const at = nowIso();
    const existing = checkpoint.steps[input.stepId];
    // ACT: 持久挂起/等执行端/待对账步骤不能被普通 upsert 写回 pending；只有明确核对流程能解除。
    if (existing && (existing.status === "suspended" || existing.status === "waitingExecutor" || existing.status === "reconcileRequired")
      && input.status === "pending") {
      return existing;
    }
    const step = existing ?? { stepId: input.stepId, kind: input.kind ?? "media", status: input.status ?? "pending", staleCount: 0, updatedAt: at };
    applyStepInput(step, input, at);
    checkpoint.steps[input.stepId] = step;
    refreshProductionRootState(record);
    record.updatedAt = at;
    return step;
  });
}

/**
 * 真实前进：内容版本/供应商状态/审查/导出/分支状态确实变化时清零该步骤无进展计数并留下最后进度。
 * 只有同一步骤的真实前进才清零，不按全局回合数清零。
 */
export async function markProductionStepProgress(cwd: string, sessionFile: string, input: {
  productionId?: string; stepId: string; mark: string; summary?: string; status?: ProductionStepStatus;
}): Promise<ProductionStep | undefined> {
  return updateState(cwd, sessionFile, state => {
    const record = recordForCheckpoint(state, input.productionId);
    if (!record) return undefined;
    const checkpoint = ensureCheckpoint(record);
    const at = nowIso();
    const step = checkpoint.steps[input.stepId] ?? {
      stepId: input.stepId, kind: "media" as ProductionStepKind, status: "pending" as ProductionStepStatus, staleCount: 0, updatedAt: at,
    };
    const progressed = step.lastProgressMark !== input.mark;
    if (progressed) {
      if (step.staleCount) checkpoint.counts.noProgress = Math.max(0, checkpoint.counts.noProgress - step.staleCount);
      step.staleCount = 0;
      step.lastProgressMark = input.mark;
      step.lastProgressAt = at;
      // ACT: 只有“连续恢复无进展”类挂起会因真实前进自动解除；人工确认/缺材料/对账等确定性挂起
      // 与等待/待对账状态保持原状和原因，避免一次进度指纹变化就绕过硬门。
      const noProgressSuspended = step.status === "suspended" && step.lastReason?.startsWith(productionNoProgressReason) === true;
      if (noProgressSuspended) {
        step.status = "running";
        step.lastReason = undefined;
      } else if (step.status === "pending" || step.status === "running") {
        step.lastReason = undefined;
      }
      if (input.status) step.status = input.status;
    } else if (input.status) {
      step.status = input.status;
    }
    step.updatedAt = at;
    checkpoint.steps[input.stepId] = step;
    checkpoint.lastProgress = { at, summary: input.summary ?? input.stepId };
    refreshProductionRootState(record);
    record.updatedAt = at;
    return step;
  });
}

export type ProductionStepRecovery = { step?: ProductionStep; staleCount: number; suspended: boolean; reason?: string };

/**
 * 开始一次步骤级恢复：同一可执行步骤连续 3 次恢复没有真实前进时挂起并保存原因。
 * ACT: mark 是调用方从内容版本/供应商状态/审查/导出/分支状态算出的指纹；没有指纹（等待外部事件）不计次数，避免自旋扣数。
 */
export async function beginProductionStepRecovery(cwd: string, sessionFile: string, input: ProductionStepInput & { mark?: string }): Promise<ProductionStepRecovery> {
  return updateState(cwd, sessionFile, state => {
    const record = recordForCheckpoint(state, input.productionId);
    if (!record) return { staleCount: 0, suspended: false };
    const checkpoint = ensureCheckpoint(record);
    const at = nowIso();
    const step = checkpoint.steps[input.stepId] ?? {
      stepId: input.stepId, kind: input.kind ?? "media", status: "pending" as ProductionStepStatus, staleCount: 0, updatedAt: at,
    };
    applyStepInput(step, input, at);
    checkpoint.steps[input.stepId] = step;
    if (step.status === "done" || step.status === "failed") return { step, staleCount: step.staleCount, suspended: false };
    checkpoint.counts.recoveries += 1;
    if (step.status === "suspended" && step.lastReason?.startsWith(productionNoProgressReason)) {
      return { step, staleCount: step.staleCount, suspended: true, ...(step.lastReason ? { reason: step.lastReason } : {}) };
    }
    if (input.mark === undefined) {
      // 等待外部事件/缺执行端：不累计、不自旋，也不把待执行步骤标成运行中。
    } else if (step.lastProgressMark === undefined) {
      // 第一次拿到基线，不视为无进展；步骤状态由真实执行/调用方决定，恢复入口不代为标运行中。
      step.lastProgressMark = input.mark;
      step.lastProgressAt = at;
      step.staleCount = 0;
    } else if (step.lastProgressMark === input.mark) {
      step.staleCount += 1;
      checkpoint.counts.noProgress += 1;
    } else {
      step.lastProgressMark = input.mark;
      step.lastProgressAt = at;
      step.staleCount = 0;
    }
    const limit = step.staleLimit ?? productionStepStaleLimit;
    let suspended = false;
    if (step.staleCount >= limit) {
      step.status = "suspended";
      step.lastReason = `${productionNoProgressReason}（连续 ${step.staleCount}/${limit} 次恢复没有真实前进${input.reason ? `：${input.reason}` : ""}）`;
      suspended = true;
    }
    step.updatedAt = at;
    refreshProductionRootState(record);
    record.updatedAt = at;
    return { step, staleCount: step.staleCount, suspended, ...(step.lastReason ? { reason: step.lastReason } : {}) };
  });
}

/** 挂起一个步骤（缺材料/人工确认/不确定订单只阻塞依赖步骤，不拖死整个制作）。 */
export async function suspendProductionStep(cwd: string, sessionFile: string, input: { productionId?: string; stepId: string; reason: string }): Promise<ProductionStep | undefined> {
  return updateState(cwd, sessionFile, state => {
    const record = recordForCheckpoint(state, input.productionId);
    if (!record) return undefined;
    const checkpoint = ensureCheckpoint(record);
    const at = nowIso();
    const step = checkpoint.steps[input.stepId] ?? { stepId: input.stepId, kind: "media" as ProductionStepKind, status: "suspended" as ProductionStepStatus, staleCount: 0, updatedAt: at };
    step.status = "suspended";
    step.lastReason = input.reason;
    step.updatedAt = at;
    checkpoint.steps[input.stepId] = step;
    refreshProductionRootState(record);
    record.updatedAt = at;
    return step;
  });
}

/** ACT: 恢复复核步骤证据后的写回项：步骤新状态/原因 + 需要保留的 gap。 */
export type ProductionStepEvidenceUpdate = {
  stepId: string;
  status: ProductionStepStatus;
  reason: string;
  gap?: { reason: string; detail?: string; slot?: string; taskId?: string };
};

/**
 * ACT: 恢复入口复核 checkpoint 步骤证据后原子写回步骤状态与 gap。
 * 只改已存在步骤（不新建制作/步骤），复核失败转 reconcileRequired/failed，不凭检查点继续声称完成。
 */
export async function recordProductionStepEvidence(
  cwd: string,
  sessionFile: string,
  productionId: string,
  updates: readonly ProductionStepEvidenceUpdate[],
): Promise<boolean> {
  if (!updates.length) return false;
  return updateState(cwd, sessionFile, state => {
    const record = state.productions.find(item => item.productionId === productionId);
    if (!record?.checkpoint) return false;
    const at = nowIso();
    let changed = false;
    for (const update of updates) {
      const step = record.checkpoint.steps[update.stepId];
      if (!step) continue;
      if (step.status !== update.status || step.lastReason !== update.reason) {
        step.status = update.status;
        step.lastReason = update.reason;
        step.updatedAt = at;
        changed = true;
      }
      if (update.gap) recordGap(record, update.gap);
    }
    if (!changed) return false;
    refreshProductionRootState(record);
    record.updatedAt = at;
    return true;
  });
}

/** 所有窗口关闭：浏览器依赖步骤进入 waitingExecutor，其他步骤继续；执行槽释放由运行时按返回的 rootState 决定。 */
export async function markProductionExecutorUnavailable(cwd: string, sessionFile: string, input: { productionId?: string; stepIds?: string[]; reason?: string; isCurrent?: () => boolean } = {}): Promise<{ waiting: string[]; rootState: ProductionRootState }> {
  return updateState(cwd, sessionFile, state => {
    const record = recordForCheckpoint(state, input.productionId);
    if (input.isCurrent?.() === false || !record) return { waiting: [], rootState: "noProduction" as ProductionRootState };
    const checkpoint = ensureCheckpoint(record);
    const at = nowIso();
    const targets = input.stepIds?.length
      ? input.stepIds.flatMap(id => checkpoint.steps[id] ? [checkpoint.steps[id]!] : [])
      : Object.values(checkpoint.steps).filter(step => step.browserBound);
    for (const step of targets) {
      if (step.status !== "pending" && step.status !== "running") continue;
      step.status = "waitingExecutor";
      step.lastReason = input.reason ?? "所有窗口已关闭，步骤等待浏览器执行端接回";
      step.updatedAt = at;
    }
    if (checkpoint.execution) checkpoint.execution.executorAvailable = false;
    const rootState = refreshProductionRootState(record);
    record.updatedAt = at;
    return { waiting: targets.map(step => step.stepId), rootState };
  });
}

/** 有窗口接回：waitingExecutor 步骤恢复为可调度；不影响用户停止或其他挂起原因。 */
/** ACT: 本进程已登记/恢复的浏览器桥步骤 opId；回执只处理这些，避免每次结算都读制作记录。 */
const browserBridgeStepOpIds = new Set<string>();

export async function resumeProductionExecutorSteps(cwd: string, sessionFile: string, input: { productionId?: string; stepIds?: string[]; isCurrent?: () => boolean } = {}): Promise<{ resumed: string[]; rootState: ProductionRootState }> {
  return updateState(cwd, sessionFile, state => {
    const record = recordForCheckpoint(state, input.productionId);
    if (input.isCurrent?.() === false || !record) return { resumed: [], rootState: "noProduction" as ProductionRootState };
    const checkpoint = ensureCheckpoint(record);
    const at = nowIso();
    const targets = input.stepIds?.length
      ? input.stepIds.flatMap(id => checkpoint.steps[id] ? [checkpoint.steps[id]!] : [])
      : Object.values(checkpoint.steps).filter(step => step.status === "waitingExecutor");
    for (const step of targets) {
      if (step.status !== "waitingExecutor") continue;
      step.status = "pending";
      if (step.lastReason?.includes("等待浏览器执行端")) step.lastReason = undefined;
      step.updatedAt = at;
      // ACT: 接回的桥步骤回执到达时要能标终态；跨进程恢复的步骤在这里重新纳入跟踪。
      if (step.kind === "bridge" && step.opId) browserBridgeStepOpIds.add(step.opId);
    }
    if (checkpoint.execution) checkpoint.execution.executorAvailable = true;
    const rootState = refreshProductionRootState(record);
    record.updatedAt = at;
    return { resumed: targets.map(step => step.stepId), rootState };
  });
}

/**
 * ACT: 浏览器执行端离线时，把挂起的桥写投影成 browserBound production step。
 * 只做 best-effort：制作记录不存在/不可写都不影响桥调用本身的失败语义。
 */
export async function recordBrowserBridgeStep(cwd: string, sessionFile: string | undefined, input: {
  opId: string; name?: string; status: "pending" | "done" | "failed" | "reconcileRequired"; reason?: string;
}) {
  if (!sessionFile || sessionFile === workspaceProductionKey || !input.opId) return;
  try {
    await updateState(cwd, sessionFile, state => {
      const record = state.productions.find(item => item.productionId === state.activeProductionId && item.status !== "archived")
        ?? state.productions.filter(item => item.status !== "archived").sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
      if (!record) return;
      const checkpoint = ensureCheckpoint(record);
      const stepId = `bridge:${input.opId}`;
      const existing = checkpoint.steps[stepId];
      // 终态只更新已登记的步，不给普通读/写回执凭空造步骤。
      if (!existing && input.status !== "pending") return;
      const at = nowIso();
      const step: ProductionStep = existing ?? {
        stepId, kind: "bridge", status: "pending", staleCount: 0, updatedAt: at, browserBound: true,
      };
      step.kind = "bridge";
      step.browserBound = true;
      step.opId = input.opId;
      step.status = input.status;
      if (input.reason) step.lastReason = input.reason;
      step.updatedAt = at;
      checkpoint.steps[stepId] = step;
      if (input.status === "pending") browserBridgeStepOpIds.add(input.opId);
      refreshProductionRootState(record);
      record.updatedAt = at;
    });
  } catch (error) {
    console.warn("[agent] 记录浏览器桥步骤失败：", error);
  }
}

/** ACT: 桥回执结算后把对应 browserBound step 标终态；未跟踪的 opId 直接忽略。 */
export async function completeBrowserBridgeStep(cwd: string, sessionFile: string | undefined, opId: string, status: "done" | "failed" | "reconcileRequired", reason?: string) {
  if (!sessionFile || !browserBridgeStepOpIds.has(opId)) return;
  browserBridgeStepOpIds.delete(opId);
  await recordBrowserBridgeStep(cwd, sessionFile, { opId, status, ...(reason ? { reason } : {}) }).catch(() => {});
}

export type ProductionExecutionClaimResult = {
  acquired: boolean;
  reason?: "noProduction" | "stopped" | "delivered" | "heldByOtherRun" | "preferenceMismatch" | "stopChanged";
  record?: ProductionRecord;
  holder?: ProductionExecutionClaim;
  /** 进程内快路径只能拿到持有人 runId；持久租约分支同时返回完整 holder。 */
  holderRunId?: string;
};

/**
 * ACT: 执行租约是否真的由活着的执行者持有：租约未过期，且同一进程实例或该 run 仍是活动 control。
 * 旧进程被 kill 后残留的租约（instanceId 不同且没有对应活动 control）不算持有，恢复入口按可接管处理。
 */
export function isProductionExecutionHeldLive(sessionFile: string, claim: ProductionExecutionClaim | undefined): boolean {
  if (!claim) return false;
  if (Date.parse(claim.leaseExpiresAt) <= Date.now()) return false;
  if (claim.instanceId === processExecutionInstance) return true;
  return getAgentRunControlBySessionId(sessionFile)?.runId === claim.runId;
}

/**
 * 竞争同一制作的唯一执行权：启动与 attach 走同一入口，只有拿到执行权的根 run 继续恢复步骤。
 * 租约到期或用户新的继续意图可接手；旧授权与旧 rootRunId 不恢复。
 */
/** 每次用户继续意图在取得执行权前捕获的停止身份：claim 时据此确认期间没有写入新的停止。 */
export type ProductionClaimToken = {
  productionId: string;
  stop?: ProductionStopFlag;
};

export async function claimProductionExecution(cwd: string, sessionFile: string, input: {
  runId: string;
  productionId?: string;
  preferenceVersion?: number;
  rootSessionId?: string;
  model?: ProductionCheckpoint["model"];
  target?: ProductionCheckpoint["target"];
  leaseMs?: number;
  userContinue?: boolean;
  /**
   * ACT: 校验时捕获的继续意图身份。带此 token 的 userContinue 必须在状态锁内证明
   * 当前停止标记仍是校验时看到的那一个，期间新写入的停止/自动模式关闭不得被旧继续删除。
   */
  continuation?: ProductionClaimToken;
}): Promise<ProductionExecutionClaimResult> {
  const liveKey = `${cwd}\u0000${sessionFile}`;
  const previousClaim = executionClaimChains.get(liveKey) ?? Promise.resolve();
  let releaseClaim!: () => void;
  const claimGate = new Promise<void>(resolve => { releaseClaim = resolve; });
  const claimChain = previousClaim.then(() => claimGate);
  executionClaimChains.set(liveKey, claimChain);
  await previousClaim.catch(() => undefined);
  try {
    const liveHolder = liveExecutionClaims.get(liveKey);
    if (liveHolder && liveHolder !== input.runId) {
      // ACT: 争抢失败必须把持有人身份带回恢复结果；否则调用方无法说明是谁持有执行权。
      return { acquired: false, reason: "heldByOtherRun", holderRunId: liveHolder } as ProductionExecutionClaimResult;
    }
    const result = await updateState(cwd, sessionFile, state => {
      const record = recordForCheckpoint(state, input.productionId);
      if (!record) return { acquired: false, reason: "noProduction" } as ProductionExecutionClaimResult;
      if (isClosed(record)) return { acquired: false, reason: "delivered", record } as ProductionExecutionClaimResult;
      const checkpoint = ensureCheckpoint(record);
      const at = nowIso();
      const now = Date.now();
      const currentStop = checkpoint.stop;
      if (currentStop?.autoresume === false) {
        if (!input.userContinue) return { acquired: false, reason: "stopped", record } as ProductionExecutionClaimResult;
        // ACT: 校验后、claim 前可能写入新的停止/关闭自动模式；旧继续必须拒绝并保留新停止，不能直接删除。
        if (input.continuation && !sameProductionStop(currentStop, input.continuation.stop)) {
          return { acquired: false, reason: "stopChanged", record } as ProductionExecutionClaimResult;
        }
        // ACT: 只有新的用户继续意图能解除显式停止；旧授权、旧回执、重启本身都不解除。
        delete checkpoint.stop;
      } else if (input.userContinue && input.continuation && input.continuation.stop) {
        // ACT: 校验时看到的停止已被其他写入替换/清除，本次继续不再对应原停止，按被新状态取代拒绝。
        return { acquired: false, reason: "stopChanged", record } as ProductionExecutionClaimResult;
      }
      // ACT: 自动恢复要求检查点偏好版本与当前一致；用户显式“继续制作”是新授权，不拿旧版本挡。
      if (!input.userContinue && input.preferenceVersion !== undefined && checkpoint.preferenceVersion !== undefined && checkpoint.preferenceVersion !== input.preferenceVersion) {
        return { acquired: false, reason: "preferenceMismatch", record } as ProductionExecutionClaimResult;
      }
      // ACT: 检查点缺偏好版本时不静默补成当前版本恢复；缺版本由恢复入口按“无法证明一致”明确阻断。
      const existing = checkpoint.execution;
      // ACT: lease 只防活着的执行者并发恢复；进程被 kill 后残留的未过期旧租约不算持有，
      // 新 run 可接管并把旧 runId 记入 previousRootRunId 作为 fencing，避免重启后卡满 15 分钟。
      if (existing && existing.runId !== input.runId && isProductionExecutionHeldLive(sessionFile, existing)) {
        return { acquired: false, reason: "heldByOtherRun", record, holder: existing } as ProductionExecutionClaimResult;
      }
      const previous = existing && existing.runId !== input.runId ? existing.runId : record.runId && record.runId !== input.runId ? record.runId : undefined;
      if (previous) checkpoint.previousRootRunId = previous;
      record.runId = input.runId;
      checkpoint.lastRootRunId = input.runId;
      checkpoint.rootSessionFile = record.sessionFile;
      if (input.rootSessionId) checkpoint.rootSessionId = input.rootSessionId;
      if (input.model) checkpoint.model = input.model;
      if (input.target) checkpoint.target = input.target;
      checkpoint.execution = {
        runId: input.runId,
        instanceId: processExecutionInstance,
        claimedAt: at,
        leaseExpiresAt: new Date(now + (input.leaseMs ?? productionExecutionLeaseMs)).toISOString(),
      };
      // ACT: 只有在取得执行权（自动恢复版本已匹配，或用户显式继续）后才把检查点偏好版本推进到当前，
      // 不能在恢复门之前抢先改写，否则版本不一致永远无法被发现。
      if (input.preferenceVersion !== undefined) checkpoint.preferenceVersion = input.preferenceVersion;
      refreshProductionRootState(record);
      record.updatedAt = at;
      return { acquired: true, record } as ProductionExecutionClaimResult;
    });
    if (result.acquired) liveExecutionClaims.set(liveKey, input.runId);
    return result;
  } finally {
    releaseClaim();
    if (executionClaimChains.get(liveKey) === claimChain) executionClaimChains.delete(liveKey);
  }
}

/** 释放执行权（run 正常结束/失败）；pending 步骤与订单证据保留给下次恢复对账。 */
/**
 * 恢复竞争失败（heldByActiveRun）时撤销本 run 先写入的归属，把 record.runId/lastRootRunId 还原给真正的持有者。
 * ACT: 否则旧失败 runId 会被停止/归属判定当成 owner，后续按该 runId 的停止请求可能误伤正在执行的制作。
 */
export async function releaseProductionRunOwnership(cwd: string, sessionFile: string, input: { runId: string; productionId?: string }): Promise<boolean> {
  return updateState(cwd, sessionFile, state => {
    const record = recordForCheckpoint(state, input.productionId);
    if (!record || record.runId !== input.runId) return false;
    const checkpoint = record.checkpoint;
    const holderRunId = checkpoint?.execution?.runId;
    const previousRunId = checkpoint?.previousRootRunId;
    const restored = holderRunId && holderRunId !== input.runId ? holderRunId
      : previousRunId && previousRunId !== input.runId ? previousRunId : undefined;
    if (restored) {
      record.runId = restored;
      if (checkpoint) checkpoint.lastRootRunId = restored;
    } else {
      delete record.runId;
      if (checkpoint) delete checkpoint.lastRootRunId;
    }
    if (checkpoint) delete checkpoint.previousRootRunId;
    record.updatedAt = nowIso();
    refreshProductionRootState(record);
    return true;
  });
}

export async function releaseProductionExecution(cwd: string, sessionFile: string, input: { runId: string; productionId?: string; reason?: string }): Promise<boolean> {
  const liveKey = `${cwd}\u0000${sessionFile}`;
  const released = await updateState(cwd, sessionFile, state => {
    const record = recordForCheckpoint(state, input.productionId);
    if (!record?.checkpoint?.execution || record.checkpoint.execution.runId !== input.runId) return false;
    delete record.checkpoint.execution;
    const at = nowIso();
    if (input.reason) {
      for (const step of Object.values(record.checkpoint.steps)) {
        if (step.status === "running") {
          step.status = "pending";
          step.lastReason = input.reason;
          step.updatedAt = at;
        }
      }
    }
    refreshProductionRootState(record);
    record.updatedAt = at;
    return true;
  });
  // ACT: 停止入口会先删持久 execution，随后 run 的 finally 再释放时 updateState 返回 false；
  // 进程内 live claim 仍属本 run，必须一并清掉，否则同进程后续 run 会一直被旧 run 拒绝。
  if (liveExecutionClaims.get(liveKey) === input.runId) liveExecutionClaims.delete(liveKey);
  return released;
}

export type ProductionStopResult = { ok: boolean; stopped: number; reason?: "noProduction" | "noActiveRecord" };
export type ProductionStopScope = "session" | "run";

/** ACT: 停止必须能按 run 代次定位；旧 runId 的停止请求不得命中同会话里的新制作。 */
function productionBelongsToRun(record: ProductionRecord, runId: string | undefined) {
  if (!runId) return false;
  const checkpoint = record.checkpoint;
  return checkpoint?.execution?.runId === runId
    || checkpoint?.lastRootRunId === runId
    || record.runId === runId;
}

/**
 * 显式停止/关闭自动模式：先持久落盘阻止重启自动恢复，再由调用方取消未提交项。
 * 读取损坏/权限失败时抛错——不能返回“持久成功”，否则重启可能继续旧偏好。
 */
export async function stopProductionAutoresume(cwd: string, sessionFile: string, input: { reason: string; by: ProductionStopFlag["by"]; runId?: string; scope?: ProductionStopScope }): Promise<ProductionStopResult> {
  const loaded = await inspectProductionState(cwd, sessionFile);
  if (loaded.kind === "missing") return { ok: true, stopped: 0, reason: "noProduction" };
  if (loaded.kind === "corrupt") throw productionStateCorruptError();
  if (loaded.kind === "unreadable") throw productionStateUnreadableError(loaded.reason);
  // ACT: 默认按会话停止（用户关闭自动模式/偏好变更）；显式传 scope:"run" 时只命中该 run 归属的制作，
  // 旧 runId 的迟到停止请求不能把同会话里的新 run 制作写成 userStop。
  const scope = input.scope ?? "session";
  const targets = (loaded.state?.productions ?? []).filter(record => record.status !== "archived" && !isClosed(record)
    && (scope === "session" || productionBelongsToRun(record, input.runId)));
  if (!targets.length) return { ok: true, stopped: 0, reason: "noActiveRecord" };
  const targetIds = new Set(targets.map(record => record.productionId));
  await updateState(cwd, sessionFile, state => {
    const at = nowIso();
    for (const record of state.productions) {
      if (!targetIds.has(record.productionId)) continue;
      const checkpoint = ensureCheckpoint(record);
      // ACT: 关闭自动模式(preference)不能把“用户显式停止”改写成偏好停止，否则“继续制作”入口会消失。
      if (!(input.by === "preference" && checkpoint.stop?.by === "user")) {
        checkpoint.stop = { autoresume: false, reason: input.reason, at, by: input.by };
      }
      // ACT: 只清除本次命中的制作执行权；其他代次的执行权不能被旧 stop 请求一并清掉。
      if (!checkpoint.execution || checkpoint.execution.runId === input.runId || scope === "session") delete checkpoint.execution;
      refreshProductionRootState(record);
      record.updatedAt = at;
    }
  });
  return { ok: true, stopped: targets.length };
}

/**
 * ACT: 用户显式切换偏好、产生新版本时，把“原本与该旧版本一致”的活动制作推进到新版本。
 * 只匹配 fromRevision 的检查点；缺失版本或其它陈旧版本绝不补写，避免绕过 preferenceMismatch 栅栏。
 */
export async function syncProductionPreferenceVersion(cwd: string, sessionFile: string, input: { fromRevision?: number; toRevision: number }) {
  if (input.fromRevision === undefined || input.fromRevision === input.toRevision) return false;
  const state = await readProductionState(cwd, sessionFile);
  if (!state) return false;
  const targets = state.productions.filter(record => record.status === "active"
    && record.checkpoint?.preferenceVersion === input.fromRevision);
  if (!targets.length) return false;
  const targetIds = new Set(targets.map(record => record.productionId));
  await updateState(cwd, sessionFile, current => {
    const at = nowIso();
    for (const record of current.productions) {
      if (!targetIds.has(record.productionId)) continue;
      if (record.status !== "active" || record.checkpoint?.preferenceVersion !== input.fromRevision) continue;
      ensureCheckpoint(record).preferenceVersion = input.toRevision;
      record.updatedAt = at;
    }
  });
  return true;
}

/**
 * ACT: 启动准备窗口内还没有权威 control、也无法等待异步锁/写盘，关闭自动模式必须同步落停止检查点；
 * 复用与异步入口相同的严格预检、迁移与停止语义，原子写成功后才返回。调用方保证只在启动窗口使用。
 */
export function stopProductionAutoresumeSync(cwd: string, sessionFile: string, input: { reason: string; by: ProductionStopFlag["by"]; runId?: string; scope?: ProductionStopScope }): ProductionStopResult {
  let text: string;
  try {
    text = readFileSync(statePath(cwd, sessionFile), "utf8") as string;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: true, stopped: 0, reason: "noProduction" };
    throw productionStateUnreadableError(code ?? (error instanceof Error ? error.message : String(error)));
  }
  let state: ProductionState;
  try {
    const normalized = normalizeState(JSON.parse(text), sessionFile);
    if (!normalized.state) return { ok: true, stopped: 0, reason: "noProduction" };
    state = normalized.state;
    if (normalized.legacy) {
      state.migratedFrom = 1;
      state.migratedAt = nowIso();
    }
  } catch {
    throw productionStateCorruptError();
  }
  const scope = input.scope ?? "session";
  const targets = state.productions.filter(record => record.status !== "archived" && !isClosed(record)
    && (scope === "session" || productionBelongsToRun(record, input.runId)));
  if (!targets.length) return { ok: true, stopped: 0, reason: "noActiveRecord" };
  const at = nowIso();
  for (const record of targets) {
    const checkpoint = ensureCheckpoint(record);
    if (!(input.by === "preference" && checkpoint.stop?.by === "user")) {
      checkpoint.stop = { autoresume: false, reason: input.reason, at, by: input.by };
    }
    if (!checkpoint.execution || checkpoint.execution.runId === input.runId || scope === "session") delete checkpoint.execution;
    refreshProductionRootState(record);
    record.updatedAt = at;
  }
  state.updatedAt = nowIso();
  mkdirSync(join(cwd, ".agent/production"), { recursive: true });
  writeAtomicSync(statePath(cwd, sessionFile), JSON.stringify(state, null, 2), { mode: 0o600 });
  return { ok: true, stopped: targets.length };
}

export type ProductionResumeEntry = {
  sessionFile: string;
  productionId: string;
  rootState: ProductionRootState;
  stopped: boolean;
  /** 会话最近一次写入的 activeProductionId；启动续跑按会话去重时优先接回它。 */
  active?: boolean;
  preferenceVersion?: number;
  lastRootRunId?: string;
  executionRunId?: string;
  runnableSteps: string[];
  waitingExecutorSteps: string[];
  reconcileSteps: string[];
};

export type ProductionResumeScan = { entries: ProductionResumeEntry[]; blocked: { sessionFile: string; reason: string }[] };

/**
 * 工作区级可枚举待恢复索引（启动扫描用）：列 .agent/production 下的记录，损坏/不可读单列阻断，
 * 不把损坏文件改名或折算成“没有制作”。
 */
export async function listResumableProductions(cwd: string): Promise<ProductionResumeScan> {
  const directory = join(cwd, ".agent/production");
  let names: string[];
  try {
    names = (await readdir(directory)).filter(name => name.endsWith(".json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], blocked: [] };
    return { entries: [], blocked: [{ sessionFile: "", reason: (error as NodeJS.ErrnoException).code ?? String(error) }] };
  }
  const entries: ProductionResumeEntry[] = [];
  const blocked: { sessionFile: string; reason: string }[] = [];
  for (const name of names.sort()) {
    const sessionFile = name.replace(/\.json$/, "");
    const loaded = await inspectProductionState(cwd, sessionFile);
    if (loaded.kind === "missing") continue;
    if (loaded.kind !== "ok") {
      blocked.push({ sessionFile, reason: loaded.kind === "corrupt" ? `制作记录损坏：${loaded.reason}` : loaded.reason });
      continue;
    }
    for (const record of loaded.state?.productions ?? []) {
      if (record.status === "archived" || isClosed(record)) continue;
      const steps = Object.values(record.checkpoint?.steps ?? {});
      entries.push({
        sessionFile,
        productionId: record.productionId,
        rootState: deriveRootState(record),
        stopped: record.checkpoint?.stop?.autoresume === false,
        active: loaded.state?.activeProductionId === record.productionId,
        ...(record.checkpoint?.preferenceVersion !== undefined ? { preferenceVersion: record.checkpoint.preferenceVersion } : {}),
        ...(record.checkpoint?.lastRootRunId ?? record.runId ? { lastRootRunId: record.checkpoint?.lastRootRunId ?? record.runId } : {}),
        ...(record.checkpoint?.execution?.runId ? { executionRunId: record.checkpoint.execution.runId } : {}),
        runnableSteps: steps.filter(step => runnableStepStatuses.has(step.status)).map(step => step.stepId),
        waitingExecutorSteps: steps.filter(step => step.status === "waitingExecutor").map(step => step.stepId),
        reconcileSteps: steps.filter(step => step.status === "reconcileRequired").map(step => step.stepId),
      });
    }
  }
  return { entries, blocked };
}

// ---------------------------------------------------------------------------
// ACT: 恢复阻断原因持久化（记录字段 + 记录不可读时的旁路文件）
// ---------------------------------------------------------------------------

// ACT: 旁路文件名不带 .json——`.agent/production/*.json` 是制作记录扫描范围，旁路文件不能被误当会话记录。
const recoveryBlockSidecarPath = (cwd: string, sessionFile: string) => join(cwd, ".agent/production", `${basename(sessionFile)}.recoveryBlock`);

function recoveryBlockTarget(state: ProductionState, productionId?: string) {
  if (productionId) return state.productions.find(item => item.productionId === productionId);
  const active = state.activeProductionId
    ? state.productions.find(item => item.productionId === state.activeProductionId && item.status !== "archived")
    : undefined;
  if (active) return active;
  return [...state.productions].filter(item => item.status !== "archived").sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
}

async function readRecoveryBlockSidecar(cwd: string, sessionFile: string): Promise<ProductionRecoveryBlockRecord | undefined> {
  try {
    return normalizeRecoveryBlock(JSON.parse(await readFile(recoveryBlockSidecarPath(cwd, sessionFile), "utf8")));
  } catch {
    return undefined;
  }
}

async function writeRecoveryBlockSidecar(cwd: string, sessionFile: string, block: ProductionRecoveryBlockRecord) {
  try {
    await mkdir(join(cwd, ".agent/production"), { recursive: true });
    await writeAtomic(recoveryBlockSidecarPath(cwd, sessionFile), JSON.stringify(block, null, 2), { mode: 0o600 });
  } catch (error) {
    // ACT: 旁路文件只是展示/去重的兜底；写不进去不能反过来阻断本已失败的恢复流程。
    console.warn("[制作恢复] 写入恢复阻断旁路记录失败：", error instanceof Error ? error.message : error);
  }
}

async function clearRecoveryBlockSidecar(cwd: string, sessionFile: string) {
  await unlink(recoveryBlockSidecarPath(cwd, sessionFile)).catch(() => undefined);
}

/** 读取已持久阻断：记录可读时以记录字段为准；记录损坏/不可读时退回旁路文件。 */
export async function readProductionRecoveryBlock(cwd: string, sessionFile: string, options: { productionId?: string } = {}): Promise<ProductionRecoveryBlockRecord | undefined> {
  const inspected = await inspectProductionState(cwd, sessionFile);
  if (inspected.kind === "ok" && inspected.state) {
    const record = recoveryBlockTarget(inspected.state, options.productionId);
    return record?.recoveryBlock ?? undefined;
  }
  return readRecoveryBlockSidecar(cwd, sessionFile);
}

/** 持久化恢复阻断：可写记录进字段，记录损坏/不可读时写旁路文件；两者都跨重启保留。 */
export async function recordProductionRecoveryBlock(
  cwd: string,
  sessionFile: string,
  block: ProductionRecoveryBlock,
  options: { productionId?: string } = {},
): Promise<ProductionRecoveryBlockRecord | undefined> {
  const entry: ProductionRecoveryBlockRecord = {
    kind: block.kind,
    retryable: block.retryable,
    at: nowIso(),
    ...(block.detail ? { detail: block.detail.slice(0, 2000) } : {}),
    ...(options.productionId ? { productionId: options.productionId } : {}),
  };
  const inspected = await inspectProductionState(cwd, sessionFile);
  if (inspected.kind === "ok" && inspected.state && recoveryBlockTarget(inspected.state, options.productionId)) {
    try {
      await updateProductionState(cwd, sessionFile, state => {
        const record = recoveryBlockTarget(state, options.productionId);
        if (!record) return;
        record.recoveryBlock = { ...entry, productionId: entry.productionId ?? record.productionId };
        record.updatedAt = nowIso();
      });
      await clearRecoveryBlockSidecar(cwd, sessionFile);
      return entry;
    } catch (error) {
      // 读取成功但写入失败（权限/占用）：退到旁路文件，保证重启后仍能读到同一阻断。
      console.warn("[制作恢复] 写入制作记录恢复阻断失败，改写入旁路记录：", error instanceof Error ? error.message : error);
    }
  }
  // ACT: 记录损坏/不可读时绝不改写原记录，只在旁路文件登记阻断原因，交人工修复。
  await writeRecoveryBlockSidecar(cwd, sessionFile, entry);
  return entry;
}

/** 恢复成功或阻断条件消失后清除持久阻断；记录不可读时清旁路文件。 */
export async function clearProductionRecoveryBlock(cwd: string, sessionFile: string, options: { productionId?: string } = {}) {
  await clearRecoveryBlockSidecar(cwd, sessionFile);
  const inspected = await inspectProductionState(cwd, sessionFile);
  if (inspected.kind !== "ok" || !inspected.state) return;
  const hasBlock = inspected.state.productions.some(record => record.recoveryBlock
    && (!options.productionId || record.productionId === options.productionId));
  if (!hasBlock) return;
  try {
    await updateProductionState(cwd, sessionFile, state => {
      for (const record of state.productions) {
        if (options.productionId && record.productionId !== options.productionId) continue;
        if (!record.recoveryBlock) continue;
        delete record.recoveryBlock;
        record.updatedAt = nowIso();
      }
    });
  } catch (error) {
    console.warn("[制作恢复] 清除制作记录恢复阻断失败：", error instanceof Error ? error.message : error);
  }
}

// ACT: 恢复只经 restoreProductionState 调用 reconcileExportOperations，避免多条恢复入口口径漂移。
/** run 启动时把当前 run 归属写回制作记录与检查点；不存在制作记录时不创建空文件。 */
export async function noteProductionRun(cwd: string, sessionFile: string, input: {
  runId: string;
  goal: string;
  /** 显式接续的制作：启动续跑/继续制作必须命中同一 productionId，不能按 scope 重选到别的分支记录。 */
  productionId?: string;
  canvasId?: string;
  branchId?: string;
  canvasPath?: string;
  rootSessionId?: string;
  model?: ProductionCheckpoint["model"];
  preferenceVersion?: number;
}) {
  const scope: ProductionScope = {
    goal: input.goal,
    ...(input.canvasId ? { canvasId: input.canvasId } : {}),
    ...(input.branchId ? { branchId: input.branchId } : {}),
    ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
  };
  const state = await readProductionState(cwd, sessionFile);
  if (!state) return;
  const record = input.productionId
    ? state.productions.find(item => item.productionId === input.productionId && item.status !== "archived")
    : findActiveProduction(state, scope);
  if (!record) return;
  await updateState(cwd, sessionFile, current => {
    const target = (input.productionId
      ? current.productions.find(item => item.productionId === input.productionId && item.status !== "archived")
      : undefined) ?? findActiveProduction(current, scope) ?? current.productions.find(item => item.productionId === record.productionId);
    if (!target) return;
    const checkpoint = ensureCheckpoint(target);
    // ACT: 重启生成新的活动身份，旧根 runId 只作为对账线索保留，不恢复旧授权。
    if (target.runId && target.runId !== input.runId) checkpoint.previousRootRunId = target.runId;
    target.runId = input.runId;
    checkpoint.lastRootRunId = input.runId;
    checkpoint.rootSessionFile = target.sessionFile;
    if (input.rootSessionId) checkpoint.rootSessionId = input.rootSessionId;
    if (input.model) checkpoint.model = input.model;
    // ACT: 本函数不写 checkpoint.preferenceVersion；启动入口在恢复门之前调用本函数，
    // 若在此把版本改成当前值，恢复门的“偏好/检查点版本一致”校验会被提前抹平，永远发现不了漂移。
    // 版本由 claimProductionExecution 在取得执行权（或用户显式继续）后推进。
    // ACT: 普通聊天不能用当前 goal 把旧 finalVideo 记录降级；目标字段与检查点同源保留。
    applyProductionGoal(target, input.goal);
    checkpoint.target = {
      ...(checkpoint.target ?? {}),
      ...(normalizeCanvas(input.canvasId) ? { canvasId: normalizeCanvas(input.canvasId) } : {}),
      ...(input.branchId?.trim() ? { branchId: input.branchId.trim() } : {}),
      ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
    };
    if (normalizeCanvas(input.canvasId)) target.canvasId = normalizeCanvas(input.canvasId);
    if (input.canvasPath) target.canvasPath = input.canvasPath;
    if (input.branchId?.trim()) target.branchId = input.branchId.trim();
    // ACT: 启动写入不覆盖已落的用户停止标志；显式停止只能由新的用户继续意图解除。
    refreshProductionRootState(target);
    target.updatedAt = nowIso();
    current.activeProductionId = target.productionId;
  });
}

async function fileExists(cwd: string, path: string) {
  try {
    const info = await stat(isAbsolute(path) ? path : join(cwd, path));
    return info.isFile();
  } catch { return false; }
}

async function mediaTaskOf(taskId: string) {
  try { return getMediaTask(taskId); } catch { return null; }
}

async function mediaTaskRecordOf(taskId: string, cwd: string) {
  try { return getMediaTaskRecord(taskId, cwd); } catch { return null; }
}

function taskRequestFields(request: MediaGenerationRequest | null | undefined) {
  const derivedSubjectIds = request ? mediaRequestSubjectIds(request) : [];
  const declaredSubjectIds = request && Array.isArray((request as MediaGenerationRequest & { subjectIds?: unknown }).subjectIds)
    ? (request as MediaGenerationRequest & { subjectIds: unknown[] }).subjectIds.filter((value): value is string => typeof value === "string" && Boolean(value.trim())).map(value => value.trim())
    : undefined;
  const subjectIds = declaredSubjectIds !== undefined
    ? [...new Set([...declaredSubjectIds, ...derivedSubjectIds])].sort()
    : derivedSubjectIds;
  return {
    ...(typeof request?.prompt === "string" ? { submittedPrompt: request.prompt } : {}),
    ...(typeof request?.shotId === "string" ? { shotId: request.shotId } : {}),
    ...(typeof request?.purpose === "string" ? { purpose: request.purpose } : {}),
    ...(typeof (request as unknown as { targetNodeId?: unknown } | undefined)?.targetNodeId === "string" ? { targetNodeId: (request as unknown as { targetNodeId: string }).targetNodeId } : {}),
    ...(typeof request?.providerId === "string" ? { providerId: request.providerId } : {}),
    ...(typeof request?.modelId === "string" ? { modelId: request.modelId } : {}),
    // ACT: 节点产物从任务快照接回制作记录时也必须带 adapter 版本，否则节点经验只落 legacy 桶、升级后无法复用。
    ...(request?.adapter ? { adapterKey: qualityAdapterKey(request.adapter) } : {}),
    ...(request ? { references: mediaRequestReferences(request) } : {}),
    // ACT: 槽锚随任务快照保存；节点/API/重启恢复路径重算槽时与工具提交路径使用同一锚，不再按产物路径兜底。
    ...(typeof request?.qualitySlotKey === "string" && request.qualitySlotKey.trim() ? { assetKey: request.qualitySlotKey.trim() } : {}),
    ...(typeof request?.assetId === "string" && request.assetId.trim() ? { assetId: request.assetId.trim() } : {}),
    ...(typeof request?.characterId === "string" && request.characterId.trim() ? { characterId: request.characterId.trim() } : {}),
    ...(request?.view ? { view: request.view } : {}),
    ...(request && mediaRequestFrameRole(request) ? { frameRole: mediaRequestFrameRole(request)! } : {}),
    // ACT: 请求显式声明 subjectIds=[] 时也必须持久化，不能和“旧记录缺声明”混为一谈。
    ...(request && (declaredSubjectIds !== undefined || subjectIds.length) ? { subjectIds } : {}),
    ...(request && Array.isArray((request as MediaGenerationRequest & { subjectAnchors?: unknown }).subjectAnchors)
      ? { subjectAnchors: (request as MediaGenerationRequest & { subjectAnchors?: SubjectAnchor[] }).subjectAnchors }
      : {}),
  };
}

export type MediaSettlement = {
  taskId: string;
  workspace: string;
  mediaType: "image" | "video";
  status: "succeeded" | "failed" | "canceled" | "unknown";
  origin?: ProductionOrigin;
  error?: string;
  result?: GeneratedMedia[];
  resultPaths: string[];
  /** C 包的结算版本：同一 taskId 的新结算版本是新的补登记依据（同 taskId+版本判重）。 */
  settlementVersion?: number;
};

function operationStatusOf(status: MediaSettlement["status"]): ProductionOperationStatus {
  return status;
}

const settlementGapReason: Record<MediaSettlement["status"], string> = {
  succeeded: "",
  failed: "mediaTaskFailed",
  canceled: "mediaTaskCanceled",
  unknown: "mediaTaskUnknown",
};

/**
 * 媒体任务终态接回制作记录：成功登记候选（待质检），失败/取消/状态不明记录未解决 gap。
 * 与窗口无关，服务端可以独立消费持久回执。
 */
export async function recordMediaTaskSettlement(cwd: string, sessionFile: string, settlement: MediaSettlement, task?: MediaTask | null) {
  const resolvedTask = task === undefined ? await mediaTaskOf(settlement.taskId) : task;
  const taskRecord = await mediaTaskRecordOf(settlement.taskId, cwd);
  // ACT: 结算 scope 优先用任务账本归属（branchId/productionId），当前 control 已注销或已切分支时也不能把结果记到别的分支。
  const taskBranchId = resolvedTask?.branchId;
  const taskProductionId = resolvedTask?.productionId;
  // ACT: 任务行 productionId 可能写在根会话的制作文件里，而回执消费者传入的是子/离线会话文件；
  // 先按 productionId 跨文件定位根记录，后续结算/候选登记全部落到根记录，不再按子会话新建或待核对。
  const located = taskProductionId ? await locateProductionRecord(cwd, taskProductionId, sessionFile) : undefined;
  const stateSessionFile = located?.sessionFile ?? sessionFile;
  const scope = resolveScope(stateSessionFile, taskBranchId ? { branchId: taskBranchId } : {});
  const fields = taskRequestFields(taskRecord?.request);
  const registered: ProductionAsset[] = [];
  const settlementVersion = settlement.settlementVersion ?? 1;
  const postDeliveryPaths: string[] = [];
  let handledAsPostDelivery = false;
  let ownerProductionId: string | undefined;
  let ownerSlot: string | undefined;
  let staleSettlement = false;
  let ownerMissing = false;
  // ACT: 无任何归属证据的 legacy 回执只更新 SQLite 任务终态，不写任何制作记录（不补 attempt/不登记候选/不占额度）。
  let skippedUnattributed = false;
  let ownerScope = scope;
  // ACT: 终态回执按任务行稳定 opId 结算发出前的容量预留；成功产物/缓存命中复用已有内容身份。
  const capacityOpId = resolvedTask?.opId;
  const resultHashes: string[] = [];
  if (settlement.status === "succeeded") {
    for (const path of settlement.resultPaths) {
      const contentHash = await fileContentHash(resolve(cwd, path)).catch(() => undefined);
      if (contentHash) resultHashes.push(contentHash);
    }
  }
  let priorContentHashes: Set<string> | undefined;
  await updateState(cwd, stateSessionFile, async state => {
    // ACT: 交付后到达的旧回执必须补回“原制作”——先按任务账本 productionId、再按 taskId 投影找回记录，
    // 不能因记录已收尾或控制已注销就新建/记到别的分支制作。
    const owner = (taskProductionId ? state.productions.find(item => item.productionId === taskProductionId) : undefined)
      ?? state.productions.find(item => item.pendingTasks[settlement.taskId] || Object.values(item.operations).some(op => op.taskId === settlement.taskId));
    // ACT: 按任务行 productionId 找不到 owner 时保留待核对：不回落 active、不新建制作记录。
    // 兼容：真正“无任何归属证据”的手动任务（productionId/branchId 都为空，来自旧库/无会话节点）仍落到工作区级记录，
    // 否则离线回执永远无法接回；一旦任务带任何归属，缺失 owner 一律待核对。
    const legacyUnattributed = !taskProductionId && !taskBranchId;
    if (!owner && legacyUnattributed) {
      // 无 productionId/branchId/owner 投影：本就不属于任何制作，不回落 active、不新建记录、不补 operation。
      skippedUnattributed = true;
      return;
    }
    const record = owner;
    if (!record) {
      ownerMissing = true;
      return;
    }
    ownerProductionId = record.productionId;
    ownerScope = {
      ...(record.goal ?? scope.goal ? { goal: record.goal ?? scope.goal } : {}),
      ...(record.canvasId ?? scope.canvasId ? { canvasId: record.canvasId ?? scope.canvasId } : {}),
      ...(record.branchId ?? scope.branchId ? { branchId: record.branchId ?? scope.branchId } : {}),
      ...(record.canvasPath ?? scope.canvasPath ? { canvasPath: record.canvasPath ?? scope.canvasPath } : {}),
    };
    // ACT: 结算版本只能前进。旧租约消费者（例如 unknown v1 晚醒）不得覆盖已写好的 succeeded v2；
    // 其 confirm 会因 token 变化返回 0，但写制作发生在 confirm 之前，必须在这里挡住。
    const recordedVersion = record.pendingTasks[settlement.taskId]?.settlementVersion;
    if (recordedVersion !== undefined && recordedVersion > settlementVersion) {
      staleSettlement = true;
      return;
    }
    let operation = Object.values(record.operations).find(op => op.taskId === settlement.taskId);
    if (operation) {
      operation.status = operationStatusOf(settlement.status);
      operation.updatedAt = nowIso();
      if (settlement.error) operation.error = settlement.error.slice(0, 2000);
    } else {
      // ACT: 终态先于 started 到达（崩溃/竞态/直接调结算）时，按 recordStartedMediaTask 同一 opId 口径补建操作身份；
      // 只补缺不覆盖，避免 operation 永久缺失导致重试/容量结算找不到业务身份。
      const origin = settlement.origin ?? resolvedTask?.origin ?? "tool";
      // ACT: 与 started 登记同一口径：优先复用任务账本在建单前落库的稳定 opId，避免同一次生成被计两次尝试。
      const operationId = taskRecord?.opId?.trim()
        || scopedOperationId(stateSessionFile, "media", origin, `${settlement.mediaType}\u0000${fields.shotId ?? fields.purpose ?? ""}\u0000${settlement.taskId}`);
      const operationAt = nowIso();
      operation = {
        opId: operationId, kind: "media", status: operationStatusOf(settlement.status), origin,
        requestHash: createHash("sha256").update(stableStringify(taskRecord?.request ?? {})).digest("hex"),
        attempts: 1, taskId: settlement.taskId, mediaType: settlement.mediaType, createdAt: operationAt, updatedAt: operationAt,
      };
      operation.slot = mediaAssetSlot({
        branchId: record.branchId ?? scope.branchId,
        shotId: fields.shotId,
        purpose: fields.purpose,
        targetNodeId: fields.targetNodeId,
        mediaType: settlement.mediaType,
        taskId: settlement.taskId,
        providerId: fields.providerId,
        modelId: fields.modelId,
        references: fields.references,
        subjectIds: fields.subjectIds,
        frameRole: fields.frameRole,
        ...(fields.assetKey ? { assetKey: fields.assetKey } : {}),
      });
      if (fields.shotId) operation.shotId = fields.shotId;
      if (fields.purpose) operation.purpose = fields.purpose;
      if (fields.targetNodeId) operation.targetNodeId = fields.targetNodeId;
      if (fields.providerId) operation.providerId = fields.providerId;
      if (fields.modelId) operation.modelId = fields.modelId;
      if (fields.submittedPrompt) operation.submittedPrompt = fields.submittedPrompt;
      if (fields.references?.length) operation.references = fields.references;
      if (settlement.error) operation.error = settlement.error.slice(0, 2000);
      record.operations[operationId] = operation;
    }
    // ACT: 能拿到终态说明任务已离开“registered”；若 started 事件缺失（缓存/竞态），这里补正尝试消耗标记。
    if (operation && resolvedTask?.submitState !== "registered") operation.attemptConsumed = true;
    ownerSlot = operation?.slot;
    record.pendingTasks[settlement.taskId] = {
      taskId: settlement.taskId,
      status: settlement.status,
      origin: settlement.origin ?? resolvedTask?.origin ?? "tool",
      updatedAt: nowIso(),
      ...(operation?.slot ? { slot: operation.slot } : {}),
      ...(operation ? { opId: operation.opId } : {}),
      settlementVersion,
    };
    if (settlement.status !== "succeeded") {
      recordGap(record, {
        reason: settlementGapReason[settlement.status],
        ...(operation?.slot ? { slot: operation.slot } : {}),
        taskId: settlement.taskId,
        ...(settlement.error ? { detail: settlement.error.slice(0, 1000) } : {}),
      });
      if (settlement.status !== "unknown") {
        resolveGap(record, { reason: "mediaTaskUnknown", taskId: settlement.taskId, ...(operation?.slot ? { slot: operation.slot } : {}), resolution: `任务已按结算版本 v${settlementVersion} 结清` });
        resolveGap(record, { reason: "mediaTaskMissing", taskId: settlement.taskId, resolution: `任务已按结算版本 v${settlementVersion} 接回` });
      }
      return;
    }
    // ACT: 真实终态接回后解除对应待对账 gap（如 mediaTaskUnknown/mediaTaskMissing）；
    // resolveGap 幂等，重复回执不会重复补登或改写已解除记录。
    resolveGap(record, { reason: "mediaTaskUnknown", taskId: settlement.taskId, ...(operation?.slot ? { slot: operation.slot } : {}), resolution: `任务已按结算版本 v${settlementVersion} 接回` });
    resolveGap(record, { reason: "mediaTaskMissing", taskId: settlement.taskId, resolution: `任务已按结算版本 v${settlementVersion} 接回` });
    resolveGap(record, { reason: "mediaTaskFailed", taskId: settlement.taskId, ...(operation?.slot ? { slot: operation.slot } : {}), resolution: `任务已按结算版本 v${settlementVersion} 成功接回` });
    resolveGap(record, { reason: "mediaTaskCanceled", taskId: settlement.taskId, ...(operation?.slot ? { slot: operation.slot } : {}), resolution: `任务已按结算版本 v${settlementVersion} 成功接回` });
    if (operation?.slot) {
      for (const gap of record.gaps) {
        if (!gap.resolvedAt && gap.slot === operation.slot && gap.taskId !== settlement.taskId
          && (gap.reason === "mediaTaskFailed" || gap.reason === "mediaTaskCanceled")) {
          gap.resolvedAt = nowIso();
          gap.resolution = `同槽已由结算版本 v${settlementVersion} 的新产物完成`;
        }
      }
    }
    if (!isClosed(record)) {
      // ACT: 缓存命中只认“本槽已登记过的同一内容”。跨槽相同内容仍是该槽的新内容版本，
      // 必须占内容名额；否则同 hash 可以在别的槽免费复用，10 版上限被绕过。
      priorContentHashes = new Set(Object.values(record.assets)
        .filter(asset => !ownerSlot || asset.slot === ownerSlot)
        .flatMap(asset => asset.contentHash ? [asset.contentHash] : []));
      return;
    }
    handledAsPostDelivery = true;
    // ACT: 已交付后补到真实产物，只按原制作/原任务/新结算版本补登记并标未入片；
    // 交付文件、选择、评审结论与清单版本保持不变（不重写 final/deliverables，不复活制作）。
    record.postDeliveryAssets ??= [];
    const alreadyRegistered = (path: string) => record.postDeliveryAssets!.some(item => item.path === path && item.taskId === settlement.taskId && item.settlementVersion === settlementVersion);
    for (const path of settlement.resultPaths) {
      if (alreadyRegistered(path)) continue;
      if (!await fileExists(cwd, path)) {
        recordGap(record, { reason: "assetFileMissing", ...(fields.shotId ? { slot: fields.shotId } : {}), taskId: settlement.taskId, detail: path });
        continue;
      }
      const contentHash = await fileContentHash(resolve(cwd, path)).catch(() => undefined);
      const at = nowIso();
      const existing = Object.values(record.assets).find(asset => workspaceMediaAssetPath(cwd, asset.path) === workspaceMediaAssetPath(cwd, path));
      // ACT: 已交付制作里同路径已有候选时，不能用交付后回执把它改回 pendingQuality/未采用；
      // 只补“交付后到达”证据，原候选状态、审查结论与已交付文件保持不变。
      if (existing) {
        record.postDeliveryAssets.push({ path, taskId: settlement.taskId, settlementVersion, ...(contentHash ? { contentHash } : {}), at });
        postDeliveryPaths.push(path);
        recordGap(record, { reason: "postDeliveryArtifact", taskId: settlement.taskId, detail: `${path}：交付后补到的真实产物，同路径已有候选，仅登记证据并标未入片；原候选状态与交付结果不变` });
        continue;
      }
      const slot = fields.shotId ?? fields.purpose ?? qualityAssetId(path);
      const version = Object.values(record.assets).filter(asset => asset.slot === slot).length + 1;
      record.assets[path] = {
        path,
        mediaType: settlement.mediaType,
        status: "pendingQuality",
        qualityRounds: 0,
        attempts: 0,
        slot,
        version,
        adopted: false,
        origin: settlement.origin ?? resolvedTask?.origin ?? "tool",
        createdAt: at,
        updatedAt: at,
        taskId: settlement.taskId,
        ...fields,
        ...(contentHash ? { contentHash, contentHashAt: at } : {}),
        notInCut: true,
        postDelivery: true,
        postDeliverySettlementVersion: settlementVersion,
      };
      record.postDeliveryAssets.push({ path, taskId: settlement.taskId, settlementVersion, ...(contentHash ? { contentHash } : {}), at });
      postDeliveryPaths.push(path);
      recordGap(record, { reason: "postDeliveryArtifact", taskId: settlement.taskId, detail: `${path}：交付后补到的真实产物，按原制作/原任务/新结算版本 v${settlementVersion} 补登记并标未入片；交付文件与清单不变` });
    }
  });
  // ACT: legacy 无归属回执已跳过制作记录写入，也不结算任何制作预留（本就未占额）。
  if (skippedUnattributed) return { assets: registered, gaps: 0, postDelivery: [] };
  // ACT: 更旧的结算被拒绝时，既不改制作记录，也不结算容量预留（预留在新版本结算时已处理）。
  if (staleSettlement) return { assets: registered, gaps: 0, postDelivery: [] };
  if (ownerMissing) {
    // ACT: 订单保留待核对（不消费回执、不改投/新建制作），由任务中心按原订单认领或补归属。
    throw Object.assign(new Error(`媒体任务 ${settlement.taskId} 找不到精确制作归属（productionId=${taskProductionId ?? "缺失"}）：未回落当前活动制作、未新建记录，订单保留待核对。请在任务中心核对原订单/补归属后重试。`), {
      status: 409,
      code: "AGENT_PRODUCTION_SETTLEMENT_OWNER_MISSING",
      data: { taskId: settlement.taskId, productionId: taskProductionId ?? null, status: settlement.status },
    });
  }
  if (capacityOpId) {
    // ACT: 成功且产物内容已登记过 → 缓存命中（只释放内容预留、不算新尝试）；失败/取消按是否真正发出释放。
    const cacheHit = Boolean(resultHashes.length && priorContentHashes && resultHashes.every(hash => priorContentHashes!.has(hash)));
    const outcome: ProductionReservationOutcome = settlement.status === "succeeded"
      ? (cacheHit ? "cacheHit" : "content")
      : settlement.status === "unknown" ? "unknown" : resolvedTask?.submitState === "registered" ? "notExecuted" : "noArtifact";
    await resolveProductionCapacity(cwd, stateSessionFile, {
      opId: capacityOpId,
      outcome,
      ...(resultHashes.length ? { contentHashes: resultHashes } : {}),
      reason: `task:${settlement.status}${cacheHit ? ":cacheHit" : ""}`,
    }).catch(error => console.warn("[agent] 结算媒体任务容量预留失败：", error));
  }
  if (settlement.status !== "succeeded") return { assets: registered, gaps: 1, postDelivery: postDeliveryPaths };
  if (handledAsPostDelivery) {
    // 交付后补登记/重复回执：只按原制作原任务补登记一次，不触发付费评审，交付物不变。
    return { assets: registered, gaps: 0, postDelivery: postDeliveryPaths };
  }
  for (const path of settlement.resultPaths) {
    const exists = await fileExists(cwd, path);
    if (!exists) {
      await recordProductionGap(cwd, stateSessionFile, { reason: "assetFileMissing", ...(fields.shotId ? { slot: fields.shotId } : {}), taskId: settlement.taskId, detail: path, ...(ownerProductionId ? { productionId: ownerProductionId } : {}) }, ownerScope);
      continue;
    }
    const result = await registerProductionAsset(cwd, stateSessionFile, {
      ...(ownerProductionId ? { productionId: ownerProductionId } : {}),
      path,
      mediaType: settlement.mediaType,
      origin: settlement.origin ?? resolvedTask?.origin ?? "tool",
      taskId: settlement.taskId,
      outputIndex: settlement.resultPaths.indexOf(path),
      ...fields,
      scope: ownerScope,
    });
    if (result) registered.push(result.asset);
  }
  return { assets: registered, gaps: settlement.resultPaths.length - registered.length, postDelivery: postDeliveryPaths };
}

/** 认领回执（含无会话归属的画布任务）时把产物接回制作记录并验证文件存在。 */
export async function registerClaimedCompletion(cwd: string, sessionFile: string, completion: MediaSettlement) {
  return recordMediaTaskSettlement(cwd, sessionFile, completion);
}

export async function recordStartedMediaTask(cwd: string, sessionFile: string, task: MediaTask) {
  const taskRecord = await mediaTaskRecordOf(task.id, cwd);
  const request = taskRecord?.request;
  if (!request) return;
  // ACT: started 投影按任务 productionId 跨文件定位根制作记录，子会话消费者不能写到子会话文件。
  const located = task.productionId ? await locateProductionRecord(cwd, task.productionId, sessionFile) : undefined;
  const stateSessionFile = located?.sessionFile ?? sessionFile;
  // ACT: 偏好/检查点也按根会话读写，子会话回执不会读写另一份偏好记录。
  const preference = await readUnattendedPreference(cwd, stateSessionFile).catch(() => undefined);
  const preferenceVersion = preference?.kind === "ok" ? preference.record?.revision : undefined;
  const fields = taskRequestFields(request);
  // ACT: 操作身份必须复用任务账本在建单前落库的稳定 opId（节点批次/重试按行预留用的就是它），
  // 否则预留与 started 各算一个 opId，attemptUsage 会把同一次真实生成计成两次。
  const operationId = taskRecord?.opId?.trim()
    || scopedOperationId(stateSessionFile, "media", task.origin, `${task.mediaType}\u0000${fields.shotId ?? fields.purpose ?? ""}\u0000${task.id}`);
  // ACT: started 与结算使用同一任务账本归属（productionId + branchId），避免两者之间切分支落错制作记录。
  const scope = resolveScope(stateSessionFile, {
    ...(task.productionId ? { productionId: task.productionId } : {}),
    ...(task.branchId ? { branchId: task.branchId } : {}),
  });
  // ACT: 无任何制作归属证据（无 productionId/branchId，也没有本 taskId 的 pending/operation 投影）的
  // legacy 任务（手动画布/旧库/legacy 重试）不写制作记录，避免事后补 attempt 或登记候选占额度。
  if (!task.productionId && !task.branchId) {
    const existing = await readStateOrBlock(cwd, stateSessionFile).catch(() => undefined);
    const projected = Boolean(existing?.productions.some(item =>
      item.pendingTasks[task.id] || Object.values(item.operations).some(operation => operation.taskId === task.id)));
    if (!projected) return;
  }
  const at = nowIso();
  await updateState(cwd, stateSessionFile, state => {
    const record = state.productions.find(item => item.pendingTasks[task.id] || Object.values(item.operations).some(operation => operation.taskId === task.id))
      ?? productionForWrite(state, stateSessionFile, scope);
    applyRecordCheckpointIdentity(record, sessionFile, { ...(preferenceVersion !== undefined ? { preferenceVersion } : {}) });
    const existing = record.operations[operationId];
    const pending = record.pendingTasks[task.id];
    // ACT: started 补登记是幂等投影，不能覆盖已结算/待核对的终态版本。
    if (existing && existing.status !== "submitted") return;
    if (pending && pending.status !== "submitted") return;
    const operation: ProductionOperation = existing ?? {
      opId: operationId, kind: "media", status: "submitted", origin: task.origin, requestHash: mediaRequestHash(request),
      attempts: 0, createdAt: at, updatedAt: at,
    };
    operation.status = "submitted";
    operation.attempts += 1;
    // ACT: started 投影说明任务已真正发往供应商，本次尝试已消耗。
    operation.attemptConsumed = true;
    operation.updatedAt = at;
    operation.taskId = task.id;
    operation.mediaType = task.mediaType;
    operation.slot = mediaAssetSlot({
      // ACT: 槽身份用本次实际命中的 record.branchId，不用 active 分支。
      branchId: record.branchId ?? scope.branchId,
      shotId: fields.shotId,
      purpose: fields.purpose,
      targetNodeId: fields.targetNodeId,
      mediaType: task.mediaType,
      taskId: task.id,
      providerId: fields.providerId,
      modelId: fields.modelId,
      references: fields.references,
      subjectIds: fields.subjectIds,
      frameRole: fields.frameRole,
      ...(fields.assetKey ? { assetKey: fields.assetKey } : {}),
    });
    if (fields.shotId) operation.shotId = fields.shotId;
    if (fields.purpose) operation.purpose = fields.purpose;
    if (fields.targetNodeId) operation.targetNodeId = fields.targetNodeId;
    if (fields.providerId) operation.providerId = fields.providerId;
    if (fields.modelId) operation.modelId = fields.modelId;
    if (fields.submittedPrompt) operation.submittedPrompt = fields.submittedPrompt;
    if (fields.references?.length) operation.references = fields.references;
    record.operations[operationId] = operation;
    record.pendingTasks[task.id] = { taskId: task.id, status: "submitted", origin: task.origin, updatedAt: at, slot: operation.slot, opId: operationId };
  });
}

/**
 * 用导出任务账本对账进程中断留下的导出操作：
 * - 已绑定 exportTaskId 的操作按精确 id 匹配（提交前预生成，恢复后不靠时间窗猜）；
 * - 旧记录没有 exportTaskId 时才退回“画布 + createdAt+5s 时间窗”的兼容匹配，命中后立即绑定 id。
 */
async function reconcileExportOperations(cwd: string, sessionFile: string, record: ProductionRecord) {
  // ACT: 对账只看任务账本与记录里的操作；会话文件参数保留以维持调用形状。
  void sessionFile;
  const pending = Object.values(record.operations).filter(op => op.kind === "export" && op.status === "submitted");
  if (!pending.length) return false;
  let tasks: ReturnType<typeof listExportTasks> | undefined;
  const listTasks = () => {
    if (tasks !== undefined) return tasks;
    try { tasks = listExportTasks(cwd, 100); } catch { tasks = undefined; }
    return tasks;
  };
  let changed = false;
  for (const operation of pending) {
    let matched: ReturnType<typeof getExportTask> | undefined;
    if (operation.exportTaskId) {
      try { matched = getExportTask(operation.exportTaskId, cwd) ?? undefined; } catch { matched = undefined; }
      if (!matched) {
        // ACT: 精确 id 在账本里不存在（例如建账前进程中断/账本被清理）→ 标 unknown 并留 gap，不能继续假装在途。
        operation.status = "unknown";
        operation.updatedAt = nowIso();
        operation.error = "导出任务账本缺少该 exportTaskId（可能在建账前中断）";
        recordGap(record, { reason: "exportTaskMissing", ...(operation.canvasPath ? { slot: operation.canvasPath } : {}), detail: operation.exportTaskId });
        changed = true;
        continue;
      }
    } else {
      const candidates = listTasks();
      if (!candidates) continue;
      // 兼容旧记录：按画布与 createdAt+5s 时间窗匹配（旧记录没有预生成 id，只能保守匹配；
      // 已绑定的任务也允许命中，导出版本按 outputPath+revision 去重，不会重复登记）。
      const createdAt = Date.parse(operation.createdAt);
      matched = candidates.find(task => {
        if (task.createdAt + 5000 < createdAt) return false;
        const contract = (task.result as { contract?: Record<string, unknown> } | null)?.contract;
        if (!contract) return false;
        if (operation.canvasPath && typeof contract.canvasPath === "string" && contract.canvasPath !== operation.canvasPath) return false;
        return true;
      }) ?? undefined;
      if (!matched) continue;
      operation.exportTaskId = matched.id;
      changed = true;
    }
    // 已精确绑定但仍在运行/排队：保留在途状态，下一次恢复继续按同一 id 对账（不重投、不改判）。
    if (matched.status === "running" || matched.status === "pending") {
      operation.updatedAt = nowIso();
      changed = true;
      continue;
    }
    operation.updatedAt = nowIso();
    if (matched.status === "succeeded") {
      const completed = (matched.result as { completed?: Record<string, unknown> } | null)?.completed ?? {};
      operation.status = "succeeded";
      if (typeof completed.outputPath === "string") operation.outputPath = completed.outputPath;
      if (typeof completed.timelineRevision === "string") operation.timelineRevision = completed.timelineRevision;
      if (typeof completed.outputPath === "string" && typeof completed.timelineRevision === "string") {
        const outputPath = completed.outputPath;
        const timelineRevision = completed.timelineRevision;
        const recoveryFileHash = await fileContentHash(isAbsolute(outputPath) ? outputPath : resolve(cwd, outputPath)).catch(() => undefined);
        const ledgerContract = (matched.result as { contract?: Record<string, unknown> } | null)?.contract;
        const ledgerDelivery = ledgerContract && typeof ledgerContract === "object" && !Array.isArray(ledgerContract) ? ledgerContract.delivery : undefined;
        // ACT: 崩溃恢复同样要绑定已存在的 v2 源证据，装配口径与 recordExportVersion 相同；
        // 读不到时保留版本并记明确 gap（可重导/待核对），不得静默丢证据。
        const bound = await bindExportSourceEvidence(cwd, {
          exportTaskId: operation.exportTaskId,
          timelineRevision,
          ...(operation.canvasPath ? { timelineCanvasPath: operation.canvasPath } : {}),
        });
        const recordRecoveryGap = () => {
          if (bound.sourceEvidence.status === "frozen") {
            // ACT: 恢复对账重新绑定并核验通过后，解除同一导出任务的源证据缺口（幂等）。
            resolveSourceEvidenceGaps(record, operation.exportTaskId, "恢复对账已重新绑定并核验 v2 源证据");
            return;
          }
          recordGap(record, {
            reason: sourceEvidenceGapReason[bound.sourceEvidence.status],
            ...(operation.canvasPath ? { slot: operation.canvasPath } : {}),
            ...(operation.exportTaskId ? { taskId: operation.exportTaskId } : {}),
            detail: bound.sourceEvidence.detail ?? "崩溃恢复时无法证明该导出绑定的源版本",
          });
        };
        const existingVersion = record.exports.find(item => item.outputPath === outputPath && item.timelineRevision === timelineRevision);
        if (!existingVersion) {
          const version: ProductionExportVersion = {
            version: record.exports.length + 1,
            outputPath,
            timelineRevision,
            status: bound.staleReason ? "stale" : "pendingAcceptance",
            ...(ledgerDelivery !== undefined ? { delivery: ledgerDelivery } : {}),
            ...(typeof completed.targetRatio === "string" ? { targetRatio: completed.targetRatio } : {}),
            ...(typeof completed.durationSeconds === "number" ? { durationSeconds: completed.durationSeconds } : {}),
            ...(typeof completed.hasAudio === "boolean" ? { hasAudio: completed.hasAudio } : {}),
            ...(typeof completed.decodeVerified === "boolean" ? { decodeVerified: completed.decodeVerified } : {}),
            ...(typeof completed.rangeStartTicks === "number" ? { rangeStartTicks: completed.rangeStartTicks } : {}),
            ...(typeof completed.rangeEndTicks === "number" ? { rangeEndTicks: completed.rangeEndTicks } : {}),
            ...(operation.canvasPath ? { canvasPath: operation.canvasPath } : {}),
            ...(operation.exportTaskId ? { exportTaskId: operation.exportTaskId } : {}),
            ...(recoveryFileHash ? { fileHash: recoveryFileHash } : {}),
            sourceEvidence: bound.sourceEvidence,
            ...(bound.sourceSnapshot ? { sourceSnapshot: bound.sourceSnapshot } : {}),
            ...(bound.staleReason ? { staleAt: nowIso(), staleReason: bound.staleReason } : {}),
            createdAt: nowIso(),
            updatedAt: nowIso(),
          };
          record.exports.push(version);
          recordRecoveryGap();
        } else if (existingVersion.sourceEvidence?.status !== "frozen" || !existingVersion.sourceSnapshot) {
          // ACT: 同输出+revision 的版本只补/重核证据绑定，不改写历史验收结论；
          // 之前 missing 的版本在恢复时再给一次机会（快照可能已由导出端补写）。
          if (bound.sourceSnapshot) existingVersion.sourceSnapshot = bound.sourceSnapshot;
          existingVersion.sourceEvidence = bound.sourceEvidence;
          // ACT: 账本里有合同快照时补到历史版本（仅缺失时），避免恢复版本因缺合同永远 contractValid=false；
          // 已有历史合同不覆盖。
          if (existingVersion.delivery === undefined && ledgerDelivery !== undefined) existingVersion.delivery = ledgerDelivery;
          if (!existingVersion.fileHash && recoveryFileHash) existingVersion.fileHash = recoveryFileHash;
          // ACT: 恢复版本按账本补回范围与解码核验，重试/验收读同一份合同字段。
          if (existingVersion.rangeStartTicks === undefined && typeof completed.rangeStartTicks === "number") existingVersion.rangeStartTicks = completed.rangeStartTicks;
          if (existingVersion.rangeEndTicks === undefined && typeof completed.rangeEndTicks === "number") existingVersion.rangeEndTicks = completed.rangeEndTicks;
          if (existingVersion.decodeVerified === undefined && typeof completed.decodeVerified === "boolean") existingVersion.decodeVerified = completed.decodeVerified;
          if (bound.staleReason) {
            existingVersion.staleAt ??= nowIso();
            existingVersion.staleReason ??= bound.staleReason;
            if (!existingVersion.review) existingVersion.status = "stale";
          }
          existingVersion.updatedAt = nowIso();
          recordRecoveryGap();
        }
      }
    } else if (matched.status === "failed" || matched.status === "canceled") {
      operation.status = matched.status;
      if (matched.error) operation.error = matched.error;
      recordGap(record, { reason: matched.status === "canceled" ? "exportCanceled" : "exportFailed", ...(matched.error ? { detail: matched.error.slice(0, 1000) } : {}), ...(operation.canvasPath ? { slot: operation.canvasPath } : {}) });
    }
    changed = true;
  }
  return changed;
}

/**
 * run 启动恢复：pendingQuality 的候选重新进入导出闸门、在途任务接回、未验收导出绑定为待验收；
 * 已完成的制作不恢复，下一次生成会新建 productionId（轮次从 0 开始）。
 */
export async function restoreProductionState(cwd: string, sessionFile: string, control: AgentRunControl, productionId?: string): Promise<ProductionRestoreResult | undefined> {
  const state = await readProductionState(cwd, sessionFile);
  if (!state) return undefined;
  const scope: ProductionScope = { goal: control.goal, ...(normalizeCanvas(control.canvasId) ? { canvasId: control.canvasId } : {}), ...(control.branchId ? { branchId: control.branchId } : {}) };
  const found = productionId
    ? state.productions.find(item => item.productionId === productionId && item.status !== "archived")
    : findActiveProduction(state, scope);
  if (!found) return undefined;
  if (isClosed(found)) {
    await updateState(cwd, sessionFile, current => {
      const record = current.productions.find(item => item.productionId === found.productionId);
      if (record) archiveRecord(record);
    });
    return undefined;
  }
  // 先接回在途任务（重启前已结算但没拿到事件的，用持久回执 + 任务账本补登）。
  const missingTasks = new Set<string>();
  for (const pending of Object.values(found.pendingTasks)) {
    // ACT: 恢复必须使用与 SQLite 终态内容配对的 settlementVersion；本地旧 pending 记录不能优先覆盖它，
    // 否则 unknown v1 的旧 pending 会挡住 succeeded v2 的补登（版本门与内容都按旧版本走）。
    const completionVersion = getMediaTaskCompletionVersion(pending.taskId);
    const settledVersion = completionVersion ?? pending.settlementVersion ?? 1;
    if (pending.status === "succeeded") {
      // ACT: 认领写制作后未确认——终态回执已落 pendingTasks，但产物可能还没登记；按原 taskId 幂等补登，不重投订单。
      const registered = Object.values(found.assets).some(asset => asset.taskId === pending.taskId && asset.status !== "superseded");
      // ACT: SQLite 回执版本比本地 pending 新时，既有候选是按旧版本登记的，必须按新版本再补登一次。
      const newerThanLocal = completionVersion !== undefined && completionVersion > (pending.settlementVersion ?? 0);
      if (registered && !newerThanLocal) continue;
      const settled = await mediaTaskOf(pending.taskId);
      if (!settled?.result?.length) continue;
      await recordMediaTaskSettlement(cwd, sessionFile, {
        taskId: settled.id,
        workspace: cwd,
        mediaType: settled.mediaType,
        status: "succeeded",
        origin: settled.origin,
        // ACT: 优先沿用 SQLite 终态回执的结算版本；默认 v1 会被自身 stale 门拒绝。
        settlementVersion: settledVersion,
        ...(settled.result ? { result: settled.result } : {}),
        resultPaths: settled.result.flatMap(item => typeof item?.path === "string" ? [item.path] : []),
      }, settled);
      continue;
    }
    if (pending.status === "failed" || pending.status === "canceled" || pending.status === "unknown") continue;
    const task = await mediaTaskOf(pending.taskId);
    if (!task) {
      // ACT: 账本里找不到原任务 = 无法证明是否发出；标待对账并保留原 taskId，禁止自动重投。
      missingTasks.add(pending.taskId);
      continue;
    }
    const terminal = task.status === "succeeded" || task.status === "failed" || task.status === "canceled" || task.status === "unknown";
    if (!terminal) continue;
    await recordMediaTaskSettlement(cwd, sessionFile, {
      taskId: task.id,
      workspace: cwd,
      mediaType: task.mediaType,
      status: task.status as MediaSettlement["status"],
      origin: task.origin,
      // ACT: 终态补登优先用 SQLite 回执的结算版本，避免本地旧 pending v1 覆盖新回执。
      settlementVersion: getMediaTaskCompletionVersion(task.id) ?? pending.settlementVersion ?? 1,
      ...(task.error ? { error: task.error } : {}),
      ...(task.result ? { result: task.result } : {}),
      resultPaths: (task.result ?? []).flatMap(item => typeof item?.path === "string" ? [item.path] : []),
    }, task);
  }
  const restored: ProductionRestoreResult = { production: found, pendingQuality: [], gaps: [], superseded: 0, pendingReviews: [] };
  let restoredExport: ProductionRestoreResult["restoredExport"];
  await updateState(cwd, sessionFile, async state => {
    const record = state.productions.find(item => item.productionId === found.productionId);
    if (!record) return;
    state.activeProductionId = record.productionId;
    // ACT: 恢复时把控制视图的视频设置一并投影到制作记录；只有不低于记录当前版本才覆盖，
    // 记录已有更高版本时保持记录权威值，旧调用也不清零/回退版本。
    const controlSettingsRevision = controlVideoSettingsRevision(control);
    applyScopeVideoSettings(record, {
      ...(control.videoSettings ? { videoSettings: control.videoSettings } : {}),
      ...(control.videoSettings && controlSettingsRevision !== undefined ? { videoSettingsRevision: controlSettingsRevision } : {}),
    });
    for (const taskId of missingTasks) {
      const pending = record.pendingTasks[taskId];
      if (!pending) continue;
      const operation = Object.values(record.operations).find(item => item.opId === pending.opId || item.taskId === taskId);
      const changed = pending.status !== "unknown" || Boolean(operation && operation.status !== "unknown");
      pending.status = "unknown";
      pending.updatedAt = nowIso();
      if (operation) {
        operation.status = "unknown";
        operation.updatedAt = pending.updatedAt;
        operation.error = "mediaTaskMissing";
      }
      if (changed) recordGap(record, { reason: "mediaTaskMissing", taskId, ...(pending.slot ? { slot: pending.slot } : {}), detail: "任务账本中没有该 taskId；pending 与关联 operation 均保留待核对，不重投" });
    }
    await reconcileExportOperations(cwd, sessionFile, record);
    // 按槽只恢复最新候选：被重生成替换的旧 failed 不再重新进入 pending，避免旧失败永久堵死导出。
    const slots = new Map<string, ProductionAsset[]>();
    for (const asset of Object.values(record.assets)) {
      const slot = asset.slot || qualityAssetId(asset.path);
      slots.set(slot, [...(slots.get(slot) ?? []), asset]);
    }
    for (const [slot, assets] of slots) {
      const sorted = [...assets].sort((left, right) => (left.version - right.version) || left.createdAt.localeCompare(right.createdAt));
      const latest = sorted[sorted.length - 1]!;
      // ACT: 已有关键 adopted 候选（含 10 轮上限选中的 selectedAtCap）时不再把更晚的失败候选重新挂成 pending，
      // 否则重启后会把“已正式选中最佳”的制作重新堵死。
      const adopted = sorted.find(asset => isAssetAdopted(asset));
      const attempts = Math.max(latest.qualityRounds, ...sorted.map(asset => asset.qualityRounds));
      if (adopted) {
        const assetId = qualityAssetId(adopted.path);
        const cappedBest = adopted.status === "selectedAtCap" || adopted.status === "capped";
        control.qualityReports.set(assetId, {
          // ACT: 10 轮上限选中的最佳版本只在“采用/可交付”语义上放行，不能重启后投影成完全合格。
          pass: adopted.review?.pass === true,
          ...(cappedBest ? { capped: true, deliveryStatus: "deliveredWithGaps" as const } : {}),
          summary: adopted.capGap ?? adopted.summary ?? "已完成的素材质检",
          updatedAt: adopted.updatedAt,
        });
        control.qualityAttempts.set(slot, attempts);
        control.qualityAssetSlots.set(assetId, slot);
        control.qualitySlots.set(slot, assetId);
        if (adopted.taskId) control.qualityTaskIds.set(assetId, adopted.taskId);
        for (const stale of sorted) {
          if (stale.path === adopted.path) continue;
          if (stale.status === "pendingQuality" || stale.status === "failed") {
            stale.status = "superseded";
            restored.superseded += 1;
          }
        }
        continue;
      }
      for (const stale of sorted.slice(0, -1)) {
        if (stale.status === "pendingQuality" || stale.status === "failed") {
          stale.status = "superseded";
          restored.superseded += 1;
        }
      }
      const assetId = qualityAssetId(latest.path);
      if (latest.status === "pendingQuality" || latest.status === "failed") {
        const exists = await fileExists(cwd, latest.path);
        if (!exists) {
          recordGap(record, { reason: "assetFileMissing", slot, detail: latest.path });
          continue;
        }
        control.qualityPending.add(assetId);
        control.qualityReports.set(assetId, { pass: false, summary: latest.summary ?? "上一轮未完成质检", updatedAt: latest.updatedAt });
        control.qualityAttempts.set(slot, attempts);
        control.qualityAssetSlots.set(assetId, slot);
        control.qualitySlots.set(slot, assetId);
        if (latest.taskId) control.qualityTaskIds.set(assetId, latest.taskId);
        restored.pendingQuality.push(assetId);
      } else {
        control.qualityReports.set(assetId, {
          pass: isAssetAdopted(latest),
          summary: latest.summary ?? "已完成的素材质检",
          updatedAt: latest.updatedAt,
        });
        control.qualityAttempts.set(slot, attempts);
        control.qualityAssetSlots.set(assetId, slot);
        control.qualitySlots.set(slot, assetId);
        if (latest.taskId) control.qualityTaskIds.set(assetId, latest.taskId);
      }
    }
    // 恢复成片验收轮次（不恢复"通过"），避免重启重置 10 轮上限；轮次以已独立验收的不同导出版本数为准。
    control.finalQualityRounds = Math.max(record.final?.rounds ?? 0, record.exports.filter(item => item.review).length);
    if (record.final) {
      control.finalQuality = {
        pass: record.final.pass,
        summary: record.final.summary,
        rounds: record.final.rounds,
        ...(record.final.outputPath ? { outputPath: record.final.outputPath } : {}),
        ...(record.final.capped ? { capped: true } : {}),
        ...(deliveryStatusOf(record.final) ? { deliveryStatus: deliveryStatusOf(record.final) } : {}),
      };
    }
    // 导出完成未验收：恢复为待验收，绑定 outputPath / revision；时间轴已变化的旧导出作废。
    const candidate = [...record.exports].reverse().find(item => !item.review && (item.status === "pendingAcceptance" || item.status === "exported"))
      ?? [...record.exports].reverse().find(item => item.status === "accepted");
    if (candidate && candidate.status !== "accepted") {
      const exists = await fileExists(cwd, candidate.outputPath);
      if (!exists) {
        candidate.status = "stale";
        recordGap(record, { reason: "exportFileMissing", detail: candidate.outputPath });
      } else if (candidate.canvasPath && candidate.timelineRevision) {
        try {
          const snapshot = await readTimelineSnapshot(cwd, candidate.canvasPath);
          if (snapshot.revision && snapshot.revision !== candidate.timelineRevision) {
            candidate.status = "stale";
            recordGap(record, { reason: "exportTimelineChanged", detail: candidate.outputPath });
          } else {
            candidate.status = "pendingAcceptance";
            restoredExport = {
              outputPath: candidate.outputPath,
              revision: candidate.timelineRevision,
              timelineRevision: candidate.timelineRevision,
              ...(candidate.targetRatio ? { targetRatio: candidate.targetRatio } : {}),
              ...(candidate.width ? { width: candidate.width } : {}),
              ...(candidate.height ? { height: candidate.height } : {}),
              ...(candidate.durationSeconds !== undefined ? { durationSeconds: candidate.durationSeconds } : {}),
              ...(candidate.exportTaskId ? { exportTaskId: candidate.exportTaskId } : {}),
              version: candidate.version,
            };
          }
        } catch {
          candidate.status = "stale";
          recordGap(record, { reason: "exportTimelineUnreadable", detail: candidate.outputPath });
        }
      }
    }
    // ACT: 把真实状态投影成步骤级检查点（素材审查/在途任务/导出对账/成片验收），重启后按步骤恢复而不是整份重跑。
    syncProductionCheckpointSteps(record);
    restored.pendingReviews = Object.values(record.reviewQueue ?? {})
      .filter(item => item.status === "pending" || item.status === "inFlight")
      .map(item => ({
        id: item.id,
        kind: item.kind,
        ...(item.slot ? { slot: item.slot } : {}),
        ...(item.assetPath ? { assetPath: item.assetPath } : {}),
        ...(item.outputPath ? { outputPath: item.outputPath } : {}),
        ...(item.exportVersion !== undefined ? { version: item.exportVersion } : {}),
      }));
    record.updatedAt = nowIso();
    // ACT: 已解除 gap 不参与重启恢复告警（记录仍保留在制作文件中可追溯）。
    restored.gaps = activeGaps(record);
  });
  restored.restoredExport = restoredExport;
  restored.production = (await readProductionState(cwd, sessionFile))?.productions.find(item => item.productionId === found.productionId) ?? found;
  return restored;
}

function progressOf(state: ProductionState, record: ProductionRecord, compact: boolean): ProductionProgress {
  const slots = new Map<string, ProductionAsset[]>();
  for (const asset of Object.values(record.assets)) {
    const slot = asset.slot || qualityAssetId(asset.path);
    slots.set(slot, [...(slots.get(slot) ?? []), asset]);
  }
  const slotViews: ProductionSlotView[] = [...slots.entries()].map(([slot, assets]) => {
    const sorted = [...assets].sort((left, right) => (left.version - right.version) || left.createdAt.localeCompare(right.createdAt));
    const latest = sorted[sorted.length - 1]!;
    const adopted = sorted.find(asset => isAssetAdopted(asset));
    const candidates = sorted.map(asset => ({
      path: asset.path,
      status: asset.status,
      version: asset.version,
      qualityRounds: asset.qualityRounds,
      adopted: isAssetAdopted(asset),
      ...(asset.taskId ? { taskId: asset.taskId } : {}),
      ...(asset.review?.score !== undefined ? { score: asset.review.score } : {}),
      ...(asset.capGap ? { capGap: asset.capGap } : {}),
      ...(compact ? {} : asset.submittedPrompt ?? asset.prompt ? { prompt: asset.submittedPrompt ?? asset.prompt } : {}),
      createdAt: asset.createdAt,
    }));
    return {
      slot,
      ...(latest.shotId ? { shotId: latest.shotId } : {}),
      status: adopted ? adopted.status : latest.status,
      rounds: latest.qualityRounds,
      ...(adopted ? { adoptedPath: adopted.path } : {}),
      ...(adopted?.review?.score !== undefined ? { score: adopted.review.score } : {}),
      candidates: compact ? candidates.slice(-5) : candidates,
    };
  }).sort((left, right) => left.slot.localeCompare(right.slot));
  const archived = state.productions
    .filter(item => item.status === "archived")
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
    .slice(0, compact ? 3 : 20)
    .map(item => ({
      productionId: item.productionId,
      ...(item.goal ? { goal: item.goal } : {}),
      ...(item.branchId ? { branchId: item.branchId } : {}),
      status: item.status,
      startedAt: item.startedAt,
      ...(item.final ? { final: { pass: item.final.pass, ...(item.final.capped ? { capped: true } : {}), rounds: item.final.rounds, outputPath: item.final.outputPath } } : {}),
      exportCount: item.exports.length,
    }));
  return {
    sessionFile: state.sessionFile,
    updatedAt: state.updatedAt,
    productionId: record.productionId,
    ...(record.goal ? { goal: record.goal } : {}),
    ...(record.canvasId ? { canvasId: record.canvasId } : {}),
    ...(record.branchId ? { branchId: record.branchId } : {}),
    status: record.status,
    startedAt: record.startedAt,
    // ACT: 根状态与步骤级等待投影对 compact/完整进度都输出；等待执行端/待对账不能被展示成“已完成”。
    rootState: deriveRootState(record),
    waitingExecutorSteps: Object.values(record.checkpoint?.steps ?? {}).filter(step => step.status === "waitingExecutor").map(step => step.stepId),
    reconcileSteps: Object.values(record.checkpoint?.steps ?? {}).filter(step => step.status === "reconcileRequired").map(step => step.stepId),
    // ACT: 素材独立审查已关闭，历史 pendingQuality 不再计作当前未完成工作。
    pendingQuality: 0,
    slots: slotViews,
    exports: record.exports.map(version => ({
      version: version.version,
      outputPath: version.outputPath,
      timelineRevision: version.timelineRevision,
      ...(version.targetRatio ? { targetRatio: version.targetRatio } : {}),
      ...(version.width ? { width: version.width } : {}),
      ...(version.height ? { height: version.height } : {}),
      ...(version.durationSeconds !== undefined ? { durationSeconds: version.durationSeconds } : {}),
      status: version.status,
      createdAt: version.createdAt,
      ...(version.reviewPath ? { reviewPath: version.reviewPath } : {}),
      ...(version.staleReason ? { staleReason: version.staleReason } : {}),
      ...(version.review ? {
        review: {
          round: version.review.round,
          pass: version.review.pass,
          ...(version.review.score !== undefined ? { score: version.review.score } : {}),
          summary: version.review.summary,
          deliveryStatus: version.review.deliveryStatus,
          defects: version.review.defects.length,
          evidence: version.review.evidence.length,
          evidenceDir: version.review.evidenceDir,
          reviewedAt: version.review.reviewedAt,
        },
      } : {}),
    })),
    final: record.final ?? null,
    ...(record.checkpoint?.stop?.autoresume === false ? {
      stopped: { reason: record.checkpoint.stop.reason, at: record.checkpoint.stop.at, by: record.checkpoint.stop.by },
    } : {}),
    submissionBudget: { used: familyMediaUsage(state, record), limit: readProductionSubmissionLimit() },
    gaps: compact ? activeGaps(record).slice(-5) : activeGaps(record),
    // ACT: 待对账可见：reconcileRequired 与 unknown 一同投影到制作面板，提示先核对、不要重投。
    pendingTasks: Object.values(record.pendingTasks).filter(task => ["pending", "running", "submitted", "unknown", "reconcileRequired"].includes(task.status)),
    archived,
  };
}

/** 只读制作进度：供进度接口、会话快照与前端展示；不创建/修改制作记录。 */
export async function readProductionProgress(cwd: string, sessionFile: string, options: { productionId?: string; canvasPath?: string; branchId?: string; compact?: boolean } = {}): Promise<ProductionProgress | undefined> {
  const state = await readProductionState(cwd, sessionFile);
  if (!state) return undefined;
  // ACT: 指定制作/分支/画布时只按精确身份匹配，未命中就返回空，不借 active 或最新旧制作冒充当前进度。
  const exactProductionId = options.productionId?.trim();
  const exactBranchId = options.branchId?.trim();
  const exactCanvasPath = normalizeCanvas(options.canvasPath);
  const live = state.productions.filter(item => item.status !== "archived");
  const record = exactProductionId
    ? state.productions.find(item => item.productionId === exactProductionId)
    : exactBranchId || exactCanvasPath
      ? live
        .filter(item => {
          if (exactBranchId && (item.branchId ?? "") !== exactBranchId) return false;
          if (!exactCanvasPath) return true;
          return normalizeCanvas(item.canvasPath) === exactCanvasPath || normalizeCanvas(item.canvasId) === exactCanvasPath;
        })
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0]
      : (state.productions.find(item => item.productionId === state.activeProductionId)
        ?? [...state.productions].sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0]);
  if (!record) return undefined;
  const progress = progressOf(state, record, options.compact === true);
  const canvasPath = options.canvasPath ?? record.canvasPath;
  return { ...progress, ...(canvasPath ? { canvasPath } : {}) };
}

// ACT: 把停止恢复实现注册到协调器，control 通过协调器调用，停止时恰好一次。
registerStopRecoveryHook((cwd, sessionFile, input) => stopProductionAutoresumeSync(cwd, sessionFile, {
  reason: input.reason,
  by: input.by,
  ...(input.runId ? { runId: input.runId } : {}),
}));


// ---- 参考片候选时间轴与受信交付回执：外层生产流程负责 I/O 与账本，flow3214 只做纯计算 ----

type ReferenceTimelineCandidate = {
  candidateId: string;
  cwd: string;
  canvasPath: string;
  sourceHash: string;
  shots: ReferenceShotCandidate[];
  timeline: Timeline;
  clipCount: number;
};

/** 待人工确认的参考片候选：确认前只留在内存，取消或失效不落盘。 */
const referenceTimelineCandidates = new Map<string, ReferenceTimelineCandidate>();

function referenceProjectionDraft(input: { breakdown?: unknown; result?: unknown }) {
  const draft = buildReferenceImportDraft({
    ...(input.breakdown !== undefined ? { breakdown: input.breakdown } : {}),
    ...(input.result !== undefined ? { result: input.result } : {}),
  });
  if (!draft.ok) {
    throw Object.assign(new Error(`参考片镜头投影未通过校验：${draft.message}`), { status: 422, code: "REFERENCE_TIMELINE_SOURCE_INVALID", data: { issues: draft.issues } });
  }
  if (draft.comparison && !draft.comparison.consistent) {
    throw Object.assign(new Error("两份来源的镜头起止不一致，未生成候选时间轴"), { status: 409, code: "REFERENCE_SOURCE_MISMATCH", data: { mismatches: draft.comparison.mismatches } });
  }
  const shots = draft.projections[0]?.shots ?? [];
  if (!shots.length) throw Object.assign(new Error("参考片没有可投影的镜头，未生成候选时间轴"), { status: 422, code: "REFERENCE_SHOT_EMPTY" });
  return { shots, sourceHash: referenceShotsSourceHash(shots) };
}

type TimelineClipStats = { clipCount: number; editable: boolean };

function requireProjectionString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`input.${key} 必须是非空字符串`);
  return value;
}

/** 从回读的时间轴（裸 Timeline 或画布文档）统计真实落盘片段数；缺字段、非法时长或空片段视为不可编辑。 */
function readbackTimelineStats(value: unknown): TimelineClipStats {
  let parsed: unknown = value;
  if (typeof parsed === "string") {
    if (!parsed.trim()) return { clipCount: 0, editable: false };
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { clipCount: 0, editable: false };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { clipCount: 0, editable: false };
  const record = parsed as { timelines?: unknown; tracks?: unknown };
  let timeline: unknown = record;
  if (record.timelines && typeof record.timelines === "object" && !Array.isArray(record.timelines)) {
    timeline = Object.values(record.timelines as Record<string, unknown>)[0];
  }
  const tracks = (timeline as { tracks?: unknown } | null | undefined)?.tracks;
  if (!Array.isArray(tracks)) return { clipCount: 0, editable: false };
  let clipCount = 0;
  let invalid = false;
  for (const track of tracks) {
    const clips = (track as { clips?: unknown } | null | undefined)?.clips;
    if (!Array.isArray(clips)) continue;
    for (const clip of clips) {
      if (!clip || typeof clip !== "object" || Array.isArray(clip)) {
        invalid = true;
        continue;
      }
      const value = clip as { assetRef?: { kind?: unknown }; start?: { ticks?: unknown }; duration?: { ticks?: unknown } };
      const start = Number(value.start?.ticks);
      const duration = Number(value.duration?.ticks);
      if (!value.assetRef || typeof value.assetRef.kind !== "string" || !Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) {
        invalid = true;
        continue;
      }
      clipCount += 1;
    }
  }
  return { clipCount, editable: !invalid && clipCount > 0 };
}

async function runFlow3214Projection(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("input 必须是对象");
  type Shot = { sourcePath: string; sourceHash: string; startSeconds: number; endSeconds: number; label?: string };
  type Receipt = { outputHash: string; receiptId: string };
  let shots: Shot[];
  let ledger: Receipt[];
  try {
    shots = JSON.parse(requireProjectionString(input, "shotsJson")) as Shot[];
    ledger = JSON.parse(requireProjectionString(input, "receiptLedgerJson")) as Receipt[];
  } catch (error) {
    if (error instanceof TypeError && error.message.startsWith("input.")) throw error;
    throw new TypeError("shotsJson/receiptLedgerJson 必须是合法 JSON");
  }
  if (!Array.isArray(shots) || shots.length === 0) throw new TypeError("input.shotsJson 必须是非空数组");
  if (!Array.isArray(ledger) || ledger.some(receipt => typeof receipt?.outputHash !== "string" || typeof receipt?.receiptId !== "string")) {
    throw new TypeError("receiptLedgerJson 每项必须包含 outputHash/receiptId");
  }
  // ACT: 投影本身不读工程；片段数与可编辑性只来自调用方传入的本次读回时间轴。
  const stats = readbackTimelineStats(input.timelineJson);
  const outputHash = typeof input.outputHash === "string" ? input.outputHash.trim() : "";
  const projected = projectAnalysisShots(shots);
  if (!projected.ok) throw new Error(projected.issues.map(issue => issue.message).join("；"));
  // ACT: 只有实际输出散列在受信账本里恰好命中一条任务才算回执匹配；零条或多条都不放行。
  const matches = outputHash ? ledger.filter(item => item.outputHash === outputHash) : [];
  const receipt = matches.length === 1 ? matches[0] : undefined;
  return {
    shotCount: projected.shots.length,
    timelineClipCount: stats.clipCount,
    receiptFound: receipt !== undefined,
    receiptId: receipt?.receiptId ?? "",
    editableTimeline: stats.editable,
  };
}

/**
 * 从真实参考投影生成候选时间轴：只计算候选与来源版本，不写任何文件；需人工确认后才落盘。
 * 两镜头各 1 秒的参考会得到 2 个候选片段；改写来源后来源版本变化，旧候选在确认时被拒绝。
 */
export async function createReferenceTimelineCandidate(cwd: string, input: { canvasPath: string; breakdown?: unknown; result?: unknown }): Promise<{
  candidateId: string;
  canvasPath: string;
  sourceHash: string;
  shotCount: number;
  clipCount: number;
  written: 0;
  timeline: Timeline;
}> {
  const { shots, sourceHash } = referenceProjectionDraft(input);
  const timeline = buildReferenceTimeline(shots);
  const clipCount = timeline.tracks.reduce((total, track) => total + track.clips.length, 0);
  const candidateId = crypto.randomUUID();
  referenceTimelineCandidates.set(candidateId, { candidateId, cwd, canvasPath: input.canvasPath, sourceHash, shots, timeline, clipCount });
  return { candidateId, canvasPath: input.canvasPath, sourceHash, shotCount: shots.length, clipCount, written: 0, timeline };
}

/** 取消候选：只清掉内存候选，不写入画布/时间轴文档。 */
export function cancelReferenceTimelineCandidate(candidateId: string): { status: "cancelled"; written: 0 } {
  referenceTimelineCandidates.delete(candidateId);
  return { status: "cancelled", written: 0 };
}

/**
 * 人工确认候选：先核对来源版本（来源被改写则旧候选拒绝），再写入时间轴文档并回读；
 * editableTimeline 与 timelineClipCount 只取自这次回读，不用候选镜头数代替。
 */
export async function confirmReferenceTimelineCandidate(cwd: string, input: {
  candidateId: string;
  /** 当前来源（参考四元组）；与候选生成时的来源版本不一致时拒绝。 */
  source?: { breakdown?: unknown; result?: unknown };
  sourceHash?: string;
}): Promise<{
  status: "confirmed";
  candidateId: string;
  canvasPath: string;
  revision: string;
  sourceHash: string;
  clipCount: number;
  editableTimeline: boolean;
  flow: Record<string, unknown>;
}> {
  const candidate = referenceTimelineCandidates.get(input.candidateId);
  if (!candidate || candidate.cwd !== cwd) {
    throw Object.assign(new Error("参考片时间轴候选不存在或已失效，请重新生成候选后再确认"), { status: 404, code: "REFERENCE_TIMELINE_CANDIDATE_MISSING" });
  }
  // ACT: 来源被改写后旧候选版本失效；确认时必须用当前来源重新核对，不能拿旧候选覆盖新内容。
  let currentSourceHash = input.sourceHash;
  if (input.source !== undefined) currentSourceHash = referenceProjectionDraft(input.source).sourceHash;
  if (currentSourceHash !== undefined && currentSourceHash !== candidate.sourceHash) {
    throw Object.assign(new Error("参考片来源已变化，旧候选版本已失效；请按当前来源重新生成候选后再确认"), {
      status: 409,
      code: "REFERENCE_TIMELINE_VERSION_STALE",
      data: { expectedSourceHash: candidate.sourceHash, currentSourceHash },
    });
  }
  const { path: documentAbsolute } = await resolveWorkspacePath(cwd, canvasTimelineDocumentPath, true);
  await mkdir(dirname(documentAbsolute), { recursive: true });
  const existingBytes = await readFile(documentAbsolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  let document = emptyCanvasTimelineDocument();
  if (existingBytes) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingBytes.toString("utf8"));
    } catch {
      throw Object.assign(new Error("时间轴画布文档不是合法 JSON，未写入候选时间轴"), { status: 422, code: "TIMELINE_SNAPSHOT_INVALID" });
    }
    const parsedDocument = readCanvasTimelineDocument(parsed);
    if (!parsedDocument) throw Object.assign(new Error("时间轴画布文档格式无效，未写入候选时间轴"), { status: 422, code: "TIMELINE_SNAPSHOT_INVALID" });
    document = parsedDocument;
  }
  const key = canvasTimelineKey(document, candidate.canvasPath) ?? normalizeCanvasPath(candidate.canvasPath);
  if (!key) throw Object.assign(new Error("画布路径为空，无法写入候选时间轴"), { status: 400, code: "TIMELINE_CANVAS_REQUIRED" });
  const nextDocument = { ...document, timelines: { ...document.timelines, [key]: normalizeTimeline(candidate.timeline) } };
  await writeWorkspaceFile(documentAbsolute, serializeCanvasTimelineDocument(nextDocument), !existingBytes);
  // 读回真实落盘内容；可编辑性只来自该次回读（flow3214 纯投影）。
  const readback = await readTimelineSnapshot(cwd, candidate.canvasPath);
  if (readback.status !== "loaded") {
    throw Object.assign(new Error("候选时间轴写入后无法回读为有效工程，本次确认未完成"), { status: 500, code: "REFERENCE_TIMELINE_READBACK_FAILED" });
  }
  const flowShots = candidate.shots.map((shot, index) => ({
    sourcePath: shot.assetPath ?? `reference-shot-${index + 1}`,
    sourceHash: referenceShotsSourceHash([shot]),
    startSeconds: shot.startSeconds,
    endSeconds: shot.endSeconds,
    ...(shot.label ? { label: shot.label } : {}),
  }));
  const flow = await runFlow3214Projection({
    shotsJson: JSON.stringify(flowShots),
    outputHash: "",
    receiptLedgerJson: "[]",
    timelineJson: JSON.stringify(readback.timeline),
  });
  referenceTimelineCandidates.delete(input.candidateId);
  return {
    status: "confirmed",
    candidateId: input.candidateId,
    canvasPath: candidate.canvasPath,
    revision: readback.revision,
    sourceHash: candidate.sourceHash,
    clipCount: Number(flow.timelineClipCount ?? 0),
    editableTimeline: flow.editableTimeline === true,
    flow,
  };
}

type TrustedExportLedgerEntry = { outputHash: string; receiptId: string; frameCount: number };

function probeVideoFrameCount(ffprobe: string, file: string): number | undefined {
  const result = Bun.spawnSync([ffprobe, "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file]);
  if (result.exitCode !== 0) return undefined;
  const frames = Number(result.stdout.toString().trim().split("\n").at(-1) ?? "");
  return Number.isFinite(frames) && frames > 0 ? frames : undefined;
}

/**
 * 本机受信导出账本：只认本机导出任务与回执，并用成片实际字节散列与实测帧数独立复核；
 * 输出被替换、回执不符或帧数不对的条目不进入账本，调用方自报清单不能作为凭据。
 */
export async function trustedExportReceiptLedger(cwd: string, options: { expectedFrames?: number } = {}): Promise<TrustedExportLedgerEntry[]> {
  let tasks: ReturnType<typeof listExportTasks>;
  try {
    tasks = listExportTasks(cwd, 100);
  } catch {
    return [];
  }
  if (!tasks.length) return [];
  const status = await getFfmpegStatus().catch(() => undefined);
  const ffprobe = status?.tools.ffprobe.path ?? undefined;
  if (!ffprobe || status?.tools.ffprobe.error) return [];
  const ledger: TrustedExportLedgerEntry[] = [];
  for (const task of tasks) {
    if (task.status !== "succeeded") continue;
    const completed = (task.result as { completed?: { outputPath?: unknown } } | null)?.completed;
    const outputPath = typeof completed?.outputPath === "string" ? completed.outputPath : undefined;
    if (!outputPath) continue;
    const receipt = await readExportReceiptFile(cwd, task.id).catch(() => undefined);
    if (!receipt) continue;
    const absolute = await resolveWorkspacePath(cwd, outputPath).then(resolved => resolved.path).catch(() => undefined);
    if (!absolute) continue;
    // 独立重算成片实际字节散列：与回执不一致说明成片被换过，不能算命中。
    const actualHash = await fileContentHash(absolute, { fresh: true }).catch(() => undefined);
    if (!actualHash || actualHash !== receipt.outputHash) continue;
    const frameCount = probeVideoFrameCount(ffprobe, absolute);
    if (frameCount === undefined) continue;
    if (receipt.probe.frameCount !== undefined && receipt.probe.frameCount !== frameCount) continue;
    if (options.expectedFrames !== undefined && frameCount !== options.expectedFrames) continue;
    ledger.push({ outputHash: actualHash, receiptId: task.id, frameCount });
  }
  return ledger;
}

export type ReferenceExportFlowResult = {
  shotCount: number;
  timelineClipCount: number;
  receiptFound: boolean;
  receiptId: string;
  editableTimeline: boolean;
  /** 成片实测帧数（独立 ffprobe 解码统计）。 */
  frameCount: number;
  actualOutputHash: string;
  taskId: string;
};

/**
 * 参考片导出交付的 F3214 外层流程：真实导出结果独立算散列与帧数，只查本机受信账本，
 * 回读时间轴后再交给 flow3214 纯投影；调用者传入的 ledger/hash 一律不采信。
 */
export async function verifyReferenceExportFlow(cwd: string, input: {
  taskId: string;
  shots?: readonly unknown[];
  shotsJson?: string;
  timelineCanvasPath?: string;
  timeline?: unknown;
  /** 仅用于回归验证：调用者自报的伪造账本必须被忽略。 */
  forgedLedger?: unknown;
}): Promise<ReferenceExportFlowResult> {
  void input.forgedLedger;
  const task = getExportTask(input.taskId, cwd);
  const completed = task?.status === "succeeded"
    ? (task.result as { completed?: { outputPath?: unknown } } | null)?.completed
    : undefined;
  const outputPath = typeof completed?.outputPath === "string" ? completed.outputPath : undefined;
  let actualOutputHash = "";
  let frameCount = 0;
  if (outputPath) {
    const absolute = await resolveWorkspacePath(cwd, outputPath).then(resolved => resolved.path).catch(() => undefined);
    if (absolute) {
      actualOutputHash = await fileContentHash(absolute, { fresh: true }).catch(() => "") ?? "";
      const status = await getFfmpegStatus().catch(() => undefined);
      const ffprobe = status?.tools.ffprobe.path ?? undefined;
      if (ffprobe && actualOutputHash) frameCount = probeVideoFrameCount(ffprobe, absolute) ?? 0;
    }
  }
  // 只信本机任务账本；查询结果与本次成片实际散列、实测帧数再对一遍。
  const ledger = actualOutputHash ? await trustedExportReceiptLedger(cwd, { expectedFrames: frameCount || undefined }) : [];
  const canvasPath = input.timelineCanvasPath ?? (task?.result as { contract?: { canvasPath?: unknown } } | null)?.contract?.canvasPath;
  let timelineJson: string | undefined;
  if (typeof canvasPath === "string" && canvasPath) {
    const snapshot = await readTimelineSnapshot(cwd, canvasPath).catch(() => undefined);
    if (snapshot?.status === "loaded") timelineJson = JSON.stringify(snapshot.timeline);
  } else if (input.timeline !== undefined) {
    timelineJson = JSON.stringify(input.timeline);
  }
  const shotsJson = typeof input.shotsJson === "string" ? input.shotsJson : JSON.stringify(input.shots ?? []);
  const matchesActual = ledger.filter(entry => entry.outputHash === actualOutputHash && (frameCount === 0 || entry.frameCount === frameCount));
  const flow = await runFlow3214Projection({
    shotsJson,
    outputHash: actualOutputHash,
    receiptLedgerJson: JSON.stringify(matchesActual),
    ...(timelineJson !== undefined ? { timelineJson } : {}),
  });
  return {
    shotCount: Number(flow.shotCount ?? 0),
    timelineClipCount: Number(flow.timelineClipCount ?? 0),
    receiptFound: flow.receiptFound === true,
    receiptId: typeof flow.receiptId === "string" ? flow.receiptId : "",
    editableTimeline: flow.editableTimeline === true,
    frameCount,
    actualOutputHash,
    taskId: input.taskId,
  };
}
