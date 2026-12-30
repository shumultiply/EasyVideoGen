import { createHash } from "node:crypto";

/**
 * 冻结评测证据：需求条目绑定原句片段、可观察项、来源散列、摘录散列、范围与人工确认。
 * ACT: 复核只接受与当前输出散列一致的事实；未测项只能 unknown，原始需求只读。
 */
export type ReviewRequirement = {
  requirementId: string;
  /** 需求原句片段；只读，不允许复核阶段改写。 */
  quote: string;
  observable: string;
  sourceHash: string;
  excerptHash: string;
  range?: { startSeconds: number; endSeconds: number };
  confirmedByHuman: boolean;
};

export type ReviewRequirementView = Readonly<ReviewRequirement>;

export function hashText(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function createRequirement(input: { requirementId: string; quote: string; observable: string; sourceText: string; excerpt: string; range?: { startSeconds: number; endSeconds: number }; confirmedByHuman: boolean }): ReviewRequirementView {
  return Object.freeze({
    requirementId: input.requirementId,
    quote: input.quote,
    observable: input.observable,
    sourceHash: hashText(input.sourceText),
    excerptHash: hashText(input.excerpt),
    ...(input.range ? { range: { ...input.range } } : {}),
    confirmedByHuman: input.confirmedByHuman,
  });
}

export type EvidenceVerdictStatus = "resolved" | "persists" | "unknown";

export type FrozenEvidence = {
  requirementId: string;
  outputHash: string;
  status: EvidenceVerdictStatus;
  detail?: string;
  measuredAt?: number;
};

/** 复核：证据绑定的输出散列必须与当前输出一致，否则旧结论失效。 */
export function recheckEvidence(input: {
  currentOutputHash: string;
  evidence: readonly FrozenEvidence[];
  requirementId: string;
  hasMeasurement?: boolean;
}): { status: EvidenceVerdictStatus; stale: boolean; reason?: string } {
  if (input.hasMeasurement === false) return { status: "unknown", stale: false, reason: "未测到该需求对应的可观察项" };
  const matching = input.evidence.filter(item => item.requirementId === input.requirementId);
  const current = matching.find(item => item.outputHash === input.currentOutputHash);
  if (!current) {
    const staleOnly = matching.length > 0;
    return { status: "unknown", stale: staleOnly, reason: staleOnly ? "证据绑定的是旧输出，已失效" : "没有该需求的证据" };
  }
  return { status: current.status, stale: false, ...(current.detail ? { reason: current.detail } : {}) };
}

/** 人工确认：没有人工确认的需求不能算通过。 */
export function requirementPassed(input: { requirement: ReviewRequirement; verdict: { status: EvidenceVerdictStatus; stale: boolean } }) {
  return input.requirement.confirmedByHuman && !input.verdict.stale && input.verdict.status === "resolved";
}

/** 原始需求只读：尝试改写返回拒绝并保留原值。 */
export function immutableRequirement(requirement: ReviewRequirementView) {
  return {
    requirement,
    write(): never {
      throw Object.assign(new Error("原始需求是只读证据，复核不能改写需求原句"), { code: "REVIEW_REQUIREMENT_READONLY" });
    },
  };
}

/** 汇总：任一未测或失效只记 unknown，保守结论；全部通过才 passed。 */
export function summarizeReview(input: { requirements: readonly ReviewRequirementView[]; verdicts: readonly { requirementId: string; status: EvidenceVerdictStatus; stale: boolean }[] }) {
  const rows = input.requirements.map(requirement => {
    const verdict = input.verdicts.find(item => item.requirementId === requirement.requirementId) ?? { requirementId: requirement.requirementId, status: "unknown" as const, stale: false };
    return { requirementId: requirement.requirementId, passed: requirementPassed({ requirement, verdict }), status: verdict.status, stale: verdict.stale };
  });
  return { passed: rows.every(row => row.passed), rows };
}
