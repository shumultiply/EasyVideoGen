import {
  createMediaTime,
  evaluateAnimationCurve,
  mediaTimeToSeconds,
  type AnimationProperty,
  type Easing,
  type Timeline,
  type TimelineAssetKind,
  type TimelineClip,
  type TimelineTrack,
} from "@easyvideogen/node-shared/timeline";

/**
 * 时间轴预览采样。
 *
 * 这里全部是纯函数：输入 Timeline + 当前 tick，输出可直接绑定到预览 DOM 的采样结果。
 * 播放时钟、媒体元素同步与音量写入由 timelinePreview.vue 负责。
 *
 * 多 Clip 边界约定（本批固定为“黑场”，不做定格）：
 * - 片段之间没有内容的时间是透明空洞，预览舞台底色为黑；
 * - 上层轨出现空洞时不会冻结上一帧，也不会遮挡下层轨的实时画面；
 * - 所有可见轨都没有片段时，结果为纯黑场（页面会显示「黑场」提示）。
 *
 * 转场语义（schema 只定义参数，未定义渲染细节；这里固定为确定性实现）：
 * - duration 同时用于入场与出场，各占 duration；若 clip.duration < 2 × duration，
 *   两段各占 clip 的一半，避免入场/出场互相重叠。
 * - fade / crossfade：入场 opacity 0→1，出场 1→0。
 * - slide：入场从 direction 外侧滑入，出场继续沿同方向滑出。
 * - wipe：入场按 direction 对应边缘擦除展开，出场线性淡出。
 * - dipToBlack：入场黑遮罩 1→0，出场 0→1；遮罩始终盖在所有可见层之上。
 */

export interface SampledTransform {
  positionX: number;
  positionY: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  opacity: number;
  anchorX: number;
  anchorY: number;
}

export interface SampledLayer {
  clipId: string;
  trackId: string;
  trackIndex: number;
  trackKind: TimelineTrack["kind"];
  assetKind: TimelineAssetKind;
  name: string;
  path?: string;
  mimeType?: string;
  /** 相对 clip.start 的本地秒数，用于排查采样。 */
  localSeconds: number;
  /** 源媒体应显示的秒数 = trimIn + localSeconds。 */
  sourceSeconds: number;
  transform: SampledTransform;
  /** 静态 transform、动画、转场与轨道透明度相乘后的最终不透明度。 */
  opacity: number;
  /** 转场产生的归一化位移（slide 使用），叠加在 position 上。 */
  offsetX: number;
  offsetY: number;
  /** wipe 使用的 inset 裁剪；无裁剪时为 undefined。 */
  clipPath?: string;
  /** 该层 dipToBlack 产生的黑遮罩强度（0..1）。 */
  blackOpacity: number;
  /** 轨道不透明度，单独保留便于调试。 */
  trackOpacity: number;
}

export interface SampledAudio {
  clipId: string;
  trackId: string;
  trackKind: TimelineTrack["kind"];
  assetKind: TimelineAssetKind;
  name: string;
  path?: string;
  mimeType?: string;
  localSeconds: number;
  sourceSeconds: number;
  /** clip.volume / 动画 / track.volume 相乘后的目标音量。 */
  volume: number;
}

export interface TimelineFrame {
  tick: number;
  seconds: number;
  /** 按轨道数组顺序（0 为最上层）返回，渲染时用 trackIndex 控制 z-index。 */
  layers: SampledLayer[];
  audios: SampledAudio[];
  /** 所有可见层中最大的黑遮罩强度。 */
  blackOpacity: number;
}

interface TransitionSample {
  opacityMultiplier: number;
  offsetX: number;
  offsetY: number;
  clipPath?: string;
  blackOpacity: number;
}

const visualTrackKinds: readonly TimelineTrack["kind"][] = ["video", "text", "effect"];
const audioTrackKinds: readonly TimelineTrack["kind"][] = ["audio"];

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function applyEasing(easing: Easing | undefined, progress: number): number {
  const t = clamp01(progress);
  switch (easing) {
    case "easeIn": return t * t;
    case "easeOut": return 1 - (1 - t) * (1 - t);
    case "easeInOut": return t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
    case "step": return 0;
    case "linear":
    default: return t;
  }
}

function curveValue(clip: TimelineClip, property: AnimationProperty, localTicks: number, fallback: number): number {
  const curve = clip.animations?.find(item => item.property === property);
  if (!curve) return fallback;
  return evaluateAnimationCurve(curve, createMediaTime(localTicks, clip.start.timebase));
}

function isClipActive(clip: TimelineClip, tick: number): boolean {
  if (clip.enabled === false) return false;
  const local = tick - clip.start.ticks;
  return local >= 0 && local < clip.duration.ticks;
}

