/**
 * 音频混音面板的纯辅助函数：声像显示、dB 与线性增益换算、限幅器与自动闪避的开关、默认值与生效判定。
 * 面板只负责渲染控件并 emit 命令，真正的时间轴改动由父级按命令名应用。
 */

import {
  defaultAudioLimiter,
  defaultTimelineDucking,
  isTrackAudibleUnderSolo,
  resolveAudioLimiter,
  resolveTimelineDucking,
  resolveTrackPan,
  type AudioBusInput,
  type Timeline,
  type TimelineAssetKind,
  type TimelineAudioBus,
  type TimelineAudioLimiter,
  type TimelineClip,
  type TimelineDucking,
  type TimelineTrack,
} from "@easyvideogen/node-shared/timeline";

/** 混音面板只发这两条命令，写入仍由父级统一走 applyTimelineCommand；总线列表经 updateMasterAudio 整体替换。 */
export type AudioMixerCommandName = "updateTrackSettings" | "updateMasterAudio";

/** 新总线 id 与默认名：取第一个未占用的 busN，避免覆盖已有总线。 */
export function nextAudioBus(buses: readonly TimelineAudioBus[] | undefined): { id: string; name: string } {
  const used = new Set((buses ?? []).map(bus => bus.id));
  let index = (buses?.length ?? 0) + 1;
  while (used.has(`bus${index}`)) index += 1;
  return { id: `bus${index}`, name: `总线 ${index}` };
}

/** 面板命令参数：把时间轴里的总线列表转成 updateMasterAudio 的 buses 入参，省略空字段。 */
export function audioBusCommandBuses(buses: readonly TimelineAudioBus[] | undefined): AudioBusInput[] {
  return (buses ?? []).map(bus => ({
    id: bus.id,
    ...(bus.name !== undefined && bus.name !== "" ? { name: bus.name } : {}),
    ...(bus.volumeDb !== undefined ? { volumeDb: bus.volumeDb } : {}),
    ...(bus.limiter !== undefined ? { limiter: { ...bus.limiter } } : {}),
    ...(bus.muted !== undefined ? { muted: bus.muted } : {}),
  }));
}

/** 混音面板只列音频轨：其余轨道的电平在检查器按片段或主总线处理。 */
export function audioMixerTracks(timeline: Pick<Timeline, "tracks">): TimelineTrack[] {
  return timeline.tracks.filter(track => track.kind === "audio");
}

export interface PanDisplay {
  /** L 左、R 右、C 居中。 */
  side: "L" | "R" | "C";
  /** 偏离中位的百分比 0..100。 */
  percent: number;
  label: string;
}

/** 声像显示：-1 最左、1 最右、0 居中；数值夹到 -1..1 后按 1% 取整。 */
export function panDisplay(pan: number | undefined): PanDisplay {
  const value = resolveTrackPan({ pan });
  const percent = Math.round(Math.abs(value) * 100);
  if (percent === 0) return { side: "C", percent: 0, label: "居中" };
  const side = value < 0 ? "L" : "R";
  return { side, percent, label: `${side} ${percent}` };
}

export function panLabel(pan: number | undefined): string {
  return panDisplay(pan).label;
}

/** dB → 线性增益：0 dB 为 ×1，-6 dB 约 ×0.5；非有限值按静音 0 处理。 */
export function dbToGain(db: number): number {
  if (!Number.isFinite(db)) return 0;
  return 10 ** (db / 20);
}

/** 线性增益显示：小于 0.1 时多留一位小数，避免 -60 dB 显示成 ×0.00。 */
export function formatGain(gain: number): string {
  if (!Number.isFinite(gain)) return "×0.000";
  return `×${gain.toFixed(gain >= 0.1 ? 2 : 3)}`;
}

/** 主音量一句显示：当前 dB 与换算出的线性增益。 */
export function masterGainLabel(volumeDb: number | undefined): string {
  const db = volumeDb === undefined || !Number.isFinite(volumeDb) ? 0 : volumeDb;
  const prefix = db > 0 ? "+" : "";
  return `${prefix}${db.toFixed(1)} dB → ${formatGain(dbToGain(db))}`;
}

/** 轨道音量百分比（0..200），与轨道头的音量显示同一口径。 */
export function trackVolumePercent(volume: number | undefined): number {
  const value = volume === undefined || !Number.isFinite(volume) ? 1 : Math.max(0, volume);
  return Math.round(value * 100);
}

/**
 * 限幅器开关：打开时写入契约默认值（空对象会被命令层当成清除），关闭发 null 清除。
 * ceilingDbfs 与 releaseMs 都给出，才能保证打开后真的有限幅。
 */
export function limiterTogglePatch(enabled: boolean): TimelineAudioLimiter | null {
  return enabled ? { ...defaultAudioLimiter } : null;
}

/** 限幅器编辑值：未设置时也显示契约默认值，输入框不会空着。 */
export function limiterDraft(limiter: TimelineAudioLimiter | undefined): Required<TimelineAudioLimiter> {
  return resolveAudioLimiter(limiter);
}

/** 该轨/主总线是否已启用限幅器。 */
export function hasLimiter(limiter: TimelineAudioLimiter | undefined): boolean {
  return limiter !== undefined;
}

/** 该轨是否已启用自动闪避。 */
export function hasDucking(ducking: TimelineDucking | undefined): boolean {
  return ducking !== undefined;
}

/** 自动闪避字段的 UI 范围，与时间轴校验口径一致；压低声量必须小于 0，因此上限取 -1。 */
export const duckingBounds = {
  amountDb: { min: -60, max: -1 },
  thresholdDb: { min: -60, max: 0 },
  ratio: { min: 1, max: 20 },
  attackMs: { min: 0, max: 2000 },
  releaseMs: { min: 0, max: 5000 },
} as const;

