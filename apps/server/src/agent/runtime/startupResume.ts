import { revokeBridgeExecutor } from "@/agent/runtime/bridgeOps";
import { join, resolve } from "node:path";
// ACT: 统一走文件层，不直接引 node:fs；失效目录仍由 catch 兜底回原路径。
import { realpath } from "@easyvideogen/file";
import { getActiveAgentSession } from "@/agent/runtime/sessions";
import { clearProductionRecoveryBlock, inspectProductionState, listResumableProductions, readProductionRecoveryBlock, recordProductionRecoveryBlock, resumeProductionExecutorSteps } from "@/agent/runtime/productionState";
import type { ProductionCheckpoint, ProductionClaimToken, ProductionRecord, ProductionRecoveryBlock } from "@/agent/runtime/productionState";
import { assertCoreCapabilities, findMissingCoreCapabilities, findMissingDirectorCapabilities, inspectBoundCanvasDirectorTarget, missingDirectorCapabilitiesMessage, type AgentToolName, type MissingDirectorCapabilities } from "@/agent/runtime/capabilities";
import { buildProductionRecoveryView, projectProductionRecoveryState, recoverProductionExecution } from "@/agent/runtime/recovery";
import type { ProductionRecoveryOutcome, ProductionRecoveryStatus, ProductionRecoveryStepView, ProductionRecoveryView } from "@/agent/runtime/recovery";
import { productionRecordGoal, readUnattendedPreference } from "@/agent/runtime/control";
import type { AgentRunGoal } from "@/agent/runtime/control";
import type { AgentEvent } from "@/agent/runtime/types";
import type { CanvasContext } from "@easyvideogen/tools-scaffold/runtime";
import type { ThinkingLevel } from "@/lib/modelReasoning";
import { nodesDirectory } from "@/utils/plugins/nodes";

/**
 * ACT: 启动恢复入口。文档要求“启动或 attach 均从同一恢复入口竞争同一制作的唯一执行权，
 * 对仍准许自动执行的未完制作创建新 run 并恢复步骤”，因此服务启动后必须真的续跑，而不只是打日志。
 *
 * 只恢复“仍准许自动执行”的记录：偏好仍开启且检查点偏好版本匹配（由恢复入口复核）、未用户停止。
 * ACT: 创建 run 前要求存在 pending/running 可执行步骤——没有可执行步骤时启动 run 只会空转；
 * 等执行端/待对账的步骤分别由 attach 接回和恢复对账负责。
 * 同一份制作同一时刻只允许一个续跑 run：进程内用 in-flight Map 去重（并发窗口/启动扫描），
 * run 结束或创建失败后立即释放，后续窗口可以重新接回，不再像旧 startedSessions 那样永久占用。
 */
const launchingSessions = new Map<string, Promise<EnsureProductionRunOutcome>>();

export type StartupResumeOutcome = {
  directory: string;
  sessionFile: string;
  productionId: string;
  started: boolean;
  skipped?: string;
  /** ACT: 本次命中的持久阻断原因（跨重启保留）。 */
  block?: ProductionRecoveryBlock["kind"];
  error?: string;
};

export type EnsureProductionRunOutcome = {
  started: boolean;
  running: boolean;
  status: ProductionRecoveryStatus;
  steps: ProductionRecoveryStepView[];
  runId?: string;
  reason?: string;
  /** ACT: 创建 run 前能力/记录预检命中的阻断。 */
  block?: ProductionRecoveryBlock;
  productionId?: string;
};

type ResumeCandidate = {
  directory: string;
  sessionFile: string;
  productionId: string;
};

type ResumeRunInputs = {
  directory: string;
  sessionFile: string;
  record: ProductionRecord;
  model: { providerId: string; modelId: string; thinkingLevel?: string };
};

// ---------------------------------------------------------------------------
// ACT: 统一入口。attach / takeover / resume / 首窗启动 / 首条消息 run 只经这里
// 完成“执行端上线 → recoverProductionExecution → ensureProductionRun → 统一状态投影”。
// ---------------------------------------------------------------------------

export type ProductionEntryTrigger = "firstWindow" | "attach" | "takeover" | "resume";

export type ProductionEntryOptions = {
  trigger: ProductionEntryTrigger;
  /** 调用方已知的浏览器执行端在线状态；缺少时为 undefined，由恢复入口按检查点持久标记推断。 */
  executorAvailable?: boolean;
  /** ACT: takeover 默认撤销旧浏览器执行端；也可由调用方显式指定（测试/兼容旧路由语义）。 */
  revokePreviousExecutor?: boolean;
  activeOpIds?: ReadonlySet<string>;
  productionId?: string;
  /** 调用方已定位的当前画布/分支；恢复选择据此精确命中，不借 active 或其它制作。 */
  canvasId?: string;
  branchId?: string;
  /**
   * 首条消息路径：本次根 run 已在运行，直接竞争执行权并接回步骤，绝不再创建第二个 run。
   * 其余入口留空，由本函数负责创建/接回唯一续跑 run。
   */
  activeRun?: {
    runId: string;
    productionId?: string;
    goal?: AgentRunGoal;
    canvasId?: string;
    branchId?: string;
    model?: ProductionCheckpoint["model"];
    rootSessionId?: string;
    userContinue?: boolean;
    /** 校验时捕获的继续身份；claim 时据此确认停止标记未被期间新写入的停止替换。 */
    continuation?: ProductionClaimToken;
    restoreAlreadyDone?: boolean;
  };
};

export type ProductionEntryResult = {
  status: ProductionRecoveryStatus;
  productionId?: string;
  started: boolean;
  running: boolean;
  runId?: string;
  steps: ProductionRecoveryStepView[];
  block?: ProductionRecoveryBlock;
  view: ProductionRecoveryView;
  reason?: string;
  /** ACT: 执行端上线侧写（节点操作无法确认）的可展示告警；路由层可在响应头后下发。 */
  reconcileWarning?: string;
  /** 宿主判定用：本次恢复是否允许继续自动执行、是否持有执行权、是否仅系统恢复。 */
  autoContinue: boolean;
  executionHeld: boolean;
  recoveryOnly: boolean;
  /** 原始恢复结果；路由响应只显式挑字段，不会把内部对象整体下发。 */
  recovery: ProductionRecoveryOutcome;
};

const productionRecoveryBlockLabels: Record<ProductionRecoveryBlock["kind"], string> = {
  missingPlugin: "缺少核心工具或节点插件，请先完成插件构建/同步后重试",
  corrupt: "制作记录损坏，需人工修复",
  eacces: "制作记录/偏好文件无法读取（权限或 IO）",
  preferenceConflict: "自动模式偏好与检查点版本不一致",
  reconcileRequired: "有订单或导出需要核对",
};

