import { basename } from "node:path";
import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import type { AgentRunControl } from "@/agent/runtime/control";
import { stopProductionAutoresume, type ProductionStopScope } from "@/agent/runtime/productionState";
import u from "@/utils";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  runIds: z.array(z.uuid()).max(1000).default([]),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
  // ACT: task 只停指定子树；production 关闭无人值守并停根及全部后代。旧调用按目标自动推断。
  scope: z.enum(["task", "production"]).optional(),
  // ACT: 无 runId 兜底时按控制代次核对当前根；显式 runId 也按此拒绝过期代次。
  expectedRevision: z.number().int().nonnegative().optional(),
});

type StopScope = "task" | "production";
type CheckpointTarget = { sessionFile: string; runId: string; scope: ProductionStopScope };
type CloseTarget = { control: AgentRunControl; sessionFile: string };
type FailureDetail = { sessionFile: string; stage: "preference" | "checkpoint"; message: string };

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, runIds, sessionFile, scope, expectedRevision } = req.body as z.infer<typeof inputSchema>;
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  const requestedRunIds = [...new Set(runIds)];
  // ACT: 没有 runId 时只能按服务端解析出的会话完整路径兜底；必须同时给出当前控制代次，
  // 且命中的控制必须就是该会话的根，避免刷新窗口的陈旧请求停掉已经换代或属于子会话的运行。
  let fallbackControl: AgentRunControl | undefined;
  if (!requestedRunIds.length) {
    if (!sessionFile || expectedRevision === undefined) {
      res.status(400).json(error("停止需要提供运行号，或同时提供会话文件与当前控制版本", { code: "AGENT_STOP_TARGET_REQUIRED" }, 400));
      return;
    }
    const { path: sessionPath } = await u.workspaceFile.resolveWorkspacePath(cwd, `.agent/sessions/${sessionFile}`, true);
    const control = u.agent.getAgentRunControlByWorkspaceSession(cwd, sessionPath);
    if (!control || !u.agent.isAgentRunControlActive(control) || control.sessionId !== sessionFile) {
      res.status(409).json(error("当前会话没有可停止的运行，请刷新对话后重试", {
        code: "AGENT_STOP_STALE_CONTROL", ...(control ? { current: u.agent.agentRunControlView(control) } : {}),
      }, 409));
      return;
    }
    if (control.controlRevision !== expectedRevision) {
      res.status(409).json(error("停止目标已变化，请刷新对话后重试", {
        code: "AGENT_STOP_STALE_CONTROL", current: u.agent.agentRunControlView(control),
      }, 409));
      return;
    }
    fallbackControl = control;
  }
  const targetRunIds = fallbackControl ? [fallbackControl.runId] : requestedRunIds;
  // ACT: 停止结果按实际作用的目标回执：abort 与撤队共用同一批活动 run，历史 runId 只落它自己归属的停止检查点。
  const abortRunIds = new Set<string>();
  const withdrawRunIds = new Set<string>();
  const closeTargets = new Map<string, CloseTarget>();
  const checkpointTargets = new Map<string, CheckpointTarget>();
  const unknownRunIds: string[] = [];
  for (const runId of targetRunIds) {
    const control = u.agent.getAgentRunControlByRunInWorkspace(cwd, runId);
    if (!control) {
      // ACT: 带旧号只查本工作区的持久 runId→会话映射，绝不再用 sessionFile 追停同会话里的新根。
      const persistedSessionFile = u.agent.getPersistedAgentRunSessionFile(cwd, runId);
      if (!persistedSessionFile) {
        unknownRunIds.push(runId);
        continue;
      }
      withdrawRunIds.add(runId);
      const existing = checkpointTargets.get(persistedSessionFile);
      if (!existing || existing.scope !== "session") {
        checkpointTargets.set(persistedSessionFile, { sessionFile: persistedSessionFile, runId, scope: "run" });
      }
      continue;
    }
    if (expectedRevision !== undefined && control.controlRevision !== expectedRevision) {
      res.status(409).json(error("停止目标已变化，请刷新对话后重试", {
        code: "AGENT_STOP_STALE_CONTROL", current: u.agent.agentRunControlView(control),
      }, 409));
      return;
    }
    // ACT: 旧调用传子 runId 默认只停该任务子树；传根 runId 默认按整项停止。
    const targetScope: StopScope = scope ?? (control.runId === runId ? "production" : "task");
    if (targetScope === "production") {
      const file = basename(control.sessionPath);
      closeTargets.set(file, { control, sessionFile: file });
      for (const id of u.agent.getAgentRunControlRunIds(control)) {
        abortRunIds.add(id);
        withdrawRunIds.add(id);
      }
      checkpointTargets.set(file, { sessionFile: file, runId: control.runId, scope: "session" });
    } else {
      // ACT: 子 run 的 runId 是根 control 的定位别名；子任务没有自己的后代登记时只停它自己，
      // 根任务则覆盖整棵运行树。不能按别名把父 run 或其他子任务一起停掉。
      const taskRunIds = control.runId === runId ? u.agent.getAgentRunControlRunIds(control) : [runId];
      for (const id of taskRunIds) {
        abortRunIds.add(id);
        withdrawRunIds.add(id);
      }
    }
  }
  // ACT: 顺序固定——先封自动入口并撤待启用，持久写关闭偏好与停止检查点，再广播并中止。
  // 任一步失败都记录实际回执，但仍继续中止与撤队，避免旧排队任务继续提交。
  let stoppedProductions = 0;
  const persistenceFailures: string[] = [];
  const failureDetails: FailureDetail[] = [];
  for (const target of closeTargets.values()) {
    const { control } = target;
    u.agent.cancelAgentRunUnattendedIntent(control);
    u.agent.setAgentRunUnattended(control, false);
    try {
      const saved = await u.agent.saveUnattendedPreference(cwd, target.sessionFile, {
        unattended: false, runId: control.runId, controlRevision: control.controlRevision,
      });
      if (!saved.saved) {
        const message = saved.reason;
        persistenceFailures.push(`${target.sessionFile}：偏好未保存（${message}）`);
        failureDetails.push({ sessionFile: target.sessionFile, stage: "preference", message });
      } else if (!saved.durable) {
        const message = "偏好尚未落盘";
        persistenceFailures.push(`${target.sessionFile}：${message}`);
        failureDetails.push({ sessionFile: target.sessionFile, stage: "preference", message });
      }
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      persistenceFailures.push(`${target.sessionFile}：偏好保存异常（${message}）`);
      failureDetails.push({ sessionFile: target.sessionFile, stage: "preference", message });
    }
    try {
      const result = await stopProductionAutoresume(cwd, target.sessionFile, {
        reason: "userStop", by: "user", runId: control.runId, scope: "session",
      });
      stoppedProductions += result.stopped;
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      persistenceFailures.push(`${target.sessionFile}：停止检查点写入失败（${message}）`);
      failureDetails.push({ sessionFile: target.sessionFile, stage: "checkpoint", message });
    }
    // ACT: setAgentRunUnattended 通常已由 run 内订阅广播；这里补发一次，覆盖订阅尚未挂上的窗口。
    try {
      u.agent.broadcastAgentControl(cwd, target.sessionFile, {
        state: "active", runId: control.runId, unattended: false,
        controlRevision: control.controlRevision, commandSeq: control.commandSeq ?? 0,
      });
    } catch (failure) {
      console.warn("[agent] 停止时广播控制状态失败：", failure);
    }
  }
  // ACT: 已注销的历史 run 只按持久映射落它自己归属的停止检查点，不能影响同会话里的当前根。
  for (const target of checkpointTargets.values()) {
    if (target.scope === "session") continue;
    try {
      const result = await stopProductionAutoresume(cwd, target.sessionFile, {
        reason: "userStop", by: "user", runId: target.runId, scope: "run",
      });
      stoppedProductions += result.stopped;
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      persistenceFailures.push(`${target.sessionFile}：停止检查点写入失败（${message}）`);
      failureDetails.push({ sessionFile: target.sessionFile, stage: "checkpoint", message });
    }
  }
  const abortIds = [...abortRunIds];
  const failedRunIds: string[] = [];
  if (abortIds.length) {
    try {
      await u.agent.abortAgentRuns(cwd, abortIds);
    } catch (failure) {
      failedRunIds.push(...abortIds);
      console.warn("[agent] 停止时发出中止信号失败：", failure);
    }
  }
  const abortedRunIds = abortIds.filter(runId => !failedRunIds.includes(runId));
  // ACT: 只撤回该 run 自己尚未发往供应商的排队任务；已提交/待核对的订单只列出供人工核对，绝不重发。
  const withdrawnMediaTaskIds: string[] = [];
  const failedWithdrawRunIds: string[] = [];
  for (const runId of withdrawRunIds) {
    try {
      withdrawnMediaTaskIds.push(...u.mediaTasks.cancelUnsubmittedMediaTasks(cwd, { runId }));
    } catch (failure) {
      failedWithdrawRunIds.push(runId);
      console.warn("[agent] 停止时撤回未提交媒体任务失败：", failure);
    }
  }
  let reconcileMediaTaskIds: string[] | undefined = [];
  let reconcileAuditFailed = false;
  let reconcileAuditError = "";
  try {
    reconcileMediaTaskIds = u.mediaTasks.auditUnknownMediaTasks(cwd).map(task => task.taskId);
  } catch (failure) {
    // ACT: 待核对清单读不出来时不能当成“没有待核对任务”，否则用户会以为已提交订单都已结清。
    reconcileAuditFailed = true;
    reconcileMediaTaskIds = undefined;
    reconcileAuditError = failure instanceof Error ? failure.message : String(failure);
    console.warn("[agent] 停止后列出待核对媒体任务失败：", failure);
  }
  const outcome = {
    abortedRunIds,
    stoppedProductions,
    withdrawnMediaTaskIds: [...new Set(withdrawnMediaTaskIds)],
    unknownRunIds,
    failedRunIds,
    failedWithdrawRunIds,
    reconcileCode: "AGENT_STOP_RECONCILE",
    ...(reconcileAuditFailed ? { reconcileAuditFailed: true } : { reconcileMediaTaskIds: reconcileMediaTaskIds ?? [] }),
  };
  const persistenceFailed = persistenceFailures.length > 0;
  const executionFailed = failedRunIds.length > 0 || failedWithdrawRunIds.length > 0;
  if (persistenceFailed || executionFailed || reconcileAuditFailed) {
    const failureCodes = [
      ...(persistenceFailed ? ["AGENT_STOP_NOT_PERSISTED"] : []),
      ...(executionFailed ? ["AGENT_STOP_INCOMPLETE"] : []),
      ...(reconcileAuditFailed ? ["AGENT_STOP_RECONCILE_UNKNOWN"] : []),
    ];
    const messages: string[] = [];
    if (persistenceFailed) messages.push("停止已生效，但停止状态未能持久落盘。重启前请人工确认制作记录，避免恢复旧自动任务。");
    if (executionFailed) messages.push("停止未完全生效，部分运行中止或排队任务撤回失败。请按失败目标重试，并到任务中心核对已提交订单，不要重复提交。");
    if (reconcileAuditFailed) messages.push("停止已生效，但待核对媒体任务清单读取失败；请到任务中心核对已提交订单，不要重复提交。");
    res.status(500).json(error(messages.join(" "), {
      code: failureCodes[0], failureCodes, failureDetails, persistenceFailures,
      abortedRunIds, stoppedProductions, withdrawnMediaTaskIds: outcome.withdrawnMediaTaskIds,
      unknownRunIds, failedRunIds, failedWithdrawRunIds, reconcileCode: outcome.reconcileCode,
      ...(reconcileAuditFailed ? { reconcileAuditFailed: true, reconcileAuditError } : { reconcileMediaTaskIds }),
    }, 500));
    return;
  }
  res.json(success(outcome));
});
