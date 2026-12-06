<template>
  <div
    class="previewCard"
    data-timeline-preview
    :data-preview-playing="playing ? 'true' : 'false'"
    :data-frame-tick="frame.tick">
    <header class="previewHeader">
      <span class="previewTitle">预览</span>
      <span class="previewTime" data-preview-timecode>{{ currentLabel }} / {{ totalLabel }}</span>
      <span class="previewState" :class="{ live: playing }">{{ playing ? "播放中" : "已暂停" }}</span>
    </header>

    <div v-if="playbackNotice" class="previewNotice" role="status">需要注意：{{ playbackNotice }}</div>

    <div
      class="previewStage"
      data-preview-stage
      :data-frame-tick="frame.tick"
      :data-preview-aspect="previewAspect"
      :style="{ '--previewAspect': previewAspect }"
      :data-black-opacity="frame.blackOpacity.toFixed(3)">
      <div
        v-for="item in visualItems"
        :key="item.clipId"
        class="previewLayer"
        :style="layerStyle(item.clipId)"
        :data-layer-clip-id="item.clipId"
        :data-layer-kind="item.assetKind"
        :data-layer-opacity="layerValue(item.clipId, 'opacity')"
        :data-layer-x="layerValue(item.clipId, 'positionX')"
        :data-source-seconds="layerValue(item.clipId, 'sourceSeconds')">
        <video
          v-if="item.assetKind === 'video' && !item.missing"
          :ref="element => setVideoRef(item.clipId, element)"
          class="layerMedia"
          :src="item.url"
          playsinline
          :preload="preloadOf(item.clipId)"
          @loadedmetadata="onVideoMetadata(item.clipId, $event)"
          @error="reportMediaError(item.clipId)" />
        <img v-else-if="item.assetKind === 'image' && !item.missing" class="layerMedia" :src="item.url" alt="" @load="onImageLoad(item.clipId, $event)" @error="reportMediaError(item.clipId)" />
        <div v-else-if="item.assetKind === 'text'" class="layerText">{{ item.name }}</div>
        <span v-if="item.missing" class="layerMissing" data-layer-missing>资产缺失</span>
        <span v-else-if="!item.url && item.assetKind !== 'text'" class="layerMissing">资产待解析</span>
      </div>

      <div class="blackVeil" :style="{ opacity: frame.blackOpacity }" data-preview-black />
      <div v-if="!frame.layers.length && visualItems.length" class="stageGap" data-preview-gap>黑场</div>
      <div v-if="!visualItems.length" class="stageEmpty">时间轴暂无可预览画面</div>
    </div>

    <div class="previewTransport">
      <el-button
        circle
        size="small"
        type="primary"
        :icon="playing ? IconPlayerPause : IconPlayerPlay"
        :aria-label="playing ? '暂停' : '播放'"
        data-preview-toggle
        @click="togglePlay" />
      <el-button text size="small" data-preview-final-mix @click="playFinalMix">试听成片混音</el-button>
      <el-button circle size="small" :icon="IconPlayerSkipBack" aria-label="回到开头" data-preview-rewind @click="seekToStart" />
      <span class="transportHint" data-preview-stats>{{ frame.layers.length }} 层 · {{ frame.audios.length }} 音频</span>
    </div>

    <audio
      v-for="item in audioItems"
      :key="item.clipId"
      :ref="element => setAudioRef(item.clipId, element)"
      :src="item.url"
      :preload="preloadOf(item.clipId)"
      @loadedmetadata="onAudioMetadata(item.clipId, $event)"
      @error="reportMediaError(item.clipId)" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, shallowRef, watch } from "vue";
import { IconPlayerPause, IconPlayerPlay, IconPlayerSkipBack } from "@tabler/icons-vue";
import { computeTimelineDuration, createMediaTime, formatTimecode, type Timeline } from "@easyvideogen/node-shared/timeline";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { useWorkspaceStore } from "@/stores/workspace";
import { sampleTimeline, type SampledLayer, type TimelineFrame } from "./timelinePlayback";
import { isClipAssetPlayable, type ClipAssetState } from "./timelineAssetLifecycle";

