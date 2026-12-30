/**
 * 视频导出决策与录制状态：逐帧是默认路径，原生录制只在明确选择且环境满足时使用。
 * ACT: 编码能力、可见性与体积上限都在提交前判定；失败作业不发布半片，也不留临时节点。
 */
export const directorVideoMaxDuration = 300;
export const nativeRecorderLimitBytes = 100 * 1024 * 1024;
export const directorVideoFps = 30;

export type VideoExportDecision =
  | { ok: true; mode: "frames" | "realtime"; frameCount: number }
  | { ok: false; code: "planRequired" | "encoderUnavailable" | "visibilityLost" | "durationExceeded" | "needsModeApproval" };

export type FfmpegToolLike = { path?: string | null; version?: string | null; error?: string | null };
export type FfmpegStatusLike = { tools?: { ffmpeg?: FfmpegToolLike; ffprobe?: FfmpegToolLike } };

/** 宿主实际探测结果：FFmpeg 与 ffprobe 都可用才算就绪；未知、缺一或报错都按不可用处理。 */
export function ffmpegToolsReady(status: unknown): boolean {
  const tools = (status as FfmpegStatusLike | undefined)?.tools;
  const ready = (tool: FfmpegToolLike | undefined) => Boolean(tool && tool.path && tool.version && !tool.error);
  return ready(tools?.ffmpeg) && ready(tools?.ffprobe);
}

export function decideVideoExport(input: {
  planId?: string;
  duration: number;
  requestedMode: "frames" | "realtime";
  recorderMp4Supported: boolean;
  ffmpegAvailable: boolean;
  documentHidden: boolean;
  /** ACT: 真实导出需要人工确认模式切换；保留缺省旧行为供既有决策调用兼容。 */
  requireModeApproval?: boolean;
}): VideoExportDecision {
  if (!input.planId) return { ok: false, code: "planRequired" };
  if (input.duration > directorVideoMaxDuration) return { ok: false, code: "durationExceeded" };
  if (input.requestedMode === "realtime") {
    if (input.documentHidden) return { ok: false, code: "visibilityLost" };
    if (!input.recorderMp4Supported) {
      if (!input.ffmpegAvailable) return { ok: false, code: "encoderUnavailable" };
      // ACT: 显式实时录制但浏览器不支持 MP4 时不能静默转逐帧；需人工重新指定 frames 才生成新请求。
      return input.requireModeApproval === true
        ? { ok: false, code: "needsModeApproval" }
        : { ok: true, mode: "frames", frameCount: Math.ceil(input.duration * directorVideoFps) };
    }
    return { ok: true, mode: "realtime", frameCount: Math.ceil(input.duration * directorVideoFps) };
  }
  // 逐帧模式只依赖服务端 FFmpeg。
  if (!input.ffmpegAvailable) return { ok: false, code: "encoderUnavailable" };
  return { ok: true, mode: "frames", frameCount: Math.ceil(input.duration * directorVideoFps) };
}

/** 原生录制的累计体积与可见性守卫：超限或隐藏时停止并标记不可发布。 */
export class NativeRecorderGuard {
  private bytes = 0;
  private published = false;
  readonly limitBytes: number;

  constructor(limitBytes = nativeRecorderLimitBytes) {
    this.limitBytes = limitBytes;
  }

  addChunk(bytes: number) {
    this.bytes += bytes;
    if (this.bytes > this.limitBytes) {
      throw Object.assign(new Error(`原生录制累计超过 100 MiB（当前 ${this.bytes} 字节），已停止且不发布截断结果`), {
        code: "sizeExceeded", status: 409, bytes: this.bytes,
      });
    }
    return this.bytes;
  }

  markPublished() {
    this.published = true;
  }

  get publishedBytes() {
    return this.published ? this.bytes : 0;
  }
}

export type VideoFinishReceipt = { status: "failed" | "ready"; code?: "encodeFailed" | "emptyOutput"; usableUrl?: string; tempNodes: 0 };

/** 录制结束的终态：编码器抛错与零字节输出都不能留下可用地址。 */
export function finishNativeRecording(input: { error?: unknown; bytes: number; url?: string }): VideoFinishReceipt {
  if (input.error !== undefined) return { status: "failed", code: "encodeFailed", tempNodes: 0 };
  if (!input.bytes) return { status: "failed", code: "emptyOutput", tempNodes: 0 };
  return { status: "ready", usableUrl: input.url, tempNodes: 0 };
}
