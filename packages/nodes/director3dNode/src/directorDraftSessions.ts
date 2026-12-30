import type { SceneDocument } from "./scene";
import type { DirectorPlan } from "./sceneAnimation";
import { applyDirectorDraftOperations, directorDraftEditSchema, type DirectorDraftDocument, type DirectorDraftEditOperation } from "./agentTools";
import { sha256Hex } from "./modelVersions";

/**
 * 导演编辑草稿的宿主会话：只存在于当前节点内存，按 draftId 隔离，闲置 30 分钟失效。
 * ACT: 草稿不写磁盘；提交由 commitDraft 校验预览票据后写新版本，丢弃只释放内存。
 */

export type DirectorDraftBase = { canvasRevision: string; modelHash: string; draftRevision: number };

export type DirectorDraftPreview = { previewId: string; draftVersion: number; previewHash: string; createdAt: number };

/** 独立人工批准：只由面板确认动作签发，绑定草稿、节点、会话、目标方案、版本、代次与候选散列。 */
export type DirectorDraftApproval = {
  approvalId: string;
  draftId: string;
  nodeId: string;
  session: string;
  targetPlanId?: string;
  draftVersion: number;
  previewId: string;
  previewHash: string;
  epoch: number;
  createdAt: number;
  expiresAt: number;
};

export type DirectorDraftRecord = {
  draftId: string;
  nodeId: string;
  session: string;
  planId?: string;
  base: DirectorDraftBase;
  document: DirectorDraftDocument;
  draftVersion: number;
  lastAccess: number;
  lastChangedPaths: string[];
  previews: Map<string, DirectorDraftPreview>;
};

export const directorDraftIdleMs = 30 * 60 * 1000;
export const directorDraftApprovalTtlMs = 5 * 60 * 1000;