const props = defineProps<{ timeline: Timeline; assetStates?: Record<string, ClipAssetState>; preferredAspect?: string }>();
const playheadTicks = defineModel<number>("playheadTicks", { required: true });
const playing = defineModel<boolean>("playing", { required: true });

interface MediaItem {
  clipId: string;
  assetKind: Timeline["tracks"][number]["clips"][number]["assetRef"]["kind"];
  name: string;
  path?: string;
  url?: string;
  missing?: boolean;
}

const visualKinds = ["video", "text", "effect"] as const;
const workspace = useWorkspaceStore();
const directory = computed(() => workspace.project?.directory ?? "");
const files = computed(() => directory.value ? useWorkspaceFiles(directory.value) : undefined);

const durationTicks = computed(() => computeTimelineDuration(props.timeline).ticks);
const frame = shallowRef<TimelineFrame>(sampleTimeline(props.timeline, playheadTicks.value));
const mediaAspects = reactive(new Map<string, number>());
function ratioValue(value: string | undefined) {
  const match = value?.trim().match(/^(\d+)\s*[:/]\s*(\d+)$/);
  if (!match) return undefined;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  return numerator > 0 && denominator > 0 ? numerator / denominator : undefined;
}
const previewAspect = computed(() => {
  // 目标画幅来自节点请求比例，优先于浏览器对 anamorphic 视频的像素宽高判断。
  const preferred = ratioValue(props.preferredAspect);
  if (preferred) return `${preferred.toFixed(6)} / 1`;
  for (const layer of frame.value.layers) {
    if (layer.assetKind !== "video" && layer.assetKind !== "image") continue;
    const aspect = mediaAspects.get(layer.clipId);
    if (aspect) return `${aspect.toFixed(6)} / 1`;
  }
  return "16 / 9";
});
const layerMap = shallowRef(new Map<string, SampledLayer>());
const audioMap = shallowRef(new Map<string, TimelineFrame["audios"][number]>());
/** 只预热当前片段与下一个开始的片段；其余媒体保持 metadata，避免整条时间轴同时拉流。 */
const warmClipIds = shallowRef(new Set<string>());
let warmSignature = "";
let warmInitialized = false;
let activeMediaSignature = "";
const playbackNotice = shallowRef("");

const videoElements = new Map<string, HTMLVideoElement>();
const audioElements = new Map<string, HTMLAudioElement>();
const audioGains = new WeakMap<HTMLMediaElement, GainNode>();
const audioSources = new WeakSet<HTMLMediaElement>();
let audioContext: AudioContext | undefined;

const visualItems = computed(() => {
  const result: MediaItem[] = [];
  for (const track of props.timeline.tracks) {
    if (track.hidden || !(visualKinds as readonly string[]).includes(track.kind)) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false || clip.assetRef.kind === "audio") continue;
      const missing = !isClipAssetPlayable(props.assetStates ?? {}, clip.id);
      result.push({
        clipId: clip.id,
        assetKind: clip.assetRef.kind,
        name: clip.name || clip.assetRef.assetId,
        ...(clip.assetRef.path !== undefined ? { path: clip.assetRef.path } : {}),
        url: missing ? undefined : resolveUrl(clip.assetRef.path),
        ...(missing ? { missing: true } : {}),
      });
    }
  }
  return result;
});

const audioItems = computed(() => {
  const result: MediaItem[] = [];
  for (const track of props.timeline.tracks) {
    if (track.kind !== "audio" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false || !isClipAssetPlayable(props.assetStates ?? {}, clip.id)) continue;
      result.push({
        clipId: clip.id,
        assetKind: clip.assetRef.kind,
        name: clip.name || clip.assetRef.assetId,
        ...(clip.assetRef.path !== undefined ? { path: clip.assetRef.path } : {}),
        url: resolveUrl(clip.assetRef.path),
      });
    }
  }
  return result;
});

const currentLabel = computed(() => formatTimecode(createMediaTime(frame.value.tick, props.timeline.timebase), props.timeline.fps));
const totalLabel = computed(() => formatTimecode(createMediaTime(durationTicks.value, props.timeline.timebase), props.timeline.fps));

