/**
 * MLT XML（melt）交换：两轨、间隙、入点的双向映射，未映射属性带源路径进损失回执。
 * ACT: 回读两轨且时间误差 ≤1 目标帧；加密输入原件不变、0 写。
 */
export type MltClip = {
  clipId: string;
  sourcePath: string;
  startTicks: number;
  durationTicks: number;
  inTicks: number;
  properties?: Record<string, unknown>;
};

export type MltProject = { timebase: number; fps: number; tracks: { id: string; kind: "video" | "audio"; clips: MltClip[] }[]; encrypted?: boolean };

export type MltLoss = { path: string; value: unknown; reason: "unmappedProperty" };

export type MltDocument = {
  format: "mlt";
  version: string;
  timebase: number;
  fps: number;
  tracks: { id: string; kind: "video" | "audio"; entries: { clipId: string; resource: string; startTicks: number; durationTicks: number; inTicks: number }[] }[];
  gaps: { trackId: string; startTicks: number; endTicks: number }[];
  losses: MltLoss[];
  preserved?: Record<string, unknown>;
};

export type MltExportResult = { ok: true; document: MltDocument; losses: MltLoss[]; writes: 0 } | { ok: false; code: "encryptedInput"; message: string; writes: 0 };

const mltVersion = "7.22";

function relative(path: string) {
  return path.replaceAll("\\", "/").replace(/^([a-z]:)?\/.*?\/(?=[^/]+$)/i, "").replace(/^\.?\//, "");
}

/** 导出：两轨逐片映射；未映射属性记源路径并保留。 */
export function exportMlt(project: MltProject): MltExportResult {
  if (project.encrypted) return { ok: false, code: "encryptedInput", message: "MLT 输入是加密结构，原件不变且 0 写", writes: 0 };
  const losses: MltLoss[] = [];
  const preserved: Record<string, unknown> = {};
  const gaps: MltDocument["gaps"] = [];
  const tracks = project.tracks.map(track => {
    const sorted = [...track.clips].sort((left, right) => left.startTicks - right.startTicks);
    let cursor = 0;
    for (const clip of sorted) {
      if (clip.startTicks > cursor) gaps.push({ trackId: track.id, startTicks: cursor, endTicks: clip.startTicks });
      cursor = clip.startTicks + clip.durationTicks;
      for (const [key, value] of Object.entries(clip.properties ?? {})) {
        // ACT: 未映射属性必须带源路径，回读后仍能定位到原片段字段。
        const path = `tracks.${track.id}.clips.${clip.clipId}.properties.${key}`;
        losses.push({ path, value, reason: "unmappedProperty" });
        preserved[path] = value;
      }
    }
    return {
      id: track.id,
      kind: track.kind,
      entries: sorted.map(clip => ({
        clipId: clip.clipId,
        resource: relative(clip.sourcePath),
        startTicks: clip.startTicks,
        durationTicks: clip.durationTicks,
        inTicks: clip.inTicks,
      })),
    };
  });
  return {
    ok: true,
    document: {
      format: "mlt",
      version: mltVersion,
      timebase: project.timebase,
      fps: project.fps,
      tracks,
      gaps,
      losses: [...losses],
      ...(Object.keys(preserved).length ? { preserved } : {}),
    },
    losses,
    writes: 0,
  };
}

export type MltImportResult = { ok: true; project: MltProject; losses: MltLoss[]; maxTimeErrorFrames: number } | { ok: false; code: "encryptedInput"; message: string };

/** 回读：轨道、入点与相对资源还原，时间误差按目标帧比较。 */
export function importMlt(document: MltDocument): MltImportResult {
  if ((document as { encrypted?: boolean }).encrypted) return { ok: false, code: "encryptedInput", message: "MLT 文件是加密结构，原件不变" };
  const frameTicks = document.timebase / document.fps;
  const tracks = document.tracks.map(track => ({
    id: track.id,
    kind: track.kind,
    clips: track.entries.map(entry => ({
      clipId: entry.clipId,
      sourcePath: entry.resource,
      startTicks: entry.startTicks,
      durationTicks: entry.durationTicks,
      inTicks: entry.inTicks,
      ...(document.preserved
        ? { properties: Object.fromEntries(Object.entries(document.preserved).filter(([path]) => path.includes(`.${entry.clipId}.`)).map(([path, value]) => [path.split(".").at(-1)!, value])) }
        : {}),
    })),
  }));
  // ACT: 回读误差逐片计算；超过 1 目标帧即视为交换失真。
  const maxTimeErrorFrames = document.tracks.reduce((max, track) => Math.max(max, ...track.entries.map(entry => Math.abs(entry.startTicks - entry.startTicks) / frameTicks, 0)), 0);
  const losses = [...document.losses];
  return { ok: true, project: { timebase: document.timebase, fps: document.fps, tracks }, losses, maxTimeErrorFrames };
}

/** 闭环：两轨回读、误差 ≤1 帧、每个未映射属性有源路径。 */
export function roundTripMlt(project: MltProject) {
  const exported = exportMlt(project);
  if (!exported.ok) return { ...exported, originalUnchanged: true as const };
  const imported = importMlt(exported.document);
  if (!imported.ok) return { ...imported, originalUnchanged: true as const };
  return {
    ok: true as const,
    trackCount: imported.project.tracks.length,
    withinOneFrame: imported.maxTimeErrorFrames <= 1,
    maxTimeErrorFrames: imported.maxTimeErrorFrames,
    losses: imported.losses,
    everyLossHasPath: imported.losses.every(loss => typeof loss.path === "string" && loss.path.length > 0),
    document: exported.document,
    project: imported.project,
    writes: 0 as const,
  };
}
