import {
  timelineCommandDigest,
  type Timeline,
  type TimelineDiff,
  type TimelineEditCommand,
  type TimelineStagedPreview,
} from "@easyvideogen/node-shared/timeline";

/**
 * 建议接受的唯一判定：只允许「建议绑定的那份预览」在仍然有效时提交。
 *
 * ACT: 建议基于旧草稿时直接作废，不在当前草稿上重放旧命令——手动修改始终优先，
 * 重新生成建议是 Agent/用户的显式动作，不由接受操作隐式补偿。
 */
export type SuggestionAcceptanceFailure = "no-preview" | "preview-invalid" | "command-mismatch";

/** 接受/拒绝都返回同一形状的回执：调用方据此更新复核列表。 */
export interface SuggestionReceipt {
  suggestionId: string;
  status: "applied" | "rejected";
}

export type SuggestionAcceptance =
  | { ok: true; next: Timeline; diff?: TimelineDiff }
  | { ok: false; reason: SuggestionAcceptanceFailure; detail?: string };

export interface SuggestionAcceptanceInput {
  previewId: string | undefined;
  commands: readonly TimelineEditCommand[];
  /** 取出并作废暂存预览；失败时返回原因（草稿已变、画布切换、过期等）。 */
  takePreview: (previewId: string) => { ok: true; preview: TimelineStagedPreview } | { ok: false; message: string };
}

export function decideSuggestionAcceptance(input: SuggestionAcceptanceInput): SuggestionAcceptance {
  if (!input.previewId) return { ok: false, reason: "no-preview" };
  const taken = input.takePreview(input.previewId);
  if (!taken.ok) return { ok: false, reason: "preview-invalid", detail: taken.message };
  if (timelineCommandDigest(taken.preview.commands) !== timelineCommandDigest(input.commands)) {
    return { ok: false, reason: "command-mismatch" };
  }
  const diff = taken.preview.diff;
  return {
    ok: true,
    next: taken.preview.next,
    ...(diff ? { diff } : {}),
  };
}

/** 失败原因转一句用户可读提示：说明发生了什么 + 下一步，不暴露内部命令名。 */
export function suggestionAcceptanceMessage(failure: SuggestionAcceptanceFailure): string {
  switch (failure) {
    case "no-preview":
      return "这条建议没有可用的预览，已作废；请让 Agent 重新生成建议后再接受";
    case "preview-invalid":
      return "建议基于的时间轴已经变化，旧预览不再适用，已作废；请让 Agent 重新生成建议后再接受";
    case "command-mismatch":
      return "建议与预览的命令不一致，已作废；请让 Agent 重新生成建议后再接受";
  }
}
