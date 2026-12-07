import type { AgentToolCall, AgentStats, AgentContext, AgentSubAgent, AgentMention, AgentQueue, AgentMessageDelivery, AgentEvent } from "@easyvideogen/server/agent/types";

export type AgentAttachment = { name: string; path: string; mimeType: string; file?: File; imageSent?: boolean; imageInput?: "supported" | "unknown"; contentTruncated?: boolean; contentInjectedChars?: number };

export type AgentMessagePart =
  | { id: string; type: "text"; content: string }
  | { id: string; type: "thinking"; content: string; collapsed?: boolean; duration?: number }
  | { id: string; type: "tool"; tool: AgentToolCall; collapsed?: boolean };

export type AgentMessage = {
  id: string;
  entryId?: string;
  queueId?: string;
  replyTo?: string;
  delivery?: AgentMessageDelivery;
  role: "user" | "assistant" | "system";
  content: string;
  attachments?: AgentAttachment[];
  attachmentsVisible?: boolean;
  mentions?: AgentMention[];
  parts?: AgentMessagePart[];
  streaming?: boolean;
  error?: string;
  report?: { file: string; name: string };
  agentMessage?: { fromFile: string; fromName: string; toFile: string; toName: string; startsTurn?: boolean };
};

export type AgentHistory = { file: string; name: string; displayName?: string; canvasId?: string; canvasName?: string; modified: string; messageCount: number };

export type AgentConversation = {
  file: string;
  name: string;
  displayName?: string;
  canvasId?: string;
  canvasName?: string;
  messages: AgentMessage[];
  providerId?: string;
  modelId?: string;
  thinkingLevel?: string;
  stats?: AgentStats;
  contextUsage?: AgentContext;
  parentFile?: string;
  subAgents?: AgentSubAgent[];
  running?: boolean;
  runId?: string;
  streamOffset?: number;
  /** 快照序号之前仍处于 pending 的画布/时间轴调用或等待回答的提问；必须独立恢复，不能因增量过滤被丢掉。 */
  /** 仍处于 pending 的桥接调用；子 Agent 事件保留 subAgentEvent 包装以便恢复到子会话。 */
  pendingCalls?: AgentEvent[];
  queue?: AgentQueue;
};
