import { mkdir, readFile, readdir, rm, writeAtomic } from "@easyvideogen/file";
import { join } from "node:path";
import { runWorkbenchAgentRun } from "./agent";
import { advanceBaselines, collect, coverageOf, roundResult, type Evidence, type WebFetcher } from "./collector";
import { buildReportContext, summarizeReport } from "./prompt";
import { composeReport } from "./publisher";
import { availableProjects } from "./registry";
import { getToolConfig, loadTool, validateToolConfig } from "@/utils/plugins/tools";
import { assertInsideProject, readIndex, readSchedulableTasks, readState, readTask, runDirectory, runsDirectory, transactTask } from "./store";
import type { WorkbenchState, WorkbenchTask } from "./types";

// ACT: 调度器是工作台的唯一轮次入口。每 15 秒 tick 一次，全局只跑 1 个轮次。
// 认领在任务级临界区内完成，手动刷新、定时 tick 和重启恢复共用同一入口，避免重复开轮。

const tickIntervalMs = 15_000;
const maxReportBytes = 200 * 1024;
const historyRounds = 3;
// ACT: 报告生成有独立超时，避免 pause/stop 之外模型长时间无响应把 busy 永久占住；
// 可用环境变量在验收集成时缩短，生产默认 5 分钟。
const reportTimeoutMs = Number(process.env.EASYVIDEOGEN_WORKBENCH_REPORT_TIMEOUT_MS) || 5 * 60_000;

export type Phase = WorkbenchState["phase"];

interface RunRecord {
  directory: string;
  taskId: string;
  runId: string;
  task: WorkbenchTask;
  state: WorkbenchState;
  phase: Phase;
  startedAt: string;
  /** 本次轮次发现的中断区间（应用未运行） */
  gap: { from: string; to: string } | null;
  /** pause/stop 取消正在进行的采集或模型调用；每轮独立，不能复用上一轮。 */
  controller: AbortController;
}

let busy: RunRecord | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
let stopping = false;
// ACT: 认领的异步窗口内也要挡住第二个调用；单线程下同步置位即可。
let claiming = false;

function runFile(run: RunRecord) {
  return join(runDirectory(run.directory, run.taskId, run.runId), "run.json");
}

async function writeRun(run: RunRecord, phase: Phase, extra: Record<string, unknown> = {}) {
  const path = runFile(run);
  await assertInsideProject(run.directory, path).catch(() => {});
  await writeAtomic(path, JSON.stringify({ id: run.runId, taskId: run.taskId, startedAt: run.startedAt, phase, ...extra }, null, 2));
}

/** 只合并指定字段写回 run.json；调用方在 commitTerminal 之后补写，不能整文件覆盖已写好的终态。 */
async function patchRun(run: RunRecord, patch: Record<string, unknown>) {
  const path = runFile(run);
  const text = await readFile(path, "utf8").catch(() => undefined);
  let existing: Record<string, unknown> = {};
  if (text !== undefined) {
    try { existing = JSON.parse(text) as Record<string, unknown>; }
    catch { existing = {}; }
  }
  await assertInsideProject(run.directory, path).catch(() => {});
  await writeAtomic(path, JSON.stringify({ ...existing, ...patch }, null, 2));
}

function roundEnd(intervalMinutes: number) {
  return new Date(Date.now() + intervalMinutes * 60_000).toISOString();
}

/** 只有本轮仍是当前轮时才推进阶段；否则说明已被其它轮次取代，本次写入作废。 */
async function setPhase(run: RunRecord, phase: Phase) {
  const committed = await transactTask(run.directory, run.taskId, async ({ task, state }) => {
    if (state.currentRunId !== run.runId) return { result: false };
    return { task, state: { ...state, currentRunId: run.runId, phase }, result: true };
  });
  if (!committed?.result) throw Object.assign(new Error("本轮已被新的轮次取代"), { code: "SUPERSEDED" });
  run.phase = phase;
  run.state = committed.state;
  await writeRun(run, phase);
}

