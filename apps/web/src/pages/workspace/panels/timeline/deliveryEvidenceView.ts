/**
 * 交付面板只读证据与按问题定位：散列、警告、全解码状态与问题片段位置。
 * ACT: 缺证据显示“未核验”而不是“通过”；展开前正文不含技术路径或堆栈。
 */
export type DeliveryEvidence = {
  inputHash?: string;
  outputHash?: string;
  decodeVerified?: boolean;
  warnings?: readonly { code: string; message: string; clipId?: string }[];
  issues?: readonly { code: string; message: string; clipId?: string; fieldPath?: string; technicalDetail?: string }[];
};

export type EvidenceRow = { key: string; label: string; value: string; tone: "neutral" | "warning" };

/** 证据行：缺失项明确“未核验”。 */
export function evidenceRows(evidence: DeliveryEvidence | undefined): EvidenceRow[] {
  if (!evidence) return [{ key: "evidence", label: "交付证据", value: "未核验", tone: "warning" }];
  const rows: EvidenceRow[] = [
    { key: "outputHash", label: "输出散列", value: evidence.outputHash ?? "未核验", tone: evidence.outputHash ? "neutral" : "warning" },
    { key: "inputHash", label: "输入散列", value: evidence.inputHash ?? "未核验", tone: evidence.inputHash ? "neutral" : "warning" },
    { key: "decode", label: "全解码", value: evidence.decodeVerified === true ? "已核验" : "未核验", tone: evidence.decodeVerified === true ? "neutral" : "warning" },
  ];
  for (const warning of evidence.warnings ?? []) rows.push({ key: `warning:${warning.code}`, label: "需要注意", value: warning.message, tone: "warning" });
  return rows;
}

/** 问题定位：返回问题对应的片段 id；没有位置时明确不可定位。 */
export function locateIssue(issue: { clipId?: string; fieldPath?: string }): { locatable: boolean; clipId?: string; fieldPath?: string } {
  if (issue.clipId) return { locatable: true, clipId: issue.clipId, ...(issue.fieldPath ? { fieldPath: issue.fieldPath } : {}) };
  return { locatable: false, ...(issue.fieldPath ? { fieldPath: issue.fieldPath } : {}) };
}

/** 点击问题后的选择结果：选对 clipId，不改其它状态。 */
export function selectIssueTarget(input: { issue: { clipId?: string; fieldPath?: string }; selectedClipIds: readonly string[] }): { selection: string[]; locatable: boolean; changed: boolean } {
  const located = locateIssue(input.issue);
  if (!located.locatable || !located.clipId) return { selection: [...input.selectedClipIds], locatable: false, changed: false };
  return { selection: [located.clipId], locatable: true, changed: true };
}

/** 可折叠技术详情：正文不含技术路径与堆栈。 */
export function publicMessage(issue: { message: string; technicalDetail?: string }) {
  const body = issue.message.split("\n")[0]!.replace(/(?:[A-Za-z]:)?[\\/][\w.\-/\\]+/g, "").replace(/\b(E[A-Z]{3,}|errno)\b:?/g, "").trim();
  return { body: body || "交付核验出现问题，请查看技术详情", detail: issue.technicalDetail ?? "", collapsed: true as const };
}
