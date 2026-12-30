/**
 * 停止恢复协调器：同时持有运行控制与生产状态两侧，停止时只调用一次恢复。
 * ACT: control 不再直接依赖 productionState；这里做唯一装配点，避免两模块互相初始化。
 */
export type StopRecoveryInput = { reason: string; by: "preference" | "user" | "server"; runId?: string };
export type StopRecoveryHook = (cwd: string, sessionFile: string, input: StopRecoveryInput) => unknown;

let recoveryHook: StopRecoveryHook | undefined;
let lastInvocation: { cwd: string; sessionFile: string; input: StopRecoveryInput } | undefined;

export function registerStopRecoveryHook(hook: StopRecoveryHook) {
  recoveryHook = hook;
}

/** 停止恢复：每次停止恰好调用一次；未装配时明确拒绝，不静默跳过。 */
export function runStopRecovery(cwd: string, sessionFile: string, input: StopRecoveryInput) {
  if (!recoveryHook) throw Object.assign(new Error("停止恢复尚未装配，无法持久阻止自动恢复"), { code: "STOP_RECOVERY_UNMOUNTED" });
  lastInvocation = { cwd, sessionFile, input: { ...input } };
  return recoveryHook(cwd, sessionFile, input);
}

export function lastStopRecoveryInvocation() {
  return lastInvocation ? { ...lastInvocation, input: { ...lastInvocation.input } } : undefined;
}

export function resetStopRecoveryForTests() {
  lastInvocation = undefined;
}

/** 停止后恢复标志：停止即视为不可自动恢复。 */
export function autoresumeAllowedAfterStop(stopped: boolean) {
  return !stopped;
}
