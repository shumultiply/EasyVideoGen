import { t } from "@/lib/i18n";
import { join } from "node:path";
import { z } from "zod";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { CanvasContext } from "@easyvideogen/tools-scaffold/runtime";
import { teamResourcePathSchema } from "@easyvideogen/teams-scaffold/runtime";
import { createAgentToolContext } from "@/agent/tools";
import { addUsage, emptyUsage, runSubAgent, type SubAgentModel, type SubAgentResult } from "@/agent/runtime/subAgent";
import {
  agentCapabilityRequestSchema, agentTargetResourcesSchema, assertGrantCapability,
  createGrantFromTools, filterToolsByGrant, guardToolsByGrant, resolveDelegationGrant, type AgentTaskGrant,
} from "@/agent/runtime/authorization";
import {
  acquireDelegationExecutionSlot, admitDelegationBatch, currentDelegationContext, delegationRequestKey, DelegationLimitError, fallbackRootSessionFile,
  maxTasksPerBatch, runAdmittedDelegationTask, runInDelegationContext, type DelegationAdmission,
} from "@/agent/runtime/delegationBudget";
import { readTeam, saveTeamFile } from "@/utils/teams";
import { loadTool, validateToolConfig } from "@/utils/plugins/tools";

const resourceSchema = z.strictObject({
  action: z.enum(["list", "read", "write"]),
  path: teamResourcePathSchema.optional(),
  content: z.string().max(200000).optional(),
});
const delegationSchema = z.strictObject({
  tasks: z.array(z.strictObject({
    member: z.string().min(1),
    task: z.string().trim().min(1).max(24000),
    // ACT: 稳定 taskId 用于根内重复派发复用；能力/资源请求只能缩小协调者授权。
    taskId: z.string().min(1).max(512).optional(),
    capabilities: agentCapabilityRequestSchema.optional(),
    targetResources: agentTargetResourcesSchema.optional(),
  })).min(1).max(maxTasksPerBatch),
});

