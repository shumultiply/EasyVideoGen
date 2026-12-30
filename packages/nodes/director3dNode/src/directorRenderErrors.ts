/**
 * 离屏导帧的失败阶段：WebGL/舞台创建失败与 PNG 编码失败分开报，已建资源只释放一次。
 * ACT: 任一阶段失败都不上传；PNG 为空时释放已建舞台，避免泄漏。
 */
export type RenderStage = { toBlob(): Promise<unknown | null>; dispose(): void };

export function renderError(code: "stageUnavailable" | "pngFailed" | "encodeFailed" | "emptyOutput", message: string, cause?: unknown) {
  return Object.assign(new Error(message), { code, status: 500, ...(cause !== undefined ? { cause } : {}) });
}

export async function renderFramePng(input: {
  createStage: () => Promise<RenderStage>;
  render: (stage: RenderStage) => Promise<void>;
  upload: (blob: unknown) => Promise<unknown>;
  signal?: AbortSignal;
}) {
  let stage: RenderStage | undefined;
  try {
    stage = await input.createStage();
  } catch (error) {
    throw renderError("stageUnavailable", "离屏渲染环境不可用，请检查浏览器 WebGL 支持", error);
  }
  try {
    input.signal?.throwIfAborted();
    await input.render(stage);
    input.signal?.throwIfAborted();
    const blob = await stage.toBlob();
    if (!blob) throw renderError("pngFailed", "PNG 编码失败，请重试或降低画布尺寸");
    input.signal?.throwIfAborted();
    return await input.upload(blob);
  } finally {
    stage.dispose();
  }
}
