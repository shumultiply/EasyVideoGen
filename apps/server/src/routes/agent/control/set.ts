import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { assertCoreCapabilities } from "@/agent/runtime/capabilities";
import type { AgentRunControl } from "@/agent/runtime/control";
import {
  agentRunControlCommandError, captureAgentRunControlSnapshot, cancelAgentRunUnattendedIntent,
  checkAgentRunControlCommand, checkAgentRunControlSnapshot, checkAgentRunPreparingIntentCommand, queueAgentRunUnattendedIntent,
  readUnattendedPreference,
} from "@/agent/runtime/control";
import { nodesDirectory } from "@/utils/plugins/nodes";
import { stopProductionAutoresume, syncProductionPreferenceVersion } from "@/agent/runtime/productionState";

const inputSchema = z.object({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
  runId: z.uuid().optional(),
  unattended: z.boolean(),
  // ACT: seq 是控制命令的单调序号，乱序/重试到达时只保留最新命令；expectedRevision 是状态 CAS。
  seq: z.number().int().nonnegative().optional(),
  expectedRevision: z.number().int().positive().optional(),
});

function activeView(control: AgentRunControl) {
  return { state: "active", ...u.agent.agentRunControlView(control)! };
}

function preferenceUnsavedError(reason: string) {
  // ACT: 存储完全不可写/读不出原值时不能返回持久成功，也不能悄悄开自动模式。
  return Object.assign(new Error(`自动模式未保存：重启偏好未保存（${reason}）。本次运行已暂停自动模式，重启后不会沿用该偏好。`), {
    status: 503, code: "AGENT_UNATTENDED_PREFERENCE_UNSAVED", data: { reason },
  });
}

function stopNotPersistedError(error: unknown) {
  return Object.assign(new Error(`自动模式已关闭，但无法持久阻止重启自动恢复（${error instanceof Error ? error.message : String(error)}）。请在重启前人工确认制作记录。`), {
    status: 500, code: "AGENT_STOP_NOT_PERSISTED", data: { reason: error instanceof Error ? error.message : String(error) },
  });
}