/**
 * 资产解析：路径无法解析时返回 undefined，
 * 预览层显示占位而不是抛出异常。
 */
function resolveUrl(path: string | undefined): string | undefined {
  const workspaceFiles = files.value;
  if (!path || !workspaceFiles) return undefined;
  try {
    return workspaceFiles.mediaUrl(path);
  } catch {
    return undefined;
  }
}

function rememberAspect(clipId: string, width: number, height: number) {
  if (!width || !height) return;
  const aspect = width / height;
  if (Math.abs((mediaAspects.get(clipId) ?? 0) - aspect) < 1e-6) return;
  mediaAspects.set(clipId, aspect);
}

function onVideoMetadata(clipId: string, event: Event) {
  const element = event.currentTarget as HTMLVideoElement;
  rememberAspect(clipId, element.videoWidth, element.videoHeight);
  syncSingleMedia(clipId, element);
}

function onAudioMetadata(clipId: string, event: Event) {
  syncSingleMedia(clipId, event.currentTarget as HTMLAudioElement);
}

function onImageLoad(clipId: string, event: Event) {
  const element = event.currentTarget as HTMLImageElement;
  rememberAspect(clipId, element.naturalWidth, element.naturalHeight);
}

function resetMedia() {
  mediaAspects.clear();
}

watch(directory, () => {
  resetMedia();
  playbackNotice.value = "";
});

function setVideoRef(clipId: string, element: unknown) {
  if (element instanceof HTMLVideoElement) {
    videoElements.set(clipId, element);
    if (audioContext) setMediaVolume(element, audioMap.value.get(clipId)?.volume ?? 0);
  }
  else videoElements.delete(clipId);
}

function setAudioRef(clipId: string, element: unknown) {
  if (element instanceof HTMLAudioElement) {
    audioElements.set(clipId, element);
    if (audioContext) setMediaVolume(element, audioMap.value.get(clipId)?.volume ?? 0);
  }
  else audioElements.delete(clipId);
}

function applyFrame(next: TimelineFrame) {
  frame.value = next;
  // ACT: 复用 Map，避免每帧新建两张 Map；frame.value 变化已触发渲染，无需再替换引用。
  const layers = layerMap.value;
  layers.clear();
  for (const layer of next.layers) layers.set(layer.clipId, layer);
  const audios = audioMap.value;
  audios.clear();
  for (const audio of next.audios) audios.set(audio.clipId, audio);
  activeMediaSignature = mediaSignature(next);
  const clipSignature = clipSetSignature(next);
  // ACT: 预热只在当前/下一片段集合变化时重算，不在每一帧遍历整条时间轴；音量变化不触发预热重算。
  if (!warmInitialized || clipSignature !== warmSignature) {
    warmInitialized = true;
    warmSignature = clipSignature;
    updateWarmClips(next.tick);
  }
}

function clipSetSignature(next: TimelineFrame) {
  return `${next.layers.map(layer => layer.clipId).join(",")}|${next.audios.map(audio => audio.clipId).join(",")}`;
}

function mediaSignature(next: TimelineFrame) {
  // 音量保留两位小数纳入签名：音量动画变化时才重新同步，普通帧直接跳过媒体遍历。
  return `${clipSetSignature(next)}|${next.audios.map(audio => audio.volume.toFixed(2)).join(",")}`;
}

/**
 * 预热窗口只覆盖当前帧可见/可听的片段，以及时间轴上紧接着开始的一组片段。
 * 不在窗口内的媒体保持 preload="metadata"，避免整条时间轴同时解码和拉流。
 */
function updateWarmClips(tick: number) {
  const warm = new Set<string>();
  let upcomingStart = Number.POSITIVE_INFINITY;
  let upcoming: string[] = [];
  for (const track of props.timeline.tracks) {
    if (track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      if (tick >= clip.start.ticks && tick < clip.start.ticks + clip.duration.ticks) {
        warm.add(clip.id);
        continue;
      }
      if (clip.start.ticks <= tick) continue;
      if (clip.start.ticks < upcomingStart) {
        upcomingStart = clip.start.ticks;
        upcoming = [clip.id];
      } else if (clip.start.ticks === upcomingStart) {
        upcoming.push(clip.id);
      }
    }
  }
  for (const clipId of upcoming) warm.add(clipId);
  const current = warmClipIds.value;
  if (current.size === warm.size && [...warm].every(clipId => current.has(clipId))) return;
  warmClipIds.value = warm;
}

