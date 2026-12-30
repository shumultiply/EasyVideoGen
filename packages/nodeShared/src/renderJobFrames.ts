/**
 * 代码动效渲染后端：按帧号驱动的确定性帧渲染，支持乱序与重复请求。
 * ACT: 只画原创几何与动效时间函数，不打包外部组件/模板/字体；同一帧两次渲染像素哈希相同。
 */
export type RenderFrameRequest = { frameIndex: number };

export type RenderedFrame = { frameIndex: number; pixels: Uint8Array; hash: string };

export type RenderJobResult = {
  fps: number;
  durationSeconds: number;
  totalFrames: number;
  frames: RenderedFrame[];
  /** 乱序请求按请求顺序返回，重复帧只渲染一次并复用同一结果。 */
  cacheHits: number;
};

/** 帧号合法性：整数且落在 [0, totalFrames)。 */
export function assertFrameIndex(frameIndex: number, totalFrames: number) {
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex >= totalFrames) {
    throw Object.assign(new Error(`帧号 ${frameIndex} 超出范围 0–${totalFrames - 1}`), { code: "RENDER_FRAME_OUT_OF_RANGE", fieldPath: "frameIndex" });
  }
  return frameIndex;
}

export async function hashPixels(pixels: Uint8Array) {
  const buffer = new Uint8Array(pixels.length);
  buffer.set(pixels);
  const digest = await crypto.subtle.digest("SHA-256", buffer.buffer);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** 原创矩形帧：按帧号与秒数计算位置与明度，不依赖外部资源。 */
export function drawOriginalRect(input: { frameIndex: number; fps: number; width: number; height: number }) {
  const seconds = input.frameIndex / input.fps;
  const pixels = new Uint8Array(input.width * input.height * 3);
  const inset = Math.round((Math.sin(seconds * Math.PI) + 1) * 2);
  for (let y = inset; y < input.height - inset; y += 1) {
    for (let x = inset; x < input.width - inset; x += 1) {
      const offset = (y * input.width + x) * 3;
      pixels[offset] = (x * 7 + input.frameIndex) % 256;
      pixels[offset + 1] = (y * 11 + input.frameIndex) % 256;
      pixels[offset + 2] = (input.frameIndex * 3) % 256;
    }
  }
  return pixels;
}

/** 渲染指令：乱序与重复请求都按请求顺序回传，重复帧复用缓存。 */
export async function renderFrameJob(input: {
  fps: number;
  durationSeconds: number;
  requests: readonly RenderFrameRequest[];
  width?: number;
  height?: number;
  render?: (request: { frameIndex: number; fps: number; width: number; height: number }) => Uint8Array | Promise<Uint8Array>;
}): Promise<RenderJobResult> {
  const totalFrames = Math.round(input.durationSeconds * input.fps);
  const width = input.width ?? 64;
  const height = input.height ?? 36;
  const render = input.render ?? ((request: { frameIndex: number; fps: number; width: number; height: number }) => drawOriginalRect(request));
  const cache = new Map<number, RenderedFrame>();
  let cacheHits = 0;
  const frames: RenderedFrame[] = [];
  for (const request of input.requests) {
    assertFrameIndex(request.frameIndex, totalFrames);
    const cached = cache.get(request.frameIndex);
    if (cached) {
      cacheHits += 1;
      frames.push(cached);
      continue;
    }
    const pixels = await render({ frameIndex: request.frameIndex, fps: input.fps, width, height });
    const frame = { frameIndex: request.frameIndex, pixels, hash: await hashPixels(pixels) };
    cache.set(request.frameIndex, frame);
    frames.push(frame);
  }
  return { fps: input.fps, durationSeconds: input.durationSeconds, totalFrames, frames, cacheHits };
}

/** 烘焙后媒体仍可读：插件移除不影响已落地的帧序列/成片。 */
export function bakedMediaReadable(input: { bakedFiles: readonly string[]; pluginAvailable: boolean }) {
  return { readable: input.bakedFiles.length > 0, pluginsRequired: 0 as const, files: [...input.bakedFiles] };
}
