/**
 * 独立渲染后端登记：本机动效进程只登记帧输入、产物与可用性；缺后端只禁用该动态入口。
 * ACT: 后端只渲染原创矩形与字幕条，不运行项目任意代码，也不发起外部网络请求。
 */
export type BackendFrameInput = { frameIndex: number; fps: number; width: number; height: number };
export type BackendFrameOutput = { artifactPath: string; sha256: string; backendId: string };

export type LocalBackendRegistration = {
  id: string;
  label: string;
  /** 是否可用；不可用时只禁用动态入口，FFmpeg 仍可选。 */
  available: boolean;
  frameInput: "frames";
  /** 支持的原创图元白名单；不允许任意脚本。 */
  primitives: readonly ("rect" | "subtitleBar")[];
};

const registrations = new Map<string, LocalBackendRegistration>();

export function registerLocalBackend(registration: LocalBackendRegistration) {
  if (!registration.primitives.every(item => item === "rect" || item === "subtitleBar")) {
    throw Object.assign(new Error("渲染后端只支持原创矩形与字幕条，拒绝运行项目任意代码"), { code: "BACKEND_PRIMITIVE_FORBIDDEN" });
  }
  registrations.set(registration.id, { ...registration, primitives: [...registration.primitives] });
  return true;
}

export function removeLocalBackend(id: string) {
  return registrations.delete(id);
}

export function availableBackendIds() {
  return [...registrations.values()].filter(item => item.available).map(item => item.id);
}

export type BackendSelection = { backendId: "ffmpeg" | string; dynamicEnabled: boolean; warnings: string[] };

/** 选后端：没有可用后端时仍回退 FFmpeg，只禁用动态入口。 */
export function selectRenderBackendForPlan(input: { requestedId?: string; hasDynamicContent: boolean }): BackendSelection {
  const available = availableBackendIds();
  if (input.requestedId && available.includes(input.requestedId)) {
    return { backendId: input.requestedId, dynamicEnabled: input.hasDynamicContent, warnings: [] };
  }
  const warnings = input.requestedId
    ? [`渲染后端 ${input.requestedId} 不可用，动态效果入口已禁用；其余片段仍用 FFmpeg 导出`]
    : input.hasDynamicContent && !available.length
    ? ["没有可用的动效后端，动态入口已禁用；其余片段仍用 FFmpeg 导出"]
    : [];
  return { backendId: "ffmpeg", dynamicEnabled: input.hasDynamicContent && available.length > 0, warnings };
}

/** 帧驱动渲染：2 秒 30fps = 60 帧，按帧号顺序离屏渲染，产出可探测的帧引用。 */
export type FrameRenderer = { renderFrame(input: BackendFrameInput): Promise<Uint8Array> };

export async function renderBackendFrames(input: { durationSeconds: number; fps: number; width: number; height: number; renderer: FrameRenderer }) {
  const totalFrames = Math.round(input.durationSeconds * input.fps);
  const frames: { frameIndex: number; bytes: Uint8Array }[] = [];
  for (let frameIndex = 0; frameIndex < totalFrames; frameIndex += 1) {
    const bytes = await input.renderer.renderFrame({ frameIndex, fps: input.fps, width: input.width, height: input.height });
    if (!bytes.length) throw Object.assign(new Error(`第 ${frameIndex} 帧渲染为空`), { code: "BACKEND_FRAME_EMPTY" });
    frames.push({ frameIndex, bytes });
  }
  return { totalFrames, frames: frames.length, bytes: frames };
}

/** 烘焙后的片段关闭后端仍可再次导出：输出已是普通媒体文件。 */
export function canExportBakedClip(input: { baked: boolean; backendAvailable: boolean }) {
  // ACT: 已烘焙的片段不再依赖动效后端，后端下线也不影响再次导出。
  return input.baked || input.backendAvailable;
}

/** 像素哈希：同一输入两次渲染必须一致。 */
export async function pixelHash(bytes: Uint8Array) {
  // ACT: 复制到独立 ArrayBuffer，避免共享缓冲区类型与 digest 入参不兼容。
  const buffer = new Uint8Array(bytes.length);
  buffer.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buffer.buffer);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// ── 获权外部渲染后端：只向已授权受控连接器传冻结参数与有界素材清单，核对尺寸/帧数/透明能力 ──

export type AuthorizedRenderConnector = {
  id: string;
  /** 连接器是否支持透明通道（alpha）。 */
  alpha: boolean;
  renderFrame(input: BackendFrameInput & { materials: readonly string[] }): Promise<{ bytes: Uint8Array; width?: number; height?: number }>;
};

export type ExternalBackendLoss = { code: string; message: string };