function preloadOf(clipId: string) {
  return warmClipIds.value.has(clipId) ? "auto" : "metadata";
}

function layerValue(clipId: string, field: "opacity" | "positionX" | "sourceSeconds"): string | number | undefined {
  const layer = layerMap.value.get(clipId);
  if (!layer) return undefined;
  if (field === "opacity") return layer.opacity.toFixed(3);
  if (field === "positionX") return layer.transform.positionX.toFixed(3);
  return layer.sourceSeconds.toFixed(3);
}

function layerStyle(clipId: string) {
  const layer = layerMap.value.get(clipId);
  if (!layer) return { visibility: "hidden" as const };
  const { transform } = layer;
  return {
    zIndex: String(100 + props.timeline.tracks.length - layer.trackIndex),
    opacity: String(layer.opacity),
    transform: `translate(${(transform.positionX - transform.anchorX) * 100}%, ${(transform.positionY - transform.anchorY) * 100}%) scale(${transform.scaleX}, ${transform.scaleY}) rotate(${transform.rotation}deg)`,
    transformOrigin: `${transform.anchorX * 100}% ${transform.anchorY * 100}%`,
    clipPath: layer.clipPath,
    visibility: layer.opacity <= 0.001 ? "hidden" as const : "visible" as const,
  };
}

let raf = 0;
let clockBaseTick = 0;
let clockBaseMs = 0;
let lastEmittedTick = -1;

const activeVideoIds = new Set<string>();
const activeAudioIds = new Set<string>();
const mediaVolumes = new WeakMap<HTMLMediaElement, number>();
// ACT: 每次暂停/跳转/重开播放都作废旧 play() Promise；迟到 rejection 不能把已经停止的播放报成失败。
let playbackGeneration = 0;
let syncingMedia = false;
let lastSyncedSignature = "";
let lastDriftCheckMs = 0;
// ACT: 漂移校正必须保留，但降为低频且防重入；1.2 秒一次、超过 0.35 秒才 seek，避免打断解码。
const driftCheckIntervalMs = 1200;
const driftToleranceSeconds = 0.35;

function startClock(tick: number) {
  clockBaseTick = Math.max(0, Math.round(tick));
  clockBaseMs = performance.now();
}

function seekElement(element: HTMLMediaElement, target: number) {
  try {
    element.currentTime = target;
  } catch {
    // 元数据尚未加载时浏览器会忽略本次 seek，loadedmetadata 会再次同步。
  }
}

/** 目标与当前时间接近时不重复 seek；重复写入 currentTime 会打断解码并制造卡顿。 */
function seekIfNeeded(element: HTMLMediaElement, target: number) {
  if (Math.abs(element.currentTime - target) < 0.01) return;
  seekElement(element, target);
}

function setMediaVolume(element: HTMLMediaElement, volume: number) {
  const safeVolume = Math.max(0, volume);
  if (audioContext) {
    let gain = audioGains.get(element);
    if (!gain && !audioSources.has(element)) {
      const source = audioContext.createMediaElementSource(element);
      audioSources.add(element);
      gain = audioContext.createGain();
      source.connect(gain);
      gain.connect(audioContext.destination);
      audioGains.set(element, gain);
    }
    if (gain) {
      gain.gain.value = safeVolume;
      element.volume = 1;
      return;
    }
  }
  element.volume = Math.min(1, safeVolume);
}

function applyMediaVolume(element: HTMLMediaElement, volume: number) {
  const safeVolume = Math.max(0, volume);
  if (mediaVolumes.get(element) === safeVolume) return;
  mediaVolumes.set(element, safeVolume);
  setMediaVolume(element, safeVolume);
}

