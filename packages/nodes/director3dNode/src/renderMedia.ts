import { createStage, disposeStage, type LightingSettings, type SceneDocument, type SceneSettings } from "./scene";
import { applyCamera, prepareMotion, sampleMotion, type CameraAnchor } from "./motion";
import { prepareSceneAnimation, type DirectorPlan } from "./sceneAnimation";
import { renderError } from "./directorRenderErrors";
import { finishNativeRecording, NativeRecorderGuard } from "./directorVideoExport";

export async function renderImage(scene: SceneDocument, anchor: CameraAnchor, aspect: number, time: number, signal: AbortSignal, plan?: DirectorPlan, lighting?: LightingSettings, settings?: SceneSettings) {
  signal.throwIfAborted();
  // ACT: 舞台创建失败与 PNG 编码失败分开报，调用方不必从同一句“渲染失败”里猜阶段。
  let runtime: Awaited<ReturnType<typeof createStage>>;
  try {
    runtime = await createStage(document.createElement("canvas"), scene, undefined, aspect, lighting, settings);
  } catch (error) {
    signal.throwIfAborted();
    throw renderError("stageUnavailable", "离屏渲染环境不可用，请检查浏览器 WebGL 支持", error);
  }
  let player: ReturnType<typeof prepareSceneAnimation> | undefined;
  try {
    signal.throwIfAborted();
    if (plan) { player = prepareSceneAnimation(runtime, plan); player.setTime(time); }
    applyCamera(runtime.camera, anchor);
    runtime.renderer.render(runtime.scene, runtime.camera);
    const blob = await new Promise<Blob | null>(resolve => runtime.renderer.domElement.toBlob(resolve, "image/png"));
    if (!blob) throw renderError("pngFailed", "PNG 编码失败，请重试或降低画布尺寸");
    signal.throwIfAborted();
    return new File([blob], "关键帧.png", { type: "image/png" });
  } finally { player?.dispose(); disposeStage(runtime); }
}

