import { canvasOperations } from "@easyvideogen/tool-canvas/runtime";
import { absentFileRevision, bridgeProtocolVersion, isCanvasGenerationAction, isCanvasReadOperation, isCanvasWriteOperation, isTrustedNodeToolRead, type BridgeWriteDisposition } from "@easyvideogen/node-shared/agentBridgeProtocol";
import type { CanvasInfo, CanvasContext } from "@easyvideogen/tools-scaffold/runtime";
import { asrRequestSchema } from "@easyvideogen/tools-scaffold/runtime";
import { readFile } from "@easyvideogen/file";
import type { AgentEvent } from "@/agent/runtime/types";
import { assertDirectorActionAllowed, assertGrantAllowsPath, directorNodeToolCapabilities, type AgentTaskGrant } from "@/agent/runtime/authorization";
import { disconnectCanvasExecutor, registerCanvasExecutorReady, releaseCanvasExecutorReady, type CanvasExecutorLease } from "@/agent/runtime/control";
import { getMediaToolCallId } from "@/utils/media/budget";
import { resolveWorkspacePath } from "@/utils/workspace/files";
import {
  beginBridgeOperation, bindDirectorExportIntent, bridgeFailureDisposition, bridgeOwnerEpochStaleReason, createBridgeQueueToken, dispatchPendingBridgeOperation, ensureDirectorExportJob, markBridgeOperationNotExecuted, markBridgeOperationReconcileRequired,
   readBridgeOperation, readBridgeOwnerSnapshot, readWorkspaceFileRevision, revokeBridgeExecutor, settleBridgeOperation, settleBridgeQueueToken, settleBridgeQueueTokenFromLedger,
  type BridgeOperationRecord, type BridgeQueueToken, type SettleBridgeOperationOutcome,
} from "@/agent/runtime/bridgeOps";

type CanvasResult = {
  result?: unknown;
  error?: string;
  cancelled?: boolean;
  unavailable?: boolean;
  canvasId?: string;
  executedCanvasPath?: string;
  resultCanvasPath?: string;
  resultRevision?: string;
  executed?: boolean;
  /** ACT: 执行端结算分类；写前拒绝（notExecuted）与结果不明（reconcileRequired）必须区分。 */
  disposition?: BridgeWriteDisposition;
};

/** ACT: 每条 context 独立的写链、读取记录与最近一次结构操作令牌；读回执可证明失败链未执行，从而重启它。 */
type CanvasBridgeRuntime = {
  writeChains: Map<string, BridgeQueueToken>;
  readRevisions: Map<string, string>;
  structuralToken?: BridgeQueueToken;
};

type PendingCall = {
  cwd: string;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
  name: string;
  /** ACT: 节点函数调用的受信动作名与目标；结算回执时识别导演导出并登记冻结渲染清单。 */
  nodeTool?: { nodeId: string; name: string };
  canvasPath: string;
  write: boolean;
  /** nodeTools 中经受信节点类型确认的纯读 getConfig；按读取回执推进基线，不进入写账本。 */
  readOnly?: boolean;
  dispatched: boolean;
  /** 当前授权的执行代次；断线恢复重授后由 prepareCanvasCallForReplay 更新。 */
  generation?: number;
  closing?: boolean;
  grant?: AgentTaskGrant;
  context: CanvasContext;
  runtime: CanvasBridgeRuntime;
  settle(response: CanvasResult): void;
  /** 结算成功后把执行端回报的实际落点收敛为后续排队命令的逻辑目标。 */
  onSettled?(record: BridgeOperationRecord): void;
  /** ACT: 本条写操作的依赖结算令牌。 */
  token?: BridgeQueueToken;
};

// ACT: 生成类节点函数由供应商决定耗时，超时阈值与普通画布操作分开。
// ACT: 生成动作清单只在共享协议登记，服务端不再维护第二份（音频也必须算生成）。

// ACT: 只有会修改画布的调用才落可重放操作记录；读写属性统一登记在共享包，Server/Web 不再各维护一份。
// ACT: fitCanvas 修改 viewport 且 viewport 随画布保存，属于持久写；不登记会让执行端带着不存在的 opId
// 去保存（AGENT_BRIDGE_OP_UNKNOWN 409）。
// ACT: nodeTools 可能触发节点生成/外部付费与节点数据写入，属于副作用调用，必须入账本并参与 resultRevision 计算。

type CanvasTargetIntent = "existing" | "create" | "switch" | "rename";
/** canvasPath 是账本登记的冻结目标（新建/改名后的新路径）；executionCanvasPath 是执行端实际要加载/执行的画布实例。 */
type FrozenTarget = { canvasPath?: string; sourceCanvasPath?: string; executionCanvasPath?: string; targetIntent: CanvasTargetIntent; nextCanvasPath?: string };

function isGenerationCall(request: { name: string; args?: unknown }) {
  if (request.name !== "nodeTools") return false;
  const name = (request.args as { name?: unknown } | undefined)?.name;
  return typeof name === "string" && isCanvasGenerationAction(name);
}

/** 本次写入直接作用的对象 id：受理时据此冻结并复核对象级人工接管代次。 */
function canvasTargetObjectIds(request: { name: string; args?: unknown }): string[] {
  const args = (request.args && typeof request.args === "object" && !Array.isArray(request.args) ? request.args : {}) as Record<string, unknown>;
  const ids = new Set<string>();
  const add = (value: unknown) => { if (typeof value === "string" && value) ids.add(value); };
  const addList = (value: unknown) => { if (Array.isArray(value)) for (const item of value) add(item); };
  switch (request.name) {
    case "nodeTools": add(args.nodeId); break;
    case "moveNodes": if (Array.isArray(args.moves)) for (const move of args.moves) add((move as { nodeId?: unknown } | undefined)?.nodeId); break;
    case "renameNodes": if (Array.isArray(args.renames)) for (const rename of args.renames) add((rename as { nodeId?: unknown } | undefined)?.nodeId); break;
    case "deleteNodes": addList(args.nodeIds); break;
    case "deleteEdges": addList(args.edgeIds); break;
    case "connectNodes": if (Array.isArray(args.connections)) for (const connection of args.connections) {
      add((connection as { source?: unknown } | undefined)?.source);
      add((connection as { target?: unknown } | undefined)?.target);
    } break;
    case "fitCanvas": addList(args.nodeIds); break;
    case "readNodeTool": add(args.nodeId); break;
  }
  return [...ids];
}

function normalizePath(path: string | undefined) {
  if (!path) return undefined;
  const normalized = path.replaceAll("\\", "/").replace(/^\.?\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
  return normalized || undefined;
}

function pathDirname(path: string) {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index + 1);
}

/**
 * ACT: 队列接收命令时冻结目标；不得在出队时重新从“当前活动画布”挑选。
 * ACT: 新建/改名必须在**已存在的来源画布实例**上执行（执行端按 executionCanvasPath 加载）；新路径只作为
 * 结算时核对回执的冻结目的，不能拿尚不存在的文件去 ensureCanvas。切换同时记录源和目的。
 */
function freezeTarget(request: { name: string; args?: unknown }, currentCanvasPath: string): FrozenTarget {
  const current = normalizePath(currentCanvasPath) ?? "";
  if (request.name === "addCanvas") {
    const name = (request.args as { name?: unknown } | undefined)?.name;
    const predicted = typeof name === "string" && name.trim() ? `${pathDirname(current)}${name.trim()}.json` : undefined;
    return {
      targetIntent: "create", canvasPath: predicted, sourceCanvasPath: current || undefined,
      executionCanvasPath: current || undefined, nextCanvasPath: predicted,
    };
  }
  if (request.name === "switchCanvas") {
    const target = normalizePath((request.args as { canvasId?: unknown } | undefined)?.canvasId as string | undefined);
    return {
      targetIntent: "switch", canvasPath: target, sourceCanvasPath: current || undefined,
      executionCanvasPath: target, nextCanvasPath: target,
    };
  }
  if (request.name === "renameCanvas") {
    const args = request.args as { canvasId?: unknown; name?: unknown } | undefined;
    const source = normalizePath(typeof args?.canvasId === "string" ? args.canvasId : current) ?? current;
    const name = typeof args?.name === "string" ? args.name.trim() : "";
    const next = name ? `${pathDirname(source)}${name}.json` : undefined;
    return {
      targetIntent: "rename", canvasPath: next, sourceCanvasPath: source || undefined,
      executionCanvasPath: source || undefined,
      // ACT: 只有改名当前执行画布才推进后续排队命令的目标；后台改名不改变绑定画布。
      ...(source && source === current && next ? { nextCanvasPath: next } : {}),
    };
  }
  return { targetIntent: "existing", canvasPath: current || undefined, executionCanvasPath: current || undefined };
}

