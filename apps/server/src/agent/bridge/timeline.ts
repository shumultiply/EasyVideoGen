import type { TimelineContext } from "@easyvideogen/tools-scaffold/runtime";
import { absentFileRevision, bridgeProtocolVersion, isTimelineWriteOperation, type BridgeWriteDisposition } from "@easyvideogen/node-shared/agentBridgeProtocol";
import type { AgentEvent } from "@/agent/runtime/types";
import { assertGrantAllowsPath, type AgentTaskGrant } from "@/agent/runtime/authorization";
import {
  beginBridgeOperation, bridgeFailureDisposition, bridgeOwnerEpochStaleReason, createBridgeQueueToken, dispatchPendingBridgeOperation, markBridgeOperationNotExecuted, markBridgeOperationReconcileRequired,
   readBridgeOperation, readBridgeOwnerSnapshot, readWorkspaceFileRevision, revokeBridgeExecutor, settleBridgeOperation, settleBridgeQueueToken, settleBridgeQueueTokenFromLedger,
  type BridgeOperationRecord, type BridgeQueueToken, type SettleBridgeOperationOutcome,
} from "@/agent/runtime/bridgeOps";

// ACT: 时间轴文档是所有画布快照的共享落盘文件；用它记录下发前 revision 作为对账提示。
const timelineDocumentPath = "timeline/canvases.json";

type TimelineResult = { result?: unknown; error?: string; unavailable?: boolean; cancelled?: boolean; executed?: boolean; executedCanvasPath?: string; resultRevision?: string; disposition?: BridgeWriteDisposition };
type PendingCall = {
  cwd: string;
  sessionFile?: string;
  rootSessionFile?: string;
  runId?: string;
  canvasPath?: string;
  write: boolean;
  dispatched: boolean;
  /** 当前授权的执行代次；断线恢复重授后由 prepareTimelineCallForReplay 更新。 */
  generation?: number;
  closing?: boolean;
  settle(response: TimelineResult): void;
  /** ACT: 结算成功后把实际落盘版本交给后续排队编辑。 */
  onSettled?(record: BridgeOperationRecord): void;
  /** ACT: 本条写操作的依赖结算令牌。 */
  token?: BridgeQueueToken;
};

const pendingCalls = new Map<string, PendingCall>();
const defaultTimeout = 120000;
const exportTimeout = 1800000;

// ACT: 读写属性统一登记在共享包；读取快照不产生副作用，不落操作记录。

/** 本次时间轴写入直接作用的对象（片段/轨道）：受理时据此冻结并复核对象级人工接管代次。 */
function timelineTargetObjectIds(args: unknown): string[] {
  const ids = new Set<string>();
  const collect = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    for (const key of ["clipId", "trackId"]) {
      if (typeof record[key] === "string" && record[key]) ids.add(record[key] as string);
    }
    for (const key of ["clipIds", "trackIds"]) {
      const list = record[key];
      if (Array.isArray(list)) for (const item of list) if (typeof item === "string" && item) ids.add(item);
    }
  };
  collect(args);
  const edits = (args as { edits?: unknown } | undefined)?.edits;
  if (Array.isArray(edits)) for (const edit of edits) collect((edit as { args?: unknown } | undefined)?.args);
  return [...ids];
}

