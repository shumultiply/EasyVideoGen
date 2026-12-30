/**
 * 单 JSON 工程的属性级并发合并：同字段冲突保留人工值，独立属性各自落地并只生成一份预览。
 * ACT: 冲突用中性删除纹理 + 琥珀标记表达；不覆盖人工文本；预览散列绑定提交内容。
 */
export type ProjectProperty = "name" | "title" | "volume";

export type ProjectPatch = { principal: "manual" | "agent"; clipId: string; property: ProjectProperty; value: string | number };

export type ProjectSnapshot = {
  revision: number;
  clips: Record<string, { name?: string; title?: string; volume?: number }>;
};

export type MergeOutcome =
  | { status: "merged"; snapshot: ProjectSnapshot; preview: { previewHash: string; changedProperties: string[] }; conflicts: [] }
  | { status: "conflict"; snapshot: ProjectSnapshot; keptValue: unknown; rejectedValue: unknown; conflict: { clipId: string; property: string; texture: "deletedNeutral"; marker: "amber" } };

function hashOf(value: unknown) {
  const text = JSON.stringify(value);
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) | 0;
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** 合并一批补丁：人工值优先，同字段冲突不覆盖；独立属性进同一份预览。 */
export function mergeProjectPatches(input: { snapshot: ProjectSnapshot; patches: readonly ProjectPatch[] }): MergeOutcome {
  const next: ProjectSnapshot = { revision: input.snapshot.revision, clips: JSON.parse(JSON.stringify(input.snapshot.clips)) as ProjectSnapshot["clips"] };
  const changedProperties: string[] = [];
  const seen = new Map<string, ProjectPatch>();
  for (const patch of input.patches) {
    const key = `${patch.clipId}.${patch.property}`;
    const previous = seen.get(key);
    if (previous) {
      // 同字段第二次写入：人工值保留，代理值被拒并报冲突。
      const manual = previous.principal === "manual" ? previous : patch.principal === "manual" ? patch : undefined;
      if (!manual) continue;
      const kept = manual.value;
      next.clips[manual.clipId] = { ...(next.clips[manual.clipId] ?? {}), [manual.property]: kept } as ProjectSnapshot["clips"][string];
      const rejected = previous.principal === "manual" ? patch.value : previous.value;
      return {
        status: "conflict",
        snapshot: next,
        keptValue: kept,
        rejectedValue: rejected,
        conflict: { clipId: manual.clipId, property: manual.property, texture: "deletedNeutral", marker: "amber" },
      };
    }
    seen.set(key, patch);
    const clip = { ...(next.clips[patch.clipId] ?? {}) } as { name?: string; title?: string; volume?: number };
    if (patch.property === "volume") clip.volume = Number(patch.value);
    else clip[patch.property] = String(patch.value);
    next.clips[patch.clipId] = clip;
    changedProperties.push(key);
  }
  return {
    status: "merged",
    snapshot: next,
    preview: { previewHash: hashOf({ changedProperties, clips: next.clips }), changedProperties },
    conflicts: [],
  };
}

/** 独立属性只生成一份新预览：预览数恒为 1。 */
export function previewCountFor(outcome: MergeOutcome) {
  return outcome.status === "merged" ? 1 : 0;
}

/** 人工值保留校验。 */
export function manualValueKept(outcome: MergeOutcome, previous: ProjectSnapshot, clipId: string, property: ProjectProperty) {
  const before = previous.clips[clipId]?.[property];
  const after = outcome.snapshot.clips[clipId]?.[property];
  return { before, after, kept: before === after };
}
