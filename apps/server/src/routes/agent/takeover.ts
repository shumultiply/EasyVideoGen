import { Router } from "express";
import { z } from "zod";
import type { AgentEvent } from "@/agent/runtime/types";
import { validateFields } from "@/lib/middleware";
import { error } from "@/lib/responseFormat";
import u from "@/utils";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
  after: z.number().int().nonnegative().optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, sessionFile, after } = req.body as z.infer<typeof inputSchema>;
  const { directory: cwd } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let detach = () => {};
  const finish = () => {
    clearInterval(heartbeat);
    detach();
    if (!res.destroyed && !res.writableEnded) res.end();
  };
  const write = (event: AgentEvent) => {
    if (res.destroyed || res.writableEnded) return;
    res.write(`${JSON.stringify(event)}\n`);
    // ACT: done/error 是本轮终点；evicted 表示写端又被别的窗口抢走，都直接结束本连接。
    if (event.type === "done" || event.type === "error" || event.type === "evicted") finish();
  };
  const attached = u.agent.takeoverAgentStream(cwd, sessionFile, write, after ?? 0);
  if (!attached) {
    res.status(409).json(error("当前对话没有正在运行的任务"));
    return;
  }
  res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
  res.flushHeaders();
  detach = attached.detach;
  res.once("close", finish);
  // ACT: 接管与续流同样只回放仍在等待结果的画布/时间轴调用，已结束的调用重放会让前端重复执行变更。
  const isPending = (event: AgentEvent): boolean => {
    if (event.type === "subAgentEvent") return isPending(event.event);
    if (event.type === "canvasCall") return u.canvas.isPendingCanvasCall(event.callId);
    if (event.type === "timelineCall") return u.timeline.isPendingTimelineCall(event.callId);
    if (event.type === "question") return u.question.isPendingQuestion(event.callId);
    return true;
  };
  for (const event of attached.replay) if (isPending(event)) write(event);
  // ACT: 回放里已经收尾时不再续心跳；否则保持与主流程一致的 20 秒空行防代理断开。
  if (!res.writableEnded) heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write("\n");
  }, 20000);
});