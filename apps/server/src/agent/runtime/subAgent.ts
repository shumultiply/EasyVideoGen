import type { Usage } from "@earendil-works/pi-ai";
import { createAgentSession, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession, CreateAgentSessionOptions, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ToolCall } from "@easyvideogen/tools-scaffold/runtime";
import { createAgentResources } from "@/agent/runtime/resources";
import { configureAgentRequests } from "@/agent/runtime/requests";
import { maybeDowngradeReasoning } from "@/utils/ai";

export type SubAgentModel = Pick<CreateAgentSessionOptions, "modelRuntime" | "model" | "thinkingLevel">;
export type SubAgentResult = {
  name: string;
  file?: string;
  status: "running" | "completed" | "error" | "limited" | "cancelled" | "inputRequired";
  result: string;
  taskId?: string;
  contextId?: string;
};

/**
 * ACT: 根因——视觉评审必须真的能看图。模型未声明图片输入时，读取证据只会得到“不可见”占位，
 * 继续评审等于盲审；这里统一 fail-closed，提示用户把模型“图片输入能力”设为支持或换视觉模型。
 */
export function assertReviewModelCanSeeImages(model: SubAgentModel) {
  const input = (model.model as { input?: readonly string[] } | undefined)?.input;
  // ACT: 未声明图片输入能力也按不可见处理（fail-closed），只有明确声明 image 才允许做视觉评审。
  if (!Array.isArray(input) || !input.includes("image")) {
    throw Object.assign(
      new Error("当前验收模型未声明图片输入能力，无法进行真实视觉验收。请在模型设置中把该模型的“图片输入能力”设为“明确支持图片”，或选择支持视觉的模型后重试。"),
      { status: 400, code: "AGENT_REVIEW_MODEL_NO_IMAGE" },
    );
  }
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

export function addUsage(total: Usage, value: Usage) {
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) total[key] += value[key];
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) total.cost[key] += value.cost[key];
}

