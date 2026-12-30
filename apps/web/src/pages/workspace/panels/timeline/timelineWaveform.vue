<template>
  <div
    ref="rootRef"
    class="timelineWaveform"
    :class="[color, { fitWidth }]"
    :style="fitWidth ? undefined : { width: `${widthPx}px` }"
    aria-hidden="true">
    <canvas v-if="!failed" ref="canvasRef" class="waveformCanvas" />
    <span v-else class="waveformUnavailable">波形不可用</span>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { fetchWaveform, trimWaveformPeaks, waveformBucketsForWidth } from "./waveformClient";

const props = withDefaults(defineProps<{
  /** 工作区绝对路径。 */
  directory: string;
  /** 工作区内媒体文件相对路径。 */
  path: string;
  /** 片段时长（秒）；只决定组件宽度和绘制比例，不参与请求。 */
  durationSeconds: number;
  /** 时间轴当前缩放比例（像素/秒）。 */
  pxPerSecond: number;
  color?: "video" | "audio";
  /** 片段在素材中的入点（秒）；配合 durationSeconds 只绘制这段区间的峰值，缺省从素材开头绘制。 */
  trimInSeconds?: number;
  /** 素材总时长（秒）；缺省用服务端返回的素材时长。 */
  sourceDurationSeconds?: number;
  /** 宽度交给父容器（100%）；片段有内边距时用它避免右端被裁，缺省按 durationSeconds × pxPerSecond 定宽。 */
  fitWidth?: boolean;
}>(), { color: "audio", fitWidth: false });

const defaultHeightPx = 32;
// ACT: 超长片段按 CSS 像素直接建画布会超过浏览器画布尺寸上限，限制背板宽度与绘制列数，极宽时按列合并降采样。
const maxCanvasWidth = 16384;
const maxDrawColumns = 4096;
const rootRef = ref<HTMLDivElement>();
const canvasRef = ref<HTMLCanvasElement>();
const peaks = ref<number[]>();
const loadedDuration = ref(0);
const failed = ref(false);
const widthPx = computed(() => Math.max(1, props.durationSeconds * props.pxPerSecond));
const buckets = computed(() => waveformBucketsForWidth(widthPx.value));
const sourceDuration = computed(() => (props.sourceDurationSeconds && props.sourceDurationSeconds > 0 ? props.sourceDurationSeconds : loadedDuration.value));
/** 片段可能只取素材的一段；把峰值裁到入点开始的片段时长，再铺满片段宽度。 */
const visiblePeaks = computed(() => trimWaveformPeaks({
  peaks: peaks.value ?? [],
  sourceDurationSeconds: sourceDuration.value,
  trimInSeconds: props.trimInSeconds,
  durationSeconds: props.durationSeconds,
}));
const pathKey = computed(() => `${props.directory}\u0000${props.path}`);
/** 失败过的文件不再随缩放重试：同一份素材的错误不会因为桶数变化消失，重试只会重复唤起 FFmpeg。 */
let failedKey = "";
let loadedKey = "";
let controller: AbortController | undefined;
let disposed = false;
let drawFrame = 0;
let resizeObserver: ResizeObserver | undefined;

function cancelDraw() {
  if (!drawFrame) return;
  cancelAnimationFrame(drawFrame);
  drawFrame = 0;
}

function scheduleDraw() {
  if (disposed) return;
  cancelDraw();
  drawFrame = requestAnimationFrame(() => {
    drawFrame = 0;
    draw();
  });
}

function measure() {
  const root = rootRef.value;
  const rect = root?.getBoundingClientRect();
  return {
    width: Math.max(1, Math.round(rect?.width || widthPx.value)),
    height: Math.max(1, Math.round(rect?.height || defaultHeightPx)),
  };
}

/**
 * 绘制峰值：宽度撑满组件（等于片段时长 × 缩放），高度撑满父容器。
 * ACT: 桶数可能多于像素列，按列合并取最大值，避免逐桶绘制在长素材上产生大量无效线段。
 */
