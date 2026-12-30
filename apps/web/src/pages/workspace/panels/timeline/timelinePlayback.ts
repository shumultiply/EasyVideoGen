import {
  activeMulticamClipIds,
  audioBusSnapshot,
  audioMixerSnapshot,
  clipSpeed,
  createMediaTime,
  deriveTimeMapSegments,
  evaluateAnimationCurve,
  evaluateEasing,
  findTimelineEffect,
  isTrackAudibleUnderSolo,
  isTrackVisibleUnderSolo,
  masterEffectPreviewStyle,
  mediaTimeToSeconds,
  normalizeTimelineEffectParams,
  resolveSeamTransitionWindow,
  resolveTimelineDucking,
  sampleTimeMapSourceTicks,
  timelineTicksToSourceTicks,
  type AnimationProperty,
  type Timeline,
  type TimelineAudioLimiter,
  type TimelineEasing,
  type TimelineAssetKind,
  type TimelineClip,
  type TimelineEffectPreviewStyle,
  type TimelineSeamTransition,
  type TimelineTimeMapSegment,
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

/**
 * 循环播放窗口：给定 In/Out 范围时夹到时间轴内，范围非法/过短时返回 undefined 表示不循环。
 * ACT: 入出点来自用户输入，越界或反向一律按不循环处理，避免播放头在非法区间里来回跳。
 */
export function resolveLoopWindow(
  durationTicks: number,
  range?: { startTicks: number; endTicks: number },
): { startTicks: number; endTicks: number } | undefined {
  if (!Number.isFinite(durationTicks) || durationTicks <= 0) return undefined;
  const rawStart = range?.startTicks ?? 0;
  const rawEnd = range?.endTicks ?? durationTicks;
  // ACT: 入出点来自用户输入/外部回执，NaN 或非数值按不循环处理，避免播放头被写成 NaN。
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return undefined;
  const start = Math.max(0, Math.min(durationTicks, Math.round(rawStart)));
  const end = Math.max(0, Math.min(durationTicks, Math.round(rawEnd)));
  if (end - start < 1) return undefined;
  return { startTicks: start, endTicks: end };
}

export interface SampledLayer {
  clipId: string;
  trackId: string;
  trackIndex: number;
  trackKind: TimelineTrack["kind"];
  assetKind: TimelineAssetKind;
  name: string;
  /** 文字/字幕正文；缺省回退 name。 */
  text?: string;
  /** 嵌套序列的显示名；预览只画占位层，不带媒体地址。 */
  nestedName?: string;
  path?: string;
  mimeType?: string;
  /** 相对 clip.start 的本地秒数，用于排查采样。 */
  localSeconds: number;
  /** 源媒体应显示的秒数：正常为 trimIn + localSeconds × speed；reverse 反向推进，freeze 恒为 trimIn，速度曲线按曲线插值。 */
  sourceSeconds: number;
  /** 每帧都必须把媒体 seek 到 sourceSeconds（倒放/定格/速度曲线分段变倍率无法靠单一播放速率表达）。 */
  seekEveryFrame?: boolean;
  /** 定格：媒体应暂停并停在这一帧。 */
  holdFrame?: boolean;
  /** 播放速度；预览按它设置 playbackRate，使源媒体与时间轴时钟同步；速度曲线取当前分段倍率。 */
  speed: number;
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
  /** 倒放音频无法用 playbackRate 表达，需要每帧 seek。 */
  seekEveryFrame?: boolean;
  clipId: string;
  trackId: string;
  trackKind: TimelineTrack["kind"];
  assetKind: TimelineAssetKind;
  name: string;
  path?: string;
  mimeType?: string;
  localSeconds: number;
  /** 源媒体播放位置：倒放时反向推进；定格只冻结画面，声音仍按原窗口推进；速度曲线按曲线插值。 */
  sourceSeconds: number;
  /** 播放速度；与画面层同源，预览音频同样按它设置 playbackRate；速度曲线取当前分段倍率。 */
  speed: number;
  /** clip.volume / 动画 / track.volume 相乘后的目标音量。 */
  volume: number;
  /** 自动闪避的线性增益（1 表示不压低）；只有配置了 ducking 的轨道写入，供调试与测试。 */
  ducking?: number;
}

/** 轨道经过的音频总线参数：总线增益、静音与限幅近似，供预览搭 WebAudio 节点。 */
export interface PreviewTrackBus {
  busId: string;
  name?: string;
  /** 总线音量线性增益，缺省 1。 */
  gain: number;
  muted: boolean;
  /** 总线限幅器生效值；该 bus 没有限幅器时缺省。 */
  limiter?: Required<TimelineAudioLimiter>;
}

/** 预览混音快照：主总线增益/限幅、轨道声像与轨道总线；供预览搭 WebAudio 节点与验收测试。 */
export interface PreviewAudioMixer {
  /** 主音量线性增益，缺省 1。 */
  masterGain: number;
  /** 主总线限幅器生效值；未配置时缺省。 */
  masterLimiter?: Required<TimelineAudioLimiter>;
  /** 只有声像非 0 的轨道才进表；空表表示不需要创建声像节点。 */
  trackPans: ReadonlyMap<string, number>;
  /** 只有真的改变电平/静音/限幅的总线分配才进表；空表表示不需要为总线创建节点。 */
  trackBuses: ReadonlyMap<string, PreviewTrackBus>;
}

/**
 * 采样预览混音参数：电平与限幅口径全部来自共享 audioMixerSnapshot / audioBusSnapshot，预览只负责搭节点。
 * ACT: 主音量叠加到每个媒体节点的增益上；主限幅用 DynamicsCompressor 按 ceiling 近似；
 * 轨道声像用 StereoPannerNode（等功率），与导出的线性声像只在中置/极左极右时一致。
 * 总线音量直接乘进媒体增益，总线限幅按轨道逐节点压缩近似（导出是总线汇总后限幅）。
 */
export function samplePreviewAudioMixer(
  timeline: Pick<Timeline, "tracks" | "masterAudio" | "audioBuses">,
): PreviewAudioMixer {
  const snapshot = audioMixerSnapshot(timeline);
  const trackPans = new Map<string, number>();
  for (const track of snapshot.tracks) {
    if (track.pan !== 0) trackPans.set(track.trackId, track.pan);
  }
  const trackBuses = new Map<string, PreviewTrackBus>();
  for (const bus of audioBusSnapshot(timeline).buses) {
    // 没有实际效果的中性总线不进表，避免仅创建总线就多建一套 WebAudio 节点。
    if (!bus.muted && bus.gain === 1 && bus.limiter === undefined) continue;
    const entry: PreviewTrackBus = {
      busId: bus.busId,
      ...(bus.name !== undefined ? { name: bus.name } : {}),
      gain: bus.gain,
      muted: bus.muted,
      ...(bus.limiter !== undefined ? { limiter: bus.limiter } : {}),
    };
    for (const trackId of bus.trackIds) trackBuses.set(trackId, entry);
  }
  return {
    masterGain: snapshot.master.gain,
    ...(snapshot.master.limiter ? { masterLimiter: snapshot.master.limiter } : {}),
    trackPans,
    trackBuses,
  };
}

/** 舞台最外层主效果样式：整幅叠加，顺序在片段效果之后（片段效果挂在各自图层上）。 */
export function sampleMasterEffectStyle(timeline: Pick<Timeline, "masterEffects">): TimelineEffectPreviewStyle {
  return masterEffectPreviewStyle(timeline);
}

/** 预览是否需要把该媒体接入 WebAudio：主总线有增益/限幅、轨道有声像/总线，或单元素音量 > 1。 */
export function needsPreviewAudioGraph(
  mixer: PreviewAudioMixer,
  trackPan: number,
  volume: number,
  trackBus?: PreviewTrackBus,
): boolean {
  // 进表的总线都实际改变电平/静音/限幅，只要存在就必须建图，不能交给原生媒体音量。
  if (trackBus) return true;
  return mixer.masterGain !== 1 || mixer.masterLimiter !== undefined || trackPan !== 0 || volume > 1;
}

export interface TimelineFrame {
  tick: number;
  seconds: number;
  /** 按轨道数组顺序（0 为最上层）返回，渲染时用 trackIndex 控制 z-index。 */
  layers: SampledLayer[];
  audios: SampledAudio[];
  /** 所有可见层中最大的黑遮罩强度。 */
  blackOpacity: number;
  /** 接缝转场无法按声明参数采样时的降级说明；没有降级时不写该字段。 */
  warnings?: string[];
}

interface TransitionSample {
  opacityMultiplier: number;
  offsetX: number;
  offsetY: number;
  clipPath?: string;
  blackOpacity: number;
}

/** 一条接缝转场在某一侧片段上的采样窗口；左右片段各持一份，role 区分进出画方向。 */
interface SeamRenderPlan {
  seam: TimelineSeamTransition;
  role: "left" | "right";
  /** 窗口起止（timeline tick）。 */
  windowStartTicks: number;
  windowEndTicks: number;
  easing: TimelineEasing;
  direction: "left" | "right" | "up" | "down";
}

interface SeamPlanResult {
  byClipId: Map<string, SeamRenderPlan[]>;
  warnings: string[];
}

const visualTrackKinds: readonly TimelineTrack["kind"][] = ["video", "text", "effect"];
const audioTrackKinds: readonly TimelineTrack["kind"][] = ["audio"];

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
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

/** 片段是否带速度曲线（至少两个控制点）；没有曲线时沿用恒定 speed 映射。 */
function hasTimeMap(clip: TimelineClip): boolean {
  return (clip.timeMap?.length ?? 0) >= 2;
}

/** 速度曲线片段在时间轴局部 tick 处所在分段的播放倍率；边界归后一段。 */
function timeMapSpeedAt(segments: readonly TimelineTimeMapSegment[], localTicks: number): number {
  for (const segment of segments) {
    const endTicks = segment.startTicks + segment.durationTicks;
    if (localTicks >= segment.startTicks && localTicks < endTicks) return segment.speed;
  }
  return segments.length ? segments[segments.length - 1]!.speed : 1;
}

/** 速度曲线各段播放率是否一致：一致时单一 playbackRate 仍能表达，不需要逐帧 seek。 */
function timeMapSpeedVaries(segments: readonly TimelineTimeMapSegment[]): boolean {
  const first = segments[0]?.speed ?? 1;
  return segments.some(segment => Math.abs(segment.speed - first) > 1e-9);
}

/** 时间轴上属于多机位角度的片段 id；没有多机位组时为空集。 */
function multicamAngleClipIds(timeline: Timeline): Set<string> {
  const clipIds = new Set<string>();
  for (const group of timeline.multicamGroups ?? []) {
    for (const angle of group.angles) clipIds.add(angle.clipId);
  }
  return clipIds;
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
  const entry = evaluateEasing(easing, entryProgress);
  const exit = evaluateEasing(easing, exitProgress);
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

/**
 * 解析可预览的接缝转场窗口。
 * ACT: 与导出口径一致——缺少源时长、源余量不足或片段带倒放/定格时按「无接缝」降级并给 warning，
 * 不静默画出导出无法还原的画面；合法文档里这些情况已被保存校验拦住，这里只兜底旧数据与手改文件。
 */
function resolveSeamRenderPlans(timeline: Timeline): SeamPlanResult {
  const byClipId = new Map<string, SeamRenderPlan[]>();
  const warnings: string[] = [];
  const seams = timeline.seamTransitions;
  if (!seams?.length) return { byClipId, warnings };
  const located = new Map<string, { track: TimelineTrack; clip: TimelineClip }>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) located.set(clip.id, { track, clip });
  }
  const pushPlan = (clipId: string, plan: SeamRenderPlan) => {
    const list = byClipId.get(clipId) ?? [];
    list.push(plan);
    byClipId.set(clipId, list);
  };
  for (const seam of seams) {
    const left = located.get(seam.leftClipId);
    const right = located.get(seam.rightClipId);
    if (!left || !right) continue;
    if (left.track.id !== right.track.id || left.track.kind !== "video") continue;
    const leftKind = left.clip.assetRef.kind;
    const rightKind = right.clip.assetRef.kind;
    if ((leftKind !== "video" && leftKind !== "image") || (rightKind !== "video" && rightKind !== "image")) continue;
    if (left.clip.reverse === true || left.clip.freeze === true || right.clip.reverse === true || right.clip.freeze === true) continue;
    const className = `接缝转场「${left.clip.name || left.clip.assetRef.assetId}」与「${right.clip.name || right.clip.assetRef.assetId}」`;
    const seamTicks = left.clip.start.ticks + left.clip.duration.ticks;
    if (seamTicks !== right.clip.start.ticks) continue;
    if (seam.duration.ticks <= 0 || seam.duration.ticks > left.clip.duration.ticks || seam.duration.ticks > right.clip.duration.ticks) continue;
    // ACT: 速度曲线只定义在片段源窗口内，接缝转场需要窗口外的延伸画面；无法精确采样时按无转场处理并说明。
    if (hasTimeMap(left.clip) || hasTimeMap(right.clip)) {
      warnings.push(`${className}一侧片段带速度曲线，接缝延伸超出速度曲线范围，预览已按无转场处理`);
      continue;
    }
    const window = resolveSeamTransitionWindow(seam);
    if (leftKind === "video") {
      const sourceDuration = left.clip.assetRef.sourceDuration;
      if (!sourceDuration) {
        warnings.push(`${className}缺少左侧片段源时长，预览已按无转场处理`);
        continue;
      }
      const required = timelineTicksToSourceTicks(window.leftExtensionTicks, clipSpeed(left.clip));
      if (sourceDuration.ticks - left.clip.trimOut.ticks < required) {
        warnings.push(`${className}左侧源尾部余量不足，预览已按无转场处理`);
        continue;
      }
    }
    if (rightKind === "video") {
      const sourceDuration = right.clip.assetRef.sourceDuration;
      if (!sourceDuration) {
        warnings.push(`${className}缺少右侧片段源时长，预览已按无转场处理`);
        continue;
      }
      const required = timelineTicksToSourceTicks(window.rightExtensionTicks, clipSpeed(right.clip));
      if (right.clip.trimIn.ticks < required) {
        warnings.push(`${className}右侧源头部余量不足，预览已按无转场处理`);
        continue;
      }
    }
    // 缺省缓动与导出同口径：crossDissolve 用 easeInOut，wipe/slide 用 linear；wipe/slide 缺方向时按 left。
    const easing = seam.easing ?? (seam.kind === "crossDissolve" ? "easeInOut" : "linear");
    const direction = seam.direction ?? "left";
    const base = {
      seam,
      windowStartTicks: seamTicks + window.startOffsetTicks,
      windowEndTicks: seamTicks + window.endOffsetTicks,
      easing,
      direction,
    } as const;
    pushPlan(left.clip.id, { ...base, role: "left" });
    pushPlan(right.clip.id, { ...base, role: "right" });
  }
  return { byClipId, warnings };
}

