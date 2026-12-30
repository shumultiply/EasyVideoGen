import type { AgentToolCall, AgentStats, AgentContext, AgentSubAgent, AgentMention, AgentQueue, AgentMessageDelivery, AgentEvent, AgentTaskNotice, ExecutionState } from "@easyvideogen/server/agent/types";
import type { AgentAlternativeBranchControl, AgentAlternativesComparison, AgentAlternativeSelection } from "@/lib/agentControl";

export type AgentAttachment = {
  name: string; path: string; mimeType: string; file?: File;
  imageSent?: boolean; imageInput?: "supported" | "unknown";
  /** 服务端已计划按真实图片发送；不等于已送达，只有确认发送成功后 imageSent 才为 true。 */
  imagePlanned?: boolean;
  contentTruncated?: boolean; contentInjectedChars?: number;
  /** 该附件是否实际进入当前模型上下文（服务端投影；预算卸载/压缩后为 false）。旧数据缺省时回退消息级 attachmentsVisible。 */
  visible?: boolean;
  /** 该图片因请求预算被移出本轮上下文；仅压缩导致不可见时为 false。 */
  offloaded?: boolean;
  /** 首页提交事务里该图片已导入的画布节点；重试按这个稳定身份跳过，避免重复建节点。 */
  canvasNodeId?: string;
  importNodeId?: string;
  /** 图片已上传但尚未成功导入画布；首页事务重试时据此补导入。 */
  needsCanvasImport?: boolean;
};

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
  /** ACT: 该条已压缩出当前模型上下文；历史仍保留，仅标注不再随本轮输入发送。 */
  compacted?: boolean;
  /** ACT: 附件随所属消息被压缩出上下文；与 attachmentsVisible=false（预算移出本轮）组合区分原因。 */
  attachmentsCompacted?: boolean;
  mentions?: AgentMention[];
  parts?: AgentMessagePart[];
  streaming?: boolean;
  error?: string;
  report?: { file: string; name: string };
  agentMessage?: { fromFile: string; fromName: string; toFile: string; toName: string; startsTurn?: boolean };
  /** ACT: 服务端投影/实时下发的任务完成通知；只呈现状态与产物路径，不承载任务中心动作。 */
  taskNotice?: AgentTaskNotice;
  /** ACT: 当前恢复阻断/等待执行端/只读跟随的当次提示行；只说明事实，不承载推进动作。 */
  recoveryNotice?: AgentRecoveryNotice;
};

export type AgentRecoveryNotice = {
  kind: "blocked" | "reconcileRequired" | "preferenceConflict" | "waitingExecutor" | "following" | "branch";
  title: string;
  /** 一句话说明下一步；技术原因放进可折叠的 detail，不直接显示原始异常。 */
  hint?: string;
  detail?: string;
};

/** 服务端最近一次上下文压缩的只读投影；摘要可折叠查看，原始消息与日志不改写。 */
export type AgentContextCompaction = {
  summary: string;
  tokensBefore: number;
  createdAt: string;
  firstKeptEntryId?: string;
  compactedMessages: number;
  compactedAttachments: number;
  count: number;
};

export type AgentHistory = { file: string; name: string; displayName?: string; canvasId?: string; canvasName?: string; modified: string; messageCount: number };

