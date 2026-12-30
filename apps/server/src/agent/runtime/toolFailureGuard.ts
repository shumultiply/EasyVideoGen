import { describeNodeError } from "@easyvideogen/node-shared/nodeErrorAdvice";

/**
 * 只有由本次参数/内容本身决定的确定性失败才值得阻止原样重试。
 * ACT: 授权/控制/额度/任务状态/未知错误会随异步状态变化而失效，不能永久记成确定性失败；它们改由调用方按最新状态判断。
 */
const deterministicFailureKinds = new Set([
  "contract", "contentRejected", "security", "referenceIdentityConflict", "exportBlocked",
]);
const transientFailureCodes = new Set([
  "AGENT_BRIDGE_BASE_MISMATCH", "AGENT_BRIDGE_DEPENDENCY_FAILED", "AGENT_BRIDGE_OWNER_EPOCH_STALE",
  "AGENT_BRIDGE_OP_STALE_GENERATION", "AGENT_BRIDGE_EXECUTOR_LOCK_TIMEOUT", "AGENT_BRIDGE_TAKEOVER_BUSY",
  "AGENT_BRIDGE_OP_UNKNOWN", "AGENT_BRIDGE_OP_NOT_DISPATCHED", "AGENT_BRIDGE_TARGET_MISMATCH",
  "AGENT_BRIDGE_SESSION_MISMATCH", "AGENT_BRIDGE_KIND_MISMATCH", "AGENT_BRIDGE_OP_IDENTITY_CONFLICT",
  "CANVAS_UNAVAILABLE", "CANVAS_WRITE_UNKNOWN", "CANVAS_READ_ONLY", "WRITE_REJECTED",
  "NODE_READ_TOOL_OUTDATED",
]);
// ACT: 画布基线/接管/节点挂载/保存冲突/读取暂时失败都会随重新读取、重连或对账解决，不能当作确定性业务失败长期禁止原样调用。
const transientFailurePattern = /版本冲突|版本.*(?:不一致|已变化)|基线.*(?:变化|不一致|已变|已推进)|节点.*已卸载|节点.*重新挂载|执行窗口尚未打开|等待桥接执行端|执行端已变化|已被?(?:人工)?接管|重新查询节点函数|节点函数没有执行|组件可能仍在加载|请稍后重试|状态已变化|已被其他请求认领|已被另一个运行中的任务预留|未解决的保存冲突|画布尚未就绪|只读打开|请刷新后重试|已完成对账|已对账|前置.*(?:失败|未完成)|暂时(?:无法|不可用|失败)/;

/**
 * 同一工具调用（工具名 + 参数签名）在状态未变化时已确定性失败过：拒绝原样重试，避免普通模式/无人值守里死循环。
 * 状态令牌由调用方拼入本轮成功写操作代次、输入/控制代次与设置代次；任何真实修改或新输入后自动允许重试。
 */
export function createDeterministicToolFailureGuard() {
  let stateVersion = 0;
  const failures = new Map<string, { token: string; hint: string }>();
  return {
    tokenOf(context: string | number) {
      return `${stateVersion}\u0000${context}`;
    },
    /** 返回非空表示该签名在同一状态令牌下已确定性失败，应直接拒绝而不是再次执行。 */
    blocked(signature: string, token: string) {
      const prior = failures.get(signature);
      if (!prior || prior.token !== token) return undefined;
      return `同一工具调用在状态未变化时已经失败过，本次没有重复执行：${prior.hint} 请先按提示修正参数/素材或核对已有结果，再重新调用，不要原样重复提交。`;
    },
    /** 记录失败；只有由参数/内容本身决定、不依赖异步状态的确定性失败才阻止原样重试。 */
    recordFailure(signature: string, token: string, error: unknown) {
      // ACT: 前置写链失败属于状态性错误：重新读取画布后就可以重试，不能锁死同签名。
      const code = (error as { code?: unknown } | null | undefined)?.code;
      if (typeof code === "string" && transientFailureCodes.has(code)) return false;
      const text = error instanceof Error ? error.message : String(error);
      if (transientFailurePattern.test(text)) return false;
      const advice = describeNodeError(text);
      if (advice.retryable || !deterministicFailureKinds.has(advice.kind)) return false;
      failures.set(signature, { token, hint: advice.hint });
      return true;
    },
    /** 成功执行了改变状态的工具后解除旧失败记录，允许针对新状态重试。 */
    recordStateChange() {
      stateVersion += 1;
      failures.clear();
    },
  };
}