/**
 * 接缝窗口内的画面叠加：left 保持不透明、right 按进度叠上来（source-over 线性叠化），
 * wipe 只给 right 加遮罩，slide 让 left 滑出、right 从反方向滑入。
 */
function sampleSeamTransition(plan: SeamRenderPlan, tick: number): TransitionSample {
  const span = plan.windowEndTicks - plan.windowStartTicks;
  const progress = span > 0 ? clamp01((tick - plan.windowStartTicks) / span) : 1;
  const eased = evaluateEasing(plan.easing, progress);
  const none: TransitionSample = { opacityMultiplier: 1, offsetX: 0, offsetY: 0, blackOpacity: 0 };
  if (plan.seam.kind === "crossDissolve") {
    return plan.role === "right" ? { ...none, opacityMultiplier: eased } : none;
  }
  if (plan.seam.kind === "wipe") {
    if (plan.role === "left") return none;
    const hidden = `${(1 - eased) * 100}%`;
    const clipPath = plan.direction === "right"
      ? `inset(0 0 0 ${hidden})`
      : plan.direction === "up"
        ? `inset(${hidden} 0 0 0)`
        : plan.direction === "down"
          ? `inset(0 0 ${hidden} 0)`
          : `inset(0 ${hidden} 0 0)`;
    return { ...none, clipPath };
  }
  // slide：direction 是运动方向。右侧从反方向进场（+1 → 0），左侧沿运动方向退场（0 → -1）。
  const sign = plan.direction === "left" || plan.direction === "up" ? 1 : -1;
  const along = plan.role === "right" ? sign * (1 - eased) : -sign * eased;
  const onY = plan.direction === "up" || plan.direction === "down";
  return { ...none, offsetX: onY ? 0 : along, offsetY: onY ? along : 0 };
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

function sampleAudioFadeGain(clip: TimelineClip, localTicks: number): number {
  const duration = clip.duration.ticks;
  if (duration <= 0) return 1;
  const transitionFade = clip.transition && (clip.transition.kind === "fade" || clip.transition.kind === "dipToBlack")
    ? Math.min(clip.transition.duration.ticks, Math.floor(duration / 2))
    : 0;
  const fadeIn = clip.audioFade ? Math.min(clip.audioFade.fadeIn?.ticks ?? 0, duration) : transitionFade;
  const fadeOut = clip.audioFade ? Math.min(clip.audioFade.fadeOut?.ticks ?? 0, duration) : transitionFade;
  let gain = 1;
  // 导出侧 afade 是线性包络；预览也用线性，避免“听见的淡变”与成片不一致。
  if (fadeIn > 0) gain *= clamp01(localTicks / fadeIn);
  if (fadeOut > 0) gain *= clamp01((duration - localTicks) / fadeOut);
  return gain;
}

/** 片段音频效果增益（dB）换算成线性倍数；无效果时返回 1，与导出 volume 滤镜同口径。 */
function sampleEffectGain(clip: TimelineClip): number {
  let gain = 1;
  for (const instance of clip.effects ?? []) {
    if (instance.enabled === false || instance.effectId !== "gain") continue;
    const def = findTimelineEffect(instance.effectId);
    if (!def || def.scope !== "audio") continue;
    const params = normalizeTimelineEffectParams(def, instance.params);
    const decibel = typeof params.gain === "number" && Number.isFinite(params.gain) ? params.gain : 0;
    gain *= 10 ** (decibel / 20);
  }
  return gain;
}

function sampleVolume(clip: TimelineClip, track: TimelineTrack, localTicks: number): number {
  const clipVolume = curveValue(clip, "volume", localTicks, clip.volume ?? 1);
  // ACT: 音频效果增益叠加在片段音量、轨道音量与淡变之后，与导出滤镜链的顺序无关（都是乘法）。
  return Math.max(0, clipVolume * (track.volume ?? 1) * sampleAudioFadeGain(clip, localTicks) * sampleEffectGain(clip));
}

/** 片段是否带声音：音频资产总是有声音，视频资产按原声处理，图片/文字没有声音。 */
function clipHasAudio(clip: TimelineClip): boolean {
  return clip.assetRef.kind === "audio" || clip.assetRef.kind === "video";
}

/**
 * 自动闪避的预览增益。
 *
 * ACT: 采样是纯函数、拿不到未来信息，attack/release 用“当前是否被触发 + 最近一次触发结束时间”近似：
 * 触发片段刚开始时按 attack 线性压到 amountDb，片段结束后按 release 线性恢复。
 * 导出用 sidechaincompress 按真实电平压缩，因此这里只是包络近似；thresholdDb/ratio 不参与预览。
 */
function sampleDuckingGain(timeline: Timeline, track: TimelineTrack, tick: number): number {
  const ducking = track.ducking;
  if (!ducking) return 1;
  const trigger = timeline.tracks.find(item => item.id === ducking.triggerTrackId);
  if (!trigger) return 1;
  // 隐藏/静音/被 solo 排除的触发轨不出声，不产生闪避；与 sampleTimeline 的听声口径一致。
  if (trigger.kind !== "audio" && trigger.kind !== "video") return 1;
  if (trigger.hidden || trigger.muted || !isTrackAudibleUnderSolo(timeline, trigger)) return 1;
  // ACT: 触发轨所在总线静音时它不出声，预览也不能产生闪避（与导出 ducking-trigger-missing 回退同口径）。
  if (trigger.busId && timeline.audioBuses?.find(bus => bus.id === trigger.busId)?.muted === true) return 1;
  const resolved = resolveTimelineDucking(ducking);
  const duckedGain = 10 ** (resolved.amountDb / 20);
  const ticksPerMs = timeline.timebase / 1000;
  const active = trigger.clips.find(clip => clipHasAudio(clip) && isClipActive(clip, tick));
  if (active) {
    const attackTicks = resolved.attackMs * ticksPerMs;
    if (attackTicks <= 0) return duckedGain;
    const elapsed = tick - active.start.ticks;
    return elapsed >= attackTicks ? duckedGain : 1 + (duckedGain - 1) * (elapsed / attackTicks);
  }
  const releaseTicks = resolved.releaseMs * ticksPerMs;
  if (releaseTicks <= 0) return 1;
  let lastEnd = -1;
  for (const clip of trigger.clips) {
    if (!clipHasAudio(clip) || clip.enabled === false) continue;
    const end = clip.start.ticks + clip.duration.ticks;
    if (end <= tick && end > lastEnd) lastEnd = end;
  }
  if (lastEnd < 0) return 1;
  const elapsed = tick - lastEnd;
  if (elapsed >= releaseTicks) return 1;
  return duckedGain + (1 - duckedGain) * (elapsed / releaseTicks);
}

function assetName(clip: TimelineClip): string {
  return clip.name || clip.assetRef.assetId;
}

/**
 * 嵌套序列在预览里只是占位：没有媒体地址，只带显示名；不伪造内部画面或声音。
 * ACT: 其余资产沿用原字段，嵌套片段的 name/text 不回落到 assetId，避免界面显示内部标识符。
 */
function nestedDisplayName(clip: TimelineClip): string | undefined {
  if (clip.assetRef.kind !== "timeline") return undefined;
  return clip.assetRef.timelineName ?? clip.name ?? clip.assetRef.canvasPath ?? "嵌套序列";
}

function baseAssetFields(clip: TimelineClip) {
  const nestedName = nestedDisplayName(clip);
  const text = nestedName === undefined ? clip.text ?? clip.name : undefined;
  return {
    clipId: clip.id,
    assetKind: clip.assetRef.kind,
    name: nestedName ?? assetName(clip),
    ...(text !== undefined ? { text } : {}),
    ...(nestedName !== undefined ? { nestedName } : {}),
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
  let hasNestedLayer = false;
  const seamPlans = resolveSeamRenderPlans(timeline);
  // ACT: 多机位同一时刻只保留活动角度的画面与原声；无多机位组时不计算、不新增字段，采样结果与改动前一致。
  const angleClipIds = multicamAngleClipIds(timeline);
  const activeAngleClipIds = angleClipIds.size ? activeMulticamClipIds(timeline, safeTick) : undefined;

  timeline.tracks.forEach((track, trackIndex) => {
    // ACT: solo 与导出共用 nodeShared 判定，预览与成片同一口径；muted/hidden 照旧优先收窄。
    const visual = visualTrackKinds.includes(track.kind) && !track.hidden && isTrackVisibleUnderSolo(timeline, track);
    const audible = !track.hidden && !track.muted && (audioTrackKinds.includes(track.kind) || track.kind === "video") && isTrackAudibleUnderSolo(timeline, track);
    if (!visual && !audible) return;
    // ACT: 自动闪避按轨道算一次；无 ducking 的轨道不写 ducking 字段，采样结果与改动前逐字节一致。
    const duckingGain = sampleDuckingGain(timeline, track, safeTick);
    for (const clip of track.clips) {
      const active = isClipActive(clip, safeTick);
      // ACT: 接缝窗口内左右片段都要出画：左片段用自身范围之后的源、右片段用自身范围之前的源，
      // 因此即使片段自身时间范围不含当前 tick 也要采样；窗口外的采样行为与改动前完全一致。
      const seamPlan = seamPlans.byClipId.get(clip.id)?.find(plan => safeTick >= plan.windowStartTicks && safeTick < plan.windowEndTicks);
      if (!active && !seamPlan) continue;
      // ACT: 多机位非活动角度不出画面也不出原声；活动角度切换在窗口边界按 tick 精确切换。
      if (activeAngleClipIds && angleClipIds.has(clip.id) && !activeAngleClipIds.has(clip.id)) continue;
      const localTicks = safeTick - clip.start.ticks;
      const localSeconds = localTicks / timeline.timebase;
      const timeMapSegments = hasTimeMap(clip) ? deriveTimeMapSegments(clip) : undefined;
      // ACT: 速度曲线片段按当前分段倍率播放；分段倍率不一致时单一 playbackRate 无法表达，改为逐帧 seek 到插值位置。
      const speed = timeMapSegments ? timeMapSpeedAt(timeMapSegments, localTicks) : clipSpeed(clip);
      const seekTimeMapEveryFrame = Boolean(timeMapSegments && timeMapSpeedVaries(timeMapSegments));
      // ACT: 变速片段的源媒体按 speed 倍速推进；播放侧同步设置 playbackRate=speed，预览时长与导出一致。
      const trimInSeconds = mediaTimeToSeconds(clip.trimIn);
      const forwardSeconds = trimInSeconds + localSeconds * speed;
      // ACT: 倒放把源窗口镜像：trimOut - localSeconds × speed；定格画面恒停在入点一帧，声音仍按原窗口推进。
      const rawSourceSeconds = timeMapSegments
        ? sampleTimeMapSourceTicks(clip, localTicks) / timeline.timebase
        : clip.reverse === true
          ? mediaTimeToSeconds(clip.trimOut) - localSeconds * speed
          : clip.freeze === true ? trimInSeconds : forwardSeconds;
      // 接缝延伸采样可能落在源起点之前（源时长未知的旧数据），夹到 0 避免向媒体元素 seek 负数。
      const sourceSeconds = seamPlan ? Math.max(0, rawSourceSeconds) : rawSourceSeconds;
      const audioSourceSeconds = clip.reverse === true || timeMapSegments ? rawSourceSeconds : forwardSeconds;
      if (visual) {
        // ACT: 接缝窗口内由接缝转场接管画面叠加，片段自身的入场/出场转场在窗口内让位。
        const transition = seamPlan ? sampleSeamTransition(seamPlan, safeTick) : sampleTransition(clip, localTicks);
        const transform = sampleTransform(clip, localTicks, transition);
        const trackOpacity = clamp01(track.opacity ?? 1);
        layers.push({
          ...baseAssetFields(clip),
          trackId: track.id,
          trackIndex,
          trackKind: track.kind,
          localSeconds,
          sourceSeconds,
          speed,
          ...(clip.reverse === true || clip.freeze === true || seekTimeMapEveryFrame ? { seekEveryFrame: true } : {}),
          ...(clip.freeze === true ? { holdFrame: true } : {}),
          transform,
          opacity: clamp01(transform.opacity * transition.opacityMultiplier * trackOpacity),
          offsetX: transition.offsetX,
          offsetY: transition.offsetY,
          ...(transition.clipPath !== undefined ? { clipPath: transition.clipPath } : {}),
          blackOpacity: transition.blackOpacity,
          trackOpacity,
        });
        if (transition.blackOpacity > blackOpacity) blackOpacity = transition.blackOpacity;
        // ACT: 嵌套序列预览只画占位层；是否出现决定本帧是否提示「导出会展开为真实内容」。
        if (clip.assetRef.kind === "timeline") hasNestedLayer = true;
      }
      // ACT: 嵌套序列在预览里没有可播放的媒体，也不合成内部声音；不出音频条目，避免伪造内容。
      if (audible && active && clip.assetRef.kind !== "timeline") {
        const volume = sampleVolume(clip, track, localTicks);
        audios.push({
          ...baseAssetFields(clip),
          trackId: track.id,
          trackKind: track.kind,
          localSeconds,
          sourceSeconds: audioSourceSeconds,
          speed,
          ...(clip.reverse === true || seekTimeMapEveryFrame ? { seekEveryFrame: true } : {}),
          ...(track.ducking ? { volume: volume * duckingGain, ducking: duckingGain } : { volume }),
        });
      }
    }
  });

  const warnings = [...seamPlans.warnings];
  // ACT: 占位提示只在含嵌套片段的帧出现；导出侧会把嵌套展开为真实内容，两者不是同一份素材。
  if (hasNestedLayer) warnings.push("嵌套序列在预览中是占位，导出会展开为真实内容");
  return {
    tick: safeTick,
    seconds: safeTick / timeline.timebase,
    layers,
    audios,
    blackOpacity,
    ...(warnings.length ? { warnings } : {}),
  };
}
