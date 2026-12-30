import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { dirname, resolve } from "node:path";
import type { CanvasContext, TimelineContext } from "@easyvideogen/tools-scaffold/runtime";
import type { AgentEvent, AgentPeerMessage } from "@/agent/runtime/types";
// ACT: 委派运行函数由运行时入口注入到独立持有模块，delegation 不静态导入聚合入口。
import { requireDelegatedRunner } from "@/agent/runtime/delegationRunner";
import { createAgentConversation, getActiveAgentSession, getToolResultText, isAgentStreamBusy, registerAgentRun, trackAgentEvent, updateSubAgent } from "@/agent/runtime/sessions";
import { addUsage, emptyUsage, type SubAgentResult } from "@/agent/runtime/subAgent";
import { createCanvasContext, type ConfirmedCanvasContext } from "@/agent/bridge/canvas";
import { createTimelineContext } from "@/agent/bridge/timeline";
import { createQuestionContext } from "@/agent/bridge/question";
import {
  agentPathWithin, assertGrantCapability, createRootAgentGrant, intersectAgentGrants, lookupAgentGrant, messageOnlyAgentGrant, normalizeAgentPath,
  readOnlyAgentGrant, registerAgentGrant, type AgentTaskGrant,
} from "@/agent/runtime/authorization";
import {
  acquireDelegationExecutionSlot, admitDelegationTask, currentDelegationContext, noteDelegationChild, runInDelegationContext, type DelegationExecutionContext,
} from "@/agent/runtime/delegationBudget";
import { getAgentTeam } from "@/agent/runtime/agentTeam";
import { translateError, translateMessage } from "@/lib/i18n";
import type { ThinkingLevel } from "@/lib/modelReasoning";
import { getAgentRunControlBySessionId, isAgentRunControlActive, registerAgentRunControlRun, type AgentRunControl } from "@/agent/runtime/control";

/**
 * ACT: 父桥的 canvas.id 停留在创建时目标；切换/新建/改名成功后只更新内部投影。
 * 委派入口必须读取“已确认目标”，未成功结算的投影不能作为子任务目标。
 */
function confirmedCanvasPath(canvas: CanvasContext): string | undefined {
  const context = canvas as Partial<ConfirmedCanvasContext> & { currentCanvasPath?: () => string };
  return context.getConfirmedCanvasPath?.() ?? context.currentCanvasPath?.() ?? canvas.id;
}

/**
 * ACT: 子任务初始目标的选择顺序：
 * 1) 父桥已确认目标落在授权 canvasPaths 内（规范化后精确/包含判定复用授权 helper）→ 用父目标，子任务起步画布与父当前画布一致；
 * 2) 否则取授权集合中规范化路径字典序最小的一项，结果不依赖声明顺序（不再取声明首项）；
 * 3) 没有授权声明时沿用父桥已确认目标。
 * 父目标不在授权集合内时绝不使用，避免子任务起步就越权。
 */
