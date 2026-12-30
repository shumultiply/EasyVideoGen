import { basename } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { CanvasContext } from "@easyvideogen/tools-scaffold/runtime";
import { teamNameSchema } from "@easyvideogen/teams-scaffold/runtime";
import {
  AgentAuthorizationError, agentCapabilityRequestSchema, agentTargetResourcesSchema, assertGrantAllowsRemoteSend, createGrantFromTools,
  filterToolsByGrant, resolveDelegationGrant, type AgentTaskGrant,
} from "@/agent/runtime/authorization";
import {
  acquireDelegationExecutionSlot, admitDelegationBatch, currentDelegationContext, delegationRequestKey, DelegationLimitError, fallbackRootSessionFile,
  maxTasksPerBatch, readDelegationConcurrency, resolveDelegationParentDepth, runAdmittedDelegationTask, runInDelegationContext,
} from "@/agent/runtime/delegationBudget";
import { addUsage, emptyUsage, type SubAgentModel, type SubAgentResult } from "@/agent/runtime/subAgent";
import { createTeamRunner } from "@/agent/teams";
import { runRemoteTeam } from "@/agent/teams/remote";
import { listTeams, getRemoteTeam } from "@/utils/teams";
import conf from "@/utils/conf";
import type { AgentRunControl } from "@/agent/runtime/control";

const defaultSubAgentTimeoutMs = 10 * 60 * 1000;
const maxSubAgentTimeoutMs = 60 * 60 * 1000;

function readTimeoutSetting(fallback: number, maximum: number) {
  const value = conf.get("settings", {}).subAgentTimeoutMs;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}