async function readEvidence(run: RunRecord) {
  const text = await readFile(join(runDirectory(run.directory, run.taskId, run.runId), "evidence.json"), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as Evidence; }
  catch { return undefined; }
}

/** 历史摘要：按 run.json 的 finishedAt 排序取最近三轮，不用随机 UUID 排序 */
async function recentSummaries(run: RunRecord) {
  const root = runsDirectory(run.directory, run.taskId);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const candidates: { runId: string; finishedAt: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === run.runId) continue;
    const text = await readFile(join(root, entry.name, "run.json"), "utf8").catch(() => undefined);
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as { finishedAt?: unknown };
      if (typeof parsed.finishedAt === "string") candidates.push({ runId: entry.name, finishedAt: parsed.finishedAt });
    } catch { continue; }
  }
  candidates.sort((a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt));
  const summaries: string[] = [];
  for (const { runId } of candidates.slice(-historyRounds)) {
    const text = await readFile(join(root, runId, "report.md"), "utf8").catch(() => undefined);
    if (text) summaries.push(summarizeReport(text));
  }
  return summaries;
}

async function generateReport(run: RunRecord, evidence: Evidence) {
  const context = buildReportContext(run.task, evidence, await recentSummaries(run));
  // ACT: 报告超时与轮次取消是两个独立来源；即使模型调用忽略 abort，也通过 race 在超时/取消时立即返回。
  const timeout = AbortSignal.timeout(reportTimeoutMs);
  const signal = AbortSignal.any([run.controller.signal, timeout]);
  const pending = runWorkbenchAgentRun(run.directory, run.task, context.prompt, signal);
  // ACT: 被 race 放弃的模型调用仍需消费其拒绝，避免未处理的 Promise 拒绝。
  pending.catch(() => {});
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(run.controller.signal.aborted
      ? run.controller.signal.reason ?? new Error("轮次已取消")
      : new Error(`报告生成超时（超过 ${reportTimeoutMs < 60_000 ? `${reportTimeoutMs / 1000} 秒` : `${Math.round(reportTimeoutMs / 60000)} 分钟`}）`));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  const text = await Promise.race([pending, aborted]);
  if (!text.trim()) throw new Error("模型返回了空报告");
  if (Buffer.byteLength(text) > maxReportBytes) throw new Error("模型报告超过 200 KB 上限");
  await writeAtomic(join(runDirectory(run.directory, run.taskId, run.runId), "report.open.md"), text);
  // ACT: 可见目标数必须一路带到发布头；传目标总数会让 64 KB 裁剪提示永远不出现。
  return { text, visibleTargets: context.visibleTargets.length };
}

/**
 * 终态提交：一次临界区写指针、基线、计数。
 * 只有 state.currentRunId 仍是本轮时才提交，避免被取代的旧轮改写基线。
 */
async function commitTerminal(
  run: RunRecord,
  result: Exclude<WorkbenchState["lastResult"], null>,
  evidence: Evidence | undefined,
  publishBody: string | undefined,
  visibleTargets: number,
  reason?: string,
) {
  const finishedAt = new Date().toISOString();
  const coverage = evidence ? coverageOf(evidence) : "failed";
  const published = publishBody !== undefined && result !== "failed" && result !== "interrupted";
  if (published && evidence) {
    await writeAtomic(join(runDirectory(run.directory, run.taskId, run.runId), "report.md"), composeReport({
      result, evidence, lastSuccessAt: run.state.lastSuccessAt, gap: run.gap, visibleTargets, totalTargets: evidence.targets.length,
    }, publishBody));
  }
  await writeRun(run, "idle", { finishedAt, lastResult: result, coverage, published, ...(reason ? { error: reason } : {}) });
  const committed = await transactTask(run.directory, run.taskId, async ({ task, state }) => {
    if (state.currentRunId !== run.runId) return { result: false };
    const baselines = evidence ? advanceBaselines(state, evidence) : state.baselines;
    return {
      task,
      // ACT: partial 表示「有的目标失败」，但本轮确实采集并发布了；只有 failed 才累计失败次数，
      // 否则长网页每轮都截断就会在 3 轮后被自动暂停。
      state: {
        ...state,
        currentRunId: null,
        phase: "idle",
        lastResult: result,
        latestPublishedRunId: published ? run.runId : state.latestPublishedRunId,
        lastSuccessAt: result === "success" ? finishedAt : state.lastSuccessAt,
        nextRunAt: roundEnd(task.schedule.intervalMinutes),
        runCount: state.runCount + 1,
        // ACT: 用户暂停/服务停止造成的 interrupted 不累计失败次数，避免反复暂停后任务被自动停用。
        consecutiveFailures: result === "success" || result === "partial" || result === "interrupted" ? 0 : state.consecutiveFailures + 1,
        coverageQuality: coverage,
        baselines,
      },
      result: true,
    };
  });
  if (!committed?.result) {
    console.warn(`[workbench] 轮次 ${run.runId} 已被取代，丢弃终态`);
    return;
  }
  run.state = committed.state;
}

