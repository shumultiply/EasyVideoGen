/**
 * 新闻稿端到端预览：两条已核验证据 → 两个 1 秒镜头 → 2 秒合成 → 交付回执。
 * ACT: 只在测试工作区生成产物；回执绑定两条来源散列，任一输入变化旧回执失效。
 * ACT: 真实成片由服务端导出入口生成；界面只消费实际成片散列与输出回执，不自行填报。
 */
export type VerifiedEvidence = { sourceId: string; text: string; sourceHash: string; assetPath: string; durationSeconds: number };

export type NewsPreviewPlan = {
  shots: { shotId: string; sourceId: string; sourceHash: string; assetPath: string; startSeconds: number; endSeconds: number; text: string }[];
  durationSeconds: number;
  totalDurationSeconds: number;
};

export type NewsPreviewReceipt = {
  outputHash: string;
  shots: { shotId: string; sourceId: string; sourceHash: string }[];
  durationSeconds: number;
};

/** 按采集顺序排列：两条证据各 1 秒，总长 2 秒。 */
export function buildNewsPreviewPlan(input: { evidence: readonly VerifiedEvidence[] }): NewsPreviewPlan {
  if (input.evidence.length !== 2) throw Object.assign(new Error("端到端预览需要恰好两条已核验证据"), { code: "NEWS_PREVIEW_EVIDENCE_COUNT" });
  let cursor = 0;
  const shots = input.evidence.map((item, index) => {
    if (!item.sourceHash) throw Object.assign(new Error(`第 ${index + 1} 条证据缺少来源散列，未核验`), { code: "NEWS_PREVIEW_UNVERIFIED" });
    const shot = {
      shotId: `shot-${index + 1}`,
      sourceId: item.sourceId,
      sourceHash: item.sourceHash,
      assetPath: item.assetPath,
      startSeconds: cursor,
      endSeconds: cursor + item.durationSeconds,
      text: item.text,
    };
    cursor += item.durationSeconds;
    return shot;
  });
  return { shots, durationSeconds: cursor, totalDurationSeconds: cursor };
}

/** 交付回执：冻结输出散列与两条来源散列。 */
export function buildNewsPreviewReceipt(plan: NewsPreviewPlan, outputHash: string): NewsPreviewReceipt {
  return {
    outputHash,
    shots: plan.shots.map(shot => ({ shotId: shot.shotId, sourceId: shot.sourceId, sourceHash: shot.sourceHash })),
    durationSeconds: plan.durationSeconds,
  };
}

/** 回执是否仍有效：任一来源散列变化即失效。 */
export function receiptStillValid(receipt: NewsPreviewReceipt, evidence: readonly VerifiedEvidence[]) {
  const current = new Map(evidence.map(item => [item.sourceId, item.sourceHash]));
  return receipt.shots.every(shot => current.get(shot.sourceId) === shot.sourceHash);
}

/** 已核旁白候选（供人工挑选两句后批准成片）。 */
export type NarrationCandidateForPreview = {
  candidateId: string;
  sourceId: string;
  text: string;
  sourceHash?: string;
  quoteRange?: { start: number; end: number };
};

export type ApprovedNewsNarration = {
  candidateId: string;
  sourceId: string;
  text: string;
  sourceHash: string;
  quoteRange: { start: number; end: number };
};

/**
 * 人工批准的旁白草稿：只接受当前已核候选里的恰好两句，并各自带来源与引用区间。
 * 未核验、来源重复或数量不对都不能发起成片导出。
 */
export function approvedNewsNarration(input: {
  candidates: readonly NarrationCandidateForPreview[];
  selectedCandidateIds: readonly string[];
}): ApprovedNewsNarration[] {
  if (new Set(input.selectedCandidateIds).size !== 2) throw Object.assign(new Error("预览成片需要恰好两句已核旁白"), { code: "NEWS_PREVIEW_EVIDENCE_COUNT" });
  const selected = input.candidates.filter(candidate => input.selectedCandidateIds.includes(candidate.candidateId));
  if (selected.length !== 2) throw Object.assign(new Error("已选旁白不在当前已核候选里，请重新选择"), { code: "NEWS_PREVIEW_UNVERIFIED" });
  return selected.map(candidate => {
    if (!candidate.sourceHash) throw Object.assign(new Error(`旁白「${candidate.candidateId}」缺少来源散列，未核验`), { code: "NEWS_PREVIEW_UNVERIFIED" });
    const range = candidate.quoteRange;
    if (!range || !Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < 0 || range.end <= range.start) {
      throw Object.assign(new Error(`旁白「${candidate.candidateId}」缺少来源引用区间，未核验`), { code: "NEWS_PREVIEW_UNVERIFIED" });
    }
    return {
      candidateId: candidate.candidateId,
      sourceId: candidate.sourceId,
      text: candidate.text,
      sourceHash: candidate.sourceHash,
      quoteRange: { start: range.start, end: range.end },
    };
  });
}

/** 真实成片里每个镜头对应的来源证据。 */
export type NewsPreviewShotEvidence = {
  shotId: string;
  sourceId: string;
  candidateId: string;
  text: string;
  sourceHash: string;
  assetPath: string;
  startSeconds: number;
  endSeconds: number;
};