// ACT: 委派授权声明了 canvasPaths 时，入队那一刻按冻结的真实目标复核（不能等出队再按当前画布判断）。
// 切换只核对目的画布；改名核对来源与目的；其余写操作核对冻结目标；读取不产生写入副作用，不限制。
function assertCanvasTargetAllowed(grant: AgentTaskGrant | undefined, name: string, frozen: FrozenTarget) {
  if (!grant?.targetResources?.canvasPaths) return;
  if (!isCanvasWriteOperation(name)) return;
  const paths = frozen.targetIntent === "rename"
    ? [frozen.sourceCanvasPath, frozen.canvasPath]
    : [frozen.canvasPath];
  for (const path of paths) {
    if (path) assertGrantAllowsPath(grant, "canvasPaths", path);
  }
}

// ACT: 回传仅在当前 Server 进程存活期间有效；多进程部署需共享请求通道。
const pendingCalls = new Map<string, PendingCall>();

// ACT: 写基线按规范化文档路径分桶，A 文档的令牌不得给 B 文档提供 baseRevision；
// WeakMap 随 context 生命周期回收，读取记录供“读后重启失败链”使用。
const canvasRuntimes = new WeakMap<object, CanvasBridgeRuntime>();

/**
 * ACT: 已结算且可安全重启的链：executed 表示旧写已完成、notExecuted 表示已证明未执行。
 * 读取之后新受理的命令必须改用这次读取到的版本，不能继续沿用旧链上的版本。
 */
function isRestartableChain(token: BridgeQueueToken | undefined) {
  return token?.disposition === "executed" || token?.disposition === "notExecuted";
}

function noteRuntimeRead(runtime: CanvasBridgeRuntime, revision: string, documentPath: string) {
  const doc = normalizePath(documentPath);
  if (!doc || !revision) return;
  runtime.readRevisions.set(doc, revision);
  // ACT: 成功读取证明写端当前状态与磁盘一致；已结算的链（executed/notExecuted）随之让位，
  // 下一次受理写改用以本次读取版本为基线。reconcileRequired/未结算表示可能已落盘，必须保留。
  const chain = runtime.writeChains.get(doc);
  if (isRestartableChain(chain)) runtime.writeChains.delete(doc);
  // ACT: 结构操作成功（切换/新建/当前画布改名已完成）或失败时同样由读取重启；
  // 成功的结构操作已把投影推进到实际落点，读取后不再需要用它提供目标或旧基线。
  if (isRestartableChain(runtime.structuralToken)) runtime.structuralToken = undefined;
}

/**
 * ACT: 只有已证明未执行（notExecuted）的结构令牌可以在失败路径丢弃；reconcileRequired/未结算表示可能已落盘，
 * 必须保留，避免失败一次就放开重试。
 */
function clearRejectedStructuralToken(runtime: CanvasBridgeRuntime, token?: BridgeQueueToken) {
  if (!runtime.structuralToken) return;
  if (token && runtime.structuralToken !== token) return;
  if (runtime.structuralToken.disposition === "notExecuted") runtime.structuralToken = undefined;
}

/**
 * ACT: 画布读取回执登记本次读到的 revision；同一文档上已结算的写链随之解除，
 * 让读取后的新写入使用这次读取的版本，避免永久撞 AGENT_BRIDGE_DEPENDENCY_FAILED 或旧基线。
 */
export function noteCanvasRead(context: object, revision: string, documentPath: string) {
  const runtime = canvasRuntimes.get(context);
  if (runtime) noteRuntimeRead(runtime, revision, documentPath);
}

/**
 * 下发前复核账本：人工接管代次或目标路径在登记后发生变化时，本次写必须零派发。
 * ACT: 只复核已冻结的目标；新建/改名/切换的落点由结构操作本身推进，不按 executionPath 误判。
 */
function canvasDependencyError(token: BridgeQueueToken) {
  return Object.assign(
    new Error(`前置画布操作未确认成功（opId=${token.opId}${token.error ? `：${token.error}` : ""}），本条命令未执行；请重新读取画布核对后再试`),
    { code: "AGENT_BRIDGE_DEPENDENCY_FAILED" },
  );
}

function reconcileError(record: BridgeOperationRecord) {
  return new Error(record.reconcileReason
    ? `该画布操作已下发但无法确认是否已执行（${record.reconcileReason}）；为免重复修改，本次不再执行。请重新读取画布核对，若目标变更缺失再执行一次。`
    : "该画布操作已下发但无法确认是否已执行；为免重复修改，本次不再执行。请重新读取画布核对。");
}

function applySettledResult(record: BridgeOperationRecord, targetPath: string | undefined): { error?: string; unavailable?: boolean; result?: unknown } {
  if (record.status === "reconcileRequired") return { error: reconcileError(record).message };
  if (record.error !== undefined) return { error: record.error, unavailable: record.unavailable };
  const value = record.result ?? null;
  const actualTarget = record.resultCanvasPath ?? record.canvasPath ?? targetPath;
  const changed = !!actualTarget && !!targetPath && normalizePath(actualTarget) !== normalizePath(targetPath);
  return {
    result: typeof value === "object" && !Array.isArray(value) && value !== null
      ? { ...value, canvasId: actualTarget, ...(changed ? { notice: "目标画布已切换" } : {}) }
      : value,
  };
}

/** ACT: 画布桥 context 额外暴露已确认目标，委派入口用它冻结子任务目标。 */
export type ConfirmedCanvasContext = CanvasContext & { getConfirmedCanvasPath(): string };

// ---------------------------------------------------------------------------
// 受信桥生命周期：画布节点实际挂载/切图/销毁，不依赖事件流连接状态
// ---------------------------------------------------------------------------

/** 生命周期回执标记：与客户端 useCanvasTools 保持一致，模型参数与普通调用回执不会携带。 */
export const canvasExecutorLifecycleMarker = "easyvideogenCanvasExecutorLifecycle";
/**
 * 生命周期回执专用的 argsHash 标记（sha256("easyvideogen:canvas-executor-lifecycle:v1")）。
 * ACT: 复用 canvasResult 受信桥通道而不新增路由；只有信任客户端会带该值，模型参数无法伪造，
 * 普通调用回执也不会带 argsHash，因此不会被误认成生命周期通知。
 */
export const canvasExecutorLifecycleHash = "8e423d0895442a029fce60c7ad9c6679b92a6342273f4c4cb526f1f7c00ef243";

export type CanvasExecutorLifecycleEvent = "mounted" | "released" | "disconnected";

export type CanvasExecutorLifecycleInput = {
  event?: unknown;
  sessionFile?: unknown;
  canvasPath?: unknown;
  executorGeneration?: unknown;
  windowId?: unknown;
  /** 模型提供的参数；生命周期身份只取受信桥字段，绝不从模型参数登记。 */
  modelArgs?: unknown;
};

export type CanvasExecutorLifecycleResult = {
  event: CanvasExecutorLifecycleEvent;
  lease?: CanvasExecutorLease;
  released?: boolean;
  removed?: number;
};

function lifecycleSessionFile(value: unknown) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= 4096 ? trimmed : undefined;
}

function lifecycleCanvasPath(value: unknown) {
  return typeof value === "string" ? normalizePath(value) : undefined;
}

/**
 * 受信执行端生命周期通知的处理入口：登记/释放/断连画布执行器租约。
 * ACT: 目录由调用方（受信服务端）给出；会话、画布与执行代次只取受信桥字段，modelArgs 一律不参与。
 */
export function applyCanvasExecutorLifecycle(cwd: string, input: CanvasExecutorLifecycleInput): CanvasExecutorLifecycleResult | undefined {
  const event = input.event;
  if (event !== "mounted" && event !== "released" && event !== "disconnected") return undefined;
  const sessionFile = lifecycleSessionFile(input.sessionFile);
  if (!sessionFile) return undefined;
  const canvasPath = lifecycleCanvasPath(input.canvasPath);
  const generation = input.executorGeneration;
  const windowId = typeof input.windowId === "string" ? input.windowId : undefined;
  const validGeneration = Number.isSafeInteger(generation) && (generation as number) >= 1 ? generation as number : undefined;
  if (event === "mounted") {
    if (!canvasPath || validGeneration === undefined) return undefined;
    const lease = registerCanvasExecutorReady({ cwd, sessionFile, canvasPath, executorGeneration: validGeneration, windowId });
    return lease ? { event, lease } : undefined;
  }
  if (event === "released") {
    if (!canvasPath || validGeneration === undefined) return undefined;
    return { event, released: releaseCanvasExecutorReady({ cwd, sessionFile, canvasPath, executorGeneration: validGeneration, windowId }) };
  }
  const removed = disconnectCanvasExecutor({
    cwd,
    sessionFile,
    ...(canvasPath ? { canvasPath } : {}),
    ...(validGeneration !== undefined ? { executorGeneration: validGeneration } : {}),
    windowId,
  });
  return { event, removed };
}