/** 终态后的意图收尾：连续失败 3 次停用、deadline 到期结束 */
async function settleTask(run: RunRecord) {
  const settled = await transactTask(run.directory, run.taskId, async ({ task, state }) => {
    if (!task.enabled) return undefined;
    const expired = task.schedule.deadline !== null && Date.parse(task.schedule.deadline) <= Date.now();
    const exhausted = state.consecutiveFailures >= 3;
    if (!expired && !exhausted) return undefined;
    return { task: { ...task, enabled: false }, state, result: exhausted ? "连续失败 3 次，任务已自动暂停" : "已到期，任务自动结束" };
  });
  if (!settled?.result) return;
  // ACT: 自动停用原因要留痕，但这一轮 commitTerminal 已写好 finishedAt/coverage/published/error；
  // 这里只合并 autoStopped 一个字段，整文件覆盖会让界面看不到本轮真实失败原因。
  await patchRun(run, { autoStopped: settled.result });
}

async function runRound(run: RunRecord) {
  const signal = run.controller.signal;
  signal.throwIfAborted();
  const root = runDirectory(run.directory, run.taskId, run.runId);
  let evidence = run.phase === "reporting" || run.phase === "publishing" ? await readEvidence(run) : undefined;
  if (!evidence) {
    // collecting：覆盖该轮目录重跑采集
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    await setPhase(run, "collecting");
    evidence = await collect(await webFetcher(signal), run.task, run.state, run.runId, signal);
    signal.throwIfAborted();
    // ACT: 先推进阶段再落证据：setPhase 在任务临界区内校验 state.currentRunId 仍是本轮（代次），
    // 被取代/晚到的采集结果在这里丢弃，不会写 evidence.json 或后续 report/状态。
    await setPhase(run, "reporting");
    await writeAtomic(join(root, "evidence.json"), JSON.stringify(evidence, null, 2));
  }
  signal.throwIfAborted();
  const result = roundResult(evidence);
  // publishing 恢复：指针已指向该轮则完成，否则重做发布（复用已落盘的草稿）
  const published = run.state.latestPublishedRunId === run.runId;
  if (!published && run.phase !== "publishing") {
    if (result === "failed") {
      // 全部目标失败：保留上一份已发布报告
      await commitTerminal(run, "failed", evidence, undefined, 0);
      await settleTask(run);
      return;
    }
    const generated = await generateReport(run, evidence).catch(async error => {
      // ACT: pause/stop 取消交给 execute 记 interrupted；普通报告失败才整轮 failed（指针不动，采集基线照常推进）。
      if (run.controller.signal.aborted) throw error;
      await commitTerminal(run, "failed", evidence, undefined, 0, error instanceof Error ? error.message : "报告生成失败");
      await settleTask(run);
      return undefined;
    });
    if (!generated) return;
    await setPhase(run, "publishing");
    await commitTerminal(run, result, evidence, generated.text, generated.visibleTargets);
    await settleTask(run);
    return;
  }
  if (!published) {
    const body = await readFile(join(root, "report.open.md"), "utf8").catch(() => "");
    await commitTerminal(run, result, evidence, body || "本轮采集全部失败，报告未更新。", evidence.targets.length);
  } else {
    // 指针已指向该轮：只补终态，不重复写报告
    await transactTask(run.directory, run.taskId, async ({ task, state }) => state.currentRunId !== run.runId ? undefined : ({
      task,
      state: { ...state, currentRunId: null, phase: "idle", lastResult: result, nextRunAt: roundEnd(task.schedule.intervalMinutes) },
      result: true,
    }));
  }
  await settleTask(run);
}

