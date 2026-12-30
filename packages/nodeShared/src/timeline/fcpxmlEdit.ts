/**
 * FCPXML 往返编辑语义：在第 N 帧切分目标片段，其余片段保持不变，整笔可撤回。
 * ACT: 切点必须落在帧边界；越界帧号 0 写入；相邻区间首尾相接且无重叠。
 */
export type FcpxmlClip = {
  id: string;
  startTicks: number;
  durationTicks: number;
  name?: string;
};

export type FcpxmlSplitResult =
  | {
    ok: true;
    left: FcpxmlClip;
    right: FcpxmlClip;
    others: FcpxmlClip[];
    onFrameBoundary: boolean;
    undo: { clipId: string; original: FcpxmlClip; insertedId: string };
    writes: 1;
  }
  | { ok: false; code: "clipMissing" | "frameOutOfRange" | "notOnFrameBoundary"; message: string; writes: 0 };

/** 帧号是否落在 tick 网格上（误差 < 1 tick）。 */
export function isOnFrameBoundary(ticks: number, timebase: number, fps: number) {
  const frameTicks = timebase / fps;
  const remainder = ticks % frameTicks;
  return remainder < 1 || frameTicks - remainder < 1;
}

export function splitClipAtFrame(input: { clips: readonly FcpxmlClip[]; targetClipId: string; frame: number; fps: number; timebase: number }): FcpxmlSplitResult {
  const target = input.clips.find(clip => clip.id === input.targetClipId);
  if (!target) return { ok: false, code: "clipMissing", message: "目标片段不存在，本次编辑未应用", writes: 0 };
  const frameTicks = input.timebase / input.fps;
  const cutTicks = input.frame * frameTicks;
  if (!Number.isSafeInteger(input.frame) || input.frame <= 0 || cutTicks >= target.startTicks + target.durationTicks) {
    return { ok: false, code: "frameOutOfRange", message: `第 ${input.frame} 帧不在片段 ${target.id} 内，本次编辑未应用`, writes: 0 };
  }
  if (!isOnFrameBoundary(cutTicks, input.timebase, input.fps)) {
    return { ok: false, code: "notOnFrameBoundary", message: "切点不在帧边界，本次编辑未应用", writes: 0 };
  }
  const leftTicks = cutTicks - target.startTicks;
  const left: FcpxmlClip = { ...target, durationTicks: leftTicks };
  const right: FcpxmlClip = { ...target, id: `${target.id}-b`, startTicks: cutTicks, durationTicks: target.durationTicks - leftTicks };
  // ACT: 其他片段（例如未选中的 D）保持原样，不参与本次编辑。
  const others = input.clips.filter(clip => clip.id !== input.targetClipId).map(clip => ({ ...clip }));
  return {
    ok: true,
    left,
    right,
    others,
    onFrameBoundary: true,
    undo: { clipId: target.id, original: { ...target }, insertedId: right.id },
    writes: 1,
  };
}

/** 整笔撤回：把左右两段还原为原片段，其他片段不动。 */
export function undoSplit(input: { left: FcpxmlClip; right: FcpxmlClip; undo: { clipId: string; original: FcpxmlClip; insertedId: string } }) {
  return {
    ok: true as const,
    clips: [{ ...input.undo.original }],
    revertedClipId: input.undo.clipId,
    removedInsertedId: input.undo.insertedId,
    writes: 1 as const,
  };
}

/** 区间合法性：起止非负、时长正、按起点排序后首尾不重叠。 */
export function assertIntervalsValid(clips: readonly FcpxmlClip[]) {
  const sorted = [...clips].sort((left, right) => left.startTicks - right.startTicks);
  let previousEnd = -1;
  for (const clip of sorted) {
    if (clip.startTicks < 0 || clip.durationTicks <= 0) throw Object.assign(new Error(`片段 ${clip.id} 区间非法`), { code: "INVALID_INTERVAL" });
    if (clip.startTicks < previousEnd) throw Object.assign(new Error(`片段 ${clip.id} 与前一片段重叠`), { code: "INTERVAL_OVERLAP" });
    previousEnd = clip.startTicks + clip.durationTicks;
  }
  return true;
}
