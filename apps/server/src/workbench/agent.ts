import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { createAgentModel } from "@/agent/runtime/model";
import { configureAgentRequests } from "@/agent/runtime/requests";
import type { WorkbenchTask } from "./types";
import { reportSystemPrompt } from "./prompt";

// ACT: 工作台报告生成是最小 Agent 调用：复用 createAgentModel / createAgentSession / AgentEvent 协议，
// 但不复用画布绑定、付费工具闸门、无人值守续跑和默认系统提示词。工具集固定为空。

export async function runWorkbenchAgentRun(
  directory: string,
  task: WorkbenchTask,
  prompt: string,
  signal: AbortSignal,
  onText?: (delta: string) => void,
) {
  const { runtime, effectiveThinkingLevel } = await createAgentModel(task.model.providerId, task.model.modelId);
  signal.throwIfAborted();
  const agentDir = join(directory, ".agent");
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    // ACT: 报告是幂等重跑，失败由轮次层统一判 failed，这里不额外重试。
    retry: { enabled: false, maxRetries: 0, baseDelayMs: 0, provider: { maxRetries: 0 } },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", systemPromptOverride: () => reportSystemPrompt, appendSystemPrompt: [],
  });
  await resourceLoader.reload();
  signal.throwIfAborted();
  const { session } = await createAgentSession({
    cwd: directory, agentDir, modelRuntime: runtime, model: runtime.getModel(task.model.providerId, task.model.modelId),
    thinkingLevel: effectiveThinkingLevel, sessionManager: SessionManager.inMemory(directory), settingsManager, resourceLoader,
    // 无工具：连内置 read/bash/edit/write 都不挂。
    tools: [], noTools: "all",
  });
  configureAgentRequests(session, undefined, signal);
  let text = "";
  session.subscribe(event => {
    if (event.type !== "message_update") return;
    const update = event.assistantMessageEvent;
    if (update.type === "text_delta") {
      text += update.delta;
      onText?.(update.delta);
    }
    if (update.type === "text_end") text = text.length ? text : update.content;
  });
  try {
    await session.prompt(prompt);
    signal.throwIfAborted();
    return text.trim();
  } finally {
    // ACT: 会话只承载一次报告生成，结束后释放资源，不保留历史。
    await session.abort?.().catch(() => {});
  }
}