function readCanvasExecutorLifecycle(witness: {
  windowId?: string;
  argsHash?: string;
  args?: unknown;
  sessionFile?: string;
  canvasPath?: string;
  executorGeneration: number;
  executed: boolean;
}): CanvasExecutorLifecycleInput | undefined {
  if (witness.argsHash !== canvasExecutorLifecycleHash || witness.executed !== false) return undefined;
  const args = witness.args && typeof witness.args === "object" && !Array.isArray(witness.args)
    ? witness.args as Record<string, unknown>
    : undefined;
  const event = args?.[canvasExecutorLifecycleMarker];
  if (event !== "mounted" && event !== "released" && event !== "disconnected") return undefined;
  return {
    event,
    sessionFile: witness.sessionFile,
    ...(witness.canvasPath ? { canvasPath: witness.canvasPath } : {}),
    executorGeneration: witness.executorGeneration,
    windowId: witness.windowId,
    modelArgs: args,
  };
}

const directorCanvasNodeTypes = new Set(["director3dNode", "remote-director3dNode"]);
const directorNodeToolActionNames = new Set(Object.keys(directorNodeToolCapabilities));

/** 从已绑定画布 JSON 读取目标节点的受信类型；文件缺失或不可读时返回 undefined（走通用兜底）。 */
async function readTrustedCanvasNodeType(cwd: string, canvasPath: string | undefined, nodeId: string) {
  const normalized = normalizePath(canvasPath);
  if (!normalized || !nodeId) return undefined;
  let text: string;
  try {
    const resolved = await resolveWorkspacePath(cwd, normalized);
    text = await readFile(resolved.path, "utf8");
  } catch {
    return undefined;
  }
  try {
    const document = JSON.parse(text) as { nodes?: unknown };
    if (!document || typeof document !== "object" || !Array.isArray(document.nodes)) return undefined;
    const node = document.nodes.find(item => Boolean(item) && typeof item === "object" && (item as { id?: unknown }).id === nodeId);
    const type = node && typeof (node as { type?: unknown }).type === "string" ? (node as { type: string }).type.trim() : "";
    return type || undefined;
  } catch {
    return undefined;
  }
}

async function isTrustedNodeToolReadRequest(cwd: string, canvasPath: string | undefined, request: { name: string; args?: unknown }) {
  if (request.name !== "nodeTools" || !request.args || typeof request.args !== "object" || Array.isArray(request.args)) return false;
  const args = request.args as { nodeId?: unknown; name?: unknown };
  if (typeof args.nodeId !== "string" || !args.nodeId || typeof args.name !== "string") return false;
  const nodeType = await readTrustedCanvasNodeType(cwd, canvasPath, args.nodeId);
  return isTrustedNodeToolRead(nodeType, args.name);
}

function unsupportedNodeToolActionError() {
  return Object.assign(new Error("内置导演节点不接受未登记的动作名，本次调用没有执行"), { status: 403, code: "unsupportedAction" });
}

/**
 * 节点动作白名单：受信节点类型从已绑定画布 JSON 读取，不采信模型参数自报的类型。
 * ACT: 内置导演节点只允许 22 个注册 node: 动作；其他插件节点冒用导演动作名同样拒绝；普通节点与缺失类型的旧画布保持通用兜底。
 */
async function assertTrustedNodeToolAction(cwd: string, canvasPath: string | undefined, args: { nodeId?: unknown; name?: unknown } | undefined) {
  if (!args || typeof args.nodeId !== "string" || !args.nodeId || typeof args.name !== "string" || !args.name) return;
  const nodeType = await readTrustedCanvasNodeType(cwd, canvasPath, args.nodeId);
  const directorAction = directorNodeToolActionNames.has(args.name);
  if (nodeType && directorCanvasNodeTypes.has(nodeType)) {
    if (!directorAction) throw unsupportedNodeToolActionError();
    return;
  }
  // ACT: 已知的非导演节点冒用导演动作名按伪装拒绝；未知类型（旧画布）仍走通用兜底。
  if (nodeType && directorAction) throw unsupportedNodeToolActionError();
}

