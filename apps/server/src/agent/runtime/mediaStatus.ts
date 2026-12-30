import type { ToolMediaSummary } from "@easyvideogen/tools-scaffold/runtime";

const mediaToolNames = new Set(["generateImage", "generateVideo", "generateMediaBatch"]);

export function mediaSummary(toolName: string, status: "running" | "success" | "error" | "interrupted", result: string, details: unknown): ToolMediaSummary | undefined {
  if (!mediaToolNames.has(toolName)) return undefined;
  const record = details && typeof details === "object" && !Array.isArray(details) ? details as Record<string, unknown> : undefined;
  if (record?.blocked === true) {
    const reason = typeof record.reason === "string" ? record.reason : "blocked";
    if (reason === "confirmationPending" || reason === "confirmationRequired") return { state: "waitingConfirmation", reason };
    if (reason === "confirmationRejected" || reason === "shotNotApproved" || reason === "contextIrRejected") return { state: "confirmationRejected", reason };
    // ACT: 补充修改意见表示用户要求先改 Prompt，本批按取消处理，等待重新确认。
    if (reason === "supplementRequested") return { state: "canceled", reason };
    // ACT: ContextIR 状态不明时供应商可能已计费；不能按“未开始/预算阻止”展示，必须走状态待核对的统一入口。
    if (reason === "contextIrUnknown") return { state: "unknown", reason };
    return { state: "blocked", reason };
  }
  if (record && (record.pending === true || record.status === "running")) {
    return { state: "pending", artifacts: 0 };
  }
  if (record && (Array.isArray(record.assets) || Array.isArray(record.media))) {
    const assets = Array.isArray(record.assets) ? record.assets : record.media as unknown[];
    return assets.length ? { state: "generated", artifacts: assets.length } : { state: "failed", artifacts: 0 };
  }
  if (record && Array.isArray(record.results)) {
    const items = record.results.filter(item => item && typeof item === "object") as { assets?: unknown; media?: unknown; error?: unknown; pending?: unknown; status?: unknown }[];
    const itemAssets = (item: { assets?: unknown; media?: unknown }) => Array.isArray(item.assets) ? item.assets : Array.isArray(item.media) ? item.media : [];
    const artifacts = items.reduce((total, item) => total + itemAssets(item).length, 0);
    // ACT: 超预算未结算的行只是还在生成，不能算失败；它既不该触发“可以重试”，也不该让整批显示成未完成。
    const pending = items.filter(item => item.pending === true || item.status === "running").length;
    const incompleteItems = items.filter(item => item.pending !== true && item.status !== "running" && (itemAssets(item).length === 0 || typeof item.error === "string"));
    const incomplete = incompleteItems.length;
    // ACT: 批量工具在本地停止后仍正常返回 results；逐条 error 是唯一可用的终态来源。
    // 状态不明优先引导任务中心，不能让 partial/failed 诱导重复生成。
    const errorText = (item: { error?: unknown }) => typeof item.error === "string" ? item.error : "";
    if (incompleteItems.some(item => /任务状态不明|认领产物/.test(errorText(item)))) return { state: "unknown", artifacts, incomplete };
    // ACT: 停止与真实失败可能同时出现；只要有一条是本地停止就保留停止语义，
    // 不能因为不是“全部停止”就把它降级成普通失败，让用户以为还能直接重试。
    const stoppedItems = incompleteItems.filter(item => /已停止生成|任务已取消|用户取消/.test(errorText(item)));
    const stopped = stoppedItems.length > 0;
    if (stopped && stoppedItems.length === incompleteItems.length && !artifacts) return { state: "canceled", incomplete, reason: "interrupted" };
    // ACT: 只要还有在途订单，整批就不能按失败/部分完成引导重试，否则会重复下单。
    if (pending) return { state: "pending", artifacts, incomplete: pending + incomplete };
    if (artifacts && incomplete) return { state: "partial", artifacts, incomplete, ...(stopped ? { reason: "interrupted" } : {}) };
    if (artifacts) return { state: "generated", artifacts };
    if (incomplete) return { state: "failed", artifacts: 0, incomplete, ...(stopped ? { reason: "interrupted" } : {}) };
  }
  // ACT: 工具被中断时可能已经提交过任务；不能断言“没有提交新的生成”，要引导核对任务中心。
  if (status === "interrupted") return { state: "canceled", reason: "interrupted" };
  if (status === "error") {
    if (/任务状态不明|认领产物/.test(result)) return { state: "unknown" };
    // ACT: 任务中心取消的是已提交的任务，不能和“提交前取消预算”共用“本次没有提交新的生成”。
    if (/任务已取消|用户取消/.test(result)) return { state: "canceled", reason: "interrupted" };
    if (/取消预算/.test(result)) return { state: "canceled" };
    return { state: "failed" };
  }
  return undefined;
}
