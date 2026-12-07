import { z } from "zod";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { CanvasContext } from "@easyvideogen/tools-scaffold/runtime";
import { teamNameSchema } from "@easyvideogen/teams-scaffold/runtime";
import { addUsage, emptyUsage, type SubAgentModel, type SubAgentResult } from "@/agent/runtime/subAgent";
import { createTeamRunner } from "@/agent/teams";
import { runRemoteTeam } from "@/agent/teams/remote";
import { listTeams, getRemoteTeam } from "@/utils/teams";
import conf from "@/utils/conf";

const defaultSubAgentConcurrency = 3;
// ACT: 并发与超时设置分别封顶 32、1h，防止本地配置取消资源上限；调整时应同步核算服务端可承载资源。
const maxSubAgentConcurrency = 32;
const defaultSubAgentTimeoutMs = 10 * 60 * 1000;
const maxSubAgentTimeoutMs = 60 * 60 * 1000;

function readPositiveSetting(key: "subAgentConcurrency" | "subAgentTimeoutMs", fallback: number, maximum: number) {
  const value = conf.get("settings", {})[key];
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
    taskId: z.string().min(1).max(512).optional().describe("继续远端等待补充的 A2A task 时原样传回"),
    contextId: z.string().min(1).max(512).optional().describe("继续远端 A2A 会话时原样传回"),
  })).min(1),
});

export async function createSubAgentTool({ cwd, tools, canvas, runTask, ...modelOptions }: SubAgentModel & {
  cwd: string; tools: ToolDefinition[]; canvas?: CanvasContext;
  runTask: (name: string, task: string, signal?: AbortSignal, onProgress?: (text: string) => void) => Promise<{ result: SubAgentResult; usage: ReturnType<typeof emptyUsage> }>;
}): Promise<ToolDefinition> {
  if (tools.some(tool => tool.name === "subAgent")) throw new Error("工具名称 subAgent 已被内置子任务工具占用");
  const teams = (await listTeams()).filter(team => team.enabled && !team.loadError);
  const concurrency = readPositiveSetting("subAgentConcurrency", defaultSubAgentConcurrency, maxSubAgentConcurrency);
  const timeoutMs = readPositiveSetting("subAgentTimeoutMs", defaultSubAgentTimeoutMs, maxSubAgentTimeoutMs);
  const subAgentTool: ToolDefinition = {
    name: "subAgent", label: "子任务与团队",
    description: `并行执行委派任务，最多同时运行 ${concurrency} 个，每个任务超时 ${timeoutMs} 毫秒。省略 team 创建可继续对话的子 Agent，继承宿主工具，包括提问、继续委派、report 上报以及 listAgents/sendAgentMessage 队友通讯；返回 file 可用于后续联系。指定 team 调用已安装团队或外部 A2A。宿主工具：${[...tools.map(tool => tool.name), "subAgent"].join("、")}。团队目录：${JSON.stringify(teams.map(({ name, description, kind }) => ({ name, description, kind })))}。本地团队按清单分工；超出并发上限的任务排队。`,
    promptSnippet: "按需使用 subAgent 委派独立工作，或指定已安装 team 调用专用团队。",
    promptGuidelines: [
      "简单任务直接完成；委派时提供必要背景和真实授权。并行任务不得修改同一文件或画布；需要交换信息时，子 Agent 使用 listAgents 与 sendAgentMessage 直接协调，拿到依赖结果后再执行。",
      "委派不扩大权限或消耗算力授权。远端团队会收到 task 文本，仅发送完成任务所需且获准分享的内容；不能访问本机工具或未发送的文件。",
      "核验结果和 status；inputRequired 表示等待补充，应向用户确认后带原 taskId/contextId 继续该远端团队。错误、取消、达到限制均不等于完成，不自动重试可能已经产生副作用的任务。",
    ],
    parameters: z.toJSONSchema(parameters, { io: "input", target: "draft-07" }),
    executionMode: "sequential",
    async execute(_id, params, signal, onUpdate) {
      signal?.throwIfAborted();
      const { tasks } = parameters.parse(params);
      const results: SubAgentResult[] = tasks.map(task => ({ name: task.name, status: "running", result: "准备执行" }));
      const usage = emptyUsage();
      const content = () => [{ type: "text" as const, text: JSON.stringify({ tasks: results }) }];
      const update = () => { if (!signal?.aborted) onUpdate?.({ content: content(), details: {} }); };
      update();
      let nextTaskIndex = 0;
      const runNextTask = async () => {
        while (nextTaskIndex < tasks.length) {
          const index = nextTaskIndex++;
          const task = tasks[index]!;
          const timeoutSignal = AbortSignal.timeout(timeoutMs);
          const taskSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
          const onProgress = (text: string) => { if (!taskSignal.aborted) { results[index]!.result = text; update(); } };
          try {
            taskSignal.throwIfAborted();
            const remote = task.team && getRemoteTeam(task.team);
            if ((task.taskId || task.contextId) && !remote) throw new Error("只有远端 A2A 团队支持 taskId/contextId");
            const output = await raceAbort(Promise.resolve().then(() => remote
              ? runRemoteTeam({ ...task, name: task.team!, signal: taskSignal, onProgress })
              : task.team
                ? createTeamRunner({ ...modelOptions, cwd, tools: inheritedTools, canvas, name: task.team }).then(runner => runner.run(task.task, taskSignal, onProgress))
                : runTask(task.name, task.task, taskSignal, onProgress)), taskSignal);
            results[index] = { ...output.result, name: task.name };
            addUsage(usage, output.usage);
          } catch (error) {
            results[index] = { name: task.name, status: signal?.aborted ? "cancelled" : "error", result: error instanceof Error ? error.message : String(error) };
          }
          update();
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => runNextTask()));
      return { content: content(), details: {}, usage };
    },
  };
  const inheritedTools = [...tools, subAgentTool];
  return subAgentTool;
}