export function createCanvasContext(cwd: string, canvas: CanvasInfo, send: (event: Extract<AgentEvent, { type: "canvasCall" }>) => void, onCancel: (reason: Error) => void, options: {
  isExecutorOnline?: () => boolean; isUnattended?: () => boolean; sessionFile?: () => string | undefined; runId?: string;
  /** ACT: 委派授权；声明 targetResources.canvasPaths 后每次调用按冻结目标复核。 */
  grant?: AgentTaskGrant;
  /** ACT: 子 context 的初始目标；缺省用画布自身 id。 */
  initialCanvasPath?: string;
} = {}) {
  const activeCalls = new Set<string>();
  let lastWriteRevision: string | undefined;
  let queue = Promise.resolve();
  // ACT: 并行 tool 调用会同时进入 call()；写链登记与基线冻结必须单飞，否则多笔写会读到同一旧基线。
  let writeAcceptGate = Promise.resolve();
  let disposed = false;
  // ACT: 逻辑目标随排队中的新建/切换/改名前移；服务端登记与事件都带这个冻结目标，执行端不得改用前台画布。
  let projectedCanvasPath = normalizePath(options.initialCanvasPath ?? canvas.id) ?? "";
  /**
   * ACT: 已确认目标只记录“执行端成功结算”的实际落点，受理时预测的新路径不算；
   * 委派创建据此冻结子任务目标，不能用仍停在创建时 id 的 canvas.id。
   */
  let confirmedCanvasPath = normalizePath(options.initialCanvasPath ?? canvas.id) ?? "";
  const confirmProjectedTarget = (actual: string | undefined) => {
    const normalized = normalizePath(actual);
    if (normalized) confirmedCanvasPath = normalized;
  };
  // ACT: 写链、读取记录与最近结构令牌按 context 隔离；写链以规范化文档路径为键，A 文档的令牌不得给 B 文档提供 baseRevision。
  const runtime: CanvasBridgeRuntime = { writeChains: new Map(), readRevisions: new Map() };
  const context: ConfirmedCanvasContext = {
    ...canvas,
    /** 已确认的画布目标（工作区相对路径）；未确认/失败的投影不推进。 */
    getConfirmedCanvasPath: () => confirmedCanvasPath,
    getLastWriteRevision: () => lastWriteRevision,
    async call(request, signal) {
      const nodeToolRead = request.name === "nodeTools" && await isTrustedNodeToolReadRequest(cwd, projectedCanvasPath, request);
      const write = isCanvasWriteOperation(request.name) && !nodeToolRead;
      if (write) lastWriteRevision = undefined;
      const generationCall = isGenerationCall(request);
      // ACT: 受信工具调用 ID 只从宿主运行上下文读取；同一工具调用的传输重派沿用同一 requestId。
      const trustedToolCallId = getMediaToolCallId()?.trim() || undefined;
      let releaseWriteAccept = () => {};
      if (write) {
        const previousAccept = writeAcceptGate;
        writeAcceptGate = new Promise<void>(resolve => { releaseWriteAccept = resolve; });
        await previousAccept;
      }
      try {
        const structuralIntent = request.name === "addCanvas" || request.name === "switchCanvas" || request.name === "renameCanvas";
        const renameArg = request.name === "renameCanvas" ? (request.args as { canvasId?: unknown } | undefined)?.canvasId : undefined;
        const explicitRename = typeof renameArg === "string" && normalizePath(renameArg) !== projectedCanvasPath;
        // ACT: 显式指定其他画布的切换/改名不依赖前一结构操作；其余命令的目标来自当前投影。
        const targetFromProjection = request.name === "switchCanvas" ? false : request.name === "renameCanvas" ? !explicitRename : true;
        const frozen = freezeTarget(request, projectedCanvasPath);
        assertCanvasTargetAllowed(options.grant, request.name, frozen);
        // ACT: 受理时读取并冻结画布与目标对象当前人工接管代次；请求者自填值一律不采信，排队后逐项复核。
        const ownerObjectIds = write
          ? (frozen.targetIntent === "existing" ? canvasTargetObjectIds(request) : [])
          : (request.name === "readNodeTool" ? canvasTargetObjectIds(request) : []);
        const ownerSnapshotPromise = readBridgeOwnerSnapshot(cwd, {
          ...(frozen.canvasPath ? { canvasPath: frozen.canvasPath } : {}),
          ...(ownerObjectIds.length ? { objectIds: ownerObjectIds } : {}),
        });
        void ownerSnapshotPromise?.catch(() => {});
        // ACT: 只读调用的宿主版本基线取受理时磁盘版本，节点据此判断读到的画布是否已被换版。
        const readBasePromise = !write && frozen.canvasPath
          ? readWorkspaceFileRevision(cwd, frozen.canvasPath).catch(() => undefined)
          : undefined;
        void readBasePromise?.catch(() => {});
        const previousProjection = projectedCanvasPath;
        if (frozen.nextCanvasPath) projectedCanvasPath = frozen.nextCanvasPath;
        const structuralDependency = structuralIntent ? undefined : targetFromProjection ? runtime.structuralToken : undefined;
        // ACT: 受理时冻结文档路径；改名链落在来源文档，其余写落在目标文档。新建不查链，基线固定为“不存在”。
        const chainDoc = normalizePath(frozen.targetIntent === "rename" ? frozen.sourceCanvasPath : frozen.canvasPath);
        // ACT: 生成写（node:generateImage/Video）同样修改画布且产生付费副作用，不豁免失败写链：
        // 前置未成功时同样零派发、零供应商调用；仅其独立超时时长保持不变。
        const writeDependency = write && frozen.targetIntent !== "create" && chainDoc ? runtime.writeChains.get(chainDoc) : undefined;
        const token = write ? createBridgeQueueToken(crypto.randomUUID()) : undefined;
        if (token) {
          token.documentPath = chainDoc;
          token.objectIds = frozen.targetIntent === "existing" ? canvasTargetObjectIds(request) : [];
          token.structural = structuralIntent;
          // ACT: 只有真正改变活动画布的结构操作才成为后续命令的目标来源；显式后台改名不得把后续 A 编辑改投到 C。
          if (structuralIntent && (frozen.targetIntent !== "rename" || targetFromProjection)) runtime.structuralToken = token;
          // ACT: 令牌入链后，后续同文档写入按它实际落盘版本继续；不同文档各走各的链。
          if (chainDoc) runtime.writeChains.set(chainDoc, token);
        }
        // ACT: 无前置写的独立编辑在受理时冻结基线；同一文档的最近一次读取优先，缺失才读盘，期间用户保存不能静默重定基。
        const baselinePromise = write && !writeDependency
          ? (frozen.targetIntent === "create"
            ? Promise.resolve(absentFileRevision)
            : (() => {
              const readRevision = chainDoc ? runtime.readRevisions.get(chainDoc) : undefined;
              return readRevision ? Promise.resolve(readRevision) : readWorkspaceFileRevision(cwd, chainDoc ?? frozen.executionCanvasPath);
            })())
          : undefined;
        void baselinePromise?.catch(() => {});
        // 前端顺序执行画布变更；轮到当前调用再发送和计时，避免排队消耗执行超时。
        const run = async () => {
          if (disposed) throw new Error("画布调用所属对话已结束");
          signal?.throwIfAborted();
          // ACT: 前置切换/新建/改名未成功时停止依赖命令，零派发、零写盘；notExecuted 也按失败处理，
          // 不得在出队时丢弃依赖重新读盘，否则会复活已被拒绝的旧排队命令（读取只影响读取之后新受理的命令）。
          let resolved = frozen;
          let structuralDependencyActive = false;
          if (structuralDependency) {
            await structuralDependency.wait;
            if (!structuralDependency.ok || !structuralDependency.canvasPath) throw canvasDependencyError(structuralDependency);
            resolved = freezeTarget(request, structuralDependency.canvasPath);
            assertCanvasTargetAllowed(options.grant, request.name, resolved);
            structuralDependencyActive = true;
          }
          const schema = request.name === "transcribeAudio" ? asrRequestSchema : canvasOperations.find(item => item.name === request.name)?.parameters;
          if (!schema) throw new Error("画布操作不存在");
          const args = schema.parse(request.args);
          // ACT: 导演导出在授权后由宿主预先签发作业身份与短时凭据；未授权不登记、不派发。
          const nodeToolArgs = request.name === "nodeTools" && args && typeof args === "object" && !Array.isArray(args)
            ? args as { nodeId?: unknown; name?: unknown; args?: unknown }
            : undefined;
          // ACT: 内置导演节点与非导演节点的同名伪装在转发前按受信节点类型拒绝；模型参数自报类型不采信。
          if (request.name === "nodeTools") await assertTrustedNodeToolAction(cwd, resolved.canvasPath ?? resolved.executionCanvasPath, nodeToolArgs);
          if (nodeToolRead && request.name === "nodeTools"
            && !await isTrustedNodeToolReadRequest(cwd, resolved.canvasPath ?? resolved.executionCanvasPath, request)) {
            throw Object.assign(new Error("目标节点类型或动作已变化，不再满足只读条件；本次没有执行，请重新查询节点函数"), { status: 409, code: "NODE_READ_TOOL_OUTDATED" });
          }
          const directorExportInput = nodeToolArgs?.name === "node:exportVideo" && typeof nodeToolArgs.nodeId === "string" && nodeToolArgs.nodeId
            ? { nodeId: nodeToolArgs.nodeId, nodeArgs: nodeToolArgs.args ?? null }
            : undefined;
          const callId = token?.opId ?? crypto.randomUUID();
          const targetPath = resolved.canvasPath;
          // ACT: 执行端加载的是已存在的来源/目标实例；新建/改名不能加载尚不存在的新路径。
          const executionPath = resolved.executionCanvasPath;
          let baseRevision: string | undefined;
          if (write) {
            if (directorExportInput && options.grant) {
              // ACT: 未授权导出在任何账本/作业登记之前拒绝，未授权登记数为 0。
              assertDirectorActionAllowed(options.grant, "exportVideo");
            }
            // ACT: 令牌只有在它所关联的文档就是本次真正读写的文档时才能提供 baseRevision，
            // A 文档的令牌不得给 B 文档定基线（新建/改名等由结构操作改变落点时尤其要区分）。
            const baseDoc = normalizePath(resolved.targetIntent === "rename" ? resolved.sourceCanvasPath : resolved.canvasPath);
            const dependencyMatchesDocument = !!writeDependency && (!chainDoc || baseDoc === chainDoc);
            // ACT: 版本链优先用前置操作实际回传的 revision；已确认未执行的非结构操作不再连坐无关对象，
            // 但同对象/结构投影依赖的命令仍须停止；成功读取后链路清除，修正后的新命令重新受理。
            let bypassedDependency = false;
            if (writeDependency) {
              await writeDependency.wait;
              if (!writeDependency.ok) {
                const currentObjectIds = frozen.targetIntent === "existing" ? canvasTargetObjectIds(request) : [];
                const sharesObject = currentObjectIds.some(id => writeDependency.objectIds?.includes(id));
                if (writeDependency.disposition !== "notExecuted" || writeDependency.structural || sharesObject) {
                  throw canvasDependencyError(writeDependency);
                }
                bypassedDependency = true;
              } else {
                if (resolved.targetIntent === "create") baseRevision = absentFileRevision;
                else if (dependencyMatchesDocument && writeDependency.revision) baseRevision = writeDependency.revision;
                else if (dependencyMatchesDocument) {
                  throw new Error(`前置画布操作 ${writeDependency.opId} 未回传版本，本条命令未执行；请重新读取画布核对后再试`);
                }
              }
            }
            if (baseRevision === undefined) {
              if (structuralDependencyActive) {
                // ACT: 结构操作刚把执行目标换到新文档、而新文档还没有写链时，首条编辑的基线取该结构操作
                // 真实返回的版本；受理时对旧文档的读盘结果不能拿来给新文档当 baseRevision。
                baseRevision = structuralDependency?.revision ?? await readWorkspaceFileRevision(cwd, baseDoc ?? frozen.executionCanvasPath);
              } else if (bypassedDependency) {
                // ACT: 前置已确认未执行，磁盘沿用原基线；本命令按当前真实版本独立继续。
                baseRevision = await readWorkspaceFileRevision(cwd, baseDoc ?? frozen.executionCanvasPath);
              } else {
                baseRevision = await baselinePromise;
              }
            }
            // ACT: 发出写调用前先持久登记操作身份并授予唯一执行端代次；失败时宁可不执行，也不能让接管窗口没有共享回执。
            try {
              const dependency = structuralDependencyActive ? structuralDependency : bypassedDependency ? undefined : writeDependency;
              const ownerSnapshot = ownerSnapshotPromise ? await ownerSnapshotPromise : undefined;
              const record = await beginBridgeOperation(cwd, {
                opId: callId, kind: "canvas", name: request.name, args,
                ...(ownerSnapshot ? { ownerEpoch: ownerSnapshot.ownerEpoch } : {}),
                ...(ownerSnapshot?.objectEpochs ? { objectEpochs: ownerSnapshot.objectEpochs } : {}),
                ...(targetPath ? { canvasPath: targetPath } : {}),
                ...(resolved.sourceCanvasPath ? { sourceCanvasPath: resolved.sourceCanvasPath } : {}),
                targetIntent: resolved.targetIntent,
                // ACT: 改名不改文件内容，基线可能被用户未保存编辑的先行 flush 推进；改名靠文件锁 + 来源/目的路径 + 账本身份校验，
                // 不写 baseRevision，避免 verifyBridgeApprovedRename 用受理时冻结的旧版本误拒用户已 flush 的画布。
                ...(baseRevision && resolved.targetIntent !== "rename" ? { baseRevision } : {}),
                ...(dependency ? { dependsOnOpId: dependency.opId } : {}),
                ...(targetPath ? { documentPath: targetPath } : {}),
                ...(options.sessionFile?.() ? { sessionFile: options.sessionFile()! } : {}),
                ...(options.runId ? { runId: options.runId } : {}),
              });
              if (!record) throw new Error("画布操作登记丢失，本次没有执行");
              if (record.status === "completed") {
                settleBridgeQueueToken(token, {
                  // ACT: 账本已完成即本次写已执行；业务 error 但已有落盘版本时仍可作为后续依赖的基线。
                  ok: !!record.witness?.resultRevision,
                  disposition: "executed",
                  ...(record.resultCanvasPath ?? record.witness?.executedCanvasPath ? { canvasPath: record.resultCanvasPath ?? record.witness!.executedCanvasPath } : {}),
                  ...(record.witness?.resultRevision ? { revision: record.witness.resultRevision } : {}),
                  ...(record.error ? { error: record.error } : {}),
                });
                const settled = applySettledResult(record, targetPath);
                if (settled.error !== undefined) throw new Error(settled.error);
                // ACT: 已在账本完成的写也要把实际落点记为已确认目标；失败（error/取消）不推进。
                const completedActual = record.resultCanvasPath ?? record.witness?.executedCanvasPath;
                if (record.witness?.resultRevision && (targetFromProjection || frozen.targetIntent === "switch")) {
                  if (completedActual) projectedCanvasPath = completedActual;
                  confirmProjectedTarget(completedActual);
                }
                clearRejectedStructuralToken(runtime, token);
                return settled.result;
              }
              if (record.status !== "pending" && record.status !== "notExecuted") throw reconcileError(record);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              await markBridgeOperationNotExecuted(cwd, callId, message).catch(() => {});
              // ACT: 作业载荷冲突、缺会话等带状态/错误码的拒绝原样上抛，调用方按 409/403 识别；其余仍按落盘失败收口。
              if (typeof (error as { status?: unknown } | undefined)?.status === "number") throw error;
              throw new Error(`画布操作记录落盘失败，本次没有执行：${message}`);
            }
          }
          // ACT: 登记到下发的窗口里可能发生人工接管；派发前再读一次账本，代次或目标不符就按未执行结算。
          signal?.throwIfAborted();
          return new Promise((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const clearTimer = () => {
              if (timer) clearTimeout(timer);
              timer = undefined;
            };
            // ACT: 本地失败（超时/停止/发送失败/对话结束）也要落账本：未下发可重投，已下发转待核对，禁止重复执行。
            // ACT: 未下发的本地失败可证明未执行，写链随之可被后续读取重启；已下发的失败按待核对保留。
            const failLocal = async (reason: string, cancelled = false) => {
              const pending = pendingCalls.get(callId);
              if (!pending || pending.closing) return;
              pending.closing = true;
              const disposition: BridgeWriteDisposition = pending.dispatched ? "reconcileRequired" : "notExecuted";
              if (write) {
                const mark = pending.dispatched
                  ? markBridgeOperationReconcileRequired(cwd, callId, reason, { executorGeneration: pending.generation! })
                  : markBridgeOperationNotExecuted(cwd, callId, reason, pending.generation !== undefined ? { executorGeneration: pending.generation } : undefined);
                await mark.catch(persistError => console.warn("[agent] 结束画布调用时落账本失败：", persistError));
                await settleBridgeQueueTokenFromLedger(cwd, token, disposition);
                clearRejectedStructuralToken(runtime, token);
              }
              pending.settle({ error: reason, ...(cancelled ? { cancelled: true } : {}) });
            };
            const abort = () => failLocal(signal?.reason instanceof Error ? signal.reason.message : "画布调用已取消", true);
            // ACT: 只有执行端（页面/窗口）真正离线时才判画布失联；设备休眠期间连接仍在，调用应继续等待，
            // 醒来后前端执行并回传即可。旧实现按墙钟 120s 直接失败，睡眠一次就丢掉整轮画布能力。
            // 同时保留“清醒状态下的绝对等待上限”：设备休眠造成的时钟跳变会重置预算，不会无限挂死整条队列。
            const maxWait = options.isUnattended?.()
              ? (request.name === "transcribeAudio" ? 60 * 60_000 : isGenerationCall(request) ? 4 * 60 * 60_000 : 30 * 60_000)
              : (request.name === "transcribeAudio" ? 60 * 60_000 : isGenerationCall(request) ? 30 * 60_000 : 5 * 60_000);
            let deadline = Date.now() + maxWait;
            let armedAt = Date.now();
            let offlineChecks = 0;
            // ACT: 执行端离线时把挂起写投影成 browserBound production step，再接回/等对账；
            // 读取不建步骤，但仍要把执行端标记为不可用。
            const markBrowserOffline = (reason: string) => {
              const file = options.sessionFile?.();
              if (!file) return;
              void import("@/agent/runtime/productionState").then(async ps => {
                if (write) await ps.recordBrowserBridgeStep(cwd, file, { opId: callId, name: request.name, status: "pending", reason });
                await ps.markProductionExecutorUnavailable(cwd, file, { reason });
              }).catch(error => console.warn("[agent] 标记浏览器桥步骤失败：", error));
            };
            const armTimeout = (delay: number) => {
              armedAt = Date.now();
              timer = setTimeout(() => {
                if (!pendingCalls.has(callId) || signal?.aborted) return;
                const now = Date.now();
                // ACT: 无人值守也不能无限重 arm：必须仍受清醒等待上限约束；连续离线/超过上限时标记执行端不可用

                // 并结束本次调用，让 run 收尾释放执行责任，而不是永远挂着。

                if (options.isUnattended?.()) {

                  const online = options.isExecutorOnline?.() === true;

                  if (now - armedAt > delay + 60_000) deadline = now + maxWait;

                  offlineChecks = online ? 0 : offlineChecks + 1;

                  if (now >= deadline || offlineChecks >= 6) {

                    const reason = "无人值守等待执行端超过清醒上限或连续离线，已标记执行端不可用并释放本轮执行责任";

                    markBrowserOffline(reason);

                    failLocal(reason);

                    return;

                  }

                  armTimeout(30_000);

                  return;

                }
                // 实际触发比计划晚 60s 以上通常来自设备休眠：休眠不算“清醒等待”，重置预算后继续等。
                if (now - armedAt > delay + 60_000) deadline = now + maxWait;
                if (now >= deadline) {
                  markBrowserOffline("画布调用等待超过上限，请确认画布仍然打开后重试");
                  failLocal("画布调用等待超过上限，请确认画布仍然打开后重试");
                  return;
                }
                if (options.isExecutorOnline?.()) {
                  offlineChecks = 0;
                  armTimeout(30_000);
                  return;
                }
                // 睡眠唤醒时 TCP 可能先断、前端稍后才 attach；连续两次离线才判死，给重连留宽限。
                offlineChecks += 1;
                if (offlineChecks < 2) {
                  armTimeout(60_000);
                  return;
                }
                markBrowserOffline("画布连接已断开，请确认画布仍然打开后重试");
                failLocal("画布连接已断开，请确认画布仍然打开后重试");
              }, delay);
            };
            armTimeout(request.name === "transcribeAudio" ? maxWait : isGenerationCall(request) ? 30 * 60_000 : 120_000);
            pendingCalls.set(callId, {
              cwd,
              ...(options.sessionFile?.() ? { sessionFile: options.sessionFile()! } : {}),
              ...(options.runId ? { runId: options.runId } : {}),
              name: request.name,
              ...(nodeToolArgs && typeof nodeToolArgs.name === "string"
                ? { nodeTool: { nodeId: typeof nodeToolArgs.nodeId === "string" ? nodeToolArgs.nodeId : "", name: nodeToolArgs.name } }
                : {}),
              canvasPath: targetPath ?? projectedCanvasPath,
              write,
              ...(nodeToolRead ? { readOnly: true } : {}),
              dispatched: false,
              ...(options.grant ? { grant: options.grant } : {}),
              context,
              runtime,
              ...(token ? { token } : {}),
              // ACT: 成功结算后把写链从来源迁到实际落点（改名必须换键）；预测路径可能因重名后缀/目录归一而变化。
              onSettled: record => {
                const actual = normalizePath(record.resultCanvasPath ?? record.witness?.executedCanvasPath);
                if (actual && chainDoc && token) {
                  if (frozen.targetIntent === "rename" && runtime.writeChains.get(chainDoc) === token) runtime.writeChains.delete(chainDoc);
                  // ACT: 迁移是补链，不得覆盖结构操作成功前已入链的后续命令（它们才是更新的链头）。
                  if (!runtime.writeChains.has(actual) || runtime.writeChains.get(actual) === token) runtime.writeChains.set(actual, token);
                }
                // ACT: 只有跟随投影的写或显式切换才推进后续目标；显式后台改名不得改写投影，避免 A 的编辑被改投到 C。
                if (actual && (targetFromProjection || frozen.targetIntent === "switch")) {
                  projectedCanvasPath = actual;
                  // ACT: 已确认目标只在成功结算且无业务错误时推进；委派创建读取它，而不是创建时的 canvas.id。
                  if (record.witness?.resultRevision && record.error === undefined) confirmProjectedTarget(actual);
                }
                settleBridgeQueueToken(token, {
                  ok: !!record.witness?.resultRevision,
                  disposition: "executed",
                  ...(actual ? { canvasPath: actual } : {}),
                  ...(record.witness?.resultRevision ? { revision: record.witness.resultRevision } : {}),
                  ...(record.error ? { error: record.error } : {}),
                });
                clearRejectedStructuralToken(runtime, token);
              },
              settle: (response) => {
                const call = pendingCalls.get(callId);
                // ACT: 执行端暂时不可用不是终态；服务端已把它登记为未执行，保持等待，交给接管窗口重新申请执行权。
                if (response.unavailable) {
                  if (call) call.dispatched = false;
                  return;
                }
                if (!pendingCalls.delete(callId)) return;
                activeCalls.delete(callId);
                clearTimer();
                signal?.removeEventListener("abort", abort);
                if (response.error !== undefined || response.cancelled) {
                  // ACT: 失败/取消时先按账本结算 disposition 再结束等待者；工具返回失败后紧接着的读取
                  // 必须能看到已结算的链分类，否则读取会在 token 结算前到达而无法重启未执行链。
                  // ACT: 回执明确带回 executed/disposition 时按执行端结论分类（写前拒绝为 notExecuted，
                  // 已执行/结果不明为 reconcileRequired）；只有回执缺字段时才退回按“是否已下发”保守归类。
                  const fallback = bridgeFailureDisposition(response, call?.dispatched === true);
                  void settleBridgeQueueTokenFromLedger(cwd, token, fallback).finally(() => {
                    clearRejectedStructuralToken(runtime, token);
                    const reason = Object.assign(new Error(response.error || "画布调用已取消"), { disposition: fallback });
                    reject(reason);
                    if (response.cancelled) { disposed = true; onCancel(reason); }
                  });
                  return;
                }
                // ACT: 成功回执同样以执行端分类为准；未声明时按“已执行”收口。
                const disposition: BridgeWriteDisposition = response.disposition ?? (response.executed === false ? "notExecuted" : "executed");
                settleBridgeQueueToken(token, { ok: disposition === "executed", disposition });
                clearRejectedStructuralToken(runtime, token);
                if (response.resultRevision) lastWriteRevision = response.resultRevision;
                resolve(response.result ?? null);
              },
            });
            activeCalls.add(callId);
            signal?.addEventListener("abort", abort, { once: true });
            // ACT: 会话文件可能在首个 session 事件后才确定；每次调用时读取，不在桥创建时固化。
            const sessionFile = options.sessionFile?.();
            void Promise.all([ownerSnapshotPromise.catch(() => undefined), readBasePromise ?? Promise.resolve(undefined)]).then(([ownerSnapshot, readBase]) => {
              const pendingCallNow = pendingCalls.get(callId);
              if (!pendingCallNow) return;
              const frozenNodeId = ownerObjectIds.length === 1 ? ownerObjectIds[0] : undefined;
              // ACT: 事件把受理时冻结的人工接管代次与版本基线交给执行端；节点函数上下文据此核对，不接受自报值。
              const event = {
                type: "canvasCall", callId, opId: callId,
                // ACT: 事件只携带执行端应加载的已存在实例；新建/改名的冻结新路径留在账本里结算核对。
                ...(executionPath ? { canvasPath: executionPath } : {}),
                ...(resolved.sourceCanvasPath ? { sourceCanvasPath: resolved.sourceCanvasPath } : {}),
                targetIntent: resolved.targetIntent,
                ...(baseRevision ? { expectedRevision: baseRevision } : readBase ? { expectedRevision: readBase } : {}),
                ...(targetPath ? { documentPath: targetPath } : {}),
                ...(ownerSnapshot ? {
                  ownerEpoch: frozenNodeId !== undefined && ownerSnapshot.objectEpochs?.[frozenNodeId] !== undefined
                    ? ownerSnapshot.objectEpochs[frozenNodeId]
                    : ownerSnapshot.ownerEpoch,
                } : {}),
                executorGeneration: 0, protocolVersion: bridgeProtocolVersion, name: request.name, args,
                ...(sessionFile ? { sessionFile } : {}),
                ...(options.runId ? { runId: options.runId } : {}),
                ...(trustedToolCallId && directorExportInput ? { directorRequestId: trustedToolCallId } : {}),
              } as Extract<AgentEvent, { type: "canvasCall" }> & { ownerEpoch?: number; directorJob?: { jobId: string; credential: string; expiresAt: string }; directorRequestId?: string };
              try {
                send(event);
              } catch (error) {
                failLocal((error instanceof Error ? error.message : "") || "发送画布调用失败");
              }
            });
          });
        };
        const pending = queue.then(run);
        // ACT: 生成调用提交后即释放串行队列，长等待不再占住同一画布的其他读取、修改、取消和并行生成。
        if (!generationCall) queue = pending.then(() => {}, () => {});
        return pending.catch(async error => {
          // ACT: 投影回滚必须在 await 之前同步完成；否则等待账本结算的窗口里，后续结构命令可能已按旧投影
          // 受理，回滚会把它们的预测目标写回更旧值。先回滚再结算，保证后续受理读到的就是回收后的投影。
          if (frozen.nextCanvasPath) projectedCanvasPath = previousProjection;
          // ACT: 队列内提前失败时按账本结算依赖令牌（failLocal/执行端已结算过则 helper 自动跳过），
          // fallback 取 notExecuted：能走到这里说明派发前就失败或失败已被落账本。
          // ACT: 必须先 await 结算完再抛出，否则 Agent 紧接着的读取可能先到而无法清掉未执行链。
          await settleBridgeQueueTokenFromLedger(cwd, token, "notExecuted");
          clearRejectedStructuralToken(runtime, token);
          throw error;
        });
      } finally {
        // ACT: 受理（写链登记/基线冻结）结束后立即放行下一笔写受理；执行与回执仍由 queue/writeDependency 串行。
        releaseWriteAccept();
      }
    },
  };
  // ACT: 读取回执要凭 context 找回本 context 的写链/读取记录，事件路由与结算逻辑共用同一份运行时。
  canvasRuntimes.set(context, runtime);
  return {
    context,
    dispose() {
      disposed = true;
      for (const callId of [...activeCalls]) {
        const pending = pendingCalls.get(callId);
        if (!pending) continue;
        if (pending.write) {
          pending.closing = true;
          const reason = "画布调用所属对话已结束，未能确认是否已执行";
          const disposition: BridgeWriteDisposition = pending.dispatched ? "reconcileRequired" : "notExecuted";
          const mark = pending.dispatched
            ? markBridgeOperationReconcileRequired(cwd, callId, reason, { executorGeneration: pending.generation! })
            : markBridgeOperationNotExecuted(cwd, callId, reason, pending.generation !== undefined ? { executorGeneration: pending.generation } : undefined);
          // ACT: 先按账本落定 token 再结束等待者，避免读取回执在两者之间把链结算成错误分类。
          void mark
            .catch(error => console.warn("[agent] 结束画布调用时落账本失败：", error))
            .then(() => settleBridgeQueueTokenFromLedger(cwd, pending.token, disposition))
            .then(() => clearRejectedStructuralToken(runtime, pending.token))
            .finally(() => pending.settle({ error: "画布调用所属对话已结束", cancelled: true }));
          continue;
        }
        pending.settle({ error: "画布调用所属对话已结束", cancelled: true });
      }
    },
  };
}

