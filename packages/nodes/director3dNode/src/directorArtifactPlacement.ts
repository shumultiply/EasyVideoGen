/**
 * 产物落点：先把渲染结果结算成已核验产物，再独立放置到画布或时间轴。
 * ACT: 放置目标失效时只拒绝放置，产物仍可找回，不重渲、不重复计费。
 */
export type DirectorArtifact = { path: string; mimeType: string; sha256: string };

export type DirectorPlacementResult =
  | { ok: true; target: string; artifact: DirectorArtifact }
  | { ok: false; status: "placementFailed"; reason: string; artifact: DirectorArtifact };

/** 目标节点类型在导出期间消失：只拒绝放置并回传产物引用。 */
export function placeDirectorArtifact(input: {
  artifact: DirectorArtifact;
  targetType: string;
  availableTypes: readonly string[];
}): DirectorPlacementResult {
  if (!input.availableTypes.includes(input.targetType)) {
    return {
      ok: false,
      status: "placementFailed",
      reason: `目标节点类型 ${input.targetType} 已不可用，产物已保留，可重新放置`,
      artifact: input.artifact,
    };
  }
  return { ok: true, target: input.targetType, artifact: input.artifact };
}

/** 落点失败后的重放：直接复用已核验产物，不触发渲染。 */
export function replayPlacement(input: {
  artifact: DirectorArtifact;
  targetType: string;
  availableTypes: readonly string[];
  render: () => void;
}) {
  const placed = placeDirectorArtifact(input);
  return { ...placed, rendered: false };
}

/**
 * 时间轴入轨：先预览（片段数不变），确认后加 1，撤销回原数。
 * ACT: 预览与确认分别授权；预览不写时间轴。
 */
export class DirectorTimelineInsert {
  private clipCount: number;
  private pending: DirectorArtifact | undefined;
  private readonly history: number[] = [];

  constructor(initialClipCount = 0) {
    this.clipCount = initialClipCount;
  }

  preview(artifact: DirectorArtifact) {
    this.pending = { ...artifact };
    return { previewed: true, clipCount: this.clipCount, delta: 0, artifact: this.pending };
  }

  confirm(input: { authorized: boolean; artifact?: DirectorArtifact }) {
    if (!input.authorized) throw Object.assign(new Error("时间轴入轨需要单独确认"), { code: "insertNotConfirmed", status: 403 });
    const artifact = input.artifact ?? this.pending;
    if (!artifact) throw Object.assign(new Error("没有可入轨的已核验产物"), { code: "artifactMissing", status: 409 });
    this.history.push(this.clipCount);
    this.clipCount += 1;
    this.pending = undefined;
    return { inserted: true, clipCount: this.clipCount, artifact };
  }

  undo() {
    const previous = this.history.pop();
    if (previous === undefined) return { clipCount: this.clipCount };
    this.clipCount = previous;
    return { clipCount: this.clipCount };
  }

  get count() {
    return this.clipCount;
  }
}
