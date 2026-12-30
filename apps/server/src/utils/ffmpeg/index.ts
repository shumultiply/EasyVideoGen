import { t, translateError, translateMessage } from "@/lib/i18n";
import { dirname, join } from "node:path";
import { build, createFfmpeg, downloadSources, executeFfmpegInWorker, getToolStatus, installFfmpeg, target } from "@easyvideogen/ffmpeg";
import type { BrowserFfmpegRequest, DownloadState, FfmpegMode, FfmpegRemoteEvent, SourceId } from "@easyvideogen/ffmpeg";
import conf from "@/utils/conf";
import { getRuntimePlatform } from "@/lib/platform";

export { executeRemoteFfmpeg } from "@easyvideogen/ffmpeg";

const directory = join(dirname(conf.path), "ffmpeg", target);
let download: DownloadState = { phase: "idle", received: 0 };
let downloadError: unknown;
// ACT: 沿用 server 单进程模型，每次只下载一套程序；不持久化运行中的任务。
let controller: AbortController | undefined;
const requiredListeners = new Set<() => void>();

export function onRequired(listener: () => void) {
  requiredListeners.add(listener);
  return () => { requiredListeners.delete(listener); };
}

export async function prepareWorkspaceFfmpeg(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { tools } = await getStatus();
  signal?.throwIfAborted();
  if (!tools.ffmpeg.path || tools.ffmpeg.error || !tools.ffprobe.path || tools.ffprobe.error) {
    for (const listener of requiredListeners) listener();
    throw Object.assign(new Error("当前操作需要 FFmpeg，请在插件市场下载安装或配置可用版本后重试。"), {
      name: "FfmpegRequiredError", code: "FFMPEG_REQUIRED", status: 424,
    });
  }
  return { ffmpeg: tools.ffmpeg.path, ffprobe: tools.ffprobe.path };
}

export async function createWorkspaceFfmpeg(cwd: string, signal?: AbortSignal) {
  const paths = await prepareWorkspaceFfmpeg(signal);
  const ffmpeg = createFfmpeg(cwd);
  ffmpeg.setFfmpegPath(paths.ffmpeg);
  ffmpeg.setFfprobePath(paths.ffprobe);
  return ffmpeg;
}

// ACT: fluent-ffmpeg 的能力缓存与二进制路径不联动，切换程序后仍返回旧滤镜表；这里按路径自管探测，只缓存成功结果。
let filtersPath = "";
let filters: Set<string> | undefined;
export async function getFilters(): Promise<Set<string> | undefined> {
  const { tools } = await getStatus();
  if (!tools.ffmpeg.path || tools.ffmpeg.error) return undefined;
  if (tools.ffmpeg.path === filtersPath) return filters;
  // ACT: 二进制缺失或损坏时 Bun.spawn 同步抛错；探测失败应返回 undefined 走降级路径，而不是让调用方 500。
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = Bun.spawn([tools.ffmpeg.path, "-filters"], { stdout: "pipe", stderr: "ignore" });
    timer = setTimeout(() => child.kill(), 10000);
    const output = await new Response(child.stdout).text();
    if (await child.exited !== 0) return undefined;
    const names = new Set<string>();
    for (const match of output.matchAll(/^(?: [TSC.]{2,3} )?([^ ]+) +(?:AA?|VV?|\|)->(?:AA?|VV?|\|) +.*$/gm)) names.add(match[1]!);
    filtersPath = tools.ffmpeg.path;
    filters = names;
    return names;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ACT: 编码器表与滤镜表按同一路径缓存；只用于导出前提前给出“缺编码器”的明确结论，探测失败按可用处理。
let encodersPath = "";
let encoders: Set<string> | undefined;
export async function getEncoders(): Promise<Set<string> | undefined> {
  const { tools } = await getStatus();
  if (!tools.ffmpeg.path || tools.ffmpeg.error) return undefined;
  if (tools.ffmpeg.path === encodersPath) return encoders;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = Bun.spawn([tools.ffmpeg.path, "-encoders"], { stdout: "pipe", stderr: "ignore" });
    timer = setTimeout(() => child.kill(), 10000);
    const output = await new Response(child.stdout).text();
    if (await child.exited !== 0) return undefined;
    const names = new Set<string>();
    for (const match of output.matchAll(/^ [VAS][A-Z.]{5} (\S+)/gm)) {
      // 表头图例（`V..... = Video`）也会命中，"=" 不是编码器名。
      if (match[1] !== "=") names.add(match[1]!);
    }
    encodersPath = tools.ffmpeg.path;
    encoders = names;
    return names;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function executeWorkspaceFfmpeg(
  cwd: string,
  request: BrowserFfmpegRequest,
  emit: (event: FfmpegRemoteEvent) => void,
  signal = new AbortController().signal,
  paths?: Awaited<ReturnType<typeof prepareWorkspaceFfmpeg>>,
) {
  const tools = paths ?? await prepareWorkspaceFfmpeg(signal);
  await executeFfmpegInWorker(cwd, tools, request, emit, signal);
}

export function getProgress() {
  return download.error ? { ...download, error: translateError(downloadError ?? download.error) } : download;
}

export async function getStatus() {
  const raw = conf.get("settings", {}).ffmpeg;
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const mode: FfmpegMode = value.mode === "download" || value.mode === "system" ? value.mode : "auto";
  const source = downloadSources.find(item => item.id === value.source)?.id ?? "npmmirror";
  const customPaths = {
    ffmpeg: typeof value.ffmpegPath === "string" ? value.ffmpegPath : undefined,
    ffprobe: typeof value.ffprobePath === "string" ? value.ffprobePath : undefined,
  };
  const tools = await getToolStatus(directory, mode, translateError, customPaths);
  return {
    platform: getRuntimePlatform().os,
    arch: process.arch,
    target,
    supported: Boolean(build),
    directory,
    version: build?.version ?? "",
    sources: downloadSources.map(({ id, label, description, available, homepage }) => ({ id, label: translateMessage(label), description: translateMessage(description), available, homepage })),
    config: { mode, source, ...customPaths },
    tools: { ffmpeg: { ...tools.ffmpeg, error: tools.ffmpeg.error ? translateMessage(tools.ffmpeg.error) : null },
      ffprobe: { ...tools.ffprobe, error: tools.ffprobe.error ? translateMessage(tools.ffprobe.error) : null } },
    download: getProgress(),
  };
}

export function startDownload(source: SourceId) {
  if (controller) throw Object.assign(new Error("正在下载，请等待完成或取消后再试"), { status: 409 });
  if (!downloadSources.some(item => item.id === source && item.available)) throw Object.assign(new Error("此下载源暂不可用，请选择其他下载源"), { status: 400 });
  if (!build) throw Object.assign(new Error(t`暂不支持自动下载 ${target} 版本`), { status: 400 });
  const active = new AbortController();
  controller = active;
  download = { phase: "downloading", received: 0 };
  downloadError = undefined;
  void installFfmpeg(directory, source, active.signal, state => { download = state; }).then(() => {
    download = { phase: "completed", received: 0 };
  }).catch((error: unknown) => {
    downloadError = error;
    download = active.signal.aborted
      ? { phase: "cancelled", received: 0 }
      : { phase: "error", received: 0, error: error instanceof Error ? error.message : String(error) };
  }).finally(() => { controller = undefined; });
  return getProgress();
}

export function cancelDownload() {
  if (download.phase !== "installing") controller?.abort();
  return getProgress();
}
