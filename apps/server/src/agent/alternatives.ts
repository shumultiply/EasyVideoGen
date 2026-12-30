import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, readdir, stat, writeAtomic } from "@easyvideogen/file";
import {
  canvasTimelineDocumentPath, canvasTimelineKey, createEmptyTimeline, emptyCanvasTimelineDocument,
  normalizeCanvasPath, readCanvasTimelineDocument, serializeCanvasTimelineDocument,
  type CanvasTimelineDocument,
} from "@easyvideogen/node-shared/timeline";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { stableStringify } from "@/utils/media/modelOverrides";
import { readTimelineSnapshot } from "@/utils/media/timelineSnapshot";
import { runSubAgent, type SubAgentModel } from "@/agent/runtime/subAgent";
import { defaultMultipleOutputLimit, resolveMultipleOutputRequirement } from "@/agent/runtime/effectiveRequirement";
import {
  deriveRootState, inspectExportTechnical, markAlternativeBranchOwnershipUnknown, readProductionCounters, readProductionState, registerAlternativeBranchRoot,
  type ProductionDeliveryStatus, type ProductionExportVersion, type ProductionRecord,
} from "@/agent/runtime/productionState";
import { finalContentHash, finalReviewEvidenceDir, verifyStoredFinalReview } from "@/agent/runtime/finalReview";

/** 开放式问题的方案；creativeDirection/keyDifferences/shotOutline 由独立评审或主 Agent 提议补齐。 */
export type AlternativeOption = {
  id: string;
  title: string;
  brief: string;
  creativeDirection?: string;
  keyDifferences?: string[];
  shotOutline?: string[];
};

/**
 * 最新用户授权对应的方案数量规则：明确数量时恰好该数量；只说“多版本”时至少 2 个且不超过授权上限。
 * ACT: 不能写死 3 支；旧三方案授权被“改成两个版本”等最新要求覆盖。
 */
export function alternativeOptionCountRule(requirement: string) {
  const resolved = resolveMultipleOutputRequirement(requirement);
  if (!resolved.authorized) return { authorized: false as const, min: 0, max: 0, exact: false, maxCount: 0 };
  if (resolved.requestedCount !== undefined) {
    return { authorized: true as const, min: resolved.requestedCount, max: resolved.requestedCount, exact: true, maxCount: Math.max(resolved.requestedCount, resolved.maxCount) };
  }
  const max = Math.max(2, resolved.maxCount);
  return { authorized: true as const, min: 2, max, exact: false, maxCount: max };
}

export function alternativeOptionCountText(requirement: string) {
  const rule = alternativeOptionCountRule(requirement);
  if (!rule.authorized) return "";
  return rule.exact ? `恰好 ${rule.min} 个` : `2–${rule.max} 个（不超过用户授权上限）`;
}

export type AlternativeReviewSource = "independent" | "mainAgent";

/** 方案评审来源/模型/用量与校验结果；持久化在 alternatives manifest 里，不只存在内存。 */
export type AlternativeReviewRecord = {
  source: AlternativeReviewSource;
  question: string;
  requirement: string;
  model: { providerId: string; modelId: string };
  usage?: { input?: number; output?: number; totalTokens?: number; cost?: number };
  reviewedAt: string;
  validation: { attempts: number; ok: boolean; substantivePass: boolean; errors?: string[] };
  /** 主 Agent 提案由独立评审打分/修订时为 true；独立评审从零生成时为 false。 */
  independentlyScored?: boolean;
  notes?: string;
};

export type AlternativeBranchStatus = "pending" | "active" | "exported" | "delivered" | "passed" | "deliveredWithGaps" | "suspended" | "eliminated";

/** 面向用户的方案分支状态名称；不直接展示内部枚举。 */
export function alternativeBranchStatusLabel(status: AlternativeBranchStatus | string) {
  switch (status) {
    case "pending": return "待制作";
    case "active": return "制作中";
    case "exported": return "已导出待验收";
    case "passed": return "已通过验收";
    case "delivered": return "已按技术核验交付";
    case "deliveredWithGaps": return "已交付但保留差距";
    case "suspended": return "已挂起";
    case "eliminated": return "已淘汰";
    default: return "进行中";
  }
}

export type AlternativeBranchReview = {
  /** ACT: 交付口径归一后的评审结论：deliveryStatus 优先，只有旧记录没有该字段时才按原始 pass 判断。 */
  pass?: boolean;
  score?: number;
  deliveryStatus?: ProductionDeliveryStatus;
  summary?: string;
  rounds?: number;
  defects?: number;
  reportPath?: string;
  /** ACT: 无制作记录时按清单自报核对成片验收报告，必须与文件 sha256 一致（fail-closed）。 */
  reportSha256?: string;
  evidenceDir?: string;
};

export type AlternativeBranchRecord = {
  id: string;
  title: string;
  brief: string;
  creativeDirection: string;
  keyDifferences: string[];
  shotOutline: string[];
  directory: string;
  briefPath: string;
  /** 分支自己的画布/时间轴身份键：编辑、导出与 snapshots 都按该键。 */
  canvasPath: string;
  timelinePath?: string;
  sourceCanvasPath?: string;
  sourceRevision?: string;
  status: AlternativeBranchStatus;
  productionId?: string;
  /**
   * ACT: 建支归属状态。root=已登记到明确主稿（可付费生成）；
   * unknown=历史建支无法确定主稿（只读/待核对，禁止付费生成，不自动扣到任何主稿）。
   */
  ownership?: "root" | "unknown";
  /** ACT: 登记的主稿 productionId（ownership=root 时与制作记录/额度族同源）。 */
  rootProductionId?: string;
  outputPath?: string;
  /** ACT: 最佳已交付记录的交付时间；后续失败导出/新制作记录不得覆盖已交付成片与验收轮次。 */
  deliveredAt?: string;
  updatedAt: string;
  review?: AlternativeBranchReview;
  gaps?: string[];
  /** 只有质量太差才淘汰；必须记录原因与可复核证据，分支目录/成片不删除。 */
  elimination?: { reason: string; evidence: string[]; at: string };
  /** 该支自己的内容版本/尝试/审查执行计数（从该支 production 记录派生并持久化）。 */
  counters?: {
    contentVersions: number;
    finalCutContentVersions: number;
    mediaAttempts: number;
    exportAttempts: number;
    reviewExecutions: number;
    pendingReviews: number;
    limits: { contentVersions: number; attempts: number; reviewExecutions: number };
  };
  /** 该支自己的恢复状态（挂起 ≠ 交付；全淘汰不报完成）。 */
  recovery?: {
    rootState: string;
    stopped: boolean;
    runnableSteps: string[];
    waitingExecutorSteps: string[];
    reconcileSteps: string[];
    pendingReviewCount: number;
    updatedAt: string;
  };
};

export type AlternativeComparisonRow = {
  branchId: string;
  title: string;
  status: AlternativeBranchStatus;
  outputPath: string;
  productionId?: string;
  durationSeconds?: number;
  ratio?: string;
  rounds: number;
  review?: AlternativeBranchReview;
  gaps: string[];
  /** 推荐排序，1 为最推荐；淘汰/无法交付排在最后。 */
  rank: number;
  selected?: boolean;
  elimination?: { reason: string; evidence: string[] };
};

export type AlternativeComparison = {
  generatedAt: string;
  recommendedId?: string;
  order: string[];
  reason: string;
  rows: AlternativeComparisonRow[];
};

/** GET 只读的交付结论新鲜度审计：由服务端复用选择/结算同一套精确绑定校验得出，前端只展示。 */
export type AlternativeBranchDeliveryAudit = {
  branchId: string;
  /** 清单当前投影状态，仅供面板展示“原结论”，不据此改判。 */
  status: AlternativeBranchStatus;
  stale: boolean;
  staleReasons: string[];
};

export type AlternativeSelectionRecord = {
  branchId: string;
  title: string;
  selectedAt: string;
  by: "user" | "auto";
  reason?: string;
  previousBranchId?: string;
};

export type AlternativeManifest = {
  version: 1;
  question: string;
  requirement: string;
  /** 归属会话（sessionFile basename）：同一会话只维护一份清单，也用于回读该支制作记录做淘汰/选择门槛。 */
  sessionFile?: string;
  createdAt: string;
  updatedAt: string;
  sourceCanvasPath?: string;
  sourceRevision?: string;
  /**
   * ACT: 建支归属使用的“主画布键”，必须与会话 ProductionScope.canvasId 同源；
   * 切支/同步补登记按它派生 branchRoots 键，避免退回分支画布导致登记键与消费键再次分叉。
   */
  rootCanvasId?: string;
  review?: AlternativeReviewRecord;
  branches: AlternativeBranchRecord[];
  comparison?: AlternativeComparison;
  selection?: AlternativeSelectionRecord;
  selectionHistory: AlternativeSelectionRecord[];
  /** pendingBranches：独立评审/主 Agent 还没建满授权数量的分支；settled：授权分支都到终态且至少一支真实交付。 */
  status: "pendingBranches" | "inProgress" | "settled";
  /** ACT: 切分支的持久进度；当前逻辑分支与时间轴目标写在 manifest 上，重启/接管后仍能回读。 */
  activeBranchId?: string;
  activeBranch?: { branchId: string; canvasPath: string; timelinePath: string; switchedAt: string; previousBranchId?: string; timelineEntryCreated?: boolean };
  /** ACT: 阻止结算的结构化原因（例如 noDeliverableAlternative）；自动续轮/收尾据此明确未完成，不伪造交付。 */
  blockingGaps?: string[];
  /** 主成片 + 备选成片 + 报告路径 + 差距清单；收尾时写入，供交付清单核对。 */
  delivery?: {
    generatedAt: string;
    main?: { outputPath?: string; deliveryStatus?: ProductionDeliveryStatus; rounds?: number; manifestPath?: string; gaps?: string[] };
    branches: {
      branchId: string;
      title: string;
      /** ACT: delivered/passed 与 eliminated 必须区分，淘汰分支不能写成 deliveredWithGaps。 */
      status?: AlternativeBranchStatus;
      outputPath?: string;
      reportPath?: string;
      deliveryStatus?: AlternativeBranchReview["deliveryStatus"];
      /** 该支制作记录写出的交付清单（含每素材报告路径）；收尾消息必须给出可核对路径。 */
      deliverablesManifestPath?: string;
      assetReports?: { slot: string; path?: string; reportPath?: string }[];
      elimination?: { reason: string; evidence: string[] };
      gaps: string[];
    }[];
    gaps: string[];
  };
};

export type AlternativeManifestState = { manifestPath: string; manifest: AlternativeManifest };

/**
 * 清单对应的方案数量规则（以清单登记的授权要求为准）；旧要求无法解析时保留原三支义务，
 * 避免把旧清单未完成的义务误放行。
 */
export function alternativeManifestRequiredCount(manifest: Pick<AlternativeManifest, "requirement" | "branches">) {
  const rule = alternativeOptionCountRule(manifest.requirement);
  if (rule.authorized) return rule;
  const legacy = Math.max(3, manifest.branches.length);
  return { authorized: true as const, min: 3, max: legacy, exact: false, maxCount: legacy };
}

/**
 * 当前义务实际要求完成的分支：只取最新授权上限内的分支。
 * ACT: 用户改为“两个版本”后，旧的第三支保留给用户查看，但不再被义务强制制作。
 */
export function alternativeObligatedBranches(manifest: Pick<AlternativeManifest, "requirement" | "branches">) {
  return manifest.branches.slice(0, alternativeManifestRequiredCount(manifest).max);
}

type AlternativesIndexEntry = { root: string; manifestPath: string; createdAt: string };

type AlternativesIndexFile = { version?: 1; updatedAt?: string; manifests?: AlternativesIndexEntry[] };

/**
 * ACT: 建支分步进度账本（按稳定 opId 落在 manifest 同目录）。重试时只补缺项：
 * 已存在的分支简报/画布、时间轴条目、已发布的 manifest 与 index 都不重写。
 */
type AlternativeCreationBranchProgress = {
  id: string;
  directory: string;
  briefPath: string;
  canvasPath: string;
  canvasRevision?: string;
  briefReused?: boolean;
  canvasReused?: boolean;
  timelineEntry?: boolean;
};

type AlternativeCreationProgress = {
  version: 1;
  opId: string;
  manifestPath: string;
  question: string;
  createdAt: string;
  updatedAt: string;
  branches: AlternativeCreationBranchProgress[];
  /** 建支基线：时间轴文档 revision（缺失为 undefined），供锁内 CAS 比较。 */
  timelineRevision?: string;
  branchesPublished?: boolean;
  timelinePublished?: boolean;
  manifestPublished?: boolean;
  manifestRevision?: string;
  indexPublished?: boolean;
};

const alternativesIndexPath = ".agent/alternatives/index.json";
const alternativesRoot = ".agent/alternatives";

/** ACT: 历史清单缺归属字段时统一按 unknown 读回（只读/待核对），不得默认成某个主稿。 */
function normalizeBranchOwnership(raw: AlternativeBranchRecord) {
  if (raw.ownership === "root" && typeof raw.rootProductionId === "string" && raw.rootProductionId.trim()) return "root" as const;
  if (raw.ownership === "unknown") return "unknown" as const;
  return "unknown" as const;
}

function slug(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "branch";
}

function workspaceRelative(cwd: string, absoluteOrRelative: string) {
  const absolute = isAbsolute(absoluteOrRelative) ? absoluteOrRelative : resolve(cwd, absoluteOrRelative);
  return relative(cwd, absolute).replaceAll("\\", "/");
}

function nowIso() {
  return new Date().toISOString();
}

