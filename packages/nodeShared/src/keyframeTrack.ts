/**
 * 属性关键帧轨：同属性同时间只保留一帧，线性插值取样。
 * ACT: 首帧 0、末帧 100 时中点必须是 50；重复设值不增帧；改 X 不影响 Y。
 */
export type Keyframe = { timeSeconds: number; value: number };

export type KeyframeTrack = { property: string; frames: Keyframe[] };

/** 设值：同一时间已有帧则就地更新，不追加重复帧。 */
export function setKeyframe(track: KeyframeTrack, input: { timeSeconds: number; value: number }): KeyframeTrack {
  if (!Number.isFinite(input.timeSeconds) || input.timeSeconds < 0) throw Object.assign(new Error("关键帧时间必须是非负数值"), { code: "KEYFRAME_TIME_INVALID" });
  if (!Number.isFinite(input.value)) throw Object.assign(new Error("关键帧数值无效"), { code: "KEYFRAME_VALUE_INVALID" });
  const existingIndex = track.frames.findIndex(frame => Math.abs(frame.timeSeconds - input.timeSeconds) < 1e-9);
  const frames = existingIndex >= 0
    ? track.frames.map((frame, index) => (index === existingIndex ? { timeSeconds: input.timeSeconds, value: input.value } : frame))
    : [...track.frames, { timeSeconds: input.timeSeconds, value: input.value }];
  return { property: track.property, frames: frames.sort((left, right) => left.timeSeconds - right.timeSeconds) };
}

/** 取值：区间内线性插值，外侧取端点值。 */
export function sampleKeyframe(track: KeyframeTrack, seconds: number) {
  const frames = track.frames;
  if (!frames.length) return undefined;
  if (seconds <= frames[0]!.timeSeconds) return frames[0]!.value;
  const last = frames.at(-1)!;
  if (seconds >= last.timeSeconds) return last.value;
  for (let index = 1; index < frames.length; index += 1) {
    const to = frames[index]!;
    if (seconds > to.timeSeconds) continue;
    const from = frames[index - 1]!;
    const span = to.timeSeconds - from.timeSeconds;
    const ratio = span <= 0 ? 0 : (seconds - from.timeSeconds) / span;
    return Number((from.value + (to.value - from.value) * ratio).toFixed(6));
  }
  return last.value;
}

/** 多属性轨道：各属性独立，改一个不影响另一个。 */
export type KeyframeTracks = Record<string, KeyframeTrack>;

export function setTrackValue(tracks: KeyframeTracks, input: { property: string; timeSeconds: number; value: number }): KeyframeTracks {
  const current = tracks[input.property] ?? { property: input.property, frames: [] };
  return { ...tracks, [input.property]: setKeyframe(current, { timeSeconds: input.timeSeconds, value: input.value }) };
}

export function sampleTracks(tracks: KeyframeTracks, seconds: number) {
  return Object.fromEntries(Object.entries(tracks).map(([property, track]) => [property, sampleKeyframe(track, seconds) ?? null]));
}

/** 帧数统计：重复设值不增帧。 */
export function frameCount(tracks: KeyframeTracks, property: string) {
  return tracks[property]?.frames.length ?? 0;
}