function normalizePath(path: string | undefined) {
  if (!path) return undefined;
  const normalized = path.replaceAll("\\", "/").replace(/^\.?\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
  return normalized || undefined;
}

function reconcileError(record: BridgeOperationRecord) {
  return new Error(record.reconcileReason
    ? `该时间轴操作已下发但无法确认是否已落盘（${record.reconcileReason}）；为免重复修改，本次不再执行。请用 getTimeline 读取当前时间轴核对，若目标编辑缺失再执行一次。`
    : "该时间轴操作已下发但无法确认是否已落盘；为免重复修改，本次不再执行。请用 getTimeline 读取当前时间轴核对。");
}

/**
 * ACT: 时间轴是共享文档，写链固定一条；读取记录用于重启失败链。
 * 键是桥 context 对象，随桥生命周期回收。
 */
type TimelineBridgeRuntime = {
  writeChains: Map<string, BridgeQueueToken>;
  /** ACT: 最近一次成功读取得到的整份文档基线；absentFileRevision 表示当时整份文档不存在。 */
  readRevision?: string;
};

const timelineRuntimes = new WeakMap<object, TimelineBridgeRuntime>();

/**
 * ACT: 登记一次成功读取的基线。
 * 整份文档 ENOENT 必须保留“(absent)”这个有效基线：写时排他新建，绝不采用此后别人创建的同名版本；
 * 文件存在但没有该画布条目时 revision 是整份文档真实哈希，写时在现有文档上 CAS 追加条目。
 * 读失败/损坏由调用方抛出，不会走到这里，因此不得把空 revision 折算成 absent。
 */
export function noteTimelineRead(context: object, revision: string, options: { absent?: boolean } = {}) {
  const runtime = timelineRuntimes.get(context);
  if (!runtime) return;
  if (options.absent === true) runtime.readRevision = absentFileRevision;
  else if (revision) runtime.readRevision = revision;
  else return;
  // ACT: 读取证明写端状态与磁盘一致；已结算的链（executed=旧写已完成 / notExecuted=已证明未执行）
  // 随之让位，下一次受理写采用本次读取版本作为基线。待核对/在途链保留，避免读一次就放开可能已落盘的写。
  const chain = runtime.writeChains.get(timelineDocumentPath);
  if (chain?.disposition === "executed" || chain?.disposition === "notExecuted") runtime.writeChains.delete(timelineDocumentPath);
}

function timelineDependencyError(token: BridgeQueueToken) {
  return Object.assign(
    new Error(`前置时间轴操作未确认成功（opId=${token.opId}${token.error ? `：${token.error}` : ""}），本条命令未执行；请用 getTimeline 重新读取核对后再试`),
    { code: "AGENT_BRIDGE_DEPENDENCY_FAILED" },
  );
}

function applySettledResult(record: BridgeOperationRecord): { error?: string; result?: unknown } {
  if (record.status === "reconcileRequired") return { error: reconcileError(record).message };
  if (record.error !== undefined) return { error: record.error };
  return { result: record.result ?? null };
}

export function createTimelineContext(cwd: string, timeline: { id: string; canvasPath?: string }, send: (event: Extract<AgentEvent, { type: "timelineCall" }>) => void, options: {
  isExecutorOnline?: () => boolean; isUnattended?: () => boolean; sessionFile?: () => string | undefined; runId?: string;
  /** ACT: 委派授权；声明 targetResources.timelinePaths 后每次写调用按冻结画布复核。 */
  grant?: AgentTaskGrant;
  /** ACT: 子 context 的初始目标画布；缺省用时间轴自身的 canvasPath。 */
  initialCanvasPath?: string;
} = {}) {
  const activeCalls = new Set<string>();
  let queue = Promise.resolve();
  let disposed = false;
  // ACT: 稳定窗口租约：同一桥接窗口内跨请求不变，作为预览/确认的跨请求身份，换窗口后才变化。
  const windowLease = crypto.randomUUID();
  // ACT: 时间轴是共享文档，所有写共用一条链；读取记录与链放在同一份 context 运行时里。
  const runtime: TimelineBridgeRuntime = { writeChains: new Map() };
  const initialCanvasPath = normalizePath(options.initialCanvasPath ?? timeline.canvasPath);
  const context: TimelineContext = {
    id: timeline.id,
    ...(initialCanvasPath ? { canvasPath: initialCanvasPath } : {}),
    async call(request, signal) {
      // ACT: 队列接收命令时冻结目标画布；执行中切换分支/画布不得改变已排队编辑的落点。
      const targetCanvasPath = normalizePath(context.canvasPath);
      const write = isTimelineWriteOperation(request.name);
      // ACT: 写入前按冻结画布复核委派授权；读取（getTimeline）不限制。
      if (write && targetCanvasPath && options.grant?.targetResources?.timelinePaths) {
        assertGrantAllowsPath(options.grant, "timelinePaths", targetCanvasPath);
      }
      const writeDependency = write ? runtime.writeChains.get(timelineDocumentPath) : undefined;
      const token = write ? createBridgeQueueToken(crypto.randomUUID()) : undefined;
      if (token) {
        token.documentPath = timelineDocumentPath;
        runtime.writeChains.set(timelineDocumentPath, token);
      }
      // ACT: 受理时读取并冻结画布与目标对象当前人工接管代次；请求者自填值不采信，排队后逐项复核。
      const ownerObjectIds = write ? timelineTargetObjectIds(request.args) : [];
      const ownerSnapshotPromise = write
        ? readBridgeOwnerSnapshot(cwd, {
          ...(targetCanvasPath ? { canvasPath: targetCanvasPath } : {}),
          ...(ownerObjectIds.length ? { objectIds: ownerObjectIds } : {}),
        })
        : undefined;
      void ownerSnapshotPromise?.catch(() => {});
      // ACT: 优先沿用 getTimeline 读取时的 revision 或“(absent)”缺失基线；没有先前读取的独立编辑在受理时冻结文档基线。
      const readAtAccept = write ? runtime.readRevision : undefined;
      const baselinePromise = write && !writeDependency
        ? (readAtAccept ? Promise.resolve(readAtAccept) : readWorkspaceFileRevision(cwd, timelineDocumentPath))
        : undefined;
      void baselinePromise?.catch(() => {});
      const pending = queue.then(async () => {
        if (disposed) throw new Error("时间轴调用所属对话已结束");
        signal?.throwIfAborted();
        const callId = token?.opId ?? crypto.randomUUID();
        let baseRevision: string | undefined;
        if (write) {
          // ACT: 前置写未成功（含 notExecuted）时停止依赖命令，零派发；不得出队重读复活旧排队命令。
          if (writeDependency) {
            await writeDependency.wait;
            if (!writeDependency.ok) throw timelineDependencyError(writeDependency);
            if (!writeDependency.revision) throw new Error(`前置时间轴操作 ${writeDependency.opId} 未回传落盘版本，本条命令未执行；请用 getTimeline 重新读取核对后再试`);
            baseRevision = writeDependency.revision;
          } else {
            baseRevision = await baselinePromise;
          }
          // ACT: 发出调用前先持久登记操作身份并授予唯一执行端代次；落盘失败时宁可不执行。
          try {
            const ownerSnapshot = ownerSnapshotPromise ? await ownerSnapshotPromise : undefined;
            const record = await beginBridgeOperation(cwd, {
              opId: callId, kind: "timeline", name: request.name, args: request.args,
              // ACT: 受理时冻结的画布/对象代次写入账本，派发前与工作区写守卫都据此复核。
              ...(ownerSnapshot ? { ownerEpoch: ownerSnapshot.ownerEpoch } : {}),
              ...(ownerSnapshot?.objectEpochs ? { objectEpochs: ownerSnapshot.objectEpochs } : {}),
              // ACT: 必须读返回 context 的实时 canvasPath；useAlternativeBranch 切换的是它。
              ...(targetCanvasPath ? { canvasPath: targetCanvasPath } : {}),
              targetIntent: "existing",
              ...(baseRevision ? { baseRevision } : {}),
              ...(writeDependency ? { dependsOnOpId: writeDependency.opId } : {}),
              documentPath: timelineDocumentPath,
              ...(options.sessionFile?.() ? { sessionFile: options.sessionFile()! } : {}),
              ...(options.runId ? { runId: options.runId } : {}),
            });
            if (!record) throw new Error("时间轴操作登记丢失，本次没有执行");
            if (record.status === "completed") {
              settleBridgeQueueToken(token, {
                // ACT: 账本已完成即本次写已执行；业务 error 但已有落盘版本时仍可作为后续依赖的基线。
                ok: !!record.witness?.resultRevision,
                disposition: "executed",
                ...(record.witness?.resultRevision ? { revision: record.witness.resultRevision } : {}),
                ...(record.error ? { error: record.error } : {}),
              });
              const settled = applySettledResult(record);
              if (settled.error !== undefined) throw new Error(settled.error);
              return settled.result;
            }
            if (record.status !== "pending" && record.status !== "notExecuted") throw reconcileError(record);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await markBridgeOperationNotExecuted(cwd, callId, message).catch(() => {});
            throw new Error(`时间轴操作记录落盘失败，本次没有执行：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        signal?.throwIfAborted();
        return new Promise((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let lastUnavailable: string | undefined;
          const clearTimer = () => {
            if (timer) clearTimeout(timer);
            timer = undefined;
          };
          // ACT: 本地失败（超时/停止/发送失败/对话结束）落账本：未下发可重投，已下发转待核对。
          // ACT: token 按账本结算 disposition，未下发的失败链可被 getTimeline 读取重启。
          const failLocal = async (reason: string, cancelled = false) => {
            const pendingCall = pendingCalls.get(callId);
            if (!pendingCall || pendingCall.closing) return;
            pendingCall.closing = true;
            const disposition: BridgeWriteDisposition = pendingCall.dispatched ? "reconcileRequired" : "notExecuted";
            if (write) {
              const mark = pendingCall.dispatched
                ? markBridgeOperationReconcileRequired(cwd, callId, reason, { executorGeneration: pendingCall.generation! })
                : markBridgeOperationNotExecuted(cwd, callId, reason, pendingCall.generation !== undefined ? { executorGeneration: pendingCall.generation } : undefined);
              await mark.catch(persistError => console.warn("[agent] 结束时间轴调用时落账本失败：", persistError));
              await settleBridgeQueueTokenFromLedger(cwd, token, disposition);
            }
            pendingCall.settle({ error: reason, ...(cancelled ? { cancelled: true } : {}) });
          };
          const abort = () => failLocal("时间轴操作已取消", true);
          const baseTimeout = request.name === "exportTimeline" ? exportTimeout : defaultTimeout;
          // ACT: 执行端在线但暂时没回时继续等待（设备休眠/页面节流），只有连接真正断开或清醒等待超上限才失败。
          const maxWait = options.isUnattended?.()
            ? (request.name === "exportTimeline" ? 4 * 60 * 60_000 : 30 * 60_000)
            : (request.name === "exportTimeline" ? 30 * 60_000 : 5 * 60_000);
          let deadline = Date.now() + maxWait;
          let armedAt = Date.now();
          let offlineChecks = 0;
          // ACT: 时间轴写调用离线时投影成 browserBound production step；读取只标记执行端不可用。
          const markBrowserOffline = (reason: string) => {
            const file = options.sessionFile?.();
            if (!file) return;
            void import("@/agent/runtime/productionState").then(async ps => {
              if (write) await ps.recordBrowserBridgeStep(cwd, file, { opId: callId, name: request.name, status: "pending", reason });
              await ps.markProductionExecutorUnavailable(cwd, file, { reason });
            }).catch(error => console.warn("[agent] 标记时间轴桥步骤失败：", error));
          };
          const timeoutMessage = () => lastUnavailable
            ? `当前窗口没有可用的时间轴（${lastUnavailable}）；请打开绑定画布的时间轴面板，或切换到已打开时间轴的窗口后重试`
            : "时间轴操作等待超过上限，请确认工作区仍然打开后重试";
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
              if (now - armedAt > delay + 60_000) deadline = now + maxWait;
              if (now >= deadline) {
                markBrowserOffline(timeoutMessage());
                failLocal(timeoutMessage());
                return;
              }
              if (options.isExecutorOnline?.()) {
                offlineChecks = 0;
                armTimeout(30_000);
                return;
              }
              offlineChecks += 1;
              if (offlineChecks < 2) {
                armTimeout(60_000);
                return;
              }
              markBrowserOffline("时间轴连接已断开，请确认工作区仍然打开后重试");
              failLocal("时间轴连接已断开，请确认工作区仍然打开后重试");
            }, delay);
          };
          armTimeout(baseTimeout);
          pendingCalls.set(callId, {
            cwd,
            ...(options.sessionFile?.() ? { sessionFile: options.sessionFile()! } : {}),
            ...(options.runId ? { runId: options.runId } : {}),
            ...(targetCanvasPath ? { canvasPath: targetCanvasPath } : {}),
            write,
            dispatched: false,
            ...(token ? { token } : {}),
            // ACT: 写入成功后，后续编辑以本次实际落盘版本为基线；读取记录同步更新。
            onSettled: record => {
              settleBridgeQueueToken(token, {
                ok: !!record.witness?.resultRevision,
                disposition: "executed",
                ...(record.witness?.resultRevision ? { revision: record.witness.resultRevision } : {}),
                ...(record.error ? { error: record.error } : {}),
              });
              if (record.witness?.resultRevision) runtime.readRevision = record.witness.resultRevision;
            },
            settle: (response) => {
              // ACT: 执行端暂时不可用不是终态；服务端已把它登记为未执行，保持等待，交给接管窗口重新申请执行权。
              if (response.unavailable) {
                const pendingCall = pendingCalls.get(callId);
                if (pendingCall) pendingCall.dispatched = false;
                lastUnavailable = response.error;
                return;
              }
              const pendingCall = pendingCalls.get(callId);
              if (!pendingCalls.delete(callId)) return;
              activeCalls.delete(callId);
              clearTimer();
              signal?.removeEventListener("abort", abort);
              if (response.error !== undefined || response.cancelled) {
                // ACT: 失败/取消时先按账本结算 disposition 再结束等待者；工具返回失败后紧接着的 getTimeline
                // 必须能看到已结算的链分类，否则读取会在 token 结算前到达而无法重启未执行链。
                // ACT: 回执明确带回 executed/disposition 时按执行端结论分类（写前拒绝为 notExecuted，
                // 已执行/结果不明为 reconcileRequired）；只有回执缺字段时才退回按“是否已下发”保守归类。
                const fallback = bridgeFailureDisposition(response, pendingCall?.dispatched === true);
                void settleBridgeQueueTokenFromLedger(cwd, token, fallback).finally(() => {
                  const reason = new Error(response.error || "时间轴操作已取消");
                  reject(reason);
                  if (response.cancelled) { disposed = true; }
                });
                return;
              }
              // ACT: 成功回执同样以执行端分类为准；未声明时按“已执行”收口。
              const disposition: BridgeWriteDisposition = response.disposition ?? (response.executed === false ? "notExecuted" : "executed");
              settleBridgeQueueToken(token, { ok: disposition === "executed", disposition });
              resolve(response.result ?? null);
            },
          });
          activeCalls.add(callId);
          signal?.addEventListener("abort", abort, { once: true });
          // ACT: 画布身份与操作 ID 随调用一起下发；前端不能用自己的当前画布替代，否则跨画布误写。
          try {
            const event = {
              type: "timelineCall", callId, opId: callId, name: request.name, args: request.args,
              executorGeneration: 0, protocolVersion: bridgeProtocolVersion, windowLease,
              ...(targetCanvasPath ? { canvasPath: targetCanvasPath } : {}),
              ...(baseRevision ? { expectedRevision: baseRevision } : {}),
              documentPath: timelineDocumentPath,
              ...(options.sessionFile?.() ? { sessionFile: options.sessionFile()! } : {}),
              ...(options.runId ? { runId: options.runId } : {}),
            } as Extract<AgentEvent, { type: "timelineCall" }> & { windowLease?: string };
            send(event);
          }
          catch (error) { failLocal((error instanceof Error ? error.message : "") || "发送时间轴调用失败"); }
        });
      });
      queue = pending.then(() => {}, () => {});
      return pending.catch(async error => {
        // ACT: 队列内提前失败时按账本结算依赖令牌（failLocal/执行端已结算过则 helper 自动跳过）；
        // 必须先 await 结算完再抛出，否则 Agent 紧接着的 getTimeline 可能先到而无法清掉未执行链。
        await settleBridgeQueueTokenFromLedger(cwd, token, "notExecuted");
        throw error;
      });
    },
  };
  timelineRuntimes.set(context, runtime);
  return {
    context,
    dispose() {
      disposed = true;
      for (const callId of [...activeCalls]) {
        const pending = pendingCalls.get(callId);
        if (!pending) continue;
        if (pending.write) {
          pending.closing = true;
          const reason = "时间轴调用所属对话已结束，未能确认是否已执行";
          const disposition: BridgeWriteDisposition = pending.dispatched ? "reconcileRequired" : "notExecuted";
          const mark = pending.dispatched
            ? markBridgeOperationReconcileRequired(cwd, callId, reason, { executorGeneration: pending.generation! })
            : markBridgeOperationNotExecuted(cwd, callId, reason, pending.generation !== undefined ? { executorGeneration: pending.generation } : undefined);
          // ACT: 先按账本落定 token 再结束等待者，避免并行结算把链分类成错误状态。
          void mark
            .catch(error => console.warn("[agent] 结束时间轴调用时落账本失败：", error))
            .then(() => settleBridgeQueueTokenFromLedger(cwd, pending.token, disposition))
            .finally(() => pending.settle({ error: "时间轴调用所属对话已结束", cancelled: true }));
          continue;
        }
        pending.settle({ error: "时间轴调用所属对话已结束", cancelled: true });
      }
    },
  };
}

/** ACT: 最近一次读取/写入确认过的整份文档 revision；后台画布导出用它证明“导出的就是确认过的版本”。 */
export function timelineReadRevision(context: object) {
  return timelineRuntimes.get(context)?.readRevision;
}

// ACT: 续流回放前确认调用仍等待结果；已结束的时间轴调用重放会让前端重复执行编辑操作。
export function isPendingTimelineCall(callId: string) {
  return pendingCalls.has(callId);
}

/** 当前进程仍在等待结果的时间轴写调用（接管扫描遗留 pending 时排除，避免误标待核对）。 */
export function pendingTimelineCallIds() {
  return [...pendingCalls.keys()];
}

/**
 * 结果路由调用：先校验并持久结算，再唤醒等待者。
 * 已完成且见证完全相同的重复回执只读重取；陈旧代次/冲突只保留晚到证据，不改变终态。
 */
export async function settleTimelineCall(cwd: string, callId: string, witness: {
  executorGeneration: number;
  canvasPath?: string;
  executedCanvasPath?: string;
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
  /** ACT: 执行端结算分类；reconcileRequired 表示请求已发出但无法确认服务端是否已提交。 */
  disposition?: BridgeWriteDisposition;
}): Promise<{ outcome: SettleBridgeOperationOutcome | "unavailable" }> {
  const pending = pendingCalls.get(callId);
  if (pending && pending.cwd !== cwd) throw Object.assign(new Error("时间轴调用不存在或已结束"), { status: 404 });
  // ACT: 等待者可能已被接管撤销，但账本仍在；晚到回执必须对账本结算（409/重复只读），不能当未知调用丢弃。
  // ACT: 账本损坏必须 409 fail-closed，不能折算成“没有记录”而放行回执。
  const record = await readBridgeOperation(cwd, callId);
  if (!pending && !record) return { outcome: "unknownOperation" };
  if (witness.unavailable) {
    if (record) {
      const result = await settleBridgeOperation(cwd, callId, { ...witness, kind: "timeline", executed: witness.executed, unavailable: true });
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
      pending.settle({ error: "该时间轴写调用没有对应的桥接账本记录，已拒绝结算；请用 getTimeline 核对后重试" });
      return { outcome: "invalidWitness" };
    }
    pending!.settle({ result: witness.result, error: witness.error, cancelled: witness.cancelled });
    return { outcome: witness.cancelled ? "notExecuted" : "confirmed" };
  }
  const result = await settleBridgeOperation(cwd, callId, {
    kind: "timeline",
    executorGeneration: witness.executorGeneration,
    ...(witness.canvasPath ? { canvasPath: witness.canvasPath } : {}),
    ...(witness.executedCanvasPath ? { executedCanvasPath: witness.executedCanvasPath } : {}),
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
  if (pending && (result.outcome === "confirmed" || result.outcome === "duplicate" || result.outcome === "notExecuted")) {
    const settledRecord = result.record;
    if (!settledRecord) return { outcome: result.outcome };
    // ACT: notExecuted 始终按失败结算（即使账本没带 error 文案），不能走成功分支把 token 结算成 executed；
    // 待核对终态的重复回执也同样是 duplicate 但未确认成功，不能推进写链。
    if (result.outcome === "notExecuted" || settledRecord.status === "notExecuted") {
      // ACT: 可信 rePreview 确未写且带回新预览时，把结果交回 Agent 重新确认，而不是报执行失败；
      // 其余未执行仍按失败结算，不把“未写”伪装成成功，也不把链路不确定当未执行。
      const carried = settledRecord.result as { notExecuted?: unknown; rePreview?: unknown; previewId?: unknown } | undefined;
      const trustedRePreview = settledRecord.executed === false && !!carried && typeof carried === "object"
        && carried.notExecuted === true && carried.rePreview === true && typeof carried.previewId === "string";
      if (trustedRePreview) pending.settle({ result: carried, executed: false, disposition: "notExecuted" });
      else pending.settle({ error: settledRecord.error ?? "时间轴操作未执行，请用 getTimeline 核对后重试", executed: false, disposition: "notExecuted" });
    } else if (settledRecord.status === "completed") {
      pending.onSettled?.(settledRecord);
      const settled = applySettledResult(settledRecord);
      if (settled.error !== undefined) pending.settle({ error: settled.error, executed: true, disposition: "executed" });
      else pending.settle({ result: settled.result, executed: settledRecord.executed, disposition: "executed" });
    } else {
      pending.settle({ error: reconcileError(settledRecord).message, executed: false, disposition: "reconcileRequired" });
    }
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
export async function revokeTimelineExecutor(cwd: string, sessionFile?: string) {
  const revoked = await revokeBridgeExecutor(cwd, { kind: "timeline", ...(sessionFile ? { sessionFile } : {}) });
  settleRevokedTimelineCalls(revoked, sessionFile);
  return revoked;
}

/**
 * 接管时一次性跨画布/时间轴撤销后，调用方把同一批已下发记录交回这里结束本进程的时间轴等待者。
 */
export function settleRevokedTimelineCalls(records: readonly BridgeOperationRecord[], sessionFile?: string) {
  for (const record of records) {
    const pending = pendingCalls.get(record.opId);
    if (!pending || (record.executorGeneration !== undefined && pending.generation !== record.executorGeneration)) continue;
    if (sessionFile && pending.sessionFile && pending.sessionFile !== sessionFile) continue;
    pending.settle({ error: reconcileError(record).message });
  }
}

/** 新窗口回放前重新申请执行权并改写代次；已完成/待核对的调用不再交给新窗口。 */
export async function dispatchTimelineCall(cwd: string, event: Extract<AgentEvent, { type: "timelineCall" }>, isCurrent: () => boolean, deliver: (event: Extract<AgentEvent, { type: "timelineCall" }>) => void) {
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
    await dispatchPendingBridgeOperation(cwd, record, {
      isCurrent: current,
      prepare: async () => undefined,
      deliver(generation) {
        pending.dispatched = true;
        pending.generation = generation;
        deliver({ ...event, executorGeneration: generation });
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

/** 兼容旧名：接管/刷新前收尾等待中的时间轴调用（按账本状态，不再用 revision 变化推断执行与否）。 */
export async function reconcileTimelineCallsWithReceipts(cwd: string, sessionFile?: string, options: { takeover?: boolean } = {}) {
  if (options.takeover) return revokeTimelineExecutor(cwd, sessionFile);
  let reconciled = 0;
  for (const [callId, pending] of [...pendingCalls]) {
    if (pending.cwd !== cwd) continue;
    if (sessionFile && pending.sessionFile && pending.sessionFile !== sessionFile) continue;
    if (!pending.write) continue;
    let record: BridgeOperationRecord | undefined;
    try { record = await readBridgeOperation(cwd, callId); }
    catch (error) {
      // ACT: 账本损坏不能当成“没有回执”继续等待；按待核对结束本地等待者并上报。
      console.warn("[agent] 读取时间轴操作回执失败，按待核对结束等待：", error);
      pending.settle({ error: "时间轴操作账本损坏，无法确认是否已执行；已停止等待，请用 getTimeline 核对" });
      reconciled += 1;
      continue;
    }
    if (!record) continue;
    if (record.status === "completed") {
      // ACT: 走 onSettled 才能把执行端回传的 revision 写进令牌，否则后续写会报“前置未回传落盘版本”。
      pending.onSettled?.(record);
      const settled = applySettledResult(record);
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
export async function isTimelineCallPossiblyApplied(cwd: string, callId: string) {
  let record: BridgeOperationRecord | undefined;
  try { record = await readBridgeOperation(cwd, callId); }
  catch (error) {
    console.warn("[agent] 读取时间轴操作账本失败，按可能已执行处理：", error);
    return true;
  }
  if (!record) return false;
  return record.status === "dispatched" || record.status === "reconcileRequired" || record.corrupt === true;
}