/**
 * 采集用的 web_fetch：运行期从已安装工具装载，复用其公开地址与重定向校验。
 * 工具缺失时整轮按失败处理，不退回直连 fetch。
 */
async function webFetcher(signal: AbortSignal): Promise<WebFetcher> {
  const { plugin, metadata } = await loadTool("webFetch");
  const [tool] = await plugin.createTools({ config: validateToolConfig(plugin, getToolConfig(metadata)) } as never);
  if (!tool) throw new Error("web_fetch 工具未提供执行器");
  // ACT: 每个目标保留单次 30 秒上限，同时受本轮取消信号约束；暂停后剩余目标立即失败而不是继续请求。
  return url => tool.execute("workbench", { url }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]), undefined, {} as never) as ReturnType<WebFetcher>;
}

function deadlinePassed(task: WorkbenchTask) {
  return task.schedule.deadline !== null && Date.parse(task.schedule.deadline) <= Date.now();
}

/**
 * 唯一认领入口：手动刷新、定时 tick、重启恢复都走这里。
 * 在任务级临界区内判定并写入 collecting，保证同一任务不会同时开两轮。
 */
async function claim(directory: string, taskId: string, options: { manual: boolean; recovering?: boolean }) {
  if (busy || claiming) return undefined;
  claiming = true;
  try {
    const claimed = await transactTask(directory, taskId, async ({ task, state }) => {
      if (!options.manual && !task.enabled) return undefined;
      if (deadlinePassed(task)) {
        return task.enabled ? { task: { ...task, enabled: false }, state, result: "expired" } : undefined;
      }
      // 已有未结束的轮次：只有重启恢复且意图仍然有效时才续跑
      if (state.phase !== "idle" && state.currentRunId) {
        if (!options.recovering) return undefined;
        return { task, state, result: state.currentRunId };
      }
      if (options.recovering) return undefined;
      const runId = crypto.randomUUID();
      return { task, state: { ...state, currentRunId: runId, phase: "collecting" }, result: runId };
    });
    if (!claimed || claimed.result === "expired") return undefined;
    const { task, state } = claimed;
    const runId = claimed.result as string;
    const overdue = Date.now() - Date.parse(state.nextRunAt);
    const run: RunRecord = {
      directory, taskId, runId, task, state, phase: options.recovering ? state.phase : "collecting",
      startedAt: state.nextRunAt,
      gap: !options.manual && overdue > task.schedule.intervalMinutes * 3 * 60_000 ? { from: state.nextRunAt, to: new Date().toISOString() } : null,
      controller: new AbortController(),
    };
    busy = run;
    const root = runDirectory(directory, taskId, runId);
    await mkdir(root, { recursive: true });
    if (!options.recovering) await writeRun(run, "collecting");
    return run;
  } catch (error) {
    busy = null;
    throw error;
  } finally {
    claiming = false;
  }
}