function draftError(code: string, message: string, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

function sameBase(left: DirectorDraftBase, right: DirectorDraftBase) {
  return left.canvasRevision === right.canvasRevision && left.modelHash === right.modelHash && left.draftRevision === right.draftRevision;
}

export class DirectorDraftSessions {
  private readonly drafts = new Map<string, DirectorDraftRecord>();
  private readonly approvals = new Map<string, DirectorDraftApproval>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** 开启独立草稿：基线不符直接拒绝；每次开启都是新的 draftId，互不共享内存。 */
  begin(input: {
    nodeId: string;
    session: string;
    scene: SceneDocument;
    plan: DirectorPlan;
    planId?: string;
    base: DirectorDraftBase;
    current: DirectorDraftBase;
  }) {
    if (!sameBase(input.base, input.current)) {
      throw draftError("DIRECTOR_DRAFT_BASE_STALE", "导演文档基线已变化，请重新读取后再开启草稿");
    }
    const draftId = crypto.randomUUID();
    const record: DirectorDraftRecord = {
      draftId,
      nodeId: input.nodeId,
      session: input.session,
      ...(input.planId ? { planId: input.planId } : {}),
      base: { ...input.base },
      document: structuredClone({ scene: input.scene, plan: input.plan }),
      draftVersion: 0,
      lastAccess: this.now(),
      lastChangedPaths: [],
      previews: new Map(),
    };
    this.drafts.set(draftId, record);
    return { draftId, draftVersion: 0 as const, ...(record.planId ? { planId: record.planId } : {}) };
  }

  /** 读取本人草稿：跨会话、已到期、已丢弃一律拒绝，并在读取时刷新闲置计时。 */
  read(input: { draftId: string; session: string; now?: number }) {
    const record = this.require(input.draftId, input.session, input.now);
    return {
      draftId: record.draftId,
      planId: record.planId,
      base: { ...record.base },
      draftVersion: record.draftVersion,
      document: structuredClone(record.document),
    };
  }

  /** 原子批量编辑：基线/版本不符拒绝；成功后版本只加一，并作废全部旧预览。 */
  edit(input: { draftId: string; session: string; baseDraftVersion: number; operations: readonly DirectorDraftEditOperation[]; base?: DirectorDraftBase; now?: number }) {
    const record = this.require(input.draftId, input.session, input.now);
    this.requireBase(record, input.base);
    if (input.baseDraftVersion !== record.draftVersion) {
      throw draftError("DIRECTOR_DRAFT_VERSION_CONFLICT", "草稿版本已变化，请重新读取后再提交修改");
    }
    const parsed = directorDraftEditSchema.parse({ operations: input.operations });
    const result = applyDirectorDraftOperations(record.document, parsed.operations);
    record.document = result.draft;
    record.draftVersion += 1;
    record.lastChangedPaths = result.changedPaths;
    record.previews.clear();
    this.dropApprovals(record.draftId);
    return { draftVersion: record.draftVersion, changedPaths: [...result.changedPaths], validation: result.validation };
  }

  /** 生成预览票据：绑定当前草稿版本与候选内容散列；草稿再变或重复提交都会失效。 */
  async preview(input: { draftId: string; session: string; base?: DirectorDraftBase; now?: number }) {
    const record = this.require(input.draftId, input.session, input.now);
    this.requireBase(record, input.base);
    const previewId = `draft-preview-${crypto.randomUUID()}`;
    const previewHash = await sha256Hex(JSON.stringify([record.draftVersion, record.document]));
    record.previews.set(previewId, { previewId, draftVersion: record.draftVersion, previewHash, createdAt: this.now() });
    return { previewId, previewHash, draftVersion: record.draftVersion, changedPaths: [...record.lastChangedPaths], ...(record.planId ? { planId: record.planId } : {}) };
  }

  /** 校验预览票据仍对应当前草稿；旧票据（版本或候选散列不符）拒绝，且不消耗有效票据。 */
  checkPreview(input: { draftId: string; session: string; previewId: string; previewHash: string; now?: number }) {
    const record = this.require(input.draftId, input.session, input.now);
    const ticket = record.previews.get(input.previewId);
    if (!ticket) throw draftError("DIRECTOR_DRAFT_PREVIEW_STALE", "预览不存在、已提交过或草稿已修改，请重新预览后再提交");
    if (ticket.draftVersion !== record.draftVersion || ticket.previewHash !== input.previewHash) {
      throw draftError("DIRECTOR_DRAFT_PREVIEW_STALE", "草稿在预览后已修改，请重新预览后再提交");
    }
    return true;
  }

  /**
   * 人工批准：只在真实面板确认时签发，绑定会话、节点、草稿版本、目标方案、代次与候选散列。
   * ACT: 预览票据只是差异摘要，不能直接提交；批准只能被 commit 原子领取一次。
   */
  approve(input: { draftId: string; session: string; previewId: string; previewHash: string; draftVersion?: number; epoch?: number; now?: number }) {
    const at = input.now ?? this.now();
    const record = this.require(input.draftId, input.session, at);
    if (input.draftVersion !== undefined && input.draftVersion !== record.draftVersion) {
      throw draftError("DIRECTOR_DRAFT_VERSION_CONFLICT", "草稿版本已变化，本次确认没有生效；请重新预览");
    }
    this.checkPreview({ draftId: input.draftId, session: input.session, previewId: input.previewId, previewHash: input.previewHash, now: at });
    const approval: DirectorDraftApproval = {
      approvalId: `draft-approval-${crypto.randomUUID()}`,
      draftId: record.draftId,
      nodeId: record.nodeId,
      session: record.session,
      ...(record.planId ? { targetPlanId: record.planId } : {}),
      draftVersion: record.draftVersion,
      previewId: input.previewId,
      previewHash: input.previewHash,
      epoch: input.epoch ?? 0,
      createdAt: at,
      expiresAt: at + directorDraftApprovalTtlMs,
    };
    this.approvals.set(approval.approvalId, approval);
    return { ...approval };
  }

  /**
   * 提交草稿：必须持有面板签发的人工批准，校验会话、节点、版本、目标方案、代次与候选散列后原子领取。
   * ACT: 写入与画布引用切换由宿主完成；领取在写前发生，并发提交只有一个能拿到批准，写失败也不会被复用。
   */
  async commit(input: {
    draftId: string;
    session: string;
    draftVersion: number;
    previewId?: string;
    previewHash: string;
    approvalId?: string;
    epoch?: number;
    base?: DirectorDraftBase;
    now?: number;
    write: (document: DirectorDraftDocument, previewHash: string) => Promise<{ revision: string; modelHash: string; transactionId: string }>;
  }) {
    const at = input.now ?? this.now();
    const record = this.require(input.draftId, input.session, at);
    this.requireBase(record, input.base);
    const approval = this.takeApproval(record, input, at);
    record.previews.delete(approval.previewId);
    const document = structuredClone(record.document);
    return input.write(document, approval.previewHash);
  }

  /** 节点当前有效草稿投影：取最近访问且未过期的草稿及当前版本的有效预览，供面板展示。 */
  activeDraft(nodeId: string, now = this.now()) {
    let latest: DirectorDraftRecord | undefined;
    for (const record of this.drafts.values()) {
      if (record.nodeId !== nodeId) continue;
      if (now - record.lastAccess > directorDraftIdleMs) continue;
      if (!latest || record.lastAccess >= latest.lastAccess) latest = record;
    }
    if (!latest) return undefined;
    const preview = [...latest.previews.values()].filter(ticket => ticket.draftVersion === latest!.draftVersion).at(-1);
    return {
      draftId: latest.draftId,
      session: latest.session,
      ...(latest.planId ? { planId: latest.planId } : {}),
      draftVersion: latest.draftVersion,
      changedPaths: [...latest.lastChangedPaths],
      previewStale: latest.lastChangedPaths.length > 0 && !preview,
      ...(preview ? { previewId: preview.previewId, previewHash: preview.previewHash } : {}),
    };
  }

  /** 人工界面确认：只接受本节点当前草稿的有效预览，批准仍绑定该草稿的会话与目标方案。 */
  approveForNode(input: { nodeId: string; draftId: string; previewId: string; previewHash: string; draftVersion?: number; epoch?: number; now?: number }) {
    const record = this.drafts.get(input.draftId);
    if (!record || record.nodeId !== input.nodeId) throw draftError("DIRECTOR_DRAFT_NOT_FOUND", "草稿不存在或已被丢弃", 404);
    return this.approve({
      draftId: input.draftId,
      session: record.session,
      previewId: input.previewId,
      previewHash: input.previewHash,
      ...(input.draftVersion !== undefined ? { draftVersion: input.draftVersion } : {}),
      ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  /** 人工丢弃本节点草稿：只释放内存与待用批准，不改模型。 */
  discardForNode(input: { nodeId: string; draftId: string }) {
    const record = this.drafts.get(input.draftId);
    if (!record || record.nodeId !== input.nodeId) throw draftError("DIRECTOR_DRAFT_NOT_FOUND", "草稿不存在或已被丢弃", 404);
    this.dropApprovals(record.draftId);
    this.drafts.delete(record.draftId);
    return true;
  }

  /** 丢弃草稿：只允许本人会话；基线或归属不符时明确拒绝。 */
  discard(input: { draftId: string; session: string; base?: DirectorDraftBase }) {
    const record = this.drafts.get(input.draftId);
    if (!record) throw draftError("DIRECTOR_DRAFT_NOT_FOUND", "草稿不存在或已被丢弃", 404);
    if (record.session !== input.session) throw draftError("DIRECTOR_DRAFT_FOREIGN_SESSION", "草稿属于另一个会话，不能丢弃", 403);
    this.requireBase(record, input.base);
    this.dropApprovals(input.draftId);
    this.drafts.delete(input.draftId);
    return true;
  }

  /** 节点关闭/卸载时释放该节点的全部草稿引用，不写盘。 */
  releaseNode(nodeId: string) {
    let released = 0;
    for (const [draftId, record] of this.drafts) {
      if (record.nodeId !== nodeId) continue;
      this.dropApprovals(draftId);
      this.drafts.delete(draftId);
      released += 1;
    }
    return released;
  }

  get size() {
    return this.drafts.size;
  }

  private dropApprovals(draftId: string) {
    for (const [approvalId, approval] of this.approvals) {
      if (approval.draftId === draftId) this.approvals.delete(approvalId);
    }
  }

  /** 原子领取允许提交的批准：校验绑定关系后才删除，任一项不符都拒绝且不写入。 */
  private takeApproval(record: DirectorDraftRecord, input: { approvalId?: string; previewId?: string; previewHash: string; draftVersion: number; epoch?: number }, at: number) {
    const matches = input.approvalId
      ? [this.approvals.get(input.approvalId)].filter((approval): approval is DirectorDraftApproval => Boolean(approval))
      : [...this.approvals.values()].filter(approval => approval.draftId === record.draftId && approval.session === record.session && approval.previewHash === input.previewHash && (!input.previewId || approval.previewId === input.previewId));
    // 同一预览重复确认时以最近一次确认为准；旧批准在版本或代次变化后仍会被拒绝。
    const approval = matches.sort((left, right) => right.createdAt - left.createdAt)[0];
    if (!approval) {
      // 预览已消费、草稿已修改或版本不符时仍按旧票据失效报错；预览有效但没有人工确认才是缺批准。
      const ticket = input.previewId ? record.previews.get(input.previewId) : undefined;
      if (!ticket || ticket.draftVersion !== record.draftVersion || ticket.previewHash !== input.previewHash) {
        throw draftError("DIRECTOR_DRAFT_PREVIEW_STALE", "预览已失效或草稿版本已变化，本次提交没有写入；请重新预览");
      }
      throw draftError("DIRECTOR_DRAFT_APPROVAL_REQUIRED", "草稿还没有人工确认，本次提交没有写入；请先在导演台确认预览");
    }
    if (approval.session !== record.session || approval.nodeId !== record.nodeId || approval.draftId !== record.draftId) {
      throw draftError("DIRECTOR_DRAFT_APPROVAL_FOREIGN", "确认不属于当前会话或节点，本次提交没有写入", 403);
    }
    if (approval.draftVersion !== record.draftVersion || input.draftVersion !== record.draftVersion) {
      throw draftError("DIRECTOR_DRAFT_APPROVAL_STALE", "草稿在确认后已变化，本次提交没有写入；请重新预览并确认");
    }
    if ((approval.targetPlanId ?? "") !== (record.planId ?? "")) {
      throw draftError("DIRECTOR_DRAFT_APPROVAL_STALE", "目标方案已变化，本次提交没有写入；请重新开启草稿");
    }
    if (input.epoch !== undefined && input.epoch !== approval.epoch) {
      throw draftError("DIRECTOR_DRAFT_APPROVAL_STALE", "人工接管后旧确认已失效，本次提交没有写入；请重新预览并确认");
    }
    if (at > approval.expiresAt) {
      this.approvals.delete(approval.approvalId);
      throw draftError("DIRECTOR_DRAFT_APPROVAL_EXPIRED", "人工确认已过期，本次提交没有写入；请重新确认");
    }
    const ticket = record.previews.get(approval.previewId);
    if (!ticket || ticket.draftVersion !== record.draftVersion || ticket.previewHash !== input.previewHash || approval.previewHash !== input.previewHash) {
      this.approvals.delete(approval.approvalId);
      throw draftError("DIRECTOR_DRAFT_PREVIEW_STALE", "预览已失效或草稿版本已变化，本次提交没有写入；请重新预览");
    }
    this.approvals.delete(approval.approvalId);
    return approval;
  }

  private requireBase(record: DirectorDraftRecord, base: DirectorDraftBase | undefined) {
    if (base && !sameBase(record.base, base)) throw draftError("DIRECTOR_DRAFT_BASE_STALE", "草稿基线已变化，请重新读取后再操作");
  }

  private require(draftId: string, session: string, now = this.now()) {
    const record = this.drafts.get(draftId);
    if (!record) throw draftError("DIRECTOR_DRAFT_NOT_FOUND", "草稿不存在或已被丢弃", 404);
    if (record.session !== session) throw draftError("DIRECTOR_DRAFT_FOREIGN_SESSION", "草稿属于另一个会话，不能读取或修改", 403);
    if (now - record.lastAccess > directorDraftIdleMs) {
      this.drafts.delete(draftId);
      throw draftError("DIRECTOR_DRAFT_EXPIRED", "草稿闲置超过 30 分钟已失效，请重新开启草稿");
    }
    record.lastAccess = now;
    return record;
  }
}
