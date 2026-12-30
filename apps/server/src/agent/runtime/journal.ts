import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentEvent } from "./types";

export type DiagnosticEvent = Extract<AgentEvent, { type: "warning" | "notice" | "error" | "mediaReceipt" }>;
export function isDiagnostic(event: AgentEvent): event is DiagnosticEvent {
  return ["warning", "notice", "error", "mediaReceipt"].includes(event.type);
}
export function recordDiagnostic(history: SessionManager, event: AgentEvent): AgentEvent {
  if (!isDiagnostic(event) || event.eventId) return event;
  // ACT: 同一 blockId 的 warning 是同一问题，事件身份稳定后重复发送和快照回放都能去重。
  const identity = event.type === "warning" && event.blockId ? event.blockId : crypto.randomUUID();
  const saved = { ...event, eventId: `${event.type}:${identity}` };
  history.appendCustomEntry("easyvideogenEvent", saved);
  return saved;
}

/** ACT: 检查点只用于界面展示，不进入模型对话，也不会触发工具执行。 */
export function createReplyJournal(history: SessionManager, runId: string, intervalMs = 60000, onError: (error: unknown) => void = error => console.error("[agent] 保存进度失败", error)) {
  history.appendCustomEntry("easyvideogenRunState", { runId, status: "running" });
  let pending: { key: string; message: AssistantMessage } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!pending) return;
    history.appendCustomEntry("easyvideogenReplyCheckpoint", structuredClone(pending));
    pending = undefined;
  }
  function checkpoint() {
    try { flush(); }
    catch (error) { onError(error); }
  }
  return {
    update(index: number, message: AssistantMessage) {
      pending = { key: `${runId}:${index}`, message };
      if (!timer) {
        checkpoint();
        timer = setTimeout(checkpoint, intervalMs);
      }
    },
    complete(index: number) {
      // ACT: 在 SDK 同步落盘 message_end 之后调用，清掉未完成检查点。
      clearTimeout(timer);
      timer = undefined;
      pending = undefined;
      history.appendCustomEntry("easyvideogenReplyCheckpoint", { key: `${runId}:${index}`, message: null });
    },
    flush,
    finish(status: "completed" | "failed" | "stopped") {
      flush();
      history.appendCustomEntry("easyvideogenRunState", { runId, status });
    },
  };
}

export function restoreReplyCheckpoints(entries: SessionEntry[], activeRunId?: string): SessionEntry[] {
  const latest = new Map<string, string>();
  const finalized = new Set(entries.flatMap(entry => entry.type === "message" && entry.message.role === "assistant"
    ? [`${entry.message.provider}:${entry.message.model}:${entry.message.timestamp}`] : []));
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenReplyCheckpoint") continue;
    const data = entry.data as { key?: string } | undefined;
    if (data?.key) latest.set(data.key, entry.id);
  }
  return entries.map(entry => {
    if (entry.type !== "custom" || entry.customType !== "easyvideogenReplyCheckpoint") return entry;
    const data = entry.data as { key?: string; message?: AssistantMessage | null } | undefined;
    if (!data?.key || !data.message || latest.get(data.key) !== entry.id || (activeRunId && data.key.startsWith(`${activeRunId}:`))) return entry;
    // ACT: 可能在 message_end 已落盘、完成标记未写入时崩溃；用供应商消息时间戳识别同一份回复。
    if (finalized.has(`${data.message.provider}:${data.message.model}:${data.message.timestamp}`)) return entry;
    return { ...entry, type: "message", message: {
      ...data.message, stopReason: "aborted",
      errorMessage: "上次执行已中断，以下为已保存的部分过程；可发送消息继续，未自动重投生成任务。",
    } } as SessionEntry;
  });
}
