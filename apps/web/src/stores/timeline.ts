import { defineStore } from "pinia";
import { computed, ref, shallowRef, watch } from "vue";
import axios from "axios";
import { compensateTimelineGroups, timelineLaterGroupOverlap, emptyCanvasTimelineDocument, type CanvasTimelineDocument, type Timeline, type TimelineDiff, type TimelineEditCommand, type TimelineIssue } from "@easyvideogen/node-shared/timeline";
import useWorkspaceFiles, { type WorkspaceWriteAuthority } from "@/lib/workspaceFiles";
import { isWorkspaceConflict } from "@/lib/workspaceConflict";
import { TimelineSaveSignalState } from "./saveSignals";
// ACT: 单 JSON 工程的属性级合并复用共享实现，外部改动转差异/前置版本/独立撤销。
import { mergeProjectPatches as mergeProjectPatchesShared, type ProjectPatch } from "@easyvideogen/node-shared/projectJsonMerge";
// ACT: 改名等属性步的撤销/重做复用共享日志，跨会话回滚与人工后写保护在同一处判定。
import { applyRename, readValue, redoRename, undoRename, type JournalState } from "@easyvideogen/node-shared/undoJournal";
import {
  createEmptyTimeline,
  readCanvasTimelineProject,
  writeCanvasTimelineProject,
  writeTimelineMigrationBackup,
  type TimelineMigrationNotice,
  type TimelineReadStatus,
} from "@/pages/workspace/panels/timeline/timelineProject";
import { createTimelineAuthoritySession, type TimelineAuthoritySession, type TimelineAuthoritySnapshot, type TimelineAuthorityTransport } from "@/lib/timelineWriteAuthority";
import {
  consumeTimelinePreview,
  createTransactionId,
  timelinePreviewTtlMs,
  type TimelinePreviewConsumeFailure,
  type TimelineStagedPreview,
  type TimelineTransactionReceipt,
  type TimelineTransactionSource,
} from "@easyvideogen/node-shared/timeline";

const autoSaveDelay = 500;

export type TimelineSaveResult =
  | { status: "saved"; revision: string; snapshot: Timeline }
  | { status: "failed" | "unknown"; reason: string };

interface SaveObservation {
  directory: string;
  canvasPath: string;
  epoch: number;
  saved?: { revision: string; snapshot: Timeline };
}

/** Agent 视图层默认有效期；过期自动消失，避免旧高亮一直挂在面板上。 */
export const timelineAgentViewTtlMs = 8000;
/** 待复核建议只保留最近几条；服务端建议有独立 TTL，面板列表不需要长期堆积。 */
export const maxPendingTimelineSuggestions = 5;

/**
 * Agent/插件的只读视图：只描述“该看哪里”，不推进 draftRevision、不改选择与播放头。
 * createdAt/expiresAt 都在主进程时间轴上，面板据此渲染与过期。
 */
export interface AgentTimelineView {
  highlightClipIds: string[];
  highlightTrackIds: string[];
  focusRange?: { startTicks: number; endTicks: number };
  /** 把面板视口滚动/缩放到 focusRange（或高亮片段范围）；仍然只读，不改选择与播放头。 */
  reveal?: boolean;
  /** 仅显式要求定位播放头时出现（如撤证证据跳回镜头）；缺省时视图不改播放头。 */
  playheadTicks?: number;
  message?: string;
  createdAt: number;
  expiresAt: number;
}

/** 面板待复核的建议卡片数据；命令与差异都来自服务端建议信封与预览结果。 */
export interface PendingTimelineSuggestion {
  suggestionId: string;
  previewId?: string;
  title: string;
  summary?: string;
  commands: TimelineEditCommand[];
  diff?: TimelineDiff;
  warnings: string[];
  createdAt: number;
}

/**
 * 暂存预览的人工批准记录：与预览、候选散列、可信主体和代次绑定，提交时只消费一次。
 * ACT: 批准独立于预览记录，只能由人工确认动作写入；未批准或核对不符时不得消耗有效票。
 */
export type TimelinePreviewApproval = {
  previewId: string;
  principal?: string;
  candidateHash?: string;
  generation?: number;
  createdAt: number;
};

/**
 * 用户当前视图快照：Agent 读草稿时同时知道「用户在看哪、选中什么、能不能写」。
 * ACT: 由面板注册延迟读取器，播放头逐帧变化不产生 Store 写入；Agent 读取时才取一次当前值。
 */
export interface TimelineUiContext {
  selectedClipIds: string[];
  selectedTrackIds: string[];
  playheadTicks: number;
  viewport: { startTicks: number; endTicks: number; pxPerSecond: number };
  /** 本页面当前是否可写；不可写时 reason 说明只读/保存冲突/待核对，Agent 只展示不猜测。 */
  writeAuthority: { writable: boolean; reason?: string };
}


export interface CanvasTimelineEntrySummary {
  canvasPath: string;
  trackCount: number;
  clipCount: number;
}

function summarizeDocument(document: CanvasTimelineDocument): CanvasTimelineEntrySummary[] {
  return Object.entries(document.timelines).map(([canvasPath, value]) => {
    const tracks = value && typeof value === "object" && Array.isArray((value as { tracks?: unknown }).tracks)
      ? (value as { tracks: { clips?: unknown }[] }).tracks
      : [];
    return {
      canvasPath,
      trackCount: tracks.length,
      clipCount: tracks.reduce((total, track) => total + (Array.isArray(track?.clips) ? track.clips.length : 0), 0),
    };
  });
}

