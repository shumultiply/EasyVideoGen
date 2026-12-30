import { combineDirectorSignals } from "./directorGeneration";

/**
 * 节点生成任务的运行状态：每项任务独立控制器，人工接管后迟到回复不再提交。
 * ACT: 删除与重载共用同一份运行状态；已发生的外部消费单独保留成本回执，不能撤回。
 */
export type DirectorTaskState = "running" | "stopRequested" | "stopped" | "done";

export type DirectorCostReceipt = { taskId: string; consumed: boolean; reason: string };

export class DirectorTaskRegistry {
  private readonly tasks = new Map<string, { state: DirectorTaskState; controller: AbortController; ownerEpoch: number }>();
  private readonly consumed: DirectorCostReceipt[] = [];
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  begin(taskId: string, ownerEpoch: number) {
    const controller = new AbortController();
    this.tasks.set(taskId, { state: "running", controller, ownerEpoch });
    return controller.signal;
  }

  /** 人工接管：把该任务标记为停止请求，并把已发生的调用记为不可撤回的消费。 */
  requestStop(taskId: string, input: { reason: string; consumed?: boolean }) {
    const task = this.tasks.get(taskId);
    if (!task) return { stopped: false, consumed: false };
    task.state = "stopRequested";
    task.controller.abort(new Error(input.reason));
    if (input.consumed) this.consumed.push({ taskId, consumed: true, reason: input.reason });
    return { stopped: true, consumed: Boolean(input.consumed) };
  }

  /** 提交前复核：人工代次变化或已停止时，迟到回复一律不提交。 */
  canCommit(taskId: string, ownerEpoch: number) {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    if (task.state !== "running") return false;
    return task.ownerEpoch === ownerEpoch;
  }

  finish(taskId: string) {
    const task = this.tasks.get(taskId);
    if (task) task.state = "done";
  }

  runningTaskIds() {
    return [...this.tasks.entries()].filter(([, task]) => task.state === "running" || task.state === "stopRequested").map(([taskId]) => taskId);
  }

  get runningCount() {
    return [...this.tasks.values()].filter(task => task.state === "running" || task.state === "stopRequested").length;
  }

  costReceipts() {
    return [...this.consumed];
  }

  stopSignal(taskId: string) {
    const task = this.tasks.get(taskId);
    return task ? task.controller.signal : new AbortController().signal;
  }
}

export type DirectorDeleteGate = { allowed: true } | { allowed: false; code: "busyGenerating"; runningTasks: number };

/** 删除与重载共用运行状态：有任务在跑时先要求人工确认停止。 */
export function gateNodeDelete(input: { runningTasks: number; confirmedStop: boolean }): DirectorDeleteGate {
  if (input.runningTasks > 0 && !input.confirmedStop) return { allowed: false, code: "busyGenerating", runningTasks: input.runningTasks };
  return { allowed: true };
}

/** 删除/卸载：先中止所有本地提交信号，再释放资源。 */
export function stopAllDirectorTasks(input: { signals: readonly AbortSignal[]; reason: string }) {
  const combined = combineDirectorSignals(...input.signals);
  let aborted = 0;
  for (const signal of input.signals) if (signal.aborted) aborted += 1;
  return { aborted, combined };
}