export async function runSubAgent(options: SubAgentModel & {
  cwd: string;
  name: string;
  task: string;
  tools: ToolDefinition[];
  instructions?: string;
  signal?: AbortSignal;
  history?: SessionManager;
  inputRequired?: () => string | undefined;
  onTool?: (tool: ToolCall) => void;
  onProgress?: (message: string) => void;
  /** 本次审查/任务必须保留的图片证据路径（业务路径、附件路径或内容 hash）；预算不足时不会卸载。 */
  protectedImagePaths?: readonly string[];
  /** 本次子任务读到的所有图片都视为受保护证据；预算不足时 fail-closed，不静默卸载。 */
  protectAllImages?: boolean;
  /** 当前绑定画布路径；子 Agent 与主 Agent 一样按画布隔离项目记忆/AGENTS，不从旧工作区文件跨画布注入。 */
  canvasPath?: string;
}) {
  const { cwd, name, task, tools, instructions, signal = new AbortController().signal, history, inputRequired, onTool, onProgress, protectedImagePaths, protectAllImages, canvasPath, ...modelOptions } = options;
  const result: SubAgentResult = { name, status: "running", result: "准备执行" };
  const usage = emptyUsage();
  let session: AgentSession | undefined;
  const abort = () => { void session?.abort(); };
  signal.addEventListener("abort", abort, { once: true });
  // A2A 继续任务复用内存历史；只汇总本次新增记录，避免重复计费。
  const previousEntries = history?.getEntries().length ?? 0;
  try {
    signal.throwIfAborted();
    const activeTools = tools.map(tool => ({
      ...tool,
      async execute(...args: Parameters<ToolDefinition["execute"]>) {
        const toolSignal = args[2] ? AbortSignal.any([signal, args[2]]) : signal;
        toolSignal.throwIfAborted();
        // ACT: SDK 在整批工具结束后才停轮；提出问题后不再执行本批后续操作。
        if (inputRequired?.()) throw new Error("任务正在等待调用方补充输入，不能继续执行工具");
        if (tool.name !== "askUser" || !onTool) return tool.execute(args[0], args[1], toolSignal, args[3], args[4]);
        // 子会话的模型调用 ID 可能重复，提问卡片与回答通道使用独立 ID。
        const id = crypto.randomUUID();
        onTool({ id, name: tool.name, args: args[1] as Record<string, unknown>, status: "running" });
        try {
          const output = await tool.execute(id, args[1], toolSignal, args[3], args[4]);
          onTool({ id, name: tool.name, status: "success", result: output.content.filter(part => part.type === "text").map(part => part.text).join("\n") });
          return output;
        } catch (error) {
          onTool({ id, name: tool.name, status: signal.aborted ? "interrupted" : "error", result: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      },
    }));
    const resources = await createAgentResources(cwd, activeTools, SettingsManager.inMemory({
      compaction: { enabled: false },
      // 复用 SDK 的轮次重试，覆盖响应头之后的断流；不叠加供应商层重试。
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000, provider: { maxRetries: 0 } },
    }), instructions, "", "", undefined, canvasPath);
    signal.throwIfAborted();
    ({ session } = await createAgentSession({
      ...modelOptions, ...resources, cwd,
      sessionManager: history ?? SessionManager.inMemory(cwd),
      customTools: activeTools,
      tools: activeTools.map(tool => tool.name),
    }));
    configureAgentRequests(session, undefined, signal, undefined, {
      ...(protectedImagePaths?.length ? { protectedImagePaths } : {}),
      ...(protectAllImages ? { protectAllImages } : {}),
    });
    signal.throwIfAborted();
    session.agent.shouldStopAfterTurn = () => Boolean(inputRequired?.());
    session.subscribe(event => {
      if (signal.aborted) return;
      if (event.type === "message_start" && event.message.role === "assistant") onProgress?.("正在处理");
      if (event.type === "tool_execution_start") onProgress?.(`正在调用 ${event.toolName}`);
    });
    await session.prompt(`你正在执行委派的独立子任务。仅处理下述任务，遵守系统中的授权与工作区规则。缺少信息或授权时，说明阻碍并交回调用方；若提供 requestInput 则使用它等待补充。最终返回简明结论、实际修改的文件相对路径、验证情况与未完成项；长篇产物写入已授权的工作区文件。\n\n${JSON.stringify({ name, task })}`, { expandPromptTemplates: false });
    signal.throwIfAborted();
    const question = inputRequired?.();
    const reply = session.messages.findLast(message => message.role === "assistant");
    if (!reply || reply.role !== "assistant") throw new Error("子任务没有返回回复");
    if (reply.stopReason === "error" || reply.stopReason === "aborted") {
      const message = reply.errorMessage || "子任务执行失败";
      // ACT: session.model.provider 即注册时的 providerId；猜测档位被端点拒绝思考参数时自动降级。
      throw new Error(maybeDowngradeReasoning(session.model?.provider, session.model?.id, message) ?? message);
    }
    const text = question ?? reply.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim();
    if (!text) throw new Error("子任务没有返回文本结果");
    result.status = question ? "inputRequired" : reply.stopReason === "length" || text.length > 16000 ? "limited" : "completed";
    result.result = `${text.slice(0, 16000)}${text.length > 16000 ? "\n[结果过长，已截断；请读取工作区产物]" : ""}${reply.stopReason === "length" ? "\n[模型输出达到长度限制，任务可能未完成]" : ""}`.trim();
  } catch (error) {
    result.status = signal.aborted ? "cancelled" : "error";
    const reason = signal.aborted ? signal.reason : error;
    result.result = reason instanceof Error ? reason.message : "子任务执行失败";
  } finally {
    signal.removeEventListener("abort", abort);
    if (session) {
      try {
        await session.abort();
        for (const entry of session.sessionManager.getEntries().slice(previousEntries)) {
          if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult") && entry.message.usage) addUsage(usage, entry.message.usage);
        }
      } finally { session.dispose(); }
    }
  }
  return { result, usage };
}
