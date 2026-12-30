import type { BridgeProtocolVersion } from "@easyvideogen/node-shared/agentBridgeProtocol";
import type { CanvasToolCall, QuestionRequest, TimelineToolCall, ToolCall } from "@easyvideogen/tools-scaffold/runtime";
import type { ThinkingLevel } from "../../lib/modelReasoning";
import type { ExecutionState } from "./execution";
export type { ExecutionState } from "./execution";

// ACT: 恢复事件的结构化投影只在此定义，不 import server 运行时模块。
// 该文件同时被 Web 通过 @easyvideogen/server/agent/types 编译；本地 `@/` 别名在 Web tsconfig 下会被解析到 apps/web/src。
export type AgentProductionRecoveryStatus =
  | "noProduction"
  | "delivered"
  | "stopped"
  | "preferenceOff"
  | "preferenceMismatch"
  | "blocked"
  | "heldByActiveRun"
  | "waitingExecutor"
  | "reconcileRequired"
  | "resumable";
export type AgentProductionRecoveryStep = { stepId: string; kind: string; status: string; taskId?: string; opId?: string; reason?: string };
export type AgentProductionRecoveryBlock = { kind: "missingPlugin" | "corrupt" | "eacces" | "preferenceConflict" | "reconcileRequired"; retryable: boolean; detail?: string };
export type AgentProductionRecoveryView = { runStarted: boolean; stepPending: number; stepDone: number; externalOrders: number };

export type AgentToolCall = ToolCall & { question?: QuestionRequest & { callId: string } };

export type AgentMention = {
  id: string;
  label: string;
  source:
    | { kind: "canvas"; canvasId: string; canvasName: string; nodeId: string; nodeName: string; outputId: string; outputName: string }
    | { kind: "asset"; path: string };
  dataType: string;
  value: unknown;
};

export type AgentStats = {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  tokensPerSecond?: number;
};

export type AgentContext = { tokens: number | null; contextWindow: number; percent: number | null };

export type AgentQueuedMessage = { id: string; content: string };
export type AgentMessageDelivery = { mode: "steer" | "followUp"; taskMessageId: string };
export type AgentQueue = {
  runId: string;
  revision: number;
  steering: AgentQueuedMessage[];
  followUp: AgentQueuedMessage[];
};

export type AgentSubAgent = {
  file: string;
  runId?: string;
  parentFile: string;
  name: string;
  task: string;
  status: "running" | "completed" | "error" | "limited" | "cancelled" | "inputRequired";
  result?: string;
  providerId?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
};

/**
 * ACT: 节点/媒体任务完成通知的 UI 投影。服务端写入会话时生成稳定 id，
 * 会话历史投影与在线 notice 事件共用它做幂等，避免快照与续流各显示一条。
 */
export type AgentTaskNotice = {
  /** 通知身份；与投影消息 id（taskNotice:<id>）和在线事件 requestId 一致。 */
  id: string;
  taskId?: string;
  /** 媒体任务取任务媒体类型；没有媒体身份的节点通知为 node。 */
  taskKind: "image" | "video" | "audio" | "node";
  status: "succeeded" | "failed";
  /** 服务端任务账本里的真实产物路径；无产物为空数组。 */
  resultPaths: string[];
  /** 服务端权威结算时间（ISO）；历史记录缺省时退回会话条目时间。 */
  settledAt?: string;
};

export type AgentPeerMessage = {
  id: string;
  fromFile: string;
  fromName: string;
  toFile: string;
  toName: string;
  content: string;
  startsTurn?: boolean;
};