/** 统一阻断提示：attach 等路由据此发 warning；缺插件/待对账额外给出可执行动作。 */
export function productionRecoveryBlockLabel(block: ProductionRecoveryBlock) {
  return productionRecoveryBlockLabels[block.kind];
}

export type DirectorPreflightTargetSelection = {
  /** 本次操作的真实目标（会话绑定画布/制作目标）；非目标的分支画布不进入该列表。 */
  targetPaths: string[];
  /** 没有任何真实目标、只有 timeline 画布时才记录，供“拒绝仅 timeline”判定。 */
  timelineOnlyPath?: string;
};

/** 按真实目标确定导演预检范围：只认绑定画布与本次操作范围内的制作目标，不把当前分支 timeline 当目标。 */
export function resolveDirectorPreflightTargets(input: {
  boundCanvasId?: string;
  runCanvasId?: string;
  productionTargets?: readonly (string | undefined)[];
  timelineCanvasPath?: string;
}): DirectorPreflightTargetSelection {
  const normalize = (value: string | undefined) => {
    const raw = value?.trim();
    return raw ? raw.replaceAll("\\", "/").replace(/^\.?\//, "") : undefined;
  };
  const targetPaths = [...new Set([input.boundCanvasId, input.runCanvasId, ...(input.productionTargets ?? [])].map(normalize).filter((value): value is string => Boolean(value)))];
  const timelineOnlyPath = normalize(input.timelineCanvasPath);
  return targetPaths.length ? { targetPaths } : { targetPaths: [], ...(timelineOnlyPath ? { timelineOnlyPath } : {}) };
}

export type DirectorPreflightReason = "missingPlugin" | "missingDiscovery" | "missingExecutor" | "targetUnreadable";

export type DirectorPreflightOutcome = {
  required: boolean;
  blocked: boolean;
  targetPaths: string[];
  directorNodes: number;
  write: boolean;
  reason?: DirectorPreflightReason;
  detail?: string;
  message?: string;
  missingTools?: string[];
  missingNodes?: string[];
};

const readDirectorTools = ["getCanvas", "getNodeTools", "readNodeTool"];
// ACT: 生产写前要求四项工具与 findCanvasNodes；只读任务不要求 nodeTools 与 findCanvasNodes。
const writeDirectorTools = ["getCanvas", "findCanvasNodes", "getNodeTools", "nodeTools", "readNodeTool"];

function toolNameSet(tools: readonly AgentToolName[]) {
  return new Set(tools.flatMap(tool => typeof tool === "string" ? (tool ? [tool] : []) : typeof tool.name === "string" && tool.name ? [tool.name] : []));
}

/**
 * 按真实目标做导演能力预检：只有目标画布明确含导演节点才要求导演能力；纯剪辑遇非目标分支导演不受影响。
 * 目标不可读必须阻断；仅 timeline 没有真实目标画布时按缺失目标执行端处理。
 */
export async function preflightDirectorTarget(input: {
  cwd: string;
  tools: readonly AgentToolName[];
  nodesDirectory: string;
  targets: DirectorPreflightTargetSelection;
  /** true 表示生产写执行前（要求四项工具与 findCanvasNodes）；false 表示只读任务。 */
  write: boolean;
  executorAvailable?: boolean;
  /** 目标画布执行端是否在线；缺省时按实际目标画布上下文判断，timeline 不算。 */
  targetCanvasAvailable?: boolean;
}): Promise<DirectorPreflightOutcome> {
  const { cwd, tools, nodesDirectory, targets, write } = input;
  const base = { targetPaths: targets.targetPaths, write };
  let directorNodes = 0;
  for (const target of targets.targetPaths) {
    const inspection = await inspectBoundCanvasDirectorTarget(cwd, target);
    if (inspection.blocked) {
      return {
        ...base, required: false, blocked: true, directorNodes: 0, reason: "targetUnreadable", detail: inspection.detail,
        message: `导演台计划未执行：无法读取绑定画布目标（${target}，${inspection.detail ?? "targetUnreadable"}）。本次没有创建付费媒体任务，也没有写入任何输出；请先恢复或修复该画布后再试。`,
      };
    }
    directorNodes += inspection.directorNodes;
  }
  if (!targets.targetPaths.length) {
    if (targets.timelineOnlyPath) {
      const inspection = await inspectBoundCanvasDirectorTarget(cwd, targets.timelineOnlyPath);
      if (inspection.blocked) {
        return {
          ...base, required: false, blocked: true, directorNodes: 0, reason: "targetUnreadable", detail: inspection.detail,
          message: `导演台计划未执行：无法读取当前时间轴画布（${targets.timelineOnlyPath}）。本次没有创建付费媒体任务，也没有写入任何输出；请先恢复或修复该画布后再试。`,
        };
      }
      if (inspection.status === "director") {
        return {
          ...base, required: true, blocked: true, directorNodes: inspection.directorNodes, reason: "missingExecutor",
          message: "导演台计划未执行：只有时间轴画布而没有已绑定/已保存的目标画布，缺少目标画布执行端。本次没有创建付费媒体任务，也没有写入任何输出；请先绑定目标画布并打开执行窗口后再试。",
        };
      }
    }
    return { ...base, required: false, blocked: false, directorNodes: 0 };
  }
  if (!directorNodes) return { ...base, required: false, blocked: false, directorNodes: 0 };

  const executorReady = input.executorAvailable === true || (input.executorAvailable === undefined && input.targetCanvasAvailable === true);
  const names = toolNameSet(tools);
  const requiredTools = write ? writeDirectorTools : readDirectorTools;
  const missingTools = requiredTools.filter(name => !names.has(name));
  const capability = await findMissingDirectorCapabilities(tools, nodesDirectory, { requireExecutor: true, executorAvailable: executorReady });
  // ACT: 缺插件优先、其次发现工具、再次执行端；只读任务只查只读工具，生产写额外要求 nodeTools 与 findCanvasNodes。
  const reason: DirectorPreflightReason | undefined = capability.nodes.length
    ? "missingPlugin"
    : missingTools.includes("getNodeTools")
    ? "missingDiscovery"
    : !capability.executor
    ? "missingExecutor"
    : missingTools.length
    ? "missingDiscovery"
    : undefined;
  if (!reason) return { ...base, required: true, blocked: false, directorNodes };

  const missing: MissingDirectorCapabilities = {
    reason,
    tools: missingTools.length ? missingTools : capability.tools,
    nodes: capability.nodes,
    executor: capability.executor,
  };
  return {
    ...base, required: true, blocked: true, directorNodes, reason,
    missingTools: missing.tools, missingNodes: missing.nodes,
    message: missingDirectorCapabilitiesMessage(missing),
  };
}

/** 能力预检缓存：只缓存“齐全”的结果，避免启动扫描重复装配工具；缺失时每次重新探测，用户修复后重试可立即续跑。 */
let capabilityProbeSuccess: { key: string; at: number } | undefined;
const capabilityProbeTtlMs = 15_000;

/**
 * ACT: 与 run 内同一核心能力校验（findMissingCoreCapabilities 是它的实现）与导演目标预检。
 * 用轻量工具装配取得本轮会有的工具名（画布上下文只需 id：预检不执行任何工具调用，画布/分镜插件据此登记工具名），
 * 工具与节点插件缺失统一记 missingPlugin 阻断并阻止建 run；缺失只禁止自动重试，用户修复后显式重试允许。
 */
async function probeMissingCorePluginBlock(cwd: string, record: ProductionRecord, executorAvailable = false): Promise<ProductionRecoveryBlock | undefined> {
  const hasCanvas = Boolean(record.canvasPath ?? record.canvasId);
  // ACT: 导演预检按真实目标（记录画布与检查点目标）判断；缓存键必须区分目标不可读/含导演/普通与执行端在线。
  const targets = resolveDirectorPreflightTargets({
    boundCanvasId: record.canvasId,
    productionTargets: [record.canvasPath, record.checkpoint?.target?.canvasPath, record.checkpoint?.target?.canvasId],
  });
  const inspections = await Promise.all(targets.targetPaths.map(target => inspectBoundCanvasDirectorTarget(cwd, target)));
  const blockedDetail = inspections.find(item => item.blocked)?.detail;
  const hasDirector = inspections.some(item => item.status === "director");
  const key = `${cwd}\u0000${hasCanvas ? "canvas" : "noCanvas"}\u0000${blockedDetail ? `blocked:${blockedDetail}` : hasDirector ? "director" : "plain"}\u0000${executorAvailable ? "executor" : "offline"}`;
  const now = Date.now();
  if (capabilityProbeSuccess?.key === key && now - capabilityProbeSuccess.at < capabilityProbeTtlMs) return undefined;
  const block = await detectMissingCoreCapabilities(cwd, { hasCanvas, hasDirector, targets, blockedDetail, executorAvailable, sessionFile: record.sessionFile });
  if (block) capabilityProbeSuccess = undefined;
  else capabilityProbeSuccess = { key, at: now };
  return block;
}

async function detectMissingCoreCapabilities(cwd: string, options: {
  hasCanvas: boolean;
  hasDirector: boolean;
  targets: DirectorPreflightTargetSelection;
  blockedDetail?: "missing" | "outOfBounds" | "readDenied" | "invalidJson" | "invalidCanvas";
  executorAvailable: boolean;
  sessionFile: string;
}): Promise<ProductionRecoveryBlock | undefined> {
  const { hasCanvas, hasDirector, targets, blockedDetail, executorAvailable, sessionFile } = options;
  // ACT: 绑定目标损坏/越界/拒读不能静默按“不含导演”继续；按持久阻断类型交给人工修复后重试。
  if (blockedDetail) {
    return {
      kind: blockedDetail === "readDenied" ? "eacces" : "corrupt",
      retryable: false,
      detail: `绑定画布目标无法读取（${blockedDetail}）；已绑定目标不能静默继续，请先恢复或修复该画布。`,
    };
  }
  try {
    const { createAgentTools } = await import("@/agent/tools");
    // 预检不执行工具：占位画布上下文只提供 id，让画布/分镜插件在装配阶段产出工具名。
    const placeholderCanvas = hasCanvas
      ? { id: "capabilityProbe", call: async () => { throw new Error("能力预检不执行画布调用"); } } as unknown as CanvasContext
      : undefined;
    const tools = await createAgentTools(cwd, placeholderCanvas, undefined, false, undefined, sessionFile);
    // ACT: 直接复用 run 内同一能力门 assertCoreCapabilities（findMissingCoreCapabilities 是它的实现），
    // 预检通过即与 run 内一致；失败时取结构化缺失项写进 detail。
    try {
      await assertCoreCapabilities(tools, nodesDirectory);
      // ACT: 仅真实目标明确含导演节点（或只有 timeline 带导演画布）时追加导演预检；缺插件、发现函数、执行端各自返回原因。
      if (hasDirector || targets.timelineOnlyPath) {
        const outcome = await preflightDirectorTarget({
          cwd, tools, nodesDirectory, targets, write: false, executorAvailable,
        });
        if (outcome.blocked) {
          if (outcome.reason === "targetUnreadable") {
            return { kind: outcome.detail === "readDenied" ? "eacces" : "corrupt", retryable: false, detail: outcome.message ?? "绑定画布目标无法读取" };
          }
          const missing: MissingDirectorCapabilities = {
            reason: outcome.reason, tools: outcome.missingTools ?? [], nodes: outcome.missingNodes ?? [], executor: outcome.reason !== "missingExecutor",
          };
          // ACT: 阻断只禁止自动重试；retryable 仅作兼容字段，detail 写明具体缺失原因与修复入口。
          return { kind: "missingPlugin", retryable: true, detail: outcome.message ?? missingDirectorCapabilitiesMessage(missing) };
        }
      }
      return undefined;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === "AGENT_DIRECTOR_CAPABILITY_MISSING") {
        const missing = (error as { data?: MissingDirectorCapabilities }).data;
        // ACT: 阻断只禁止自动重试；retryable 仅作兼容字段，detail 写明具体缺失原因与修复入口。
        return { kind: "missingPlugin", retryable: true, detail: missing ? missingDirectorCapabilitiesMessage(missing) : `核心能力预检失败：${error instanceof Error ? error.message : String(error)}` };
      }
      if (code !== "AGENT_CORE_CAPABILITY_MISSING") throw error;
    }
    const missing = await findMissingCoreCapabilities(tools, nodesDirectory);
    const detail = [
      ...(missing.tools.length ? [`缺少工具：${missing.tools.join("、")}`] : []),
      ...(missing.nodes.length ? [`缺少节点：${missing.nodes.join("、")}`] : []),
    ].join("；");
    // ACT: 阻断只禁止自动重试；retryable 仅作兼容字段，detail 写明具体缺失原因与修复入口。
    return { kind: "missingPlugin", retryable: true, detail: detail || "核心制作能力不完整" };
  } catch (error) {
    // 工具装配失败（插件损坏/配置非法）同样按能力不完整阻断，避免反复创建 run 后才在 run 内失败。
    return { kind: "missingPlugin", retryable: true, detail: `核心能力预检失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * ACT: 执行端上线侧写。takeover 的撤销执行端/桥账本对账收进统一入口；
 * attach 只在没有浏览器执行端时清理陈旧账本——后台续跑 run 的缓冲写端不是浏览器执行端，
 * 撤销它会把后台期间已下发的写操作误转 reconcileRequired、回放时被丢弃。
 */
async function reconcileExecutorOnEntry(cwd: string, sessionFile: string, options: ProductionEntryOptions): Promise<{ reconcileWarning?: string }> {
  if (options.trigger !== "attach" && options.trigger !== "takeover") return {};
  const { default: u } = await import("@/utils");
  const revokePreviousExecutor = options.revokePreviousExecutor
    ?? (options.trigger === "takeover"
      ? u.agent.isAgentStreamBusy(cwd, sessionFile)
      : !u.agent.hasAgentStreamWriter(cwd, sessionFile) && !u.agent.isAgentStreamBusy(cwd, sessionFile));
  const revoked = revokePreviousExecutor ? await revokeBridgeExecutor(cwd, { sessionFile }) : [];
  u.canvas.settleRevokedCanvasCalls(revoked, sessionFile);
  u.timeline.settleRevokedTimelineCalls(revoked, sessionFile);
  // ACT: 刷新/接管时若有节点函数已下发却无法确认是否执行，本轮后续付费生成必须硬拦：
  // 在途订单可能已经产生，Agent 自动重试会重复扣费。用户核对后再发新消息才重置。
  const uncertainNodeOps = revoked.filter(record =>
    record.status === "reconcileRequired" && record.name === "nodeTools");
  let reconcileWarning: string | undefined;
  if (uncertainNodeOps.length) {
    u.agent.markAgentRunReconcileRequired(
      u.agent.getAgentRunControlBySession(join(cwd, ".agent/sessions", sessionFile)),
      `刷新/接管时有 ${uncertainNodeOps.length} 个节点函数已下发但无法确认执行结果`,
    );
    reconcileWarning = `刷新/接管时有 ${uncertainNodeOps.length} 个节点函数操作无法确认是否已执行；本轮已阻止新的付费生成，请先在任务中心/制作记录核对在途订单，再由用户发新消息继续。`;
  }
  // ACT: 服务重启/接管时把账本里遗留的非终态桥接操作标待核对并写制作 gap（交给主 Agent 核对，不重放）；
  // 当前进程仍在等待的活动调用排除在外。
  await u.agent.recoverPendingBridgeOperations(cwd, sessionFile, {
    activeOpIds: options.activeOpIds ?? new Set([...u.timeline.pendingTimelineCallIds(), ...u.canvas.pendingCanvasCallIds()]),
  }).catch(error => console.warn("[agent] 扫描遗留桥接操作失败：", error));
  return reconcileWarning ? { reconcileWarning } : {};
}

/**
 * ACT: 唯一入口。四个入口（首窗启动/attach/takeover/resume）与首条消息 run 都只调用它：
 * 执行端上线侧写 → 统一恢复 → 需要时创建/接回唯一续跑 run → 同一投影生成 status/steps/block/view。
 * 同一请求只调用一次；不再出现“刚接回却报 heldByActiveRun/只跟随事件流”的自相矛盾。
 */
export async function enterProductionExecution(cwd: string, sessionFile: string, options: ProductionEntryOptions): Promise<ProductionEntryResult> {
  const trigger = options.trigger;
  let reconcileWarning: string | undefined;
  try {
    reconcileWarning = (await reconcileExecutorOnEntry(cwd, sessionFile, options)).reconcileWarning;
  } catch (error) {
    // ACT: 执行端撤销未完成时不能接着授权新写端。
    if (trigger === "attach" || trigger === "takeover") throw error;
    console.warn(`[制作恢复] ${trigger} 执行端上线侧写失败：`, error);
  }
  const activeRun = options.activeRun;
  const recovery = await recoverProductionExecution(cwd, sessionFile, activeRun
    ? {
      trigger: "start",
      runId: activeRun.runId,
      ...(activeRun.productionId ?? options.productionId ? { productionId: activeRun.productionId ?? options.productionId } : {}),
      ...(activeRun.restoreAlreadyDone ? { restoreAlreadyDone: true } : {}),
      ...(options.executorAvailable !== undefined ? { executorAvailable: options.executorAvailable } : {}),
      ...(activeRun.goal ? { goal: activeRun.goal } : {}),
      ...(activeRun.canvasId ? { canvasId: activeRun.canvasId } : {}),
      ...(activeRun.branchId ? { branchId: activeRun.branchId } : {}),
      ...(activeRun.model ? { model: activeRun.model } : {}),
      ...(activeRun.rootSessionId ? { rootSessionId: activeRun.rootSessionId } : {}),
      ...(activeRun.userContinue ? { userContinue: true } : {}),
      ...(activeRun.continuation ? { continuation: activeRun.continuation } : {}),
    }
    : {
      // ACT: 首窗启动只做只读预检；窗口入口按 attach 语义接回执行端，均不在此处抢执行权/解除停止。
      trigger: trigger === "firstWindow" ? "start" : "attach",
      ...(trigger === "firstWindow" ? { recoveryOnly: true } : {}),
      ...(options.executorAvailable !== undefined ? { executorAvailable: options.executorAvailable } : {}),
      ...(options.productionId ? { productionId: options.productionId } : {}),
      ...(options.canvasId ? { canvasId: options.canvasId } : {}),
      ...(options.branchId ? { branchId: options.branchId } : {}),
    });
  let ensured: EnsureProductionRunOutcome | undefined;
  if (!activeRun && recovery.status === "resumable") {
    ensured = await ensureProductionRun(cwd, sessionFile, recovery.productionId ?? options.productionId, {
      precheck: recovery,
      executorAvailable: options.executorAvailable === true,
    }).catch((error): EnsureProductionRunOutcome => {
      console.warn(`[制作恢复] ${trigger} 创建续跑 run 失败：`, error);
      // ACT: 创建失败不得伪装成可继续；按 blocked 返回并保留恢复步骤与底层原因供前端展示。
      return {
        started: false,
        running: false,
        status: "blocked",
        steps: recovery.steps,
        reason: `创建/接回续跑 run 失败：${error instanceof Error ? error.message : String(error)}`,
      };
    });
  }
  const sessionPath = resolve(cwd, ".agent/sessions", sessionFile);
  const activeRunId = getActiveAgentSession(sessionPath)?.runId;
  const started = ensured?.started === true;
  const running = ensured?.running === true || Boolean(activeRunId) || recovery.status === "heldByActiveRun";
  let status: ProductionRecoveryStatus = recovery.status;
  if (ensured) {
    if (ensured.block || !ensured.running) status = ensured.status;
    else if (ensured.started) status = "resumable";
    // ACT: 另一个入口抢先建成 run 时本入口不新建第二个 run，明确返回 heldByActiveRun。
    else status = recovery.status === "resumable" ? "heldByActiveRun" : recovery.status;
  }
  const productionId = activeRun?.productionId ?? recovery.productionId ?? ensured?.productionId ?? options.productionId;
  // ACT: 四入口同一投影函数；步骤/订单数一律从持久制作记录投影，不用恢复中间状态各拼一份。
  const projection = await projectProductionRecoveryState(cwd, sessionFile, productionId ? { productionId } : {}).catch(() => undefined);
  const steps = projection ? projection.steps : (ensured?.steps.length ? ensured.steps : recovery.steps);
  const view = buildProductionRecoveryView({
    steps,
    runStarted: started,
    ...(projection ? { externalOrders: projection.externalOrders } : {}),
  });
  const block = ensured?.block ?? recovery.block;
  const reason = ensured?.reason ?? recovery.reason;
  const resolvedProductionId = projection?.productionId ?? productionId;
  const runId = ensured?.runId ?? recovery.runId;
  const result: ProductionEntryResult = {
    status,
    steps,
    view,
    started,
    running,
    block: block ?? undefined,
    autoContinue: recovery.autoContinue,
    executionHeld: recovery.executionHeld,
    recoveryOnly: recovery.recoveryOnly,
    recovery,
    ...(resolvedProductionId ? { productionId: resolvedProductionId } : {}),
    ...(runId ? { runId } : {}),
    ...(reason ? { reason } : {}),
    ...(reconcileWarning ? { reconcileWarning } : {}),
  };
  // ACT: 恢复日志必须能证明业务步骤前进，不以 started/running 判定成功。
  console.log(`[制作恢复] ${trigger} ${cwd} / ${sessionFile}：status=${status} runStarted=${view.runStarted} running=${running} stepPending=${view.stepPending} stepDone=${view.stepDone} externalOrders=${view.externalOrders}${block ? ` block=${block.kind}` : ""}${reason ? ` reason=${reason}` : ""}`);
  return result;
}

/**
 * ACT: attach 成功后浏览器执行端才真正在线。若这期间 run 把步骤标成了 waitingExecutor
 * （例如新 run 启动瞬间的桥调用失败），在这里按“执行端在线”接回并刷新同一投影；没有等待步骤则不写盘。
 */
export async function confirmProductionExecutorOnline(cwd: string, sessionFile: string, entry: ProductionEntryResult, isCurrent?: () => boolean): Promise<ProductionEntryResult> {
  if (isCurrent?.() === false || !entry.steps.some(step => step.status === "waitingExecutor")) return entry;
  try {
    await resumeProductionExecutorSteps(cwd, sessionFile, { ...(entry.productionId ? { productionId: entry.productionId } : {}), isCurrent });
  } catch (error) {
    console.warn("[制作恢复] attach 后接回等待执行端步骤失败：", error);
    return entry;
  }
  const projection = await projectProductionRecoveryState(cwd, sessionFile, entry.productionId ? { productionId: entry.productionId } : {}).catch(() => undefined);
  if (!projection) return entry;
  // ACT: 接回执行端后按新步骤重算状态：原“等执行端”若已有可运行步骤，改回可续跑（或另一 run 持有）；
  // 路由在 confirm 之后才生成 warning/事件，保证展示的是接回后的状态，而不是接入前的 waitingExecutor。
  const runnable = projection.steps.some(step => step.status === "pending" || step.status === "running");
  const status = entry.status === "waitingExecutor" && runnable
    ? (entry.running ? "heldByActiveRun" : "resumable")
    : entry.status;
  return {
    ...entry,
    status,
    steps: projection.steps,
    view: buildProductionRecoveryView({ steps: projection.steps, runStarted: entry.view.runStarted, externalOrders: projection.externalOrders }),
  };
}

/**
 * ACT: 路由层共用的事件/错误负载组装，避免 attach/takeover 各自拼一份恢复投影。
 * 只挑可下发字段，不透传内部 recovery 对象。
 */
export function productionEntryEvent(entry: ProductionEntryResult): Extract<AgentEvent, { type: "productionRecovery" }> {
  return {
    type: "productionRecovery",
    status: entry.status,
    steps: entry.steps,
    view: entry.view,
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.block ? { block: entry.block } : {}),
  };
}

export function productionEntryErrorData(entry: ProductionEntryResult) {
  return {
    status: entry.status,
    steps: entry.steps,
    view: entry.view,
    ...(entry.block ? { block: entry.block } : {}),
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.recovery.resumedExecutorSteps?.length ? { resumedExecutorSteps: entry.recovery.resumedExecutorSteps } : {}),
  };
}

/** 统一入口结果 → 可展示 warning；stopped/preferenceOff 保持安静（不反复提示）。 */
export function productionEntryWarning(entry: ProductionEntryResult): string | undefined {
  if (entry.status === "blocked") {
    // ACT: 只说真实原因；没有 block 时沿用恢复入口给出的原因，不能把“没有可执行步骤”误报成制作记录不可用。
    const detail = entry.block ? productionRecoveryBlockLabel(entry.block) : entry.reason || "当前状态不允许继续";
    return `制作恢复被阻断：${detail}。在核对/修复前不会自动继续付费或导出。`;
  }
  if (entry.status === "reconcileRequired") {
    const pending = entry.steps.filter(step => step.status === "reconcileRequired").length;
    return `制作还有 ${pending} 个待对账步骤：只按已有订单/导出句柄核对，不再自动重投。`;
  }
  if (entry.status === "heldByActiveRun") {
    return entry.running
      ? "同一制作正在另一窗口运行：本窗口接管事件流，不并发恢复，也不会新建付费任务。"
      : "同一制作正在另一窗口运行：本窗口只跟随事件流，不并发恢复。";
  }
  if (entry.status === "preferenceMismatch") {
    return "制作记录与当前自动模式设置不一致，无法证明继续意图；已暂停自动继续和新增付费，请确认设置后再手动继续。";
  }
  if (entry.status === "resumable" && entry.recovery.resumedExecutorSteps?.length) {
    return `浏览器执行端已接回 ${entry.recovery.resumedExecutorSteps.length} 个挂起步骤。`;
  }
  return undefined;
}

async function candidateRecords(directory: string): Promise<ResumeCandidate[]> {
  const scan = await listResumableProductions(directory);
  const bySession = new Map<string, { productionId: string; active: boolean }[]>();
  for (const entry of scan.entries) {
    // 不要求 checkpoint 里已有步骤：是否真的续跑由 ensureProductionRun 的可执行步骤预检决定。
    if (entry.stopped) continue;
    bySession.set(entry.sessionFile, [...(bySession.get(entry.sessionFile) ?? []), { productionId: entry.productionId, active: entry.active === true }]);
  }
  // ACT: 同一会话只创建一个启动 run（一个会话同时只有一个权威 control）；优先接回 activeProductionId 对应的制作，
  // 并用它的 productionId 参与执行权竞争，避免多记录时按 scope 认领到别的分支。
  return [...bySession.entries()].map(([sessionFile, list]) => {
    const chosen = list.find(item => item.active) ?? list[0]!;
    return { directory, sessionFile, productionId: chosen.productionId };
  });
}

function selectResumeRecord(state: { activeProductionId?: string; productions: ProductionRecord[] }, productionId?: string) {
  if (productionId) return state.productions.find(item => item.productionId === productionId);
  const active = state.activeProductionId
    ? state.productions.find(item => item.productionId === state.activeProductionId && item.status !== "archived")
    : undefined;
  if (active) return active;
  return [...state.productions].filter(item => item.status !== "archived").sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
}

async function readResumeInputs(directory: string, sessionFile: string, productionId?: string) {
  const inspection = await inspectProductionState(directory, sessionFile);
  if (inspection.kind === "missing") return { skip: { status: "noProduction" as const, reason: "没有制作记录" } };
  if (inspection.kind !== "ok") {
    return {
      skip: {
        status: "blocked" as const,
        // ACT: inspectProductionState 的损坏原因已带类型与文件路径；这里不再重复前缀。
        reason: inspection.reason,
      },
    };
  }
  if (!inspection.state) return { skip: { status: "noProduction" as const, reason: "没有制作记录" } };
  const record = selectResumeRecord(inspection.state, productionId);
  if (!record) return { skip: { status: "noProduction" as const, reason: "找不到要续跑的制作记录" } };
  const preference = await readUnattendedPreference(directory, sessionFile);
  if (preference.kind === "blocked") return { skip: { status: "blocked" as const, reason: preference.reason } };
  if (preference.kind !== "ok" || preference.record?.unattended !== true) {
    return { skip: { status: "preferenceOff" as const, reason: "自动模式偏好未开启或记录不可用" } };
  }
  // 只接受检查点里的文本 Agent 模型；媒体供应商/模型不是续跑 run 的模型，不能用产物反推。
  const model = record.checkpoint?.model;
  if (!model?.providerId || !model.modelId) return { skip: { status: "blocked" as const, reason: "检查点缺少可续跑的文本 Agent 模型" } };
  return {
    inputs: {
      directory,
      sessionFile,
      record,
      model: { providerId: model.providerId, modelId: model.modelId, ...(model.thinkingLevel ? { thinkingLevel: model.thinkingLevel } : {}) },
    } as ResumeRunInputs,
  };
}

/** 等 run 登记活动会话；创建方据此保证返回时快照 running=true，而不是只拿到一个后台 Promise。 */
async function waitForRunRegistration(sessionPath: string, runTask: Promise<void>) {
  let finished = false;
  void runTask.finally(() => { finished = true; });
  for (let attempt = 0; attempt < 800; attempt++) {
    const active = getActiveAgentSession(sessionPath);
    if (active) return active.runId;
    if (finished) return undefined;
    await new Promise(done => setTimeout(done, 25));
  }
  return getActiveAgentSession(sessionPath)?.runId;
}

/**
 * ACT: 为一份制作创建续跑 run（启动扫描与 attach/resume 共用）。
 * 先以 background 写端打开事件流，再启动 run，并在 run 登记活动会话后才返回；零浏览器时该写端不算执行端。
 */
async function launchResumeRun(inputs: ResumeRunInputs, options: { executorAvailable: boolean }): Promise<{ started: boolean; running: boolean; runId?: string; reason?: string }> {
  const { directory, sessionFile, record, model } = inputs;
  const canvasRef = record.canvasPath ?? record.canvasId;
  const prompt = [
    "系统恢复：服务端检测到一份仍准许自动执行的未完成制作，请接着完成。",
    `制作 ID：${record.productionId}。`,
    "先按用户最新有效要求判断原交付范围是否仍然有效：局部任务只完成局部，不能仅凭历史制作记录扩大到整片重做或重导；只解释/查看时不要新增付费。",
    "按制作检查点与已有订单继续：已有任务/导出只核对不重投，状态不明保留待对账，缺浏览器执行端的步骤等窗口接回；不要新开制作，不要重复已提交的付费任务。",
    "完成后按真实产物和当前用户要求如实说明；无法继续时说明阻断原因并结束，不要伪造通过。",
  ].join("\n");
  const controller = new AbortController();
  const { default: u } = await import("@/utils");
  // ACT: 启动续跑也要登记可 attach 的事件流：窗口打开时能跟随/接管这一轮；
  // background=true 表示这只是后台 run 的缓冲写端，不是浏览器执行端（isAgentStreamBusy 为 false）。
  const runId = crypto.randomUUID();
  const stream = u.agent.openAgentStream(directory, sessionFile, () => {}, { background: true, runId });
  if (stream.busy) return { started: false, running: false, reason: "该会话已有浏览器窗口接在事件流上，启动续跑让位给现有窗口" };
  const send = (event: AgentEvent) => {
    stream.push(event);
    if (event.type === "error") console.warn(`[制作恢复] ${directory} / ${sessionFile} 续跑出错：${event.message}`);
    else if (event.type === "warning") console.log(`[制作恢复] ${directory} / ${sessionFile} 续跑提示：${event.message}`);
  };
  // ACT: 身份——恢复入口一次分配本轮活动 runId，并先登记活动运行注册表（stop 按 runId 中止/注销同一身份），
  // 再把它同时交给 runtime、canvas 桥、timeline 桥；桥事件从第一条起就带 runId，不再出现“桥已建好、run 才生成 runId”。
  const finished = Promise.withResolvers<void>();
  const unregisterRun = u.agent.registerAgentRun({
    runId,
    directory: Promise.resolve(directory),
    abort: () => controller.abort(new Error("启动续跑已停止")),
    finished: finished.promise,
  });
  // 启动时没有浏览器执行端，但核心能力门按工具装配判断；提供离线桥接上下文让评审/导出等
  // 服务端可执行步骤继续，依赖画布的步骤按离线等待转 waitingExecutor（有窗口接回后再调度）。
  const bridgeOptions = {
    // ACT: 判真实浏览器执行端是否在线（后台 run 的缓冲写端不算），窗口接管事件流后为 true。
    isExecutorOnline: () => u.agent.isAgentStreamBusy(directory, sessionFile),
    // ACT: 按工作区 + 会话读取，并核对本次恢复 run 身份；同名会话不能串读其他项目/上一轮的控制状态。
    isUnattended: () => {
      const control = u.agent.getAgentRunControlByDirectorySession(directory, sessionFile);
      return Boolean(control && control.runId === runId && control.unattended);
    },
    sessionFile: () => sessionFile,
    runId,
  };
  let canvasContext: ReturnType<typeof u.canvas.createCanvasContext> | undefined;
  let timelineContext: ReturnType<typeof u.timeline.createTimelineContext> | undefined;
  try {
    canvasContext = canvasRef
      ? u.canvas.createCanvasContext(directory, { id: canvasRef, tools: [] }, send, () => controller.abort(new Error("启动续跑的离线画布操作已取消")), bridgeOptions)
      : undefined;
    timelineContext = canvasRef
      ? u.timeline.createTimelineContext(directory, { id: canvasRef, canvasPath: canvasRef }, send, bridgeOptions)
      : undefined;
  } catch (error) {
    // 桥创建失败时本轮 run 不会启动，必须在这里对称释放刚登记的活动身份，否则 stop 会一直等这个 runId。
    stream.close();
    u.agent.releaseAgentStream(directory, sessionFile, runId);
    unregisterRun();
    finished.resolve();
    throw error;
  }
  const thinkingLevel = "thinkingLevel" in model ? model.thinkingLevel as ThinkingLevel | undefined : undefined;
  let runFailure: string | undefined;
  const runTask = (async () => {
    try {
      const { run } = await import("@/agent/runtime/index");
      await run({
        prompt,
        cwd: directory,
        providerId: model.providerId,
        modelId: model.modelId,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        sessionFile,
        // ACT: 身份——恢复入口预分配的活动 runId 交给 runtime；桥与运行共用同一身份。
        runId,
        // ACT: 正式 run 用预检选定的 productionId 认领一次执行权；争抢失败按 heldByActiveRun 阻断付费/导出。
        productionId: record.productionId,
        clientIntent: "resume",
        // ACT: 零浏览器启动续跑必须让浏览器绑定步骤保持 waitingExecutor；
        // 窗口入口（attach/resume/takeover）创建 run 时执行端在线，按在线判定接回/调度浏览器步骤。
        executorAvailable: options.executorAvailable,
        unattended: true,
        goal: productionRecordGoal(record) ?? "chat",
        signal: controller.signal,
        ...(canvasContext ? { canvas: canvasContext.context } : {}),
        ...(timelineContext ? { timeline: timelineContext.context } : {}),
      }, send);
      // ACT: 启动续跑没有 /api/agent 路由收尾；必须自己广播 done，接管窗口才能结束跟随态。
      send({ type: "done" });
    } finally {
      canvasContext?.dispose();
      timelineContext?.dispose();
      stream.close();
      u.agent.releaseAgentStream(directory, sessionFile, runId);
      // ACT: 身份——正常退出、失败、停止都走同一 finally，对称释放本轮恢复 runId 的注册；
      // 释放后后续启动/attach 才能重新竞争并接管同一制作。
      unregisterRun();
      finished.resolve();
    }
  })().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    runFailure = message;
    console.warn(`[制作恢复] ${directory} / ${sessionFile} 自动续跑失败：`, error);
    // ACT: 失败也要给已接管的窗口一个终态，避免界面停在运行中。
    try { send({ type: "error", message }); }
    catch { /* 窗口已断开，忽略 */ }
  });
  const activeRunId = await waitForRunRegistration(resolve(directory, ".agent/sessions", sessionFile), runTask);
  if (!activeRunId) return { started: false, running: false, reason: runFailure ?? "续跑 run 在登记活动会话前已结束" };
  // ACT: 身份——runtime 登记的活动会话必须是预分配的同一 runId；不一致说明身份链断了，宁可报失败也不带错身份继续。
  if (activeRunId !== runId) return { started: false, running: false, reason: "续跑 run 登记的活动身份与入口分配不一致" };
  return { started: true, running: true, runId };
}

type EnsureProductionRunOptions = {
  /** 调用方已完成的只读恢复预检；避免同一入口内重复对账/重复读盘。 */
  precheck?: ProductionRecoveryOutcome;
  /** 创建续跑 run 时浏览器执行端是否在线；零浏览器启动传 false。 */
  executorAvailable?: boolean;
};

async function ensureProductionRunInner(cwd: string, sessionFile: string, productionId?: string, options: EnsureProductionRunOptions = {}): Promise<EnsureProductionRunOutcome> {
  const sessionPath = resolve(cwd, ".agent/sessions", sessionFile);
  // ACT: 已有活动 run（本地启动续跑或别的窗口发起）时直接接回它，不再创建第二个 run。
  const active = getActiveAgentSession(sessionPath);
  if (active) return { started: false, running: true, status: "resumable", steps: [], runId: active.runId };
  const { inputs, skip } = await readResumeInputs(cwd, sessionFile, productionId);
  if (!inputs) {
    return { started: false, running: false, status: skip?.status ?? "blocked", steps: [], ...(skip?.reason ? { reason: skip.reason } : {}) };
  }
  const { record, model } = inputs;
  // ACT: 命中已持久“缺插件”阻断且能力仍未恢复时直接返回 blocked，不反复建 run；能力恢复后清阻断继续。
  const persistedBlock = await readProductionRecoveryBlock(cwd, sessionFile, { productionId: record.productionId }).catch(() => undefined);
  if (persistedBlock?.kind === "missingPlugin") {
    const missing = await probeMissingCorePluginBlock(cwd, record, options.executorAvailable === true);
    if (missing) {
      return {
        started: false, running: false, status: "blocked",
        steps: options.precheck?.steps ?? [],
        block: { kind: "missingPlugin", retryable: true, detail: persistedBlock.detail ?? missing.detail },
        reason: `核心插件不完整（已持久阻断，未创建续跑 run）：${persistedBlock.detail ?? missing.detail ?? "缺少工具或节点插件"}`,
        productionId: record.productionId,
      };
    }
    await clearProductionRecoveryBlock(cwd, sessionFile, { productionId: record.productionId }).catch(() => undefined);
  }
  try {
    const { getAgentModelConfiguration } = await import("@/agent/runtime/model");
    const thinkingLevel = "thinkingLevel" in model ? model.thinkingLevel as ThinkingLevel | undefined : undefined;
    getAgentModelConfiguration(model.providerId, model.modelId, thinkingLevel);
  } catch (error) {
    return { started: false, running: false, status: "blocked", steps: [], reason: `检查点模型无法作为文本 Agent 使用：${error instanceof Error ? error.message : String(error)}` };
  }
  const precheck = options.precheck ?? await recoverProductionExecution(cwd, sessionFile, {
    trigger: "start",
    recoveryOnly: true,
    goal: productionRecordGoal(record) ?? "chat",
    productionId: record.productionId,
    model,
    // ACT: 预检不占执行权；零浏览器时也不能按检查点缺省值误判执行端在线。
    executorAvailable: false,
  }).catch(error => {
    console.warn(`[制作恢复] 预检失败 ${cwd} / ${sessionFile}：`, error);
    return undefined;
  });
  if (!precheck) return { started: false, running: false, status: "blocked", steps: [], reason: "恢复入口预检失败" };
  if (precheck.status !== "resumable") {
    return { started: false, running: false, status: precheck.status, steps: precheck.steps, ...(precheck.reason ? { reason: precheck.reason } : {}), ...(precheck.block ? { block: precheck.block } : {}), productionId: precheck.productionId ?? record.productionId };
  }
  // ACT: precheck 已排除等执行端/待对账/交付终态；resumable 既可能是还有 pending/running 步骤，
  // 也可能是步骤都已完成但 active 制作仍需主 Agent 按用户要求继续。不能只凭步骤状态再次挡住后者。
  // ACT: 创建 run 前的能力预检（与 run 内同一核心能力校验）：缺工具/节点直接返回 blocked，不创建 run。
  const capabilityBlock = await probeMissingCorePluginBlock(cwd, record, options.executorAvailable === true);
  if (capabilityBlock) {
    await recordProductionRecoveryBlock(cwd, sessionFile, capabilityBlock, { productionId: record.productionId }).catch(error => {
      console.warn("[制作恢复] 写入缺插件阻断失败：", error);
    });
    return { started: false, running: false, status: "blocked", steps: precheck.steps, block: capabilityBlock, reason: `核心插件不完整，未创建续跑 run：${capabilityBlock.detail ?? "缺少工具或节点插件"}`, productionId: record.productionId };
  }
  const launched = await launchResumeRun(inputs, { executorAvailable: options.executorAvailable === true });
  return {
    started: launched.started,
    running: launched.running,
    status: precheck.status,
    steps: precheck.steps,
    productionId: record.productionId,
    ...(launched.runId ? { runId: launched.runId } : {}),
    ...(launched.reason ? { reason: launched.reason } : {}),
  };
}

/**
 * ACT: 确保一份制作有且只有一个续跑 run，attach/resume 与启动扫描共用。
 * 已有活动 run 返回 { started:false, running:true }；进程内并发调用共享同一个创建 Promise。
 */
export function ensureProductionRun(cwd: string, sessionFile: string, productionId?: string, options: EnsureProductionRunOptions = {}): Promise<EnsureProductionRunOutcome> {
  // ACT: 去重键包含 productionId——同一会话可以有多份制作记录，避免不同制作共享一次创建结果。
  const key = `${resolve(cwd)}\u0000${sessionFile}\u0000${productionId ?? ""}`;
  const pending = launchingSessions.get(key);
  if (pending) {
    // ACT: 并发入口共享同一次创建，但只有真正的创建方报告 started=true；
    // 后到的入口按“已有 run”返回（统一入口再投影成 heldByActiveRun），确保双窗只有一个 run。
    return pending.then((shared) => shared.started ? { ...shared, started: false } : shared);
  }
  const task = ensureProductionRunInner(cwd, sessionFile, productionId, options).finally(() => {
    if (launchingSessions.get(key) === task) launchingSessions.delete(key);
  });
  launchingSessions.set(key, task);
  return task;
}

/**
 * 在后台续跑启动时发现的制作。失败只记录日志，不阻塞服务启动，也不影响其他工作区。
 * ACT: 启动扫描与其他入口共用 enterProductionExecution，投影/阻断/日志字段一致。
 */
export async function resumeProductionsAtStartup(directories: Iterable<string>): Promise<StartupResumeOutcome[]> {
  const outcomes: StartupResumeOutcome[] = [];
  const seenDirectories = new Set<string>();
  for (const rawDirectory of directories) {
    const directory = await realpath(rawDirectory).catch(() => rawDirectory);
    if (seenDirectories.has(directory)) continue;
    seenDirectories.add(directory);
    let candidates: ResumeCandidate[];
    try {
      candidates = await candidateRecords(directory);
    } catch (error) {
      console.warn(`[制作恢复] 枚举待恢复制作失败 ${directory}：`, error);
      continue;
    }
    for (const candidate of candidates) {
      try {
        const entry = await enterProductionExecution(directory, candidate.sessionFile, {
          trigger: "firstWindow",
          executorAvailable: false,
          productionId: candidate.productionId,
        });
        const view = entry.view;
        if (entry.started) {
          console.log(`[制作恢复] ${directory} / ${candidate.sessionFile} 制作 ${candidate.productionId}：已创建启动续跑 run（status=${entry.status} runStarted=${view.runStarted} stepPending=${view.stepPending} stepDone=${view.stepDone} externalOrders=${view.externalOrders}）`);
          outcomes.push({ ...candidate, started: true });
          continue;
        }
        if (entry.running) {
          console.log(`[制作恢复] ${directory} / ${candidate.sessionFile} 制作 ${candidate.productionId}：已有活动 run 接回（status=${entry.status} stepPending=${view.stepPending} stepDone=${view.stepDone} externalOrders=${view.externalOrders}）`);
          outcomes.push({ ...candidate, started: false });
          continue;
        }
        const skipped = entry.reason ?? `恢复入口不允许自动执行：${entry.status}`;
        console.log(`[制作恢复] ${directory} / ${candidate.sessionFile} 制作 ${candidate.productionId}：跳过启动续跑（status=${entry.status}${entry.block ? ` block=${entry.block.kind}` : ""}，${skipped}）`);
        outcomes.push({ ...candidate, started: false, skipped, ...(entry.block ? { block: entry.block.kind } : {}) });
      } catch (error) {
        console.warn(`[制作恢复] ${directory} / ${candidate.sessionFile} 续跑准备失败：`, error);
      }
    }
  }
  return outcomes;
}
