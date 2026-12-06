import { defineStore } from "pinia";
import { ref, shallowRef, watch } from "vue";
import { emptyCanvasTimelineDocument, type CanvasTimelineDocument, type Timeline, type TimelineIssue } from "@easyvideogen/node-shared/timeline";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { isWorkspaceConflict } from "@/lib/workspaceConflict";
import {
  createEmptyTimeline,
  readCanvasTimelineProject,
  writeCanvasTimelineProject,
  type TimelineReadStatus,
} from "@/pages/workspace/panels/timeline/timelineProject";

const autoSaveDelay = 500;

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
  const saveError = ref("");
  const saveConflict = ref(false);
  const readOnly = ref(false);
  const canvasEntries = shallowRef<CanvasTimelineEntrySummary[]>([]);

  let hydrating = false;
  let writing = false;
  let saveTimer = 0;
  let saveQueue = Promise.resolve();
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
  let document: CanvasTimelineDocument = emptyCanvasTimelineDocument();

  function copyIssues(source: readonly TimelineIssue[]) {
    return source.map(issue => ({ ...issue }));
  }

  function scheduleSave() {
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = 0;
      void flushSave().catch(() => {});
    }, autoSaveDelay);
  }

  async function persist() {
    if (saveConflict.value) return;
    const target = directory.value;
    const targetCanvas = canvasPath.value;
    if (!target || !targetCanvas || !dirty.value || !loaded.value) return;
    if (readOnly.value) return;
    const snapshot = timeline.value;
    const targetDocument = document;
    const epoch = saveEpoch;
    saving.value = true;
    writing = true;
    try {
      const saved = await writeCanvasTimelineProject(useWorkspaceFiles(target), targetDocument, targetCanvas, snapshot, saveRevision);
      // ACT: 这次保存已经被 force 重载作废；磁盘写入无法撤回，但不能再把旧快照的 revision/document 回写到新状态。
      if (epoch !== saveEpoch) return;
      if (directory.value !== target || canvasPath.value !== targetCanvas) return;
      saveRevision = saved.revision;
      document = saved.document;
      canvasEntries.value = summarizeDocument(saved.document);
      if (timeline.value === snapshot) {
        hydrating = true;
        timeline.value = saved.timeline;
        hydrating = false;
        dirty.value = false;
      } else {
        scheduleSave();
      }
      status.value = "loaded";
      issues.value = [];
      saveError.value = "";
      saveConflict.value = false;
    } catch (error) {
      if (directory.value === target && canvasPath.value === targetCanvas) {
        saveError.value = error instanceof Error ? error.message : "时间轴保存失败";
        saveConflict.value = isWorkspaceConflict(error);
      }
      throw error;
    } finally {
      writing = false;
      saving.value = false;
    }
  }

  async function flushSave() {
    if (saveConflict.value) throw new Error(saveError.value);
    window.clearTimeout(saveTimer);
    saveTimer = 0;
    const run = saveQueue.then(persist);
    saveQueue = run.catch(() => {});
    return run;
  }

  async function save() {
    if (!directory.value || !canvasPath.value) throw new Error("请先打开画布");
    if (!loaded.value) throw new Error("时间轴尚未载入，请重新载入后再保存");
    if (readOnly.value) throw new Error("时间轴文件版本与当前契约不兼容，已只读打开，请先另存副本");
    dirty.value = true;
    return flushSave();
  }

  async function openTimeline(target: string, targetCanvas: string, signal?: AbortSignal, force = false) {
    if (!force && directory.value === target && canvasPath.value === targetCanvas && loaded.value) return timeline.value;
    const run = ++loadRun;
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
      document = emptyCanvasTimelineDocument();
      canvasEntries.value = [];
      status.value = "missing";
      issues.value = [];
      saveRevision = "";
      loaded.value = false;
      dirty.value = false;
      saveError.value = "";
      saveConflict.value = false;
      readOnly.value = false;
    }
    hydrating = true;
    try {
      const result = await readCanvasTimelineProject(useWorkspaceFiles(target), targetCanvas, signal);
      // ACT: 异步返回必须同时匹配本次 loadRun 与当前目录/画布，旧请求不能写回新画布。
      if (run !== loadRun || directory.value !== target || canvasPath.value !== targetCanvas) return timeline.value;
      timeline.value = result.timeline;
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
      return timeline.value;
    } catch (error) {
      if (run === loadRun) {
        // ACT: 读取失败时保持原只读标记；高版本文件打开失败后若复位为可写，空时间轴会被下一次编辑写回磁盘。
        if (!sameCanvas) {
          timeline.value = createEmptyTimeline();
          document = emptyCanvasTimelineDocument();
          canvasEntries.value = [];
          status.value = "missing";
          dirty.value = false;
          saveRevision = "";
          loaded.value = false;
        } else {
          timeline.value = previousTimeline;
          document = previousDocument;
          loaded.value = true;
        }
      }
      throw error;
    } finally {
      if (run === loadRun) hydrating = false;
    }
  }

  async function apply(next: Timeline) {
    timeline.value = next;
    dirty.value = true;
    await flushSave();
    return timeline.value;
  }

  // ACT: 同一 directory+canvasPath 的并发首次读取复用在途 Promise，避免首次进入重复请求不存在文件。
  // 共享读取使用自己的 controller，不绑定首个调用方的 signal；每个调用方独立取消等待，
  // 只有最后一个等待者离开时才取消底层读取。force 重载不复用旧 pending。
  async function open(target: string, targetCanvas: string, signal?: AbortSignal, force = false) {
    if (!force && directory.value === target && canvasPath.value === targetCanvas && loaded.value) return timeline.value;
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
    directory, canvasPath, timeline, status, issues, loaded, saving, dirty, saveError, saveConflict, readOnly, canvasEntries,
    open, save, flushSave, apply,
  };
});
