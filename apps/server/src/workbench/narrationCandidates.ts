import { createHash } from "node:crypto";

/**
 * 旁白候选：从只读新闻证据里投影出可追溯的候选句，保留来源、引用范围、采集时刻与内容散列。
 * ACT: 只做本地位移，不生成外发内容；未核实状态的候选不能进入发布。
 */
export type NarrationCandidateStatus = "unverified" | "verified";

export type NarrationCandidate = {
  candidateId: string;
  sourceId: string;
  text: string;
  /** 引用在来源正文中的字符区间（半开区间）。 */
  quoteRange: { start: number; end: number };
  capturedAt: string;
  sourceHash: string;
  status: NarrationCandidateStatus;
};

export type NarrationSource = {
  sourceId: string;
  url: string;
  capturedAt: string;
  text: string;
  sourceHash?: string;
};

export function hashNarrationText(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * 把一段正文按句切分并投影成候选：只读、可追溯，不写回来源。
 * ACT: 散列一律从当前正文重算，缓存字段不能给旧内容背书；改写后的候选另起 id 且仍未核实，不冒充原文。
 */
export function projectNarrationCandidates(sources: readonly NarrationSource[]): NarrationCandidate[] {
  const candidates: NarrationCandidate[] = [];
  for (const source of sources) {
    const sourceHash = hashNarrationText(source.text);
    // ACT: 引用范围按字符下标记录，用于后续校验来源是否被改动。
    const pattern = /[^。！？!?\n]+[。！？!?]?/g;
    for (const match of source.text.matchAll(pattern)) {
      const text = match[0].trim();
      if (!text) continue;
      const start = match.index ?? 0;
      candidates.push({
        // ACT: 候选 id 带内容散列前缀；同一位置改写后会得到新 id，旧核实结论不能直接复用。
        candidateId: `narration-${source.sourceId}-${start}-${sourceHash.slice(0, 12)}`,
        sourceId: source.sourceId,
        text,
        quoteRange: { start, end: start + match[0].length },
        capturedAt: source.capturedAt,
        sourceHash,
        status: "unverified",
      });
    }
  }
  return candidates;
}

export type CandidateTraceability =
  | { traceable: true; candidate: NarrationCandidate }
  | { traceable: false; reason: "sourceMissing" | "sourceChanged" | "quoteOutOfRange" | "quoteMismatch"; candidateId: string };

/** 追溯校验：来源缺失、正文散列变化、引用越界或裁剪后原句不符都判定失效，只影响对应候选。 */
export function traceNarrationCandidate(candidate: NarrationCandidate, sources: readonly NarrationSource[]): CandidateTraceability {
  const source = sources.find(item => item.sourceId === candidate.sourceId);
  if (!source) return { traceable: false, reason: "sourceMissing", candidateId: candidate.candidateId };
  // ACT: 只认当前正文重算的散列；来源对象里的 sourceHash 可能来自旧缓存，不能作为凭据。
  if (hashNarrationText(source.text) !== candidate.sourceHash) return { traceable: false, reason: "sourceChanged", candidateId: candidate.candidateId };
  const { start, end } = candidate.quoteRange;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > source.text.length || start >= end) {
    return { traceable: false, reason: "quoteOutOfRange", candidateId: candidate.candidateId };
  }
  if (source.text.slice(start, end).trim() !== candidate.text) {
    return { traceable: false, reason: "quoteMismatch", candidateId: candidate.candidateId };
  }
  return { traceable: true, candidate };
}

export function markNarrationVerified(candidate: NarrationCandidate): NarrationCandidate {
  return { ...candidate, status: "verified" };
}

/** 工作台采集证据里的单条来源；只有通过来源核验的正文才投影成可进画布的旁白候选。 */
export type NarrationEvidenceTarget = {
  id: string;
  url?: string;
  finalUrl?: string | null;
  text?: string;
  contentHash?: string | null;
  coverage?: string;
  /** 该来源在本地可用的媒体资产（工作区相对路径）；新闻预览成片需要它，缺失时拒绝导出。 */
  assetPath?: string;
};

export type NarrationEvidence = { collectedAt?: string; targets?: readonly NarrationEvidenceTarget[] };

/**
 * 从工作台采集证据投影已核旁白候选：正文散列必须由当前正文重算且与采集时一致，
 * 采集失败、正文被改写或散列对不上的失效来源一律不返回。
 */
export function verifiedNarrationCandidates(evidence: NarrationEvidence | null | undefined): NarrationCandidate[] {
  const collectedAt = evidence?.collectedAt ?? "";
  const sources: NarrationSource[] = [];
  for (const target of evidence?.targets ?? []) {
    if (target.coverage !== "verified" || typeof target.text !== "string" || !target.text) continue;
    if (typeof target.contentHash !== "string" || target.contentHash !== hashNarrationText(target.text)) continue;
    sources.push({
      sourceId: target.id,
      url: target.finalUrl ?? target.url ?? "",
      capturedAt: collectedAt,
      text: target.text,
    });
  }
  return projectNarrationCandidates(sources)
    .filter(candidate => traceNarrationCandidate(candidate, sources).traceable)
    .map(markNarrationVerified);
}

/** 发布闸：未核实或引用失效的候选一律不进入发布。 */
export function assertNarrationPublishable(input: { candidates: readonly NarrationCandidate[]; sources: readonly NarrationSource[] }) {
  const blocked = input.candidates.filter(candidate => {
    if (candidate.status !== "verified") return true;
    return !traceNarrationCandidate(candidate, input.sources).traceable;
  });
  if (blocked.length) {
    throw Object.assign(new Error(`有 ${blocked.length} 条旁白未核实或引用已失效，本次没有发布`), {
      code: "narrationNotPublishable", status: 409, candidateIds: blocked.map(candidate => candidate.candidateId),
    });
  }
  return { published: input.candidates.length };
}