function sampleTransition(clip: TimelineClip, localTicks: number): TransitionSample {
  const none: TransitionSample = { opacityMultiplier: 1, offsetX: 0, offsetY: 0, blackOpacity: 0 };
  const transition = clip.transition;
  if (!transition) return none;
  // duration 同时用于入场/出场；短片段自动压成各占一半，避免两段叠加。
  const span = Math.min(transition.duration.ticks, Math.floor(clip.duration.ticks / 2));
  if (span <= 0) return none;
  const entryProgress = clamp01(localTicks / span);
  const exitProgress = clamp01((localTicks - (clip.duration.ticks - span)) / span);
  const easing = transition.easing ?? (transition.kind === "fade" || transition.kind === "crossfade" || transition.kind === "dipToBlack" ? "easeInOut" : "linear");
  const entry = applyEasing(easing, entryProgress);
  const exit = applyEasing(easing, exitProgress);
  const direction = transition.direction ?? "left";

  if (transition.kind === "fade" || transition.kind === "crossfade") {
    return { opacityMultiplier: entry * (1 - exit), offsetX: 0, offsetY: 0, blackOpacity: 0 };
  }

  if (transition.kind === "dipToBlack") {
    return { opacityMultiplier: 1, offsetX: 0, offsetY: 0, blackOpacity: Math.max(1 - entry, exit) };
  }

  if (transition.kind === "slide") {
    // direction 表示入场运动方向：left 从右侧进入并向左走，出场继续向左离开。
    const remaining = 1 - entry;
    const along = remaining - exit;
    const offsetX = direction === "left" ? along : direction === "right" ? -along : 0;
    const offsetY = direction === "up" ? along : direction === "down" ? -along : 0;
    return { opacityMultiplier: 1, offsetX, offsetY, blackOpacity: 0 };
  }

  // wipe：入场按方向边缘展开；出场用淡出收尾，避免双向 clip-path 的歧义。
  const hidden = `${(1 - entry) * 100}%`;
  const clipPath = direction === "right"
    ? `inset(0 0 0 ${hidden})`
    : direction === "up"
      ? `inset(${hidden} 0 0 0)`
      : direction === "down"
        ? `inset(0 0 ${hidden} 0)`
        : `inset(0 ${hidden} 0 0)`;
  return { opacityMultiplier: 1 - exit, offsetX: 0, offsetY: 0, clipPath, blackOpacity: 0 };
}

function sampleTransform(clip: TimelineClip, localTicks: number, transition: TransitionSample): SampledTransform {
  const source = clip.transform;
  return {
    positionX: curveValue(clip, "position.x", localTicks, source?.position?.x ?? 0.5) + transition.offsetX,
    positionY: curveValue(clip, "position.y", localTicks, source?.position?.y ?? 0.5) + transition.offsetY,
    scaleX: curveValue(clip, "scale.x", localTicks, source?.scale?.x ?? 1),
    scaleY: curveValue(clip, "scale.y", localTicks, source?.scale?.y ?? 1),
    rotation: curveValue(clip, "rotation", localTicks, source?.rotation ?? 0),
    opacity: clamp01(curveValue(clip, "opacity", localTicks, source?.opacity ?? 1)),
    anchorX: source?.anchor?.x ?? 0.5,
    anchorY: source?.anchor?.y ?? 0.5,
  };
}

function sampleVolume(clip: TimelineClip, track: TimelineTrack, localTicks: number): number {
  const clipVolume = curveValue(clip, "volume", localTicks, clip.volume ?? 1);
  return Math.max(0, clipVolume * (track.volume ?? 1));
}

function assetName(clip: TimelineClip): string {
  return clip.name || clip.assetRef.assetId;
}

function baseAssetFields(clip: TimelineClip) {
  return {
    clipId: clip.id,
    assetKind: clip.assetRef.kind,
    name: assetName(clip),
    ...(clip.assetRef.path !== undefined ? { path: clip.assetRef.path } : {}),
    ...(clip.assetRef.mimeType !== undefined ? { mimeType: clip.assetRef.mimeType } : {}),
  };
}

/**
 * 采样当前 tick 下所有轨道的可见层与音频。
 * 不修改 timeline，也不依赖任何 DOM，可直接在测试中调用。
 */
export function sampleTimeline(timeline: Timeline, tick: number): TimelineFrame {
  const safeTick = Math.max(0, Math.round(tick));
  const layers: SampledLayer[] = [];
  const audios: SampledAudio[] = [];
  let blackOpacity = 0;

  timeline.tracks.forEach((track, trackIndex) => {
    const visual = visualTrackKinds.includes(track.kind) && !track.hidden;
    const audible = !track.hidden && !track.muted && (audioTrackKinds.includes(track.kind) || track.kind === "video");
    if (!visual && !audible) return;
    for (const clip of track.clips) {
      if (!isClipActive(clip, safeTick)) continue;
      const localTicks = safeTick - clip.start.ticks;
      const localSeconds = localTicks / timeline.timebase;
      const sourceSeconds = mediaTimeToSeconds(clip.trimIn) + localSeconds;
      if (visual) {
        const transition = sampleTransition(clip, localTicks);
        const transform = sampleTransform(clip, localTicks, transition);
        const trackOpacity = clamp01(track.opacity ?? 1);
        layers.push({
          ...baseAssetFields(clip),
          trackId: track.id,
          trackIndex,
          trackKind: track.kind,
          localSeconds,
          sourceSeconds,
          transform,
          opacity: clamp01(transform.opacity * transition.opacityMultiplier * trackOpacity),
          offsetX: transition.offsetX,
          offsetY: transition.offsetY,
          ...(transition.clipPath !== undefined ? { clipPath: transition.clipPath } : {}),
          blackOpacity: transition.blackOpacity,
          trackOpacity,
        });
        if (transition.blackOpacity > blackOpacity) blackOpacity = transition.blackOpacity;
      }
      if (audible) {
        audios.push({
          ...baseAssetFields(clip),
          trackId: track.id,
          trackKind: track.kind,
          localSeconds,
          sourceSeconds,
          volume: sampleVolume(clip, track, localTicks),
        });
      }
    }
  });

  return {
    tick: safeTick,
    seconds: safeTick / timeline.timebase,
    layers,
    audios,
    blackOpacity,
  };
}