// ACT: 续流回放前确认调用仍等待结果；已结束的画布调用重放会让前端重复执行节点变更。
export function isPendingCanvasCall(callId: string) {
  return pendingCalls.has(callId);
}

/** 当前进程仍在等待结果的画布写调用（接管扫描遗留 pending 时排除，避免误标待核对）。 */
export function pendingCanvasCallIds() {
  return [...pendingCalls.keys()];
}

/**
 * 受信执行端受理导出后的回执：按 opId 与当代执行器把 expectedFrames/modelHash/aspect 写入导出账本。
 * ACT: 缺字段时不补写，编码路由会因缺记录拒绝；登记结果幂等，重放不新增。
 */
async function bindDirectorExportReceipt(cwd: string, pending: PendingCall, record: BridgeOperationRecord) {
  if (pending.nodeTool?.name !== "node:exportVideo") return;
  const receipt = record.result && typeof record.result === "object" && !Array.isArray(record.result)
    ? record.result as { expectedFrames?: unknown; modelHash?: unknown; aspect?: unknown }
    : undefined;
  if (!receipt || typeof receipt.expectedFrames !== "number" || typeof receipt.modelHash !== "string" || typeof receipt.aspect !== "string") return;
  try {
    await bindDirectorExportIntent(cwd, {
      opId: record.opId,
      ...(pending.sessionFile ?? record.sessionFile ? { sessionFile: pending.sessionFile ?? record.sessionFile } : {}),
      ...(record.canvasPath ? { canvasPath: record.canvasPath } : {}),
      ...(record.executorGeneration !== undefined ? { executorGeneration: record.executorGeneration } : {}),
      expectedFrames: receipt.expectedFrames,
      modelHash: receipt.modelHash,
      aspect: receipt.aspect,
    });
  } catch (error) {
    console.warn("[agent] 绑定导演导出渲染清单失败：", error);
  }
}

