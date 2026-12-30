import type { Response } from "express";
import type { AgentEvent } from "@/agent/runtime/types";
import { dispatchAgentBridgeEvent, getPendingAgentBridgeEvents, isBridgeWriteEvent } from "@/agent/runtime/sessions";
import { productionEntryEvent, productionEntryWarning, type ProductionEntryResult } from "@/agent/runtime/startupResume";
import { isPendingCanvasCall } from "@/agent/bridge/canvas";
import { isPendingTimelineCall } from "@/agent/bridge/timeline";
import { isPendingQuestion } from "@/agent/bridge/question";

/**
 * ACT: NDJSON 事件流响应。写端上线后先把事件缓冲，按调用方顺序写完恢复状态、待恢复调用与回放，
 * 再释放缓冲进入实时；避免 confirm/回放期间实时事件（尤其 done）抢先写出或提前结束连接。
 */
export function createAgentStreamSink(res: Response, isCurrent: () => boolean = () => true) {
  let holding = true;
  const held: AgentEvent[] = [];
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let detach = () => {};
  const finish = () => {
    clearInterval(heartbeat);
    heartbeat = undefined;
    detach();
    if (!res.destroyed && !res.writableEnded) res.end();
  };
  const writeNow = (event: AgentEvent) => {
    // ACT: 接入令牌被接管后，旧连接的 sink 立即失去派发资格（包括直接 emit 的恢复/回放事件）。
    // ACT: evicted 是接管通知，即使租约已失效也必须送达旧连接；其它事件失去租约后一律不许发。
    if ((!isCurrent() && event.type !== "evicted") || res.destroyed || res.writableEnded) return;
    res.write(`${JSON.stringify(event)}\n`);
    // ACT: done/error 就是本轮终点，接入连接随之结束；evicted 表示被其他窗口接管。
    if (event.type === "done" || event.type === "error" || event.type === "evicted") finish();
  };
  /** 传给 attachAgentStream / takeoverAgentStream 的写端：缓冲期只入队。 */
  const write = (event: AgentEvent) => {
    if (event.type === "evicted") writeNow(event);
    else if (holding) held.push(event);
    else writeNow(event);
  };
  return {
    write,
    /** 写端已取得：设置响应头并接管释放回调。 */
    attach(lifetime: { detach: () => void }) {
      res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
      detach = lifetime.detach;
      res.once("close", finish);
      if (res.destroyed || res.writableEnded || !isCurrent()) { finish(); return; }
      res.flushHeaders();
    },
    /** 我方按顺序主动写出：恢复状态 / 待恢复调用 / 回放，不受缓冲影响。 */
    emit(event: AgentEvent) {
      writeNow(event);
    },
    /** 缓冲中由写端实时推来的事件，按到达顺序写出，然后转入直写。 */
    release() {
      const pending = held.splice(0);
      holding = false;
      for (const event of pending) writeNow(event);
    },
    heartbeat() {
      if (res.writableEnded || heartbeat !== undefined) return;
      heartbeat = setInterval(() => {
        if (!isCurrent()) { clearInterval(heartbeat); heartbeat = undefined; return; }
        if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write("\n");
      }, 20000);
    },
  };
}

export async function prepareAgentReplayEvent(cwd: string, event: AgentEvent): Promise<AgentEvent | undefined> {
  if (event.type === "subAgentEvent") {
    const inner = await prepareAgentReplayEvent(cwd, event.event);
    return inner ? { ...event, event: inner } : undefined;
  }
  if (event.type === "canvasCall") return !isBridgeWriteEvent(event) && isPendingCanvasCall(event.callId) ? event : undefined;
  if (event.type === "timelineCall") return !isBridgeWriteEvent(event) && isPendingTimelineCall(event.callId) ? event : undefined;
  if (event.type === "question") return isPendingQuestion(event.callId) ? event : undefined;
  return event;
}

/**
 * ACT: 窗口真正取得写端并完成对账后，才给待恢复调用授新代次并下发；随后才是 after 之后的历史增量回放。
 * 同一 callId 若同时在待恢复列表和 replay 中，第二次 prepare 因代次不符会返回 undefined，不会重复派发。
 */
export async function deliverAgentStreamResume(input: {
  cwd: string;
  sessionFile: string;
  replay: readonly AgentEvent[];
  emit: (event: AgentEvent) => void;
  /** ACT: 接入租约在交付途中失效（断线/被接管）时立即停止，不能在旧连接上继续授新代次。 */
  isCurrent?: () => boolean;
}) {
  const current = () => input.isCurrent?.() !== false;
  const callIdOf = (event: AgentEvent): string | undefined => {
    let inner: AgentEvent = event;
    while (inner.type === "subAgentEvent") inner = inner.event;
    return inner.type === "canvasCall" || inner.type === "timelineCall" || inner.type === "question" ? inner.callId : undefined;
  };
  const preparedIds = new Set<string>();
  if (!current()) return;
  const pendingEvents = await getPendingAgentBridgeEvents(input.cwd, input.sessionFile);
  if (!current()) return;
  for (const event of pendingEvents) {
    if (!current()) return;
    const id = callIdOf(event);
    if (id) preparedIds.add(id);
    if (isBridgeWriteEvent(event)) await dispatchAgentBridgeEvent(input.cwd, input.sessionFile, event, input.emit, current);
    else input.emit(event);
  }
  for (const event of input.replay) {
    if (!current()) return;
    // ACT: 同一 callId 已经在待恢复阶段 prepare 过，replay 必须整个跳过；
    // 不然 prepare 会再次 nextBridgeExecutorGeneration / 改导演作业代次，再因账本代次不符被丢弃。
    const id = callIdOf(event);
    if (id && preparedIds.has(id)) continue;
    if (isBridgeWriteEvent(event)) { await dispatchAgentBridgeEvent(input.cwd, input.sessionFile, event, input.emit, current); continue; }
    if (id) preparedIds.add(id);
    const prepared = await prepareAgentReplayEvent(input.cwd, event);
    if (!current()) return;
    if (prepared) input.emit(prepared);
  }
}

/** ACT: 恢复状态与提示必须在回放之前写。 */
export function writeProductionEntry(entry: ProductionEntryResult, emit: (event: AgentEvent) => void) {
  emit(productionEntryEvent(entry));
  // ACT: warning 必须在响应头写出后发送；先写事件会隐式提交头，后续 res.set 抛 ERR_HTTP_HEADERS_SENT。
  if (entry.reconcileWarning) emit({ type: "warning", message: entry.reconcileWarning, blockId: "production:reconcileRequired" });
  // ACT: 阻断/待对账/接管提示；stopped/preferenceOff 保持安静，不反复提示。
  const message = productionEntryWarning(entry);
  if (message) emit({ type: "warning", message, blockId: `production:recover:${entry.status}` });
}
