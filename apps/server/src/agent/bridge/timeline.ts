import type { TimelineContext, TimelineToolCall } from "@easyvideogen/tools-scaffold/runtime";
import type { AgentEvent } from "@/agent/runtime/types";

type TimelineResult = { result?: unknown; error?: string };
type PendingCall = { cwd: string; finish(response: TimelineResult): void };

const pendingCalls = new Map<string, PendingCall>();
const defaultTimeout = 120000;
const exportTimeout = 1800000;

export function createTimelineContext(cwd: string, timeline: { id: string; canvasPath?: string }, send: (event: Extract<AgentEvent, { type: "timelineCall" }>) => void) {
  const activeCalls = new Set<string>();
  let queue = Promise.resolve();
  let disposed = false;
  const context: TimelineContext = {
    id: timeline.id,
    ...(timeline.canvasPath ? { canvasPath: timeline.canvasPath } : {}),
    async call(request: TimelineToolCall, signal) {
      const pending = queue.then(() => {
        if (disposed) throw new Error("时间轴调用所属对话已结束");
        signal?.throwIfAborted();
        const callId = crypto.randomUUID();
        return new Promise((resolve, reject) => {
          const finish = ({ result, error }: TimelineResult) => {
            if (!pendingCalls.delete(callId)) return;
            activeCalls.delete(callId);
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            if (error !== undefined) reject(new Error(error || "时间轴操作失败"));
            else resolve(result);
          };
          const abort = () => finish({ error: "时间轴操作已取消" });
          const timeout = request.name === "exportTimeline" ? exportTimeout : defaultTimeout;
          const timer = setTimeout(() => finish({ error: "时间轴操作超时，请确认工作区仍然打开" }), timeout);
          pendingCalls.set(callId, { cwd, finish });
          activeCalls.add(callId);
          signal?.addEventListener("abort", abort, { once: true });
          // ACT: 画布身份随调用一起下发；前端不能用自己的当前画布替代，否则跨画布误写。
          try { send({ type: "timelineCall", callId, name: request.name, args: request.args, ...(timeline.canvasPath ? { canvasPath: timeline.canvasPath } : {}) }); }
          catch (error) { finish({ error: (error instanceof Error ? error.message : "") || "发送时间轴调用失败" }); }
        });
      });
      queue = pending.then(() => {}, () => {});
      return pending;
    },
  };
  return {
    context,
    dispose() {
      disposed = true;
      for (const callId of activeCalls) pendingCalls.get(callId)?.finish({ error: "时间轴调用所属对话已结束" });
    },
  };
}

// ACT: 续流回放前确认调用仍等待结果；已结束的时间轴调用重放会让前端重复执行编辑操作。
export function isPendingTimelineCall(callId: string) {
  return pendingCalls.has(callId);
}

export function finishTimelineCall(cwd: string, callId: string, response: TimelineResult) {
  const pending = pendingCalls.get(callId);
  if (!pending) return;
  if (pending.cwd !== cwd) throw Object.assign(new Error("时间轴调用不存在或已结束"), { status: 404 });
  pending.finish(response);
}