/**
 * 结果路由调用：先校验并持久结算，再在线程内唤醒等待者。
 * 已完成且见证完全相同的重复回执只读重取；陈旧代次/冲突只保留晚到证据，不改变终态。
 */
async function bindConfirmedCanvas(cwd: string, record: BridgeOperationRecord) {
  if (record.name !== "addCanvas" || record.status !== "completed" || record.executed === false || record.error || !record.sessionFile) return;
  const target = record.resultCanvasPath ?? record.witness?.resultCanvasPath;
  if (!target) return;
  const { bindAgentConversationCanvas } = await import("@/agent/runtime/sessions");
  await bindAgentConversationCanvas(cwd, record.sessionFile, target);
}

export async function settleCanvasCall(cwd: string, callId: string, witness: {
  windowId?: string;
  executorGeneration: number;
  canvasPath?: string;
  executedCanvasPath?: string;
  resultCanvasPath?: string;
  resultRevision?: string;
  executed: boolean;
  args?: unknown;
  result?: unknown;
  error?: string;
  cancelled?: boolean;
  unavailable?: boolean;
  argsHash?: string;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
  /** ACT: 执行端的结算分类；写前拒绝和不确认是否落盘必须区分，读回执不带。 */
  disposition?: BridgeWriteDisposition;
}): Promise<{ outcome: SettleBridgeOperationOutcome | "unavailable" }> {
  const pending = pendingCalls.get(callId);
  if (pending && pending.cwd !== cwd) throw Object.assign(new Error("画布调用不存在或已结束"), { status: 404 });
  // ACT: 生命周期回执走同一受信桥通道，但只更新控制租约，不碰画布操作账本；没有等待中的真实调用且带专用标记才生效。
  const lifecycle = readCanvasExecutorLifecycle(witness);
  if (lifecycle && !pending) {
    applyCanvasExecutorLifecycle(cwd, lifecycle);
    return { outcome: "confirmed" };
  }
  // ACT: 等待者可能已被接管撤销，但账本仍在；晚到回执必须对账本结算（409/重复只读），不能当未知调用丢弃。
  // ACT: 账本损坏必须 409 fail-closed，不能折算成“没有记录”而放行回执。
  const record = await readBridgeOperation(cwd, callId);
  if (!pending && !record) return { outcome: "unknownOperation" };
  if (witness.unavailable) {
    if (record) {
      const result = await settleBridgeOperation(cwd, callId, { ...witness, kind: "canvas", executed: witness.executed, unavailable: true });
      if (result.outcome !== "notExecuted" && result.outcome !== "duplicate") return { outcome: result.outcome };
      if (result.record?.status !== "notExecuted" || result.record.executorGeneration !== witness.executorGeneration) return { outcome: "staleGeneration" };
    } else if (pending?.write) return { outcome: "invalidWitness" };
    if (pending?.write && pending.generation !== witness.executorGeneration) return { outcome: "staleGeneration" };
    pending?.settle({ unavailable: true, error: witness.error });
    return { outcome: "unavailable" };
  }
  if (!record) {
    if (pending?.write) {
      // ACT: 写调用没有账本记录说明从未由本服务端下发；不能凭回执 confirmed，结束等待并明确拒绝。
      pending.settle({ error: "该画布写调用没有对应的桥接账本记录，已拒绝结算；请重新读取画布核对后重试" });
      return { outcome: "invalidWitness" };
    }
    // ACT: 只有真正的画布读取回执且读取成功才登记读取记录并重启失败链；
    // selectNodes/transcribeAudio 等非读动作不代表文档被读过，失败/取消的读取也不能作为重启依据。
    // 回执没带 revision 时结算期补读一次文件版本（只用于链基线，不改变 settle 返回值）。
    const documentPath = normalizePath(witness.executedCanvasPath ?? witness.canvasPath ?? pending?.canvasPath);
    if (pending && documentPath && (isCanvasReadOperation(pending.name) || pending.readOnly === true) && witness.error === undefined && witness.cancelled !== true) {
      const revision = witness.resultRevision ?? await readWorkspaceFileRevision(cwd, documentPath).catch(() => undefined);
      if (revision) noteCanvasRead(pending.context, revision, documentPath);
    }
    // ACT: 读取类调用没有写入账本，不需要持久结算；但隔离调用身份，避免别的会话拿 callId 伪造结果。
    pending!.settle({ result: witness.result, error: witness.error, cancelled: witness.cancelled, executed: witness.executed });
    return { outcome: witness.cancelled ? "notExecuted" : "confirmed" };
  }
  const result = await settleBridgeOperation(cwd, callId, {
    kind: "canvas",
    executorGeneration: witness.executorGeneration,
    ...(witness.canvasPath ? { canvasPath: witness.canvasPath } : {}),
    ...(witness.executedCanvasPath ? { executedCanvasPath: witness.executedCanvasPath } : {}),
    ...(witness.resultCanvasPath ? { resultCanvasPath: witness.resultCanvasPath } : {}),
    ...(witness.resultRevision ? { resultRevision: witness.resultRevision } : {}),
    executed: witness.executed,
    ...(witness.args !== undefined ? { args: witness.args } : {}),
    ...(witness.argsHash ? { argsHash: witness.argsHash } : {}),
    ...(witness.sessionFile ?? pending?.sessionFile ? { sessionFile: witness.sessionFile ?? pending!.sessionFile } : {}),
    ...(witness.rootSessionFile ?? pending?.rootSessionFile ? { rootSessionFile: witness.rootSessionFile ?? pending!.rootSessionFile } : {}),
    ...(witness.runId ?? pending?.runId ? { runId: witness.runId ?? pending!.runId } : {}),
    ...(Object.hasOwn(witness, "result") ? { result: witness.result } : {}),
    ...(witness.error ? { error: witness.error } : {}),
    ...(witness.cancelled === true ? { cancelled: true } : {}),
    ...(witness.disposition ? { disposition: witness.disposition } : {}),
  });
  if ((result.outcome === "confirmed" || result.outcome === "duplicate") && result.record) await bindConfirmedCanvas(cwd, result.record);
  if (pending && (result.outcome === "confirmed" || result.outcome === "duplicate")) {
    const settledRecord = result.record;
    if (!settledRecord) return { outcome: result.outcome };
    // ACT: 账本终态是 notExecuted 的重复回执只读原结算，必须按“写前拒绝”结束等待者；
    // 否则读取后仍会被当成结果不明，写链无法重启。
    if (settledRecord.status === "notExecuted") {
      pending.settle({ error: settledRecord.error ?? "画布操作未执行，请重新读取画布核对后重试", executed: false, disposition: "notExecuted" });
      return { outcome: "notExecuted" };
    }
    // ACT: 待核对终态的重复回执也是 duplicate，但它不是“已确认写成功”；不能推进写链或投影。
    if (settledRecord.status !== "completed") {
      pending.settle({ error: reconcileError(settledRecord).message, executed: false, disposition: "reconcileRequired" });
      return { outcome: result.outcome };
    }
    // ACT: 导出受理成功先按受信回执写账本，再结束等待者；编码路由凭该记录逐帧核对。
    await bindDirectorExportReceipt(cwd, pending, settledRecord);
    pending.onSettled?.(settledRecord);
    const settled = applySettledResult(settledRecord, pending.canvasPath);
    if (settled.error !== undefined) pending.settle({ error: settled.error, executed: true, disposition: "executed" });
    else pending.settle({ result: settled.result, resultRevision: settledRecord.witness?.resultRevision, executed: settledRecord.executed, disposition: "executed" });
  } else if (pending && result.outcome === "notExecuted") {
    pending.settle({
      error: result.record?.error ?? "画布操作未执行，请重新读取画布核对后重试",
      executed: false,
      disposition: "notExecuted",
    });
  } else if (pending && result.record?.status === "reconcileRequired") {
    // ACT: 错目标/陈旧代次已转待核对，必须结束等待者，不能让它挂到超时。
    pending.settle({ error: reconcileError(result.record).message, executed: false, disposition: "reconcileRequired" });
  }
  return { outcome: result.outcome };
}

