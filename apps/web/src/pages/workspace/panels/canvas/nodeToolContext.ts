import type { NodeToolExecutionContext } from "@easyvideogen/tools-scaffold/runtime";

/**
 * 节点函数调用上下文：只由宿主从已认证的桥接事件构造。
 * ACT: 节点参数里出现执行者/授权字段一律拒绝，自动操作不能借节点函数给自己加权限。
 */
const reservedAuthorityKeys = new Set([
  "opId", "runId", "executorGeneration", "ownerEpoch", "sessionFile", "rootSessionFile",
  "capabilities", "grant", "authorized", "agentGrant", "takeover", "requestId",
]);

export type NodeToolBridgeRequest = {
  args?: unknown;
  opId?: unknown;
  executorGeneration?: unknown;
  canvasPath?: unknown;
  expectedRevision?: unknown;
  documentPath?: unknown;
  sessionFile?: unknown;
  rootSessionFile?: unknown;
  runId?: unknown;
  ownerEpoch?: unknown;
  modelHash?: unknown;
  taskId?: unknown;
  /** ACT: 导演导出作业的宿主受权标识与短时凭据；只从桥接事件/上下文读取，不从 args 读取。 */
  directorJob?: unknown;
  jobId?: unknown;
  /** ACT: 宿主逻辑请求身份（重派不变）；桥接事件里叫 directorRequestId，二者都只由宿主提供。 */
  requestId?: unknown;
  directorRequestId?: unknown;
  credential?: unknown;
  credentialExpiresAt?: unknown;
};

type NodeToolHostContextExtras = {
  taskId?: string;
  requestId?: string;
  jobId?: string;
  credential?: string;
  credentialExpiresAt?: string;
};

export function assertNodeToolArgsNoAuthority(args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return;
  const inner = (args as { args?: unknown }).args;
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) return;
  for (const key of Object.keys(inner)) {
    if (!reservedAuthorityKeys.has(key)) continue;
    throw Object.assign(new Error("节点函数参数不能声明执行者或授权字段，本次调用被拒绝"), { code: "NODE_TOOLS_FORGED_AUTHORITY", status: 403 });
  }
}

/** 携带宿主画布基线三元组的导演草稿动作：入参 base.canvasRevision 必须与桥接冻结版本一致。 */
const directorDraftTools = new Set(["node:beginDraft", "node:editDraft", "node:previewDraft", "node:discardDraft", "node:commitDraft"]);

/**
 * 桥版本判断：人工编辑推进画布版本后，携带旧基线的草稿写请求在进入节点前拒绝，不落到草稿或磁盘。
 * ACT: 只比对宿主从桥接事件透传的冻结版本与工具入参里的画布版本，不接受工具自报的版本上下文。
 */
export function assertDirectorDraftBridgeBase(request: NodeToolBridgeRequest) {
  const expectedRevision = typeof request.expectedRevision === "string" && request.expectedRevision ? request.expectedRevision : undefined;
  if (!expectedRevision) return;
  const outer = request.args && typeof request.args === "object" && !Array.isArray(request.args) ? request.args as { name?: unknown; args?: unknown } : undefined;
  if (!outer || typeof outer.name !== "string" || !directorDraftTools.has(outer.name)) return;
  const inner = outer.args && typeof outer.args === "object" && !Array.isArray(outer.args) ? outer.args as { base?: unknown } : undefined;
  const base = inner?.base && typeof inner.base === "object" && !Array.isArray(inner.base) ? inner.base as { canvasRevision?: unknown } : undefined;
  const canvasRevision = typeof base?.canvasRevision === "string" ? base.canvasRevision : undefined;
  if (!canvasRevision || canvasRevision === expectedRevision) return;
  throw Object.assign(new Error("画布版本已变化，草稿基线已过期；本次没有写入，请重新读取后再试"), {
    code: "AGENT_BRIDGE_BASE_MISMATCH", status: 409,
  });
}

export function buildNodeToolContext(request: NodeToolBridgeRequest): NodeToolExecutionContext {
  assertNodeToolArgsNoAuthority(request.args);
  assertDirectorDraftBridgeBase(request);
  // ACT: 导演导出作业凭据随桥接事件下发（directorJob 或平铺字段）；缺字段时保持缺省，绝不从 args 读取。
  const job = request.directorJob && typeof request.directorJob === "object" && !Array.isArray(request.directorJob)
    ? request.directorJob as { jobId?: unknown; credential?: unknown; expiresAt?: unknown }
    : undefined;
  const jobId = typeof request.jobId === "string" && request.jobId ? request.jobId : typeof job?.jobId === "string" && job.jobId ? job.jobId : undefined;
  const credential = typeof request.credential === "string" && request.credential
    ? request.credential
    : typeof job?.credential === "string" && job.credential ? job.credential : undefined;
  const credentialExpiresAt = typeof request.credentialExpiresAt === "string" && request.credentialExpiresAt
    ? request.credentialExpiresAt
    : typeof job?.expiresAt === "string" && job.expiresAt ? job.expiresAt : undefined;
  // ACT: 逻辑请求身份只取桥接事件/上下文的受信字段；工具参数自报同名字段在入口前已被拒绝。
  const requestId = typeof request.requestId === "string" && request.requestId
    ? request.requestId
    : typeof request.directorRequestId === "string" && request.directorRequestId ? request.directorRequestId : undefined;
  const context: NodeToolExecutionContext & NodeToolHostContextExtras = {
    ...(typeof request.sessionFile === "string" && request.sessionFile ? { sessionFile: request.sessionFile } : {}),
    ...(typeof request.rootSessionFile === "string" && request.rootSessionFile ? { rootSessionFile: request.rootSessionFile } : {}),
    ...(typeof request.runId === "string" && request.runId ? { runId: request.runId } : {}),
    ...(typeof request.opId === "string" && request.opId ? { opId: request.opId } : {}),
    ...(typeof request.executorGeneration === "number" ? { executorGeneration: request.executorGeneration } : {}),
    ...(typeof request.canvasPath === "string" && request.canvasPath ? { canvasPath: request.canvasPath } : {}),
    ...(typeof request.expectedRevision === "string" && request.expectedRevision ? { expectedRevision: request.expectedRevision } : {}),
    ...(typeof request.documentPath === "string" && request.documentPath ? { documentPath: request.documentPath } : {}),
    ...(typeof request.ownerEpoch === "number" ? { ownerEpoch: request.ownerEpoch } : {}),
    ...(typeof request.modelHash === "string" && request.modelHash ? { modelHash: request.modelHash } : {}),
    ...(typeof request.taskId === "string" && request.taskId ? { taskId: request.taskId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(jobId ? { jobId } : {}),
    ...(credential ? { credential } : {}),
    ...(credentialExpiresAt ? { credentialExpiresAt } : {}),
  };
  return context;
}
