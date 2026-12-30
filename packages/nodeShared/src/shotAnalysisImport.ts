/**
 * 参考片拆解导入：把带时码的镜头记录投影成只读分析结果，按来源入库，区间经确认转分镜。
 * ACT: 分析结果只读不改原片；非法区间（终点早于起点）整批 0 写入；预览与提交共用同一份投影。
 */
export type AnalysisShotRecord = {
  /** 来源视频路径（工作区相对路径）。 */
  sourcePath: string;
  sourceHash?: string;
  startSeconds: number;
  endSeconds: number;
  label?: string;
};

export type ProjectedShot = {
  order: number;
  sourcePath: string;
  sourceHash: string;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  label?: string;
};

export type AnalysisIssue = { index: number; code: "invalidRange" | "sourceMissing" | "sourceHashMissing"; message: string; field?: string };

export type AnalysisImportResult =
  | { ok: true; shots: ProjectedShot[]; previewCount: number; readsOnly: true; writes: 0 }
  | { ok: false; code: "invalidShots"; issues: AnalysisIssue[]; writes: 0 };

/** 投影：顺序从 0 开始，时长 = 终点 - 起点。 */
export function projectAnalysisShots(records: readonly AnalysisShotRecord[], sourceHashes: Readonly<Record<string, string>> = {}): AnalysisImportResult {
  const issues: AnalysisIssue[] = [];
  const shots: ProjectedShot[] = [];
  records.forEach((record, index) => {
    if (!record.sourcePath) {
      issues.push({ index, code: "sourceMissing", field: "sourcePath", message: `第 ${index + 1} 条记录缺少来源路径` });
      return;
    }
    const sourceHash = record.sourceHash ?? sourceHashes[record.sourcePath];
    if (!sourceHash) {
      issues.push({ index, code: "sourceHashMissing", field: "sourceHash", message: `第 ${index + 1} 条记录缺少来源文件散列，不能保留引用` });
      return;
    }
    // ACT: 终点必须晚于起点；非法区间整批拒绝，不写入半份分析结果。
    if (!Number.isFinite(record.startSeconds) || !Number.isFinite(record.endSeconds) || record.endSeconds <= record.startSeconds) {
      issues.push({ index, code: "invalidRange", field: "endSeconds", message: `第 ${index + 1} 条记录终点 ${record.endSeconds}s 不晚于起点 ${record.startSeconds}s` });
      return;
    }
    shots.push({
      order: index,
      sourcePath: record.sourcePath,
      sourceHash,
      startSeconds: record.startSeconds,
      endSeconds: record.endSeconds,
      durationSeconds: Number((record.endSeconds - record.startSeconds).toFixed(6)),
      ...(record.label ? { label: record.label } : {}),
    });
  });
  if (issues.length) return { ok: false, code: "invalidShots", issues, writes: 0 };
  return { ok: true, shots, previewCount: shots.length, readsOnly: true, writes: 0 };
}

/** 按来源分组只读入库：同一来源的多条镜头归组，不修改原文件。 */
export function groupShotsBySource(shots: readonly ProjectedShot[]) {
  const groups = new Map<string, ProjectedShot[]>();
  for (const shot of shots) groups.set(shot.sourcePath, [...(groups.get(shot.sourcePath) ?? []), { ...shot }]);
  return [...groups].map(([sourcePath, items]) => ({
    sourcePath,
    sourceHash: items[0]!.sourceHash,
    shots: items.map(item => ({ ...item })),
    readOnly: true as const,
  }));
}

/** 区间经人工确认后转分镜段落（只产出候选，不落盘）。 */
export function confirmShotsToStoryboard(shots: readonly ProjectedShot[]) {
  return shots.map(shot => ({
    shotId: `analysis-${shot.order}`,
    sourcePath: shot.sourcePath,
    sourceHash: shot.sourceHash,
    startSeconds: shot.startSeconds,
    endSeconds: shot.endSeconds,
    label: shot.label ?? `镜头 ${shot.order + 1}`,
  }));
}