export const useTimelineStore = defineStore("timeline", () => {
  const directory = ref<string>();
  const canvasPath = ref<string>();
  const timeline = shallowRef<Timeline>(createEmptyTimeline());
  const status = ref<TimelineReadStatus>("missing");
  const issues = ref<TimelineIssue[]>([]);
  const loaded = ref(false);
  const saving = ref(false);
  const dirty = ref(false);
  // ACT: 草稿已保存与编辑待合并是两个独立信号，界面分别显示，不倒推对方的完成时间。
  const saveSignals = new TimelineSaveSignalState();
  const pendingMerge = ref(false);
  const saveError = ref("");
  const saveConflict = ref(false);
  // ACT: 写请求已发出但结果不明（可能已落盘）；在用户明确重新加载核对前拒绝任何后续写。
  const reconcileRequired = ref(false);
  const readOnly = ref(false);
  const canvasEntries = shallowRef<CanvasTimelineEntrySummary[]>([]);
  /**
   * ACT: Agent 视图层是瞬态只读提示：不进入草稿、不推进版本、不改变选择/播放头；
   * 新命令覆盖旧值并重置有效期，用户一操作即清空。
   */
  const agentView = shallowRef<AgentTimelineView>();
  let agentViewTimer = 0;
  /** 待复核建议列表（最新在后，最多 5 条）；接受/拒绝后由面板移除。 */
  const pendingSuggestions = shallowRef<PendingTimelineSuggestion[]>([]);
  // ACT: 视图快照用延迟读取器而不是逐帧写 Store：播放头每帧变化不产生额外分配，Agent 读取时才取一次。
  let uiContextProvider: (() => TimelineUiContext) | undefined;
  /** 时间轴面板是否已挂载；Agent 的视图/建议只能投到真正打开的面板。 */
  const panelVisible = ref(false);

  let hydrating = false;
  let writing = false;
  let saveTimer = 0;
  let saveQueue: Promise<unknown> = Promise.resolve();
  // ACT: force 重载会递增 saveEpoch；在途保存完成后发现 epoch 变了，就不再回写快照状态。
  let saveEpoch = 0;
  let loadRun = 0;
  type PendingOpen = { key: string; promise: Promise<Timeline>; controller: AbortController; users: number };
  let pendingOpen: PendingOpen | undefined;

  /** 共享读取不绑定单个调用方 signal；每个调用方只取消自己的等待。 */
  function waitForSharedRead<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      promise.then(
        value => { signal.removeEventListener("abort", abort); resolve(value); },
        error => { signal.removeEventListener("abort", abort); reject(error); },
      );
    });
  }
  let saveRevision = "";
  // ACT: 外部写入代数：Agent 批量/单条写入、撤销重做、重载都会替换同一份 timeline ref。
  // 面板手势开始时记下代数，结束后代数变了就不能用手势前快照覆盖文档，否则会吞掉手势期间的外部编辑。
  const revision = ref(0);
  /**
   * ACT: 草稿版本：手动、Agent、撤销、重载等每一笔正式编辑都推进，和磁盘 CAS 版本分开。
   * Agent 读取、预览、提交都带这个版本；版本变了旧预览必须作废，不能把旧结果套到新草稿上。
   */
  const draftRevision = ref(0);
  /** 最近一笔已落地编辑的回执；面板与桥接结果用它说明“这次改了什么”。 */
  const lastTransaction = shallowRef<TimelineTransactionReceipt>();
  /** 旧工程迁移提示：从哪个 schema 迁移、哪些正文被截断、原文备份路径。只提示一次。 */
  const migrationNotice = ref<TimelineMigrationNotice>();
  /**
   * ACT: 草稿会话：每个 Store 实例（每个窗口）独立；同一磁盘 revision 下不同窗口的草稿内容
   * 不能互相套用预览，切换到新加载/新画布时换新会话。
   */
  const draftSessionId = ref(crypto.randomUUID());
  /**
   * ACT: Agent 最近一次读取/写入确认过的草稿版本。
   * 导出前用它判断“Agent 看到的草稿是否还是当前草稿”：期间有人工编辑会失配并要求重新读取，
   * 只比较磁盘 revision 会把用户未保存的修改漏过去。
   */
  const agentDraftRevision = ref<number>();
  /** 事务 id → 它创建的那条历史快照标识；快照标识不随栈裁剪移位，撤销自己事务前按它定位。 */
  const transactionSnapshotIds = new Map<string, string>();
  /** 事务登记时的可信来源与会话；只有当前会话提交的 Agent 事务才允许被该会话撤销。 */
  type TransactionOwner = { source: TimelineTransactionSource; sessionFile?: string };
  const transactionOwners = new Map<string, TransactionOwner>();
  let stagedPreviews = new Map<string, TimelineStagedPreview>();
  let previewApprovals = new Map<string, TimelinePreviewApproval>();
  /** 暂存预览与人工批准的变更序号；面板据此刷新预览与批准状态。 */
  const previewVersion = ref(0);
  let pendingMigrationBackup: TimelineMigrationNotice | undefined;
  let document: CanvasTimelineDocument = emptyCanvasTimelineDocument();
  const history = shallowRef<Timeline[]>([]);
  /** 与 history 一一对应的快照标识；历史裁剪只丢旧项，保留下来的标识不变。 */
  const historySnapshotIds = shallowRef<string[]>([]);
  let historySnapshotSerial = 0;
  const historyIndex = ref(0);
  let pendingHistoryBefore: Timeline | undefined;
  let pendingHistoryTimer = 0;
  // ACT: 合并窗口内的多笔事务只留一条历史；先把事务记在这里，落定时再绑定到那一条快照。
  const pendingHistoryTransactions: string[] = [];
  let pendingHistoryLastReceipt: TimelineTransactionReceipt | undefined;

  function copyIssues(source: readonly TimelineIssue[]) {
    return source.map(issue => ({ ...issue }));
  }

  function nextHistorySnapshotId() {
    historySnapshotSerial += 1;
    return `hs${historySnapshotSerial}-${crypto.randomUUID()}`;
  }

  function resetHistory(next: Timeline) {
    window.clearTimeout(pendingHistoryTimer);
    pendingHistoryTimer = 0;
    pendingHistoryBefore = undefined;
    pendingHistoryTransactions.length = 0;
    history.value = [structuredClone(next)];
    historySnapshotIds.value = [nextHistorySnapshotId()];
    historyIndex.value = 0;
    transactionSnapshotIds.clear();
    transactionOwners.clear();
    pendingHistoryLastReceipt = undefined;
  }

  /** 按快照标识找当前历史下标；已被裁剪或替换的旧事务返回 -1，调用方按冲突处理。 */
  function historyIndexOfSnapshot(snapshotId: string) {
    return historySnapshotIds.value.indexOf(snapshotId);
  }

  /** 记录事务实际创建的历史快照标识；历史没增长（no-op 编辑）时不登记，撤销会明确失败。 */
  function rememberTransactionHistory(transactionId: string, snapshotId: string) {
    transactionSnapshotIds.set(transactionId, snapshotId);
    while (transactionSnapshotIds.size > 50) {
      const oldest = transactionSnapshotIds.keys().next().value;
      if (oldest === undefined) break;
      transactionSnapshotIds.delete(oldest);
    }
  }

  /** 登记事务归属；保留上限与快照表一致，避免无界增长。 */
  function rememberTransactionOwner(transactionId: string, source: TimelineTransactionSource, sessionFile?: string) {
    transactionOwners.set(transactionId, { source, ...(sessionFile ? { sessionFile } : {}) });
    while (transactionOwners.size > 100) {
      const oldest = transactionOwners.keys().next().value;
      if (oldest === undefined) break;
      transactionOwners.delete(oldest);
    }
  }

  function replaceCurrentHistory(next: Timeline) {
    if (!history.value.length) return;
    const entries = [...history.value];
    entries[historyIndex.value] = structuredClone(next);
    history.value = entries;
  }

  /**
   * ACT: 高频编辑字段的轻量变化探测：命中差异立即判定“真的改了”，省掉整轴结构比较；
   * 未命中差异不算“没改”，仍走完整结构比较，动画/样式/metadata 等字段不会漏判。
   */
  function hasFastTimelineChange(left: Timeline, right: Timeline): boolean {
    if (left.version !== right.version || left.id !== right.id || left.name !== right.name || left.timebase !== right.timebase) return true;
    if (left.fps.numerator !== right.fps.numerator || left.fps.denominator !== right.fps.denominator) return true;
    if (left.tracks.length !== right.tracks.length) return true;
    for (let trackIndex = 0; trackIndex < left.tracks.length; trackIndex += 1) {
      const leftTrack = left.tracks[trackIndex]!;
      const rightTrack = right.tracks[trackIndex]!;
      if (
        leftTrack.id !== rightTrack.id || leftTrack.kind !== rightTrack.kind || leftTrack.name !== rightTrack.name
        || leftTrack.muted !== rightTrack.muted || leftTrack.locked !== rightTrack.locked || leftTrack.hidden !== rightTrack.hidden
        || leftTrack.volume !== rightTrack.volume || leftTrack.opacity !== rightTrack.opacity
        || leftTrack.clips.length !== rightTrack.clips.length
      ) return true;
      for (let clipIndex = 0; clipIndex < leftTrack.clips.length; clipIndex += 1) {
        const leftClip = leftTrack.clips[clipIndex]!;
        const rightClip = rightTrack.clips[clipIndex]!;
        if (
          leftClip.id !== rightClip.id || leftClip.name !== rightClip.name || leftClip.text !== rightClip.text
          || leftClip.enabled !== rightClip.enabled || leftClip.volume !== rightClip.volume
          || leftClip.start.ticks !== rightClip.start.ticks || leftClip.duration.ticks !== rightClip.duration.ticks
          || leftClip.trimIn.ticks !== rightClip.trimIn.ticks || leftClip.trimOut.ticks !== rightClip.trimOut.ticks
        ) return true;
      }
    }
    return false;
  }

  /**
   * ACT: 判断“是否真的改过”用结构比较，避免整份 JSON.stringify 分配大字符串；
   * 纯数据逐字段比较，文本/动画/metadata 等所有字段都参与，undefined 字段按 JSON 语义视为不存在。
   */
  function sameTimelineContent(left: unknown, right: unknown): boolean {
    if (left === right) return true;
    if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
      return typeof left === "number" && typeof right === "number" && Number.isNaN(left) && Number.isNaN(right);
    }
    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
      for (let index = 0; index < left.length; index += 1) {
        if (!sameTimelineContent(left[index], right[index])) return false;
      }
      return true;
    }
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    const rightKeys = Object.keys(rightRecord);
    // ACT: 键数不同只可能由 JSON 语义下“不存在的 undefined 字段”造成，走逐键兜底；同键数直接快查。
    if (leftKeys.length !== rightKeys.length) {
      let extraInLeft = 0;
      for (const key of leftKeys) {
        if (leftRecord[key] === undefined) continue;
        if (rightRecord[key] === undefined) extraInLeft += 1;
        else if (!sameTimelineContent(leftRecord[key], rightRecord[key])) return false;
      }
      let extraInRight = 0;
      for (const key of rightKeys) {
        if (rightRecord[key] !== undefined && leftRecord[key] === undefined) extraInRight += 1;
      }
      return extraInLeft === 0 && extraInRight === 0;
    }
    for (const key of leftKeys) {
      const value = leftRecord[key];
      const other = rightRecord[key];
      if (value === other) continue;
      if (!sameTimelineContent(value, other)) return false;
    }
    return true;
  }

  /** 内容是否与快照一致：先做高频字段探测，探测不出差异时再做完整结构比较。 */
  function sameAsSnapshot(snapshot: Timeline, current: Timeline): boolean {
    if (hasFastTimelineChange(snapshot, current)) return false;
    return sameTimelineContent(snapshot, current);
  }

  /**
   * ACT: 历史栈保存提交时的快照引用（时间轴编辑都是不可变替换，读历史时再 clone），
   * 只在真正变化时入栈一条；上限 51 与一次 commit 一条不变。
   */
  function recordHistory(before: Timeline) {
    const current = timeline.value;
    const base = history.value[historyIndex.value];
    if (base === current || before === current) return undefined;
    // ACT: 栈顶通常就是编辑前快照（base === before），比一次即可判定同值编辑，不必再比第二遍。
    if (sameAsSnapshot(before, current)) return undefined;
    if (base && base !== before && sameAsSnapshot(base, current)) return undefined;
    const entries = history.value.slice(0, historyIndex.value + 1);
    entries.push(current);
    const snapshotId = nextHistorySnapshotId();
    history.value = entries.slice(-51);
    historySnapshotIds.value = historySnapshotIds.value.slice(0, historyIndex.value + 1).concat(snapshotId).slice(-51);
    historyIndex.value = history.value.length - 1;
    // ACT: 用快照标识判定是否新增历史，栈满裁剪后长度不变也能识别出这次编辑。
    return snapshotId;
  }

  function flushPendingHistory() {
    window.clearTimeout(pendingHistoryTimer);
    pendingHistoryTimer = 0;
    const before = pendingHistoryBefore;
    pendingHistoryBefore = undefined;
    const transactions = pendingHistoryTransactions.splice(0);
    const lastReceipt = pendingHistoryLastReceipt;
    pendingHistoryLastReceipt = undefined;
    if (!before) return;
    const snapshotId = recordHistory(before);
    // ACT: 合并历史只绑最后一笔合并事务；前面几笔仍可由非相交补偿逻辑处理。
    if (snapshotId && transactions.length) {
      const lastTransactionId = transactions.at(-1)!;
      rememberTransactionHistory(lastTransactionId, snapshotId);
      // ACT: 合并窗口结算后把最近事务刷新为这笔人工编辑，后续显式撤销 Agent 事务时不会再把它当栈顶。
      if (lastReceipt && lastReceipt.transactionId === lastTransactionId) lastTransaction.value = lastReceipt;
    }
  }

  function queueHistory(before: Timeline) {
    if (!pendingHistoryBefore) pendingHistoryBefore = before;
    window.clearTimeout(pendingHistoryTimer);
    pendingHistoryTimer = window.setTimeout(flushPendingHistory, 600);
  }

  function applyHistory(index: number) {
    guardWriteAuthority();
    const entry = history.value[index];
    if (!entry) return false;
    pendingHistoryBefore = undefined;
    window.clearTimeout(pendingHistoryTimer);
    pendingHistoryTimer = 0;
    timeline.value = structuredClone(entry);
    historyIndex.value = index;
    revision.value += 1;
    bumpDraftRevision();
    // 撤销/重做是新的编辑动作；之前的事务回执不再代表“最近一笔”，避免 Agent 撤销自己的旧事务时误判。
    lastTransaction.value = undefined;
    return true;
  }

  /** 每笔正式编辑推进草稿版本；磁盘 CAS 版本只在保存成功后推进。 */
  let mutationSerial = 0;
  function bumpDraftRevision() {
    draftRevision.value += 1;
    mutationSerial += 1;
    return draftRevision.value;
  }

  /** 写盘期间草稿是否已被别的编辑推进：同时看会话和编辑序号，避免同值版本或换画布后误判。 */
  function draftAdvancedSince(session: string, serial: number) {
    return draftSessionId.value !== session || mutationSerial !== serial;
  }

  function buildReceipt(
    source: TimelineTransactionSource,
    beforeDraft: number,
    affected: { clipIds?: readonly string[]; trackIds?: readonly string[] } = {},
    documentRevision?: string,
    identity: { transactionId?: string; afterDraftRevision?: number; superseded?: boolean; supersededByDraftRevision?: number; canvasPath?: string } = {},
  ): TimelineTransactionReceipt {
    return {
      transactionId: identity.transactionId ?? createTransactionId(source),
      canvasPath: identity.canvasPath ?? canvasPath.value ?? "",
      source,
      beforeDraftRevision: beforeDraft,
      afterDraftRevision: identity.afterDraftRevision ?? draftRevision.value,
      ...(documentRevision ? { documentRevision } : {}),
      affectedClipIds: [...(affected.clipIds ?? [])],
      affectedTrackIds: [...(affected.trackIds ?? [])],
      ...(identity.superseded ? { superseded: true } : {}),
      ...(identity.superseded && identity.supersededByDraftRevision !== undefined ? { supersededByDraftRevision: identity.supersededByDraftRevision } : {}),
    };
  }

  /**
   * 手动编辑的唯一提交入口：手势、检查器、快捷键、导入都走这里。
   * 只改内存草稿、推进草稿版本并记一条历史；磁盘保存仍由自动保存链完成。
   */
  function commitDraftEdit(
    next: Timeline,
    before: Timeline,
    options: { coalesce?: boolean; source?: TimelineTransactionSource; affectedClipIds?: readonly string[]; affectedTrackIds?: readonly string[] } = {},
  ) {
    guardManualEdit();
    guardWriteAuthority();
    const beforeDraft = draftRevision.value;
    // ACT: 非合并写必须在赋值前结清合并窗口，否则合并历史会拿 next 当“改动前”，把两步并成一步。
    if (!options.coalesce) flushPendingHistory();
    timeline.value = next;
    bumpDraftRevision();
    const receipt = buildReceipt(options.source ?? "manual", beforeDraft, {
      clipIds: options.affectedClipIds,
      trackIds: options.affectedTrackIds,
    });
    // ACT: 手动提交入口的来源固定登记为人工，不能借 options.source 冒充 Agent 事务。
    rememberTransactionOwner(receipt.transactionId, "manual");
    if (options.coalesce) {
      // ACT: 合并写只排一个 600ms 历史窗口；持久化（500ms 自动保存）不推进、不改写这条未结算历史。
      pendingHistoryTransactions.push(receipt.transactionId);
      pendingHistoryLastReceipt = receipt;
      queueHistory(before);
      return receipt;
    }
    const snapshotId = recordHistory(before);
    // ACT: 内容没变时不登记事务历史，避免 Agent 拿一个空事务去撤销上一笔真实编辑。
    if (snapshotId) {
      rememberTransactionHistory(receipt.transactionId, snapshotId);
      lastTransaction.value = receipt;
    }
    return receipt;
  }

  /** 不新增撤销项的草稿更新（例如插入后回填源时长）；仍推进草稿版本，避免旧预览被误用。 */
  function updateDraftWithoutHistory(next: Timeline) {
    guardManualEdit();
    guardWriteAuthority();
    timeline.value = next;
    bumpDraftRevision();
    replaceCurrentHistory(next);
    lastTransaction.value = undefined;
  }

  function evictStagedPreviews() {
    const now = Date.now();
    for (const [id, preview] of stagedPreviews) {
      if (now - preview.createdAt > timelinePreviewTtlMs) stagedPreviews.delete(id);
    }
    while (stagedPreviews.size > 8) {
      const oldest = stagedPreviews.keys().next().value;
      if (oldest === undefined) break;
      stagedPreviews.delete(oldest);
    }
    // ACT: 预览失效或被挤出后，对应的人工批准一并作废，不能给不存在的票留批准。
    for (const id of previewApprovals.keys()) {
      if (!stagedPreviews.has(id)) previewApprovals.delete(id);
    }
  }

  function touchPreviews() {
    previewVersion.value += 1;
  }

  /** 暂存一份已算好的预览结果；提交时按 id 取回，不在提交阶段重新解释命令。 */
  function stagePreview(preview: TimelineStagedPreview) {
    evictStagedPreviews();
    stagedPreviews.set(preview.id, preview);
    touchPreviews();
    return preview.id;
  }

  function clearStagedPreviews() {
    const hadEntries = stagedPreviews.size > 0 || previewApprovals.size > 0;
    stagedPreviews = new Map();
    previewApprovals = new Map();
    if (hadEntries) touchPreviews();
  }

  /** 当前仍有效的暂存预览（只读视图），供面板展示预览与人工批准入口；不改动预览与批准状态。 */
  function listStagedPreviews() {
    const now = Date.now();
    return [...stagedPreviews.values()].filter(preview => now - preview.createdAt <= timelinePreviewTtlMs);
  }

  /**
   * ACT: 清掉瞬态 Agent 视图；用户 pointerdown/按键/选择/播放都调用这里。
   * 不碰 selection/playhead，也不推进任何版本。
   */
  function clearAgentView() {
    window.clearTimeout(agentViewTimer);
    agentViewTimer = 0;
    if (agentView.value) agentView.value = undefined;
  }

  /** 覆盖式登记 Agent 视图：旧视图连同其 TTL 定时器一起作废，新命令从登记时刻重新计时。 */
  function stageAgentView(view: Omit<AgentTimelineView, "createdAt" | "expiresAt">, options: { ttlMs?: number } = {}) {
    const ttlMs = options.ttlMs ?? timelineAgentViewTtlMs;
    const createdAt = Date.now();
    clearAgentView();
    const staged: AgentTimelineView = { ...view, createdAt, expiresAt: createdAt + ttlMs };
    agentView.value = staged;
    agentViewTimer = window.setTimeout(() => {
      // ACT: 只清理自己登记的那一份；期间若有新视图覆盖，旧定时器不能把新视图清掉。
      if (agentView.value === staged) agentView.value = undefined;
      agentViewTimer = 0;
    }, ttlMs);
    return staged;
  }

  /** 登记一条待复核建议；同 suggestionId 视为同一份建议更新，超出上限丢弃最旧的。 */
  function stageSuggestion(input: Omit<PendingTimelineSuggestion, "createdAt">) {
    const item: PendingTimelineSuggestion = { ...input, createdAt: Date.now() };
    pendingSuggestions.value = [
      ...pendingSuggestions.value.filter(entry => entry.suggestionId !== item.suggestionId),
      item,
    ].slice(-maxPendingTimelineSuggestions);
    return item;
  }

  function removeSuggestion(suggestionId: string) {
    pendingSuggestions.value = pendingSuggestions.value.filter(entry => entry.suggestionId !== suggestionId);
  }

  function clearSuggestions() {
    pendingSuggestions.value = [];
  }

  /** 取出并作废暂存预览；画布或草稿版本不匹配时返回明确原因。 */
  function takeStagedPreview(
    previewId: string,
    targetCanvasPath: string,
    executor?: { opId?: string; generation?: number },
    approval?: { principal?: string; candidateHash?: string },
  ): { ok: true; preview: TimelineStagedPreview } | { ok: false; code: TimelinePreviewConsumeFailure; message: string } {
    const staged = stagedPreviews.get(previewId);
    if (staged) {
      stagedPreviews.delete(previewId);
      touchPreviews();
    }
    return consumeTimelinePreview(staged, {
      canvasPath: targetCanvasPath,
      draftRevision: draftRevision.value,
      draftSessionId: draftSessionId.value,
      ...(executor ? { executor } : {}),
      ...(approval?.principal !== undefined ? { principal: approval.principal } : {}),
      ...(approval?.candidateHash !== undefined ? { candidateHash: approval.candidateHash } : {}),
    });
  }

  /**
   * 人工批准一份暂存预览：独立于预览记录，绑定预览、候选散列、主体与代次。
   * ACT: 只有当前暂存预览仍有效且散列一致才写入批准，不为过期或被替换的票批票。
   */
  function approveStagedPreview(
    previewId: string,
    input: { candidateHash?: string; generation?: number } = {},
  ): { ok: true; approval: TimelinePreviewApproval } | { ok: false; code: "missing" | "expired" | "candidate-changed" | "executor-mismatch"; message: string } {
    evictStagedPreviews();
    const staged = stagedPreviews.get(previewId);
    if (!staged) {
      touchPreviews();
      return { ok: false, code: "missing", message: "预览不存在或已失效，请重新预览后再批准" };
    }
    if (Date.now() - staged.createdAt > timelinePreviewTtlMs) return { ok: false, code: "expired", message: "预览已过期，请重新预览后再批准" };
    if (staged.candidateHash && input.candidateHash !== undefined && staged.candidateHash !== input.candidateHash) {
      return { ok: false, code: "candidate-changed", message: "批准对应的预览结果已变化，请重新预览后再批准" };
    }
    const expectedGeneration = staged.executor?.generation;
    if (expectedGeneration !== undefined && input.generation !== undefined && expectedGeneration !== input.generation) {
      return { ok: false, code: "executor-mismatch", message: "批准来自另一个编辑会话，请重新预览后再批准" };
    }
    const generation = input.generation ?? expectedGeneration;
    const approval: TimelinePreviewApproval = {
      previewId,
      ...(staged.principal ? { principal: staged.principal } : {}),
      ...(staged.candidateHash ? { candidateHash: staged.candidateHash } : {}),
      ...(generation !== undefined ? { generation } : {}),
      createdAt: Date.now(),
    };
    previewApprovals.set(previewId, approval);
    touchPreviews();
    return { ok: true, approval };
  }

  /** 撤回尚未消费的人工批准；预览保留，可重新批准。 */
  function revokeStagedPreviewApproval(previewId: string) {
    const removed = previewApprovals.delete(previewId);
    if (removed) touchPreviews();
    return removed;
  }

  /** 取消一份尚未提交的暂存预览并撤回人工批准；不写盘、不推进草稿版本。 */
  function discardStagedPreview(previewId: string) {
    const hadPreview = stagedPreviews.delete(previewId);
    const hadApproval = previewApprovals.delete(previewId);
    if (hadPreview || hadApproval) touchPreviews();
    return hadPreview || hadApproval;
  }

  /** 只读查看当前预览的人工批准记录，供界面显示批准状态。 */
  function stagedPreviewApproval(previewId: string) {
    return previewApprovals.get(previewId);
  }

  /**
   * 取出并消费人工批准过的暂存预览：批准、预览、散列、主体与代次全部匹配才删除记录。
   * ACT: 未批准或核对失败时不消耗有效票，原预览与批准保留，修正主体/参数后可继续提交。
   */
  function takeApprovedStagedPreview(
    previewId: string,
    targetCanvasPath: string,
    executor: { opId?: string; generation?: number } | undefined,
    request: { principal: string; candidateHash?: string; generation?: number },
  ): { ok: true; preview: TimelineStagedPreview } | { ok: false; code: string; message: string } {
    const approval = previewApprovals.get(previewId);
    if (!approval) return { ok: false, code: "approval-missing", message: "导演入轨需要人工批准这份预览后才能提交，请先确认批准" };
    const staged = stagedPreviews.get(previewId);
    if (!staged) return { ok: false, code: "missing", message: "预览不存在或已提交过，请重新预览后再提交" };
    if (approval.principal !== undefined && approval.principal !== request.principal) {
      return { ok: false, code: "principal-mismatch", message: "批准来自另一个操作者或权限代次，请在本窗口重新预览并批准后再提交" };
    }
    if (staged.principal && staged.principal !== request.principal) {
      return { ok: false, code: "principal-mismatch", message: "预览来自另一个操作者，请在本窗口重新预览后再提交" };
    }
    const approvedHash = approval.candidateHash ?? staged.candidateHash;
    if (request.candidateHash !== undefined && approvedHash !== undefined && request.candidateHash !== approvedHash) {
      return { ok: false, code: "candidate-changed", message: "提交结果与批准结果不一致，请重新预览并批准后再提交" };
    }
    const requestGeneration = request.generation ?? executor?.generation;
    if (approval.generation !== undefined && requestGeneration !== approval.generation) {
      return { ok: false, code: "executor-mismatch", message: "批准来自另一个编辑会话或接管代次，请重新预览并批准后再提交" };
    }
    const consumed = consumeTimelinePreview(staged, {
      canvasPath: targetCanvasPath,
      draftRevision: draftRevision.value,
      draftSessionId: draftSessionId.value,
      ...(executor ? { executor } : {}),
      principal: request.principal,
      candidateHash: request.candidateHash ?? approvedHash,
    });
    if (!consumed.ok) return { ok: false, code: consumed.code, message: consumed.message };
    previewApprovals.delete(previewId);
    stagedPreviews.delete(previewId);
    touchPreviews();
    return { ok: true, preview: consumed.preview };
  }

  /** Agent 已同步到指定草稿版本；导出据此判断期间有没有人工编辑，不能无条件标记“当前版本”。 */
  function markAgentSynced(expectedRevision = draftRevision.value) {
    agentDraftRevision.value = expectedRevision;
  }

  function isAgentSynced() {
    return agentDraftRevision.value !== undefined && agentDraftRevision.value === draftRevision.value;
  }

  // ACT: 手动编辑与 Agent 写共用同一套写前状态：只读/保存冲突/待核对都必须禁写，不能只靠界面提示。
  const canEdit = computed(() => loaded.value && !readOnly.value && !saveConflict.value && !reconcileRequired.value);

  /**
   * ACT: 画布级写权威：多窗口打开同一份时间轴时，只有持租约的窗口能改草稿，其他窗口只读跟随。
   * 这是写守卫的一层，和 canEdit 的只读/冲突/待核对并列，不能互相替代。
   */
  const writeAuthority = ref<TimelineAuthoritySnapshot>({ isOwner: true, ownerId: "", followers: 0, expiresAt: 0 });
  const authorityActive = ref(false);
  const followOnly = computed(() => authorityActive.value && !writeAuthority.value.isOwner);
  let authoritySession: TimelineAuthoritySession | undefined;
  let authorityScope: { directory: string; canvasPath: string } | undefined;

  function syncAuthoritySnapshot(snapshot: TimelineAuthoritySnapshot) {
    writeAuthority.value = snapshot;
  }

  /** 同一画布重复挂载/读取只续约；换画布时释放旧租约再认领新画布。 */
  function ensureWriteAuthority(target: string, targetCanvas: string) {
    if (authoritySession && authorityScope?.directory === target && authorityScope.canvasPath === targetCanvas) return;
    authoritySession?.dispose();
    authorityScope = { directory: target, canvasPath: targetCanvas };
    authoritySession = createTimelineAuthoritySession({ directory: target, canvasPath: targetCanvas, onChange: syncAuthoritySnapshot });
    // ACT: 环境没有跨窗口通道时不启用写守卫，避免把唯一的窗口误判成只读跟随。
    authorityActive.value = authoritySession.available;
    writeAuthority.value = authoritySession.claim();
  }

  /** 认领写权；已有会话时只有本窗口仍是写权威才续约，避免跟随窗口静默抢走别人的编辑权。 */
  function acquireWriteAuthority(options: { transport?: TimelineAuthorityTransport; heartbeatMs?: number } = {}) {
    const target = directory.value;
    const targetCanvas = canvasPath.value;
    if (!target || !targetCanvas) return false;
    if (authoritySession && authorityScope?.directory === target && authorityScope.canvasPath === targetCanvas) {
      if (writeAuthority.value.isOwner) syncAuthoritySnapshot(authoritySession.claim());
      return writeAuthority.value.isOwner;
    }
    authoritySession?.dispose();
    authorityScope = { directory: target, canvasPath: targetCanvas };
    authoritySession = createTimelineAuthoritySession({
      directory: target,
      canvasPath: targetCanvas,
      ...(options.transport ? { transport: options.transport } : {}),
      ...(options.heartbeatMs ? { heartbeatMs: options.heartbeatMs } : {}),
      onChange: syncAuthoritySnapshot,
    });
    authorityActive.value = authoritySession.available;
    writeAuthority.value = authoritySession.claim();
    return writeAuthority.value.isOwner;
  }

  /** 强制接管：代次 +1，另一个窗口收到后立即转为只读跟随。 */
  function takeOverWriteAuthority() {
    if (!authoritySession) return false;
    writeAuthority.value = authoritySession.takeover();
    return writeAuthority.value.isOwner;
  }

  /** 面板卸载释放租约，其他窗口不必等租约过期即可认领。 */
  function releaseWriteAuthority() {
    authoritySession?.dispose();
    authoritySession = undefined;
    authorityScope = undefined;
    authorityActive.value = false;
    writeAuthority.value = { isOwner: true, ownerId: "", followers: 0, expiresAt: 0 };
  }

  /** 写守卫：非写权威窗口不能改草稿，否则 Agent 或自动保存会把编辑落到别人已接管的旧草稿上。 */
  function guardWriteAuthority() {
    if (!authorityActive.value || writeAuthority.value.isOwner) return;
    throw Object.assign(new Error("当前窗口不是此画布的写权威，请先接管编辑"), { code: "TIMELINE_WRITE_AUTHORITY_REQUIRED" });
  }

  function guardManualEdit() {
    // ACT: 载入前提交必须先明确拒绝；否则原来按三个错误标志判断会把“未载入”落到不可达的兜底文案。
    if (loaded.value && !readOnly.value && !saveConflict.value && !reconcileRequired.value) return;
    const message = reconcileRequired.value
      ? saveError.value || "时间轴保存结果不明，请重新载入核对后再编辑"
      : saveConflict.value
      ? saveError.value || "时间轴存在保存冲突，请先重新载入核对后再编辑"
      : readOnly.value
      ? "时间轴文件版本与当前契约不兼容，已只读打开，不能编辑；请另存副本或重新载入"
      : "时间轴尚未载入，不能编辑";
    throw Object.assign(new Error(message), { code: "TIMELINE_EDIT_BLOCKED" });
  }

  /** 面板挂载时注册视图读取器；返回注销函数，KeepAlive 缓存/卸载都不会留下过期视图。 */
  function registerUiContextProvider(provider: () => TimelineUiContext) {
    uiContextProvider = provider;
    return () => {
      if (uiContextProvider === provider) uiContextProvider = undefined;
    };
  }

  /** 当前用户视图；面板未挂载时返回 undefined，Agent 据此区分「没有界面」与「界面在（0,0）」。 */
  function currentUiContext(): TimelineUiContext | undefined {
    return uiContextProvider?.();
  }

  /** 草稿读取：Agent 通过桥接命令拿到与面板完全相同的内容和草稿版本。 */
  function getTimelineState() {
    return {
      canvasPath: canvasPath.value ?? "",
      timeline: timeline.value,
      draftRevision: draftRevision.value,
      documentRevision: saveRevision,
      dirty: dirty.value,
      readOnly: readOnly.value,
      status: status.value,
      loaded: loaded.value,
      followOnly: followOnly.value,
      writeAuthority: { ...writeAuthority.value },
      agentSynced: isAgentSynced(),
      history: { index: historyIndex.value, length: history.value.length },
      ...(currentUiContext() ? { uiContext: currentUiContext() } : {}),
      ...(lastTransaction.value ? { lastTransaction: lastTransaction.value } : {}),
    };
  }

  /**
   * Agent 撤销/重做：先结清待写草稿，再改内存并等待本次写盘返回 revision。
   * 写前拒绝时回滚内存与历史；结果不明时保留编辑并阻断后续写，和普通 apply 一致。
   */
  async function stepHistoryPersisted(direction: -1 | 1, authority?: WorkspaceWriteAuthority) {
    guardWriteAuthority();
    guardTimelineWritable(authority);
    flushPendingHistory();
    const indexBeforeWait = historyIndex.value;
    const targetIndex = indexBeforeWait + direction;
    if (targetIndex < 0 || targetIndex >= history.value.length) {
      throw Object.assign(new Error(direction < 0 ? "没有可撤销的编辑" : "没有可重做的编辑"), { code: "TIMELINE_HISTORY_EMPTY" });
    }
    // ACT: 等待旧草稿保存前冻结会话、画布、编辑序号与目标快照；等待期间任一项变化都说明撤销目标已过期，禁止复写。
    const sessionBeforeWait = draftSessionId.value;
    const canvasBeforeWait = canvasPath.value ?? "";
    const serialBeforeWait = mutationSerial;
    const targetSnapshotBeforeWait = history.value[targetIndex];
    if (authority && dirty.value) await flushSave();
    if (authority) guardTimelineWritable(authority);
    guardWriteAuthority();
    if (
      draftSessionId.value !== sessionBeforeWait
      || (canvasPath.value ?? "") !== canvasBeforeWait
      || mutationSerial !== serialBeforeWait
      || historyIndex.value !== indexBeforeWait
      || history.value[targetIndex] !== targetSnapshotBeforeWait
    ) {
      throw Object.assign(new Error("等待保存期间已有新的编辑，本次撤销/重做未执行；请重新读取当前时间轴后再试"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
      });
    }
    const previousIndex = historyIndex.value;
    const previousTimeline = timeline.value;
    const previousDraft = draftRevision.value;
    const previousRevision = revision.value;
    const previousLastTransaction = lastTransaction.value;
    const previousDirty = dirty.value;
    const previousSaveError = saveError.value;
    const previousSaveConflict = saveConflict.value;
    const beforeDraft = draftRevision.value;
    // ACT: 撤销/重做也按事务绑定写前会话与序号；写盘期间出现新编辑时不能把回执冒充最近一笔。
    const transactionId = createTransactionId(direction < 0 ? "undo" : "redo");
    const canvasAtWrite = canvasPath.value ?? "";
    const sessionAtWrite = draftSessionId.value;
    rememberTransactionOwner(transactionId, direction < 0 ? "undo" : "redo", authority?.sessionFile);
    applyHistory(targetIndex);
    dirty.value = true;
    const draftRevisionAtWrite = draftRevision.value;
    const serialAtWrite = mutationSerial;
    try {
      const written = await queueSave(authority);
      const superseded = draftAdvancedSince(sessionAtWrite, serialAtWrite);
      const receipt = buildReceipt(direction < 0 ? "undo" : "redo", beforeDraft, {}, written ?? saveRevision, {
        transactionId,
        afterDraftRevision: draftRevisionAtWrite,
        canvasPath: canvasAtWrite,
        ...(superseded ? { superseded: true, supersededByDraftRevision: draftRevision.value } : {}),
      });
      if (!superseded) lastTransaction.value = receipt;
      return { revision: written ?? saveRevision, receipt };
    } catch (error) {
      window.clearTimeout(saveTimer);
      saveTimer = 0;
      const kind = classifyApplyWriteFailure(error);
      const superseded = draftAdvancedSince(sessionAtWrite, serialAtWrite);
      if (kind === "rejected") {
        if (superseded) {
          // ACT: 期间已有新编辑：回滚会冲掉人工内容，保留现场并进入待核对。
          reconcileRequired.value = true;
          dirty.value = true;
          saveError.value = "时间轴写入与人工编辑交错，本次撤销/重做未落盘；请重新载入核对后再编辑";
        } else {
          hydrating = true;
          timeline.value = previousTimeline;
          hydrating = false;
          historyIndex.value = previousIndex;
          // ACT: 回滚内容但不回退版本号，避免旧预览/旧回执在版本 ABA 后重新被当成同一基线。
          draftRevision.value = Math.max(draftRevision.value, previousDraft);
          revision.value = Math.max(revision.value, previousRevision);
          lastTransaction.value = previousLastTransaction;
          dirty.value = previousDirty;
          saveError.value = previousSaveError;
          saveConflict.value = previousSaveConflict;
        }
      } else if (kind === "unconfirmed") {
        // 结果不明：保留内存状态，但在明确重新加载前拒绝任何写。
        reconcileRequired.value = true;
        saveError.value = "时间轴保存结果不明，请重新加载核对后再编辑";
      }
      // failed：保持 persist 已写入的冲突语义（saveConflict/saveError），不再误报“结果不明”。
      throw error;
    }
  }

  function scheduleSave() {
    // ACT: 每次排期都算一次新编辑：草稿已保存立即变为 false，待合并进入窗口。
    pendingMerge.value = saveSignals.markEdit().pendingMerge;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = 0;
      void flushSave().catch(() => {});
    }, autoSaveDelay);
  }

  /** ACT: 写前本地拒绝统一带码；回执行据此区分“未执行”与“已发出待核对”。 */
  function bridgeWriteRejected(message: string) {
    return Object.assign(new Error(message), { code: "BRIDGE_WRITE_REJECTED" });
  }

  /** ACT: 载入/只读/保存冲突是写前硬性守卫；带桥接身份时必须以错误收口，不能静默返回旧 revision。 */
  function guardTimelineWritable(authority?: WorkspaceWriteAuthority) {
    if (!reconcileRequired.value && !saveConflict.value && !readOnly.value && loaded.value) return;
    const message = reconcileRequired.value
      ? saveError.value || "时间轴保存结果不明，请重新加载核对后再编辑"
      : saveConflict.value
      ? saveError.value || "时间轴存在保存冲突，请重新加载后再试"
      : readOnly.value
      ? "时间轴文件版本与当前契约不兼容，已只读打开，请先另存副本"
      : "时间轴尚未载入，请重新载入后再保存";
    if (authority) throw bridgeWriteRejected(message);
    throw new Error(message);
  }

  /**
   * ACT: 失败分类决定内存编辑的去留：
   * rejected=写前明确拒绝（确定未落盘，回滚编辑，避免被后续无身份自动保存写盘）；
   * unconfirmed=请求已发出但结果不明（保留编辑但阻断后续写）；failed=并发冲突类失败，保持既有 saveConflict 处理。
   */
  function classifyApplyWriteFailure(error: unknown): "rejected" | "unconfirmed" | "failed" {
    const code = (error as { code?: string } | undefined)?.code;
    if (code === "BRIDGE_WRITE_REJECTED") return "rejected";
    if (code === "BRIDGE_WRITE_UNKNOWN") return "unconfirmed";
    if (axios.isAxiosError(error)) {
      if (!error.response || error.response.status >= 500) return "unconfirmed";
      return isWorkspaceConflict(error) ? "failed" : "rejected";
    }
    // 本地写前校验（只读、参数、版本比较等）不产生副作用。
    return "rejected";
  }

  /** 第一次写回迁移后的旧工程前先备份原文；失败时不写新格式，避免旧正文只存在于内存。 */
  async function backupMigrationSource(target: string) {
    const pending = pendingMigrationBackup;
    if (!pending) return;
    const backupPath = await writeTimelineMigrationBackup(useWorkspaceFiles(target), pending);
    pendingMigrationBackup = undefined;
    migrationNotice.value = { ...pending, backupPath };
  }

  async function persist(authority?: WorkspaceWriteAuthority, observation?: SaveObservation): Promise<string | undefined> {
    // ACT: 防写早退对桥接身份写必须抛错；草稿与失败状态保持不动，回执按“未执行”上报。
    if (reconcileRequired.value || saveConflict.value || readOnly.value || !loaded.value || !dirty.value || !directory.value || !canvasPath.value) {
      if (authority) throw bridgeWriteRejected(
        reconcileRequired.value ? saveError.value || "时间轴保存结果不明，请重新加载核对后再编辑"
        : saveConflict.value ? saveError.value || "时间轴存在保存冲突，本次写未落盘"
        : readOnly.value ? "时间轴文件版本与当前契约不兼容，已只读打开，不能修改"
        : !loaded.value ? "时间轴尚未载入，请重新载入后再保存"
        : !dirty.value ? "时间轴没有待保存的修改，本次写未落盘"
        : "请先打开画布",
      );
      return;
    }
    const target = directory.value;
    const targetCanvas = canvasPath.value;
    // ACT: 迁移备份必须在写入新格式之前完成；失败时本次保存直接抛错，不留下不可恢复的旧工程。
    // 自动保存链会吞掉异常，这里同时写入 saveError，让面板明确显示“旧工程备份失败，本次未保存”。
    try {
      await backupMigrationSource(target);
    } catch (error) {
      saveError.value = error instanceof Error ? error.message : "旧工程备份失败，本次未保存";
      throw error;
    }
    const snapshot = timeline.value;
    const targetDocument = document;
    const epoch = saveEpoch;
    saving.value = true;
    writing = true;
    try {
      const saved = await writeCanvasTimelineProject(useWorkspaceFiles(target), targetDocument, targetCanvas, snapshot, saveRevision, authority);
      if (!saved.revision) throw Object.assign(new Error("保存未返回有效回执，请重新载入核对"), { code: "BRIDGE_WRITE_UNKNOWN" });
      if (observation) observation.saved = { revision: saved.revision, snapshot: saved.timeline };
      // ACT: 这次保存已经被 force 重载作废；磁盘写入无法撤回，但不能再把旧快照的 revision/document 回写到新状态。
      if (epoch !== saveEpoch) return saved.revision;
      if (directory.value !== target || canvasPath.value !== targetCanvas) return saved.revision;
      saveRevision = saved.revision;
      document = saved.document;
      canvasEntries.value = summarizeDocument(saved.document);
      if (timeline.value === snapshot) {
        hydrating = true;
        timeline.value = saved.timeline;
        hydrating = false;
        dirty.value = false;
        pendingMerge.value = saveSignals.markSaved().pendingMerge;
      } else {
        scheduleSave();
      }
      status.value = "loaded";
      issues.value = [];
      saveError.value = "";
      saveConflict.value = false;
      // ACT: 返回本次写接口的 revision，回执禁止使用保存前/后的其它版本。
      return saveRevision;
    } catch (error) {
      if (directory.value === target && canvasPath.value === targetCanvas) {
        saveError.value = error instanceof Error ? error.message : "时间轴保存失败";
        saveConflict.value = isWorkspaceConflict(error);
        // ACT: 写请求可能已落盘时，自动保存也必须停下，不能以重试覆盖不确定的磁盘版本。
        if (classifyApplyWriteFailure(error) === "unconfirmed") {
          window.clearTimeout(saveTimer);
          saveTimer = 0;
          reconcileRequired.value = true;
        }
      }
      throw error;
    } finally {
      writing = false;
      saving.value = false;
    }
  }

  /** ACT: 串行排队一次写；apply 需要本次写接口返回的 revision，flushSave 对外仍保持 Promise<void>。 */
  function queueSave(authority?: WorkspaceWriteAuthority, observation?: SaveObservation) {
    window.clearTimeout(saveTimer);
    saveTimer = 0;
    const run = saveQueue.then(() => {
      if (observation) {
        if (directory.value !== observation.directory || canvasPath.value !== observation.canvasPath || saveEpoch !== observation.epoch) {
          throw new Error("当前画布已变化或重新载入，本次保存未执行");
        }
        guardTimelineWritable();
        // ACT: 排队期间前一笔自动保存可能已清除 dirty；显式保存仍需取得自己的实际回执。
        dirty.value = true;
      }
      return persist(authority, observation);
    });
    saveQueue = run.catch(() => {});
    return run;
  }

  async function flushSave(authority?: WorkspaceWriteAuthority): Promise<void> {
    guardWriteAuthority();
    if (reconcileRequired.value) {
      // ACT: 上一次写可能已落盘但无法确认；用户明确重新加载核对前拒绝任何写，避免用不确定内容覆盖磁盘。
      const message = saveError.value || "时间轴保存结果不明，请重新加载核对后再编辑";
      if (authority) throw bridgeWriteRejected(message);
      throw new Error(message);
    }
    if (saveConflict.value) {
      // ACT: 带桥接身份的保存不能以旧错误静默结束；抛带码错误让回执按未执行结算。
      if (authority) throw bridgeWriteRejected(saveError.value || "时间轴存在保存冲突，本次写未落盘");
      throw new Error(saveError.value);
    }
    await queueSave(authority);
  }

  async function save() {
    if (!directory.value || !canvasPath.value) throw new Error("请先打开画布");
    if (!loaded.value) throw new Error("时间轴尚未载入，请重新载入后再保存");
    if (readOnly.value) throw new Error("时间轴文件版本与当前契约不兼容，已只读打开，请先另存副本");
    dirty.value = true;
    return flushSave();
  }

  /** ACT: 编排先提交一次内存和历史；保存失败保留草稿，重试只经过同一保存队列。 */
  async function saveWithResult(): Promise<TimelineSaveResult> {
    if (reconcileRequired.value) return { status: "unknown", reason: saveError.value || "请重新载入核对" };
    const observation: SaveObservation = { directory: directory.value ?? "", canvasPath: canvasPath.value ?? "", epoch: saveEpoch };
    try {
      guardWriteAuthority();
      guardTimelineWritable();
      if (!observation.directory || !observation.canvasPath) throw new Error("请先打开画布");
      dirty.value = true;
      await queueSave(undefined, observation);
      if (!observation.saved) throw new Error(saveError.value || "本次保存未执行");
      return { status: "saved", ...observation.saved };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "时间轴保存失败";
      return { status: reconcileRequired.value || classifyApplyWriteFailure(error) === "unconfirmed" ? "unknown" : "failed", reason };
    }
  }

  async function openTimeline(target: string, targetCanvas: string, signal?: AbortSignal, force = false) {
    if (!force && directory.value === target && canvasPath.value === targetCanvas && loaded.value) return timeline.value;
    const run = ++loadRun;
    // ACT: 切换/强制读取前先结清旧合并历史；Store 持有历史，面板是否挂载不影响撤销边界。
    flushPendingHistory();
    // ACT: 切换画布前必须先落盘；保存失败时中止切换，保留原画布与冲突状态，不能吞掉未保存修改。
    // ACT: force 是用户明确选择丢弃本地修改重新读盘，此时不能再走 flushSave——保存冲突会让
    // “重新加载”以同一个冲突失败，形成无法退出的死锁。
    // ACT: 但 force 必须先作废本代保存并等待在途写入落定；否则旧保存可能在重载读盘之后写盘，
    // 造成磁盘保留旧编辑、界面显示重载内容的静默分叉。
    if (force) {
      saveEpoch++;
      window.clearTimeout(saveTimer);
      saveTimer = 0;
      await saveQueue.catch(() => {});
      signal?.throwIfAborted();
    } else if (directory.value && (directory.value !== target || canvasPath.value !== targetCanvas)) await flushSave();
    signal?.throwIfAborted();
    const previousTimeline = timeline.value;
    const previousDocument = document;
    const previousCanvas = canvasPath.value;
    const sameCanvas = directory.value === target && previousCanvas === targetCanvas;
    directory.value = target;
    canvasPath.value = targetCanvas;
    // ACT: 切换画布是原子状态转换：先清空旧画布的片段、选择和状态，再读新画布；
    // 否则读取完成前会出现“标题已是新画布、内容还是旧画布”的串数据。同一画布强制重载保留旧内容到成功为止。
    if (!sameCanvas) {
      timeline.value = createEmptyTimeline();
      revision.value += 1;
      bumpDraftRevision();
      draftSessionId.value = crypto.randomUUID();
      agentDraftRevision.value = undefined;
      clearStagedPreviews();
      clearAgentView();
      clearSuggestions();
      pendingMigrationBackup = undefined;
      migrationNotice.value = undefined;
      document = emptyCanvasTimelineDocument();
      canvasEntries.value = [];
      status.value = "missing";
      issues.value = [];
      saveRevision = "";
      loaded.value = false;
      dirty.value = false;
      saveError.value = "";
      saveConflict.value = false;
      // ACT: 重新加载核对后解除“结果不明”的写封锁。
      reconcileRequired.value = false;
      readOnly.value = false;
    }
    hydrating = true;
    try {
      const result = await readCanvasTimelineProject(useWorkspaceFiles(target), targetCanvas, signal);
      // ACT: 异步返回必须同时匹配本次 loadRun 与当前目录/画布，旧请求不能写回新画布。
      if (run !== loadRun || directory.value !== target || canvasPath.value !== targetCanvas) return timeline.value;
      timeline.value = result.timeline;
      revision.value += 1;
      bumpDraftRevision();
      draftSessionId.value = crypto.randomUUID();
      agentDraftRevision.value = undefined;
      clearStagedPreviews();
      clearAgentView();
      clearSuggestions();
      lastTransaction.value = undefined;
      // ACT: 迁移只影响当前打开的这一份文档；重新打开已迁移文件时不再提示备份。
      if (result.migration) {
        pendingMigrationBackup = result.migration;
        migrationNotice.value = { ...result.migration };
      } else {
        pendingMigrationBackup = undefined;
        migrationNotice.value = undefined;
      }
      document = result.document;
      canvasEntries.value = summarizeDocument(result.document);
      saveRevision = result.revision;
      status.value = result.status;
      readOnly.value = result.readOnly === true;
      if (readOnly.value) dirty.value = false;
      issues.value = copyIssues(result.issues);
      loaded.value = true;
      dirty.value = false;
      saveError.value = "";
      saveConflict.value = false;
      // ACT: 本次读取成功即完成核对，允许后续写入。
      reconcileRequired.value = false;
      resetHistory(result.timeline);
      // ACT: 载入成功后自动认领写权；另一个窗口已持有时会按租约规则转为只读跟随。
      ensureWriteAuthority(target, targetCanvas);
      return timeline.value;
    } catch (error) {
      if (run === loadRun) {
        // ACT: 读取失败时保持原只读标记；高版本文件打开失败后若复位为可写，空时间轴会被下一次编辑写回磁盘。
        if (!sameCanvas) {
          timeline.value = createEmptyTimeline();
          revision.value += 1;
          bumpDraftRevision();
          clearStagedPreviews();
          clearAgentView();
          clearSuggestions();
          pendingMigrationBackup = undefined;
          migrationNotice.value = undefined;
          document = emptyCanvasTimelineDocument();
          canvasEntries.value = [];
          status.value = "missing";
          dirty.value = false;
          saveRevision = "";
          loaded.value = false;
          releaseWriteAuthority();
        } else {
          timeline.value = previousTimeline;
          revision.value += 1;
          document = previousDocument;
          loaded.value = true;
        }
      }
      throw error;
    } finally {
      if (run === loadRun) hydrating = false;
    }
  }

  async function apply(next: Timeline, authority?: WorkspaceWriteAuthority): Promise<{ revision: string; receipt: TimelineTransactionReceipt }> {
    // ACT: 写权威/载入/只读/保存冲突/待核对在修改任何内存与历史前拒绝；桥接身份写抛带码错误，回执按“未执行”上报。
    guardWriteAuthority();
    guardTimelineWritable(authority);
    // ACT: 所有 Agent 单条/批量写都在真正改值前结清旧合并事务；一次 apply 只新增一条历史。
    flushPendingHistory();
    // ACT: 先把用户/自动保存的待写内容落定，再给本次 Agent 写挂一次性桥接身份；
    // 这样桥接身份只作用于包含本次 Agent 编辑的那一笔写，普通手写保存不带身份。
    // ACT: 这一步失败时尚未修改内存/历史，直接抛出即可，不再继续本次写。
    // ACT: 等待旧草稿保存前先冻结会话与编辑序号；等待期间人工改动时本次 Agent 写必须拒绝。
    const sessionBeforeFlush = draftSessionId.value;
    const serialBeforeFlush = mutationSerial;
    if (authority && dirty.value) await flushSave();
    // ACT: 落定草稿可能触发保存冲突/只读状态/待核对，修改内存前必须按最新状态再检查一次。
    if (authority) guardTimelineWritable(authority);
    if (draftSessionId.value !== sessionBeforeFlush || mutationSerial !== serialBeforeFlush) {
      throw Object.assign(new Error("等待旧草稿保存期间已有新的编辑，本次 Agent 修改未执行；请重新读取当前时间轴后再试"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
      });
    }
    const before = timeline.value;
    const beforeDraft = draftRevision.value;
    const beforeDirty = dirty.value;
    const beforeHistory = history.value;
    const beforeSnapshotIds = historySnapshotIds.value;
    const beforeHistoryIndex = historyIndex.value;
    const beforeSaveError = saveError.value;
    const beforeSaveConflict = saveConflict.value;
    // ACT: 事务身份在改内存前分配并绑定写前草稿版本/会话；写盘完成后只有仍是最近一笔才登记回执。
    const transactionId = createTransactionId("agent");
    const canvasAtWrite = canvasPath.value ?? "";
    const sessionAtWrite = draftSessionId.value;
    // ACT: 事务归属取自宿主下发的桥接身份；Agent 只能撤销自己会话提交的事务。
    rememberTransactionOwner(transactionId, "agent", authority?.sessionFile);
    timeline.value = next;
    // ACT: 外部写入必须递增代数，面板手势据此判断手势期间文档是否已被改过。
    revision.value += 1;
    dirty.value = true;
    const draftRevisionAtWrite = bumpDraftRevision();
    const serialAtWrite = mutationSerial;
    const snapshotIdAtWrite = recordHistory(before);
    let written: string | undefined;
    try {
      written = await queueSave(authority);
    } catch (error) {
      // ACT: 写失败必须先取消待定自动保存，避免这次（可能未落盘的）编辑被无身份写盘。
      window.clearTimeout(saveTimer);
      saveTimer = 0;
      const kind = classifyApplyWriteFailure(error);
      const superseded = draftAdvancedSince(sessionAtWrite, serialAtWrite);
      if (kind === "rejected") {
        if (superseded) {
          // ACT: 写盘期间已有新草稿：回滚会把人工编辑一起冲掉；保留现场并进入待核对，等用户重新载入确认。
          reconcileRequired.value = true;
          dirty.value = true;
          saveError.value = "时间轴写入与人工编辑交错，本次 Agent 修改未落盘；请重新载入核对后再编辑";
        } else {
          // 确定未落盘：恢复 apply 前的文档与历史，不留下假编辑；恢复 dirty（草稿状态保持不变但不再排自动保存）。
          hydrating = true;
          timeline.value = before;
          hydrating = false;
          history.value = beforeHistory;
          historySnapshotIds.value = beforeSnapshotIds;
          historyIndex.value = beforeHistoryIndex;
          dirty.value = beforeDirty;
          saveError.value = beforeSaveError;
          saveConflict.value = beforeSaveConflict;
        }
      } else if (kind === "unconfirmed") {
        // 结果不明：保留内存编辑供用户核对，但在明确重新加载前拒绝任何写盘。
        reconcileRequired.value = true;
        saveError.value = "时间轴保存结果不明，请重新加载核对后再编辑";
      }
      // kind === "failed"：保持 persist 已写入的 saveError/saveConflict 语义，只取消待定自动保存。
      throw error;
    }
    if (!written && authority) {
      // ACT: 没拿到本次写接口返回的 revision 就不能放行 confirmed；保留编辑但阻断后续自动保存。
      window.clearTimeout(saveTimer);
      saveTimer = 0;
      reconcileRequired.value = true;
      saveError.value = "时间轴保存结果不明，请重新加载核对后再编辑";
      throw Object.assign(new Error(saveError.value), { code: "BRIDGE_WRITE_UNKNOWN" });
    }
    const superseded = draftAdvancedSince(sessionAtWrite, serialAtWrite);
    // ACT: 回执固定指向本次写盘对应的草稿版本；期间有人工编辑时回执仍成立，但不能冒充当前最新版本。
    const receipt = buildReceipt("agent", beforeDraft, {}, written ?? saveRevision, {
      transactionId,
      afterDraftRevision: draftRevisionAtWrite,
      canvasPath: canvasAtWrite,
      ...(superseded ? { superseded: true, supersededByDraftRevision: draftRevision.value } : {}),
    });
    if (!superseded && snapshotIdAtWrite) {
      rememberTransactionHistory(transactionId, snapshotIdAtWrite);
      lastTransaction.value = receipt;
    }
    return { revision: written ?? saveRevision, receipt };
  }

  /**
   * 撤销某一笔已回执的事务：只有它仍是最近一笔时才允许。
   * 期间有人工或其他编辑时拒绝，避免把用户后来的修改反向覆盖；调用方保留现场并提示冲突。
   */
  async function undoOwnTransaction(transactionId: string, authority?: WorkspaceWriteAuthority) {
    // ACT: 取最近事务与目标序号前先结清合并窗口，未结算的人工合并必须先成为独立的栈顶快照。
    flushPendingHistory();
    const owner = transactionOwners.get(transactionId);
    // ACT: 带桥接身份的撤销只接受当前会话提交的 Agent 事务；人工事务、其他会话的代理事务与旧无归属记录都拒绝，显式 ID 不能绕过来源守卫。
    if (authority && (!owner || owner.source !== "agent" || owner.sessionFile !== authority.sessionFile)) {
      throw Object.assign(new Error("该事务不是当前会话提交的 Agent 事务，本次撤销未执行；请重新读取当前时间轴后再决定"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
      });
    }
    const last = lastTransaction.value;
    if (!last || !transactionSnapshotIds.has(transactionId)) {
      throw Object.assign(new Error("该事务之后已有新的编辑（可能来自用户），本次撤销未执行；请重新读取当前时间轴后再决定"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
      });
    }
    const snapshotId = transactionSnapshotIds.get(transactionId)!;
    const targetIndex = historyIndexOfSnapshot(snapshotId);
    if (targetIndex <= 0) {
      throw Object.assign(new Error("该事务不是最近一笔可撤销的编辑（可能没有产生变化或已被后续编辑覆盖），本次撤销未执行"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
      });
    }
    if (targetIndex === historyIndex.value) return stepHistoryPersisted(-1, authority);
    // ACT: 非栈顶事务只补偿它改过、且之后没有人再改动的属性组；相交的改动一律拒绝，保留人工结果。
    const beforeSnapshot = history.value[targetIndex - 1];
    const afterSnapshot = history.value[targetIndex];
    if (!beforeSnapshot || !afterSnapshot) {
      throw Object.assign(new Error("该事务的历史快照已被裁剪，本次撤销未执行；请重新读取当前时间轴后再决定"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
      });
    }
    // ACT: 之后任何事务只要碰过同一组属性，即使值被改回原样也算触碰，必须拒绝补偿。
    const laterSnapshots: Timeline[] = [];
    for (let index = targetIndex + 1; index <= historyIndex.value; index += 1) {
      const snapshot = history.value[index];
      if (!snapshot) break;
      laterSnapshots.push(snapshot);
    }
    const overlap = timelineLaterGroupOverlap(beforeSnapshot, afterSnapshot, laterSnapshots);
    if (overlap.length) {
      throw Object.assign(new Error("该事务涉及的属性之后已被修改，不能自动补偿；请确认当前时间轴后再决定"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
        data: { conflicts: overlap },
      });
    }
    const compensated = compensateTimelineGroups({ before: beforeSnapshot, after: afterSnapshot, current: timeline.value });
    if (compensated.conflicts.length) {
      throw Object.assign(new Error("该事务涉及的属性之后已被修改，不能自动补偿；请确认当前时间轴后再决定"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
        data: { conflicts: compensated.conflicts },
      });
    }
    return appendCompensation(compensated.timeline, authority);
  }

  /** 追加一笔逆向补偿事务：按普通写盘失败分类回滚/待核对，成功后成为新的最近一笔。 */
  async function appendCompensation(next: Timeline, authority?: WorkspaceWriteAuthority) {
    guardWriteAuthority();
    guardTimelineWritable(authority);
    flushPendingHistory();
    // ACT: 补偿候选按等待前的草稿算出；等待旧草稿保存前冻结身份，期间有人工编辑就放弃，不能用旧候选覆盖新值。
    const sessionBeforeWait = draftSessionId.value;
    const canvasBeforeWait = canvasPath.value ?? "";
    const serialBeforeWait = mutationSerial;
    if (authority && dirty.value) await flushSave();
    if (authority) guardTimelineWritable(authority);
    guardWriteAuthority();
    if (draftSessionId.value !== sessionBeforeWait || (canvasPath.value ?? "") !== canvasBeforeWait || mutationSerial !== serialBeforeWait) {
      throw Object.assign(new Error("等待保存期间已有新的编辑，本次撤销补偿未执行；请重新读取当前时间轴后再试"), {
        code: "TIMELINE_TRANSACTION_CONFLICT",
      });
    }
    const previousTimeline = timeline.value;
    const previousHistory = history.value;
    const previousSnapshotIds = historySnapshotIds.value;
    const previousHistoryIndex = historyIndex.value;
    const previousDraft = draftRevision.value;
    const previousRevision = revision.value;
    const previousLastTransaction = lastTransaction.value;
    const previousDirty = dirty.value;
    const previousSaveError = saveError.value;
    const previousSaveConflict = saveConflict.value;
    const beforeDraft = draftRevision.value;
    const transactionId = createTransactionId("undo");
    const canvasAtWrite = canvasPath.value ?? "";
    const sessionAtWrite = draftSessionId.value;
    rememberTransactionOwner(transactionId, "undo", authority?.sessionFile);
    timeline.value = next;
    dirty.value = true;
    revision.value += 1;
    const draftRevisionAtWrite = bumpDraftRevision();
    const serialAtWrite = mutationSerial;
    const snapshotId = recordHistory(previousTimeline);
    try {
      const written = await queueSave(authority);
      const superseded = draftAdvancedSince(sessionAtWrite, serialAtWrite);
      const receipt = buildReceipt("undo", beforeDraft, {}, written ?? saveRevision, {
        transactionId,
        afterDraftRevision: draftRevisionAtWrite,
        canvasPath: canvasAtWrite,
        ...(superseded ? { superseded: true, supersededByDraftRevision: draftRevision.value } : {}),
      });
      if (!superseded) {
        if (snapshotId) rememberTransactionHistory(transactionId, snapshotId);
        lastTransaction.value = receipt;
      }
      return { revision: written ?? saveRevision, receipt };
    } catch (error) {
      window.clearTimeout(saveTimer);
      saveTimer = 0;
      const kind = classifyApplyWriteFailure(error);
      const superseded = draftAdvancedSince(sessionAtWrite, serialAtWrite);
      if (kind === "rejected") {
        if (superseded) {
          reconcileRequired.value = true;
          dirty.value = true;
          saveError.value = "时间轴写入与人工编辑交错，本次撤销补偿未落盘；请重新载入核对后再编辑";
        } else {
          hydrating = true;
          timeline.value = previousTimeline;
          hydrating = false;
          history.value = previousHistory;
          historySnapshotIds.value = previousSnapshotIds;
          historyIndex.value = previousHistoryIndex;
          draftRevision.value = Math.max(draftRevision.value, previousDraft);
          revision.value = Math.max(revision.value, previousRevision);
          lastTransaction.value = previousLastTransaction;
          dirty.value = previousDirty;
          saveError.value = previousSaveError;
          saveConflict.value = previousSaveConflict;
        }
      } else if (kind === "unconfirmed") {
        reconcileRequired.value = true;
        saveError.value = "时间轴保存结果不明，请重新加载核对后再编辑";
      }
      throw error;
    }
  }

  // ACT: 同一 directory+canvasPath 的并发首次读取复用在途 Promise，避免首次进入重复请求不存在文件。
  // 共享读取使用自己的 controller，不绑定首个调用方的 signal；每个调用方独立取消等待，
  // 只有最后一个等待者离开时才取消底层读取。force 重载不复用旧 pending。
  async function open(target: string, targetCanvas: string, signal?: AbortSignal, force = false) {
    if (!force && directory.value === target && canvasPath.value === targetCanvas && loaded.value) {
      // ACT: 面板重新挂载或桥接复用已载入草稿时也要挂上写权威，避免没有租约的窗口直接改内存。
      ensureWriteAuthority(target, targetCanvas);
      return timeline.value;
    }
    if (force) {
      // ACT: force 不复用旧 pending，但不主动取消其他仍在等待的调用方；旧读取由 loadRun 作废，
      // 其最后的等待者离开时再释放自己的 controller。
      pendingOpen = undefined;
      return openTimeline(target, targetCanvas, signal, true);
    }
    const key = `${target}\u0000${targetCanvas}`;
    if (!pendingOpen || pendingOpen.key !== key) {
      const controller = new AbortController();
      const pending: PendingOpen = {
        key,
        controller,
        users: 0,
        promise: openTimeline(target, targetCanvas, controller.signal, false),
      };
      pendingOpen = pending;
      // 共享 Promise 的拒绝由各调用方处理；这里只负责在结束后清理登记，避免未处理拒绝。
      void pending.promise.catch(() => {}).finally(() => {
        if (pendingOpen === pending) pendingOpen = undefined;
      });
    }
    const pending = pendingOpen!;
    pending.users += 1;
    try {
      return await waitForSharedRead(pending.promise, signal);
    } finally {
      pending.users -= 1;
      if (pending.users <= 0) {
        if (pendingOpen === pending) pendingOpen = undefined;
        pending.controller.abort(signal?.reason ?? new DOMException("没有等待者", "AbortError"));
      }
    }
  }

  watch(timeline, () => {
    if (hydrating || writing || !loaded.value || !directory.value || !canvasPath.value) return;
    dirty.value = true;
    scheduleSave();
  }, { flush: "sync" });

  return {
    directory, canvasPath, timeline, revision, draftRevision, draftSessionId, status, issues, loaded, saving, dirty, saveError, saveConflict, reconcileRequired, readOnly, canvasEntries,
    agentView, pendingSuggestions, panelVisible, previewVersion,
    history, historyIndex, lastTransaction, migrationNotice,
    documentRevision: () => saveRevision,
    canEdit, followOnly, writeAuthority,
    acquireWriteAuthority, releaseWriteAuthority, takeOverWriteAuthority,
    getTimelineState, registerUiContextProvider, currentUiContext, markAgentSynced, isAgentSynced,
    commitDraftEdit, updateDraftWithoutHistory, stagePreview, takeStagedPreview, clearStagedPreviews, listStagedPreviews,
    approveStagedPreview, revokeStagedPreviewApproval, discardStagedPreview, stagedPreviewApproval, takeApprovedStagedPreview,
    stageAgentView, clearAgentView, stageSuggestion, removeSuggestion, clearSuggestions,
    open, save, saveWithResult, flushSave, apply, stepHistoryPersisted, undoOwnTransaction, resetHistory, replaceCurrentHistory, recordHistory, flushPendingHistory, queueHistory, applyHistory,
  };
});

/** 外部改动入库前的属性级合并：返回差异、前置版本与独立撤销记录，冲突保留人工值。 */
export function mergeExternalProjectPatches(input: { snapshot: { revision: number; clips: Record<string, { name?: string; title?: string; volume?: number }> }; patches: readonly ProjectPatch[] }) {
  return mergeProjectPatchesShared(input as Parameters<typeof mergeProjectPatchesShared>[0]);
}

export { applyRename, readValue, redoRename, undoRename };
export type { JournalState };