function startAudioRouting() {
  if (typeof window.AudioContext !== "function") return;
  audioContext ??= new AudioContext();
  for (const [clipId, element] of videoElements) setMediaVolume(element, audioMap.value.get(clipId)?.volume ?? 0);
  for (const [clipId, element] of audioElements) setMediaVolume(element, audioMap.value.get(clipId)?.volume ?? 0);
  void audioContext.resume().catch(() => {
    playbackNotice.value = "无法启动音频混音，请重试播放";
  });
}

/**
 * 媒体同步：显式拖动、开始播放和片段激活时 seek；播放中只在低频检查发现明显漂移时校正。
 * 主时钟仍是唯一计时依据；媒体元素自身的 currentTime 不参与播放头推进。
 * 防重入 + 签名跳过保证每帧不会重复遍历全部媒体。
 */
function syncMedia(forceSeek = false) {
  if (syncingMedia) return;
  const now = performance.now();
  const signature = activeMediaSignature;
  const driftDue = playing.value && now - lastDriftCheckMs >= driftCheckIntervalMs;
  if (!forceSeek && signature === lastSyncedSignature && !driftDue) return;
  syncingMedia = true;
  try {
    if (forceSeek || driftDue) lastDriftCheckMs = now;
    const correctDrift = playing.value && (forceSeek || driftDue);
    for (const [clipId, element] of videoElements) {
      const layer = layerMap.value.get(clipId);
      if (!layer) {
        activeVideoIds.delete(clipId);
        if (!element.paused) element.pause();
        continue;
      }
      const newlyActive = !activeVideoIds.has(clipId);
      activeVideoIds.add(clipId);
      applyMediaVolume(element, audioMap.value.get(clipId)?.volume ?? 0);
      if (forceSeek || newlyActive) seekIfNeeded(element, layer.sourceSeconds);
      else if (correctDrift && !element.paused && Math.abs(element.currentTime - layer.sourceSeconds) > driftToleranceSeconds) {
        seekElement(element, layer.sourceSeconds);
      }
      if (playing.value) playMedia(element, clipId);
      else if (!element.paused) element.pause();
    }

    for (const [clipId, element] of audioElements) {
      const audio = audioMap.value.get(clipId);
      if (!audio) {
        activeAudioIds.delete(clipId);
        if (!element.paused) element.pause();
        continue;
      }
      const newlyActive = !activeAudioIds.has(clipId);
      activeAudioIds.add(clipId);
      applyMediaVolume(element, audio.volume);
      if (forceSeek || newlyActive) seekIfNeeded(element, audio.sourceSeconds);
      else if (correctDrift && !element.paused && Math.abs(element.currentTime - audio.sourceSeconds) > driftToleranceSeconds) {
        seekElement(element, audio.sourceSeconds);
      }
      if (playing.value) playMedia(element, clipId);
      else if (!element.paused) element.pause();
    }
    lastSyncedSignature = signature;
  } finally {
    syncingMedia = false;
  }
}

/** 元数据到达时只同步该媒体；非当前片段加载完成不得影响正在播放的媒体。 */
function syncSingleMedia(clipId: string, element: HTMLMediaElement) {
  const layer = layerMap.value.get(clipId);
  const audio = audioMap.value.get(clipId);
  if (!layer && !audio) return;
  const sourceSeconds = layer?.sourceSeconds ?? audio?.sourceSeconds;
  if (sourceSeconds === undefined) return;
  applyMediaVolume(element, audio?.volume ?? 0);
  seekIfNeeded(element, sourceSeconds);
  if (playing.value) playMedia(element, clipId);
}

function isCurrentMedia(clipId: string) {
  return layerMap.value.has(clipId) || audioMap.value.has(clipId);
}

function playMedia(element: HTMLMediaElement, clipId: string) {
  if (!element.paused) return;
  const generation = playbackGeneration;
  void element.play().catch(error => {
    // ACT: 主动暂停、拖动播放头或切换片段产生的 AbortError 是正常控制流，不进入失败提示。
    if (generation !== playbackGeneration) return;
    if (error instanceof DOMException && error.name === "AbortError") return;
    reportPlaybackBlocked(error, clipId);
  });
}

