/**
 * 导出前编译检查：把缺引用、版本、路径与规格问题投影成统一的 ok / issues。
 * ACT: 只做只读预检，不启动编码、不改源文件；CLI 与 Agent 共用同一份结论。
 */
export type ExportCheckIssue = {
  code: string;
  severity: "error" | "warning";
  message: string;
  clipId?: string;
  fieldPath?: string;
};

export type ExportCompileCheck = {
  ok: boolean;
  issues: ExportCheckIssue[];
  /** 本次只是只读检查：编码进程数恒为 0，源文件不被改写。 */
  encodeStarted: false;
  sourceUnchanged: true;
};

export type ExportCheckInput = {
  /** 缺失素材（clipId + 资产路径）。 */
  missingAssets?: readonly { clipId: string; assetPath?: string; reason?: string }[];
  /** 来源身份无法恢复的片段。 */
  sourceIdentityMissing?: readonly { clipId: string; reason?: string }[];
  /** 时间轴快照 revision 校验失败。 */
  revisionIssue?: { code: string; message: string };
  /** 规格/交付核验问题。 */
  deliveryIssues?: readonly { code: string; message: string; severity?: string; fieldPath?: string; clipId?: string }[];
  /** 警告原样透传，不算失败。 */
  warnings?: readonly { code: string; message: string; clipId?: string }[];
};

export function compileExportCheck(input: ExportCheckInput): ExportCompileCheck {
  const issues: ExportCheckIssue[] = [];
  for (const item of input.missingAssets ?? []) {
    issues.push({
      code: "missingAsset",
      severity: "error",
      message: `片段 ${item.clipId} 引用的素材不可用${item.assetPath ? `：${item.assetPath}` : ""}${item.reason ? `（${item.reason}）` : ""}`,
      clipId: item.clipId,
      ...(item.assetPath ? { fieldPath: `clips.${item.clipId}.assetRef.path` } : {}),
    });
  }
  for (const item of input.sourceIdentityMissing ?? []) {
    issues.push({
      code: "sourceIdentityMissing",
      severity: "error",
      message: `片段 ${item.clipId} 无法恢复来源身份${item.reason ? `：${item.reason}` : ""}`,
      clipId: item.clipId,
      fieldPath: `clips.${item.clipId}.assetRef`,
    });
  }
  if (input.revisionIssue) {
    issues.push({ code: input.revisionIssue.code, severity: "error", message: input.revisionIssue.message, fieldPath: "timelineRevision" });
  }
  for (const item of input.deliveryIssues ?? []) {
    const severity = item.severity === "warning" ? "warning" : "error";
    issues.push({
      code: item.code,
      severity,
      message: item.message,
      ...(item.clipId ? { clipId: item.clipId } : {}),
      ...(item.fieldPath ? { fieldPath: item.fieldPath } : {}),
    });
  }
  for (const item of input.warnings ?? []) {
    issues.push({ code: item.code, severity: "warning", message: item.message, ...(item.clipId ? { clipId: item.clipId } : {}) });
  }
  return {
    ok: !issues.some(issue => issue.severity === "error"),
    issues,
    encodeStarted: false,
    sourceUnchanged: true,
  };
}
