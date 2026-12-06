import { resolve } from "node:path";

export type AgentRunGoal = "chat" | "finalVideo";

/**
 * 当前 run 的权威控制状态。
 * ACT: 只保存最小状态；unattended 是运行中可变的实时值，子 Agent 共享同一个对象引用，
 * 不复制永久布尔快照。controlRevision 在切换无人值守或收到新用户输入时递增。
 */
export type AgentRunControl = {
  runId: string;
  sessionId: string;
  sessionPath: string;
  canvasId: string;
  /** 本 run 的制作目标；无人值守开启前据此决定是否复核核心制作能力。 */
  goal: AgentRunGoal;
  /** 本轮真实装配的工具名；由运行时写入，控制接口按此复核，不采用前端自报的节点状态。 */
  toolNames?: string[];
  /** 最近一次通过核心能力检查时的 controlRevision；代次变化后付费动作或自动续轮前需重查。 */
  capabilitiesRevision?: number;
  unattended: boolean;
  controlRevision: number;
  /** 新输入代次；仅用于展示和错误说明，是否已读由 pendingInputIds 判定。 */
  inputRevision: number;
  /** 尚未被主 Agent 读取的真实排队用户消息 id；逐条清除，不能用全局版本一次性清零。 */
  pendingInputIds: Set<string>;
  /** 无人值守本轮已确定的视频目标比例；最终导出必须复用同一值。 */
  targetRatio?: string;
  /** 本轮无人值守视频成功生成后出现多个比例时的阻断原因；有值时不得导出。 */
  targetRatioConflict?: string;
  /** 收到新用户输入后，下一次成功生成需要重算比例状态；避免旧的 9:16 把新选择的 16:9 误判成冲突。 */
  targetRatioResetPending?: boolean;
  /** 当前控制代次内成功产出的视频比例（已归一化）。 */
  videoRatios: Set<string>;
  /** 当前 run 内 auto 提问卡实际选中的值；父子 Agent 共享同一控制对象。 */
  autoChoiceValues: Map<string, number>;
  createdAt: number;
};

const controlsByRun = new Map<string, AgentRunControl>();
const controlsBySession = new Map<string, AgentRunControl>();

function sessionKey(path: string) {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function createAgentRunControl(input: {
  runId: string;
  sessionId: string;
  sessionPath: string;
  canvasId: string;
  goal?: AgentRunGoal;
  unattended: boolean;
}): AgentRunControl {
  return {
    runId: input.runId,
    sessionId: input.sessionId,
    sessionPath: input.sessionPath,
    canvasId: input.canvasId,
    goal: input.goal ?? "chat",
    unattended: input.unattended,
    // ACT: 启动消息本身不是“待处理新输入”，初始输入不进入待读集合；后续插话按真实 queueId 记账。
    controlRevision: 1,
    inputRevision: 1,
    pendingInputIds: new Set<string>(),
    videoRatios: new Set<string>(),
    autoChoiceValues: new Map<string, number>(),
    createdAt: Date.now(),
  } satisfies AgentRunControl;
}

export function registerAgentRunControl(control: AgentRunControl) {
  controlsByRun.set(control.runId, control);
  controlsBySession.set(sessionKey(control.sessionPath), control);
  return () => {
    if (controlsByRun.get(control.runId) === control) controlsByRun.delete(control.runId);
    if (controlsBySession.get(sessionKey(control.sessionPath)) === control) controlsBySession.delete(sessionKey(control.sessionPath));
  };
}

/**
 * 子 Agent 的会话路径也指向同一个父控制对象，但只登记 session 别名：
 * 结束子任务时只删除该子路径，不影响父会话或其他并行子会话的映射。
 */
export function registerAgentRunControlSession(control: AgentRunControl, sessionPath: string) {
  const key = sessionKey(sessionPath);
  controlsBySession.set(key, control);
  return () => {
    if (controlsBySession.get(key) === control) controlsBySession.delete(key);
  };
}

export function getAgentRunControlBySession(path: string) {
  return controlsBySession.get(sessionKey(path));
}

/** auto 授权产生时绑定的 run 与控制代次；user 授权不带。 */
export type AutoAuthorizationBinding = {
  unattendedRunId?: string;
  unattendedControlRevision?: number;
};

/**
 * ACT: by:"auto" 的授权只在同一 run、同一 controlRevision 且无人值守仍开启时有效。
 * 关闭无人值守、重新开启、收到新输入或切换 run 后，旧自动授权不得再驱动合同、预算或付费提交。
 * 提问桥与预算模块共用这一处判断，避免各自漂移。
 */
export function isAutoAuthorizationCurrent(control: AgentRunControl | undefined, binding: AutoAuthorizationBinding) {
  return !!control && control.unattended === true
    && binding.unattendedRunId === control.runId
    && binding.unattendedControlRevision === control.controlRevision;
}

export function setAgentRunUnattended(control: AgentRunControl, unattended: boolean) {
  if (control.unattended === unattended) return control;
  control.unattended = unattended;
  control.controlRevision += 1;
  // ACT: 开关无人值守也是新的控制代次；下一次成功生成应重算比例状态，不能沿用旧目标。
  control.targetRatioResetPending = true;
  return control;
}

/**
 * 新用户输入进入当前 run 时按真实 queueId 记一次待处理身份。
 * ACT: 同一 queueId 重复进入（例如 followUp 转 steer）保持原身份，不重复递增版本。
 */
export function noteAgentRunInput(control: AgentRunControl, queueId: string) {
  if (!queueId || control.pendingInputIds.has(queueId)) return;
  control.pendingInputIds.add(queueId);
  control.inputRevision += 1;
  control.controlRevision += 1;
  // ACT: 最新用户输入可能明确改比例；下一次成功生成应重算，而不是把旧比例当成冲突。
  control.targetRatioResetPending = true;
}

/** 只清除当前真正进入模型上下文的这条输入；其他排队消息仍保持未读。 */
export function markAgentInputSeen(control: AgentRunControl, queueId: string | undefined) {
  if (queueId) control.pendingInputIds.delete(queueId);
}

/** 取回排队消息成功后作废其待处理身份；取回失败不应调用。 */
export function forgetAgentRunInput(control: AgentRunControl | undefined, queueId: string) {
  control?.pendingInputIds.delete(queueId);
}

/** 是否存在主 Agent 尚未读取的新用户输入；付费/不可逆工具提交前必须检查。 */
export function hasPendingAgentInput(control: AgentRunControl | undefined) {
  return !!control && control.pendingInputIds.size > 0;
}

/**
 * 控制接口视图：不暴露内部对象引用。
 * ACT: 刷新后前端恢复的只是服务端当前状态；没有活动 run 时返回 undefined，由前端保持默认关闭。
 */
export function agentRunControlView(control: AgentRunControl | undefined) {
  if (!control) return undefined;
  return {
    runId: control.runId,
    sessionId: control.sessionId,
    canvasId: control.canvasId,
    unattended: control.unattended,
    controlRevision: control.controlRevision,
    inputRevision: control.inputRevision,
    pendingInput: hasPendingAgentInput(control),
  };
}