export type DuckingFieldName = "amountDb" | "thresholdDb" | "ratio" | "attackMs" | "releaseMs";

/** 触发轨候选：其它音频轨，或带原声视频片段的视频轨；排除自己，已不存在的轨道自然不会出现。 */
export function duckingCandidates(timeline: Pick<Timeline, "tracks">, trackId: string): TimelineTrack[] {
  return timeline.tracks.filter(track => {
    if (track.id === trackId) return false;
    if (track.kind === "audio") return true;
    return track.kind === "video" && track.clips.some(clip => clip.assetRef.kind === "video");
  });
}

/** 开关：打开时只写触发轨，其余参数跟随契约默认值；关闭发 null 整体清除。 */
export function duckingTogglePatch(enabled: boolean, triggerTrackId: string | undefined): TimelineDucking | null {
  if (!enabled || !triggerTrackId) return null;
  return { triggerTrackId };
}

/** 编辑显示值：缺省字段用契约默认值补齐，输入框不会空着。 */
export function duckingDraft(ducking: TimelineDucking): Required<TimelineDucking> {
  return resolveTimelineDucking(ducking);
}

/** 压低声量的编辑值：未配置时显示契约默认 -12 dB。 */
export function duckingAmount(ducking: TimelineDucking | undefined): number {
  return ducking ? resolveTimelineDucking(ducking).amountDb : defaultTimelineDucking.amountDb;
}

/** 可选参数的占位提示：字段留空即跟随契约默认值。 */
export function duckingDefaultLabel(field: Exclude<DuckingFieldName, "amountDb">): string {
  return `跟随默认（${defaultTimelineDucking[field]}）`;
}

/** 写回单个字段：夹到契约范围；留空（undefined/null）表示清除该字段、回到默认。 */
export function duckingFieldPatch(
  ducking: TimelineDucking,
  field: DuckingFieldName,
  value: number | null | undefined,
): TimelineDucking {
  const next: TimelineDucking = { ...ducking };
  if (value === undefined || value === null || !Number.isFinite(value)) {
    delete next[field];
    return next;
  }
  const bounds = duckingBounds[field];
  next[field] = Math.min(bounds.max, Math.max(bounds.min, value));
  return next;
}

/** 能被预览当成“有声”：视频轨带原声、音频轨有声，且片段未被停用。 */
function isAudibleClip(clip: TimelineClip): boolean {
  if (clip.enabled === false) return false;
  return isAudibleAssetKind(clip.assetRef.kind);
}

function isAudibleAssetKind(kind: TimelineAssetKind): boolean {
  return kind === "audio" || kind === "video";
}

function clipsOverlap(left: TimelineClip, right: TimelineClip): boolean {
  return left.start.ticks < right.start.ticks + right.duration.ticks
    && right.start.ticks < left.start.ticks + left.duration.ticks;
}

export interface DuckingCoverage {
  /** true 表示当前时间轴里确实会压低本轨。 */
  active: boolean;
  /** 给面板直接显示的一句话；未配置自动闪避时为空串。 */
  label: string;
}

/** 自动闪避当前是否真的会压低本轨：触发轨存在且能发声，并与本轨片段有时间重叠。 */
export function duckingCoverage(timeline: Timeline, track: TimelineTrack): DuckingCoverage {
  const ducking = track.ducking;
  if (!ducking) return { active: false, label: "" };
  const trigger = timeline.tracks.find(item => item.id === ducking.triggerTrackId);
  if (!trigger) return { active: false, label: "触发轨已不存在，自动闪避暂不生效。" };
  const name = trigger.name || trigger.id;
  if (trigger.hidden || trigger.muted) {
    return { active: false, label: `触发轨「${name}」已隐藏或静音，自动闪避暂不生效。` };
  }
  // ACT: solo 与静音总线都会让声音真的听不到，判定必须与预览/导出口径一致。
  if (!isTrackAudibleUnderSolo(timeline, { kind: trigger.kind, solo: trigger.solo })) {
    return { active: false, label: `触发轨「${name}」被独奏设置排除，自动闪避暂不生效。` };
  }
  if (track.muted) return { active: false, label: "本轨已静音，自动闪避暂不生效。" };
  if (track.hidden) return { active: false, label: "本轨已隐藏，自动闪避暂不生效。" };
  if (!isTrackAudibleUnderSolo(timeline, { kind: track.kind, solo: track.solo })) {
    return { active: false, label: "本轨被独奏设置排除，自动闪避暂不生效。" };
  }
  if (track.busId) {
    const bus = timeline.audioBuses?.find(item => item.id === track.busId);
    if (bus?.muted === true) return { active: false, label: "本轨所在音频总线已静音，自动闪避暂不生效。" };
  }
  if (trigger.busId) {
    const triggerBus = timeline.audioBuses?.find(item => item.id === trigger.busId);
    if (triggerBus?.muted === true) return { active: false, label: `触发轨「${name}」所在音频总线已静音，自动闪避暂不生效。` };
  }
  const audible = trigger.clips.filter(isAudibleClip);
  if (!audible.length) return { active: false, label: `触发轨「${name}」暂无可发声片段，自动闪避暂不生效。` };
  const overlap = audible.some(triggerClip =>
    track.clips.some(clip => clip.enabled !== false && clipsOverlap(triggerClip, clip)));
  if (!overlap) return { active: false, label: `还没有与「${name}」重叠的片段，自动闪避暂不生效。` };
  return { active: true, label: `已生效：与「${name}」的有声片段重叠时压低本轨。` };
}
