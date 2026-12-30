/**
 * 委派运行入口：单独模块持有，避免 delegation 与运行时聚合入口互相引用。
 * ACT: index 在装配点注入；未注入时明确拒绝，不静默走别的路径。
 */
export type DelegatedRun = (typeof import("@/agent/runtime"))["run"];

let delegatedRun: DelegatedRun | undefined;

export function registerDelegatedRunner(runner: DelegatedRun) {
  delegatedRun = runner;
}

export function requireDelegatedRunner(): DelegatedRun {
  if (!delegatedRun) throw Object.assign(new Error("委派运行入口尚未装配"), { code: "DELEGATION_UNMOUNTED" });
  return delegatedRun;
}

export function resetDelegatedRunnerForTests() {
  delegatedRun = undefined;
}
