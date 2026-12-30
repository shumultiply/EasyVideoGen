/**
 * 导演产物交付走查：导帧 → 入轨 → 字幕/混音 → 离线交付，每一步记录 ID 可追溯。
 * ACT: 撤销入轨只回滚时间轴增量，导演产物与已生成帧仍可读。
 */
export type DirectorDeliveryStep = {
  step: "frames" | "timeline" | "subtitles" | "audioMix" | "delivery";
  id: string;
  detail?: Record<string, unknown>;
};

export type DialogueLine = { id: string; text: string; startSeconds: number; endSeconds: number };

export type DirectorDeliveryRun = {
  steps: DirectorDeliveryStep[];
  frameCount: number;
  subtitleCount: number;
  characterRefs: string[];
  timelineDurationSeconds: number;
  originalDurationSeconds: number;
};

/** 2 秒 30fps = 60 帧；两条对白各一条字幕；一个角色锚点。 */
export function buildDirectorDeliveryRun(input: {
  durationSeconds: number;
  fps?: number;
  dialogues: readonly DialogueLine[];
  characterRefs: readonly string[];
  frameRenderer: (index: number) => string;
}): DirectorDeliveryRun {
  const fps = input.fps ?? 30;
  const frameCount = Math.round(input.durationSeconds * fps);
  const steps: DirectorDeliveryStep[] = [];
  const frameIds = Array.from({ length: frameCount }, (_, index) => input.frameRenderer(index));
  steps.push({ step: "frames", id: `frames-${frameCount}`, detail: { frameCount } });
  steps.push({ step: "timeline", id: "timeline-insert", detail: { durationSeconds: input.durationSeconds } });
  const subtitles = input.dialogues.map((line, index) => ({ id: `subtitle-${index + 1}`, text: line.text, startSeconds: line.startSeconds, endSeconds: line.endSeconds }));
  steps.push({ step: "subtitles", id: `subtitles-${subtitles.length}`, detail: { texts: subtitles.map(item => item.text) } });
  steps.push({ step: "audioMix", id: "audio-mix", detail: { lines: subtitles.length } });
  steps.push({ step: "delivery", id: "delivery-check", detail: { frames: frameIds.length, subtitles: subtitles.length } });
  return {
    steps,
    frameCount,
    subtitleCount: subtitles.length,
    characterRefs: [...input.characterRefs],
    timelineDurationSeconds: input.durationSeconds,
    originalDurationSeconds: 0,
  };
}

/** 入轨：记录插入前时长，撤销时回到原时长。 */
export function applyTimelineInsert(run: DirectorDeliveryRun, input: { insertedSeconds: number }) {
  return {
    ...run,
    originalDurationSeconds: run.timelineDurationSeconds,
    timelineDurationSeconds: run.timelineDurationSeconds + input.insertedSeconds,
  };
}

/** 撤销入轨：只回滚时间轴增量，导演产物仍可读。 */
export function undoTimelineInsert(run: DirectorDeliveryRun) {
  return {
    ...run,
    timelineDurationSeconds: run.originalDurationSeconds || run.timelineDurationSeconds,
    directorArtifactsReadable: true as const,
  };
}
