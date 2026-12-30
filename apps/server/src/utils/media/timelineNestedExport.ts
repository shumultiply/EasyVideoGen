// ACT: 导出/抽帧前置把嵌套序列展开成内部片段，让 FFmpeg 计划与交付核验看到真实内容。
// Web 预览保持占位层，不复制一份展开逻辑；展开只发生在服务端，画布由调用方按工作区读取。
import {
  TimelineValidationError,
  flattenNestedTimelines,
  normalizeCanvasPath,
  type NestedTimelineResolution,
  type Timeline,
} from "@easyvideogen/node-shared/timeline";
import { t } from "@/lib/i18n";
import { readTimelineSnapshot, TimelineSnapshotError } from "./timelineSnapshot";
import type { TimelineExportWarning } from "./timelineExport";

/** 展开后的时间轴与要并入导出结果的告警。 */
export interface NestedExportScope {
  timeline: Timeline;
  warnings: TimelineExportWarning[];
  /** 实际展开的嵌套片段数；缺失画布或超层而保留的项不计入。 */
  nestedClipCount: number;
}

/** 时间轴里是否还有需要展开的嵌套片段；没有时调用方必须保持原对象，导出结果才逐字节不变。 */
export function hasNestedTimelineClips(timeline: Timeline): boolean {
  return timeline.tracks.some(track => track.clips.some(clip => clip.assetRef.kind === "timeline"));
}

/**
 * 导出前的画布范围过滤：嵌套片段的 canvasPath 指向被嵌套的画布，但它属于当前画布，不能被当成其他画布片段跳过。
 * ACT: nodeShared 的 scopeTimelineToCanvas 只按 assetRef.canvasPath 归属；这里对嵌套片段放行，其余口径完全一致。
 */
export function scopeTimelineToCanvasForExport(timeline: Timeline, canvasPath: string | undefined) {
  if (!canvasPath) return { timeline, skippedClipIds: [] as string[] };
  const target = normalizeCanvasPath(canvasPath);
  const skippedClipIds: string[] = [];
  const tracks = timeline.tracks.map(track => ({
    ...track,
    clips: track.clips.filter(clip => {
      if (clip.assetRef.kind === "timeline") return true;
      const source = clip.assetRef.canvasPath;
      if (!source || normalizeCanvasPath(source) === target) return true;
      skippedClipIds.push(clip.id);
      return false;
    }),
  }));
  return { timeline: { ...timeline, tracks }, skippedClipIds };
}

function collectNestedCanvasPaths(timeline: Timeline): string[] {
  const paths: string[] = [];
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.assetRef.kind !== "timeline") continue;
      const canvasPath = clip.assetRef.canvasPath;
      if (canvasPath) paths.push(canvasPath);
    }
  }
  return paths;
}

/**
 * 用调用方给的 resolver 展开嵌套；没有嵌套片段时直接返回入参，不做克隆与重算。
 * 展开结果校验失败时整次导出失败，不静默出片。
 */
