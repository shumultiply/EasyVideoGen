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
    <div v-if="frame.warnings?.length" class="previewNotice" role="status" data-preview-warnings>需要注意：{{ frame.warnings.join("；") }}</div>

    <div
      ref="stageElement"
      class="previewStage"
      data-preview-stage
      :data-frame-tick="frame.tick"
      :data-preview-aspect="previewAspect"
      :data-preview-stage-height="stageHeightPx.toFixed(1)"
      :data-preview-subtitle-scale="subtitleRender.scale.toFixed(3)"
      :style="stageStyle"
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
        :data-layer-effect-filter="layerEffectFilter(item.clipId)"
        :data-layer-effect-transform="layerEffectTransform(item.clipId)"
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
        <div
          v-else-if="item.assetKind === 'text'"
          class="layerText"
          :class="{ anchored: subtitleRenderFor(item.clipId).marginBottomPx !== undefined }"
          :style="subtitleTextStyleFor(item.clipId)"
          :data-layer-subtitle-style="subtitleStyleSignatureFor(item.clipId)"
          :data-subtitle-secondary="subtitleRenderFor(item.clipId).secondaryLine ?? ''">{{ layerTextContent(item) }}</div>
        <div
          v-else-if="item.assetKind === 'timeline'"
          class="layerNested"
          data-layer-nested
          :data-nested-name="item.nestedName">嵌套序列：{{ item.nestedName }}（预览需渲染后端）</div>
        <span v-if="item.missing" class="layerMissing" data-layer-missing>资产缺失</span>
        <span v-else-if="!item.url && item.assetKind !== 'text' && item.assetKind !== 'timeline'" class="layerMissing">资产待解析</span>
        <span
          v-for="overlay in layerOverlays(item.clipId)"
          :key="overlay.kind"
          class="layerOverlay"
          :style="{ background: overlay.background }"
          :data-layer-overlay="overlay.kind"
          aria-hidden="true" />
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
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, shallowRef, watch, type CSSProperties } from "vue";
import { IconPlayerPause, IconPlayerPlay, IconPlayerSkipBack } from "@tabler/icons-vue";
import { computeTimelineDuration, createMediaTime, formatTimecode, resolveClipSubtitleStyle, timelineEffectPreviewStyle, type Timeline, type TimelineAudioLimiter } from "@easyvideogen/node-shared/timeline";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { useWorkspaceStore } from "@/stores/workspace";
import {
  needsPreviewAudioGraph,
  resolveLoopWindow,
  sampleMasterEffectStyle,
  samplePreviewAudioMixer,
  sampleTimeline,
  type PreviewTrackBus,
  type SampledLayer,
  type TimelineFrame,
} from "./timelinePlayback";
import { isClipAssetPlayable, type ClipAssetState } from "./timelineAssetLifecycle";
import { previewEffectOverlays, type PreviewEffectOverlay } from "./previewEffectOverlay";
import { previewSubtitleText, resolvePreviewSubtitle, type PreviewSubtitleRender } from "./previewSubtitleStyle";

const props = defineProps<{
  timeline: Timeline;
  assetStates?: Record<string, ClipAssetState>;
  preferredAspect?: string;
  /** In/Out 循环播放窗口；缺省或非法范围时播放到结尾正常停止。 */
  loopRange?: { startTicks: number; endTicks: number };
}>();
const playheadTicks = defineModel<number>("playheadTicks", { required: true });
const playing = defineModel<boolean>("playing", { required: true });