/** 服务端制作记录的精简只读摘要（与 server productionState.readProductionProgress(compact) 对齐）。 */
export type AgentProductionProgress = {
  sessionFile: string;
  updatedAt: string;
  productionId: string;
  goal?: string;
  canvasId?: string;
  branchId?: string;
  canvasPath?: string;
  status: "active" | "completed" | "archived";
  startedAt: string;
  pendingQuality: number;
  slots: {
    slot: string;
    shotId?: string;
    status: "registered" | "pendingQuality" | "passed" | "failed" | "capped" | "superseded";
    rounds: number;
    adoptedPath?: string;
    candidates: { path: string; status: string; version: number; qualityRounds: number; adopted: boolean; taskId?: string; createdAt: string }[];
  }[];
  exports: {
    version: number;
    outputPath: string;
    timelineRevision: string;
    targetRatio?: string;
    status: string;
    createdAt: string;
    reviewPath?: string;
    staleReason?: string;
    review?: {
      round: number;
      pass: boolean;
      score?: number;
      summary: string;
      deliveryStatus?: "delivered" | "passed" | "deliveredWithGaps" | "cannotDeliverPlayable";
      defects: number;
      evidence: number;
      evidenceDir: string;
      reviewedAt: string;
    };
  }[];
  final: {
    outputPath: string;
    pass: boolean;
    capped?: boolean;
    summary: string;
    rounds: number;
    deliveryStatus?: "delivered" | "passed" | "deliveredWithGaps" | "cannotDeliverPlayable";
    score?: number;
    bestVersion?: number;
    gaps?: string[];
    /** 交付清单：主成片/验收报告/差距文件与交付前核对清单摘要。 */
    deliverables?: {
      manifestPath: string;
      finalReviewPath?: string;
      gapsPath?: string;
      /** ACT: 与服务端 ProductionDeliveryChecklist 同名字段；成片质量与订单结清分列展示。 */
      checklist?: {
        contractValid?: boolean;
        ok?: boolean;
        cut?: {
          version: number;
          outputPath: string;
          timelineRevision?: string;
          exportTaskId?: string;
          sourceEntryHash?: string;
          finalHash?: string;
          contractHash?: string;
          /** ACT: 服务端 ffprobe 证明的成片可播放性。 */
          playable?: boolean;
        };
        notInCut?: { path: string; slot: string; version: number; status: string }[];
        reconcile?: { kind: "mediaTask" | "operation" | "export" | "reservation"; id: string; detail?: string }[];
        failedReferences?: { path: string; reasons: string[] }[];
      };
      assetReports?: { slot: string; path: string; status: string; adopted?: boolean; version?: number; score?: number }[];
    };
  } | null;
  /** 制作根状态（服务端 deriveRootState）：等待浏览器执行端/待对账/中断/已停止/已交付/失败。 */
  rootState?: "running" | "waitingExecutor" | "reconcileRequired" | "interrupted" | "userStopped" | "delivered" | "failed";
  /** 因浏览器执行端离线而挂起、等待接回的步骤。 */
  waitingExecutorSteps?: string[];
  /** 结果不明、必须先核对再重投的步骤。 */
  reconcileSteps?: string[];
  /** 用户/偏好/系统落盘的停止标志；用户发送新消息即按最新输入继续。 */
  stopped?: { reason: string; at: string; by: "user" | "preference" | "server" };
  /** 制作级自动提交额度用量（按主稿，含其备选分支；跨重启）；limit=0 表示未限制。 */
  submissionBudget: { used: number; limit: number };
  gaps: { id: string; reason: string; slot?: string; taskId?: string; detail?: string; createdAt: string }[];
  // ACT: 待对账/不明订单必须在制作面板可见；status 含 unknown/reconcileRequired 时提示用户先核对，不要重投。
  pendingTasks: { taskId: string; status: string; origin: string; slot?: string; opId?: string; updatedAt?: string }[];
  archived: { productionId: string; goal?: string; status: string; startedAt: string; final?: { pass: boolean; capped?: boolean; rounds: number; outputPath: string }; exportCount: number }[];
};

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
  /** 最近一次上下文压缩的只读摘要与统计；旧服务端无此字段时界面不显示持久提示。 */
  contextCompaction?: AgentContextCompaction;
  parentFile?: string;
  subAgents?: AgentSubAgent[];
  running?: boolean;
  execution?: ExecutionState;
  runId?: string;
  control?: {
    runId: string; sessionId: string; unattended: boolean; controlRevision: number;
    goal?: "chat" | "finalVideo";
    commandSeq?: number; inputRevision?: number; pendingInput?: boolean;
    qualityPending?: number; qualityFailed?: number;
    finalQuality?: { pass: boolean; summary: string; rounds: number; outputPath?: string; capped?: boolean; deliveryStatus?: "delivered" | "passed" | "deliveredWithGaps" | "cannotDeliverPlayable"; bestVersion?: number } | null;
    alternatives?: AgentAlternativeBranchControl[];
    alternativesManifestPath?: string;
    alternativesQuestion?: string;
    alternativesStatus?: "pendingBranches" | "inProgress" | "settled";
    alternativesComparison?: AgentAlternativesComparison;
    alternativesSelection?: AgentAlternativeSelection;
  } | null;
  /** 制作进度摘要；服务端文件持久化，刷新/换窗口后同一份。 */
  production?: AgentProductionProgress | null;
  streamOffset?: number;
  /** 快照序号之前仍处于 pending 的画布/时间轴调用或等待回答的提问；必须单独恢复，不能因增量过滤被丢掉。 */
  /** 仍处于 pending 的桥接调用；子 Agent 事件保留 subAgentEvent 包装以便恢复到子会话。 */
  pendingCalls?: AgentEvent[];
  queue?: AgentQueue;
};