function draw() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const { width, height } = measure();
  const ratio = Math.max(0.1, Math.min(3, window.devicePixelRatio || 1, maxCanvasWidth / width));
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const context = canvas.getContext("2d");
  if (!context) return;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  const waveColor = getComputedStyle(canvas).color || "currentColor";
  const center = height / 2;
  const values = visiblePeaks.value;
  // 未取到峰值时只画一条中轴线作轻量占位，不铺骨架屏，也不阻塞片段其它内容。
  context.fillStyle = waveColor;
  context.globalAlpha = values?.length ? 0.3 : 0.5;
  context.fillRect(0, Math.round(center), width, 1);
  if (!values?.length) return;
  const amplitude = Math.max(0, center - 1);
  const columns = Math.min(width, maxDrawColumns);
  const columnWidth = width / columns;
  context.globalAlpha = 0.85;
  for (let column = 0; column < columns; column++) {
    const from = Math.floor((column * values.length) / columns);
    const to = Math.min(values.length, Math.max(from + 1, Math.floor(((column + 1) * values.length) / columns)));
    let peak = 0;
    for (let index = from; index < to; index++) {
      const value = values[index]!;
      if (value > peak) peak = value;
    }
    const half = Math.max(1, peak * amplitude);
    context.fillRect(column * columnWidth, center - half, Math.max(1, columnWidth), half * 2);
  }
}

function cancelRequest() {
  controller?.abort();
  controller = undefined;
}

async function load() {
  cancelRequest();
  const key = pathKey.value;
  if (failedKey === key) return;
  if (loadedKey !== key) {
    loadedKey = key;
    peaks.value = undefined;
    failed.value = false;
  }
  if (!props.directory || !props.path || !(props.durationSeconds > 0)) {
    await nextTick();
    scheduleDraw();
    return;
  }
  const current = new AbortController();
  controller = current;
  try {
    const result = await fetchWaveform({
      directory: props.directory,
      path: props.path,
      buckets: buckets.value,
      signal: current.signal,
    });
    if (current.signal.aborted) return;
    peaks.value = result.peaks;
    loadedDuration.value = result.durationSeconds;
    failed.value = false;
  } catch {
    if (current.signal.aborted) return;
    failed.value = true;
    failedKey = key;
    peaks.value = undefined;
  } finally {
    if (controller === current) controller = undefined;
  }
  if (disposed) return;
  await nextTick();
  scheduleDraw();
}

function onWindowResize() {
  // 缩放/跨屏会改变 devicePixelRatio，组件宽度由 props 固定时 ResizeObserver 不会触发，仍需重画。
  scheduleDraw();
}

watch([() => props.directory, () => props.path, buckets, () => props.durationSeconds > 0], () => { void load(); }, { immediate: true });
watch(() => props.color, scheduleDraw);
watch([() => props.trimInSeconds, () => props.sourceDurationSeconds, () => props.durationSeconds], scheduleDraw);

onMounted(() => {
  resizeObserver = new ResizeObserver(() => scheduleDraw());
  if (rootRef.value) resizeObserver.observe(rootRef.value);
  window.addEventListener("resize", onWindowResize);
  scheduleDraw();
});

onBeforeUnmount(() => {
  disposed = true;
  cancelRequest();
  cancelDraw();
  resizeObserver?.disconnect();
  resizeObserver = undefined;
  window.removeEventListener("resize", onWindowResize);
});
</script>

<style scoped lang="scss">
.timelineWaveform {
  position: relative;
  box-sizing: border-box;
  max-width: 100%;
  height: 100%;
  min-height: 32px;
  overflow: hidden;
  // 波形只是片段背景信息，不能抢走拖动/裁剪/播放头的指针事件。
  pointer-events: none;
  color: var(--clipColor, #5b7cfa);

  &.video {
    color: var(--clipColor, #5b7cfa);
  }

  &.audio {
    color: var(--clipColor, #2fbf8f);
  }

  &.fitWidth {
    width: 100%;
  }
}

.waveformCanvas {
  display: block;
  width: 100%;
  height: 100%;
}

.waveformUnavailable {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  overflow: hidden;
  font-size: 10px;
  line-height: 1;
  white-space: nowrap;
  color: var(--el-color-warning);
  opacity: 0.85;
}
</style>