import type { Timeline } from "./types.ts";

/**
 * 属性级并发合并：同一片段的不同属性可以各自提交；过期基线写整条拒绝。
 * ACT: 人工改名与代理改音量互不覆盖；带旧基线的过期写拒绝且不产生副作用；代理提交生成独立撤销步。
 */
export type PropertyPatch = {
  /** 提交者：人工或代理；同一片段不同属性可分别来源。 */
  principal: "manual" | "agent";
  clipId: string;
  property: "name" | "volume";
  value: string | number;
};

export type PropertyBaseline = { revision: number; values: Readonly<Record<string, { name?: string; volume?: number }>> };

export type PropertyMergeResult =
  | { ok: true; timeline: Timeline; changedProperties: string[]; undoStep: { principal: "manual" | "agent"; clipId: string; property: string; before: unknown; after: unknown } | undefined; revision: number }
  | { ok: false; code: "staleRead" | "unknownClip" | "propertyConflict"; message: string; writes: 0 };

function clipValues(timeline: Timeline, clipId: string) {
  for (const track of timeline.tracks) {
    const clip = track.clips.find(item => item.id === clipId);
    if (clip) return { clip, values: { name: clip.name ?? "", volume: clip.volume ?? 1 } };
  }
  return undefined;
}

/** 合并单个属性补丁：基线未过期则只改该属性，过期整条拒绝。 */
export function mergePropertyPatch(input: { timeline: Timeline; baseline: PropertyBaseline; currentRevision: number; patch: PropertyPatch }): PropertyMergeResult {
  if (input.baseline.revision !== input.currentRevision) {
    return { ok: false, code: "staleRead", message: `基线已过期（读到 r${input.baseline.revision}，当前 r${input.currentRevision}），本次提交未应用`, writes: 0 };
  }
  const target = clipValues(input.timeline, input.patch.clipId);
  if (!target) return { ok: false, code: "unknownClip", message: "片段不存在，本次提交未应用", writes: 0 };
  // 属性级并发：只检查被改属性是否被他人推进，其他属性变化不影响本次提交。
  const baselineValue = input.baseline.values[input.patch.clipId]?.[input.patch.property];
  const currentValue = target.values[input.patch.property];
  if (baselineValue !== undefined && baselineValue !== currentValue) {
    return { ok: false, code: "propertyConflict", message: `属性 ${input.patch.property} 在基线之后已被修改，本次提交未应用`, writes: 0 };
  }
  const next: Timeline = {
    ...input.timeline,
    tracks: input.timeline.tracks.map(track => ({
      ...track,
      clips: track.clips.map(clip => {
        if (clip.id !== input.patch.clipId) return clip;
        if (input.patch.property === "name") return { ...clip, name: String(input.patch.value) };
        return { ...clip, volume: Number(input.patch.value) };
      }),
    })),
  };
  return {
    ok: true,
    timeline: next,
    changedProperties: [`${input.patch.clipId}.${input.patch.property}`],
    // ACT: 代理提交保留独立撤销步，人工可以只回滚代理那一步。
    undoStep: { principal: input.patch.principal, clipId: input.patch.clipId, property: input.patch.property, before: currentValue, after: input.patch.value },
    revision: input.currentRevision + 1,
  };
}

/** 独立撤销：只回滚指定 principal 的属性步，其他提交保持不变。 */
export function undoPropertyStep(timeline: Timeline, step: { principal: "manual" | "agent"; clipId: string; property: string; before: unknown }) {
  if (step.property !== "name" && step.property !== "volume") return { ok: false as const, code: "unsupportedProperty" as const };
  const next: Timeline = {
    ...timeline,
    tracks: timeline.tracks.map(track => ({
      ...track,
      clips: track.clips.map(clip => {
        if (clip.id !== step.clipId) return clip;
        return step.property === "name" ? { ...clip, name: String(step.before) } : { ...clip, volume: Number(step.before) };
      }),
    })),
  };
  return { ok: true as const, timeline: next, undone: step.property, principal: step.principal };
}

/** 冲突展示分离：删除纹理与琥珀标记分开给出，便于自写差异算法渲染。 */
export function conflictPresentation(conflict: { code: string; clipId?: string; property?: string }) {
  if (conflict.code === "staleRead") return { texture: "deletedNeutral" as const, marker: "amber" as const, label: "过期写入已拒绝" };
  if (conflict.code === "propertyConflict") return { texture: "deletedNeutral" as const, marker: "amber" as const, label: "属性已被他人修改" };
  return { texture: "none" as const, marker: "none" as const, label: "无冲突" };
}
