import type { AgentToolCall } from "@easyvideogen/server/agent/types";

export const mediaToolNames = new Set(["generateImage", "generateVideo", "generateMediaBatch"]);
export const mediaQualityWarningPattern = /(?:质量提示|警告)[：:]/;

export type ToolOutcome = "success" | "partial" | "pending" | "failed" | "running" | "interrupted" | "waiting" | "canceled" | "unknown" | "blocked";

function blockedOutcome(reason: string): ToolOutcome {
  if (reason === "confirmationPending" || reason === "confirmationRequired") return "waiting";
  if (reason === "confirmationRejected" || reason === "shotNotApproved" || reason === "contextIrRejected") return "canceled";
  // ACT: 补充修改意见表示用户要求先改 Prompt，本批按取消处理，等待重新确认。
  if (reason === "supplementRequested") return "canceled";
  // ACT: ContextIR 状态不明不等于未开始；供应商可能已计费，必须显示为待核对，避免用户直接重试。
  if (reason === "contextIrUnknown") return "unknown";
  return "blocked";
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 兼容没有结构化 media 字段的旧会话；新会话优先使用运行时写入的 attempt.media。 */
function legacyMediaOutcome(attempt: AgentToolCall): ToolOutcome {
  const text = attempt.result ?? "";
  if (attempt.status === "error") {
    if (/任务状态不明|认领产物/.test(text)) return "unknown";
    if (/任务已取消|用户取消|取消预算/.test(text)) return "canceled";
    return "failed";
  }
  const parsed = (() => {
    try { return recordValue(JSON.parse(text)); } catch { return undefined; }
  })();
  if (parsed?.blocked === true) return blockedOutcome(typeof parsed.reason === "string" ? parsed.reason : "blocked");
  const hasArtifact = /!\[[^\]]*\]\(|\[(?:查看生成视频|播放生成音频)\]\(|工作区文件：/.test(text);
  const incomplete = /第\s*\d+\s*条失败[：:]|第\s*\d+\s*条：未返回产物/.test(text);
  if (incomplete) return hasArtifact ? "partial" : "failed";
  return hasArtifact ? "success" : "failed";
}

/** 单次工具调用的真实业务终态；状态不明/用户取消/等待确认必须与生成失败分开。 */
export function toolOutcome(attempt: AgentToolCall): ToolOutcome {
  if (attempt.status === "running") return "running";
  if (attempt.status === "interrupted") return "interrupted";
  if (!mediaToolNames.has(attempt.name)) return attempt.status === "error" ? "failed" : "success";
  const media = attempt.media;
  if (media) {
    if (media.state === "generated") return "success";
    if (media.state === "partial") return "partial";
    // ACT: 仍有条目在生成时提示去任务中心查看，不能给“可以重试”的建议。
    if (media.state === "pending") return "pending";
    if (media.state === "waitingConfirmation") return "waiting";
    if (media.state === "confirmationRejected" || media.state === "canceled") return "canceled";
    if (media.state === "unknown") return "unknown";
    if (media.state === "blocked") return "blocked";
    return "failed";
  }
  return legacyMediaOutcome(attempt);
}

/** 归组只把真实成功封口；部分生成、等待确认、取消和状态不明都允许下一次重试进入同一纠正链。 */
export function toolSucceeded(attempt: AgentToolCall): boolean {
  return toolOutcome(attempt) === "success";
}