export function flattenTimelineNested(
  timeline: Timeline,
  resolveNested: (canvasPath: string) => NestedTimelineResolution,
  options: { missingCanvasPaths?: readonly string[] } = {},
): NestedExportScope {
  if (!hasNestedTimelineClips(timeline)) return { timeline, warnings: [], nestedClipCount: 0 };
  let flattened;
  try {
    flattened = flattenNestedTimelines(timeline, resolveNested);
  } catch (error) {
    if (error instanceof TimelineValidationError) {
      throw Object.assign(
        new Error(t`嵌套序列展开失败：嵌套画布的时间轴内容不合法；请进入嵌套画布修正后重新导出，本次没有出片。`),
        { status: 400, code: "TIMELINE_NESTED_FLATTEN_FAILED", data: { code: "TIMELINE_NESTED_FLATTEN_FAILED", issues: error.issues } },
      );
    }
    throw error;
  }
  // ACT: 超出层数的嵌套片段展开器会原样保留；导出计划不认识嵌套资产，静默出片只会得到黑场，这里直接拒绝。
  if (hasNestedTimelineClips(flattened.timeline)) {
    const reasons = flattened.warnings.filter(message => message.includes("层"));
    throw Object.assign(
      new Error(t`嵌套序列层数超过导出上限；${reasons[0] ?? "请减少嵌套层数"}，请减少嵌套后重新导出，本次没有出片。`),
      { status: 400, code: "TIMELINE_NESTED_TOO_DEEP", data: { code: "TIMELINE_NESTED_TOO_DEEP" } },
    );
  }
  const warnings: TimelineExportWarning[] = flattened.warnings.map(message => ({
    code: "timeline-nested-flatten-warning",
    message,
  }));
  if (flattened.nestedClipCount > 0) {
    warnings.unshift({
      code: "timeline-nested-expanded",
      message: t`嵌套序列已展开 ${flattened.nestedClipCount} 处；成片渲染的是嵌套画布里的真实片段，预览中的占位层只是提示。`,
    });
  }
  const missingCanvasPaths = [...new Set(options.missingCanvasPaths ?? [])];
  if (missingCanvasPaths.length) {
    warnings.push({
      code: "timeline-nested-canvas-missing",
      message: t`缺失画布已跳过 ${missingCanvasPaths.length} 个：${missingCanvasPaths.join("、")}；对应嵌套片段没有进入成片，请恢复画布或重新插入嵌套序列后再导出。`,
    });
  }
  return { timeline: flattened.timeline, warnings, nestedClipCount: flattened.nestedClipCount };
}

/**
 * 一次性读入根时间轴可达的嵌套画布：先按引用收集路径，再逐层把子时间轴里引用的画布加入队列。
 * 缺失画布记入 missingCanvasPaths；画布时间轴损坏时直接报错，避免把损坏内容当成空序列静默出片。
 */
export async function loadNestedTimelines(
  cwd: string,
  timeline: Timeline,
): Promise<{ timelines: Map<string, Timeline>; missingCanvasPaths: string[] }> {
  const timelines = new Map<string, Timeline>();
  const missingCanvasPaths: string[] = [];
  const seen = new Set<string>();
  const queue = [...collectNestedCanvasPaths(timeline)];
  while (queue.length) {
    const canvasPath = queue.shift()!;
    if (seen.has(canvasPath)) continue;
    seen.add(canvasPath);
    let snapshot;
    try {
      snapshot = await readTimelineSnapshot(cwd, canvasPath);
    } catch (error) {
      if (error instanceof TimelineSnapshotError) {
        throw Object.assign(
          new Error(t`嵌套序列「${canvasPath}」的时间轴无法读取；请进入该画布修复时间轴，或移除对应嵌套片段后重新导出，本次没有出片。`),
          {
            status: 400,
            code: "TIMELINE_NESTED_CANVAS_INVALID",
            data: { code: "TIMELINE_NESTED_CANVAS_INVALID", ...(error.data.issues?.length ? { issues: error.data.issues } : {}) },
          },
        );
      }
      throw error;
    }
    if (snapshot.status !== "loaded") {
      missingCanvasPaths.push(canvasPath);
      continue;
    }
    timelines.set(canvasPath, snapshot.timeline);
    queue.push(...collectNestedCanvasPaths(snapshot.timeline));
  }
  return { timelines, missingCanvasPaths };
}

/** 导出前置：从工作区读取嵌套画布并展开；无嵌套时原样返回，保证旧工程导出计划逐字节不变。 */
export async function flattenTimelineNestedFromWorkspace(cwd: string, timeline: Timeline): Promise<NestedExportScope> {
  if (!hasNestedTimelineClips(timeline)) return { timeline, warnings: [], nestedClipCount: 0 };
  const loaded = await loadNestedTimelines(cwd, timeline);
  return flattenTimelineNested(
    timeline,
    canvasPath => {
      const nested = loaded.timelines.get(canvasPath);
      return nested ? { timeline: nested } : { missing: true };
    },
    { missingCanvasPaths: loaded.missingCanvasPaths },
  );
}