/**
 * 接管/刷新时撤销旧执行端：已下发未确认的写操作转 reconcileRequired 并结束等待；
 * 从未下发的 pending 保持，等待新窗口重新申请执行权后执行。
 */
export async function revokeCanvasExecutor(cwd: string, sessionFile?: string) {
  const revoked = await revokeBridgeExecutor(cwd, { kind: "canvas", ...(sessionFile ? { sessionFile } : {}) });
  settleRevokedCanvasCalls(revoked, sessionFile);
  return revoked;
}

/**
 * 接管时一次性跨画布/时间轴撤销后，调用方把同一批已下发记录交回这里结束本进程的画布等待者。
 */
export function settleRevokedCanvasCalls(records: readonly BridgeOperationRecord[], sessionFile?: string) {
  for (const record of records) {
    const pending = pendingCalls.get(record.opId);
    if (!pending || (record.executorGeneration !== undefined && pending.generation !== record.executorGeneration)) continue;
    if (sessionFile && pending.sessionFile && pending.sessionFile !== sessionFile) continue;
    pending.settle({ error: reconcileError(record).message });
  }
}

/** 新窗口回放前重新申请执行权并改写代次；已完成/待核对的调用不再交给新窗口。 */
export async function dispatchCanvasCall(cwd: string, event: Extract<AgentEvent, { type: "canvasCall" }>, isCurrent: () => boolean, deliver: (event: Extract<AgentEvent, { type: "canvasCall" }>) => void) {
  const pending = pendingCalls.get(event.callId);
  const current = () => Boolean(pending && pendingCalls.get(event.callId) === pending && !pending.closing && isCurrent());
  if (!pending || !current()) return;
  if (!pending.write) { deliver(event); return; }
  const record = await readBridgeOperation(cwd, event.callId);
  if (!current() || !record || (record.status !== "pending" && record.status !== "notExecuted")) return;
  try {
    const stale = await bridgeOwnerEpochStaleReason(cwd, record);
    if (!current()) return;
    if (stale) throw new Error(stale);
    if (record.targetIntent === "existing" && normalizePath(record.canvasPath) !== normalizePath(event.canvasPath)) throw new Error("目标画布路径已变化，本次没有执行");
    const nodeTool = event.name === "nodeTools" ? event.args as { nodeId?: unknown; name?: unknown; args?: unknown } : undefined;
    const requestId = (event as typeof event & { directorRequestId?: string }).directorRequestId;
    await dispatchPendingBridgeOperation(cwd, record, {
      isCurrent: current,
      async prepare(generation) {
        if (nodeTool?.name !== "node:exportVideo" || typeof nodeTool.nodeId !== "string") return undefined;
        return ensureDirectorExportJob(cwd, {
          nodeId: nodeTool.nodeId,
          sessionFile: event.sessionFile ?? record.sessionFile ?? "",
          opId: event.callId,
          ownerEpoch: Math.max(record.ownerEpoch, record.objectEpochs?.[nodeTool.nodeId] ?? 0),
          ...(pending.grant ? { capabilities: Object.entries(pending.grant.capabilities).filter(([, allowed]) => allowed).map(([name]) => name) } : {}),
          ...(record.canvasPath ? { canvasPath: record.canvasPath } : {}),
          executorGeneration: generation,
          nodeArgs: nodeTool.args ?? null,
          ...(requestId ? { requestId } : {}),
        });
      },
      deliver(generation, job) {
        pending.dispatched = true;
        pending.generation = generation;
        const authorized = { ...event, executorGeneration: generation,
          ...(job?.credential ? { directorJob: { jobId: job.jobId, credential: job.credential, expiresAt: job.expiresAt } } : {}),
        };
        deliver(authorized);
      },
    });
  } catch (error) {
    if (!current()) return;
    const reason = error instanceof Error ? error.message : String(error);
    if (pending.dispatched) await markBridgeOperationReconcileRequired(cwd, event.callId, reason, { executorGeneration: pending.generation });
    else await markBridgeOperationNotExecuted(cwd, event.callId, reason);
    pending.settle({ error: reason });
  }
}

