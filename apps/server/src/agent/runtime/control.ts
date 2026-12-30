import { basename, dirname, join, resolve } from "node:path";
import { readFile, readFileSync, writeAtomicSync, writeFileSync, mkdirSync } from "@easyvideogen/file";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { lockWorkspaceFiles, resolveWorkspacePath } from "@/utils/workspace/files";
import { normalizeCanvasPath } from "@easyvideogen/node-shared/timeline";
import type { VideoSettings } from "@easyvideogen/node-shared/videoSettings";
// ACT: 停止恢复由协调器装配；control 不再直接依赖 productionState。
import { runStopRecovery } from "@/agent/runtime/stopRecovery";
import type { ExecutionGate } from "./execution";

export type AgentRunGoal = "chat" | "finalVideo";

/**
 * 当前 run 的权威控制状态。
 * ACT: 只保存最小状态；unattended 是运行中可变的实时值，子 Agent 共享同一个对象引用，
 * 不复制永久布尔快照。controlRevision 在切换无人值守或收到新用户输入时递增。
 */
export type AgentRunControl = {
  execution?: ExecutionGate;
  runId: string;
  sessionId: string;
  sessionPath: string;
  /** 当前工作区根目录；供提交前的契约绑定复核定位制作记录。 */
  workspace?: string;
  canvasId: string;
  /** 本 run 是否已进入制作（由主 Agent 的实际制作决定）；无人值守不改写它。 */
  goal: AgentRunGoal;
  /** 本次创作生效的视频设置；工具与系统提示词共用同一份，继续制作优先沿用制作记录中的设置。 */
  videoSettings?: VideoSettings;
  /** 本次创作生效视频设置的权威版本；继续制作与带版本的运行中更新据此拒绝陈旧的全量快照。 */
  videoSettingsRevision?: number;
  /** 本 run 内视频设置最近一次被界面更新覆盖的时间；用于让较晚设置覆盖更早的文字帧策略。 */
  videoSettingsUpdatedAt?: number;
  /** 本轮真实装配的工具名；由运行时写入，控制接口按此复核，不采用前端自报的节点状态。 */
  toolNames?: string[];
  /** 最近一次通过核心能力检查时的 controlRevision；代次变化后付费动作或自动续轮前需重查。 */
  capabilitiesRevision?: number;
  unattended: boolean;
  controlRevision: number;
  /** 已应用的控制命令序号；客户端同一会话内单调递增，用于丢弃乱序/过期写入。 */
  commandSeq?: number;
  /** 无人值守是由启动准备窗口内的意图开启的；能力门失败时可降级而不是让整轮失败。 */
  preparingIntentApplied?: boolean;
  /** 本 run 生效的持久偏好版本；检查点按同一版本启动恢复，版本不一致不自动恢复。 */
  preferenceRevision?: number;
  /** 本 run 使用的文本 Agent 模型；制作可能在 run 中途创建，检查点据此记录可续跑的模型身份。 */
  model?: { providerId: string; modelId: string; thinkingLevel?: string };
  /** 偏好是否已确认落盘；false 表示重启不会保留本次开启（界面必须提示，不能承诺跨重启撤销）。 */
  preferenceDurable?: boolean;
  /**
   * 本轮出现过“已下发给执行端但刷新/接管时无法确认是否已执行”的节点函数操作。
   * ACT: 这种情况下任何再次付费生成都可能与在途订单重复扣费；本轮付费/导出硬拦，必须由用户核对后开新轮。
   */
  productionReconcileRequired?: string;
  /**
   * 恢复入口判定本轮不得自动继续（blocked/stopped/reconcileRequired/waitingExecutor/preferenceMismatch/preferenceOff）的具体原因；
   * 有值时本轮付费/导出工具与自动续轮硬拦，直到制作记录被核对或用户给出新的继续意图。
   */
  productionRecoveryBlocked?: string;
  /**
   * 工具尚未装配完成时收到的无人值守开启意图（不直接 409）：工具就绪后应用并复核核心能力，
   * 失败则降级为普通模式并广播；返回 preparing 视图让前端知道“已受理、待应用”。
   */
  pendingUnattended?: { unattended: boolean; seq?: number; at: number };
  /** 新输入代次；仅用于展示和错误说明，是否已读由 pendingInputIds 判定。 */
  inputRevision: number;
  /** 当前有效要求的摘要 hash 与来源消息 ID（服务端写入）；有效要求据此判定是否对应当前需求。 */
  requirementHash?: string;
  requirementMessageIds?: string[];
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
  /** 已生成但尚未完成素材质检的资产 id；无人值守导出前必须清空。 */
  qualityPending: Set<string>;
  /** run 内素材质检结论；assetId -> 结论。 */
  qualityReports: Map<string, { pass: boolean; summary: string; updatedAt: string; capped?: boolean; deliveryStatus?: "delivered" | "passed" | "deliveredWithGaps" | "cannotDeliverPlayable" }>;
  /** 单素材质检轮次；到 10 轮仍未通过时保留最佳并放行导出，同时记录差距。 */
  qualityAttempts: Map<string, number>;
  /** 逻辑素材槽（同镜头/同 prompt）-> 当前最佳资产 id；重生成时旧失败记录作废。 */
  qualitySlots: Map<string, string>;
  /** 资产 id -> 逻辑槽，记录质检时使用。 */
  qualityAssetSlots: Map<string, string>;
  qualityTaskIds: Map<string, string>;
  /** 成片级验收结论；完成成片后必须由独立验收工具写入（不接受主 Agent 自报 pass/defects）。 */
  finalQuality?: { pass: boolean; summary: string; rounds: number; outputPath?: string; capped?: boolean; deliveryStatus?: "delivered" | "passed" | "deliveredWithGaps" | "cannotDeliverPlayable"; bestVersion?: number };
  /** 成片验收轮次不随重导清零；用于第 10 轮转“最佳+差距”。 */
  finalQualityRounds: number;
  /** 开放式问题的 3 个保留分支；只追加/更新，不删除用户尚未选择的分支。 */
  alternatives: {
    id: string; title: string; directory: string; briefPath: string; timelinePath?: string; canvasPath?: string; status: string;
    outputPath?: string; sourceCanvasPath?: string; sourceRevision?: string;
    /** 方案摘要与实质差别（独立评审或主 Agent 提案），用于切换分支时给主 Agent 实际创作方向。 */
    brief?: string; creativeDirection?: string; keyDifferences?: string[]; shotOutline?: string[];
    /** 分支自己的独立制作记录 id 与独立成片验收摘要。 */
    productionId?: string;
    /** ACT: 分支额度归属主稿 productionId（跨 run 恢复 branchId 时一并投影）。 */
    rootProductionId?: string;
    review?: { pass?: boolean; score?: number; deliveryStatus?: string; summary?: string; rounds?: number; defects?: number; reportPath?: string; evidenceDir?: string };
    gaps?: string[];
    elimination?: { reason: string; evidence: string[] };
  }[];
  /** 最近一份 alternatives manifest 的持久路径；重启/换窗口按它接回分支清单、选择与对比。 */
  alternativesManifestPath?: string;
  alternativesQuestion?: string;
  alternativesStatus?: "pendingBranches" | "inProgress" | "settled";
  alternativesComparison?: {
    generatedAt: string;
    recommendedId?: string;
    order: string[];
    reason: string;
    rows: {
      branchId: string; title: string; status: string; outputPath: string; productionId?: string;
      durationSeconds?: number; ratio?: string; rounds: number; rank: number; selected?: boolean;
      review?: { pass?: boolean; score?: number; deliveryStatus?: string; summary?: string; rounds?: number; defects?: number; reportPath?: string; evidenceDir?: string };
      gaps: string[];
      elimination?: { reason: string; evidence: string[] };
    }[];
  };
  alternativesSelection?: { branchId: string; title: string; selectedAt: string; by: "user" | "auto"; reason?: string; previousBranchId?: string };
  branchId?: string;
  createdAt: number;
};