function reportPlaybackBlocked(error: unknown, clipId: string) {
  // ACT: 只有仍在播放、且该媒体仍是当前层时才提示；已暂停后的迟到 rejection 只记录诊断。
  if (!playing.value || !isCurrentMedia(clipId)) {
    console.info("[预览] 忽略已停止播放的媒体异常", error);
    return;
  }
  console.warn("预览播放没有继续", error);
  playbackNotice.value = error instanceof DOMException && error.name === "NotAllowedError"
    ? "浏览器阻止了自动播放，请点击播放按钮重新开始"
    : "当前片段暂时无法播放，请点击播放重试。";
  playing.value = false;
  pauseAll();
}

function reportMediaError(clipId: string) {
  if (!playing.value || !isCurrentMedia(clipId)) {
    console.info("[预览] 忽略非当前或已暂停媒体的加载错误", clipId);
    return;
  }
  playbackNotice.value = "当前片段暂时无法播放，请检查资产文件后重试。";
  playing.value = false;
  pauseAll();
}

function pauseAll() {
  for (const element of videoElements.values()) if (!element.paused) element.pause();
  for (const element of audioElements.values()) if (!element.paused) element.pause();
}

function clockLoop() {
  if (!playing.value) return;
  const end = durationTicks.value;
  const tick = Math.round(clockBaseTick + ((performance.now() - clockBaseMs) * props.timeline.timebase) / 1000);
  if (end <= 0 || tick >= end) {
    const finalTick = Math.max(0, end);
    lastEmittedTick = finalTick;
    playheadTicks.value = finalTick;
    applyFrame(sampleTimeline(props.timeline, Math.max(0, end - 1)));
    syncMedia(true);
    playing.value = false;
    return;
  }
  lastEmittedTick = tick;
  playheadTicks.value = tick;
  applyFrame(sampleTimeline(props.timeline, tick));
  syncMedia();
  raf = requestAnimationFrame(clockLoop);
}

function primeAt(tick: number) {
  const snapshot = sampleTimeline(props.timeline, tick);
  applyFrame(snapshot);
  for (const layer of snapshot.layers) {
    const element = videoElements.get(layer.clipId);
    if (!element) continue;
    seekElement(element, layer.sourceSeconds);
    playMedia(element, layer.clipId);
  }
  for (const audio of snapshot.audios) {
    const element = audioElements.get(audio.clipId);
    if (!element) continue;
    setMediaVolume(element, audio.volume);
    seekElement(element, audio.sourceSeconds);
    playMedia(element, audio.clipId);
  }
}

function togglePlay() {
  if (playing.value) {
    playing.value = false;
    return;
  }
  if (durationTicks.value <= 0) return;
  startPlayback(playheadTicks.value >= durationTicks.value ? 0 : playheadTicks.value);
}

function playFinalMix() {
  startPlayback(0);
}

function startPlayback(tick: number) {
  if (durationTicks.value <= 0) return;
  playbackNotice.value = "";
  playbackGeneration++;
  playheadTicks.value = tick;
  lastEmittedTick = tick;
  // ACT: playing 是 defineModel，赋值仅 emit 给父组件，本地 getter 需等父 prop 回传（微任务）后才读到 true。
  // 因此这里绝不能同步调用会读取 playing 的 syncMedia：它会读到旧值 false 而走暂停分支，打断 primeAt 刚发起的
  // play()，reject 进 reportPlaybackBlocked→pauseAll，连随后 watch 里的 play 一并打断（D10 根因）。
  // primeAt 已完成当前帧的 seek+play、startAudioRouting 已写音量；权威同步交给 playing 变 true 后的 watch(playing)
  // 与逐帧 clockLoop，二者都在 playing 已为 true 时运行，不会误暂停。
  playing.value = true;
  // 在点击事件的用户手势内启动 Web Audio，视频原声与独立音轨统一经过增益节点。
  startAudioRouting();
  primeAt(tick);
  applyFrame(sampleTimeline(props.timeline, tick));
  startClock(tick);
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(clockLoop);
}