export async function renderVideo(scene: SceneDocument, plan: DirectorPlan, aspect: number, signal: AbortSignal, onProgress: (value: number) => void, lighting?: LightingSettings, settings?: SceneSettings) {
  signal.throwIfAborted();
  const mimeType = typeof MediaRecorder !== "undefined" && ["video/mp4;codecs=avc1.420028", "video/mp4"].find(type => MediaRecorder.isTypeSupported(type));
  if (!mimeType) throw new Error("当前浏览器不支持导出 MP4 视频，请更新浏览器；桌面版请更新 WebView2 运行时。");
  if (document.hidden) throw new Error("请在当前窗口保持可见时导出视频");
  const runtime = await createStage(document.createElement("canvas"), scene, undefined, aspect, lighting, settings);
  let player: ReturnType<typeof prepareSceneAnimation> | undefined;
  let stream: MediaStream | undefined;
  let recorder: MediaRecorder | undefined;
  let frame = 0;
  let cancel = () => {};
  let checkVisibility = () => {};
  const chunks: Blob[] = [];
  try {
    signal.throwIfAborted();
    player = prepareSceneAnimation(runtime, plan);
    const cameraFrames = prepareMotion(plan.cameraFrames);
    function draw(time: number) {
      player!.setTime(time);
      sampleMotion(runtime.camera, cameraFrames, time);
      runtime.renderer.render(runtime.scene, runtime.camera);
    }
    draw(0);
    stream = runtime.renderer.domElement.captureStream(30);
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 6_000_000 });
    await new Promise<void>((resolve, reject) => {
      let failure: unknown;
      // ACT: 体积与错误走同一份录制守卫；超限/编码错误停止后不发布截断结果。
      const guard = new NativeRecorderGuard();
      const stop = (error?: unknown) => {
        failure ??= error;
        window.clearTimeout(frame);
        if (recorder!.state !== "inactive") recorder!.stop();
        else if (error) reject(error);
      };
      cancel = () => stop(signal.reason);
      checkVisibility = () => { if (document.hidden) stop(new Error("窗口已隐藏，视频导出已停止，请保持窗口可见后重试")); };
      recorder!.ondataavailable = event => {
        if (!event.data.size) return;
        try {
          guard.addChunk(event.data.size);
          chunks.push(event.data);
        } catch (error) {
          stop(error);
        }
      };
      recorder!.onerror = () => stop(renderError("encodeFailed", "MP4 编码失败，视频未能导出，请重试。"));
      recorder!.onstop = () => failure ? reject(failure) : resolve();
      signal.addEventListener("abort", cancel, { once: true });
      document.addEventListener("visibilitychange", checkVisibility);
      // ACT: 使用浏览器原生录制，导出耗时约等于动画时长；离线逐帧编码需换用 WebCodecs 和 MP4 封装器。
      recorder!.start(1000);
      const started = performance.now();
      const renderFrame = () => {
        const now = performance.now();
        try {
          signal.throwIfAborted();
          const time = Math.min(plan.duration, (now - started) / 1000);
          draw(time); onProgress(Math.min(99, Math.floor(time / plan.duration * 100)));
          if (time >= plan.duration) stop();
          // ACT: 每帧后至少让出 8ms 给输入和弹窗动画，慢设备降低帧率而不追帧。
          else frame = window.setTimeout(renderFrame, Math.max(8, 1000 / 30 - (performance.now() - now)));
        } catch (error) { stop(error); }
      };
      frame = window.setTimeout(renderFrame, 0);
    });
    signal.throwIfAborted();
    const file = new File(chunks, `${plan.name}.mp4`, { type: "video/mp4" });
    const receipt = finishNativeRecording({ bytes: file.size, url: file.size ? "blob:recorded" : undefined });
    if (receipt.status !== "ready") throw renderError(receipt.code!, "未能生成视频内容，请重试");
    return file;
  } finally {
    window.clearTimeout(frame);
    signal.removeEventListener("abort", cancel);
    document.removeEventListener("visibilitychange", checkVisibility);
    if (recorder && recorder.state !== "inactive") recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
    player?.dispose(); disposeStage(runtime);
  }
}

/** 预览固定 30fps 输出：首、中、尾三帧；时长不足一帧时统一取最近的合法索引 0。 */
export function directorPreviewFrameIndices(duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("方案时长无效，无法生成预览");
  const last = Math.max(0, Math.ceil(duration * 30) - 1);
  return [0, Math.round(last / 2), last] as const;
}

export type DirectorPreviewFrameRenderer = {
  renderFrame(frameIndex: number, signal: AbortSignal): Promise<Uint8Array>;
  release?(): void | Promise<void>;
};

/** 串行渲染首中尾三张预览；取消或失败都先释放渲染端，不残留场景运行时。 */
export async function renderDirectorPreviewFrames(duration: number, signal: AbortSignal, renderer: DirectorPreviewFrameRenderer) {
  const indices = directorPreviewFrameIndices(duration);
  const frames: { frameIndex: number; time: number; bytes: Uint8Array }[] = [];
  try {
    for (const frameIndex of indices) {
      signal.throwIfAborted();
      const bytes = await renderer.renderFrame(frameIndex, signal);
      signal.throwIfAborted();
      if (!bytes?.length) throw new Error("导演预览渲染失败：帧内容为空");
      frames.push({ frameIndex, time: frameIndex / 30, bytes });
    }
    return frames;
  } finally {
    await renderer.release?.();
  }
}

/** 逐帧导出计划：固定 30fps，帧号 0 到 ceil(duration×30)−1，时间严格按 i/30 采样，不看墙钟。 */
export function directorFrameCount(duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("方案时长无效，无法生成帧计划");
  return Math.ceil(duration * 30);
}

export function* directorFramePlan(duration: number, signal?: AbortSignal) {
  const frameCount = directorFrameCount(duration);
  for (let index = 0; index < frameCount; index += 1) {
    signal?.throwIfAborted();
    yield { index, time: index / 30 };
  }
}
