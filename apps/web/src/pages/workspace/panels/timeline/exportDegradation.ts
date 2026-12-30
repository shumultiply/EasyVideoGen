import { clipText, type Timeline, type TimelineClip } from "@easyvideogen/node-shared/timeline";

/**
 * 导出前必须让用户确认的差异：这些内容在时间轴预览里看得见，成片会按降级/跳过处理。
 *
 * ACT: 判定条件与导出侧逐条对齐（效果轨跳过、文字关键帧静态化、文字转场不支持、文字旋转忽略）。
 * 视频/图片片段的变换与音量动画由导出表达式真实渲染，不属于降级，不要在这里报假警告。
 */
export type ExportDegradationKind = "effectTrack" | "textAnimation" | "textTransition" | "textRotation";

export interface ExportDegradation {
  kind: ExportDegradationKind;
  count: number;
  /** 用于向用户点名的最多 3 个对象名称。 */
  samples: string[];
  message: string;
}

export interface CollectExportDegradationsOptions {
  /** 每条差异最多点名几个对象，超出用「等 N 项」概括。 */
  sampleLimit?: number;
}

function clipLabel(clip: TimelineClip, index: number) {
  return clip.name?.trim() || clipText(clip).trim().slice(0, 20) || `片段 ${index + 1}`;
}

function keyframeAnimated(clip: TimelineClip) {
  return Boolean(clip.animations?.some(curve => curve.keyframes.length > 1));
}

function isTextClip(clip: TimelineClip) {
  return clip.assetRef.kind === "text";
}

export function collectExportDegradations(timeline: Timeline, options: CollectExportDegradationsOptions = {}): ExportDegradation[] {
  const sampleLimit = Math.max(1, options.sampleLimit ?? 3);
  const effectTracks: string[] = [];
  const textAnimated: string[] = [];
  const textTransitions: string[] = [];
  const textRotations: string[] = [];
  let clipIndex = 0;

  for (const [trackIndex, track] of timeline.tracks.entries()) {
    if (track.kind === "effect") effectTracks.push(track.name?.trim() || `轨道 ${trackIndex + 1}`);
    for (const clip of track.clips) {
      const label = clipLabel(clip, clipIndex++);
      const text = isTextClip(clip);
      if (text && keyframeAnimated(clip)) textAnimated.push(label);
      if (text && clip.transition) textTransitions.push(label);
      if (text && Math.abs(clip.transform?.rotation ?? 0) > 1e-6) textRotations.push(label);
    }
  }

  const items: ExportDegradation[] = [];
  const push = (kind: ExportDegradationKind, names: string[], message: string) => {
    if (!names.length) return;
    items.push({ kind, count: names.length, samples: names.slice(0, sampleLimit), message });
  };
  push("effectTrack", effectTracks, "效果轨不参与导出，会被整条跳过");
  push("textAnimation", textAnimated, "字幕片段不支持关键帧动画，成片按首帧静态合成");
  push("textTransition", textTransitions, "字幕片段不支持转场，成片里直接出现或消失");
  push("textRotation", textRotations, "字幕片段不支持旋转，成片中忽略旋转角度");
  return items;
}

/** 汇总成一句可读说明；samples 超过 3 个时用「等 N 项」概括，不堆叠长列表。 */
export function describeExportDegradation(item: ExportDegradation): string {
  if (!item.samples.length) return `${item.count} 个片段：${item.message}`;
  const names = item.samples.map(name => `「${name}」`).join("、");
  const rest = item.count > item.samples.length ? ` 等 ${item.count} 项` : "";
  return `${names}${rest}：${item.message}`;
}

export function exportDegradationText(items: readonly ExportDegradation[]): string {
  if (!items.length) return "";
  return items.map(describeExportDegradation).join("\n");
}