const controlsByRun = new Map<string, AgentRunControl>();
const controlsBySession = new Map<string, AgentRunControl>();
// ACT: 会话 id 到控制的只读索引，供路由层的画布/时间轴桥实时判断“当前是否无人值守”，
// 避免在桥创建时固化启动布尔值。一个会话同时只有一个活动 run，重复登记以最新控制为准。
const controlsBySessionId = new Map<string, AgentRunControl>();
// ACT: 无人值守开关的运行期订阅；已弹出的提问卡/预算卡需要在开关变化时立即重判，不能等超时。
const unattendedListeners = new WeakMap<AgentRunControl, Set<(unattended: boolean) => void>>();
// ACT: 子 run 的 runId 别名 -> 该 run 归属的根 control；只用于定位，不参与授权判定。
const controlRunAliases = new WeakMap<AgentRunControl, Set<string>>();
// ACT: runId -> 会话文件的持久映射；运行中止/control 已注销后，停止重试仍能按会话落停止检查点。
const agentRunSessionFilesName = "runSessionFiles.json";

function rememberAgentRunSessionFile(control: AgentRunControl) {
  try {
    const directory = dirname(control.sessionPath);
    const path = join(directory, agentRunSessionFilesName);
    let map: Record<string, { sessionFile: string; updatedAt: string }> = {};
    try {
      const raw = readFileSync(path, "utf8") as string;
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) map = parsed as typeof map;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    const sessionFile = control.sessionId || basename(control.sessionPath);
    if (!/^[\w-]+\.jsonl$/.test(sessionFile)) return;
    map[control.runId] = { sessionFile, updatedAt: new Date().toISOString() };
    // ACT: 只保留最近 200 条；映射仅用于停止重试定位，超出窗口的历史 runId 不再需要。
    const entries = Object.entries(map).sort((left, right) => right[1].updatedAt.localeCompare(left[1].updatedAt)).slice(0, 200);
    mkdirSync(directory, { recursive: true });
    writeAtomicSync(path, JSON.stringify(Object.fromEntries(entries), null, 2), { mode: 0o600 });
  } catch (error) {
    console.warn("[agent] 记录 runId→会话文件映射失败：", error);
  }
}

/** 按持久映射定位 runId 归属的会话文件；只在停止/重试等无法找到内存 control 的场景使用。 */
export function getPersistedAgentRunSessionFile(cwd: string, runId: string) {
  try {
    const path = join(cwd, ".agent/sessions", agentRunSessionFilesName);
    const parsed = JSON.parse(readFileSync(path, "utf8") as string) as Record<string, { sessionFile?: unknown }>;
    const entry = parsed?.[runId];
    return entry && typeof entry.sessionFile === "string" && /^[\w-]+\.jsonl$/.test(entry.sessionFile) ? entry.sessionFile : undefined;
  } catch {
    return undefined;
  }
}

export function onAgentRunUnattendedChange(control: AgentRunControl, listener: (unattended: boolean) => void) {
  let listeners = unattendedListeners.get(control);
  if (!listeners) {
    listeners = new Set();
    unattendedListeners.set(control, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) unattendedListeners.delete(control);
  };
}