interface MediaItem {
  clipId: string;
  assetKind: Timeline["tracks"][number]["clips"][number]["assetRef"]["kind"];
  name: string;
  /** 文字/字幕正文；缺省回退 name。 */
  text?: string;
  /** 嵌套序列显示名；嵌套层只渲染占位卡片，没有 url。 */
  nestedName?: string;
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
/**
 * 主效果总线作用在舞台最外层：整幅叠加，天然排在片段效果之后（片段效果挂在各自图层上）。
 * ACT: filter/transform 都合并到舞台；mirror 这类整幅翻转只有作用在舞台上才与导出俯视图一致。
 */
const masterEffectStyle = computed(() => sampleMasterEffectStyle(props.timeline));
const stageStyle = computed<CSSProperties>(() => ({
  "--previewAspect": previewAspect.value,
  ...(masterEffectStyle.value.filter ? { filter: masterEffectStyle.value.filter } : {}),
  ...(masterEffectStyle.value.transform ? { transform: masterEffectStyle.value.transform } : {}),
}));
/** 效果预览只做近似：filter/transform 直接来自共享注册表，未知或不支持的效果由它忽略。 */
const effectStyleByClipId = computed(() => {
  const styles = new Map<string, { filter?: string; transform?: string }>();
  for (const track of props.timeline.tracks) {
    if (track.kind !== "video") continue;
    for (const clip of track.clips) {
      if (!clip.effects?.length) continue;
      if (clip.assetRef.kind !== "video" && clip.assetRef.kind !== "image") continue;
      const style = timelineEffectPreviewStyle(clip.effects);
      if (style.filter || style.transform) styles.set(clip.id, style);
    }
  }
  return styles;
});
/**
 * 字幕样式与效果叠层都按 1080 设计稿标定，用舞台实际高度换算。
 * ACT: 舞台高度由 CSS clamp 决定，必须实测；测不到时按 0 处理，由上层等首个 ResizeObserver 回填。
 */
const stageElement = shallowRef<HTMLElement>();
const stageHeightPx = shallowRef(0);
let stageObserver: ResizeObserver | undefined;

function measureStageHeight() {
  const height = stageElement.value?.getBoundingClientRect().height ?? 0;
  if (height > 0 && Math.abs(height - stageHeightPx.value) >= 0.5) stageHeightPx.value = height;
}

/** 时间轴级样式只作为兜底；有逐条样式时按片段的生效样式渲染。 */
const subtitleRender = computed<PreviewSubtitleRender>(() => resolvePreviewSubtitle(props.timeline.subtitleStyle, stageHeightPx.value));
/** 逐条字幕样式：与导出共用 resolveClipSubtitleStyle 合并，预览不再自己算回落。 */
const subtitleRenderByClipId = computed(() => {
  const map = new Map<string, PreviewSubtitleRender>();
  for (const track of props.timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.assetRef.kind !== "text") continue;
      map.set(clip.id, resolvePreviewSubtitle(resolveClipSubtitleStyle(props.timeline.subtitleStyle, clip.textStyle), stageHeightPx.value));
    }
  }
  return map;
});
function subtitleRenderFor(clipId: string): PreviewSubtitleRender {
  return subtitleRenderByClipId.value.get(clipId) ?? subtitleRender.value;
}
function subtitleStyleSignatureFor(clipId: string): string {
  const render = subtitleRenderFor(clipId);
  return `${render.fontSizePx}/${render.lineHeight}/${render.textAlign}/${render.outlinePx}/${render.fontWeight}/${render.marginBottomPx ?? 0}`;
}
function subtitleTextStyleFor(clipId: string): CSSProperties {
  const render = subtitleRenderFor(clipId);
  return {
    fontSize: `${render.fontSizePx}px`,
    lineHeight: String(render.lineHeight),
    fontWeight: String(render.fontWeight),
    textAlign: render.textAlign,
    ...(render.outlinePx > 0 ? { WebkitTextStroke: `${render.outlinePx}px #000` } : {}),
    ...(render.marginBottomPx !== undefined ? { bottom: `${render.marginBottomPx}px` } : {}),
  };
}

/** 文字层正文 + 生效副行（逐条优先），与导出烧录文本同源。 */
function layerTextContent(item: MediaItem): string {
  return previewSubtitleText(item.text ?? item.name, subtitleRenderFor(item.clipId).secondaryLine);
}