export type ExternalBackendRun = {
  started: boolean;
  code?: "BACKEND_AUTHORIZATION_REQUIRED" | "BACKEND_MATERIAL_LIMIT" | "BACKEND_NOT_READY";
  backendId: string;
  frames: number;
  expectedFrames: number;
  decoded: number;
  losses: ExternalBackendLoss[];
  ready: boolean;
  authorization?: { grantId: string };
};

/**
 * 运行获权外部渲染后端：缺授权/材料越界时不启动连接器（0 调用）；
 * 启动后向连接器传宽高、帧号、帧率与有界素材清单，并核对返回尺寸、帧数与透明通道能力，能力不足给明确损失。
 */
export async function runAuthorizedExternalFrames(input: {
  authorization?: { granted: boolean; grantId?: string } | null;
  connector: AuthorizedRenderConnector;
  width: number;
  height: number;
  fps: number;
  durationSeconds: number;
  materials?: readonly string[];
  maxMaterials?: number;
  requireAlpha?: boolean;
}): Promise<ExternalBackendRun> {
  const expectedFrames = Math.round(input.durationSeconds * input.fps);
  const materials = input.materials ?? [];
  const maxMaterials = input.maxMaterials ?? 32;
  if (!input.authorization || input.authorization.granted !== true || !input.authorization.grantId) {
    return {
      started: false,
      code: "BACKEND_AUTHORIZATION_REQUIRED",
      backendId: input.connector.id,
      frames: 0,
      expectedFrames,
      decoded: 0,
      losses: [{ code: "BACKEND_AUTHORIZATION_REQUIRED", message: "外部渲染后端缺少宿主授权，未启动连接器，0 调用" }],
      ready: false,
    };
  }
  if (materials.length > maxMaterials) {
    return {
      started: false,
      code: "BACKEND_MATERIAL_LIMIT",
      backendId: input.connector.id,
      frames: 0,
      expectedFrames,
      decoded: 0,
      losses: [{ code: "BACKEND_MATERIAL_LIMIT", message: `素材清单超过上限 ${maxMaterials} 项，未启动连接器` }],
      ready: false,
    };
  }
  const losses: ExternalBackendLoss[] = [];
  if (input.requireAlpha === true && input.connector.alpha !== true) {
    losses.push({ code: "BACKEND_ALPHA_UNSUPPORTED", message: "外部渲染后端不支持透明通道（alpha），透明效果将丢失，需改用支持透明的后端或移除透明需求" });
  }
  const bounded = [...materials];
  let frames = 0;
  let decoded = 0;
  for (let frameIndex = 0; frameIndex < expectedFrames; frameIndex += 1) {
    const output = await input.connector.renderFrame({ frameIndex, fps: input.fps, width: input.width, height: input.height, materials: bounded });
    frames += 1;
    const bytes = output?.bytes;
    const sizeMatches = (output?.width === undefined || output.width === input.width) && (output?.height === undefined || output.height === input.height);
    if (!bytes || !bytes.length) {
      losses.push({ code: "BACKEND_FRAME_EMPTY", message: `第 ${frameIndex} 帧没有任何图像数据` });
      continue;
    }
    if (!sizeMatches) {
      losses.push({ code: "BACKEND_FRAME_SIZE_MISMATCH", message: `第 ${frameIndex} 帧尺寸 ${output?.width ?? "?"}×${output?.height ?? "?"} 与计划 ${input.width}×${input.height} 不符` });
      continue;
    }
    // 透明通道按 RGBA 四通道核对；不透明后端按 RGB 三通道核对，长度不符即不可解码。
    const channels = input.requireAlpha === true ? 4 : 3;
    const expectedBytes = input.width * input.height * channels;
    if (bytes.length !== expectedBytes) {
      losses.push({ code: "BACKEND_FRAME_DECODE_FAILED", message: `第 ${frameIndex} 帧字节长度 ${bytes.length} 与 ${input.width}×${input.height}×${channels} 不符，无法解码` });
      continue;
    }
    decoded += 1;
  }
  if (frames !== expectedFrames) losses.push({ code: "BACKEND_FRAME_COUNT_MISMATCH", message: `实际帧数 ${frames} 与计划 ${expectedFrames} 不符` });
  if (decoded !== expectedFrames) losses.push({ code: "BACKEND_FRAMES_INCOMPLETE", message: `可解码帧 ${decoded}/${expectedFrames}，未达到成片要求` });
  const ready = decoded === expectedFrames && frames === expectedFrames && losses.length === 0;
  return {
    started: true,
    ...(ready ? {} : { code: "BACKEND_NOT_READY" as const }),
    backendId: input.connector.id,
    frames,
    expectedFrames,
    decoded,
    losses,
    ready,
    authorization: { grantId: input.authorization.grantId },
  };
}