function sessionKey(path: string) {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// ACT: 同一个 control 上的“能力复核 → 写入”必须串行，避免两条控制命令在 await 处交错后互相翻回。
const controlCommandQueues = new WeakMap<AgentRunControl, Promise<unknown>>();

export function withAgentRunControlLock<T>(control: AgentRunControl, task: () => Promise<T>): Promise<T> {
  const previous = controlCommandQueues.get(control) ?? Promise.resolve();
  const current = previous.then(task, task);
  controlCommandQueues.set(control, current.then(() => undefined, () => undefined));
  return current;
}

/**
 * run 启动准备窗口内的控制意图：/api/agent 在建立权威 control 之前登记，
 * runtime 创建 control 时消费，窗口内的切换不再因“还没有 control”而丢失。
 * ACT: 只是启动窗口的缓冲，不是第二份权威状态；TTL 清理避免异常退出残留。
 */
export type AgentRunPreparingIntent = {
  /** 首条消息还没有 sessionFile 时为空：意图先按 runId 暂存，session 事件后迁移到真实会话路径。 */
  sessionPath?: string;
  sessionId?: string;
  runId: string;
  unattended: boolean;
  seq?: number;
  createdAt: number;
  /** 启动准备窗口内被用户显式关闭过；runtime 消费时还要按会话补写停止检查点与偏好。 */
  closed?: boolean;
};

const preparingIntentTtl = 120_000;
const preparingIntents = new Map<string, AgentRunPreparingIntent>();

function sweepPreparingIntents() {
  const now = Date.now();
  for (const [key, intent] of preparingIntents) {
    if (now - intent.createdAt > preparingIntentTtl) preparingIntents.delete(key);
  }
}

function preparingIntentKey(intent: Pick<AgentRunPreparingIntent, "sessionPath" | "runId">) {
  return intent.sessionPath ? sessionKey(intent.sessionPath) : `run:${intent.runId}`;
}

/** 登记本次启动的准备态意图；返回幂等清理函数，结束/异常路径都要调用。 */
export function registerAgentRunPreparingIntent(input: { sessionPath?: string; sessionId?: string; runId: string; unattended: boolean }) {
  sweepPreparingIntents();
  const intent = { ...input, createdAt: Date.now() } satisfies AgentRunPreparingIntent;
  preparingIntents.set(preparingIntentKey(intent), intent);
  // ACT: 首条消息的临时意图会在 session 事件后迁移到真实会话路径；清理按 runId 找到迁移后的同一条意图。
  return () => {
    for (const [key, value] of preparingIntents) {
      if (value === intent || value.runId === intent.runId) preparingIntents.delete(key);
    }
  };
}

export function getAgentRunPreparingIntent(path: string) {
  sweepPreparingIntents();
  return preparingIntents.get(sessionKey(path));
}

/** 首条消息无 sessionFile 时按 runId 暂存的准备态意图。 */
export function getAgentRunPreparingIntentByRun(runId: string) {
  sweepPreparingIntents();
  return preparingIntents.get(`run:${runId}`);
}

/** session 事件到达后把临时意图迁移到真实会话路径；同名意图已存在时不覆盖（不丢启动窗口内的新意图）。 */
export function migrateAgentRunPreparingIntent(runId: string, sessionPath: string) {
  sweepPreparingIntents();
  const tempKey = `run:${runId}`;
  const intent = preparingIntents.get(tempKey);
  if (!intent) return undefined;
  preparingIntents.delete(tempKey);
  const targetKey = sessionKey(sessionPath);
  const existing = preparingIntents.get(targetKey);
  const migrated: AgentRunPreparingIntent = existing && existing.runId === intent.runId
    ? { ...intent, ...existing, sessionPath, seq: existing.seq ?? intent.seq }
    : { ...intent, sessionPath };
  preparingIntents.set(targetKey, migrated);
  return migrated;
}

/** 工具未就绪时排队开启意图；不改变当前权威 unattended 值。 */
export function queueAgentRunUnattendedIntent(control: AgentRunControl, input: { unattended: boolean; seq?: number }) {
  control.pendingUnattended = { unattended: input.unattended, ...(input.seq !== undefined ? { seq: input.seq } : {}), at: Date.now() };
}

/**
 * 关闭命令撤销准备窗口内待应用的开启。
 * ACT: 即使活动值已经是 false 也要撤销；否则工具就绪后会把旧的开启意图应用回来。
 */
export function cancelAgentRunUnattendedIntent(control: AgentRunControl) {
  delete control.pendingUnattended;
}

/** 工具装配完成后取出待应用意图（只消费一次）。 */
export function consumeAgentRunUnattendedIntent(control: AgentRunControl) {
  const intent = control.pendingUnattended;
  delete control.pendingUnattended;
  // ACT: 只在它仍是最新意图时应用；期间已有更新的控制命令（commandSeq 已前进）时丢弃旧值，不回放开启。
  if (intent && intent.seq !== undefined && control.commandSeq !== undefined && control.commandSeq !== intent.seq) return undefined;
  return intent;
}

/**
 * 准备窗口内的控制命令只更新意图；seq <= 已应用序号视为过期，不改状态。
 * ACT: 旧命令（含刷新后从头编号的迟到 seq）不得翻回运行态；客户端必须先对齐服务端 commandSeq 再递增发送，
 * 收到 stale-seq 时按返回视图对齐并重试一次，保证真实用户操作不会被刷新吞掉。
 * 返回 false 表示命令未应用，调用方应返回 AGENT_CONTROL_STALE_SEQ 并携带当前权威视图。
 */
export function updateAgentRunPreparingIntent(intent: AgentRunPreparingIntent, command: { seq?: number; unattended: boolean }) {
  if (isAgentRunCommandSeqStale(intent.seq, command.seq)) return false;
  // ACT: 准备窗口内关闭自动模式没有权威 control，必须在这里同步落停止检查点+偏好 false；
  // 落盘失败时保持原意图并抛出，让接口返回非 2xx，不能只把意图改成 false 就承诺“已关闭”。
  const closing = command.unattended === false && intent.unattended === true;
  if (closing) persistPreparingCloseSync(intent);
  if (command.seq !== undefined) intent.seq = command.seq;
  intent.unattended = command.unattended;
  if (closing) intent.closed = true;
  return true;
}

/** 从系统会话路径反推工作区与会话文件名；路径不合法时返回 undefined（交给 runtime 消费时补写）。 */
function preparingIntentLocation(intent: AgentRunPreparingIntent) {
  if (!intent.sessionPath) return undefined;
  const sessionFile = basename(intent.sessionPath);
  if (!/^[\w-]+\.jsonl$/.test(sessionFile)) return undefined;
  const cwd = dirname(dirname(dirname(resolve(intent.sessionPath))));
  return { cwd, sessionFile };
}

/**
 * ACT: 启动窗口内关闭自动模式的同步落盘（停止检查点 + 偏好 false）。
 * 失败抛出带状态码的错误，路由据此返回非 2xx；成功的同一份值后续重复保存不会递增偏好版本。
 */
function persistPreparingCloseSync(intent: AgentRunPreparingIntent) {
  const location = preparingIntentLocation(intent);
  if (!location) return;
  try {
    runStopRecovery(location.cwd, location.sessionFile, { reason: "preferenceDisabled", by: "preference", ...(intent.runId ? { runId: intent.runId } : {}) });
  } catch (error) {
    throw Object.assign(new Error(`自动模式已关闭，但无法持久阻止重启自动恢复（${error instanceof Error ? error.message : String(error)}）。请在重启前人工确认制作记录。`), {
      status: 500, code: "AGENT_STOP_NOT_PERSISTED",
    });
  }
  try {
    appendUnattendedPreferenceSync(location.cwd, location.sessionFile, { unattended: false });
  } catch (error) {
    throw Object.assign(new Error(`自动模式未保存：重启偏好未保存（${error instanceof Error ? error.message : String(error)}）。本次运行已暂停自动模式，重启后不会沿用该偏好。`), {
      status: 503, code: "AGENT_UNATTENDED_PREFERENCE_UNSAVED",
    });
  }
}

/** seq 是客户端在同一会话/窗口内单调递增的控制命令序号；缺省表示旧客户端，只保留 CAS 保护。 */
export function isAgentRunCommandSeqStale(appliedSeq: number | undefined, seq: number | undefined) {
  return seq !== undefined && seq <= (appliedSeq ?? 0);
}

export function agentRunPreparingIntentView(intent: AgentRunPreparingIntent | undefined) {
  if (!intent) return undefined;
  return {
    state: "preparing" as const,
    runId: intent.runId,
    sessionId: intent.sessionId ?? "",
    unattended: intent.unattended,
    controlRevision: 0,
    commandSeq: intent.seq ?? 0,
    // ACT: 准备态还没有权威设置；固定下发 null/0，客户端据此把本地版本重置到本轮基线。
    videoSettings: null,
    videoSettingsRevision: 0,
    // ACT: 工具未就绪时返回 preparing 语义（已受理、待应用），前端不会以为开启失败；工具就绪后广播 active。
    pendingApply: true,
  };
}

/**
 * 顶层 run 创建 control 后消费准备态意图。
 * ACT: 只消费同一 runId 的意图；其他 run 的迟到意图交给 TTL 清理。
 */
export function consumeAgentRunPreparingIntent(control: AgentRunControl) {
  sweepPreparingIntents();
  const key = sessionKey(control.sessionPath);
  const intent = preparingIntents.get(key);
  if (!intent || intent.runId !== control.runId) return undefined;
  preparingIntents.delete(key);
  if (intent.seq !== undefined && (control.commandSeq === undefined || intent.seq > control.commandSeq)) control.commandSeq = intent.seq;
  const changed = control.unattended !== intent.unattended;
  setAgentRunUnattended(control, intent.unattended);
  if (changed && control.unattended) control.preparingIntentApplied = true;
  return intent;
}

export function createAgentRunControl(input: {
  runId: string;
  sessionId: string;
  sessionPath: string;
  workspace?: string;
  canvasId: string;
  goal?: AgentRunGoal;
  unattended: boolean;
  videoSettings?: VideoSettings;
  videoSettingsRevision?: number;
  model?: { providerId: string; modelId: string; thinkingLevel?: string };
}): AgentRunControl {
  return {
    runId: input.runId,
    sessionId: input.sessionId,
    sessionPath: input.sessionPath,
    ...(input.workspace ? { workspace: input.workspace } : {}),
    canvasId: input.canvasId,
    goal: resolveAgentRunGoal(input.goal),
    unattended: input.unattended,
    ...(input.videoSettings ? { videoSettings: input.videoSettings } : {}),
    ...(input.videoSettings && input.videoSettingsRevision !== undefined ? { videoSettingsRevision: input.videoSettingsRevision } : {}),
    ...(input.model ? { model: input.model } : {}),
    // ACT: 启动消息本身不是“待处理新输入”，初始输入不进入待读集合；后续插话按真实 queueId 记账。
    controlRevision: 1,
    inputRevision: 1,
    pendingInputIds: new Set<string>(),
    videoRatios: new Set<string>(),
    autoChoiceValues: new Map<string, number>(),
    qualityPending: new Set<string>(),
    qualityReports: new Map<string, { pass: boolean; summary: string; updatedAt: string; capped?: boolean; deliveryStatus?: "delivered" | "passed" | "deliveredWithGaps" | "cannotDeliverPlayable" }>(),
    qualityAttempts: new Map<string, number>(),
    qualitySlots: new Map<string, string>(),
    qualityAssetSlots: new Map<string, string>(),
    qualityTaskIds: new Map<string, string>(),
    finalQualityRounds: 0,
    alternatives: [],
    createdAt: Date.now(),
  } satisfies AgentRunControl;
}

export function registerAgentRunControl(control: AgentRunControl) {
  controlsByRun.set(control.runId, control);
  controlsBySession.set(sessionKey(control.sessionPath), control);
  controlsBySessionId.set(control.sessionId, control);
  rememberAgentRunSessionFile(control);
  return () => {
    if (controlsByRun.get(control.runId) === control) controlsByRun.delete(control.runId);
    if (controlsBySession.get(sessionKey(control.sessionPath)) === control) controlsBySession.delete(sessionKey(control.sessionPath));
    if (controlsBySessionId.get(control.sessionId) === control) controlsBySessionId.delete(control.sessionId);
    // ACT: 根注销时连同子 run 别名一起清理，避免子 runId 指向已失效的控制对象。
    for (const runId of controlRunAliases.get(control) ?? []) {
      if (controlsByRun.get(runId) === control) controlsByRun.delete(runId);
    }
    controlRunAliases.delete(control);
  };
}

/**
 * 子 run 的 runId 别名：委派/节点入口用 sessionFile + runId 双条件定位父控制对象。
 * ACT: 只把子 runId 指向同一 control 引用，绝不覆盖根 runId；活动性与自动授权仍以根的
 * runId/controlRevision/开关为准，子 run 别名只用于定位，不放大授权。
 */
export function registerAgentRunControlRun(control: AgentRunControl, runId: string) {
  if (!runId || runId === control.runId) return () => {};
  controlsByRun.set(runId, control);
  let aliases = controlRunAliases.get(control);
  if (!aliases) {
    aliases = new Set<string>();
    controlRunAliases.set(control, aliases);
  }
  aliases.add(runId);
  return () => {
    if (controlsByRun.get(runId) === control) controlsByRun.delete(runId);
    aliases.delete(runId);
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

export function getAgentRunControlBySessionId(sessionId: string) {
  return controlsBySessionId.get(sessionId);
}

/**
 * ACT: 控制对象必须按工作区 + 会话定位；不同项目可能存在同名 sessionFile，
 * 只按 sessionId 查询会把克隆项目的控制状态串到一起。
 */
export function getAgentRunControlByDirectorySession(directory: string, sessionFile: string) {
  return getAgentRunControlBySession(resolve(directory, ".agent/sessions", sessionFile));
}

function normalizedFsPath(path: string) {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// ---------------------------------------------------------------------------
// 画布执行器租约
// ---------------------------------------------------------------------------

/**
 * 画布执行器实际挂载租约：按规范工作目录、会话、画布冻结最新执行代次。
 * ACT: 同一工程的不同画布各自记录；连接流在线或时间轴在线都不代表目标画布已挂载。
 */
export type CanvasExecutorLease = {
  cwd: string;
  sessionFile: string;
  canvasPath: string;
  executorGeneration: number;
  mountedAt: number;
  windowId?: string;
};

const canvasExecutorLeases = new Map<string, CanvasExecutorLease>();

/** 会话既可用会话文件名也可用完整会话路径定位；租约统一按文件名归一。 */
function canvasExecutorSessionKey(sessionFile: string) {
  const normalized = sessionFile.trim().replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function canvasExecutorTarget(input: { cwd: string; sessionFile: string; canvasPath: string; windowId?: string }) {
  const cwd = normalizedFsPath(input.cwd);
  const sessionFile = canvasExecutorSessionKey(input.sessionFile);
  const canvasPath = normalizeCanvasPath(input.canvasPath);
  if (!cwd || !sessionFile || !canvasPath || canvasPath === ".") return undefined;
  return { key: `${cwd}\u0000${sessionFile}\u0000${canvasPath}\u0000${input.windowId ?? ""}`, cwd, sessionFile, canvasPath };
}

/**
 * 登记画布执行器实际挂载就绪。
 * ACT: 同键只保留最新执行代次；旧执行端迟到的登记不能降级覆盖新代次。
 */
export function registerCanvasExecutorReady(input: { cwd: string; sessionFile: string; canvasPath: string; executorGeneration: number; windowId?: string }): CanvasExecutorLease | undefined {
  if (!Number.isSafeInteger(input.executorGeneration) || input.executorGeneration < 1) return undefined;
  const target = canvasExecutorTarget(input);
  if (!target) return undefined;
  const existing = canvasExecutorLeases.get(target.key);
  if (existing && existing.executorGeneration > input.executorGeneration) return existing;
  const lease: CanvasExecutorLease = {
    cwd: target.cwd,
    sessionFile: target.sessionFile,
    canvasPath: target.canvasPath,
    executorGeneration: input.executorGeneration,
    mountedAt: Date.now(),
    ...(input.windowId ? { windowId: input.windowId } : {}),
  };
  canvasExecutorLeases.set(target.key, lease);
  return lease;
}

/**
 * 释放指定执行代次的画布租约（切图/卸载）。
 * ACT: 只删除代次匹配的记录；旧代次释放不能移除新代次，返回是否真正移除了记录。
 */
export function releaseCanvasExecutorReady(input: { cwd: string; sessionFile: string; canvasPath: string; executorGeneration: number; windowId?: string }): boolean {
  const target = canvasExecutorTarget(input);
  if (!target) return false;
  const existing = canvasExecutorLeases.get(target.key);
  if (!existing || existing.executorGeneration !== input.executorGeneration) return false;
  canvasExecutorLeases.delete(target.key);
  return true;
}

/**
 * 执行端断连：立即失效匹配工作区/会话（及可选画布/执行代次）的就绪记录。
 * ACT: 带着旧代次的断连只清旧记录，新代次仍就绪；新代次断连后该目标不再有就绪记录。
 */
export function disconnectCanvasExecutor(input: { cwd: string; sessionFile: string; canvasPath?: string; executorGeneration?: number; windowId?: string }): number {
  const cwd = normalizedFsPath(input.cwd);
  const sessionFile = canvasExecutorSessionKey(input.sessionFile);
  const canvasPath = input.canvasPath ? normalizeCanvasPath(input.canvasPath) : undefined;
  if (!cwd || !sessionFile) return 0;
  let removed = 0;
  for (const [key, lease] of canvasExecutorLeases) {
    if (lease.cwd !== cwd || lease.sessionFile !== sessionFile) continue;
    if (canvasPath && lease.canvasPath !== canvasPath) continue;
    if (input.windowId !== undefined && (lease.windowId ?? "") !== input.windowId) continue;
    if (input.executorGeneration !== undefined && lease.executorGeneration !== input.executorGeneration) continue;
    canvasExecutorLeases.delete(key);
    removed += 1;
  }
  return removed;
}

/** 查询目标画布当前就绪租约；指定执行代次时仅匹配该代次，缺省返回当前最新代次。 */
export function getCanvasExecutorLease(input: { cwd: string; sessionFile: string; canvasPath: string; executorGeneration?: number; windowId?: string }): CanvasExecutorLease | undefined {
  const target = canvasExecutorTarget(input);
  if (!target) return undefined;
  const lease = input.windowId !== undefined ? canvasExecutorLeases.get(target.key)
    : [...canvasExecutorLeases.values()].filter(item => item.cwd === target.cwd && item.sessionFile === target.sessionFile && item.canvasPath === target.canvasPath)
      .sort((left, right) => right.executorGeneration - left.executorGeneration)[0];
  if (!lease) return undefined;
  if (input.executorGeneration !== undefined && lease.executorGeneration !== input.executorGeneration) return undefined;
  return { ...lease };
}

/** 目标画布是否确有执行器就绪；指定代次时要求当前租约正是该代次。 */
export function isCanvasExecutorReady(input: { cwd: string; sessionFile: string; canvasPath: string; executorGeneration?: number; windowId?: string }): boolean {
  return getCanvasExecutorLease(input) !== undefined;
}

/** 按工作区、会话与目标画布查询当前有效执行代次；未挂载时返回 undefined。 */
export function getCanvasExecutorGeneration(input: { cwd: string; sessionFile: string; canvasPath: string }): number | undefined {
  return getCanvasExecutorLease(input)?.executorGeneration;
}

/** 列出工作区与会话下所有就绪画布租约；可按画布过滤。 */
export function listCanvasExecutorLeases(input: { cwd: string; sessionFile: string; canvasPath?: string; windowId?: string }): CanvasExecutorLease[] {
  const cwd = normalizedFsPath(input.cwd);
  const sessionFile = canvasExecutorSessionKey(input.sessionFile);
  const canvasPath = input.canvasPath ? normalizeCanvasPath(input.canvasPath) : undefined;
  if (!cwd || !sessionFile) return [];
  const byCanvas = new Map<string, CanvasExecutorLease>();
  for (const lease of canvasExecutorLeases.values()) {
    if (lease.cwd !== cwd || lease.sessionFile !== sessionFile || (canvasPath && lease.canvasPath !== canvasPath)
      || (input.windowId !== undefined && (lease.windowId ?? "") !== input.windowId)) continue;
    const current = byCanvas.get(lease.canvasPath);
    if (!current || current.executorGeneration < lease.executorGeneration) byCanvas.set(lease.canvasPath, lease);
  }
  return [...byCanvas.values()].map(lease => ({ ...lease }));
}

/** ACT: 控制入口先核对 control 的真实会话路径属于请求工作区，同名会话或别的目录的 runId 不能跨工作区生效。 */
export function isAgentRunControlInWorkspace(control: AgentRunControl, cwd: string) {
  return normalizedFsPath(dirname(control.sessionPath)) === normalizedFsPath(join(cwd, ".agent/sessions"));
}

/** 按服务端解析后的会话完整路径定位当前工作区内的控制对象；同名会话以目录区分。 */
export function getAgentRunControlByWorkspaceSession(cwd: string, sessionPath: string) {
  const control = controlsBySession.get(sessionKey(sessionPath));
  return control && isAgentRunControlInWorkspace(control, cwd) ? control : undefined;
}

/** 按请求工作区定位 runId 对应的控制对象；历史 runId 不在此返回，由调用方查持久映射。 */
export function getAgentRunControlByRunInWorkspace(cwd: string, runId: string) {
  const control = controlsByRun.get(runId);
  return control && isAgentRunControlInWorkspace(control, cwd) ? control : undefined;
}

/** ACT: 整项停止要覆盖根 run 与全部后代 run；子 run 共享根 control，按控制对象收集并保持根在前，调用方再去重。 */
export function getAgentRunControlRunIds(control: AgentRunControl) {
  const runIds: string[] = [control.runId];
  for (const [runId, registered] of controlsByRun) {
    if (registered === control && runId !== control.runId) runIds.push(runId);
  }
  return runIds;
}

/**
 * ACT: 收口——任一付费入口（工具/节点批次/重试）共用的待核对闸门。
 * 本轮有已下发但无法确认执行结果的操作时，必须拒绝新的付费提交，先去任务中心/制作记录对账。
 */
export function productionReconcileBlockedError(control: AgentRunControl | undefined) {
  if (!control?.productionReconcileRequired) return undefined;
  return Object.assign(new Error(`本轮有已下发但无法确认执行结果的操作（${control.productionReconcileRequired}），已阻止本次付费提交；请先核对任务中心/制作记录中是否已有订单，不要重复生成，核对后再继续。`), {
    status: 409,
    code: "AGENT_PRODUCTION_RECONCILE_REQUIRED",
    data: { code: "AGENT_PRODUCTION_RECONCILE_REQUIRED", blocked: true, reason: control.productionReconcileRequired },
  });
}

export function markAgentRunReconcileRequired(control: AgentRunControl | undefined, reason: string) {
  if (!control) return;
  control.productionReconcileRequired ??= reason;
}

export function getAgentRunControlByRun(runId: string) {
  return controlsByRun.get(runId);
}

/**
 * ACT: 活动注册表是否仍指向这个根控制对象。
 * 根注销或被新 run 替换后，旧对象即使字段仍是 unattended=true，也不能再授权付费或自动动作。
 */
export function isAgentRunControlActive(control: AgentRunControl | undefined) {
  return !!control
    && controlsByRun.get(control.runId) === control
    && controlsBySession.get(sessionKey(control.sessionPath)) === control;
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
    // ACT: 活动注册表仍指向该对象才可授权；根注销/被新 run 替换后旧自动授权立即作废。
    && isAgentRunControlActive(control)
    && binding.unattendedRunId === control.runId
    && binding.unattendedControlRevision === control.controlRevision;
}

/**
 * 目标由调用方显式指定；无人值守只控制自动确认/自动续轮，不改变交付目标。
 */
export function resolveAgentRunGoal(requestedGoal: AgentRunGoal | undefined): AgentRunGoal {
  return requestedGoal === "finalVideo" ? "finalVideo" : "chat";
}

/**
 * 只有制作记录本身与检查点目标一致地声明了 finalVideo，才把它当作可信的原成片目标。
 * 旧记录二者冲突或缺失一部分时按普通制作恢复，不能凭旧声明自行扩大授权。
 */
export function productionRecordGoal(record: { goal?: string; checkpoint?: { target?: { goal?: string } } }): AgentRunGoal | undefined {
  const declared = record.goal;
  const checkpoint = record.checkpoint?.target?.goal;
  if (declared === "finalVideo" && checkpoint === "finalVideo") return "finalVideo";
  if (declared === "chat" || checkpoint === "chat") return "chat";
  return declared === "finalVideo" || checkpoint === "finalVideo" ? "chat" : undefined;
}

export function setAgentRunUnattended(control: AgentRunControl, unattended: boolean) {
  if (control.unattended === unattended) return control;
  control.unattended = unattended;
  control.controlRevision += 1;
  // ACT: 无人值守只开关自动执行，不改写用户要求的交付目标。
  // ACT: 开关无人值守也是新的控制代次；下一次成功生成应重算比例状态，不能沿用旧目标。
  control.targetRatioResetPending = true;
  for (const listener of unattendedListeners.get(control) ?? []) {
    try { listener(unattended); }
    catch (error) { console.warn("[agent] 无人值守状态订阅者异常：", error); }
  }
  return control;
}

export type AgentRunControlCommand = { seq?: number; unattended: boolean };

/** 控制命令的拒绝原因；路由统一映射为 409，并携带当前权威视图供客户端对齐。 */
export type AgentRunControlCommandCode = "AGENT_CONTROL_STALE" | "AGENT_CONTROL_REVISION_MISMATCH" | "AGENT_CONTROL_STALE_SEQ";

const agentRunControlCommandMessages: Record<AgentRunControlCommandCode, string> = {
  AGENT_CONTROL_STALE: "当前运行任务已变化，请刷新对话后重试",
  AGENT_CONTROL_REVISION_MISMATCH: "无人值守控制状态已变化，请按当前状态重试",
  AGENT_CONTROL_STALE_SEQ: "控制命令已过期，请按当前状态重试",
};

export function agentRunControlCommandMessage(code: AgentRunControlCommandCode) {
  return agentRunControlCommandMessages[code];
}

/** 控制命令拒绝错误：统一 409 + code + 当前权威视图，客户端据此对齐后重试一次。 */
export function agentRunControlCommandError(code: AgentRunControlCommandCode, data: unknown) {
  // ACT: 统一错误处理把 HTTP 状态放进 body.code（数字），字符串 code 只能随 data 下发；
  // 权威视图字段与 code 合并，客户端既能 parseControlView 对齐，也能按 code 区分拒绝原因。
  const payload = data && typeof data === "object" && !Array.isArray(data) ? { ...(data as Record<string, unknown>), code } : { code };
  return Object.assign(new Error(agentRunControlCommandMessages[code]), { status: 409, code, data: payload });
}

/**
 * 控制命令校验（CAS + 目标绑定 + 传输序号），路由在能力复核前调用：
 * runId 不匹配按 stale；expectedRevision 不匹配按 revision mismatch；seq <= 已应用序号按 stale-seq。
 * ACT: 三条规则都在同一处判断，路由不再各自拼条件，乱序/刷新/换窗口才能收敛到同一服务端值。
 */
export function checkAgentRunControlCommand(
  control: AgentRunControl,
  command: { runId?: string; expectedRevision?: number; seq?: number },
): AgentRunControlCommandCode | undefined {
  if (command.runId && command.runId !== control.runId) return "AGENT_CONTROL_STALE";
  // ACT: seq 落后一定意味着旧命令；先按 stale-seq 拒绝，客户端用返回的 commandSeq 对齐后重试。
  if (isAgentRunCommandSeqStale(control.commandSeq, command.seq)) return "AGENT_CONTROL_STALE_SEQ";
  if (command.expectedRevision !== undefined && command.expectedRevision !== control.controlRevision) return "AGENT_CONTROL_REVISION_MISMATCH";
  return undefined;
}

/**
 * 能力复核 await 前后要比对的四项身份：根对象、runId、控制代次、命令序号。
 * ACT: 只在检查前捕获、await 返回后重查；结论过期时成功不写回、失败不降级、不广播旧值。
 */
export type AgentRunControlSnapshot = {
  control: AgentRunControl;
  runId: string;
  controlRevision: number;
  commandSeq?: number;
};

export function captureAgentRunControlSnapshot(control: AgentRunControl): AgentRunControlSnapshot {
  return { control, runId: control.runId, controlRevision: control.controlRevision, commandSeq: control.commandSeq };
}

/** 快照是否已过期；返回拒绝码表示旧结论不得写回。 */
export function checkAgentRunControlSnapshot(snapshot: AgentRunControlSnapshot): AgentRunControlCommandCode | undefined {
  const control = snapshot.control;
  if (!isAgentRunControlActive(control) || control.runId !== snapshot.runId) return "AGENT_CONTROL_STALE";
  if (control.commandSeq !== snapshot.commandSeq) return "AGENT_CONTROL_STALE_SEQ";
  if (control.controlRevision !== snapshot.controlRevision) return "AGENT_CONTROL_REVISION_MISMATCH";
  return undefined;
}

/** 准备态意图的命令校验：同一 runId、seq 单调递增。 */
export function checkAgentRunPreparingIntentCommand(
  intent: AgentRunPreparingIntent,
  command: { runId?: string; seq?: number },
): AgentRunControlCommandCode | undefined {
  if (command.runId && command.runId !== intent.runId) return "AGENT_CONTROL_STALE";
  if (isAgentRunCommandSeqStale(intent.seq, command.seq)) return "AGENT_CONTROL_STALE_SEQ";
  return undefined;
}

/**
 * 应用控制命令：seq 小于等于已应用序号时视为过期，不改写任何状态。
 * ACT: commandSeq 是独立于 controlRevision 的传输层序号；乱序/重复命令不会来回翻转运行态。
 * 返回 false 表示没有应用，路由必须返回 409 + 当前权威视图，由客户端对齐 commandSeq 后重试。
 */
export function applyAgentRunControlCommand(control: AgentRunControl, command: AgentRunControlCommand) {
  if (isAgentRunCommandSeqStale(control.commandSeq, command.seq)) return false;
  if (command.seq !== undefined) control.commandSeq = command.seq;
  setAgentRunUnattended(control, command.unattended);
  return true;
}

/**
 * 已受理控制命令的应用：seq 去重只在路由受理时做一次（checkAgentRunControlCommand）。
 * ACT: 这里不再按同一 seq 判过期；能力复核或入队 await 期间的乱序由调用方用快照重查挡下。
 */
export function applyAcceptedAgentRunControlCommand(control: AgentRunControl, command: AgentRunControlCommand) {
  if (command.seq !== undefined) control.commandSeq = command.seq;
  setAgentRunUnattended(control, command.unattended);
  return true;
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

// ---------------------------------------------------------------------------
// 会话历史里的版本化 unattended 偏好（跨重启的启动意图，不是运行中授权）
// ---------------------------------------------------------------------------

export const unattendedPreferenceCustomType = "easyvideogenUnattendedPreference";
export const unattendedPreferenceVersion = 1;

export type UnattendedPreferenceDoc = {
  version: number;
  /** 保存代次；检查点记录同一值，启动只自动恢复版本匹配、都允许的记录。 */
  revision: number;
  unattended: boolean;
  updatedAt: string;
  runId?: string;
  controlRevision?: number;
};

export type UnattendedPreferenceRead =
  | { kind: "ok"; record?: UnattendedPreferenceDoc }
  | { kind: "blocked"; reason: string };

export type UnattendedPreferenceSave =
  | { saved: true; revision: number; durable: boolean }
  | { saved: false; reason: string };

function normalizePreferenceDoc(raw: unknown): UnattendedPreferenceDoc | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.version !== "number" || typeof value.revision !== "number" || typeof value.unattended !== "boolean") return undefined;
  return {
    version: value.version,
    revision: Math.max(0, Math.trunc(value.revision)),
    unattended: value.unattended,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    ...(typeof value.controlRevision === "number" ? { controlRevision: value.controlRevision } : {}),
  };
}

/** 读取会话历史里最近一次成功保存的偏好；没有记录=默认关闭。损坏/权限失败返回明确阻断，不折成默认值。 */
export async function readUnattendedPreference(cwd: string, sessionFile: string): Promise<UnattendedPreferenceRead> {
  let path: string;
  try {
    path = (await resolveWorkspacePath(cwd, `.agent/sessions/${sessionFile}`, true)).path;
  } catch (error) {
    return { kind: "blocked", reason: error instanceof Error ? error.message : String(error) };
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "ok" };
    return { kind: "blocked", reason: `读取会话历史失败：${code ?? (error instanceof Error ? error.message : String(error))}` };
  }
  let record: UnattendedPreferenceDoc | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: { type?: unknown; customType?: unknown; data?: unknown };
    try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
    if (entry?.type !== "custom" || entry.customType !== unattendedPreferenceCustomType) continue;
    const parsed = normalizePreferenceDoc(entry.data);
    if (!parsed || parsed.version !== unattendedPreferenceVersion) {
      return { kind: "blocked", reason: "偏好记录格式无法识别（版本或结构不匹配），需人工核对会话历史" };
    }
    record = parsed;
  }
  return { kind: "ok", ...(record ? { record } : {}) };
}

/** 偏好写入统一走会话历史：运行中的会话用内存 history（与 SDK 同一条追加链），否则按文件锁打开再追加。 */
async function appendSessionCustomEntry(cwd: string, sessionFile: string, customType: string, data: unknown) {
  const { path } = await resolveWorkspacePath(cwd, `.agent/sessions/${sessionFile}`, true);
  // ACT: 动态导入避免 control ↔ sessions 的模块初始化环；只在调用时取活动会话。
  const sessions = await import("@/agent/runtime/sessions");
  const active = sessions.getActiveAgentSession(path);
  if (active) {
    active.history.appendCustomEntry(customType, data);
    return;
  }
  const release = lockWorkspaceFiles([path]);
  try {
    const history = SessionManager.open(path, dirname(path), cwd);
    history.appendCustomEntry(customType, data);
  } finally { release(); }
}

/**
 * 保存偏好（开启成功后持久化 / 关闭立即撤销）。
 * 返回 durable=false 表示已写入内存历史但磁盘尚未落盘（重启可能读不到）；调用方不能承诺跨重启效果。
 * ACT: revision 只在显式变更（unattended 布尔值变化）时递增；同一值的重复保存（如每次启动补写）保持原版本。
 */
export async function saveUnattendedPreference(cwd: string, sessionFile: string, input: { unattended: boolean; runId?: string; controlRevision?: number }): Promise<UnattendedPreferenceSave> {
  const existing = await readUnattendedPreference(cwd, sessionFile);
  if (existing.kind === "blocked") return { saved: false, reason: existing.reason };
  // ACT: 值未变的重复保存（每次启动的兜底补写）不追加新记录、不递增 revision；磁盘上已有同值记录即可持久。
  if (existing.record && existing.record.unattended === input.unattended) {
    return { saved: true, revision: existing.record.revision, durable: true };
  }
  const revision = (existing.record?.revision ?? 0) + 1;
  const doc: UnattendedPreferenceDoc = {
    version: unattendedPreferenceVersion,
    revision,
    unattended: input.unattended,
    updatedAt: new Date().toISOString(),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.controlRevision !== undefined ? { controlRevision: input.controlRevision } : {}),
  };
  try {
    await appendSessionCustomEntry(cwd, sessionFile, unattendedPreferenceCustomType, doc);
  } catch (error) {
    return { saved: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const written = await readUnattendedPreference(cwd, sessionFile).catch(() => undefined);
  // ACT: 同一 revision 可能因“同值不追加”而重复出现，用 updatedAt 精确判断本次写入是否真的落盘。
  const durable = written?.kind === "ok" && written.record?.revision === doc.revision && written.record?.updatedAt === doc.updatedAt;
  return { saved: true, revision: doc.revision, durable };
}

/**
 * ACT: 启动准备窗口的同步偏好写入。与异步入口同一份解析/版本规则；
 * 只在会话目录已存在时使用（准备窗口没有活动 SDK 会话，避免与内存历史交错）。
 */
function appendUnattendedPreferenceSync(cwd: string, sessionFile: string, input: { unattended: boolean; runId?: string; controlRevision?: number }) {
  const path = join(cwd, ".agent/sessions", sessionFile);
  let existing: UnattendedPreferenceDoc | undefined;
  let history: ReturnType<typeof SessionManager.open> | undefined;
  try {
    history = SessionManager.open(path, dirname(path), cwd);
    for (const entry of history.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== unattendedPreferenceCustomType) continue;
      const parsed = normalizePreferenceDoc(entry.data);
      if (!parsed || parsed.version !== unattendedPreferenceVersion) throw new Error("偏好记录格式无法识别（版本或结构不匹配），需人工核对会话历史");
      existing = parsed;
    }
  } catch (error) {
    // ACT: 非 SDK 会话文件（旧格式/验收夹具）不能打开时按原始行解析追加；版本规则与异步入口一致。
    if (error instanceof Error && error.message.includes("偏好记录格式")) throw error;
    history = undefined;
    for (const line of (readFileSync(path, "utf8") as string).split("\n")) {
      if (!line.trim()) continue;
      let entry: { type?: unknown; customType?: unknown; data?: unknown };
      try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
      if (entry.type !== "custom" || entry.customType !== unattendedPreferenceCustomType) continue;
      const parsed = normalizePreferenceDoc(entry.data);
      if (!parsed || parsed.version !== unattendedPreferenceVersion) throw new Error("偏好记录格式无法识别（版本或结构不匹配），需人工核对会话历史");
      existing = parsed;
    }
  }
  const revision = existing && existing.unattended === input.unattended ? existing.revision : (existing?.revision ?? 0) + 1;
  const doc: UnattendedPreferenceDoc = {
    version: unattendedPreferenceVersion,
    revision,
    unattended: input.unattended,
    updatedAt: new Date().toISOString(),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.controlRevision !== undefined ? { controlRevision: input.controlRevision } : {}),
  };
  if (history) {
    history.appendCustomEntry(unattendedPreferenceCustomType, doc);
    return doc;
  }
  const text = readFileSync(path, "utf8") as string;
  writeFileSync(path, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${JSON.stringify({ type: "custom", customType: unattendedPreferenceCustomType, data: doc })}\n`);
  return doc;
}

/** 无活动 run 时的服务端视图：读持久偏好（客户端打开/刷新/切窗口都按它对齐，不再回落到本地默认关闭）。 */
export async function readPersistedUnattendedView(cwd: string, sessionFile: string) {
  const pref = await readUnattendedPreference(cwd, sessionFile);
  // ACT: 空闲视图没有运行期权威设置；固定下发 null/0，客户端只重置本地版本，不用它覆盖项目设置。
  const base = { state: "idle" as const, sessionId: sessionFile, controlRevision: 0, videoSettings: null, videoSettingsRevision: 0 };
  if (pref.kind === "blocked") {
    return { ...base, unattended: false, preferenceBlocked: true, preferenceReason: pref.reason };
  }
  return {
    ...base,
    unattended: pref.record?.unattended === true,
    ...(pref.record ? { preferenceRevision: pref.record.revision, preferenceSavedAt: pref.record.updatedAt } : {}),
  };
}

/**
 * 控制接口视图：不暴露内部对象引用。
 * ACT: 刷新后前端恢复的只是服务端当前状态；没有活动 run 时由 readPersistedUnattendedView 读持久偏好。
 */
export function agentRunControlView(control: AgentRunControl | undefined) {
  if (!control) return undefined;
  return {
    runId: control.runId,
    sessionId: control.sessionId,
    canvasId: control.canvasId,
    // ACT: goal 随权威视图下发，便于窗口/验收确认“关闭无人值守后目标仍未回退”。
    goal: control.goal,
    // ACT: 权威视频设置随控制视图下发；无设置为 null，客户端据此同步继续后的运行设置，不再回落到旧项目值。
    videoSettings: control.videoSettings ?? null,
    videoSettingsRevision: control.videoSettingsRevision ?? 0,
    unattended: control.unattended,
    controlRevision: control.controlRevision,
    commandSeq: control.commandSeq ?? 0,
    inputRevision: control.inputRevision,
    pendingInput: hasPendingAgentInput(control),
    ...(control.pendingUnattended ? { pendingApply: true, pendingUnattended: control.pendingUnattended.unattended } : {}),
    ...(control.preferenceRevision !== undefined ? { preferenceRevision: control.preferenceRevision } : {}),
    ...(control.preferenceDurable !== undefined ? { preferenceDurable: control.preferenceDurable } : {}),
    qualityPending: control.qualityPending.size,
    qualityFailed: [...control.qualitySlots.values()].filter(assetId => {
      const report = control.qualityReports.get(assetId);
      // ACT: 10 轮上限按独立评分选中的最佳版本保留“未通过”结论，但属于已选定交付，不计入待修失败数。
      return !report || (!report.pass && report.capped !== true);
    }).length,
    finalQuality: control.finalQuality ?? null,
    alternatives: control.alternatives.map(item => ({
      id: item.id, title: item.title, status: item.status,
      ...(item.brief ? { brief: item.brief } : {}),
      ...(item.creativeDirection ? { creativeDirection: item.creativeDirection } : {}),
      ...(item.keyDifferences?.length ? { keyDifferences: item.keyDifferences } : {}),
      ...(item.canvasPath ? { canvasPath: item.canvasPath } : {}),
      ...(item.briefPath ? { briefPath: item.briefPath } : {}),
      ...(item.outputPath ? { outputPath: item.outputPath } : {}),
      ...(item.productionId ? { productionId: item.productionId } : {}),
      ...(item.rootProductionId ? { rootProductionId: item.rootProductionId } : {}),
      ...(item.review ? { review: item.review } : {}),
      ...(item.gaps?.length ? { gaps: item.gaps } : {}),
      ...(item.elimination ? { elimination: item.elimination } : {}),
    })),
    // ACT: 分支清单/对比/选择随控制视图下发；持久文件仍是 alternatives manifest，刷新后从只读接口读同一份。
    ...(control.alternativesManifestPath ? { alternativesManifestPath: control.alternativesManifestPath } : {}),
    ...(control.alternativesQuestion ? { alternativesQuestion: control.alternativesQuestion } : {}),
    ...(control.alternativesStatus ? { alternativesStatus: control.alternativesStatus } : {}),
    ...(control.alternativesComparison ? { alternativesComparison: control.alternativesComparison } : {}),
    ...(control.alternativesSelection ? { alternativesSelection: control.alternativesSelection } : {}),
    // ACT: 跨 run 恢复的当前分支身份随控制快照下发（只读展示/校验用，写盘仍以 manifest/制作记录为准）。
    ...(control.branchId ? { branchId: control.branchId } : {}),
  };
}