/** 效果叠层取自片段效果列表，与播放状态无关；播放/暂停不影响叠层本身。 */
const overlaysByClipId = computed(() => {
  const result = new Map<string, PreviewEffectOverlay[]>();
  for (const track of props.timeline.tracks) {
    if (track.kind !== "video") continue;
    for (const clip of track.clips) {
      if (!clip.effects?.length) continue;
      if (clip.assetRef.kind !== "video" && clip.assetRef.kind !== "image") continue;
      const overlays = previewEffectOverlays(clip.effects, stageHeightPx.value);
      if (overlays.length) result.set(clip.id, overlays);
    }
  }
  return result;
});

function layerOverlays(clipId: string): PreviewEffectOverlay[] {
  return overlaysByClipId.value.get(clipId) ?? [];
}

/** 只预热当前片段与下一个开始的片段；其余媒体保持 metadata，避免整条时间轴同时拉流。 */
const warmClipIds = shallowRef(new Set<string>());
let warmSignature = "";
let warmInitialized = false;
let activeMediaSignature = "";
const playbackNotice = shallowRef("");

const videoElements = new Map<string, HTMLVideoElement>();
const audioElements = new Map<string, HTMLAudioElement>();
/** 已经接入 WebAudio 图的媒体链；没有 >1 音量或主总线需求时保持为空，走原生媒体音量。 */
interface MediaAudioChain {
  gain: GainNode;
  panner?: StereoPannerNode;
  limiter?: DynamicsCompressorNode;
  /** 总线限幅近似节点；导出是总线汇总后限幅，预览按轨道逐节点压缩近似。 */
  busLimiter?: DynamicsCompressorNode;
  /** 最近一次写入的目标音量（不含主总线增益）。 */
  volume: number;
  /** 当前接线拓扑（声像 + 总线限幅 + 主限幅）；不变的帧只更新节点参数，不重复断线重连。 */
  routing?: string;
}
const audioChains = new Map<HTMLMediaElement, MediaAudioChain>();
const audioSources = new WeakSet<HTMLMediaElement>();
const elementClipIds = new WeakMap<HTMLMediaElement, string>();
let audioContext: AudioContext | undefined;
/** 预览混音参数：主总线增益/限幅与轨道声像，来自共享 audioMixerSnapshot。 */
const previewMixer = computed(() => samplePreviewAudioMixer(props.timeline));
const panByClipId = computed(() => {
  const pans = previewMixer.value.trackPans;
  const result = new Map<string, number>();
  if (!pans.size) return result;
  for (const track of props.timeline.tracks) {
    const pan = pans.get(track.id);
    if (pan === undefined) continue;
    for (const clip of track.clips) result.set(clip.id, pan);
  }
  return result;
});
const busByClipId = computed(() => {
  const buses = previewMixer.value.trackBuses;
  const result = new Map<string, PreviewTrackBus>();
  if (!buses.size) return result;
  for (const track of props.timeline.tracks) {
    const bus = buses.get(track.id);
    if (bus === undefined) continue;
    for (const clip of track.clips) result.set(clip.id, bus);
  }
  return result;
});