/** 证据片段引用：源散列、起止 ticks 与目标 clipId；来源变化时只作废命中引用。 */
export type NewsEvidenceReference = {
  shotId: string;
  sourceId: string;
  sourceHash: string;
  startTicks: number;
  endTicks: number;
  clipId: string;
  status: "ready" | "pendingCheck";
};

/** 服务端真实预览导出返回：成片实际散列、落盘回执、镜头来源与可定位的证据引用。 */
export type NewsPreviewExportResult = {
  exportTaskId: string;
  outputPath: string;
  outputHash: string;
  receiptPath: string;
  receipt: {
    outputHash: string;
    planHash: string;
    createdAt: string;
    probe?: { durationSeconds?: number; frameCount?: number; width?: number; height?: number };
  };
  durationSeconds: number;
  frameCount: number;
  shots: NewsPreviewShotEvidence[];
  /** 服务端按预览时间轴片段记录的证据引用；旧回执可能没有。 */
  references?: NewsEvidenceReference[];
};

/** 成片回执是否仍与当前已核候选一致：任一来源被撤权/改写即失效。 */
export function newsReceiptStillValid(result: Pick<NewsPreviewExportResult, "shots">, candidates: readonly NarrationCandidateForPreview[]) {
  if (!result.shots.length) return false;
  return result.shots.every(shot => candidates.some(candidate => candidate.candidateId === shot.candidateId
    && candidate.sourceId === shot.sourceId
    && !!candidate.sourceHash
    && candidate.sourceHash === shot.sourceHash));
}

export type NewsReceiptReconciliation = {
  /** 逐条引用的当前状态：只有命中的片段变成 pendingCheck，其它片段散列与状态保持原样。 */
  references: NewsEvidenceReference[];
  pendingSourceIds: string[];
  pendingShotIds: string[];
  /** 存在待核对引用时成片发布 0，只提示人工核对。 */
  published: number;
  /** 来源变化不自动重生成成片。 */
  regenerated: 0;
  valid: boolean;
};

/**
 * 来源变化时只作废命中引用：按证据片段重算当前已核候选的来源散列，命中项置为待核对；
 * 未命中的引用保持原散列与可定位目标。待核对期间发布数为 0，也不自动重生成。
 */
export function reconcileNewsReceiptReferences(input: {
  references: readonly NewsEvidenceReference[];
  candidates: readonly NarrationCandidateForPreview[];
}): NewsReceiptReconciliation {
  const references = input.references.map(reference => {
    const stillReady = input.candidates.some(candidate => candidate.sourceId === reference.sourceId
      && !!candidate.sourceHash
      && candidate.sourceHash === reference.sourceHash);
    return { ...reference, status: stillReady ? "ready" as const : "pendingCheck" as const };
  });
  const pending = references.filter(reference => reference.status === "pendingCheck");
  return {
    references,
    pendingSourceIds: [...new Set(pending.map(reference => reference.sourceId))],
    pendingShotIds: pending.map(reference => reference.shotId),
    published: pending.length ? 0 : references.length,
    regenerated: 0,
    valid: pending.length === 0,
  };
}

/** 从回执读取可定位证据引用；旧回执缺 references 时返回空数组，由调用方按整份回执校验兜底。 */
export function newsReceiptReferences(result: Pick<NewsPreviewExportResult, "references">): NewsEvidenceReference[] {
  return Array.isArray(result.references) ? result.references.map(reference => ({ ...reference })) : [];
}

/** 新闻证据条目：每条引用一个来源与目标时间轴片段，含起止 ticks；被撤/待核对用于跳回对应镜头。 */
export type NewsEvidenceEntry = {
  sourceId: string;
  clipId: string;
  startTicks: number;
  endTicks: number;
  status: "ready" | "pendingCheck";
};

export type NewsEvidenceLocateTarget = { clipId: string; ticks: number; endTicks?: number };

/**
 * 从被撤（待核对）证据条目跳回新闻镜头：取该来源第一条待核对片段，把目标 clipId 与 startTicks 交给现有时间轴定位动作。
 * 定位后播放头落到 startTicks；保留编辑草稿与其它选中来源，不写盘。
 */
export function locateRevokedNewsEvidence(input: {
  entries: readonly NewsEvidenceEntry[];
  sourceId: string;
  locate: (target: NewsEvidenceLocateTarget) => void;
  draft?: string;
  selectedSourceIds?: readonly string[];
}): {
  located?: { sourceId: string; clipId: string; startTicks: number; endTicks: number };
  entries: readonly NewsEvidenceEntry[];
  draft?: string;
  selectedSourceIds: readonly string[];
  writes: 0;
} {
  const affected = input.entries
    .filter(entry => entry.sourceId === input.sourceId && entry.status === "pendingCheck")
    .sort((left, right) => left.startTicks - right.startTicks)[0];
  if (affected) input.locate({ clipId: affected.clipId, ticks: affected.startTicks, endTicks: affected.endTicks });
  return {
    ...(affected ? { located: { sourceId: affected.sourceId, clipId: affected.clipId, startTicks: affected.startTicks, endTicks: affected.endTicks } } : {}),
    entries: input.entries,
    ...(input.draft !== undefined ? { draft: input.draft } : {}),
    selectedSourceIds: input.selectedSourceIds ?? [],
    writes: 0,
  };
}