export type AgentEvent =
  | { type: "text" | "thinking"; blockId: string; delta?: string; content?: string; done?: boolean }
  | { type: "retry"; blockPrefix: string; replyTo?: string }
  | { type: "compaction"; active: boolean }
  | { type: "execution"; state: ExecutionState }
  | { type: "warning"; message: string; blockId?: string; eventId?: string; needsAction?: boolean }
  | { type: "mediaReceipt"; runId: string; totalQuantity: number; byShotId: { shotId: string | null; quantity: number }[]; tasks?: { taskId: string; shotId: string | null; status: string; quantity: number; retryOfTaskId: string | null }[]; eventId?: string }
  | { type: "tool"; blockId: string; tool: AgentToolCall }
  // ACT: 画布桥调用带发起 run 的会话归属：节点生成要继承同一无人值守授权，任务终态也要能精确回灌所属会话。
  // ACT: opId 即 callId，显式下发给执行端作为可重放操作 ID（持久回执按它查询）。
  // ACT: canvasPath 是服务端入队时冻结的目标画布全路径；executorGeneration 是本次唯一执行端代次，回执必须原样带回。
  // ACT: canvasPath 是执行端应加载的已存在实例（新建/改名时是来源画布）；空工作区首次建画布没有来源时省略，
  // 执行端按旧协议回退到会话绑定/当前上下文，但新建落点仍以服务端账本冻结目的核对回执。
  | ({ type: "canvasCall"; callId: string; opId: string; canvasPath?: string; sourceCanvasPath?: string; targetIntent?: "existing" | "create" | "switch" | "rename"; expectedRevision?: string; documentPath?: string; executorGeneration: number; protocolVersion: BridgeProtocolVersion; sessionFile?: string; rootSessionFile?: string; parentFile?: string; runId?: string } & CanvasToolCall)
  // ACT: 事件必须带上发起调用时的画布：前端若按“当前画布”执行，用户在回合中途切换画布后编辑会写到另一张画布。
  // ACT: executorGeneration 是时间轴写操作的执行端代次；接管后旧代次回执作废。
  | ({ type: "timelineCall"; callId: string; opId: string; canvasPath?: string; expectedRevision?: string; documentPath?: string; executorGeneration: number; protocolVersion: BridgeProtocolVersion; sessionFile?: string; rootSessionFile?: string; parentFile?: string; runId?: string } & TimelineToolCall)
  | ({ type: "question"; callId: string; toolCallId: string } & QuestionRequest)
  // ACT: 任务完成通知同时下发结构化身份/产物；requestId 与 taskNotice.id 一致，前端按 taskNotice:<id> 幂等。
  | { type: "notice"; requestId: string; message: string; eventId?: string; taskNotice?: AgentTaskNotice }
  // ACT: 只发给被接管的旧连接，不进入事件缓冲，避免新窗口回放时误判自己已被接管。
  | { type: "evicted" }
  // ACT: 绑定冲突等可恢复错误带结构化 code/data，前端据此同步权威画布绑定，不再把错误画布写回会话。
  | { type: "error"; message: string; eventId?: string; code?: string; data?: Record<string, unknown> }
  // ACT: 服务端在 run 启动时给出权威画布绑定，窗口据此纠正本地陈旧绑定（改名/多窗口/旧快照）。
  | { type: "session"; file: string; runId: string; canvasId?: string }
  | {
    type: "userMessage"; id: string; queueId?: string; content?: string;
    /** ACT: 实时事件也按附件携带当前可见性；同一消息 id 重发可原地更新预算卸载/恢复状态。 */
    attachments?: {
      name: string; path: string; mimeType: string;
      visible?: boolean; offloaded?: boolean;
      imageSent?: boolean; imageInput?: "supported" | "unknown";
      contentTruncated?: boolean; contentInjectedChars?: number;
    }[];
    mentions?: AgentMention[]; delivery?: AgentMessageDelivery;
  }
  | { type: "subAgent"; agent: AgentSubAgent }
  | { type: "subAgentEvent"; file: string; runId: string; event: AgentEvent }
  | { type: "report"; parentFile: string; file: string; name: string; content: string; id: string }
  | ({ type: "agentMessage" } & AgentPeerMessage)
  | { type: "accepted"; runId: string; message: AgentQueuedMessage & { mode: "steer" | "followUp" } }
  | ({ type: "queue" } & AgentQueue)
  | { type: "stats"; stats: AgentStats; contextUsage?: AgentContext }
  // ACT: 恢复入口统一投影；attach 成功接入后、续流回放之前下发，前端据此展示阻断/步骤/订单数。
  // 该事件不进入 done/error/evicted 的收尾语义，不会结束连接。
  | { type: "productionRecovery"; status: AgentProductionRecoveryStatus; steps: AgentProductionRecoveryStep[]; reason?: string; block?: AgentProductionRecoveryBlock; view: AgentProductionRecoveryView }
  | { type: "done" };