const visualItems = computed(() => {
  const result: MediaItem[] = [];
  for (const track of props.timeline.tracks) {
    if (track.hidden || !(visualKinds as readonly string[]).includes(track.kind)) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false || clip.assetRef.kind === "audio") continue;
      const nested = clip.assetRef.kind === "timeline";
      // ACT: 嵌套序列不是工作区媒体文件，不能按“资产缺失/待解析”处理；它是明确的占位层。
      const missing = !nested && !isClipAssetPlayable(props.assetStates ?? {}, clip.id);
      const nestedName = nested
        ? clip.assetRef.timelineName ?? clip.name ?? clip.assetRef.canvasPath ?? "嵌套序列"
        : undefined;
      result.push({
        clipId: clip.id,
        assetKind: clip.assetRef.kind,
        name: nestedName ?? (clip.name || clip.assetRef.assetId),
        ...(clip.assetRef.kind === "text" ? { text: clip.text ?? clip.name ?? "" } : {}),
        ...(nestedName !== undefined ? { nestedName } : {}),
        ...(clip.assetRef.path !== undefined ? { path: clip.assetRef.path } : {}),
        url: missing || nested ? undefined : resolveUrl(clip.assetRef.path),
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
    elementClipIds.set(element, clipId);
    // ACT: 函数 ref 每次 patch 都会重调；走 applyMediaVolume 的缓存，避免每帧重复写 volume/gain。
    applyMediaVolume(element, clipId, audioMap.value.get(clipId)?.volume ?? 0);
  }
  else videoElements.delete(clipId);
}

function setAudioRef(clipId: string, element: unknown) {
  if (element instanceof HTMLAudioElement) {
    audioElements.set(clipId, element);
    elementClipIds.set(element, clipId);
    applyMediaVolume(element, clipId, audioMap.value.get(clipId)?.volume ?? 0);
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
  // 速度也纳入签名：检查器改速度后要立刻把 playbackRate 与新映射同步到媒体元素。
  const speeds = [
    ...next.layers.map(layer => layer.speed.toFixed(3)),
    ...next.audios.map(audio => audio.speed.toFixed(3)),
  ].join(",");
  return `${clipSetSignature(next)}|${speeds}|${next.audios.map(audio => audio.volume.toFixed(2)).join(",")}`;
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

function layerEffectFilter(clipId: string): string | undefined {
  return effectStyleByClipId.value.get(clipId)?.filter;
}

function layerEffectTransform(clipId: string): string | undefined {
  return effectStyleByClipId.value.get(clipId)?.transform;
}

/** 贴底字幕与导出同源：marginVPx > 0 时导出忽略片段 position，预览也不能再叠加位移。 */
function layerStyle(clipId: string) {
  const layer = layerMap.value.get(clipId);
  if (!layer) return { visibility: "hidden" as const };
  const { transform } = layer;
  const effect = effectStyleByClipId.value.get(clipId);
  const anchored = layer?.assetKind === "text" && subtitleRenderFor(clipId).marginBottomPx !== undefined;
  const offsetX = anchored ? 0 : (transform.positionX - transform.anchorX) * 100;
  const offsetY = anchored ? 0 : (transform.positionY - transform.anchorY) * 100;
  return {
    zIndex: String(100 + props.timeline.tracks.length - layer.trackIndex),
    opacity: String(layer.opacity),
    transform: `translate(${offsetX}%, ${offsetY}%) scale(${transform.scaleX}, ${transform.scaleY}) rotate(${transform.rotation}deg)${effect?.transform ? ` ${effect.transform}` : ""}`,
    transformOrigin: `${transform.anchorX * 100}% ${transform.anchorY * 100}%`,
    clipPath: layer.clipPath,
    visibility: layer.opacity <= 0.001 ? "hidden" as const : "visible" as const,
    ...(effect?.filter ? { filter: effect.filter } : {}),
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
// ACT: 漂移校正必须保留，但降为低频且防重入；1.2 秒一次，只有偏差在“持续扩大”时才 seek。
// 固定音画延迟（例如解码/起播造成的恒定落后）不是故障，反复把 currentTime 拉回去会打断解码。
const driftCheckIntervalMs = 1200;
const driftBaselines = new WeakMap<HTMLMediaElement, number>();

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

// ACT: 音频上下文恢复失败不能静默吞掉：>1 音量会变成无声，且浏览器只在用户手势后才能恢复。
// resume 本身可能在两次手势之间一直挂起，用标志去重，避免每帧重复调用。
let audioResumePending = false;
function resumeAudioContext() {
  const context = audioContext;
  if (!context || context.state !== "suspended" || audioResumePending) return;
  audioResumePending = true;
  void context.resume().catch(error => {
    console.warn("音频上下文恢复失败", error);
    // ACT: 提示用户用一次播放手势重试；不要把它当成播放失败，也不要静默继续无声。
    playbackNotice.value = "音频混音未启动：请点击播放按钮重试（浏览器要求用户手势后才能恢复声音）。";
  }).finally(() => { audioResumePending = false; });
}

/** 固定延迟只记基线；只有偏差相对基线持续扩大（或出现异常大的偏差）才校正，避免把恒定音画延迟当故障反复 seek。 */
function correctGrowingDrift(element: HTMLMediaElement, target: number) {
  if (element.paused) return;
  const deviation = element.currentTime - target;
  const baseline = driftBaselines.get(element);
  if (baseline === undefined) {
    driftBaselines.set(element, deviation);
    return;
  }
  // ACT: 恒定偏差（例如解码/起播固定延迟）即使超过 0.6 秒也不是故障：反复 seek 会打断解码。
  // 只有相对基线明显扩大，或偏差大到不可能是固定延迟时才校正；校正后重新学习基线。
  if (Math.abs(deviation - baseline) > 0.35 || Math.abs(deviation) > 2) {
    seekElement(element, target);
    driftBaselines.delete(element);
  }
}

/** 目标与当前时间接近时不重复 seek；重复写入 currentTime 会打断解码并制造卡顿。 */
function seekIfNeeded(element: HTMLMediaElement, target: number) {
  if (Math.abs(element.currentTime - target) < 0.01) return;
  seekElement(element, target);
}

// ACT: 变速片段按 playbackRate 预览：主时钟仍是时间轴时间，源媒体以 speed 倍速推进才能对齐
// timelinePlayback 给出的 sourceSeconds 映射；预览音高随倍速变化，导出用 atempo 保持音高。
function applyMediaRate(element: HTMLMediaElement, rate: number) {
  const safeRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
  if (Math.abs(element.playbackRate - safeRate) < 1e-3) return;
  try {
    element.playbackRate = safeRate;
  } catch {
    // 个别浏览器在元数据之前拒绝设置倍速；loadedmetadata 会再同步一次。
  }
}

function ensureAudioContext(): AudioContext | undefined {
  if (!audioContext && typeof window.AudioContext === "function") {
    audioContext = new AudioContext();
    // ACT: 播放中途才出现的 >1 音量/主总线/声像可能在非用户手势里懒建 context；这里补一次 resume，避免静音。
    resumeAudioContext();
  }
  return audioContext;
}

function mediaPan(element: HTMLMediaElement): number {
  const clipId = elementClipIds.get(element);
  return clipId === undefined ? 0 : panByClipId.value.get(clipId) ?? 0;
}

function mediaBus(element: HTMLMediaElement): PreviewTrackBus | undefined {
  const clipId = elementClipIds.get(element);
  return clipId === undefined ? undefined : busByClipId.value.get(clipId);
}

/** 限幅器参数指纹：只有 ceiling/release 真正变化时才重接拓扑。 */
function limiterKey(limiter?: Required<TimelineAudioLimiter>): string {
  return limiter ? `${limiter.ceilingDbfs}:${limiter.releaseMs}` : "none";
}

/** 把压缩器参数写成 ceiling/release；主限幅与总线限幅共用同一近似口径。 */
function applyLimiterCompressor(compressor: DynamicsCompressorNode, limiter: Required<TimelineAudioLimiter>) {
  // ACT: 用压缩器按 ceiling 近似限幅；ratio 20 接近硬限，attack 取 WebAudio 允许的最小值。
  compressor.threshold.value = limiter.ceilingDbfs;
  compressor.knee.value = 0;
  compressor.ratio.value = 20;
  compressor.attack.value = 0.003;
  compressor.release.value = Math.max(0.01, limiter.releaseMs / 1000);
}

/**
 * 按当前混音参数把媒体链接到 destination：增益（片段音量 × 总线音量 × 主音量）→ 可选总线限幅 →
 * 可选声像 → 可选主限幅。
 * ACT: 没有主总线/声像/总线/超 1 增益时完全不创建节点，预览输出与改动前一致；
 * 接线拓扑不变时只写节点参数，避免逐帧音量动画反复断线重连造成爆音。
 */
function connectMediaAudioChain(element: HTMLMediaElement, chain: MediaAudioChain, volume: number): void {
  const context = audioContext;
  if (!context) return;
  const mixer = previewMixer.value;
  const safeVolume = Math.max(0, volume);
  const bus = mediaBus(element);
  // 静音总线用 0 增益表达，媒体本身保持播放，取消静音后无需重新 seek。
  const busGain = bus?.muted ? 0 : bus?.gain ?? 1;
  chain.volume = safeVolume;
  chain.gain.gain.value = safeVolume * busGain * mixer.masterGain;

  const pan = mediaPan(element);
  const limiter = mixer.masterLimiter;
  const busLimiter = bus?.limiter;
  const routing = `${pan}|${limiterKey(limiter)}|${limiterKey(busLimiter)}`;
  if (chain.routing === routing) {
    if (chain.panner) chain.panner.pan.value = Math.min(1, Math.max(-1, pan));
    if (chain.limiter && limiter) applyLimiterCompressor(chain.limiter, limiter);
    if (chain.busLimiter && busLimiter) applyLimiterCompressor(chain.busLimiter, busLimiter);
    return;
  }
  chain.routing = routing;

  chain.gain.disconnect();
  let output: AudioNode = chain.gain;
  if (busLimiter) {
    const compressor = chain.busLimiter ?? context.createDynamicsCompressor();
    applyLimiterCompressor(compressor, busLimiter);
    chain.busLimiter = compressor;
    output.connect(compressor);
    output = compressor;
  } else if (chain.busLimiter) {
    chain.busLimiter.disconnect();
  }
  if (pan !== 0) {
    const panner = chain.panner ?? context.createStereoPanner();
    panner.pan.value = Math.min(1, Math.max(-1, pan));
    chain.panner = panner;
    output.connect(panner);
    output = panner;
  } else if (chain.panner) {
    chain.panner.disconnect();
  }
  if (limiter) {
    const compressor = chain.limiter ?? context.createDynamicsCompressor();
    applyLimiterCompressor(compressor, limiter);
    chain.limiter = compressor;
    output.connect(compressor);
    output = compressor;
  } else if (chain.limiter) {
    chain.limiter.disconnect();
  }
  output.disconnect();
  output.connect(context.destination);
}

function ensureMediaAudioChain(element: HTMLMediaElement, volume: number): MediaAudioChain | undefined {
  const existing = audioChains.get(element);
  if (existing) {
    connectMediaAudioChain(element, existing, volume);
    return existing;
  }
  const context = ensureAudioContext();
  if (!context || audioSources.has(element)) return undefined;
  const source = context.createMediaElementSource(element);
  audioSources.add(element);
  const gain = context.createGain();
  source.connect(gain);
  const chain: MediaAudioChain = { gain, volume: Math.max(0, volume) };
  audioChains.set(element, chain);
  connectMediaAudioChain(element, chain, volume);
  return chain;
}

function setMediaVolume(element: HTMLMediaElement, clipId: string, volume: number) {
  const safeVolume = Math.max(0, volume);
  // ACT: 普通 0..1 音量且主总线/声像无需求时走原生媒体，交给浏览器音频栈。
  // macOS WebKit 下无条件接入 MediaElementSource 会让媒体时间恒定落后时间轴，进而触发周期性 seek。
  const chain = audioChains.get(element);
  if (chain) {
    connectMediaAudioChain(element, chain, safeVolume);
    element.volume = 1;
    return;
  }
  if (!needsPreviewAudioGraph(previewMixer.value, panByClipId.value.get(clipId) ?? 0, safeVolume, busByClipId.value.get(clipId))) {
    element.volume = Math.min(1, safeVolume);
    return;
  }
  if (!ensureMediaAudioChain(element, safeVolume)) {
    element.volume = Math.min(1, safeVolume);
    return;
  }
  element.volume = 1;
}

function applyMediaVolume(element: HTMLMediaElement, clipId: string, volume: number) {
  const safeVolume = Math.max(0, volume);
  if (mediaVolumes.get(element) === safeVolume) return;
  mediaVolumes.set(element, safeVolume);
  setMediaVolume(element, clipId, safeVolume);
}

/** 时间轴改动后同步主总线增益/限幅与声像；已建链只更新参数，不打断正在播放的媒体。 */
function applyPreviewAudioMixer() {
  for (const [element, chain] of audioChains) connectMediaAudioChain(element, chain, chain.volume);
  // ACT: 播放中刚启用主总线/声像时，之前走原生音量的媒体也要接入 WebAudio 图；清缓存后按当前音量重接。
  const mixer = previewMixer.value;
  if (mixer.masterGain === 1 && mixer.masterLimiter === undefined && mixer.trackPans.size === 0 && mixer.trackBuses.size === 0) return;
  for (const [clipId, element] of videoElements) {
    mediaVolumes.delete(element);
    applyMediaVolume(element, clipId, audioMap.value.get(clipId)?.volume ?? 0);
  }
  for (const [clipId, element] of audioElements) {
    mediaVolumes.delete(element);
    applyMediaVolume(element, clipId, audioMap.value.get(clipId)?.volume ?? 0);
  }
}

function startAudioRouting() {
  if (typeof window.AudioContext !== "function") return;
  const mixer = previewMixer.value;
  const volumes = [...audioMap.value.values()];
  // ACT: 主总线增益/限幅、轨道声像/总线或 >1 增益任一存在时才创建 AudioContext；否则普通音量完全交给原生媒体。
  const graphRequired = mixer.masterGain !== 1 || mixer.masterLimiter !== undefined || mixer.trackPans.size > 0 || mixer.trackBuses.size > 0;
  if (!audioContext && !graphRequired && !volumes.some(item => (item.volume ?? 0) > 1)) return;
  ensureAudioContext();
  // ACT: 创建 context 之前可能已按原生 1.0 钳制音量；这里清掉缓存重新应用，确保真正建 GainNode。
  for (const [clipId, element] of videoElements) {
    mediaVolumes.delete(element);
    applyMediaVolume(element, clipId, audioMap.value.get(clipId)?.volume ?? 0);
  }
  for (const [clipId, element] of audioElements) {
    mediaVolumes.delete(element);
    applyMediaVolume(element, clipId, audioMap.value.get(clipId)?.volume ?? 0);
  }
  applyPreviewAudioMixer();
  resumeAudioContext();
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
  // ACT: 倒放/定格无法用 playbackRate 表达，必须每帧把媒体拉到采样给的源时间；否则会先顺播再回跳。
  const frameSeekLayers = [...layerMap.value.values()].some(layer => layer.seekEveryFrame === true)
    || [...audioMap.value.values()].some(audio => audio.seekEveryFrame === true);
  if (!forceSeek && !frameSeekLayers && signature === lastSyncedSignature && !driftDue) return;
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
      applyMediaVolume(element, clipId, audioMap.value.get(clipId)?.volume ?? 0);
      applyMediaRate(element, layer.speed);
      if (forceSeek || newlyActive || layer.seekEveryFrame === true) {
        seekIfNeeded(element, layer.sourceSeconds);
        driftBaselines.delete(element);
      }
      else if (correctDrift) correctGrowingDrift(element, layer.sourceSeconds);
      // 定格片段保持暂停，画面停在采样帧。
      if (layer.holdFrame === true) {
        if (!element.paused) element.pause();
      } else if (playing.value) playMedia(element, clipId);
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
      applyMediaVolume(element, clipId, audio.volume);
      applyMediaRate(element, audio.speed);
      if (forceSeek || newlyActive) {
        seekIfNeeded(element, audio.sourceSeconds);
        driftBaselines.delete(element);
      }
      else if (correctDrift) correctGrowingDrift(element, audio.sourceSeconds);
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
  applyMediaVolume(element, clipId, audio?.volume ?? 0);
  applyMediaRate(element, layer?.speed ?? audio?.speed ?? 1);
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
  const loop = resolveLoopWindow(end, props.loopRange);
  const limit = loop?.endTicks ?? end;
  const tick = Math.round(clockBaseTick + ((performance.now() - clockBaseMs) * props.timeline.timebase) / 1000);
  if (end <= 0 || tick >= limit) {
    if (loop) {
      // ACT: 循环回跳到入点；媒体必须重新 seek/play 到入点，否则会接着播到出点之后。
      const startTick = loop.startTicks;
      clockBaseTick = startTick;
      clockBaseMs = performance.now();
      lastEmittedTick = startTick;
      playheadTicks.value = startTick;
      primeAt(startTick);
      raf = requestAnimationFrame(clockLoop);
      return;
    }
    const finalTick = Math.max(0, end);
    lastEmittedTick = finalTick;
    playheadTicks.value = finalTick;
    applyFrame(sampleTimeline(props.timeline, Math.max(0, end - 1)));
    // ACT: 先结束播放代次并显式暂停，再呈现最后一帧；不能在 playing 仍为 true 时 syncMedia，
    // 否则已 ended 的元素会被再次 play()，出现片尾闪回。
    pauseAll();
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
    setMediaVolume(element, audio.clipId, audio.volume);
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
  // 循环播放时从窗口外开始要落到入点，否则会先播完窗口外内容再回跳。
  const loop = resolveLoopWindow(durationTicks.value, props.loopRange);
  const startTick = loop && (tick >= loop.endTicks || tick < loop.startTicks) ? loop.startTicks : tick;
  playheadTicks.value = startTick;
  lastEmittedTick = startTick;
  // ACT: playing 是 defineModel，赋值仅 emit 给父组件，本地 getter 需等父 prop 回传（微任务）后才读到 true。
  // 因此这里绝不能同步调用会读取 playing 的 syncMedia：它会读到旧值 false 而走暂停分支，打断 primeAt 刚发起的
  // play()，reject 进 reportPlaybackBlocked→pauseAll，连随后 watch 里的 play 一并打断。
  // primeAt 已完成当前帧的 seek+play、startAudioRouting 已写音量；权威同步交给 playing 变 true 后的 watch(playing)
  // 与逐帧 clockLoop，二者都在 playing 已为 true 时运行，不会误暂停。
  playing.value = true;
  // 在点击事件的用户手势内启动 Web Audio，视频原声与独立音轨统一经过增益节点。
  startAudioRouting();
  primeAt(startTick);
  applyFrame(sampleTimeline(props.timeline, startTick));
  startClock(startTick);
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
    const loop = resolveLoopWindow(durationTicks.value, props.loopRange);
    const outsideLoop = loop && (playheadTicks.value >= loop.endTicks || playheadTicks.value < loop.startTicks);
    if (outsideLoop) {
      // ACT: 空格/L 等入口直接置 playing，不经过 startPlayback；这里统一把播放头夹进循环窗口。
      playheadTicks.value = loop.startTicks;
      lastEmittedTick = loop.startTicks;
    } else if (playheadTicks.value >= durationTicks.value) {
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

watch(previewMixer, () => {
  applyPreviewAudioMixer();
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
  measureStageHeight();
  if (typeof ResizeObserver === "function" && stageElement.value) {
    stageObserver = new ResizeObserver(() => measureStageHeight());
    stageObserver.observe(stageElement.value);
  }
  applyFrame(sampleTimeline(props.timeline, playheadTicks.value));
  void nextTick(() => syncMedia(true));
});

onBeforeUnmount(() => {
  playbackGeneration++;
  stageObserver?.disconnect();
  cancelAnimationFrame(raf);
  pauseAll();
  void audioContext?.close();
  resetMedia();
  videoElements.clear();
  audioElements.clear();
  audioChains.clear();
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

// ACT: 文字层按导出烧录样式渲染：无背板、不自动换行，字号/行高/描边/对齐全部来自 subtitleStyle。
.layerText {
  color: #fff;
  white-space: pre;
  text-align: center;
  pointer-events: none;

  &.anchored {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
  }
}

.layerOverlay {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

// ACT: 嵌套序列在预览里没有真实画面，用中性占位卡片说明「导出才会展开」，不用红色表达成错误。
.layerNested {
  max-width: 78%;
  padding: 10px 14px;
  border: 1px dashed var(--el-border-color);
  border-radius: var(--ui-radius);
  background: color-mix(in srgb, #000 55%, transparent);
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
  text-align: center;
  pointer-events: none;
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