function seekToStart() {
  playbackGeneration++;
  playing.value = false;
  lastEmittedTick = 0;
  playheadTicks.value = 0;
  applyFrame(sampleTimeline(props.timeline, 0));
  syncMedia(true);
}

watch(playing, value => {
  if (value) {
    if (durationTicks.value <= 0) {
      playing.value = false;
      return;
    }
    if (playheadTicks.value >= durationTicks.value) {
      playheadTicks.value = 0;
      lastEmittedTick = 0;
    }
    startClock(playheadTicks.value);
    startAudioRouting();
    applyFrame(sampleTimeline(props.timeline, playheadTicks.value));
    syncMedia(true);
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(clockLoop);
    return;
  }
  playbackGeneration++;
  cancelAnimationFrame(raf);
  pauseAll();
});

watch(playheadTicks, value => {
  const next = Math.max(0, Math.round(value));
  if (next === lastEmittedTick) return;
  playbackGeneration++;
  if (playing.value) {
    startClock(next);
    lastEmittedTick = next;
  }
  applyFrame(sampleTimeline(props.timeline, next));
  syncMedia(true);
});

watch(() => props.timeline, () => {
  playbackGeneration++;
  const tick = Math.min(playheadTicks.value, durationTicks.value);
  playheadTicks.value = tick;
  lastEmittedTick = tick;
  if (playing.value) startClock(tick);
  applyFrame(sampleTimeline(props.timeline, tick));
  syncMedia(true);
});

onMounted(() => {
  applyFrame(sampleTimeline(props.timeline, playheadTicks.value));
  void nextTick(() => syncMedia(true));
});

onBeforeUnmount(() => {
  playbackGeneration++;
  cancelAnimationFrame(raf);
  pauseAll();
  void audioContext?.close();
  resetMedia();
  videoElements.clear();
  audioElements.clear();
  activeVideoIds.clear();
  activeAudioIds.clear();
});
</script>

<style scoped lang="scss">
.previewCard {
  width: min(560px, 100%);
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--ui-radius-large, 10px);
  background: color-mix(in srgb, var(--el-bg-color-overlay) 88%, transparent);

  audio {
    display: none;
  }
}

.previewHeader {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.previewTitle {
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.previewTime {
  font-variant-numeric: tabular-nums;
}

.previewState {
  margin-left: auto;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--el-fill-color);
  font-size: 11px;

  &.live {
    background: color-mix(in srgb, var(--el-color-primary) 16%, transparent);
    color: var(--el-color-primary);
  }
}

.previewNotice {
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--ui-radius);
  background: var(--el-fill-color-light);
  color: var(--el-text-color-secondary);
  font-size: 11px;
  line-height: 1.5;
}

.previewStage {
  position: relative;
  width: auto;
  max-width: 100%;
  height: clamp(200px, 38vh, 480px);
  aspect-ratio: var(--previewAspect, 16 / 9);
  margin: 0 auto;
  overflow: hidden;
  border-radius: calc(var(--ui-radius-large, 10px) - 4px);
  background: #000;
}

.previewLayer {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  will-change: transform, opacity;
}

.layerMedia {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}

.layerText {
  max-width: 80%;
  padding: 6px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--el-bg-color) 82%, transparent);
  color: var(--el-text-color-primary);
  font-size: 13px;
  text-align: center;
}

.layerMissing {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  background: color-mix(in srgb, #000 55%, transparent);
}

.blackVeil {
  position: absolute;
  inset: 0;
  z-index: 900;
  background: #000;
  pointer-events: none;
}

.stageGap,
.stageEmpty {
  position: absolute;
  inset: 0;
  z-index: 950;
  display: flex;
  align-items: center;
  justify-content: center;
  color: color-mix(in srgb, var(--el-text-color-secondary) 80%, #fff);
  font-size: 11px;
  letter-spacing: 0.08em;
  pointer-events: none;
}

.stageEmpty {
  color: color-mix(in srgb, var(--el-text-color-placeholder) 70%, #fff);
}

.previewTransport {
  display: flex;
  align-items: center;
  gap: 6px;
}

.transportHint {
  margin-left: auto;
  color: var(--el-text-color-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
</style>
