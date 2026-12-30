/**
 * 多机位面板的纯辅助函数：从多选创建角度列表、切换点的插入/替换/排序与校验、角度标签与当前角度解析。
 * 组件只渲染控件并 emit 命令；时间轴改动统一由父级按命令名应用。
 */

import {
  clipText,
  resolveMulticamAngle,
  type Timeline,
  type TimelineClip,
  type TimelineMulticamGroup,
  type TimelineMulticamSwitch,
} from "@easyvideogen/node-shared/timeline";

export interface MulticamAngleDraft {
  clipId: string;
  label?: string;
}

export interface MulticamCreatePlan {
  angles: MulticamAngleDraft[];
  error?: string;
}

/**
 * 从多选片段生成多机位角度：只接受视频轨上的视频/图片片段，角度顺序按轨道顺序，
 * 同一轨道只能出一个机位（否则切换会指向两条互不重叠的片段，语义不成立）。
 */
export function multicamAnglesFromSelection(timeline: Timeline, clipIds: readonly string[]): MulticamCreatePlan {
  const selected = new Set(clipIds);
  if (selected.size < 2) return { angles: [], error: "至少选择 2 条不同视频轨上的片段" };
  const ordered: { trackId: string; trackKind: string; clip: TimelineClip }[] = [];
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (selected.has(clip.id)) ordered.push({ trackId: track.id, trackKind: track.kind, clip });
    }
  }
  if (ordered.length !== selected.size) return { angles: [], error: "有片段已不在时间轴上，请重新选择" };
  const compatible = ordered.every(item => item.trackKind === "video" && (item.clip.assetRef.kind === "video" || item.clip.assetRef.kind === "image"));
  if (!compatible) return { angles: [], error: "多机位只能由视频轨上的视频或图片片段组成" };
  if (new Set(ordered.map(item => item.trackId)).size !== ordered.length) {
    return { angles: [], error: "同一视频轨只能选一个机位，请从不同视频轨各选一段" };
  }
  const angles: MulticamAngleDraft[] = ordered.map(({ clip }) => {
    const label = clipText(clip).trim();
    return label ? { clipId: clip.id, label } : { clipId: clip.id };
  });
  return { angles };
}

export interface MulticamSwitchDraft {
  atTicks: number;
  angleIndex: number;
}

export function normalizeMulticamSwitches(switches: readonly TimelineMulticamSwitch[] | undefined): MulticamSwitchDraft[] {
  return (switches ?? [])
    .map(point => ({ atTicks: point.atTicks, angleIndex: point.angleIndex ?? 0 }))
    .sort((left, right) => left.atTicks - right.atTicks);
}

/**
 * 在 atTicks 处切换角度：同一位置替换、否则插入并保持升序。
 * 命令要求首个切换点等于组起点，因此列表为空（或缺少起点）时先补一个「起点→角度 0」。
 */
export function setMulticamSwitch(
  switches: readonly TimelineMulticamSwitch[] | undefined,
  groupStartTicks: number,
  atTicks: number,
  angleIndex: number,
): MulticamSwitchDraft[] {
  const list = normalizeMulticamSwitches(switches);
  const existing = list.find(point => point.atTicks === atTicks);
  if (existing) {
    existing.angleIndex = angleIndex;
  } else {
    list.push({ atTicks, angleIndex });
    if (!list.some(point => point.atTicks === groupStartTicks)) list.push({ atTicks: groupStartTicks, angleIndex: 0 });
  }
  return list.sort((left, right) => left.atTicks - right.atTicks);
}

/** 删除指定位置的切换点；首个切换点承担组起点约束，界面不提供删除入口。 */
export function removeMulticamSwitch(switches: readonly TimelineMulticamSwitch[] | undefined, atTicks: number): MulticamSwitchDraft[] {
  return normalizeMulticamSwitches(switches).filter(point => point.atTicks !== atTicks);
}

/** 修改切换点时间；与另一个切换点重合时返回 undefined。 */
export function changeMulticamSwitchTime(
  switches: readonly TimelineMulticamSwitch[] | undefined,
  fromAtTicks: number,
  toAtTicks: number,
): MulticamSwitchDraft[] | undefined {
  const list = normalizeMulticamSwitches(switches);
  const target = list.find(point => point.atTicks === fromAtTicks);
  if (!target) return undefined;
  if (toAtTicks === fromAtTicks) return list;
  if (list.some(point => point !== target && point.atTicks === toAtTicks)) return undefined;
  target.atTicks = toAtTicks;
  return list.sort((left, right) => left.atTicks - right.atTicks);
}

/** 切换点校验：与 setMulticamSwitches 的契约同一口径，提交前先在界面拦一次。 */
export function multicamSwitchListError(
  switches: readonly MulticamSwitchDraft[],
  groupStartTicks: number,
  groupEndTicks: number,
  angleCount: number,
): string | undefined {
  if (!switches.length) return undefined;
  const sorted = [...switches].sort((left, right) => left.atTicks - right.atTicks);
  if (sorted[0]!.atTicks !== groupStartTicks) return "首个切换点必须等于多机位组起点";
  for (let index = 0; index < sorted.length; index++) {
    const point = sorted[index]!;
    if (!Number.isSafeInteger(point.atTicks) || point.atTicks < 0) return "切换点位置必须是不小于 0 的整数 tick";
    if (!Number.isSafeInteger(point.angleIndex) || point.angleIndex < 0 || point.angleIndex >= angleCount) {
      return `切换点角度序号必须在 0 到 ${angleCount - 1} 之间`;
    }
    if (point.atTicks < groupStartTicks || point.atTicks > groupEndTicks) return "切换点超出多机位组覆盖范围";
    const previous = sorted[index - 1];
    if (previous && point.atTicks <= previous.atTicks) return "切换点必须按时间严格升序";
  }
  return undefined;
}

/** 角度显示名：优先用设置过的标签，否则按序号显示。 */
export function multicamAngleLabel(group: Pick<TimelineMulticamGroup, "angles">, angleIndex: number): string {
  return group.angles[angleIndex]?.label?.trim() || `机位 ${angleIndex + 1}`;
}

/** 播放头当前生效的角度序号；不在组覆盖范围内返回 undefined。 */
export function currentMulticamAngleIndex(
  timeline: Pick<Timeline, "tracks" | "multicamGroups" | "multicamSwitches">,
  group: Pick<TimelineMulticamGroup, "id" | "angles">,
  atTicks: number,
): number | undefined {
  const clipId = resolveMulticamAngle(timeline, group.id, atTicks);
  if (!clipId) return undefined;
  const index = group.angles.findIndex(angle => angle.clipId === clipId);
  return index >= 0 ? index : undefined;
}