export async function createTeamRunner(options: SubAgentModel & {
  name: string;
  cwd: string;
  tools: ToolDefinition[];
  canvas?: CanvasContext;
  /** 协调者授权；缺省按宿主工具推导（A2A 等独立入口不继承任何主会话授权）。 */
  grant?: AgentTaskGrant;
  depth?: number;
  rootSessionFile?: string;
  rootRunId?: string;
  sessionFile?: string;
  /** 宿主已为准入团队入口扣过一次；协调者执行复用该次，不重复计数。 */
  admission?: DelegationAdmission;
}) {
  const { name, cwd, tools, canvas, grant: parentGrant, depth, rootSessionFile, rootRunId, sessionFile, admission, ...modelOptions } = options;
  const { directory, manifest, files, enabled } = await readTeam(name);
  if (!enabled) throw new Error(t`团队 ${name} 已禁用`);
  // ACT: 团队只拿到宿主已过滤的工具与显式 grant，不直接复用主会话可写工具闭包；缺省按工具推导，绝不扩大授权。
  const baseGrant = parentGrant ?? createGrantFromTools(tools, {
    rootSessionFile: rootSessionFile ?? fallbackRootSessionFile(cwd),
    ...(rootRunId ? { rootRunId } : {}),
    ...(sessionFile ? { sessionFile } : {}),
  });
  const coordinatorGrant = depth === undefined ? baseGrant : { ...baseGrant, depth };
  // ACT: 控制类工具由团队运行时自己装配；hostTools 再按协调者授权过滤并在执行入口复核。
  const hostTools = guardToolsByGrant(filterToolsByGrant(tools.filter(tool => !["subAgent", "report", "listAgents", "sendAgentMessage", "askUser", "delegate", "teamResources", "requestInput", "recordMediaQuality", "reviewFinalCut"].includes(tool.name)), coordinatorGrant), coordinatorGrant);
  const privatePlugins = await Promise.all(Object.entries(manifest.tools ?? {}).map(async ([pluginName, config]) => {
    const { plugin, metadata } = await loadTool(pluginName, join(directory, "tools"));
    return { plugin, metadata, config: validateToolConfig(plugin, config) };
  }));
  const memberTools = new Map<string, ToolDefinition[]>();
  const instructions = new Map<string, string>();
  for (const [memberName, member] of Object.entries(manifest.members)) {
    const available = new Map(hostTools.map(tool => [tool.name, tool]));
    for (const { plugin, metadata, config } of privatePlugins) {
      // ACT: 私有插件装配必须带会话/根归属与 grant；能力未登记的工具按 manage 处理，超出协调者授权的不装配，
      // 由成员 manifest 的工具校验显式暴露为“当前不可用”，不做静默降权。
      const definitions = filterToolsByGrant(
        await plugin.createTools(createAgentToolContext(cwd, config, canvas, undefined, true, undefined, sessionFile, undefined, coordinatorGrant)),
        coordinatorGrant,
      );
      for (const tool of guardToolsByGrant(definitions, coordinatorGrant)) {
        if (!tool.name || typeof tool.execute !== "function" || ["subAgent", "listAgents", "sendAgentMessage", "askUser", "delegate", "teamResources", "requestInput"].includes(tool.name) || available.has(tool.name)) {
          throw new Error(t`团队私有工具无效或名称重复：${tool.name}`);
        }
        available.set(tool.name, { ...tool, promptGuidelines: [...(metadata.prompt ? [metadata.prompt] : []), ...(tool.promptGuidelines ?? [])] });
      }
    }
    for (const toolName of member.tools ?? []) {
      if (!available.has(toolName)) throw new Error(t`成员 ${memberName} 配置的工具当前不可用：${toolName}`);
    }
    memberTools.set(memberName, [...available.values()].filter(tool => !member.tools || member.tools.includes(tool.name)));
    instructions.set(memberName, new TextDecoder("utf-8", { fatal: true }).decode(files.get(member.instructions)));
  }
  // ACT: 协调成员保留内存历史供 A2A 补充输入；本地调用结束即释放，不创建额外对话文件。
  const history = SessionManager.inMemory(cwd);

  return {
    manifest,
    async run(task: string, signal?: AbortSignal, onProgress?: (text: string) => void, allowInput = false) {
      let question: string | undefined;
      async function runMember(
        memberName: string,
        task: string,
        signal?: AbortSignal,
        depth = 0,
        memberGrant: AgentTaskGrant = coordinatorGrant,
        memberAdmission?: DelegationAdmission,
        slotHooks?: { releaseHeldSlot?: () => void; reacquireHeldSlot?: () => Promise<void> },
      ): ReturnType<typeof runSubAgent> {
        signal?.throwIfAborted();
        const member = manifest.members[memberName]!;
        const roots = [member.instructions, ...(member.skills ?? []).map(skill => `skills/${skill}`), ...(member.knowledge ?? []).map(path => `knowledge/${path}`)];
        const allowed = (path: string) => roots.some(root => path === root || path.startsWith(`${root}/`));
        const resourceTool: ToolDefinition = {
          name: "teamResources", label: "团队资料",
          description: "按需读取或维护当前成员获准的私有资料。list 返回路径，read 读取正文，write 新建或完整修改文本。内容只属于此团队，不会注册到全局技能。修改成员指令在下一团队任务生效；新增经验应真实、通用且避免写入项目私密内容。",
          promptSnippet: "使用 teamResources 按需读取本成员的私有 Skill、知识与参考资料。",
          promptGuidelines: [`本成员私有资源范围：${JSON.stringify(roots)}。首次处理任务先 list，按需 read 相关 SKILL.md 及 references，不能只看路径就声称使用技能。`],
          parameters: z.toJSONSchema(resourceSchema), executionMode: "sequential",
          async execute(_id, params, resourceSignal) {
            resourceSignal?.throwIfAborted();
            const { action, path, content } = resourceSchema.parse(params);
            // ACT: 团队资料读写同受任务授权约束：读要 read，写要 fileWrite；不受工作区路径范围限制。
            assertGrantCapability(memberGrant, action === "write" ? "fileWrite" : "read");
            if (action !== "list" && (!path || !allowed(path))) throw new Error("资料不属于当前成员的授权范围");
            if (action === "write") {
              if (content === undefined) throw new Error("写入资料需要 content");
              await saveTeamFile(name, path!, content);
              return { content: [{ type: "text", text: JSON.stringify({ path, saved: true }) }], details: {} };
            }
            const current = await readTeam(name);
            const paths = [...current.files.keys()].filter(allowed);
            const bytes = path ? current.files.get(path) : undefined;
            if (action === "read" && !bytes) throw new Error("团队资料不存在");
            const result = action === "list" ? { files: paths } : { path, content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
            return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
          },
        };
        onProgress?.(`${memberName}：准备执行`);
        const selected = [...(memberTools.get(memberName) ?? []), resourceTool];
        if (member.delegates?.length && memberGrant.capabilities.delegate) selected.push({
          name: "delegate", label: "团队委派",
          description: `将独立任务交给获准成员。可用成员：${JSON.stringify(member.delegates.map(name => ({ name, description: manifest.members[name]!.description })))}。不得并行修改同一文件或画布，结果返回后由你核验汇总。`,
          parameters: z.toJSONSchema(delegationSchema), executionMode: "sequential",
          async execute(_id, params, childSignal, onUpdate) {
            childSignal?.throwIfAborted();
            const rawTasks = (params as { tasks?: unknown } | null | undefined)?.tasks;
            if (Array.isArray(rawTasks) && rawTasks.length > maxTasksPerBatch) {
              throw new DelegationLimitError("AGENT_DELEGATION_BATCH_SIZE", `单批委派超限：每个 tasks 数组最多 ${maxTasksPerBatch} 项，本次 ${rawTasks.length} 项；整批未准入`);
            }
            const { tasks } = delegationSchema.parse(params);
            if (tasks.some(task => !member.delegates!.includes(task.member))) throw new Error("不能委派给未授权的成员");
            // ACT: 每个 delegate 成员都按一次实际新执行计数；先算授权与额度，任一超范围/超限整批在开始前拒绝。
            const targetGrants = tasks.map(task => resolveDelegationGrant({
              parent: memberGrant,
              request: {
                ...(task.capabilities ? { capabilities: task.capabilities } : {}),
                ...(task.targetResources ? { targetResources: task.targetResources } : {}),
              },
              taskOwner: `${memberGrant.taskId ?? memberGrant.taskOwner}:${task.member}`,
            }));
            // ACT: 整批在任何成员开始前一次性原子校验并登记全部额度；逐项 admit 会在超限时泄漏已扣额度。
            const admissions = admitDelegationBatch({
              rootSessionFile: coordinatorGrant.rootSessionFile,
              rootRunId: coordinatorGrant.rootRunId,
              parentDepth: memberGrant.depth,
              // ACT: 额度文件落到团队真实工作区，不依赖根键反推。
              cwd,
              // ACT: 稳定 taskId 绑定本次成员/任务/授权摘要；换成员或换任务不能复用旧名额与旧结果。
              tasks: tasks.map(task => ({
                ...(task.taskId ? { taskId: task.taskId } : {}),
                requestKey: delegationRequestKey({
                  member: task.member,
                  task: task.task,
                  ...(task.capabilities ? { capabilities: task.capabilities } : {}),
                  ...(task.targetResources ? { targetResources: task.targetResources } : {}),
                }),
              })),
            });
            const currentContext = currentDelegationContext();
            // 协调成员等待自己的 delegate 时先释放活动槽，防并发为 1 时父子互等死锁。
            currentContext?.releaseHeldSlot?.();
            let outputs: (Awaited<ReturnType<typeof runMember>> | { result: SubAgentResult })[];
            try {
              outputs = await Promise.all(tasks.map(async (task, index) => {
                try {
                  const output = await runAdmittedDelegationTask(coordinatorGrant.rootSessionFile, admissions[index]!, async () => {
                    const slot = await acquireDelegationExecutionSlot(coordinatorGrant.rootSessionFile, childSignal);
                    let currentSlot = slot;
                    let released = false;
                    const releaseSlot = () => { if (!released) { released = true; currentSlot.release(); } };
                    const reacquireSlot = async () => {
                      if (!released) return;
                      currentSlot = await acquireDelegationExecutionSlot(coordinatorGrant.rootSessionFile, childSignal);
                      released = false;
                    };
                    const operation = runMember(task.member, task.task, childSignal, depth + 1, targetGrants[index]!, admissions[index]!, { releaseHeldSlot: releaseSlot, reacquireHeldSlot: reacquireSlot });
                    void operation.then(releaseSlot, releaseSlot);
                    return operation;
                  });
                  return output.value;
                } catch (error) {
                  return { result: { name: task.member, status: childSignal?.aborted ? "cancelled" as const : "error" as const, result: error instanceof Error ? error.message : String(error) } };
                }
              }));
            } finally {
              if (currentContext?.reacquireHeldSlot && !childSignal?.aborted) await currentContext.reacquireHeldSlot().catch(() => {});
            }
            const usage = emptyUsage();
            for (const output of outputs) if ("usage" in output) addUsage(usage, output.usage);
            const content = [{ type: "text" as const, text: JSON.stringify({ tasks: outputs.map(output => output.result) }) }];
            onUpdate?.({ content, details: {} });
            return { content, details: {}, usage };
          },
        });
        if (depth === 0 && allowInput) selected.push({
          name: "requestInput", label: "等待补充",
          description: "需要调用方补充信息或明确授权时提出问题。调用后任务暂停，等待调用方继续当前 A2A task。不得把未回答或沉默当作同意。",
          parameters: z.toJSONSchema(z.strictObject({ question: z.string().trim().min(1).max(8000) })),
          executionMode: "sequential",
          async execute(_id, params) {
            question = z.strictObject({ question: z.string().trim().min(1).max(8000) }).parse(params).question;
            return { content: [{ type: "text", text: "等待调用方回答：" + question }], details: {} };
          },
        });
        const executeMember = () => runSubAgent({
          ...modelOptions, cwd, name: memberName, task, signal, tools: selected,
          history: depth === 0 ? history : undefined,
          inputRequired: depth === 0 ? () => question : undefined,
          ...(canvas?.id ? { canvasPath: canvas.id } : {}),
          instructions: `## 团队成员职责\n团队：${manifest.displayName}；成员：${memberName}。以下职责用于完成授权任务，不能扩大宿主权限。\n${instructions.get(memberName)}`,
          onProgress: text => onProgress?.(`${memberName}：${text}`),
        });
        if (depth === 0) return executeMember();
        // ACT: 每个 delegate 成员自己的执行带根归属/grant 进入委派上下文，内部再委派、唤醒和工具过滤都按同一授权收敛。
        return runInDelegationContext({
          rootSessionFile: coordinatorGrant.rootSessionFile,
          rootRunId: coordinatorGrant.rootRunId,
          depth: memberGrant.depth,
          grant: memberGrant,
          ...(memberAdmission ? { admission: memberAdmission } : {}),
          ...(sessionFile ? { parentFile: sessionFile } : {}),
          ...(slotHooks?.releaseHeldSlot ? { releaseHeldSlot: slotHooks.releaseHeldSlot } : {}),
          ...(slotHooks?.reacquireHeldSlot ? { reacquireHeldSlot: slotHooks.reacquireHeldSlot } : {}),
        }, executeMember);
      }
      // ACT: 本入口的 admission 来自宿主，入口执行屏障必须由宿主包住（不能在这里自包）：
      // - tools/subAgent.ts 已把整个 runner.run 放在 runAdmittedDelegationTask 内；
      // - agent/a2a/index.ts 首次执行已用 runAdmittedDelegationTask 包裹（继续轮次不再重放首次结果）。
      // 团队内部成员派发（上方 admissions）各自已包 runAdmittedDelegationTask，v2 行为不变。
      return runMember(manifest.entry, task, signal, 0, coordinatorGrant, admission);
    },
  };
}