/** 关闭/空闲关闭：先持久写停止自动恢复检查点，再写偏好；任一步失败都不返回持久成功。 */
async function persistUnattendedOff(cwd: string, sessionFile: string, runId?: string) {
  const previous = await readUnattendedPreference(cwd, sessionFile).catch(() => undefined);
  const fromRevision = previous?.kind === "ok" ? previous.record?.revision : undefined;
  try {
    await stopProductionAutoresume(cwd, sessionFile, { reason: "preferenceDisabled", by: "preference", ...(runId ? { runId } : {}) });
  } catch (error) {
    throw stopNotPersistedError(error);
  }
  const saved = await u.agent.saveUnattendedPreference(cwd, sessionFile, { unattended: false, ...(runId ? { runId } : {}) });
  if (!saved.saved) throw preferenceUnsavedError(saved.reason);
  // ACT: 活动 run 与空闲关闭都走这里；偏好只写进内存/未落盘时不能返回持久成功，否则重启后会翻回自动模式。
  if (!saved.durable) throw preferenceUnsavedError("会话历史尚未落盘");
  // ACT: 关闭也是一次偏好代次变化；同步检查点偏好版本，避免之后重新开启/重启时被旧版本误判为不一致。
  await syncProductionPreferenceVersion(cwd, sessionFile, { fromRevision, toRevision: saved.revision }).catch(error => {
    console.warn("[agent] 同步检查点偏好版本失败：", error);
  });
  return saved;
}

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, sessionFile, runId, unattended, seq, expectedRevision } = req.body as z.infer<typeof inputSchema>;
  const { path, directory: cwd } = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  const control = u.agent.getAgentRunControlBySession(path);
  if (control) {
    // ACT: 能力复核与写入必须在同一把控制锁内完成，避免两条命令交替 check-then-act。
    const view = await u.agent.withAgentRunControlLock(control, async () => {
      const current = u.agent.getAgentRunControlBySession(path);
      // ACT: run 在锁外被替换时返回新的权威视图，让客户端按新 run/序号对齐，而不是把它当成“没有运行任务”。
      if (!current) throw agentRunControlCommandError("AGENT_CONTROL_STALE", undefined);
      if (current !== control) throw agentRunControlCommandError("AGENT_CONTROL_STALE", activeView(current));
      // ACT: 三条规则（runId 绑定、CAS、seq 单调）都在控制模块统一判断；过期命令不改状态并返回当前权威视图，
      // 客户端按 view.commandSeq 对齐后重试一次，刷新/换窗口后从 0 开始的序号不会翻回旧状态。
      const rejected = checkAgentRunControlCommand(current, { runId, expectedRevision, seq });
      if (rejected) throw agentRunControlCommandError(rejected, activeView(current));
      const enabling = unattended && !current.unattended;
      // ACT: 关闭先同步撤销内存授权、取消待应用开启并递增代次，再等待持久化；等待期间旧自动动作不得继续出队。
      if (!unattended) {
        cancelAgentRunUnattendedIntent(current);
        u.agent.applyAcceptedAgentRunControlCommand(current, { seq, unattended });
      }
      // ACT: 开启无人值守只控制自动执行，不改变用户要求的目标；核心能力仍按当前工具装配复核。
      // ACT: 工具仍在装配（首条消息的启动窗口）时不能直接 409 让用户以为开启失败：记录待应用意图，
      // 返回 preparing 视图；运行时装好工具后应用并复核能力，失败再降级为普通模式并广播。
      if (enabling && !current.toolNames) {
        queueAgentRunUnattendedIntent(current, { unattended: true, ...(seq !== undefined ? { seq } : {}) });
        // ACT: 命令已被受理（待应用）；记录传输序号，避免同一 seq 被重复应用/误判。
        if (seq !== undefined) current.commandSeq = seq;
        return {
          state: "preparing" as const,
          runId: current.runId,
          sessionId: current.sessionId,
          goal: current.goal,
          unattended: true,
          controlRevision: current.controlRevision,
          commandSeq: seq ?? current.commandSeq ?? 0,
          pendingApply: true,
        };
      }
      // ACT: 能力复核和偏好落盘都可能等待；每个 await 后都重查根对象、runId、代次和命令序号。
      const snapshot = captureAgentRunControlSnapshot(current);
      let capabilityError: unknown;
      if (enabling) {
        try {
          await assertCoreCapabilities((current.toolNames ?? []).map(name => ({ name })), nodesDirectory);
        } catch (error) {
          capabilityError = error;
        }
      }
      let stale = checkAgentRunControlSnapshot(snapshot);
      if (stale) throw agentRunControlCommandError(stale, activeView(current));
      if (capabilityError) throw capabilityError;
      // 开启成功后持久化到会话历史；存储不可写时暂停本次运行并报告“重启偏好未保存”。
      if (enabling) {
        const previousPreferenceRevision = current.preferenceRevision;
        const saved = await u.agent.saveUnattendedPreference(cwd, sessionFile, { unattended: true, runId: current.runId, controlRevision: current.controlRevision });
        stale = checkAgentRunControlSnapshot(snapshot);
        if (stale) throw agentRunControlCommandError(stale, activeView(current));
        // ACT: 只报告“持久成功”：没落盘就不能承诺跨重启，按暂停本次自动模式处理。
        if (!saved.saved) throw preferenceUnsavedError(saved.reason);
        if (!saved.durable) throw preferenceUnsavedError("会话历史尚未落盘");
        current.preferenceRevision = saved.revision;
        current.preferenceDurable = saved.durable;
        await syncProductionPreferenceVersion(cwd, sessionFile, { fromRevision: previousPreferenceRevision, toRevision: saved.revision }).catch(error => {
          console.warn("[agent] 同步检查点偏好版本失败：", error);
        });
        stale = checkAgentRunControlSnapshot(snapshot);
        if (stale) throw agentRunControlCommandError(stale, activeView(current));
      }
      // ACT: seq 去重只在受理时做过一次；关闭已在首个 await 前同步应用，这里只应用开启。
      if (enabling) {
        u.agent.applyAcceptedAgentRunControlCommand(current, { seq, unattended });
        current.capabilitiesRevision = current.controlRevision;
      }
      // ACT: 关闭已先行撤销并广播；这里只补持久停止检查点和偏好，失败不回滚内存撤销。
      if (!unattended) {
        const saved = await persistUnattendedOff(cwd, sessionFile, current.runId);
        stale = checkAgentRunControlSnapshot(snapshot);
        if (stale) throw agentRunControlCommandError(stale, activeView(current));
        current.preferenceRevision = saved.revision;
        current.preferenceDurable = saved.durable;
      }
      return u.agent.agentRunControlView(current)!;
    });
    res.set("Cache-Control", "no-store").json(success({ state: "active", ...view }));
    return;
  }
  // ACT: run 启动窗口内还没有权威控制对象，但已登记准备态意图；seq <= 已应用序号一律不改状态。
  const intent = u.agent.getAgentRunPreparingIntent(path);
  if (intent) {
    // ACT: seq 去重只在受理时做一次（updateAgentRunPreparingIntent 内部），这里先只校验 run 绑定。
    const rejected = checkAgentRunPreparingIntentCommand(intent, { runId });
    if (rejected) throw agentRunControlCommandError(rejected, u.agent.agentRunPreparingIntentView(intent));
    const applied = u.agent.updateAgentRunPreparingIntent(intent, { seq, unattended });
    const view = u.agent.agentRunPreparingIntentView(intent)!;
    if (!applied) throw agentRunControlCommandError("AGENT_CONTROL_STALE_SEQ", view);
    // ACT: 准备态没有活动 control，但事件流此时可能已经打开；广播给主窗口，跟随窗口按同一视图对齐。
    u.agent.broadcastAgentControl(cwd, sessionFile, { state: "preparing", runId: intent.runId, unattended: view.unattended, controlRevision: view.controlRevision, commandSeq: view.commandSeq });
    res.set("Cache-Control", "no-store").json(success(view));
    return;
  }
  // ACT: 空闲可改：没有活动 run 时把偏好持久化到会话历史；关闭时先落停止检查点，刷新/换窗口读同一份。
  if (!unattended) {
    await persistUnattendedOff(cwd, sessionFile);
  } else {
    const previousPreference = await readUnattendedPreference(cwd, sessionFile).catch(() => undefined);
    const fromRevision = previousPreference?.kind === "ok" ? previousPreference.record?.revision : undefined;
    const saved = await u.agent.saveUnattendedPreference(cwd, sessionFile, { unattended: true });
    if (!saved.saved) throw preferenceUnsavedError(saved.reason);
    if (!saved.durable) throw preferenceUnsavedError("会话历史尚未落盘");
    await syncProductionPreferenceVersion(cwd, sessionFile, { fromRevision, toRevision: saved.revision }).catch(error => {
      console.warn("[agent] 同步检查点偏好版本失败：", error);
    });
  }
  const view = await u.agent.readPersistedUnattendedView(cwd, sessionFile);
  res.set("Cache-Control", "no-store").json(success({ ...view, commandSeq: seq ?? view.controlRevision }));
  return;
});