async function raceAbort<T>(operation: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort = () => {};
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

const parameters = z.strictObject({
  tasks: z.array(z.strictObject({
    name: z.string().trim().min(1).max(80).describe("本次任务名称"),
    task: z.string().trim().min(1).max(24000).describe("完整任务、必要背景、相对路径、已获授权和预期交付；不继承主对话历史"),
    team: teamNameSchema.optional().describe("已安装团队或远端 A2A 连接名；省略则创建临时子 Agent"),
    taskId: z.string().min(1).max(512).optional().describe("稳定任务 ID：同一根内重复派发同一 ID 复用原额度与结果；继续远端 A2A 任务时也原样传回"),
    contextId: z.string().min(1).max(512).optional().describe("继续远端 A2A 会话时原样传回"),
    // ACT: 能力请求由模型申报、宿主校验；缺省只读 + 上报，显式超出父授权会在创建任务前整批拒绝。
    capabilities: agentCapabilityRequestSchema.optional().describe("申请的能力子集：read/fileWrite/canvasWrite/timelineWrite/mediaSubmit/export/delegate/externalSend/manage；只能缩小父授权"),
    targetResources: agentTargetResourcesSchema.optional().describe("申请的目标资源子集（工作区路径/画布/时间轴/外发目的地）；只能落在父授权范围内"),
    taskOwner: z.string().trim().min(1).max(512).optional().describe("任务归属；服务端已派生，显式填写必须与父任务一致"),
    rootSessionFile: z.string().trim().min(1).max(512).optional().describe("根会话标识；只能与父授权一致，不能换成其他根"),
    rootRunId: z.string().trim().min(1).max(512).optional().describe("根运行标识；只能与父授权一致"),
    grantRevision: z.number().int().nonnegative().optional().describe("派遣依据的父授权代次；与当前不一致按过期拒绝"),
  })).min(1).max(maxTasksPerBatch),
});

export async function createSubAgentTool({ cwd, tools, canvas, grant, depth, rootSessionFile, rootRunId, sessionFile, concurrency, control, runTask, timeoutForTask, ...modelOptions }: SubAgentModel & {
  cwd: string; tools: ToolDefinition[]; canvas?: CanvasContext;
  /** 宿主当前执行者的授权；缺省从委派上下文继承，再缺省按当前工具列表推导（无 runtime 接线时的安全回落）。 */
  grant?: AgentTaskGrant;
  /** 当前执行者深度（根 0）；缺省从委派上下文继承。 */
  depth?: number;
  rootSessionFile?: string; rootRunId?: string; sessionFile?: string;
  /** 根控制对象；未显式给 grant/rootSessionFile/rootRunId 时从中派生根身份（runtime 已有该对象，不需要新参数）。 */
  control?: AgentRunControl;
  /** 显式覆盖根内共享并发（验收/宿主注入）；缺省读 settings.subAgentConcurrency。 */
  concurrency?: number;
  runTask: (name: string, task: string, signal?: AbortSignal, onProgress?: (text: string) => void) => Promise<{ result: SubAgentResult; usage: ReturnType<typeof emptyUsage> }>;
  // ACT: 任务类型级超时：无人值守恢复/质检等长任务不能沿用临时子 Agent 的 10 分钟默认上限。
  timeoutForTask?: (task: { name: string; task: string }) => number | undefined;
}): Promise<ToolDefinition> {
  if (tools.some(tool => tool.name === "subAgent")) throw new Error("工具名称 subAgent 已被内置子任务工具占用");
  const teams = (await listTeams()).filter(team => team.enabled && !team.loadError);
  const concurrencyLimit = concurrency ?? readDelegationConcurrency();
  const timeoutMs = readTimeoutSetting(defaultSubAgentTimeoutMs, maxSubAgentTimeoutMs);
  const taskTimeoutMs = (task: { name: string; task: string }) => {
    const value = timeoutForTask?.(task);
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return timeoutMs;
    return Math.min(Math.max(value, 60_000), maxSubAgentTimeoutMs);
  };
  const subAgentTool: ToolDefinition = {
    name: "subAgent", label: "子任务与团队",
    description: `并行执行委派任务；根内共享并发 ${concurrencyLimit} 个，默认每个任务超时 ${timeoutMs} 毫秒（无人值守恢复/质检等长任务按类型放宽，封顶 ${maxSubAgentTimeoutMs} 毫秒）。委派是受权行为：子任务缺省只有读取与上报，写入/付费/导出/对外发送必须在 capabilities 里显式申请且不得超过父授权；目标资源用 targetResources 限定，服务端取父授权∩请求∩资源归属，超范围在创建任务前整批拒绝并返回所缺权限。只有主 Agent 可以直接创建本地子 Agent，子 Agent 不能再委派，需要再拆分时由主 Agent 直接派发；每个 tasks 数组最多 ${maxTasksPerBatch} 项，同一根最多准入 32 项派生任务（取消不退额）；重复派发同一稳定 taskId 复用原额度与结果。省略 team 创建可继续对话的子 Agent；指定 team 调用已安装团队或外部 A2A。宿主工具：${[...tools.map(tool => tool.name), "subAgent"].join("、")}。团队目录：${JSON.stringify(teams.map(({ name, description, kind }) => ({ name, description, kind })))}。`,
    promptSnippet: "按需使用 subAgent 委派独立工作，或指定已安装 team 调用专用团队。",
    promptGuidelines: [
      "简单任务直接完成；委派时提供必要背景和真实授权。子任务缺省只有只读与上报，需要写文件、改画布/时间轴、提交媒体、导出或对外发送时，在 capabilities 里显式申请并说明用途；超出父授权会被整批拒绝。本地子 Agent 不能再委派，也不再有 subAgent 工具；需要再拆分时由主 Agent 直接派发。",
      "并行任务不得修改同一文件或画布；需要交换信息时，子 Agent 使用 listAgents 与 sendAgentMessage 直接协调，拿到依赖结果后再执行。",
      "委派不扩大权限或消耗算力授权。远端团队会收到 task 文本，仅发送完成任务所需且获准分享的内容；不能访问本机工具或未发送的文件。",
      "核验结果和 status；inputRequired 表示等待补充，应向用户确认后带原 taskId/contextId 继续该远端团队。错误、取消、达到限制均不等于完成，不自动重试可能已经产生副作用的任务。",
    ],
    parameters: z.toJSONSchema(parameters, { io: "input", target: "draft-07" }),
    executionMode: "sequential",
    async execute(_id, params, signal, onUpdate) {
      signal?.throwIfAborted();
      const rawTasks = (params as { tasks?: unknown } | null | undefined)?.tasks;
      if (Array.isArray(rawTasks) && rawTasks.length > maxTasksPerBatch) {
        throw new DelegationLimitError("AGENT_DELEGATION_BATCH_SIZE", `单批委派超限：每个 tasks 数组最多 ${maxTasksPerBatch} 项，本次 ${rawTasks.length} 项；整批未准入`);
      }
      const { tasks } = parameters.parse(params);
      const context = currentDelegationContext();
      // ACT: 根身份优先从调用方已有的 control 派生（sessionPath/runId），避免给 runtime 增加新状态。
      const controlRootSessionFile = control?.sessionPath ? basename(control.sessionPath) : undefined;
      const parentGrant = grant ?? context?.grant ?? createGrantFromTools([...tools, subAgentTool], {
        rootSessionFile: rootSessionFile ?? context?.rootSessionFile ?? controlRootSessionFile ?? fallbackRootSessionFile(cwd),
        ...(rootRunId ?? context?.rootRunId ?? control?.runId ? { rootRunId: rootRunId ?? context?.rootRunId ?? control?.runId! } : {}),
        ...(sessionFile ?? context?.sessionFile ? { sessionFile: sessionFile ?? context?.sessionFile! } : {}),
      });
      // ACT: 委派权只属于根会话；子任务上下文即使带着 delegate 授权也先拒绝，避免旧授权快照绕过结构限制。
      if (parentGrant.depth > 0 || (context?.depth ?? 0) > 0 || context?.parentFile) {
        throw new AgentAuthorizationError("只有主 Agent 可以创建本地子 Agent；子任务请通过 report 上报，由主 Agent 调度", { missingCapabilities: ["delegate"] });
      }
      if (!parentGrant.capabilities.delegate) {
        throw new AgentAuthorizationError("当前任务没有委派能力（delegate），不能创建新的委派任务", { missingCapabilities: ["delegate"] });
      }
      const parentDepth = resolveDelegationParentDepth(depth, context);
      const serverTaskOwner = parentGrant.taskId ?? parentGrant.taskOwner;
      // ACT: 先逐项求交集与资源归属；任一任务超范围则整批在创建任务前拒绝，并返回所缺权限。
      const childGrants = tasks.map(task => {
        if (task.taskOwner !== undefined && task.taskOwner !== serverTaskOwner) {
          throw new AgentAuthorizationError(`任务归属与父任务不一致：${task.taskOwner}`);
        }
        const childGrant = resolveDelegationGrant({
          parent: parentGrant,
          request: {
            ...(task.capabilities ? { capabilities: task.capabilities } : {}),
            ...(task.targetResources ? { targetResources: task.targetResources } : {}),
            ...(task.taskOwner ? { taskOwner: task.taskOwner } : {}),
            ...(task.rootSessionFile ? { rootSessionFile: task.rootSessionFile } : {}),
            ...(task.rootRunId ? { rootRunId: task.rootRunId } : {}),
            ...(task.grantRevision !== undefined ? { grantRevision: task.grantRevision } : {}),
          },
          taskOwner: serverTaskOwner,
        });
        // ACT: 临时本地子 Agent 不能再委派；团队任务保留 delegate 供已安装团队内部编排使用。
        return task.team ? childGrant : { ...childGrant, capabilities: { ...childGrant.capabilities, delegate: false } };
      });
      // ACT: 远端 A2A 会真正把任务文本发往外部目的地；整批建任务前先核对 externalSend 与 remoteDestinations，
      // 任一任务超范围则整批在准入前拒绝。本地团队不走外发，不需要这两项。
      const remotes = tasks.map((task, index) => {
        if (!task.team) return undefined;
        const remote = getRemoteTeam(task.team);
        if (!remote) return undefined;
        assertGrantAllowsRemoteSend(childGrants[index]!, remote.cardUrl);
        return remote;
      });
      // ACT: 一次批量在任何子任务开始前原子校验深度/单批/累计额度并登记全部额度；取消不退额。
      const admissions = admitDelegationBatch({
        rootSessionFile: parentGrant.rootSessionFile,
        rootRunId: parentGrant.rootRunId,
        parentDepth,
        concurrencyLimit,
        // ACT: 额度文件必须落到真实工作区；仅靠 rootSessionFile 反推在 basename 场景会落到进程 cwd。
        cwd,
        // ACT: 稳定 taskId 绑定本次规范化请求；同一 taskId 换成员/任务/授权必须冲突，不能复用旧名额与旧结果。
        tasks: tasks.map(task => ({
          ...(task.taskId ? { taskId: task.taskId } : {}),
          requestKey: delegationRequestKey({
            name: task.name,
            task: task.task,
            ...(task.team ? { team: task.team } : {}),
            ...(task.capabilities ? { capabilities: task.capabilities } : {}),
            ...(task.targetResources ? { targetResources: task.targetResources } : {}),
          }),
        })),
      });
      const results: SubAgentResult[] = tasks.map(task => ({ name: task.name, status: "running", result: "准备执行" }));
      const usage = emptyUsage();
      const content = () => [{ type: "text" as const, text: JSON.stringify({ tasks: results }) }];
      const update = () => { if (!signal?.aborted) onUpdate?.({ content: content(), details: {} }); };
      update();
      const root = parentGrant.rootSessionFile;
      const runChild = async (index: number) => {
        const task = tasks[index]!;
        const childGrant = childGrants[index]!;
        const admission = admissions[index]!;
        const taskTimeout = taskTimeoutMs(task);
        const timeoutSignal = AbortSignal.timeout(taskTimeout);
        const taskSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const onProgress = (text: string) => { if (!taskSignal.aborted) { results[index]!.result = text; update(); } };
        try {
          const output = await runAdmittedDelegationTask(root, admission, async () => {
            const slot = await acquireDelegationExecutionSlot(root, taskSignal);
            let currentSlot = slot;
            let released = false;
            const releaseSlot = () => {
              if (released) return;
              released = true;
              currentSlot.release();
            };
            const reacquireSlot = async () => {
              if (!released) return;
              currentSlot = await acquireDelegationExecutionSlot(root, taskSignal);
              released = false;
            };
            const operation = (async () => {
              const remote = remotes[index];
              // ACT: taskId 同时作为本地/团队的稳定任务 ID 用于重复派发复用；只有 contextId 是远端 A2A 专有会话延续。
              if (task.contextId && !remote) throw new Error("只有远端 A2A 团队支持 contextId");
              const childContext = {
                rootSessionFile: root,
                rootRunId: parentGrant.rootRunId,
                depth: admission.depth,
                grant: childGrant,
                admission,
                ...(task.taskId ? { taskId: task.taskId } : {}),
                ...(sessionFile ? { parentFile: sessionFile } : {}),
                // 子任务内部等待自己的后代时先释放本执行的活动槽，避免并发为 1 时父子互等死锁。
                releaseHeldSlot: releaseSlot,
                reacquireHeldSlot: reacquireSlot,
              };
              return runInDelegationContext(childContext, async () => {
                if (remote) return runRemoteTeam({ ...task, name: task.team!, grant: childGrant, destination: remote.cardUrl, signal: taskSignal, onProgress });
                if (task.team) {
                  // ACT: 团队按协调者授权装配：只把已过滤的宿主工具与 grant 交给团队，不直接复用主会话可写工具闭包。
                  const runner = await createTeamRunner({
                    ...modelOptions, cwd, canvas, name: task.team,
                    tools: filterToolsByGrant(tools, childGrant),
                    grant: childGrant, depth: admission.depth,
                    rootSessionFile: root, rootRunId: parentGrant.rootRunId,
                    ...(sessionFile ? { sessionFile } : {}),
                    admission,
                  });
                  return runner.run(task.task, taskSignal, onProgress);
                }
                return runTask(task.name, task.task, taskSignal, onProgress);
              });
            })();
            // ACT: 超时只结束等待，不在底层真实退出前释放根内活动槽（执行责任仍由该任务持有）。
            void operation.then(releaseSlot, releaseSlot);
            return raceAbort(operation, taskSignal);
          });
          results[index] = { ...output.value.result, name: task.name };
          addUsage(usage, output.value.usage);
        } catch (error) {
          results[index] = { name: task.name, status: signal?.aborted ? "cancelled" : "error", result: error instanceof Error ? error.message : String(error) };
        }
        update();
      };
      // ACT: 父等待自己子任务时先释放活动槽，全部结束后再取回；并发为 1 的两级合法任务不会死锁。
      const releaseHeld = context?.releaseHeldSlot;
      const reacquireHeld = context?.reacquireHeldSlot;
      releaseHeld?.();
      try {
        await Promise.all(Array.from({ length: Math.min(tasks.length, maxTasksPerBatch) }, (_unused, offset) => runChild(offset)));
      } finally {
        if (reacquireHeld && !signal?.aborted) await reacquireHeld().catch(() => {});
      }
      return { content: content(), details: {}, usage };
    },
  };
  return subAgentTool;
}