async function tick() {
  if (busy || stopping) return;
  const now = Date.now();
  for (const directory of await availableProjects()) {
    // ACT: 单个项目索引损坏只影响该项目，不能拖停排在后面的其它项目。
    let tasks: WorkbenchTask[];
    try {
      await readIndex(directory);
      tasks = await readSchedulableTasks(directory);
    } catch (error) {
      console.error(`[workbench] 项目 ${directory} 扫描失败，本轮跳过：`, error instanceof Error ? error.message : error);
      continue;
    }
    for (const task of tasks) {
      let state: WorkbenchState;
      try { state = await readState(directory, task.id); }
      catch (error) {
        console.error(`[workbench] ${task.id} 状态不可读，跳过：`, error instanceof Error ? error.message : error);
        continue;
      }
      const recovering = state.phase !== "idle" && !!state.currentRunId;
      if (!recovering && (!task.enabled || Date.parse(state.nextRunAt) > now)) continue;
      const run = await claim(directory, task.id, { manual: false, recovering });
      if (run) void execute(run);
      // ACT: 全局串行，一次 tick 只开一个轮次；后面的任务等下一轮 tick。
      return;
    }
  }
}

async function execute(run: RunRecord) {
  try {
    await runRound(run);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== "SUPERSEDED") {
      if (run.controller.signal.aborted) {
        // ACT: pause/stop 取消不是失败：记录 interrupted 并保留采集证据，不计连续失败次数。
        const reason = run.controller.signal.reason;
        const message = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "轮次已取消";
        console.warn(`[workbench] 轮次 ${run.runId} 已取消（cancelled）：${message}`);
        await commitTerminal(run, "interrupted", await readEvidence(run), undefined, 0, message).catch(() => {});
      } else if (code === "COLLECT_TIMEOUT") {
        // ACT: 采集硬超时（底层 fetch 不响应 abort）按失败终态收尾，busy 随后在 finally 释放，下一轮可正常恢复。
        const message = error instanceof Error ? error.message : "采集超时";
        console.warn(`[workbench] 轮次 ${run.runId} 采集超时（timeout）：${message}`);
        await commitTerminal(run, "failed", await readEvidence(run), undefined, 0, message).catch(() => {});
      } else {
        console.error("[workbench] 轮次异常", error);
        await commitTerminal(run, "failed", await readEvidence(run), undefined, 0, error instanceof Error ? error.message : "轮次异常").catch(() => {});
      }
    }
  } finally {
    if (busy === run) busy = null;
  }
}

export function isBusy() {
  return busy !== null;
}

export function currentRunId() {
  return busy?.runId ?? null;
}

/** 某个任务是否有轮次在跑；删除等操作只关心自己的任务 */
export function isTaskRunning(directory: string, taskId: string) {
  return busy?.directory === directory && busy.taskId === taskId;
}

/** 手动刷新：全局忙时抛 BUSY，由路由转成 409 */
export async function runNow(directory: string, taskId: string) {
  if (busy) throw Object.assign(new Error("工作台正在运行其他任务"), { code: "BUSY" });
  const run = await claim(directory, taskId, { manual: true });
  if (!run) throw Object.assign(new Error("任务已到期或正在运行"), { code: "BUSY" });
  void execute(run);
  return run.runId;
}

/** 启动 tick */
export async function start() {
  if (timer) return;
  stopping = false;
  timer = setInterval(() => { void tick().catch(error => console.error("[workbench] tick 失败", error)); }, tickIntervalMs);
  timer.unref?.();
  await tick().catch(error => console.error("[workbench] 首次 tick 失败", error));
}

/** 取消正在进行的轮次（pause 与进程停止共用）；busy 在本轮 execute 收尾时释放。 */
export function abortTask(directory: string, taskId: string, reason: string) {
  if (busy?.directory !== directory || busy.taskId !== taskId) return false;
  busy.controller.abort(new Error(reason));
  return true;
}

export function stop() {
  stopping = true;
  if (timer) clearInterval(timer);
  timer = undefined;
  // ACT: 进程停止时取消进行中的模型调用与采集，让宿主能尽快退出而不是等待默认超时。
  busy?.controller.abort(new Error("服务正在停止，已取消正在进行的轮次"));
}

export async function readTaskSafe(directory: string, taskId: string) {
  return readTask(directory, taskId).catch(() => undefined);
}