/** 兼容旧名：接管/刷新前收尾等待中的画布调用（按账本状态，不再用 revision 变化推断执行与否）。 */
export async function reconcileCanvasCallsWithReceipts(cwd: string, sessionFile?: string, options: { takeover?: boolean } = {}) {
  if (options.takeover) return revokeCanvasExecutor(cwd, sessionFile);
  let reconciled = 0;
  for (const [callId, pending] of [...pendingCalls]) {
    if (pending.cwd !== cwd) continue;
    if (sessionFile && pending.sessionFile && pending.sessionFile !== sessionFile) continue;
    if (!pending.write) continue;
    let record: BridgeOperationRecord | undefined;
    try { record = await readBridgeOperation(cwd, callId); }
    catch (error) {
      // ACT: 账本损坏不能当成“没有回执”继续等待；按待核对结束本地等待者并上报。
      console.warn("[agent] 读取画布操作回执失败，按待核对结束等待：", error);
      pending.settle({ error: "画布操作账本损坏，无法确认是否已执行；已停止等待，请重新读取画布核对" });
      reconciled += 1;
      continue;
    }
    if (!record) continue;
    if (record.status === "completed") {
      await bindConfirmedCanvas(cwd, record);
      // ACT: 走 onSettled 才能把执行端回传的 revision/实际落点写进令牌，否则后续写会报“前置未回传版本”。
      pending.onSettled?.(record);
      const settled = applySettledResult(record, pending.canvasPath);
      pending.settle(settled.error !== undefined ? { error: settled.error } : { result: settled.result });
      reconciled += 1;
    } else if (record.status === "reconcileRequired") {
      pending.settle({ error: reconcileError(record).message });
      reconciled += 1;
    }
  }
  return reconciled;
}

/** 写调用已下发且没有确认回执时不允许新窗口重放；账本损坏同样按“可能已执行”fail-closed。 */
export async function isCanvasCallPossiblyApplied(cwd: string, callId: string) {
  let record: BridgeOperationRecord | undefined;
  try { record = await readBridgeOperation(cwd, callId); }
  catch (error) {
    console.warn("[agent] 读取画布操作账本失败，按可能已执行处理：", error);
    return true;
  }
  if (!record) return false;
  return record.status === "dispatched" || record.status === "reconcileRequired" || record.corrupt === true;
}