export function resolveDelegatedInitialCanvasPath(canvas: CanvasContext | undefined, grantedCanvasPaths: readonly string[] | undefined): string | undefined {
  const parentCanvasPath = canvas ? confirmedCanvasPath(canvas) : undefined;
  const granted = grantedCanvasPaths?.map(path => path.trim()).filter(Boolean) ?? [];
  if (!granted.length) return parentCanvasPath;
  if (parentCanvasPath && granted.some(path => agentPathWithin(parentCanvasPath, path))) return parentCanvasPath;
  const sorted = [...new Map(granted.map(path => [normalizeAgentPath(path), path])).keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return sorted[0];
}

/**
 * 消息唤醒的授权入口：必须能证实同一棵会话树，且发送者当前可委派、接收者原授权可核实。
 * ACT: 消息正文只是资料，不授予新权限；唤醒按一次实际新执行计数并重新准入，活动成员收信不入这里。
 */
async function resolveWakeExecution(options: { cwd: string; message: AgentPeerMessage; control?: AgentRunControl }): Promise<DelegationExecutionContext> {
  const { cwd, message, control } = options;
  const team = await getAgentTeam(cwd, message.toFile);
  const depthOf = (file: string) => {
    let cursor = file;
    const visited = new Set<string>();
    let depth = 0;
    while (cursor !== team.rootFile) {
      if (visited.has(cursor)) throw new Error("Agent 会话树存在循环，拒绝唤醒");
      visited.add(cursor);
      const member = team.members.find(item => item.file === cursor);
      if (!member?.parentFile) throw new Error("目标成员不在同一会话树中，拒绝跨根唤醒");
      cursor = member.parentFile;
      depth += 1;
    }
    return depth;
  };
  const receiverDepth = depthOf(message.toFile);
  if (receiverDepth !== 1 || message.fromFile !== team.rootFile) throw new Error("只有主 Agent 可以唤醒直接子 Agent");
  // ACT: 唤醒——根已停止/注销或不在活动注册表时，唤醒不得继承旧授权；只有用户重新开启会话才走正常启动授权。
  const rootControl = getAgentRunControlBySessionId(team.rootFile);
  if (!rootControl || !isAgentRunControlActive(rootControl)) {
    throw Object.assign(new Error("根会话已停止或不在运行，拒绝唤醒该会话树中的成员；请由用户重新开启会话后再试"), { code: "AGENT_WAKE_ROOT_INACTIVE" });
  }
  const rootRunId = control?.runId ?? rootControl.runId ?? `session:${team.rootFile}`;
  // ACT: 发送者是根会话时其权威范围就是宿主工具本身（未接线时没有登记 grant）；仍要与接收者原授权取交集。
  const senderMember = team.members.find(member => member.file === message.fromFile);
  const senderGrant = lookupAgentGrant(message.fromFile)
    ?? (senderMember && !senderMember.parentFile
      ? createRootAgentGrant({ rootSessionFile: team.rootFile, rootRunId, sessionFile: message.fromFile })
      : readOnlyAgentGrant({ rootSessionFile: team.rootFile, rootRunId, sessionFile: message.fromFile }));
  assertGrantCapability(senderGrant, "delegate");
  const receiverGrant = lookupAgentGrant(message.toFile) ?? messageOnlyAgentGrant({ rootSessionFile: team.rootFile, rootRunId, sessionFile: message.toFile });
  // ACT: 有效范围 = 根当前范围 ∩ 发送者可委派范围 ∩ 接收者原委派范围 ∩ 本次消息请求（消息不申请新能力，按接收者原范围）；
  // 任一环缺失时可证实树关系的旧接收者只能读本条消息并回复，不能读工作区文件。
  // ACT: 唤醒——根已登记 grant 时一并取交集，避免只按发送者/接收者算范围而放大到根当前不允许的能力。
  const rootGrant = lookupAgentGrant(team.rootFile);
  const effective = intersectAgentGrants([...(rootGrant ? [rootGrant] : []), senderGrant, receiverGrant]);
  const grant: AgentTaskGrant = {
    ...effective,
    sessionFile: message.toFile,
    depth: receiverDepth,
    taskOwner: message.id,
    taskId: message.id,
  };
  const admission = admitDelegationTask({
    rootSessionFile: team.rootFile,
    rootRunId,
    // ACT: 唤醒入口有真实工作区目录，显式传入，避免额度记录落到服务进程 cwd。
    cwd,
    parentDepth: Math.max(0, receiverDepth - 1),
    taskId: `wake:${message.id}`,
  });
  return {
    rootSessionFile: team.rootFile,
    rootRunId,
    depth: receiverDepth,
    grant,
    sessionFile: message.toFile,
    taskId: message.id,
    admission,
  };
}

export async function runDelegatedAgent(options: {
  cwd: string; parentFile?: string; name: string; task: string; message?: AgentPeerMessage;
  providerId: string; modelId: string; thinkingLevel?: ThinkingLevel; control?: AgentRunControl;
  canvas?: CanvasContext; timeline?: TimelineContext; signal?: AbortSignal; send: (event: AgentEvent) => void; onProgress?: (text: string) => void;
  onCanvasCancel?: (reason: Error) => void; onReady?: () => void;
}) {
  const { cwd, parentFile, name, task, message, providerId, modelId, thinkingLevel, control, canvas, timeline, signal, onProgress } = options;
  if (!message && !parentFile) throw new Error("创建子 Agent 需要父会话");
  if (!message && parentFile) {
    // ACT: 服务端创建入口按真实会话头复核父身份：只有没有 parentSession 的主会话能再派生本地子 Agent。
    const parentPath = resolve(cwd, ".agent/sessions", parentFile);
    const active = getActiveAgentSession(parentPath);
    const header = active?.history.getHeader() ?? SessionManager.open(parentPath, dirname(parentPath), cwd).getHeader();
    if (header?.parentSession) throw new Error("只有主 Agent 可以创建本地子 Agent");
  }
  const inherited = currentDelegationContext();
  // 临时派发由 subAgent 工具的委派上下文携带授权/额度/持有槽；消息唤醒一律走独立准入（即使发送者本身在委派上下文中）。
  const execution = message ? await resolveWakeExecution({ cwd, message, control }) : inherited;
  const runCore = async () => {
    const runId = crypto.randomUUID();
    const controller = new AbortController();
    const childSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const finished = Promise.withResolvers<void>();
    const unregister = registerAgentRun({ runId, directory: Promise.resolve(cwd), abort: () => controller.abort(), finished: finished.promise });
    // ACT: 节点 batch 入口按 sessionFile+runId 双条件校验活动 control；子 run 的 runId 登记为同一根控制的只读别名，
    // 不覆盖根 runId，也不放大授权；子任务结束即注销。
    const unregisterRunControl = control ? registerAgentRunControlRun(control, runId) : undefined;
    try {
      childSignal.throwIfAborted();
      const child = message ? { file: message.toFile } : await createAgentConversation(cwd, { parentFile: parentFile!, name, task, providerId, modelId, thinkingLevel });
      // ACT: 子会话创建后立刻写进委派持久记录；重启发现“已派发但结果不明”时按这对父子会话核对终态，绝不再派发一次。
      noteDelegationChild(execution?.admission, { childFile: child.file, ...(parentFile ? { parentFile } : {}) });
      // ACT: 任务上下文分别记录实际执行者会话（本次新建/唤醒的子会话）、直接父会话与根会话；
      // 孙任务的 parentFile 只能是直接父会话，不能冒充根。子会话文件在创建后才确定，授权快照在这里补齐。
      const taskExecution: DelegationExecutionContext | undefined = execution ? {
        ...execution,
        sessionFile: child.file,
        ...(parentFile ? { parentFile } : {}),
        grant: {
          ...execution.grant,
          rootSessionFile: execution.rootSessionFile || execution.grant.rootSessionFile,
          sessionFile: child.file,
          ...(parentFile ? { parentFile } : {}),
        },
      } : undefined;
      // ACT: 子会话登记本次授权快照，供后续唤醒/直接打开时与根、发送者范围取交集；历史归属不可核实时只给消息级授权。
      // 唤醒不能把“发送者交集后的临时范围”固化成接收者原授权，只有首次登记或临时派发才写入。
      if (taskExecution && (!message || !lookupAgentGrant(child.file))) {
        registerAgentGrant(taskExecution.grant);
      }
      const agent = { file: child.file, runId, parentFile, name, task, providerId, modelId, thinkingLevel, status: "running" as const };
      if (parentFile && !message) await updateSubAgent(cwd, parentFile, { ...agent, parentFile });
      let started = false;
      let entries: SessionEntry[] = [];
      // ACT: 桥接调用归属根会话（而不是直接父会话），孙任务/被唤醒成员的回执也能按根核对。
      const bridgeSessionFile = () => taskExecution?.rootSessionFile ?? parentFile ?? child.file;
      const send = (event: AgentEvent) => {
        if (event.type === "session") started = true;
        trackAgentEvent(cwd, child.file, event);
        options.send({ type: "subAgentEvent", file: child.file, runId, event });
        if (event.type === "agentMessage" && event.id === message?.id) options.onReady?.();
        if (event.type === "tool" && event.tool.status === "running") onProgress?.(`正在调用 ${event.tool.name}`);
      };
      // ACT: 子 context 的初始目标必须落在子授权范围内：父桥已确认目标在授权集合内时优先沿用它，
      // 否则按授权路径的确定性排序取首项；没有授权声明时才回落到父桥“已确认目标”（不是创建时的 canvas.id）。
      // 后续排队命令都从这里起步，避免父桥切换/改名后子任务仍写回旧画布，也避免依赖授权声明顺序。
      const initialCanvasPath = resolveDelegatedInitialCanvasPath(canvas, taskExecution?.grant.targetResources?.canvasPaths);
      const bridge = canvas ? createCanvasContext(cwd, canvas, send, reason => {
        controller.abort(reason);
        options.onCanvasCancel?.(reason);
      }, {
        // ACT: 子 Agent 没有独立事件流，直接沿用主 Agent 的执行端在线状态，不能假设浏览器永远在线。
        isExecutorOnline: () => isAgentStreamBusy(cwd, taskExecution?.rootSessionFile ?? parentFile ?? child.file),
        isUnattended: () => control?.unattended === true,
        sessionFile: () => bridgeSessionFile(),
        runId,
        ...(taskExecution?.grant ? { grant: taskExecution.grant } : {}),
        ...(initialCanvasPath ? { initialCanvasPath } : {}),
      }) : undefined;
      // ACT: 子 Agent 没有独立事件流，无法直接判断父窗口在线；先按“在线”处理，由清醒等待上限兜底，
      // 避免 120s 墙钟在设备休眠/页面节流时误杀子 Agent 的画布与时间轴调用。
      const timelineBridge = timeline ? createTimelineContext(cwd, timeline, send, {
        isExecutorOnline: () => isAgentStreamBusy(cwd, taskExecution?.rootSessionFile ?? parentFile ?? child.file),
        isUnattended: () => control?.unattended === true,
        sessionFile: () => bridgeSessionFile(),
        runId,
        ...(taskExecution?.grant ? { grant: taskExecution.grant } : {}),
        ...(initialCanvasPath ?? timeline.canvasPath ? { initialCanvasPath: initialCanvasPath ?? timeline.canvasPath } : {}),
      }) : undefined;
      const questions = createQuestionContext(cwd, send, child.file, { control });
      const result: SubAgentResult = { name, file: child.file, status: "running", result: "准备执行" };
      try {
        // ACT: 子 Agent 只承接子任务，不继承最终成片目标；否则子任务会被导出检查判为未完成。
        const runChild = () => requireDelegatedRunner()({ prompt: task, cwd, runId, sessionFile: child.file, providerId, modelId, thinkingLevel, control, goal: "chat", canvas: bridge?.context, timeline: timelineBridge?.context, question: questions.context, signal: childSignal, onCancel: () => controller.abort(), onCanvasCancel: options.onCanvasCancel }, send, message ? { ...message, startsTurn: true } : undefined, snapshot => { entries = snapshot; });
        // ACT: 子 run 读到的是补齐了实际子会话/直接父会话/根会话的任务上下文，而不是父级残留的会话身份。
        await (taskExecution ? runInDelegationContext(taskExecution, runChild) : runChild());
        result.status = childSignal.aborted ? "cancelled" : "completed";
      } catch (error) {
        result.status = childSignal.aborted ? "cancelled" : (error as { code?: string })?.code === "AGENT_LENGTH" ? "limited" : "error";
        result.result = error instanceof Error ? translateError(error) : translateMessage("子任务执行失败");
        if (parentFile && !message && result.status !== "limited") await updateSubAgent(cwd, parentFile, { ...agent, parentFile, status: result.status, result: result.result });
        if (started || !message) send({ type: "error", message: result.result });
      } finally {
        bridge?.dispose();
        timelineBridge?.dispose();
        questions.dispose();
        if (started || !message) send({ type: "done" });
      }
      const usage = emptyUsage();
      for (const entry of entries) {
        if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult") && entry.message.usage) addUsage(usage, entry.message.usage);
      }
      if (result.status === "completed" || result.status === "limited") {
        const reply = entries.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
        result.result = reply?.type === "message" && reply.message.role === "assistant" ? getToolResultText(reply.message.content.filter(part => part.type === "text")) : "";
        if (reply?.type === "message" && reply.message.role === "assistant" && reply.message.stopReason === "length") result.status = "limited";
      }
      return { result, usage };
    } finally {
      unregisterRunControl?.();
      unregister();
      finished.resolve();
    }
  };
  if (!execution) return runCore();
  // 唤醒时发送者可能正持有活动槽：等待被唤醒成员先释放，恢复后再取回，防根内并发为 1 死锁。
  const releaseSender = message ? inherited?.releaseHeldSlot : undefined;
  const reacquireSender = message ? inherited?.reacquireHeldSlot : undefined;
  releaseSender?.();
  let wakeSlotRelease: (() => void) | undefined;
  let context = execution;
  if (message) {
    // ACT: 唤醒按一次实际新执行占用根内活动槽；接收者内部再委派时可暂时释放它（上下文钩子）。
    let currentSlot = await acquireDelegationExecutionSlot(execution.rootSessionFile, signal);
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      currentSlot.release();
    };
    const reacquireSlot = async () => {
      if (!released) return;
      currentSlot = await acquireDelegationExecutionSlot(execution.rootSessionFile, signal);
      released = false;
    };
    context = { ...execution, releaseHeldSlot: releaseSlot, reacquireHeldSlot: reacquireSlot };
    wakeSlotRelease = releaseSlot;
  }
  try {
    return await runInDelegationContext(context, runCore);
  } finally {
    wakeSlotRelease?.();
    if (reacquireSender && !signal?.aborted) await reacquireSender().catch(() => {});
  }
}