async function sha256File(cwd: string, relativePath: string) {
  const { path } = await resolveWorkspacePath(cwd, relativePath);
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

function deliveryStatusOfRecord(record: ProductionRecord | undefined): ProductionDeliveryStatus | undefined {
  const final = record?.final;
  if (!final) return undefined;
  if (final.deliveryStatus) return final.deliveryStatus;
  return final.pass ? "passed" : final.capped ? "deliveredWithGaps" : undefined;
}

/** 分支自己的制作记录：优先“最佳已交付记录”，否则未归档的最新一份；历史记录只用于读回，不再承接新制作。 */
type ProductionStateView = Awaited<ReturnType<typeof readProductionState>>;

/** 该分支的全部制作记录（含 archived）。重启/后续失败导出都不能让已通过成片从历史里消失。 */
function productionRecordsForBranch(state: ProductionStateView, branchId: string) {
  if (!state) return [] as ProductionRecord[];
  return state.productions.filter(record => (record.branchId ?? "") === branchId);
}

function finalDeliveryStatus(record: ProductionRecord): ProductionDeliveryStatus | undefined {
  const final = record.final;
  if (!final) return undefined;
  if (final.deliveryStatus) return final.deliveryStatus;
  return final.pass ? "passed" : final.capped ? "deliveredWithGaps" : undefined;
}

/**
 * ACT: 备选清单/对比/UI 的评审交付口径统一入口：deliveryStatus 优先。
 * 主链路在交付前核对失败时会把“独立验收通过”降级成 deliveredWithGaps，但 review.pass 仍保留原始 true；
 * 只有旧记录没有 deliveryStatus 时才按原始 pass 兼容成 passed，避免备选面板继续显示“已通过”。
 */
function projectedDeliveryStatus(review: { pass?: boolean; deliveryStatus?: ProductionDeliveryStatus } | undefined): ProductionDeliveryStatus | undefined {
  if (!review) return undefined;
  return review.deliveryStatus ?? (review.pass === true ? "passed" : undefined);
}

/** 清单分支的评审投影：pass 与 deliveryStatus 同一口径（deliveredWithGaps/cannotDeliverPlayable 不得投影成 passed）。 */
function projectBranchReview(review: AlternativeBranchReview | undefined): AlternativeBranchReview | undefined {
  if (!review) return undefined;
  const deliveryStatus = projectedDeliveryStatus(review);
  if (!deliveryStatus) return review;
  return { ...review, pass: deliveryStatus === "passed", deliveryStatus };
}

/** 分支状态投影：已写成 passed 但评审交付状态已被主链路降级时，同样降级，避免清单/对比继续显示“已通过”。 */
function projectBranchStatus(branch: { status: AlternativeBranchStatus; review?: AlternativeBranchReview }): AlternativeBranchStatus {
  if (branch.status !== "passed") return branch.status;
  const deliveryStatus = projectedDeliveryStatus(branch.review);
  // ACT: 与 branchStatusFromRecord 同口径：不可播放的交付结论不能留在 passed，也不得进入推荐/已交付集合。
  if (deliveryStatus === "cannotDeliverPlayable") return "suspended";
  return deliveryStatus === "deliveredWithGaps" ? "deliveredWithGaps" : branch.status;
}

/**
 * 导出版本能证明交付的状态：评审未通过（pass=false）不算交付；通过时 deliveryStatus 优先（可能已被主链路降级），
 * 旧记录没有 deliveryStatus 时才按 pass=true 兼容成 passed。
 */
function reviewedExportDeliveryStatus(review: { pass?: boolean; deliveryStatus?: ProductionDeliveryStatus } | undefined): "passed" | "deliveredWithGaps" | undefined {
  if (review?.pass !== true) return undefined;
  const status = review.deliveryStatus ?? "passed";
  return status === "passed" || status === "deliveredWithGaps" ? status : undefined;
}

/**
 * ACT: “曾交付”证据只看正式交付结论（final.deliveryStatus / final.pass）或已通过验收的导出版本；
 * 导出版本优先采用 review.deliveryStatus（可能已降级为 deliveredWithGaps），旧记录缺该字段时才用 pass 兼容；
 * 未通过验收的导出即使 review.deliveryStatus 写了 deliveredWithGaps，也不算交付成功。
 */
function deliveredEvidence(record: ProductionRecord): { status: "delivered" | "passed" | "deliveredWithGaps"; at: string } | undefined {
  const status = finalDeliveryStatus(record);
  if (status === "passed" || status === "deliveredWithGaps" || status === "delivered") return { status, at: record.final?.updatedAt ?? record.updatedAt };
  const delivered = [...record.exports].reverse().find(version => reviewedExportDeliveryStatus(version.review) !== undefined);
  if (!delivered) return undefined;
  return { status: reviewedExportDeliveryStatus(delivered.review)!, at: delivered.review!.reviewedAt };
}

/** 该分支历史里最佳的一次真实交付（passed 优先，其次 deliveredWithGaps；同龄取更晚）。 */
function bestDeliveredRecord(records: ProductionRecord[]) {
  const delivered = records.flatMap(record => {
    const evidence = deliveredEvidence(record);
    return evidence ? [{ record, evidence }] : [];
  });
  delivered.sort((left, right) => {
    const weight = (status: "delivered" | "passed" | "deliveredWithGaps") => status === "passed" ? 3 : status === "delivered" ? 2 : 1;
    return weight(right.evidence.status) - weight(left.evidence.status)
      || right.evidence.at.localeCompare(left.evidence.at)
      || right.record.startedAt.localeCompare(left.record.startedAt);
  });
  return delivered[0];
}

function productionRecordForBranch(state: ProductionStateView, branchId: string) {
  const records = productionRecordsForBranch(state, branchId);
  const best = bestDeliveredRecord(records);
  if (best) return best.record;
  return records
    .sort((left, right) => {
      const archivedDiff = Number(left.status === "archived") - Number(right.status === "archived");
      return archivedDiff || right.startedAt.localeCompare(left.startedAt);
    })[0];
}

async function readBranchProductionRecord(cwd: string, manifest: AlternativeManifest, branchId: string) {
  if (!manifest.sessionFile) return undefined;
  const state = await readProductionState(cwd, manifest.sessionFile).catch(() => undefined);
  return productionRecordForBranch(state, branchId);
}

async function readBranchProductionRecords(cwd: string, manifest: AlternativeManifest, branchId: string) {
  if (!manifest.sessionFile) return [] as ProductionRecord[];
  const state = await readProductionState(cwd, manifest.sessionFile).catch(() => undefined);
  return productionRecordsForBranch(state, branchId);
}

/** 分支历史里是否存在真实通过/交付；存在则永久禁止淘汰，且同步时保留该成片。 */
async function readBranchDeliveredRecord(cwd: string, manifest: AlternativeManifest, branchId: string) {
  const best = bestDeliveredRecord(await readBranchProductionRecords(cwd, manifest, branchId));
  if (!best) return undefined;
  return {
    productionId: best.record.productionId,
    outputPath: best.record.final?.outputPath || bestReviewedExport(best.record)?.outputPath || "",
    deliveryStatus: best.evidence.status,
    rounds: best.record.final?.rounds ?? bestReviewedExport(best.record)?.review?.round ?? 0,
    deliveredAt: best.evidence.at,
  };
}

/** 从会话制作记录（含 archived）读取分支是否已交付；供导出闸门在重启后仍能拒绝洗掉已交付分支。 */
export async function readAlternativeBranchDelivery(cwd: string, sessionFile: string, branchId: string) {
  const state = await readProductionState(cwd, sessionFile).catch(() => undefined);
  const best = bestDeliveredRecord(productionRecordsForBranch(state, branchId));
  if (!best) return undefined;
  return {
    productionId: best.record.productionId,
    outputPath: best.record.final?.outputPath || bestReviewedExport(best.record)?.outputPath || "",
    deliveryStatus: best.evidence.status,
    rounds: best.record.final?.rounds ?? bestReviewedExport(best.record)?.review?.round ?? 0,
    deliveredAt: best.evidence.at,
  };
}

function latestReviewedExport(record: ProductionRecord | undefined) {
  return [...(record?.exports ?? [])].reverse().find(version => version.review);
}

/**
 * 同一制作记录里按交付结论选评审版本：passed > deliveredWithGaps > 其它评审，同龄取更晚；
 * 避免后续失败导出覆盖“最佳交付”。
 */
function bestReviewedExport(record: ProductionRecord | undefined) {
  const reviewed = [...(record?.exports ?? [])].filter(version => version.review);
  const passed = [...reviewed].reverse().find(version => reviewedExportDeliveryStatus(version.review) === "passed");
  if (passed) return passed;
  return [...reviewed].reverse().find(version => reviewedExportDeliveryStatus(version.review) === "deliveredWithGaps") ?? reviewed.at(-1);
}

function parseJson<T>(text: string): T | undefined {
  try { return JSON.parse(text) as T; } catch { return undefined; }
}

async function readJsonFile<T>(cwd: string, relativePath: string): Promise<T | undefined> {
  try {
    const { path } = await resolveWorkspacePath(cwd, relativePath);
    return parseJson<T>(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

async function writeJsonFile(cwd: string, relativePath: string, value: unknown) {
  const { path } = await resolveWorkspacePath(cwd, relativePath, true);
  await mkdir(dirname(path), { recursive: true });
  await writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function isEnoentError(error: unknown) {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isMissingFileError(error: unknown) {
  return error instanceof Error && ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function sha256Bytes(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function decodeUtf8(bytes: Uint8Array) {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

type JsonFileSnapshot<T> = { value?: T; revision?: string };

/** ACT: 建支/切支的写回必须基于同一份字节解析并取 revision；损坏/读失败一律停止，不得折算成“不存在”。 */
async function readJsonSnapshot<T>(cwd: string, relativePath: string, label: string): Promise<JsonFileSnapshot<T>> {
  // ACT: 目标文件或其父目录尚不存在都算“不存在”，交给调用方按缺失/排他创建处理。
  const { path } = await resolveWorkspacePath(cwd, relativePath, true);
  let bytes: Buffer;
  try { bytes = await readFile(path); }
  catch (error) {
    // ACT: 只有 ENOENT 才算“不存在”；权限/IO 错误不得折算成缺失。
    if (isEnoentError(error)) return {};
    throw error;
  }
  const revision = sha256Bytes(bytes);
  try {
    return { value: JSON.parse(decodeUtf8(bytes)) as T, revision };
  } catch (error) {
    throw Object.assign(new Error(`${label}（${relativePath}）无法解析，已停止本次操作以避免覆盖磁盘内容：${error instanceof Error ? error.message : String(error)}`), { status: 500, code: "EJSONINVALID" });
  }
}

function staleWorkspaceFileError(message: string) {
  return Object.assign(new Error(message), { status: 409, code: "ESTALE" });
}

async function absoluteWorkspacePath(cwd: string, relativePath: string) {
  return (await resolveWorkspacePath(cwd, relativePath, true)).path;
}

/** 时间轴文档快照：一次读取里完成 UTF-8 解析与 sha256，只有 ENOENT 才当作空文档。 */
type TimelineDocumentSnapshot = { document: CanvasTimelineDocument; revision?: string };

async function readTimelineDocumentSnapshot(cwd: string): Promise<TimelineDocumentSnapshot> {
  const { path } = await resolveWorkspacePath(cwd, canvasTimelineDocumentPath, true);
  let bytes: Buffer;
  try { bytes = await readFile(path); }
  catch (error) {
    // ACT: 只有 ENOENT 才当空文档；权限/IO 失败不能当成“没有时间轴”，否则会从空文档继续并覆盖原文件。
    if (isEnoentError(error)) return { document: emptyCanvasTimelineDocument() };
    throw error;
  }
  const revision = sha256Bytes(bytes);
  let parsed: unknown;
  try { parsed = JSON.parse(decodeUtf8(bytes)); }
  catch (error) {
    throw Object.assign(new Error(`时间轴文档 ${canvasTimelineDocumentPath} 已损坏（JSON 无法解析），已停止建支，原文件未改动：${error instanceof Error ? error.message : String(error)}`), { status: 500, code: "ETIMELINEDOC" });
  }
  const document = readCanvasTimelineDocument(parsed);
  if (!document) {
    throw Object.assign(new Error(`时间轴文档 ${canvasTimelineDocumentPath} 结构或版本不兼容，已停止建支，原文件未改动`), { status: 500, code: "ETIMELINEDOC" });
  }
  return { document, revision };
}

async function readAlternativeManifestSnapshot(cwd: string, relativePath: string) {
  const snapshot = await readJsonSnapshot<AlternativeManifest>(cwd, relativePath, "备选方案清单");
  if (snapshot.value === undefined) return { manifest: undefined, revision: undefined } as { manifest?: AlternativeManifest; revision?: string };
  if (!snapshot.value || typeof snapshot.value !== "object" || !Array.isArray(snapshot.value.branches)) {
    throw Object.assign(new Error(`备选方案清单（${relativePath}）结构无效，已停止本次操作以避免覆盖`), { status: 500, code: "EALTERNATIVEMANIFEST" });
  }
  return { manifest: normalizeManifest(snapshot.value), revision: snapshot.revision };
}

/** 写回时间轴文档：调用方持有工作区锁；锁内重读并与捕获的 expectedRevision 比较，不一致抛 409/ESTALE。 */
async function writeTimelineDocumentWithRevision(cwd: string, expectedRevision: string | undefined, document: CanvasTimelineDocument) {
  const current = await readTimelineDocumentSnapshot(cwd);
  if (current.revision !== expectedRevision) {
    throw staleWorkspaceFileError(`时间轴文档 ${canvasTimelineDocumentPath} 已被其他窗口/保存修改，本次建支没有写回（原文件与草稿保留），请基于最新版本重试`);
  }
  const { path } = await resolveWorkspacePath(cwd, canvasTimelineDocumentPath, true);
  await mkdir(dirname(path), { recursive: true });
  const bytes = Buffer.from(serializeCanvasTimelineDocument(document));
  try {
    // ACT: 基线缺失时用排他创建，避免检查后被其他写者抢先创建再被 rename 覆盖。
    await writeAtomic(path, bytes, expectedRevision === undefined ? { mode: 0o600, exclusive: true } : { mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw staleWorkspaceFileError(`时间轴文档 ${canvasTimelineDocumentPath} 已被其他窗口创建，本次建支没有写回，请基于最新版本重试`);
    }
    throw error;
  }
  return sha256Bytes(bytes);
}

/** manifest/index 同属建支账本：锁内重读、比对 expectedRevision 后再发布。 */
async function writeJsonFileWithRevision(cwd: string, relativePath: string, expectedRevision: string | undefined, value: unknown) {
  const { path } = await resolveWorkspacePath(cwd, relativePath, true);
  await mkdir(dirname(path), { recursive: true });
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  try {
    await writeAtomic(path, bytes, expectedRevision === undefined ? { mode: 0o600, exclusive: true } : { mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw staleWorkspaceFileError(`${relativePath} 已被其他操作创建，本次没有写入，请重试`);
    throw error;
  }
  return sha256Bytes(bytes);
}

// ACT: 分支/清单创建会读改写同一份 timeline/canvases.json 与 alternatives index；并发创建必须串行，
// 否则后写者会覆盖先写者的分支条目。
const alternativesLocks = new Map<string, Promise<unknown>>();
function withAlternativesLock<T>(cwd: string, task: () => Promise<T>): Promise<T> {
  const key = join(cwd);
  const previous = alternativesLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const guard = next.catch(() => undefined);
  alternativesLocks.set(key, guard);
  return next.finally(() => { if (alternativesLocks.get(key) === guard) alternativesLocks.delete(key); });
}

const emptyCanvasDocument = {
  easyvideogenCanvas: true, schemaVersion: 1, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 },
};

async function readWorkspaceBytes(cwd: string, relativePath: string) {
  try {
    return await readFile((await resolveWorkspacePath(cwd, relativePath)).path);
  } catch {
    return undefined;
  }
}

/** 严格可选读取：ENOENT 视为不存在；权限/IO 失败上抛，不折算成空内容。 */
async function readOptionalWorkspaceBytes(cwd: string, relativePath: string) {
  try {
    const { path } = await resolveWorkspacePath(cwd, relativePath);
    return await readFile(path);
  } catch (error) {
    // 文件/父目录缺失都按“不存在”处理；权限、符号链接、IO 错误仍上抛，不折算成空内容。
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

/**
 * ACT: 分支必须有实体画布。已有分支画布时复用（不覆盖已产出素材/节点）；缺失时才从源画布复制字节，
 * 无源画布则写空画布。返回复用标记与文件 revision，供进度账本记录。
 */
async function ensureBranchCanvas(cwd: string, sourceCanvasPath: string | undefined, branchCanvasPath: string) {
  // 分支画布可能尚不存在（父目录也可能尚未创建），这里只解析目标路径，随后 mkdir + exclusive 新建。
  const target = await resolveWorkspacePath(cwd, branchCanvasPath, true);
  const existing = await readOptionalWorkspaceBytes(cwd, branchCanvasPath);
  if (existing) return { revision: sha256Bytes(existing), reused: true };
  const source = sourceCanvasPath ? await readOptionalWorkspaceBytes(cwd, sourceCanvasPath) : undefined;
  const bytes = source ?? Buffer.from(JSON.stringify(emptyCanvasDocument, null, 2));
  await mkdir(dirname(target.path), { recursive: true });
  try {
    await writeAtomic(target.path, bytes, { mode: 0o600, exclusive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // 并发创建了同名分支画布：复用对方文件，不覆盖。
    const concurrent = await readOptionalWorkspaceBytes(cwd, branchCanvasPath);
    if (concurrent) return { revision: sha256Bytes(concurrent), reused: true };
    throw error;
  }
  return { revision: sha256Bytes(bytes), reused: false };
}

function branchBriefMarkdown(question: string, option: AlternativeOption, creativeDirection: string, keyDifferences: string[], shotOutline: string[]) {
  return [
    `# ${option.title}`,
    "",
    `问题：${question}`,
    "",
    `方案：${option.brief}`,
    ...(creativeDirection ? ["", `创作方向：${creativeDirection}`] : []),
    ...(keyDifferences.length ? ["", "与其他方案的差别：", ...keyDifferences.map(item => `- ${item}`)] : []),
    ...(shotOutline.length ? ["", "镜头提纲：", ...shotOutline.map((item, order) => `${order + 1}. ${item}`)] : []),
    "",
    "要求：",
    "- 在本分支自己的画布与时间轴内独立制作，不覆盖主画布/主时间轴/主成片。",
    "- 每个素材按 Prompt 与物理/空间清单质检，不合格反思改 Prompt 重生成，最多 10 轮。",
    "- 导出时使用本分支时间轴，并保留本分支全部产物与验收记录。",
    "",
  ].join("\n");
}

/** ACT: 分支时间轴片段必须归属分支画布（assetRef.canvasPath 改到分支），否则导出把它当“其他画布”过滤。 */
function rebindTimelineToBranch(value: unknown, sourceCanvasPath: string, branchCanvasPath: string) {
  const clone = structuredClone(value) as { tracks?: { clips?: { assetRef?: { canvasPath?: string } }[] }[] };
  const sourceKey = normalizeCanvasPath(sourceCanvasPath);
  for (const track of clone.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      const ref = clip.assetRef;
      if (!ref) continue;
      if (!ref.canvasPath || normalizeCanvasPath(ref.canvasPath) === sourceKey) ref.canvasPath = branchCanvasPath;
    }
  }
  return clone;
}

async function readIndex(cwd: string): Promise<AlternativesIndexEntry[]> {
  const index = await readJsonFile<{ manifests?: AlternativesIndexEntry[] }>(cwd, alternativesIndexPath);
  return Array.isArray(index?.manifests) ? index.manifests.filter(item => item && typeof item.manifestPath === "string" && typeof item.root === "string") : [];
}

async function writeIndex(cwd: string, entries: AlternativesIndexEntry[]) {
  await writeJsonFile(cwd, alternativesIndexPath, { version: 1, updatedAt: nowIso(), manifests: entries.slice(-40) });
}

async function upsertIndex(cwd: string, entry: AlternativesIndexEntry) {
  const entries = (await readIndex(cwd)).filter(item => item.manifestPath !== entry.manifestPath);
  entries.push(entry);
  await writeIndex(cwd, entries);
}

function newManifestRoot(cwd: string, question: string) {
  const root = join(cwd, alternativesRoot, `${Date.now()}-${slug(question)}`);
  return { root, manifestPath: join(root, "manifest.json"), directory: workspaceRelative(cwd, root) };
}

/**
 * ACT：未显式传 manifestPath 时，按稳定请求摘要派生清单目录：同一 workspace + sourceCanvas +
 * rootProductionId + 结构化 options 的重试命中同一清单/progress 账本，不再因 Date.now() 生成第二份清单；
 * 不同请求摘要不同、目录仍隔离。目录前缀保持纯数字，兼容 readLatestAlternativeManifest 的历史目录回退。
 */
function stableManifestRoot(cwd: string, input: {
  question: string;
  sourceCanvasPath?: string;
  rootProductionId: string;
  rootCanvasId?: string;
  sessionFile?: string;
  options: AlternativeOption[];
}) {
  const digest = createHash("sha256").update(stableStringify({
    question: input.question.trim(),
    sourceCanvasPath: input.sourceCanvasPath ? normalizeCanvasPath(input.sourceCanvasPath) : "",
    rootProductionId: input.rootProductionId.trim(),
    rootCanvasId: input.rootCanvasId ? normalizeCanvasPath(input.rootCanvasId) : "",
    sessionFile: input.sessionFile ?? "",
    options: input.options.map(option => ({
      id: option.id.trim(),
      title: option.title.trim(),
      brief: option.brief.trim(),
      creativeDirection: (option.creativeDirection ?? "").trim(),
      keyDifferences: (option.keyDifferences ?? []).map(item => item.trim()).filter(Boolean),
      shotOutline: (option.shotOutline ?? []).map(item => item.trim()).filter(Boolean),
    })),
  })).digest("hex");
  // 0xFFFFFFFFFF 在 Number 安全整数内；固定 13 位数字前缀，目录形态与历史 `${时间戳}-${slug}` 一致。
  const stamp = String(parseInt(digest.slice(0, 10), 16)).padStart(13, "0");
  const root = join(cwd, alternativesRoot, `${stamp}-${slug(input.question)}`);
  return { root, manifestPath: join(root, "manifest.json"), directory: workspaceRelative(cwd, root) };
}

/** 覆盖更新一份 alternatives manifest（锁内读改写）。 */
export async function updateAlternativeManifest(cwd: string, manifestPath: string, mutate: (manifest: AlternativeManifest) => void) {
  return withAlternativesLock(cwd, async () => {
    const state = await readAlternativeManifest(cwd, manifestPath);
    if (!state) throw new Error(`备选方案清单不存在：${manifestPath}`);
    mutate(state.manifest);
    state.manifest.updatedAt = nowIso();
    await writeJsonFile(cwd, state.manifestPath, state.manifest);
    return state.manifest;
  });
}

/** 读取一份 manifest；只接受工作区相对路径或在工作区内的绝对路径。 */
export async function readAlternativeManifest(cwd: string, manifestPath?: string): Promise<AlternativeManifestState | undefined> {
  const target = manifestPath ? workspaceRelative(cwd, manifestPath) : undefined;
  const manifest = target ? await readJsonFile<AlternativeManifest>(cwd, target) : undefined;
  if (target && manifest && Array.isArray(manifest.branches)) return { manifestPath: target, manifest: normalizeManifest(manifest) };
  return undefined;
}

/** 读取最近一份方案清单（持久文件，不依赖内存/窗口；重启后仍能回看分支与选择）。 */
export async function readLatestAlternativeManifest(cwd: string, options: { includeSettled?: boolean; sessionFile?: string } = {}): Promise<AlternativeManifestState | undefined> {
  // ACT: 清单归属会话；按会话回读时不能拿另一个会话/无归属旧清单冒充（否则新 run 会被旧清单的三支义务污染）。
  const entries = await readIndex(cwd);
  for (const entry of [...entries].reverse()) {
    const state = await readAlternativeManifest(cwd, entry.manifestPath);
    if (!state) continue;
    if (options.includeSettled === false && state.manifest.status === "settled") continue;
    if (options.sessionFile) {
      if (state.manifest.sessionFile !== options.sessionFile) continue;
    }
    return state;
  }
  // 索引缺失/损坏时按目录回退（manifest 本身就是持久数据源）。
  // ACT：目录名可能是历史时间戳，也可能是稳定请求摘要（不含时间序），因此按 manifest.createdAt 取最近一份。
  try {
    const root = (await resolveWorkspacePath(cwd, alternativesRoot)).path;
    const names = (await readdir(root)).filter(name => /^\d+-/.test(name));
    const fallbacks: AlternativeManifestState[] = [];
    for (const name of names) {
      const state = await readAlternativeManifest(cwd, `${alternativesRoot}/${name}/manifest.json`);
      if (!state) continue;
      if (options.includeSettled === false && state.manifest.status === "settled") continue;
      if (options.sessionFile && state.manifest.sessionFile !== options.sessionFile) continue;
      fallbacks.push(state);
    }
    if (fallbacks.length) {
      return fallbacks.sort((left, right) =>
        (right.manifest.createdAt ?? "").localeCompare(left.manifest.createdAt ?? "")
        || right.manifestPath.localeCompare(left.manifestPath))[0];
    }
  } catch { /* 没有 alternatives 目录 */ }
  return undefined;
}

function normalizeManifest(raw: AlternativeManifest): AlternativeManifest {
  const branches = raw.branches.map(branch => {
    // ACT: 历史分支缺少归属证据时标记 unknown（只读/待核对），不得默认成某个主稿。
    const ownership = normalizeBranchOwnership(branch);
    // ACT: 历史清单可能把“验收通过但交付核对未过”写成 pass=true + deliveryStatus=deliveredWithGaps；
    // 读回即按同一口径投影，后续写回/对比/UI 不再出现 passed 与 deliveredWithGaps 自相矛盾。
    const review = branch.review ? projectBranchReview(branch.review) : undefined;
    return {
      ...branch,
      keyDifferences: Array.isArray(branch.keyDifferences) ? branch.keyDifferences : [],
      shotOutline: Array.isArray(branch.shotOutline) ? branch.shotOutline : [],
      creativeDirection: branch.creativeDirection ?? "",
      brief: branch.brief ?? "",
      status: projectBranchStatus({ status: branch.status ?? "pending", ...(review ? { review } : {}) }),
      updatedAt: branch.updatedAt ?? raw.updatedAt ?? nowIso(),
      ownership,
      ...(ownership === "root" ? { rootProductionId: branch.rootProductionId!.trim() } : {}),
      ...(review ? { review } : {}),
    };
  });
  const required = alternativeManifestRequiredCount({ requirement: raw.requirement, branches });
  const declared = raw.status ?? (branches.length < required.min ? "pendingBranches" : "inProgress");
  // ACT: 旧清单可能把“全淘汰”写成 settled；读回时按同一硬条件降级，避免重启后继续伪造备选方案完成。
  const normalized = { ...raw, version: 1 as const, branches, selectionHistory: Array.isArray(raw.selectionHistory) ? raw.selectionHistory : [] };
  if (declared === "settled" && !alternativeObligatedBranches(normalized).some(isAlternativeBranchDelivered)) {
    return { ...normalized, status: "inProgress", blockingGaps: alternativeBlockingGaps(normalized) };
  }
  return { ...normalized, status: declared };
}

/** 开放式问题出现即登记待办义务：即使后续评分/建支失败，服务端仍能据此阻止“只提示不创建分支就收尾”。 */
export async function beginAlternativeObligation(cwd: string, input: { question: string; requirement: string; sourceCanvasPath?: string; sourceRevision?: string; sessionFile?: string }) {
  // ACT: 手动建支入口与 createAlternatives 工具共用同一“仅开放式创作歧义”判定。
  assertCreativeAmbiguity({ question: input.question });
  return withAlternativesLock(cwd, async () => {
    // ACT: 同一会话只维护一份清单；重复提问/重试复用尚未建支的义务，不新建孤儿 manifest。
    const reusable = input.sessionFile
      ? await readLatestAlternativeManifest(cwd, { includeSettled: false, sessionFile: input.sessionFile })
      : undefined;
    if (reusable && reusable.manifest.status === "pendingBranches" && !reusable.manifest.branches.length) {
      // ACT: 锁内直接读改写；不能回调 updateAlternativeManifest（同一把锁会嵌套等待自己）。
      const state = await readAlternativeManifest(cwd, reusable.manifestPath);
      if (state) {
        state.manifest.question = input.question;
        state.manifest.requirement = input.requirement;
        if (input.sourceCanvasPath) state.manifest.sourceCanvasPath = input.sourceCanvasPath;
        if (input.sourceRevision) state.manifest.sourceRevision = input.sourceRevision;
        if (input.sessionFile) state.manifest.sessionFile = input.sessionFile;
        state.manifest.updatedAt = nowIso();
        await writeJsonFile(cwd, state.manifestPath, state.manifest);
        return { root: resolve(cwd, dirname(state.manifestPath)), manifestPath: state.manifestPath, manifest: state.manifest };
      }
    }
    const { root, manifestPath, directory } = newManifestRoot(cwd, input.question);
    await mkdir(root, { recursive: true });
    const at = nowIso();
    const manifest: AlternativeManifest = {
      version: 1,
      question: input.question,
      requirement: input.requirement,
      createdAt: at,
      updatedAt: at,
      ...(input.sessionFile ? { sessionFile: input.sessionFile } : {}),
      ...(input.sourceCanvasPath ? { sourceCanvasPath: input.sourceCanvasPath } : {}),
      ...(input.sourceRevision ? { sourceRevision: input.sourceRevision } : {}),
      branches: [],
      selectionHistory: [],
      status: "pendingBranches",
    };
    await writeJsonFile(cwd, workspaceRelative(cwd, manifestPath), manifest);
    await upsertIndex(cwd, { root: directory, manifestPath: workspaceRelative(cwd, manifestPath), createdAt: at });
    return { root, manifestPath: workspaceRelative(cwd, manifestPath), manifest };
  });
}

// ---------------------------------------------------------------------------
// 建支/切支：稳定 opId、分步进度账本与工作区文件锁/CAS
// ---------------------------------------------------------------------------

const alternativeCreationProgressVersion = 1;

/** ACT: 建支 opId 由 manifestPath + 三个方案身份派生；同一批方案重试命中同一进度账本。 */
function alternativeCreationOpId(manifestPath: string, question: string, options: AlternativeOption[]) {
  return createHash("sha256")
    .update(stableStringify({
      manifestPath,
      question,
      options: options.map(option => ({
        id: option.id.trim(),
        title: option.title.trim(),
        brief: option.brief.trim(),
        creativeDirection: (option.creativeDirection ?? "").trim(),
        keyDifferences: (option.keyDifferences ?? []).map(item => item.trim()).filter(Boolean),
        shotOutline: (option.shotOutline ?? []).map(item => item.trim()).filter(Boolean),
      })),
    }))
    .digest("hex")
    .slice(0, 32);
}

function alternativeCreationProgressPath(manifestPath: string, opId: string) {
  const cut = manifestPath.lastIndexOf("/");
  return cut < 0 ? `creation-${opId}.json` : `${manifestPath.slice(0, cut)}/creation-${opId}.json`;
}

type CreationBranchPlan = {
  option: AlternativeOption;
  creativeDirection: string;
  keyDifferences: string[];
  shotOutline: string[];
  directory: string;
  directoryRelative: string;
  briefPath: string;
  briefRelative: string;
  canvasPath: string;
  briefMarkdown: string;
};

function buildCreationBranchPlans(cwd: string, root: string, question: string, options: AlternativeOption[]): CreationBranchPlan[] {
  return options.map((option, index) => {
    // ACT: 三个方案目录必须稳定唯一；不同 id 归一化后可能同名，这里追加序号与简报 hash，避免共用目录/时间轴键。
    const briefHash = createHash("sha256").update(`${option.id}\u0000${option.title}\u0000${option.brief}`).digest("hex").slice(0, 8);
    const directory = join(root, `${index + 1}-${slug(option.id || option.title)}-${briefHash}`);
    const briefPath = join(directory, "brief.md");
    const creativeDirection = option.creativeDirection?.trim() || "";
    const keyDifferences = Array.isArray(option.keyDifferences) ? option.keyDifferences.map(item => item.trim()).filter(Boolean) : [];
    const shotOutline = Array.isArray(option.shotOutline) ? option.shotOutline.map(item => item.trim()).filter(Boolean) : [];
    return {
      option,
      creativeDirection,
      keyDifferences,
      shotOutline,
      directory,
      directoryRelative: workspaceRelative(cwd, directory),
      briefPath,
      briefRelative: workspaceRelative(cwd, briefPath),
      // ACT: 分支身份必须是工作区相对路径；时间轴文档按该路径登记条目，导出 readTimelineSnapshot(branchPath) 才能命中。
      canvasPath: normalizeCanvasPath(relative(cwd, join(directory, "canvas.json"))),
      briefMarkdown: branchBriefMarkdown(question, option, creativeDirection, keyDifferences, shotOutline),
    };
  });
}

async function readAlternativeCreationProgress(cwd: string, relativePath: string, opId: string, manifestPath: string) {
  let snapshot: JsonFileSnapshot<AlternativeCreationProgress>;
  try {
    snapshot = await readJsonSnapshot<AlternativeCreationProgress>(cwd, relativePath, "建支进度");
  } catch (error) {
    // ACT: 进度账本损坏不阻塞重建；分支文件本身仍按存在性复用，不会覆盖已产出素材。
    if ((error as { code?: string }).code === "EJSONINVALID") return undefined;
    throw error;
  }
  const value = snapshot.value;
  if (!value || typeof value !== "object" || value.version !== alternativeCreationProgressVersion || value.opId !== opId
    || value.manifestPath !== manifestPath || !Array.isArray(value.branches)) return undefined;
  return value;
}

/** 已有分支记录带真实产出/交付/淘汰/被选择时保留；建支不得覆盖已交付选择。 */
function branchCarriesWork(manifest: AlternativeManifest, branch: AlternativeBranchRecord) {
  return deliveryReadyStatus(branch.status) || branch.status === "eliminated" || branch.status === "suspended"
    || manifest.selection?.branchId === branch.id
    || Boolean(manifest.selectionHistory?.some(item => item.branchId === branch.id))
    || Boolean(branch.outputPath || branch.productionId || branch.review || branch.elimination);
}

function mergeBranchRecord(current: AlternativeBranchRecord, desired: AlternativeBranchRecord): AlternativeBranchRecord {
  // ACT: 身份/位置以本次计划为准；已有状态、交付、淘汰、评审字段全部保留。
  const merged: AlternativeBranchRecord = { ...desired, ...current };
  merged.id = current.id || desired.id;
  merged.directory = current.directory || desired.directory;
  merged.briefPath = current.briefPath || desired.briefPath;
  merged.canvasPath = desired.canvasPath;
  merged.timelinePath = desired.timelinePath;
  // ACT: 本次归属登记成功（desired.ownership=root）必须覆盖清单里的历史 unknown，
  // 否则补登记后清单仍显示待核对；未提供 desired 归属时保留已有状态。
  if (desired.ownership) {
    merged.ownership = desired.ownership;
    if (desired.rootProductionId) merged.rootProductionId = desired.rootProductionId;
    else delete merged.rootProductionId;
  }
  return merged;
}

/** 发布用合并：只补本次方案，保留已有交付/淘汰/选择与制作记录。 */
function mergeAlternativeManifest(input: {
  existing: AlternativeManifest | undefined;
  question: string;
  requirement: string;
  sessionFile?: string;
  review?: AlternativeReviewRecord;
  sourceCanvasPath?: string;
  sourceRevision?: string;
  rootCanvasId?: string;
  desired: AlternativeBranchRecord[];
  at: string;
}): AlternativeManifest {
  const existing = input.existing;
  const desiredPaths = new Set(input.desired.map(branch => branch.canvasPath));
  const desiredIds = new Set(input.desired.map(branch => branch.id));
  const kept = (existing?.branches ?? []).filter(branch =>
    !desiredPaths.has(branch.canvasPath)
    && !(branch.timelinePath && desiredPaths.has(branch.timelinePath))
    && !desiredIds.has(branch.id)
    && branchCarriesWork(existing!, branch));
  const branches: AlternativeBranchRecord[] = [...kept];
  for (const desired of input.desired) {
    const current = existing?.branches.find(branch => branch.canvasPath === desired.canvasPath || (branch.timelinePath && branch.timelinePath === desired.timelinePath));
    branches.push(current ? mergeBranchRecord(current, desired) : desired);
  }
  const base: AlternativeManifest = existing ?? {
    version: 1,
    question: input.question,
    requirement: input.requirement,
    createdAt: input.at,
    updatedAt: input.at,
    branches: [],
    selectionHistory: [],
    status: "pendingBranches",
  };
  const manifest: AlternativeManifest = { ...base, question: input.question, requirement: input.requirement, branches, updatedAt: input.at };
  if (input.sessionFile) manifest.sessionFile = input.sessionFile;
  if (input.review) manifest.review = input.review;
  if (input.sourceCanvasPath) manifest.sourceCanvasPath = input.sourceCanvasPath;
  if (input.sourceRevision) manifest.sourceRevision = input.sourceRevision;
  if (input.rootCanvasId) manifest.rootCanvasId = input.rootCanvasId;
  // ACT: 已 settled 的清单不能被建支降级；其余按分支数维持 pendingBranches/inProgress。
  if (manifest.status !== "settled") manifest.status = manifest.branches.length < alternativeManifestRequiredCount(manifest).min ? "pendingBranches" : "inProgress";
  return manifest;
}

async function publishAlternativeIndexEntry(cwd: string, entry: AlternativesIndexEntry, expectedRevision: string | undefined) {
  const snapshot = await readJsonSnapshot<AlternativesIndexFile>(cwd, alternativesIndexPath, "备选方案索引");
  const value = snapshot.value;
  if (value !== undefined && (!value || typeof value !== "object" || (value.manifests !== undefined && !Array.isArray(value.manifests)))) {
    throw Object.assign(new Error(`备选方案索引（${alternativesIndexPath}）结构无效，已停止发布以避免覆盖`), { status: 500, code: "EALTERNATIVESINDEX" });
  }
  if (snapshot.revision !== expectedRevision) {
    throw staleWorkspaceFileError("备选方案索引已被其他操作修改，本次没有写回，请重试");
  }
  const entries = (value?.manifests ?? [])
    .filter(item => item && typeof item.manifestPath === "string" && typeof item.root === "string")
    .filter(item => item.manifestPath !== entry.manifestPath);
  entries.push(entry);
  return writeJsonFileWithRevision(cwd, alternativesIndexPath, expectedRevision, { version: 1, updatedAt: nowIso(), manifests: entries.slice(-40) });
}

function branchesForCreationPlans(manifest: AlternativeManifest, plans: CreationBranchPlan[]) {
  return plans
    .map(plan => manifest.branches.find(branch => branch.canvasPath === plan.canvasPath))
    .filter((branch): branch is AlternativeBranchRecord => Boolean(branch));
}

/**
 * ACT: 建支归属登记。主稿 productionId 与主画布键都由调用方显式传入（已存在），
 * 禁止从 productions 猜“最新主稿”、禁止用 activeProductionId 兜底；任一分支失败即整体失败，
 * 调用方必须据此阻止 manifest 发布为可执行（不得只 warn 后继续）。
 */
async function registerBranchRoots(cwd: string, sessionFile: string | undefined, mainCanvasPath: string | undefined, rootProductionId: string | undefined, branches: { id: string; canvasPath: string }[]) {
  const failed: string[] = [];
  if (!sessionFile || !mainCanvasPath?.trim() || !rootProductionId?.trim()) return { ok: false, failed: branches.map(branch => branch.id) };
  for (const branch of branches) {
    // 键语义由 productionState.alternativeBranchRootKey 统一（主画布路径 + branchId），与消费侧同源。
    const registered = await registerAlternativeBranchRoot(cwd, sessionFile, { mainCanvasPath, branchId: branch.id, rootProductionId }).catch(() => false);
    if (!registered) failed.push(branch.id);
  }
  return { ok: failed.length === 0, failed };
}

/** 归属登记失败时：把已存在的清单分支标为 unknown（只读/待核对），避免历史已发布清单继续被当成可执行。 */
async function markManifestBranchesOwnershipUnknown(cwd: string, manifestPath: string, branchIds: string[], sessionFile: string | undefined, mainCanvasPath: string | undefined) {
  const snapshot = await readAlternativeManifestSnapshot(cwd, manifestPath).catch(() => undefined);
  if (snapshot?.manifest && Array.isArray(snapshot.manifest.branches)) {
    let changed = false;
    for (const branch of snapshot.manifest.branches) {
      if (!branchIds.includes(branch.id)) continue;
      branch.ownership = "unknown";
      delete branch.rootProductionId;
      changed = true;
    }
    if (changed) {
      snapshot.manifest.updatedAt = nowIso();
      await writeJsonFileWithRevision(cwd, manifestPath, snapshot.revision, snapshot.manifest).catch(error => console.warn("[备选方案] 写入 ownership=unknown 失败：", error));
    }
  }
  // 制作状态侧的付费闸门：unknown 分支禁止付费生成；键与消费侧同为“主画布路径 + branchId”。
  if (sessionFile && mainCanvasPath?.trim()) {
    for (const branchId of branchIds) await markAlternativeBranchOwnershipUnknown(cwd, sessionFile, { mainCanvasPath, branchId }).catch(() => undefined);
  }
}

/**
 * ACT: 按画布/时间轴路径把清单分支解析回 branchId（跨 run/重启恢复用）。
 * 同一路径命中多支视为歧义，调用方不得猜测，应保守置空并标记待核对。
 */
export function alternativeBranchForCanvas(manifest: AlternativeManifest, canvasPath: string | undefined): { branchId?: string; rootProductionId?: string; ambiguous: boolean } | undefined {
  const needle = canvasPath?.trim() ? normalizeCanvasPath(canvasPath) : "";
  if (!needle) return undefined;
  const matches = manifest.branches.filter(branch =>
    (branch.canvasPath && normalizeCanvasPath(branch.canvasPath) === needle)
    || (branch.timelinePath && normalizeCanvasPath(branch.timelinePath) === needle));
  if (!matches.length) return undefined;
  if (matches.length > 1) return { ambiguous: true };
  const branch = matches[0]!;
  return {
    branchId: branch.id,
    ambiguous: false,
    ...(branch.rootProductionId ? { rootProductionId: branch.rootProductionId } : {}),
  };
}

/**
 * ACT: 切支/使用分支前确定归属。新清单靠建支登记；历史清单按制作记录 rootProductionId 判断，
 * 能证明已归属主稿就幂等补登记，否则标 unknown（只读/待核对，付费生成入口由 productionState 闸门拒绝）。
 */
async function resolveBranchOwnershipForUse(cwd: string, sessionFile: string | undefined, manifest: AlternativeManifest, branch: AlternativeBranchRecord): Promise<{ ownership: "root" | "unknown"; rootProductionId?: string }> {
  const declaredCanvasPath = manifest.rootCanvasId ?? manifest.sourceCanvasPath;
  const declareUnknown = async (mainCanvasPath: string | undefined) => {
    if (sessionFile && mainCanvasPath?.trim()) await markAlternativeBranchOwnershipUnknown(cwd, sessionFile, { mainCanvasPath, branchId: branch.id }).catch(() => undefined);
    return { ownership: "unknown" as const };
  };
  const register = async (mainCanvasPath: string, rootProductionId: string) => sessionFile
    ? registerAlternativeBranchRoot(cwd, sessionFile, { mainCanvasPath, branchId: branch.id, rootProductionId }).catch(() => false)
    : false;
  // 1) 清单已登记明确主稿：幂等补登记（制作状态映射可能被清理/迁移）。
  if (branch.ownership === "root" && branch.rootProductionId) {
    if (!declaredCanvasPath?.trim()) return { ownership: "root", rootProductionId: branch.rootProductionId };
    return await register(declaredCanvasPath, branch.rootProductionId)
      ? { ownership: "root", rootProductionId: branch.rootProductionId }
      : declareUnknown(declaredCanvasPath);
  }
  // 2) 历史分支：只有制作记录的 rootProductionId 指向另一份主稿时才证明归属。
  const state = sessionFile ? await readProductionState(cwd, sessionFile).catch(() => undefined) : undefined;
  const records = productionRecordsForBranch(state, branch.id);
  const record = records.find(item => item.status !== "archived") ?? records[0];
  const mainCanvasPath = declaredCanvasPath ?? record?.canvasId;
  if (record?.rootProductionId && record.rootProductionId !== record.productionId && mainCanvasPath?.trim()) {
    return await register(mainCanvasPath, record.rootProductionId)
      ? { ownership: "root", rootProductionId: record.rootProductionId }
      : declareUnknown(mainCanvasPath);
  }
  // 3) 无证据：unknown。
  return declareUnknown(mainCanvasPath);
}

/** 归属登记成功后把 root/rootProductionId 写回清单（重试/恢复补登记时也要落盘，避免只存在内存）。 */
async function persistBranchOwnership(cwd: string, manifestPath: string, branchIds: string[], rootProductionId: string) {
  const snapshot = await readAlternativeManifestSnapshot(cwd, manifestPath).catch(() => undefined);
  if (!snapshot?.manifest || !Array.isArray(snapshot.manifest.branches)) return;
  let changed = false;
  for (const branch of snapshot.manifest.branches) {
    if (!branchIds.includes(branch.id)) continue;
    if (branch.ownership === "root" && branch.rootProductionId === rootProductionId) continue;
    branch.ownership = "root";
    branch.rootProductionId = rootProductionId;
    changed = true;
  }
  if (!changed) return;
  snapshot.manifest.updatedAt = nowIso();
  await writeJsonFileWithRevision(cwd, manifestPath, snapshot.revision, snapshot.manifest).catch(error => console.warn("[备选方案] 写入分支归属失败：", error));
}

function branchOwnershipPendingError(branchIds: string[], manifestPath: string) {
  return Object.assign(new Error(`备选分支归属登记失败（${branchIds.join("、")}）：清单未发布为可执行，分支文件保留。请重试同一建支调用完成补登记（同一建支 opId 可恢复），或核对后用新分支表达新意图。`), {
    status: 409,
    code: "ALTERNATIVE_BRANCH_OWNERSHIP_PENDING",
    data: { branchIds, manifestPath },
  });
}

/**
 * 为开放式问题建立 3 个隔离分支：每个分支在 timeline/canvases.json 中登记一条**真实的**时间轴条目
 * （画布键 = 分支目录内的合成画布路径），源时间轴深拷贝进分支条目。
 * ACT: 不再复制画布文件充当 timeline.json，也不再只改内存路径；否则导出按画布键找不到快照。
 * clip 的 assetRef 仍指向源画布真实资产，来源身份恢复与共享资产复用保持有效。
 *
 * 时间轴文档只读一次字节（解析 + sha256），只有 ENOENT 当空文档；损坏/读失败停止且零覆盖。
 * 写回走工作区文件锁 + expectedRevision 比较；manifest/index 最后发布，失败不报告“可用”。
 * 稳定 opId 进度账本让重试只补缺项，不覆盖已有分支画布/时间轴条目/已交付选择。
 */
export async function createAlternativeBranches(
  cwd: string,
  question: string,
  options: AlternativeOption[],
  sourceCanvasPath?: string,
  // ACT: 调用方必须显式传入已存在的 rootProductionId 与主画布键；禁止从 records 猜最新主稿、禁止 activeProductionId 兜底。
  extra: { root?: string; manifestPath?: string; review?: AlternativeReviewRecord; sessionFile?: string; rootProductionId?: string; rootCanvasId?: string; requirement?: string } = {},
) {
  // ACT: createAlternatives 工具的服务端唯一落库入口；非开放式创作歧义不得建支。
  assertCreativeAmbiguity({ question });
  if (extra.requirement !== undefined) {
    const rule = alternativeOptionCountRule(extra.requirement);
    if (!rule.authorized) throw new Error("用户没有明确要求多个备选方案/版本并授权全部真实制作，不能建立备选分支");
    if (options.length < rule.min || options.length > rule.max) {
      throw new Error(rule.exact
        ? `开放式问题必须给出恰好 ${rule.min} 个方案（按用户最新授权）`
        : `开放式问题需要 2–${rule.max} 个方案（按用户授权上限），当前 ${options.length} 个`);
    }
  } else if (options.length < 2 || options.length > defaultMultipleOutputLimit) {
    throw new Error(`开放式问题至少要给出 2 个方案，且不超过 ${defaultMultipleOutputLimit} 个`);
  }
  const rootProductionId = extra.rootProductionId?.trim();
  const rootCanvasId = extra.rootCanvasId?.trim();
  if (!rootProductionId || !rootCanvasId) {
    throw Object.assign(new Error("建支缺少显式主稿归属（rootProductionId/主画布）；已拒绝建支，未写任何可执行清单。请按会话主制作记录重试。"), {
      status: 409,
      code: "ALTERNATIVE_BRANCH_ROOT_REQUIRED",
    });
  }
  const requestedManifestPath = extra.manifestPath ? workspaceRelative(cwd, extra.manifestPath) : undefined;
  return withAlternativesLock(cwd, async () => {
    // 1) 基线快照：时间轴文档一次读取；manifest/index 也取 revision，锁内发布前比对。
    const timelineBaseline = await readTimelineDocumentSnapshot(cwd);
    // ACT：未显式给 manifestPath/root 时按稳定请求摘要派生目录，重试命中同一清单/progress，不产生第二份清单。
    const stable = requestedManifestPath || extra.root ? undefined : stableManifestRoot(cwd, {
      question,
      ...(sourceCanvasPath ? { sourceCanvasPath } : {}),
      rootProductionId,
      ...(rootCanvasId ? { rootCanvasId } : {}),
      ...(extra.sessionFile ? { sessionFile: extra.sessionFile } : {}),
      options,
    });
    const root = extra.root ?? (requestedManifestPath ? resolve(cwd, dirname(requestedManifestPath)) : stable!.root);
    const manifestPath = requestedManifestPath ?? workspaceRelative(cwd, join(root, "manifest.json"));
    // ACT：派生路径重试时同样先读基线（同一清单已存在则按 revision 合并/复用），不能靠排他创建另起一份。
    const manifestBaseline = await readAlternativeManifestSnapshot(cwd, manifestPath);
    const indexBaseline = await readJsonSnapshot<AlternativesIndexFile>(cwd, alternativesIndexPath, "备选方案索引");
    if (indexBaseline.value !== undefined) {
      const value = indexBaseline.value;
      if (!value || typeof value !== "object" || (value.manifests !== undefined && !Array.isArray(value.manifests))) {
        throw Object.assign(new Error(`备选方案索引（${alternativesIndexPath}）结构无效，已停止建支以避免覆盖`), { status: 500, code: "EALTERNATIVESINDEX" });
      }
    }
    const existing = manifestBaseline?.manifest;
    const plans = buildCreationBranchPlans(cwd, root, question, options);
    const opId = alternativeCreationOpId(manifestPath, question, options);
    const progressPath = alternativeCreationProgressPath(manifestPath, opId);
    const progress: AlternativeCreationProgress = await readAlternativeCreationProgress(cwd, progressPath, opId, manifestPath) ?? {
      version: alternativeCreationProgressVersion,
      opId,
      manifestPath,
      question,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      branches: [],
      ...(timelineBaseline.revision ? { timelineRevision: timelineBaseline.revision } : {}),
    };
    // 同一建支已完整发布：直接回读，不重复写、不覆盖后续选择/交付。
    if (progress.manifestPublished && progress.indexPublished) {
      const published = await readAlternativeManifestSnapshot(cwd, manifestPath).catch(() => undefined);
      const manifestReady = Boolean(published?.manifest) && plans.every(plan => published!.manifest!.branches.some(branch => branch.canvasPath === plan.canvasPath));
      const indexSnapshot = await readJsonSnapshot<AlternativesIndexFile>(cwd, alternativesIndexPath, "备选方案索引").catch(() => undefined);
      const indexReady = indexSnapshot?.value?.manifests?.some(item => item?.manifestPath === manifestPath) === true;
      if (manifestReady && indexReady) {
        // ACT: 已发布清单的重试/恢复同样要先补登记归属；失败则标 unknown 并返回待核对，不静默 warn。
        const registration = await registerBranchRoots(cwd, published!.manifest!.sessionFile ?? extra.sessionFile, rootCanvasId, rootProductionId, plans.map(plan => ({ id: plan.option.id, canvasPath: plan.canvasPath })));
        if (!registration.ok) {
          await markManifestBranchesOwnershipUnknown(cwd, manifestPath, registration.failed, published!.manifest!.sessionFile ?? extra.sessionFile, rootCanvasId);
          throw branchOwnershipPendingError(registration.failed, manifestPath);
        }
        await persistBranchOwnership(cwd, manifestPath, plans.map(plan => plan.option.id), rootProductionId);
        const refreshed = await readAlternativeManifestSnapshot(cwd, manifestPath).catch(() => undefined);
        return {
          root: resolve(cwd, dirname(manifestPath)),
          manifestPath,
          manifest: refreshed?.manifest ?? published!.manifest!,
          branches: branchesForCreationPlans(refreshed?.manifest ?? published!.manifest!, plans),
          opId,
        };
      }
      // 清单/索引被删除或替换：只补缺的那一步，不能报告“可用”。
      if (!manifestReady) {
        progress.manifestPublished = false;
        delete progress.manifestRevision;
      }
      if (!indexReady) progress.indexPublished = false;
    }
    await mkdir(root, { recursive: true });
    // 分步 1/4：分支简报 + 分支画布（已存在则复用，不覆盖已产出素材）。
    for (const plan of plans) {
      let record = progress.branches.find(branch => branch.canvasPath === plan.canvasPath);
      if (!record) {
        record = { id: plan.option.id, directory: plan.directoryRelative, briefPath: plan.briefRelative, canvasPath: plan.canvasPath };
        progress.branches.push(record);
      }
      await mkdir(plan.directory, { recursive: true });
      const briefExisting = await readOptionalWorkspaceBytes(cwd, plan.briefRelative);
      if (briefExisting === undefined) await writeAtomic(plan.briefPath, plan.briefMarkdown, { mode: 0o600 });
      else record.briefReused = true;
      const canvas = await ensureBranchCanvas(cwd, sourceCanvasPath, plan.canvasPath);
      record.canvasRevision = canvas.revision;
      record.canvasReused = canvas.reused;
    }
    progress.branchesPublished = true;
    progress.updatedAt = nowIso();
    await writeJsonFile(cwd, progressPath, progress);
    // 分步 2/4：时间轴条目。已有条目与其他画布条目原样保留，只补本批分支缺的键。
    const document = timelineBaseline.document;
    const sourceKey = sourceCanvasPath ? canvasTimelineKey(document, sourceCanvasPath) : undefined;
    const sourceTimeline = sourceKey ? document.timelines[sourceKey] : undefined;
    const sourceRevision = timelineBaseline.revision;
    let timelineChanged = false;
    for (const plan of plans) {
      const record = progress.branches.find(branch => branch.canvasPath === plan.canvasPath)!;
      if (Object.hasOwn(document.timelines, plan.canvasPath)) {
        record.timelineEntry = true;
        continue;
      }
      document.timelines[plan.canvasPath] = sourceTimeline !== undefined
        ? rebindTimelineToBranch(sourceTimeline, sourceCanvasPath!, plan.canvasPath)
        : JSON.parse(JSON.stringify(createEmptyTimeline())) as unknown;
      record.timelineEntry = true;
      timelineChanged = true;
    }
    const at = nowIso();
    const desiredBranches: AlternativeBranchRecord[] = plans.map(plan => ({
      id: plan.option.id,
      title: plan.option.title,
      brief: plan.option.brief,
      creativeDirection: plan.creativeDirection,
      keyDifferences: plan.keyDifferences,
      shotOutline: plan.shotOutline,
      directory: plan.directoryRelative,
      briefPath: plan.briefRelative,
      canvasPath: plan.canvasPath,
      timelinePath: plan.canvasPath,
      status: "pending",
      updatedAt: at,
      ...(sourceCanvasPath ? { sourceCanvasPath } : {}),
      ...(sourceRevision ? { sourceRevision } : {}),
      // ACT: 归属在发布前登记成功后才写 root（发布时若失败本文件不会落盘）。
      ownership: "root" as const,
      rootProductionId: rootProductionId,
    }));
    // ACT: 归属登记必须发生在 manifest 发布为“可执行/可付费分支”之前；任一分支失败 -> 不发布可执行清单。
    const registration = await registerBranchRoots(cwd, (existing?.sessionFile ?? extra.sessionFile), rootCanvasId, rootProductionId, plans.map(plan => ({ id: plan.option.id, canvasPath: plan.canvasPath })));
    if (!registration.ok) {
      await markManifestBranchesOwnershipUnknown(cwd, manifestPath, registration.failed, existing?.sessionFile ?? extra.sessionFile, rootCanvasId);
      throw branchOwnershipPendingError(registration.failed, manifestPath);
    }
    const needManifest = !progress.manifestPublished;
    const needIndex = !progress.indexPublished;
    let publishedManifest: AlternativeManifest | undefined;
    if (timelineChanged || needManifest || needIndex) {
      const lockPaths: string[] = [];
      if (timelineChanged) {
        const timelineAbsolute = await absoluteWorkspacePath(cwd, canvasTimelineDocumentPath);
        await mkdir(dirname(timelineAbsolute), { recursive: true });
        lockPaths.push(timelineAbsolute);
      }
      if (needManifest) {
        const manifestAbsolute = await absoluteWorkspacePath(cwd, manifestPath);
        await mkdir(dirname(manifestAbsolute), { recursive: true });
        lockPaths.push(manifestAbsolute);
      }
      if (needIndex) {
        const indexAbsolute = await absoluteWorkspacePath(cwd, alternativesIndexPath);
        await mkdir(dirname(indexAbsolute), { recursive: true });
        lockPaths.push(indexAbsolute);
      }
      const release = lockWorkspaceFiles(lockPaths);
      try {
        if (timelineChanged) {
          progress.timelineRevision = await writeTimelineDocumentWithRevision(cwd, timelineBaseline.revision, document);
          progress.timelinePublished = true;
          progress.updatedAt = nowIso();
          await writeJsonFile(cwd, progressPath, progress);
        }
        if (needManifest) {
          // 锁内重读并与基线 revision 比较：期间被用户/其他窗口改写的清单不覆盖。
          const currentManifest = await readAlternativeManifestSnapshot(cwd, manifestPath);
          if (currentManifest.revision !== manifestBaseline?.revision) {
            throw staleWorkspaceFileError(`备选方案清单已被其他操作修改，本次建支没有发布清单（原文件与草稿保留），请重试`);
          }
          const merged = mergeAlternativeManifest({
            existing: currentManifest.manifest ?? existing,
            question,
            requirement: extra.review?.requirement ?? "",
            ...(extra.sessionFile ? { sessionFile: extra.sessionFile } : {}),
            ...(extra.review ? { review: extra.review } : {}),
            ...(sourceCanvasPath ? { sourceCanvasPath } : {}),
            ...(sourceRevision ? { sourceRevision } : {}),
            rootCanvasId,
            desired: desiredBranches,
            at,
          });
          progress.manifestRevision = await writeJsonFileWithRevision(cwd, manifestPath, manifestBaseline?.revision, merged);
          progress.manifestPublished = true;
          publishedManifest = merged;
          progress.updatedAt = nowIso();
          await writeJsonFile(cwd, progressPath, progress);
        } else {
          publishedManifest = (await readAlternativeManifestSnapshot(cwd, manifestPath)).manifest;
        }
        if (needIndex) {
          await publishAlternativeIndexEntry(cwd, {
            root: workspaceRelative(cwd, root),
            manifestPath,
            createdAt: publishedManifest?.createdAt ?? at,
          }, indexBaseline.revision);
          progress.indexPublished = true;
          progress.updatedAt = nowIso();
          await writeJsonFile(cwd, progressPath, progress);
        }
      } finally { release(); }
    } else {
      publishedManifest = (await readAlternativeManifestSnapshot(cwd, manifestPath)).manifest;
    }
    if (!publishedManifest) {
      throw Object.assign(new Error(`备选方案清单未能发布：${manifestPath}`), { status: 500, code: "EALTERNATIVEMANIFEST" });
    }
    // 归属登记已在本函数发布前完成（见上）；这里不再二次登记/告警，避免“发布后才发现没归属”。
    return {
      root: resolve(cwd, dirname(manifestPath)),
      manifestPath,
      manifest: publishedManifest,
      branches: branchesForCreationPlans(publishedManifest, plans),
      opId,
    };
  });
}

/** 校验切支目标画布：必须能读取并解析；缺失/损坏都拒绝，绝不能切到不可加载的画布。 */
async function assertSwitchableBranchCanvas(cwd: string, canvasPath: string) {
  let bytes: Buffer | undefined;
  try {
    bytes = await readOptionalWorkspaceBytes(cwd, canvasPath);
  } catch (error) {
    throw Object.assign(new Error(`目标画布 ${canvasPath} 读取失败：${error instanceof Error ? error.message : String(error)}`), { status: 409, code: "ECANVASUNREADABLE", actualCanvasPath: canvasPath });
  }
  if (!bytes) throw Object.assign(new Error(`目标画布 ${canvasPath} 不存在，拒绝切换`), { status: 409, code: "ECANVASMISSING", actualCanvasPath: canvasPath });
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(bytes));
  } catch (error) {
    throw Object.assign(new Error(`目标画布 ${canvasPath} 已损坏（JSON 无法解析），拒绝切换：${error instanceof Error ? error.message : String(error)}`), { status: 409, code: "ECANVASINVALID", actualCanvasPath: canvasPath });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { easyvideogenCanvas?: unknown }).easyvideogenCanvas !== true) {
    throw Object.assign(new Error(`目标画布 ${canvasPath} 不是有效画布（缺少 easyvideogenCanvas 标记），拒绝切换`), { status: 409, code: "ECANVASINVALID", actualCanvasPath: canvasPath });
  }
  return sha256Bytes(bytes);
}

/**
 * 切支：先验证目标（manifest/branch 存在、权限范围、画布可加载、时间轴键可补），
 * 再在同一把工作区文件锁里按 CAS 补时间轴条目并写 manifest（activeBranchId/activeBranch）。
 * ACT: 持久提交失败时抛带 actualCanvasPath/reconcileRequired 的错误，调用方不得当成“已切换”继续写。
 */
export async function switchAlternativeBranch(cwd: string, input: {
  manifestPath?: string;
  sessionFile?: string;
  branchId: string;
  allowedCanvasPaths?: string[];
}): Promise<{ branchId: string; canvasPath: string; timelinePath: string; manifestPath: string }> {
  return withAlternativesLock(cwd, async () => {
    const state = input.manifestPath
      ? await readAlternativeManifest(cwd, input.manifestPath)
      : await readLatestAlternativeManifest(cwd, input.sessionFile ? { sessionFile: input.sessionFile } : {});
    if (!state) throw Object.assign(new Error("当前没有可切换的备选方案清单"), { status: 404, code: "ALTERNATIVE_MANIFEST_MISSING" });
    const branch = state.manifest.branches.find(item => item.id === input.branchId);
    if (!branch) throw Object.assign(new Error(`方案分支不存在：${input.branchId}`), { status: 404, code: "ALTERNATIVE_BRANCH_MISSING" });
    // ACT: 显式清单路径也必须属于调用方会话，避免低层调用拿别会话清单切支/写归属。
    if (input.sessionFile && state.manifest.sessionFile !== input.sessionFile) {
      throw Object.assign(new Error("备选方案清单不属于该会话，拒绝切换"), { status: 403, code: "ALTERNATIVE_MANIFEST_SESSION_MISMATCH" });
    }
    const canvasPath = normalizeCanvasPath(branch.canvasPath || branch.timelinePath || "");
    if (!canvasPath) throw Object.assign(new Error(`分支 ${input.branchId} 缺少独立画布/时间轴身份，拒绝切换`), { status: 400, code: "ALTERNATIVE_BRANCH_CANVAS_MISSING" });
    const timelinePath = normalizeCanvasPath(branch.timelinePath || canvasPath);
    // 1) 权限范围：普通子任务只能切到获准的目标；提供空数组表示一律不允许。
    if (input.allowedCanvasPaths !== undefined) {
      const allowed = new Set(input.allowedCanvasPaths.map(path => normalizeCanvasPath(workspaceRelative(cwd, path))));
      if (!allowed.has(canvasPath)) {
        throw Object.assign(new Error(`目标画布 ${canvasPath} 不在本次允许范围内，拒绝切换`), { status: 403, code: "CANVAS_FORBIDDEN", actualCanvasPath: canvasPath });
      }
    }
    // 2) 目标画布必须能读取并解析（损坏/缺失拒绝）；3) 时间轴文档损坏也直接停止，不能从空文档继续。
    // ACT: 以上校验全部通过后才允许产生归属登记/制作记录等持久副作用。
    const canvasRevision = await assertSwitchableBranchCanvas(cwd, canvasPath);
    const timelineBaseline = await readTimelineDocumentSnapshot(cwd);
    const manifestBaseline = await readAlternativeManifestSnapshot(cwd, state.manifestPath);
    // ACT: 切支是“使用该分支”的入口：校验通过后确定归属并落盘 unknown/root；
    // unknown 分支后续付费生成由 productionState 闸门拒绝。
    const ownership = await resolveBranchOwnershipForUse(cwd, input.sessionFile ?? state.manifest.sessionFile, state.manifest, branch);
    const document = timelineBaseline.document;
    let timelineEntryCreated = false;
    if (!Object.hasOwn(document.timelines, timelinePath)) {
      // ACT: 缺条目时按分支身份补空时间轴条目（条目键是画布路径，不能借用别支/主时间轴）。
      document.timelines[timelinePath] = JSON.parse(JSON.stringify(createEmptyTimeline())) as unknown;
      timelineEntryCreated = true;
    }
    const switchedAt = nowIso();
    let timelineWritten = false;
    let manifestWritten = false;
    const timelineAbsolute = await absoluteWorkspacePath(cwd, canvasTimelineDocumentPath);
    const manifestAbsolute = await absoluteWorkspacePath(cwd, state.manifestPath);
    if (timelineEntryCreated) await mkdir(dirname(timelineAbsolute), { recursive: true });
    try {
      const release = lockWorkspaceFiles([...(timelineEntryCreated ? [timelineAbsolute] : []), manifestAbsolute]);
      try {
        if (timelineEntryCreated) {
          await writeTimelineDocumentWithRevision(cwd, timelineBaseline.revision, document);
          timelineWritten = true;
        }
        // 锁内重读 manifest 并比对 revision：并发写入的选择/交付不能被覆盖。
        const current = await readAlternativeManifestSnapshot(cwd, state.manifestPath);
        if (current.revision !== manifestBaseline.revision) {
          throw staleWorkspaceFileError("备选方案清单已被其他操作修改，本次切换没有提交（未标记 active），请重试");
        }
        const next = current.manifest ?? state.manifest;
        const previousBranchId = next.activeBranchId;
        next.activeBranchId = branch.id;
        next.activeBranch = {
          branchId: branch.id,
          canvasPath,
          timelinePath,
          switchedAt,
          ...(previousBranchId && previousBranchId !== branch.id ? { previousBranchId } : {}),
          ...(timelineEntryCreated ? { timelineEntryCreated: true } : {}),
        };
        const target = next.branches.find(item => item.id === branch.id);
        if (target) {
          if (target.status === "pending") target.status = "active";
          // ACT: 归属状态与切支同一份原子写落盘（unknown 只读/待核对，root 才可付费生成）。
          target.ownership = ownership.ownership;
          if (ownership.rootProductionId) target.rootProductionId = ownership.rootProductionId;
          else delete target.rootProductionId;
          target.updatedAt = switchedAt;
        }
        next.updatedAt = switchedAt;
        await writeJsonFileWithRevision(cwd, state.manifestPath, manifestBaseline.revision, next);
        manifestWritten = true;
      } finally { release(); }
    } catch (error) {
      // 校验阶段（画布不合法/范围外）的错误在上面直接抛出，调用方已明确知道“没有切换”。
      if (!timelineWritten && !manifestWritten) throw error;
      const cause = error as { status?: number; code?: string };
      throw Object.assign(
        new Error(`切换分支未完成：${error instanceof Error ? error.message : String(error)}；实际目标画布 ${canvasPath}${canvasRevision ? `（${canvasRevision.slice(0, 12)}）` : ""}，请核对后继续`),
        {
          code: "ALTERNATIVE_SWITCH_RECONCILE_REQUIRED",
          ...(typeof cause.status === "number" ? { status: cause.status } : { status: 500 }),
          actualCanvasPath: canvasPath,
          reconcileRequired: true,
          cause,
        },
      );
    }
    return { branchId: branch.id, canvasPath, timelinePath, manifestPath: state.manifestPath };
  });
}

function deliveryReadyStatus(status: string | undefined) {
  return status === "passed" || status === "deliveredWithGaps" || status === "delivered";
}

/** 可参与“备选方案交付结算”的终态：真实出片并通过/带差距交付，或因质量失败且证据齐全被淘汰。 */
export function isAlternativeBranchTerminal(branch: { status: AlternativeBranchStatus }) {
  return deliveryReadyStatus(branch.status) || branch.status === "eliminated";
}

/** 本轮不再主动驱动的分支：终态或外部故障挂起（挂起不能冒充完成，也不能被淘汰）。 */
export function isAlternativeBranchFinished(branch: { status: AlternativeBranchStatus }) {
  return isAlternativeBranchTerminal(branch) || branch.status === "suspended";
}

/** 已真实交付（通过独立验收或正式按差距交付）的分支；全淘汰时不能据此宣告“备选方案完成”。 */
export function isAlternativeBranchDelivered(branch: { status: AlternativeBranchStatus }) {
  return deliveryReadyStatus(branch.status);
}

/** settled 的硬条件之一：至少一支已真实交付；其余支只能是已交付或证据齐全的淘汰。 */
export function hasDeliverableAlternative(manifest: { branches: { status: AlternativeBranchStatus }[] }) {
  return manifest.branches.some(isAlternativeBranchDelivered);
}

const noDeliverableGap = "noDeliverableAlternative：所有方案均因质量不合格被淘汰，没有可交付备选方案；方案记录、成片、验收报告与淘汰证据全部保留，不伪造交付。";

/** 结算阻塞原因：仅在 3 支全部终态但没有可交付方案时给出，供自动续轮/收尾明确未完成。 */
export function alternativeBlockingGaps(manifest: AlternativeManifest) {
  const obligated = alternativeObligatedBranches(manifest);
  if (manifest.branches.length >= alternativeManifestRequiredCount(manifest).min && obligated.every(isAlternativeBranchTerminal) && !obligated.some(isAlternativeBranchDelivered)) {
    return [noDeliverableGap];
  }
  return undefined;
}

function branchStatusFromRecord(record: ProductionRecord | undefined): AlternativeBranchStatus | undefined {
  const deliveryStatus = deliveryStatusOfRecord(record);
  if (deliveryStatus === "cannotDeliverPlayable") return "suspended";
  const evidence = record ? deliveredEvidence(record) : undefined;
  if (evidence) return evidence.status;
  return undefined;
}

/** 已交付记录的评审必须指向交付版本（final.bestVersion/outputPath），不能被后续失败导出顶替。 */
function deliveredReviewedExport(record: ProductionRecord | undefined) {
  const final = record?.final;
  if (!record || !final) return undefined;
  const version = (final.bestVersion !== undefined ? record.exports.find(item => item.version === final.bestVersion) : undefined)
    ?? record.exports.find(item => item.outputPath === final.outputPath);
  return version?.review ? version : undefined;
}

function reviewFromRecord(record: ProductionRecord | undefined): AlternativeBranchReview | undefined {
  const reviewed = deliveredReviewedExport(record) ?? bestReviewedExport(record);
  if (!reviewed?.review) return undefined;
  const reportPath = record?.final?.deliverables?.finalReviewPath ?? reviewed.review.reportPath;
  return projectBranchReview({
    pass: reviewed.review.pass,
    ...(reviewed.review.score !== undefined ? { score: reviewed.review.score } : {}),
    ...(reviewed.review.deliveryStatus ? { deliveryStatus: reviewed.review.deliveryStatus } : {}),
    summary: reviewed.review.summary,
    rounds: record?.final?.rounds ?? reviewed.review.round,
    defects: reviewed.review.defects.length,
    evidenceDir: reviewed.review.evidenceDir,
    ...(reportPath ? { reportPath } : {}),
    ...(reviewed.review.reportSha256 ? { reportSha256: reviewed.review.reportSha256 } : {}),
  });
}

/**
 * ACT: 分支改选/结算复用的成片验收结论必须精确绑定分支、制作、导出任务与输出路径，
 * 并按制作交付同一套「内容 hash + 证据清单 + 报告 sha256」复核。
 * 身份缺失、同路径换文件、报告/证据被改、评审版本不符都按 fail-closed 返回原因，不回退到其他已评审版本。
 */
async function verifyBranchExportReviewBinding(cwd: string, record: ProductionRecord, branch: AlternativeBranchRecord, version: ProductionExportVersion): Promise<{ ok: boolean; reason: string }> {
  const review = version.review;
  if (!review) return { ok: false, reason: `导出版本 ${version.outputPath} 没有独立成片验收结论` };
  if (version.staleAt || version.status === "stale") return { ok: false, reason: `导出版本 ${version.outputPath} 已失效（${version.staleReason ?? "stale"}），不能按旧报告改选` };
  if (version.branchId && version.branchId !== branch.id) return { ok: false, reason: `导出版本归属分支 ${version.branchId} 与目标分支 ${branch.id} 不一致` };
  if (!version.exportTaskId) return { ok: false, reason: `导出版本 ${version.outputPath} 缺少 exportTaskId，无法核对验收结论绑定` };
  if (!review.exportTaskId) return { ok: false, reason: `验收结论缺少 exportTaskId（${version.outputPath}），无法证明它属于本次导出` };
  if (review.exportTaskId !== version.exportTaskId) return { ok: false, reason: `验收结论绑定的导出任务 ${review.exportTaskId} 与导出版本 ${version.exportTaskId} 不一致` };
  if (!reviewedExportDeliveryStatus(review)) return { ok: false, reason: `导出版本验收交付状态不可交付（${projectedDeliveryStatus(review) ?? "unknown"}）` };
  if (!review.contentHash) return { ok: false, reason: "验收结论缺少成片内容 hash，无法核对实际文件" };
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/^\.?\//, "");
  const expectedEvidenceDir = finalReviewEvidenceDir({
    productionId: record.productionId,
    branchId: branch.id,
    exportTaskId: version.exportTaskId,
    version: version.version,
    outputPath: version.outputPath,
    timelineRevision: version.timelineRevision,
  });
  if (!review.evidenceDir || normalize(review.evidenceDir) !== normalize(expectedEvidenceDir)) {
    return { ok: false, reason: `验收证据目录 ${review.evidenceDir ?? "缺失"} 不属于该分支该导出版本（应为 ${expectedEvidenceDir}）` };
  }
  // 证据目录算法不含 branchId；再从证据清单绑定里核对制作/分支/版本，防止复用另一分支/另一制作的报告。
  if (!review.evidenceManifestPath) return { ok: false, reason: "验收结论缺少证据清单，无法核对制作/分支归属" };
  const evidenceManifest = await readJsonFile<{ binding?: Record<string, unknown> }>(cwd, review.evidenceManifestPath);
  const binding = evidenceManifest?.binding;
  if (!binding || typeof binding !== "object") return { ok: false, reason: `验收证据清单缺失或结构无效：${review.evidenceManifestPath}` };
  if (binding.productionId !== record.productionId) {
    return { ok: false, reason: `验收证据归属制作 ${String(binding.productionId ?? "缺失")} 与制作记录 ${record.productionId} 不一致` };
  }
  if (binding.branchId !== branch.id) {
    return { ok: false, reason: `验收证据归属分支 ${String(binding.branchId ?? "缺失")} 与目标分支 ${branch.id} 不一致` };
  }
  if (binding.version !== version.version) {
    return { ok: false, reason: `验收证据绑定的导出版本 ${String(binding.version ?? "缺失")} 与第 ${version.version} 版不一致` };
  }
  if (typeof binding.outputPath !== "string" || normalize(binding.outputPath) !== normalize(version.outputPath)) {
    return { ok: false, reason: `验收证据绑定的输出路径 ${String(binding.outputPath ?? "缺失")} 与 ${version.outputPath} 不一致` };
  }
  if (binding.timelineRevision !== version.timelineRevision) {
    return { ok: false, reason: `验收证据绑定的源 revision ${String(binding.timelineRevision ?? "缺失")} 与 ${version.timelineRevision} 不一致` };
  }
  if (binding.exportTaskId !== version.exportTaskId) {
    return { ok: false, reason: `验收证据绑定的导出任务 ${String(binding.exportTaskId ?? "缺失")} 与 ${version.exportTaskId} 不一致` };
  }
  const actual = await finalContentHash(cwd, version.outputPath, version.timelineRevision).catch(() => undefined);
  if (!actual) return { ok: false, reason: `成片文件缺失/不可读：${version.outputPath}` };
  if (actual.contentHash !== review.contentHash) {
    return { ok: false, reason: `成片文件内容已变化（验收时 ${review.contentHash.slice(0, 16)}，当前 ${actual.contentHash.slice(0, 16)}），旧验收结论失效` };
  }
  try {
    await verifyStoredFinalReview(cwd, review);
  } catch (error) {
    return { ok: false, reason: `成片验收证据/报告复核失败：${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, reason: "" };
}

/** 逐支交付前置校验：真实成片（存在 + ffprobe）+ 独立成片验收记录，或“因质量失败被淘汰且证据齐全”。 */
async function branchDeliveryReadiness(cwd: string, manifest: AlternativeManifest, branch: AlternativeBranchRecord): Promise<{ ok: boolean; reason: string }> {
  if (branch.status === "eliminated") {
    if (!branch.elimination?.reason?.trim() || !branch.elimination.evidence?.length) return { ok: false, reason: "淘汰缺少可复核原因/证据" };
    for (const evidencePath of branch.elimination.evidence) {
      const info = await stat((await resolveWorkspacePath(cwd, evidencePath)).path).catch(() => undefined);
      if (!info?.isFile()) return { ok: false, reason: `淘汰证据不存在：${evidencePath}` };
    }
    // ACT: 淘汰分支在历史制作记录里曾通过/交付过时，淘汰无效；已通过成片必须保留，不能按淘汰结算。
    const delivered = await readBranchDeliveredRecord(cwd, manifest, branch.id);
    if (delivered) return { ok: false, reason: `该分支历史上有已通过/已交付成片（${delivered.outputPath || delivered.deliveryStatus}），不能按淘汰结算` };
    // ACT: settled 前重新核对淘汰依据确实来自该支 production（真实导出 + 独立验收失败 + 证据绑定），防止手改清单冒充淘汰。
    const record = await readBranchProductionRecord(cwd, manifest, branch.id);
    if (!record) return { ok: false, reason: "淘汰分支缺少制作记录，无法核对真实导出/验收" };
    try {
      assertRecordQualityFailure(record);
      await validateEliminationEvidence(cwd, record, branch.elimination.evidence);
    } catch (error) {
      return { ok: false, reason: `淘汰依据不可复核：${error instanceof Error ? error.message : String(error)}` };
    }
    return { ok: true, reason: "" };
  }
  if (!deliveryReadyStatus(branch.status)) return { ok: false, reason: `分支尚未进入交付终态（${alternativeBranchStatusLabel(branch.status)}）` };
  if (!branch.outputPath) return { ok: false, reason: "缺少真实成片路径" };
  if (!branch.review) return { ok: false, reason: "缺少独立成片验收记录" };
  const reviewDeliveryStatus = projectedDeliveryStatus(branch.review);
  if (!deliveryReadyStatus(reviewDeliveryStatus)) {
    return { ok: false, reason: `独立成片验收交付状态不可交付（${reviewDeliveryStatus ?? "unknown"}）` };
  }
  // ACT: 改选必须精确绑定 branchId + productionId + exportTaskId + outputPath；
  // 找不到精确版本时直接失败，禁止回退到 bestReviewedExport，也不能只看 ffprobe 通过就接受旧报告。
  if (!branch.productionId) return { ok: false, reason: "清单没有登记该分支的 productionId，无法把成片与验收结论精确绑定" };
  const records = await readBranchProductionRecords(cwd, manifest, branch.id);
  const record = records.find(item => item.productionId === branch.productionId);
  if (!record) return { ok: false, reason: `分支清单的 productionId ${branch.productionId} 在制作记录中不存在，无法核对成片验收身份` };
  if ((record.branchId ?? "") !== branch.id) {
    return { ok: false, reason: `制作记录 ${record.productionId} 的 branchId（${record.branchId ?? "空"}）与目标分支 ${branch.id} 不一致` };
  }
  const version = record.exports.find(item => resolve(cwd, item.outputPath) === resolve(cwd, branch.outputPath!));
  if (!version) {
    return { ok: false, reason: `成片 ${branch.outputPath} 不在该分支制作记录的导出版本中，无法核对本次验收（不回退到其他已评审版本，请重新导出/验收）` };
  }
  const binding = await verifyBranchExportReviewBinding(cwd, record, branch, version);
  if (!binding.ok) return binding;
  const check = await inspectExportTechnical(cwd, version);
  if (!check.ok) return { ok: false, reason: `成片技术检查未通过：${check.reasons.join("；")}` };
  return { ok: true, reason: "" };
}

/** 只有清单声称已有交付结论（通过/按差距交付）、被选择或登记过交付时间的分支才需要核对新鲜度。 */
function hasClaimedBranchDelivery(manifest: AlternativeManifest, branch: AlternativeBranchRecord) {
  if (manifest.selection?.branchId === branch.id) return true;
  if (branch.deliveredAt) return true;
  if (deliveryReadyStatus(projectBranchStatus(branch))) return true;
  return deliveryReadyStatus(projectedDeliveryStatus(projectBranchReview(branch.review)));
}

/**
 * ACT: GET 的只读“交付结论新鲜度”审计。不另写判定：直接复用 branchDeliveryReadiness
 * 的精确绑定校验（branchId + productionId + exportTaskId + outputPath + 内容 hash + 报告/证据 hash）。
 * 读取/校验失败按 fail-closed 标记 stale 并给出原因，不抛 500、不影响其他分支；不写任何记录。
 */
export async function auditAlternativeBranchDeliveryFreshness(cwd: string, manifest: AlternativeManifest): Promise<AlternativeBranchDeliveryAudit[]> {
  return Promise.all(manifest.branches.map(async (branch): Promise<AlternativeBranchDeliveryAudit> => {
    try {
      const status = projectBranchStatus(branch);
      // 没有交付结论的分支没有“结论失效”可言：只回报当前状态，不跑交付前核对。
      if (branch.status === "eliminated" || !hasClaimedBranchDelivery(manifest, branch)) {
        return { branchId: branch.id, status, stale: false, staleReasons: [] };
      }
      const readiness = await branchDeliveryReadiness(cwd, manifest, branch);
      return readiness.ok
        ? { branchId: branch.id, status, stale: false, staleReasons: [] }
        : { branchId: branch.id, status, stale: true, staleReasons: [readiness.reason] };
    } catch (error) {
      // 单支读取/校验（甚至状态投影）出错都只影响本支，GET 仍返回可展示的 fail-closed 结论。
      return { branchId: branch.id, status: branch.status, stale: true, staleReasons: [`交付结论复核失败：${error instanceof Error ? error.message : String(error)}`] };
    }
  }));
}

function compareBranchRank(left: { status: AlternativeBranchStatus; review?: AlternativeBranchReview; rounds: number; outputPath: string }, right: typeof left) {
  const scoreOf = (item: typeof left) => item.review?.score ?? -1;
  const statusWeight = (item: typeof left) => item.status === "passed" ? 4 : item.status === "delivered" ? 3 : item.status === "deliveredWithGaps" ? 2 : item.status === "suspended" ? 1 : 0;
  return statusWeight(right) - statusWeight(left)
    || scoreOf(right) - scoreOf(left)
    || left.rounds - right.rounds
    || (left.outputPath ? 1 : 0) - (right.outputPath ? 1 : 0);
}

/** 对比行始终从 branches 派生：淘汰行只显示 eliminated，不再把历史 pass 当成可用方案。 */
function buildComparison(manifest: AlternativeManifest, records: Map<string, ProductionRecord | undefined>, staleBranchIds: ReadonlySet<string> = new Set()): AlternativeComparison {
  const rows = manifest.branches.map(branch => {
    const record = records.get(branch.id);
    const final = record?.final;
    const latest = latestReviewedExport(record);
    return {
      branchId: branch.id,
      title: branch.title,
      status: projectBranchStatus(branch),
      outputPath: branch.outputPath ?? final?.outputPath ?? latest?.outputPath ?? "",
      ...(branch.productionId ? { productionId: branch.productionId } : {}),
      ...(latest?.durationSeconds !== undefined ? { durationSeconds: latest.durationSeconds } : {}),
      ...(latest?.targetRatio ? { ratio: latest.targetRatio } : {}),
      rounds: final?.rounds ?? branch.review?.rounds ?? 0,
      ...(branch.review ? { review: projectBranchReview(branch.review) } : {}),
      gaps: branch.gaps ?? [],
      rank: 0,
      ...(branch.elimination ? { elimination: { reason: branch.elimination.reason, evidence: branch.elimination.evidence } } : {}),
      ...(manifest.selection?.branchId === branch.id ? { selected: true } : {}),
    } satisfies AlternativeComparisonRow;
  });
  const ordered = [...rows].filter(row => row.status !== "eliminated").sort(compareBranchRank);
  ordered.forEach((row, index) => { row.rank = index + 1; });
  for (const row of rows) if (row.status === "eliminated") row.rank = rows.length;
  // ACT: 交付结论已失效的分支不得进入 recommendedId；有其它有效候选时继续推荐它。
  const recommended = ordered.find(row => deliveryReadyStatus(row.status as AlternativeBranchStatus) && !staleBranchIds.has(row.branchId));
  const invalidated = ordered.find(row => deliveryReadyStatus(row.status as AlternativeBranchStatus) && staleBranchIds.has(row.branchId));
  const eliminatedAll = rows.length > 0 && rows.every(row => row.status === "eliminated");
  const reason = recommended
    ? recommended.status === "passed"
      ? `推荐「${recommended.title}」：独立成片验收通过${recommended.review?.score !== undefined ? `（评分 ${recommended.review.score}）` : ""}，轮次 ${recommended.rounds}。`
      : `推荐「${recommended.title}」：交付状态 ${recommended.status}，轮次 ${recommended.rounds}，差距：${recommended.gaps.slice(0, 3).join("；") || "见各分支报告"}。`
    : invalidated
      ? `原可推荐方案「${invalidated.title}」的独立验收/交付结论已失效，暂不推荐；请重新验收或重新导出后再选择。`
      : eliminatedAll
        ? "所有方案均因质量不合格被淘汰，没有可交付备选方案；淘汰原因与证据、成片及报告全部保留。"
        : "没有已通过独立验收或已按差距交付的方案，暂无可推荐方案。";
  return {
    generatedAt: nowIso(),
    ...(recommended ? { recommendedId: recommended.branchId } : {}),
    order: ordered.map(row => row.branchId),
    reason,
    rows,
  };
}

/** 只读派生对比：GET/刷新时按当前 branches 给出与淘汰/选择一致的行，不依赖旧缓存。 */
export function deriveAlternativeComparison(manifest: AlternativeManifest, options: { staleBranchIds?: Iterable<string> } = {}): AlternativeComparison {
  return buildComparison(manifest, new Map(), new Set(options.staleBranchIds ?? []));
}

/**
 * 从制作记录同步每个分支的独立产出/验收/轮次/三态，并把对比与推荐持久化到 manifest。
 * ACT: 分支状态只从持久制作记录推导，不由主 Agent 自述；未真正交付的分支保持 inProgress，义务检查据此继续。
 */
export async function syncAlternativeBranchesFromProduction(cwd: string, sessionFile: string, manifestPath: string): Promise<AlternativeManifestState> {
  const state = await readAlternativeManifest(cwd, manifestPath);
  if (!state) throw new Error(`备选方案清单不存在：${manifestPath}`);
  // ACT: 清单绑定会话；老清单缺归属时用当前会话补齐，后续淘汰/选择才能读回该会话的制作记录。
  state.manifest.sessionFile = state.manifest.sessionFile ?? sessionFile;
  const productionState = await readProductionState(cwd, state.manifest.sessionFile).catch(() => undefined);
  const records = new Map<string, ProductionRecord | undefined>();
  for (const branch of state.manifest.branches) {
    const record = productionRecordForBranch(productionState, branch.id);
    records.set(branch.id, record);
    const evidence = record ? deliveredEvidence(record) : undefined;
    // ACT: 历史制作记录（含 archived）里曾真实通过/交付时，已通过成片永久保留；旧清单里被错误淘汰的分支按交付状态修复。
    if (branch.status === "eliminated") {
      if (!evidence) continue;
      branch.status = evidence.status;
      delete branch.elimination;
      branch.gaps = (branch.gaps ?? []).filter(gap => !gap.startsWith("eliminated:"));
    }
    branch.productionId = record?.productionId ?? branch.productionId;
    // ACT: 同步时校准归属状态并落盘。清单字段与制作记录 rootProductionId 互相佐证：
    // 有明确主稿（root ≠ 自身）或清单已登记 root -> root；否则 unknown（只读/待核对，付费入口拒绝）。
    const recordedRoot = record?.rootProductionId && record.rootProductionId !== record.productionId ? record.rootProductionId : undefined;
    if (branch.ownership === "root" && branch.rootProductionId && (!recordedRoot || recordedRoot === branch.rootProductionId)) {
      // 保持 root
    } else if (recordedRoot) {
      branch.ownership = "root";
      branch.rootProductionId = recordedRoot;
    } else {
      branch.ownership = "unknown";
      delete branch.rootProductionId;
      const mainCanvasPath = state.manifest.rootCanvasId ?? state.manifest.sourceCanvasPath ?? record?.canvasId;
      if (sessionFile && mainCanvasPath) {
        await markAlternativeBranchOwnershipUnknown(cwd, sessionFile, { mainCanvasPath, branchId: branch.id }).catch(() => undefined);
      }
    }
    if (evidence) {
      branch.status = evidence.status;
      branch.outputPath = record?.final?.outputPath || bestReviewedExport(record)?.outputPath || branch.outputPath;
      branch.review = reviewFromRecord(record) ?? branch.review;
      branch.deliveredAt = evidence.at;
      branch.gaps = record?.final?.gaps ?? branch.gaps;
    } else if (record) {
      branch.outputPath = record.final?.outputPath || latestReviewedExport(record)?.outputPath || branch.outputPath;
      branch.review = reviewFromRecord(record) ?? branch.review;
      branch.gaps = record.final?.gaps ?? (record.gaps.length ? record.gaps.map(gap => `${gap.reason}${gap.detail ? `：${gap.detail}` : ""}`).slice(-10) : branch.gaps);
      // ACT: 制作记录暂时读不到时保留清单里的既有状态；不能把已通过分支静默降级成 pending。
      // ACT: 只有当前仍是 pending/active 时才按导出次数推导；suspended 等强状态在无证据时原样保留，不得降级。
      const recordedStatus = branchStatusFromRecord(record);
      if (recordedStatus) branch.status = recordedStatus;
      else if (branch.status === "pending" || branch.status === "active") branch.status = record.exports.length ? "exported" : branch.status;
    }
    // 各分支独立的内容/尝试/审查/恢复状态持久化在清单上（不只存在制作记录里）。
    if (record) {
      branch.counters = readProductionCounters(record);
      const steps = Object.values(record.checkpoint?.steps ?? {});
      const runnable = new Set(["pending", "running"]);
      branch.recovery = {
        rootState: String(deriveRootState(record)),
        stopped: record.checkpoint?.stop?.autoresume === false,
        runnableSteps: steps.filter(step => runnable.has(step.status)).map(step => step.stepId),
        waitingExecutorSteps: steps.filter(step => step.status === "waitingExecutor").map(step => step.stepId),
        reconcileSteps: steps.filter(step => step.status === "reconcileRequired").map(step => step.stepId),
        pendingReviewCount: Object.values(record.reviewQueue ?? {}).filter(item => item.status === "pending" || item.status === "inFlight").length,
        updatedAt: nowIso(),
      };
    }
    branch.updatedAt = nowIso();
  }
  // ACT: settled 硬条件——3 支都终态且至少一支真实交付（通过独立验收或正式按差距交付），其余可为证据齐全的淘汰。
  // 全淘汰时保持 inProgress 并写 blocking gap，不能宣告“备选方案制作完成”。
  state.manifest.blockingGaps = undefined;
  const obligated = alternativeObligatedBranches(state.manifest);
  if (state.manifest.branches.length < alternativeManifestRequiredCount(state.manifest).min) {
    state.manifest.status = "pendingBranches";
  } else if (!obligated.every(isAlternativeBranchTerminal)) {
    state.manifest.status = "inProgress";
  } else if (!obligated.some(isAlternativeBranchDelivered)) {
    state.manifest.status = "inProgress";
    state.manifest.blockingGaps = alternativeBlockingGaps(state.manifest);
  } else {
    const readiness = await Promise.all(obligated.map(branch => branchDeliveryReadiness(cwd, state.manifest, branch)));
    state.manifest.status = readiness.every(item => item.ok) ? "settled" : "inProgress";
    if (state.manifest.status === "inProgress") {
      state.manifest.comparison = buildComparison(state.manifest, records);
      const blocked = obligated.filter((_branch, index) => !readiness[index]!.ok).map((branch, index) => `${branch.title}：${readiness[index]!.reason}`);
      state.manifest.updatedAt = nowIso();
      await writeJsonFile(cwd, state.manifestPath, state.manifest);
      return { ...state, manifest: { ...state.manifest, comparison: { ...(state.manifest.comparison ?? deriveAlternativeComparison(state.manifest)), reason: `交付前校验未通过：${blocked.slice(0, 4).join("；")}` } } };
    }
  }
  if (state.manifest.status !== "settled") delete state.manifest.delivery;
  state.manifest.comparison = buildComparison(state.manifest, records);
  state.manifest.updatedAt = nowIso();
  await writeJsonFile(cwd, state.manifestPath, state.manifest);
  return state;
}

/** 淘汰证据必须属于该分支 production 证据目录，并绑定 productionId/outputPath/revision/报告 hash。 */
async function validateEliminationEvidence(cwd: string, record: ProductionRecord, rawEvidence: string[]) {
  if (!rawEvidence.length) throw new Error("淘汰方案必须提供可复核证据");
  const productionId = record.productionId;
  const reviewPrefix = `.agent/production/reviews/${productionId}/`;
  const deliveryPrefix = `.agent/production/deliveries/${productionId}`;
  const knownReports = new Map<string, ProductionExportVersion>();
  for (const version of record.exports) {
    if (version.review?.reportPath) knownReports.set(workspaceRelative(cwd, version.review.reportPath), version);
  }
  const evidence: string[] = [];
  let bound = false;
  for (const raw of rawEvidence.slice(0, 10)) {
    const relativePath = workspaceRelative(cwd, raw.trim());
    if (!relativePath.startsWith(reviewPrefix) && !relativePath.startsWith(deliveryPrefix)) {
      throw new Error(`淘汰证据必须是该分支 production 证据目录内的文件（${reviewPrefix}… 或 ${deliveryPrefix}*）：${raw}`);
    }
    const target = await resolveWorkspacePath(cwd, relativePath);
    const info = await stat(target.path).catch(() => undefined);
    if (!info?.isFile()) throw new Error(`淘汰证据文件不存在：${raw}`);
    const reportVersion = knownReports.get(relativePath);
    if (reportVersion) {
      // ACT: 报告 hash 必须与制作记录里保存的 sha256 一致，防止换一份内容冒充验收报告。
      if (reportVersion.review?.reportSha256 && await sha256File(cwd, relativePath) !== reportVersion.review.reportSha256) {
        throw new Error(`淘汰证据报告 hash 与制作记录不一致：${relativePath}`);
      }
      bound = true;
    } else if (relativePath === record.final?.deliverables?.manifestPath) {
      const payload = await readJsonFile<{ productionId?: string }>(cwd, relativePath);
      if (payload?.productionId !== productionId) throw new Error(`淘汰证据交付清单未绑定该分支 productionId：${relativePath}`);
      bound = true;
    } else if (relativePath === record.final?.deliverables?.finalReviewPath) {
      const payload = await readJsonFile<{ kind?: string; binding?: { productionId?: string }; export?: { outputPath?: string; timelineRevision?: string } }>(cwd, relativePath);
      if (payload?.kind !== "finalCutReview" || payload?.binding?.productionId !== productionId) {
        throw new Error(`淘汰证据成片报告未绑定该分支 productionId：${relativePath}`);
      }
      const matched = record.exports.find(version => payload.export?.outputPath
        && resolve(cwd, version.outputPath) === resolve(cwd, payload.export.outputPath)
        && version.timelineRevision === payload.export.timelineRevision);
      if (!matched) throw new Error(`淘汰证据成片报告未绑定该分支真实导出 outputPath/revision：${relativePath}`);
      bound = true;
    } else if (relativePath.startsWith(`${deliveryPrefix}-assets/`)) {
      const payload = await readJsonFile<{ productionId?: string }>(cwd, relativePath);
      if (payload?.productionId !== productionId) throw new Error(`淘汰证据素材报告未绑定该分支 productionId：${relativePath}`);
    } else if (relativePath === record.final?.deliverables?.gapsPath) {
      const text = await readFile((await resolveWorkspacePath(cwd, relativePath)).path, "utf8");
      if (!text.includes(productionId)) throw new Error(`淘汰证据差距清单未绑定该分支 productionId：${relativePath}`);
    } else {
      const insideEvidenceDir = record.exports.some(version => version.review?.evidenceDir && relativePath.startsWith(`${version.review.evidenceDir}/`));
      if (!insideEvidenceDir) throw new Error(`淘汰证据未绑定该分支成片验收证据目录：${relativePath}`);
    }
    evidence.push(relativePath);
  }
  if (!bound) throw new Error("淘汰证据没有绑定该分支 productionId/outputPath/revision/报告 hash（只提供任意现有文件不够）");
  return evidence;
}

/** 淘汰必须满足的质量失败事实：有真实导出、有独立成片验收、且验收未通过/无法交付；已通过/已交付禁止淘汰。 */
function assertRecordQualityFailure(record: ProductionRecord) {
  if (!record.exports.length) {
    throw Object.assign(new Error("该分支没有任何真实导出尝试，不能淘汰；请保持 pending/suspended（外部故障）并由义务检查继续制作。"), { status: 400, code: "ALTERNATIVE_NOT_EXPORTED" });
  }
  const deliveryStatus = deliveryStatusOfRecord(record);
  const reviewed = record.exports.filter(version => version.review);
  if (!reviewed.length) {
    throw Object.assign(new Error("该分支还没有独立成片验收结论，不能淘汰；请继续制作/验收或按外部故障挂起。"), { status: 400, code: "ALTERNATIVE_NOT_REVIEWED" });
  }
  if (deliveryStatus === "passed" || deliveryStatus === "deliveredWithGaps" || deliveryStatus === "delivered" || record.final?.pass === true || reviewed.some(version => version.review!.pass)) {
    throw Object.assign(new Error("该分支的成片已通过独立验收（或已按差距交付），禁止淘汰：已通过方案必须保留给用户。"), { status: 400, code: "ALTERNATIVE_DELIVERED" });
  }
  if (deliveryStatus !== "cannotDeliverPlayable" && !reviewed.some(version => version.review!.pass === false)) {
    throw Object.assign(new Error("只有独立成片验收未通过（pass=false）或交付状态 cannotDeliverPlayable 的分支才允许淘汰。"), { status: 400, code: "ALTERNATIVE_NOT_FAILED" });
  }
}

/** 淘汰前读取该支 production：真实导出 + 独立成片验收，且只有验收未通过/无法交付才允许淘汰。 */
async function assertBranchEliminable(cwd: string, manifest: AlternativeManifest, branch: AlternativeBranchRecord, rawEvidence: string[]) {
  if (deliveryReadyStatus(branch.status)) {
    throw Object.assign(new Error(`该方案已进入交付终态（${branch.status}），禁止淘汰：用户可以选择别的方案，但不能删除已通过/已交付的方案。`), { status: 400, code: "ALTERNATIVE_DELIVERED" });
  }
  if (branch.status === "eliminated") throw Object.assign(new Error("该方案已经淘汰，无需重复操作。"), { status: 400, code: "ALTERNATIVE_ELIMINATED" });
  // ACT: 淘汰前扫描该 branchId 的全部制作记录（含 archived）：只要历史上曾通过/交付，就永久禁止淘汰。
  const delivered = await readBranchDeliveredRecord(cwd, manifest, branch.id);
  if (delivered) {
    throw Object.assign(new Error(`该分支历史上有已通过/已交付的成片（${delivered.outputPath || delivered.deliveryStatus}，轮次 ${delivered.rounds}），禁止淘汰：已通过方案与成片必须保留给用户。`), { status: 400, code: "ALTERNATIVE_DELIVERED" });
  }
  const record = await readBranchProductionRecord(cwd, manifest, branch.id);
  if (!record) {
    throw Object.assign(new Error("没有找到该分支的制作记录：没有任何真实导出/独立验收的分支不能淘汰，只能保持 pending/suspended（外部故障）并由义务检查继续制作。"), { status: 400, code: "ALTERNATIVE_NOT_PRODUCED" });
  }
  assertRecordQualityFailure(record);
  const evidence = await validateEliminationEvidence(cwd, record, rawEvidence);
  return { record, evidence };
}

/** 淘汰质量太差的方案：必须记录原因与可复核证据；分支目录、时间轴条目与成片一律保留。 */
export async function eliminateAlternativeBranch(cwd: string, input: { manifestPath: string; branchId: string; reason: string; evidence: string[] }) {
  const reason = input.reason.trim();
  if (reason.length < 8) throw new Error("淘汰方案必须给出至少 8 个字符的原因");
  const state = await readAlternativeManifest(cwd, input.manifestPath);
  if (!state) throw new Error(`备选方案清单不存在：${input.manifestPath}`);
  const branch = state.manifest.branches.find(item => item.id === input.branchId);
  if (!branch) throw new Error(`方案分支不存在：${input.branchId}`);
  const { evidence } = await assertBranchEliminable(cwd, state.manifest, branch, input.evidence);
  return updateAlternativeManifest(cwd, input.manifestPath, manifest => {
    const target = manifest.branches.find(item => item.id === input.branchId);
    if (!target) throw new Error(`方案分支不存在：${input.branchId}`);
    target.status = "eliminated";
    target.elimination = { reason, evidence, at: nowIso() };
    target.gaps = [...(target.gaps ?? []), `eliminated:${reason}`];
    target.updatedAt = nowIso();
    // ACT: 淘汰已选方案时清空 selection，要求用户改选；不让对比/UI 继续把淘汰方案当成当前选择。
    // 已通过/已交付分支禁止淘汰，因此正常情况下不会清掉指向已交付成片的选择。
    if (manifest.selection?.branchId === target.id) manifest.selection = undefined;
    manifest.comparison = buildComparison(manifest, new Map());
    manifest.blockingGaps = undefined;
    const obligated = alternativeObligatedBranches(manifest);
    if (manifest.branches.length < alternativeManifestRequiredCount(manifest).min) manifest.status = "pendingBranches";
    else if (!obligated.every(isAlternativeBranchTerminal)) manifest.status = "inProgress";
    else if (!obligated.some(isAlternativeBranchDelivered)) {
      // ACT: 全淘汰不能 settled；保留 blocking gap 让收尾明确“没有可交付备选方案”，不伪造备选方案交付。
      manifest.status = "inProgress";
      manifest.blockingGaps = alternativeBlockingGaps(manifest);
    } else manifest.status = "settled";
    if (manifest.status !== "settled") delete manifest.delivery;
  });
}

/** 记录用户选择/改选；历史保留，未选分支不删除。只有真实成片且已交付终态的分支可选。 */
export async function selectAlternativeBranch(cwd: string, input: { manifestPath?: string; sessionFile?: string; branchId: string; by?: "user" | "auto"; reason?: string }) {
  let state = input.manifestPath
    ? await readAlternativeManifest(cwd, input.manifestPath)
    : await readLatestAlternativeManifest(cwd, input.sessionFile ? { sessionFile: input.sessionFile } : {});
  if (!state) throw new Error("当前没有可选择的备选方案");
  const initial = state;
  // ACT: 选择前扫描该 branchId 的全部制作记录（含 archived）；清单状态过期时先按“最佳已交付记录”同步，
  // 不能因为一次后续失败导出把已通过成片显示成 exported 而拒绝用户选择。
  const staleBranch = state.manifest.branches.find(item => item.id === input.branchId);
  if (staleBranch && !deliveryReadyStatus(staleBranch.status) && state.manifest.sessionFile) {
    const delivered = await readBranchDeliveredRecord(cwd, state.manifest, input.branchId);
    if (delivered) {
      state = await syncAlternativeBranchesFromProduction(cwd, state.manifest.sessionFile, state.manifestPath).catch(() => initial);
    }
  }
  const assertSelectable = (manifest: AlternativeManifest) => {
    const target = manifest.branches.find(item => item.id === input.branchId);
    if (!target) throw new Error(`方案分支不存在：${input.branchId}`);
    if (target.status === "eliminated") throw Object.assign(new Error("该方案已被判定质量不合格淘汰，不能选择；其他分支仍保留。"), { status: 400, code: "ALTERNATIVE_ELIMINATED" });
    if (!deliveryReadyStatus(target.status)) {
      throw Object.assign(new Error(`该方案当前状态为 ${target.status}，只有已通过独立验收或已按差距交付并存在真实成片的分支才能选择；pending/suspended/exported 需继续制作。`), { status: 400, code: "ALTERNATIVE_NOT_READY" });
    }
    return target;
  };
  const branch = assertSelectable(state.manifest);
  // 锁外只做一次快速预检给明确错误；权威校验在锁内重跑（见下），不能把这里的结论直接用于提交。
  const readiness = await branchDeliveryReadiness(cwd, state.manifest, branch);
  if (!readiness.ok) throw Object.assign(new Error(`该方案还不能选择：${readiness.reason}`), { status: 400, code: "ALTERNATIVE_NOT_READY" });
  // ACT: 校验与提交必须在同一把 alternatives 锁内完成。锁内重新读取清单并重跑 branchDeliveryReadiness，
  // 防止预检通过后成片/证据/清单被替换（TOCTOU）仍按旧结论提交；锁内失败保持原选择不变。
  return withAlternativesLock(cwd, async () => {
    const locked = await readAlternativeManifest(cwd, state.manifestPath);
    if (!locked) throw new Error(`备选方案清单不存在：${state.manifestPath}`);
    const target = assertSelectable(locked.manifest);
    const lockedReadiness = await branchDeliveryReadiness(cwd, locked.manifest, target);
    if (!lockedReadiness.ok) throw Object.assign(new Error(`该方案还不能选择：${lockedReadiness.reason}`), { status: 400, code: "ALTERNATIVE_NOT_READY" });
    const previous = locked.manifest.selection;
    const record: AlternativeSelectionRecord = {
      branchId: target.id,
      title: target.title,
      selectedAt: nowIso(),
      by: input.by ?? "user",
      ...(input.reason ? { reason: input.reason } : {}),
      ...(previous && previous.branchId !== target.id ? { previousBranchId: previous.branchId } : {}),
    };
    locked.manifest.selection = record;
    if (!locked.manifest.selectionHistory.some(item => item.selectedAt === record.selectedAt && item.branchId === record.branchId)) {
      locked.manifest.selectionHistory.push(record);
    }
    locked.manifest.comparison = buildComparison(locked.manifest, new Map());
    locked.manifest.updatedAt = nowIso();
    await writeJsonFile(cwd, locked.manifestPath, locked.manifest);
    return locked.manifest;
  });
}

/** 收尾时写入交付清单（主成片 + 备选成片 + 报告/差距），供前端与验收脚本核对。 */
export async function recordAlternativeDelivery(cwd: string, manifestPath: string, delivery: NonNullable<AlternativeManifest["delivery"]>) {
  return updateAlternativeManifest(cwd, manifestPath, manifest => {
    // ACT: 只有真正 settled（至少一支真实交付、其余终态）才允许写“备选方案完成”交付清单；全淘汰/挂起不能伪造交付。
    if (manifest.status !== "settled" || !hasDeliverableAlternative(manifest)) {
      throw new Error("备选方案尚未全部结算或没有可交付方案，不能写入备选方案交付清单");
    }
    manifest.delivery = delivery;
  });
}

// ---------------------------------------------------------------------------
// 独立无历史评审：按用户授权数量给出实质不同的方案
// ---------------------------------------------------------------------------

const alternativeOptionSchema = z.strictObject({
  id: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(120),
  brief: z.string().trim().min(30).max(2000),
  creativeDirection: z.string().trim().min(10).max(1200),
  keyDifferences: z.array(z.string().trim().min(2).max(300)).min(2).max(8),
  shotOutline: z.array(z.string().trim().min(2).max(500)).min(1).max(12),
});

/** ACT: 报告 schema 按最新用户授权数量动态生成；明确数量时恰好该数量，未明确时 2–上限。 */
export function alternativeReportSchemaFor(requirement: string) {
  const rule = alternativeOptionCountRule(requirement);
  const options = rule.authorized
    ? z.array(alternativeOptionSchema).min(rule.min).max(rule.max)
    : z.array(alternativeOptionSchema).min(2).max(defaultMultipleOutputLimit);
  return z.strictObject({ options });
}

function normalizeForCompare(value: string) {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "").slice(0, 2000);
}

const wordSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("zh", { granularity: "word" }) : undefined;

function wordTokens(value: string) {
  const normalized = normalizeForCompare(value);
  const tokens = new Set<string>();
  if (wordSegmenter) {
    for (const part of wordSegmenter.segment(normalized)) if (part.isWordLike) tokens.add(part.segment);
  } else {
    for (const char of normalized) tokens.add(char);
  }
  return tokens;
}

function ngrams(value: string, size: number) {
  const normalized = normalizeForCompare(value);
  const grams = new Set<string>();
  for (let index = 0; index + size <= normalized.length; index++) grams.add(normalized.slice(index, index + size));
  return grams;
}

function jaccard(left: Set<string>, right: Set<string>) {
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

/**
 * ACT: 中文按空白切词会把整句当成一个 token，近似改写永远算不出相似度。
 * 这里用 Intl.Segmenter(zh, word) + 字符 2/3-gram 取最大值；用真实中文样本校准后阈值取 0.5–0.6。
 */
function textSimilarity(left: string, right: string) {
  return Math.max(
    jaccard(wordTokens(left), wordTokens(right)),
    jaccard(ngrams(left, 2), ngrams(right, 2)),
    jaccard(ngrams(left, 3), ngrams(right, 3)),
  );
}

const fieldSimilarityThresholds = {
  brief: 0.55,
  creativeDirection: 0.5,
  shotOutline: 0.6,
} as const;

/** 差异维度：叙事/视觉/节奏；用于要求近似改写之外还必须至少一个维度真正不同。 */
const differenceDimensionLexicon = {
  narrative: ["叙事", "故事", "剧情", "情节", "结尾", "结局", "反转", "铺垫", "收束", "留白", "伏笔"],
  visual: ["视觉", "光影", "构图", "色彩", "近景", "特写", "景别", "画风", "画面", "机位", "中景", "光线", "层次", "运镜", "环绕", "景深"],
  rhythm: ["节奏", "快切", "慢镜", "剪辑", "调度", "时长", "片长", "紧凑", "平缓", "快慢", "卡点"],
} as const;

type DifferenceDimension = keyof typeof differenceDimensionLexicon;

function dimensionProfile(option: AlternativeOption, dimension: DifferenceDimension) {
  const keywords = differenceDimensionLexicon[dimension];
  const parts = [option.creativeDirection ?? "", option.brief ?? "", ...(option.keyDifferences ?? []), ...(option.shotOutline ?? [])];
  const sentences: string[] = [];
  for (const part of parts) {
    for (const sentence of part.split(/[。；;，,、\n]/)) {
      const trimmed = sentence.trim();
      if (trimmed && keywords.some(keyword => trimmed.includes(keyword))) sentences.push(trimmed);
    }
  }
  return sentences.join("；");
}

/**
 * ACT: 只在两侧都命中同一差异维度词表时才比较该维度；单侧或两侧都缺该维度证据时不作为“实质差别”，
 * 也不据此误杀真正不同的方向（例如“温暖治愈/赛博追逐/默片喜剧”没有共同词表）。没有可比较维度时退回文本相似度门槛。
 */
function compareDifferenceDimensions(left: AlternativeOption, right: AlternativeOption) {
  const comparable: DifferenceDimension[] = [];
  const differing: DifferenceDimension[] = [];
  for (const dimension of Object.keys(differenceDimensionLexicon) as DifferenceDimension[]) {
    const profileA = dimensionProfile(left, dimension);
    const profileB = dimensionProfile(right, dimension);
    if (!profileA || !profileB) continue;
    comparable.push(dimension);
    if (textSimilarity(profileA, profileB) < 0.6) differing.push(dimension);
  }
  return { comparable, differing };
}

function ratioMatches(text: string) {
  return [...text.matchAll(/\d{1,4}\s*[:：]\s*\d{1,4}/g)].map(match => match[0].replace(/\s+/g, "").replace("：", ":"));
}

function forbiddenPhrases(requirement: string) {
  return [...requirement.matchAll(/(?:不要|禁止|不得|避免)([^，。；\n]{1,24})/g)].map(match => match[1]!.trim()).filter(item => item.length >= 2);
}

/**
 * 服务端校验三个方案是否“实质不同且不与需求矛盾”：
 * - 数量与用户最新授权一致、id 唯一、title/brief/creativeDirection/keyDifferences/shotOutline 非空；
 * - 两两 brief/creativeDirection/shotOutline 分别低于 0.55/0.5/0.6 的中文相似度（Intl.Segmenter + 2/3-gram），
 *   差别清单不能相同，且至少一个差异维度（叙事/视觉/节奏）真正不同；
 * - 方案里明确的比例不得与需求声明的比例冲突，不得提出需求明确禁止的内容。
 * 语义级矛盾无法完全本地判定；这里只覆盖可复核的显式约束（报告里如实标注）。
 */
export function validateAlternativeOptions(options: AlternativeOption[], requirement: string) {
  const errors: string[] = [];
  const rule = alternativeOptionCountRule(requirement);
  if (!rule.authorized) errors.push("用户没有明确要求多个备选方案/版本并授权全部真实制作，不能扩大成片数量");
  else if (options.length < rule.min || options.length > rule.max) {
    errors.push(rule.exact
      ? `必须恰好给出 ${rule.min} 个方案（按用户最新授权）`
      : `方案数量必须在 2–${rule.max} 个之间（按用户授权上限），当前 ${options.length} 个`);
  }
  const ids = new Set<string>();
  for (const [index, option] of options.entries()) {
    const label = `第 ${index + 1} 个方案`;
    if (!option.id?.trim()) errors.push(`${label}缺少 id`);
    else if (ids.has(slug(option.id))) errors.push(`${label}的 id 与其他方案重复：${option.id}`);
    else ids.add(slug(option.id));
    if (!option.title?.trim()) errors.push(`${label}缺少 title`);
    if ((option.brief?.trim().length ?? 0) < 20) errors.push(`${label}的 brief 过短，无法说明方案内容`);
    if ((option.creativeDirection?.trim().length ?? 0) < 10) errors.push(`${label}缺少创作方向（creativeDirection）`);
    if (!Array.isArray(option.keyDifferences) || option.keyDifferences.length < 2) errors.push(`${label}必须给出至少 2 条与其他方案的实质差别（keyDifferences）`);
    if (!Array.isArray(option.shotOutline) || !option.shotOutline.length) errors.push(`${label}必须给出镜头提纲（shotOutline）`);
  }
  if (!errors.length) {
    for (let left = 0; left < options.length; left++) {
      for (let right = left + 1; right < options.length; right++) {
        const first = options[left]!;
        const second = options[right]!;
        const pair = `方案 ${first.id} 与 ${second.id}`;
        const briefA = normalizeForCompare(first.brief ?? "");
        const briefB = normalizeForCompare(second.brief ?? "");
        const directionA = normalizeForCompare(first.creativeDirection ?? "");
        const directionB = normalizeForCompare(second.creativeDirection ?? "");
        if (briefA && briefA === briefB) errors.push(`${pair} 的 brief 完全相同`);
        if (directionA && directionA === directionB) errors.push(`${pair} 的创作方向完全相同，不是实质不同`);
        // ACT: 逐字段相似度（中文分词 + 2/3-gram 取最大值），近似同一句改写必须拒绝。
        if (textSimilarity(first.brief ?? "", second.brief ?? "") >= fieldSimilarityThresholds.brief) errors.push(`${pair} 的 brief 相似度过高（≥${fieldSimilarityThresholds.brief}），不是实质不同`);
        if (textSimilarity(first.creativeDirection ?? "", second.creativeDirection ?? "") >= fieldSimilarityThresholds.creativeDirection) errors.push(`${pair} 的创作方向相似度过高（≥${fieldSimilarityThresholds.creativeDirection}），不是实质不同`);
        if (textSimilarity((first.shotOutline ?? []).join("；"), (second.shotOutline ?? []).join("；")) >= fieldSimilarityThresholds.shotOutline) errors.push(`${pair} 的镜头提纲相似度过高（≥${fieldSimilarityThresholds.shotOutline}），不是实质不同`);
        const differencesA = new Set((first.keyDifferences ?? []).map(normalizeForCompare));
        const differencesB = new Set((second.keyDifferences ?? []).map(normalizeForCompare));
        if (differencesA.size && differencesB.size && [...differencesA].every(item => differencesB.has(item))) {
          errors.push(`${pair} 的差别清单完全相同，不能证明实质差别`);
        }
        if (textSimilarity((first.keyDifferences ?? []).join("；"), (second.keyDifferences ?? []).join("；")) >= 0.8) {
          errors.push(`${pair} 的差别清单相似度过高，不能证明实质差别`);
        }
        // ACT: 近似改写之外还要求至少一个差异维度（叙事/视觉/节奏）真正不同；只在两侧都可比较时约束，
        // 没有共同维度证据时由上面的文本相似度门槛兜底，避免误杀真正不同但不在词表里的方向。
        const dimensions = compareDifferenceDimensions(first, second);
        if (dimensions.comparable.length && !dimensions.differing.length) {
          errors.push(`${pair} 在叙事/视觉/节奏等可比较维度上没有真正不同的差别`);
        }
      }
    }
  }
  const requirementRatios = new Set(ratioMatches(requirement));
  if (requirementRatios.size) {
    for (const option of options) {
      const text = [option.brief, option.creativeDirection, ...(option.keyDifferences ?? []), ...(option.shotOutline ?? [])].join(" ");
      for (const ratio of ratioMatches(text)) {
        if (!requirementRatios.has(ratio)) errors.push(`方案 ${option.id} 使用画幅 ${ratio}，与需求声明的画幅（${[...requirementRatios].join("、")}）矛盾`);
      }
    }
  }
  for (const phrase of forbiddenPhrases(requirement)) {
    for (const option of options) {
      const text = [option.title, option.brief, option.creativeDirection, ...(option.keyDifferences ?? []), ...(option.shotOutline ?? [])].join(" ");
      if (text.includes(phrase)) errors.push(`方案 ${option.id} 包含需求明确禁止的内容「${phrase}」`);
    }
  }
  return { ok: errors.length === 0, substantivePass: errors.length === 0, errors };
}

function normalizeOption(option: AlternativeOption): AlternativeOption {
  return {
    id: option.id.trim(),
    title: option.title.trim(),
    brief: option.brief.trim(),
    creativeDirection: (option.creativeDirection ?? "").trim(),
    keyDifferences: (option.keyDifferences ?? []).map(item => item.trim()).filter(Boolean),
    shotOutline: (option.shotOutline ?? []).map(item => item.trim()).filter(Boolean),
  };
}

export type AlternativeReviewInput = {
  cwd: string;
  question: string;
  requirement: string;
  model: SubAgentModel & { providerId: string; modelId: string };
  signal?: AbortSignal;
  /** 已有主 Agent 方案：走独立评审打分/修订；缺省时从零生成。 */
  existingOptions?: AlternativeOption[];
  canvasPath?: string;
  constraints?: string;
};

export type AlternativeReviewResult = {
  options: AlternativeOption[];
  review: AlternativeReviewRecord;
  error?: string;
};

async function alternativeContextSummary(cwd: string, canvasPath?: string, constraints?: string) {
  const lines: string[] = [];
  if (constraints?.trim()) lines.push(`已知创作约束：${constraints.trim().slice(0, 2000)}`);
  if (canvasPath) {
    const snapshot = await readTimelineSnapshot(cwd, canvasPath).catch(() => undefined);
    if (snapshot?.status === "loaded") {
      const clips = snapshot.timeline.tracks.filter(track => !track.hidden).flatMap(track => track.clips.map(clip => ({
        kind: track.kind,
        path: clip.assetRef?.path,
        shotId: clip.assetRef?.shotId,
        startSeconds: clip.start.ticks / snapshot.timeline.timebase,
        durationSeconds: clip.duration.ticks / snapshot.timeline.timebase,
      })));
      lines.push(`当前时间轴：${snapshot.timeline.tracks.length} 条轨道、${clips.length} 个片段${clips.length ? `：${clips.slice(0, 30).map(clip => `${clip.kind}${clip.shotId ? `/${clip.shotId}` : ""}${clip.path ? ` ${clip.path}` : ""} ${clip.startSeconds.toFixed(2)}s+${clip.durationSeconds.toFixed(2)}s`).join("；")}` : ""}`);
    } else {
      lines.push(`当前时间轴：${canvasPath}（未读取到已加载快照，按空/新建处理）`);
    }
    const canvasBytes = await readWorkspaceBytes(cwd, canvasPath);
    const canvas = canvasBytes ? parseJson<{ nodes?: { id?: string; type?: string; data?: { label?: string } }[]; edges?: unknown[] }>(canvasBytes.toString("utf8")) : undefined;
    if (canvas) lines.push(`当前画布：${canvas.nodes?.length ?? 0} 个节点、${canvas.edges?.length ?? 0} 条连线${canvas.nodes?.length ? `（${canvas.nodes.slice(0, 20).map(node => `${node.type ?? "?"}:${node.data?.label ?? node.id ?? "?"}`).join("、")}）` : ""}`);
  }
  try {
    const generated = (await readdir(join(cwd, "assets/generated"))).filter(name => !name.startsWith(".")).slice(-40);
    if (generated.length) lines.push(`已有生成资产（最多列 40 个）：${generated.join("、")}`);
  } catch { /* 没有生成资产目录 */ }
  return lines.join("\n") || "（没有读取到画布/时间轴/资产摘要）";
}

function buildAlternativesTaskPrompt(input: { question: string; requirement: string; context: string; existingOptions?: AlternativeOption[] }) {
  const rule = alternativeOptionCountRule(input.requirement);
  const countText = alternativeOptionCountText(input.requirement) || "按用户明确授权的数量和上限";
  const countSentence = rule.exact ? `恰好 ${rule.min} 个` : `2–${rule.max} 个（不超过用户授权上限）`;
  if (input.existingOptions?.length) {
    return [
      `你是独立无历史评审。下面有一个开放式创作问题，主 Agent 已经提出 ${input.existingOptions.length} 个候选方案。`,
      `请逐个核对：方案是否真正不同（创作方向/镜头处理/叙事重点）、是否与用户需求矛盾、是否可执行；可以修订 brief/creativeDirection/keyDifferences/shotOutline，但最终必须保留 ${countText}方案与各自的创作方向。`,
      `只能调用 reportAlternatives 提交 ${countSentence}最终方案；不要只返回文本。`,
      `开放式问题：${input.question}`,
      `用户原始需求：${input.requirement}`,
      `实际数据摘要：\n${input.context}`,
      `主 Agent 的候选方案：${JSON.stringify(input.existingOptions, null, 2)}`,
      `服务端会校验：${countSentence}；两两创作方向不是同一句改写；差别清单不能完全相同；不得与需求声明的画幅/禁止项矛盾。校验失败需按错误修正后重新提交。`,
    ].join("\n\n");
  }
  return [
    "你是独立无历史评审。用户提出了一个开放式创作问题（无人值守，没有人可以回答）。",
    `请基于用户原始需求、当前画布/时间轴/资产摘要与约束，给出 ${countText}有实质差别的可执行方案，供用户稍后选择。`,
    "每个方案都要：有立得住的创作方向、与另外两个方案在叙事/视觉/节奏等至少一个维度明显不同、给出镜头提纲、能直接用于制作分支成片。",
    `只能调用 reportAlternatives 提交 ${countSentence}方案；不要只返回文本，也不要重复同一句话换词。`,
    `开放式问题：${input.question}`,
    `用户原始需求：${input.requirement}`,
    `实际数据摘要：\n${input.context}`,
    `服务端会校验：${countSentence}；两两创作方向不是同一句改写；差别清单不能完全相同；不得与需求声明的画幅/禁止项矛盾。校验失败需按错误修正后重新提交。`,
  ].join("\n\n");
}

function toUsage(usage: Awaited<ReturnType<typeof runSubAgent>>["usage"]) {
  return {
    input: usage.input,
    output: usage.output,
    totalTokens: usage.totalTokens,
    cost: usage.cost.total,
  };
}

/** ACT: 评审失败重试会真实消耗模型调用；持久化累计用量，不硬编码固定 attempts/usage。 */
function addUsage(total: AlternativeReviewRecord["usage"] | undefined, next: NonNullable<AlternativeReviewRecord["usage"]>) {
  return {
    input: (total?.input ?? 0) + (next.input ?? 0),
    output: (total?.output ?? 0) + (next.output ?? 0),
    totalTokens: (total?.totalTokens ?? 0) + (next.totalTokens ?? 0),
    cost: (total?.cost ?? 0) + (next.cost ?? 0),
  };
}

/**
 * 独立评审入口：无历史子 Agent + 严格 reportAlternatives；报告经服务端校验（实质差别/不矛盾）后才算结论。
 * existingOptions 存在时是“主 Agent 提案 + 独立评审打分/修订”，review.source=mainAgent + independentlyScored。
 */
export async function reviewAlternativeOptions(input: AlternativeReviewInput): Promise<AlternativeReviewResult> {
  const context = await alternativeContextSummary(input.cwd, input.canvasPath, input.constraints);
  const source: AlternativeReviewSource = input.existingOptions?.length ? "mainAgent" : "independent";
  const reportSchema = alternativeReportSchemaFor(input.requirement);
  const countText = alternativeOptionCountText(input.requirement) || "按用户授权的数量";
  let attempts = 0;
  let lastError = "";
  let validationErrors: string[] = [];
  let usage: AlternativeReviewRecord["usage"];
  for (let round = 0; round < 2; round++) {
    attempts += 1;
    validationErrors = [];
    let accepted: AlternativeOption[] | undefined;
    const reportTool: ToolDefinition = {
      name: "reportAlternatives",
      label: "提交备选方案",
      description: `提交经服务端校验的${countText}有实质差别的创作方案。必须且只能提交一次；被服务端拒绝时按错误修正后重新提交。`,
      promptSnippet: "只核对方案实质差别后调用 reportAlternatives 提交",
      parameters: z.toJSONSchema(reportSchema, { io: "input", target: "draft-07" }),
      executionMode: "sequential",
      async execute(_toolCallId, params) {
        if (accepted) throw new Error("本次评审已经提交过方案，不能重复提交");
        const parsed = reportSchema.parse(params);
        const options = parsed.options.map(normalizeOption);
        const validation = validateAlternativeOptions(options, input.requirement);
        if (!validation.ok) {
          validationErrors = validation.errors;
          throw new Error(`方案未通过服务端校验：${validation.errors.join("；")}`);
        }
        accepted = options;
        return { content: [{ type: "text", text: `${options.length} 个方案已通过服务端校验，停止继续排查。` }], details: { pass: true } };
      },
    };
    const outcome = await runSubAgent({
      ...input.model,
      cwd: input.cwd,
      name: "备选方案评审",
      task: buildAlternativesTaskPrompt({ question: input.question, requirement: input.requirement, context, ...(input.existingOptions?.length ? { existingOptions: input.existingOptions } : {}) }),
      tools: [reportTool],
      instructions: "## 独立方案评审\n你只做只读评审并提交结构化方案，不执行任何制作动作。报告必须通过服务端校验；被拒绝时按错误修正后重新提交一次。",
      ...(input.canvasPath ? { canvasPath: input.canvasPath } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    }).catch(error => ({ result: { status: "error" as const, result: error instanceof Error ? error.message : String(error), name: "备选方案评审" }, usage: undefined }));
    if (outcome.usage) usage = addUsage(usage, toUsage(outcome.usage));
    if (accepted) {
      return {
        options: accepted,
        review: {
          source,
          question: input.question,
          requirement: input.requirement,
          model: { providerId: input.model.providerId, modelId: input.model.modelId },
          ...(usage ? { usage } : {}),
          reviewedAt: nowIso(),
          validation: { attempts, ok: true, substantivePass: true },
          ...(source === "mainAgent" ? { independentlyScored: true } : {}),
        },
      };
    }
    lastError = outcome.result.status === "error" ? outcome.result.result
      : validationErrors.length ? `方案未通过服务端校验：${validationErrors.join("；")}`
        : "评审子 Agent 没有提交经校验的方案";
  }
  return {
    // 回退不伪装独立评审：保留主 Agent 原方案，明确标注来源并记录错误。
    options: input.existingOptions?.length ? input.existingOptions.map(normalizeOption) : [],
    review: {
      source,
      question: input.question,
      requirement: input.requirement,
      model: { providerId: input.model.providerId, modelId: input.model.modelId },
      ...(usage ? { usage } : {}),
      reviewedAt: nowIso(),
      validation: { attempts, ok: false, substantivePass: false, ...(validationErrors.length ? { errors: validationErrors } : {}) },
      ...(source === "mainAgent" ? { independentlyScored: false } : {}),
      notes: lastError.slice(0, 1000),
    },
    error: lastError,
  };
}

/** 开放式问题是否属于创作歧义（需要备选方案分支）；非创作类问题仍按普通无人值守提问处理。 */
const creativeCuePattern = /创作|创意|方案|风格|方向|基调|氛围|叙事|剧情|故事|结尾|结局|角色|场景|镜头语言|视觉|画风|节奏|内容方向|brief|创意方向|故事线|情绪/i;
/** 技术/导出参数选择（格式、码率、分辨率等）不是创作歧义：不能据此建备选方案分支。 */
const technicalCuePattern = /封装|容器|格式|码率|比特率|编码|转码|分辨率|帧率|帧数|压缩|文件大小|体积|导出参数|输出参数|接口|供应商|预算|费用|清晰度/i;

/**
 * ACT: 仅开放式创作歧义才建立备选方案分支；纯技术/导出参数问题直接拒绝并引导用普通 askUser。
 * 同时含创作词与技术词时按创作歧义处理（例如“片长 30 秒还是 60 秒”属于创作节奏选择）。
 */
export function isCreativeAmbiguity(input: { title?: string; question?: string }) {
  const text = `${input.title ?? ""}\n${input.question ?? ""}`.trim();
  if (!text || !creativeCuePattern.test(text)) return false;
  if (technicalCuePattern.test(text) && !/[创作创意风格叙事剧情故事角色场景镜头语言画风氛围基调结局结尾内容方向创意方向故事线]/i.test(text)) return false;
  return true;
}

/** ACT: 建支入口统一的服务端门槛；createAlternatives 工具与提问桥都走同一判定。 */
export function assertCreativeAmbiguity(input: { title?: string; question?: string }) {
  if (isCreativeAmbiguity(input)) return;
  throw Object.assign(new Error("该问题不是开放式创作歧义（属于功能/技术/参数选择），不能建立备选方案分支；请直接用 askUser 让用户确认具体参数或按默认值继续"), {
    status: 409,
    code: "AGENT_ALTERNATIVES_NOT_CREATIVE_AMBIGUITY",
    data: { question: input.question?.slice(0, 500) ?? "" },
  });
}

/** 兼容旧入口：只给 id/title/brief 的调用方（例如 createAlternatives 工具）也能建分支。 */
export function normalizeAlternativeOptions(options: AlternativeOption[]) {
  return options.map(option => normalizeOption({
    ...option,
    creativeDirection: option.creativeDirection ?? option.brief,
    keyDifferences: option.keyDifferences?.length ? option.keyDifferences : [`${option.title}：与同批其他方案在创作方向与镜头上不同`],
    shotOutline: option.shotOutline?.length ? option.shotOutline : [option.brief.slice(0, 300)],
  }));
}
