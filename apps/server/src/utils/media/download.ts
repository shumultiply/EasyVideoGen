import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { copyFile, lstat, mkdir, open, readdir, rename, stat, unlink } from "@easyvideogen/file";
import { t } from "@/lib/i18n";
import { remoteAddress, resolvePublicAddresses } from "@/utils/workspace/download";

/**
 * 供应商产物下载的断点续传与原子落盘。
 *
 * 检查点统一落在 `.part` 文件里：`<partDirectory>/<sha256(checkpointKey)>.part`。
 * 选择文件而不是 sqlite，是因为产物本体本来就在工作区文件系统中，`.part` 与最终文件同盘，
 * 完成时可用一次 rename 原子提交；进程被杀后文件长度天然就是已下载字节数，不需要额外写库。
 * 默认 checkpointKey 为源 URL；供应商签名 URL 续签后调用方传入稳定的任务粒度 key
 * （如 `job:<providerJobId>:<assetIndex>`），即可在同一条下载上换新 URL 继续 Range。
 */

const downloadMaxAttempts = 4;
const downloadMaxUrlRefreshes = 2;
const downloadRetryDelayMs = 400;
const downloadAttemptTimeout = 10 * 60 * 1000;
const partMaxAgeMs = 24 * 60 * 60 * 1000;
const partNamePattern = /^[0-9a-f]{64}\.part$/;
const inFlightPartDownloads = new Map<string, Promise<DownloadPartResult>>();

export class DownloadUrlExpiredError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(t`下载生成结果的链接已过期（HTTP ${status}）`);
    this.name = "DownloadUrlExpiredError";
    this.status = status;
  }
}

class DownloadHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DownloadHttpError";
    this.status = status;
  }
}

class DownloadTooLargeError extends Error {
  readonly status = 400;

  constructor() {
    super(t`生成文件不能超过 100 MB`);
    this.name = "DownloadTooLargeError";
  }
}

export type DownloadPartOptions = {
  url: string;
  /** `.part` 文件所在目录；必须与最终资产文件同盘，保证 rename 原子。 */
  partDirectory: string;
  /** 断点键；缺省用 URL。签名 URL 续签时调用方应传稳定键。 */
  checkpointKey?: string;
  maxBytes: number;
  signal?: AbortSignal;
  /** 仅限本次下载的供应商鉴权头；跨来源重定向时不会转发。 */
  headers?: Record<string, string>;
  /** 供应商链接过期时换取新 URL 与对应下载头；返回 null 表示无法刷新。 */
  refreshAsset?: (status: number) => Promise<{ url: string; headers?: Record<string, string> } | null>;
};

export type DownloadPartResult = {
  partPath: string;
  bytes: number;
  /** 响应 Content-Type，可能为空；调用方仍需按文件头校正。 */
  mimeType: string;
  /** 本次调用是否复用了同一进程内进行中的下载。 */
  shared: boolean;
};

export function downloadPartPath(partDirectory: string, checkpointKey: string) {
  return join(partDirectory, `${createHash("sha256").update(checkpointKey).digest("hex")}.part`);
}

async function fileSize(path: string) {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

// ACT: 断点文件长期无人续传会占空间；只清理 24 小时未更新的标准 .part，活跃下载的 mtime 会持续刷新。
function prunePartFiles(partDirectory: string) {
  void (async () => {
    const entries = await readdir(partDirectory, { withFileTypes: true }).catch(() => []);
    const cutoff = Date.now() - partMaxAgeMs;
    await Promise.all(entries.map(async entry => {
      if (!entry.isFile() || !partNamePattern.test(entry.name)) return;
      const path = join(partDirectory, entry.name);
      const info = await lstat(path).catch(() => null);
      if (info && info.mtimeMs < cutoff) await unlink(path).catch(() => {});
    }));
  })().catch(() => {});
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

// ACT: 与 sleep 同源的取消感知原语，用于让复用他人下载的一方保留自己的取消语义。
function abortRejection(signal: AbortSignal) {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function contentRange(value: string | null) {
  const matched = value ? /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim()) : null;
  if (!matched) return null;
  return { start: Number(matched[1]), end: Number(matched[2]), total: matched[3] === "*" ? undefined : Number(matched[3]) };
}

function retryableStatus(status: number) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function retryable(error: unknown) {
  if (error instanceof DownloadHttpError) return retryableStatus(error.status);
  if (error instanceof DownloadUrlExpiredError || error instanceof DownloadTooLargeError) return false;
  // ACT: fetch/阅读流错误通常是连接重置、提前关闭或超时（TypeError/ECONNRESET），按可重试处理。
  return true;
}

async function truncatePart(path: string) {
  const handle = await open(path, "w");
  await handle.close();
}

type AttemptResult = { restart: true } | { restart: false; mimeType: string; bytes: number };

// ACT: 产物 URL 出自供应商响应，按不可信输入逐跳校验公网地址，防止借服务端下载探测本机/内网（SSRF）。
// 重定向手工跟随，跨来源时移除供应商鉴权头；已知上限是 DNS 解析与实际连接之间仍可能 rebinding。
async function assertPublicMediaUrl(url: string, signal?: AbortSignal) {
  const parsed = remoteAddress(url);
  await resolvePublicAddresses(parsed.hostname.replace(/^\[|\]$/g, ""), signal);
}

async function attemptDownload(
  url: string,
  partPath: string,
  offset: number,
  maxBytes: number,
  signal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  downloadHeaders?: Record<string, string>,
): Promise<AttemptResult> {
  const attemptSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const headers: Record<string, string> = { ...downloadHeaders, "accept-encoding": "identity" };
  if (offset > 0) headers.range = `bytes=${offset}-`;
  let currentUrl = url;
  let currentHeaders = headers;
  let response: Response | undefined;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    await assertPublicMediaUrl(currentUrl, signal);
    response = await fetch(currentUrl, { headers: currentHeaders, signal: attemptSignal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => {});
    if (!location) throw new DownloadHttpError(response.status, t`下载重定向缺少目标地址`);
    let next: URL;
    try { next = new URL(location, currentUrl); }
    catch { throw new DownloadHttpError(response.status, t`下载重定向地址无效`); }
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new DownloadHttpError(response.status, t`下载重定向地址无效`);
    if (next.origin !== new URL(currentUrl).origin) {
      currentHeaders = Object.fromEntries(Object.entries(currentHeaders).filter(([name]) => !["authorization", "proxy-authorization", "cookie"].includes(name.toLowerCase())));
    }
    currentUrl = next.href;
    response = undefined;
  }
  if (!response) throw new DownloadHttpError(310, t`下载重定向次数过多`);
  if (response.status === 401 || response.status === 403 || response.status === 410) {
    await response.body?.cancel().catch(() => {});
    throw new DownloadUrlExpiredError(response.status);
  }
  if (response.status === 416) {
    await response.body?.cancel().catch(() => {});
    const matched = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
    const total = matched ? Number(matched[1]) : undefined;
    if (offset > 0 && total === offset) return { restart: false, mimeType: "", bytes: offset };
    if (offset > 0) { await truncatePart(partPath); return { restart: true }; }
    // 没有 Range 仍返回 416 属于服务器异常，直接失败而不是空转重试。
    throw new DownloadHttpError(response.status, t`下载生成结果失败（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new DownloadHttpError(response.status, t`下载生成结果失败（HTTP ${response.status}）`);
  }

  let append = offset > 0 && response.status === 206;
  let start = offset;
  if (response.status === 206) {
    const range = contentRange(response.headers.get("content-range"));
    // ACT: 206 必须从请求的偏移开始；服务器给了其他区间（或缺少 Content-Range）就整段重下，避免拼错字节。
    if (!range || range.start !== offset) {
      await response.body?.cancel().catch(() => {});
      await truncatePart(partPath);
      return { restart: true };
    }
    const total = range.total;
    if (total !== undefined && total > maxBytes) {
      await response.body?.cancel().catch(() => {});
      await truncatePart(partPath);
      throw new DownloadTooLargeError();
    }
  } else if (response.status === 200) {
    // 服务器忽略 Range 时从头写，part 由 open(..., "w") 截断。
    append = false;
    start = 0;
    const declaredLength = response.headers.get("content-length");
    if (declaredLength !== null && Number(declaredLength) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new DownloadTooLargeError();
    }
  }

  const reader = response.body?.getReader();
  if (!reader) {
    await response.body?.cancel().catch(() => {});
    throw new Error(t`生成结果为空`);
  }
  const handle = await open(partPath, append ? "a" : "w");
  let written = start;
  let received = 0;
  const declaredHeader = response.headers.get("content-length");
  const declared = declaredHeader === null ? undefined : Number(declaredHeader);
  try {
    while (true) {
      attemptSignal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      written += value.byteLength;
      if (written > maxBytes) throw new DownloadTooLargeError();
      for (let position = 0; position < value.byteLength;) {
        const { bytesWritten } = await handle.write(value, position, value.byteLength - position);
        if (!bytesWritten) throw new Error(t`写入下载文件失败`);
        position += bytesWritten;
      }
      received += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    await handle.close();
  }
  // ACT: 声明长度与实际收到的字节不一致说明连接被提前关闭，保留已写部分并交给上层续传。
  if (declared !== undefined && Number.isFinite(declared) && received < declared) throw new Error(t`下载连接中断`);
  const mimeType = response.headers.get("content-type") ?? "";
  return { restart: false, mimeType, bytes: written };
}

/**
 * 下载 URL 到 `.part` 文件；已存在同 key 的 `.part` 时用 Range 从断点继续。
 * 返回时数据已完整写入 `.part`，调用方校验类型后须调用 commitDownloadedAsset() 原子提交。
 */
async function downloadPart(options: DownloadPartOptions): Promise<DownloadPartResult> {
  const checkpointKey = options.checkpointKey ?? options.url;
  const partPath = downloadPartPath(options.partDirectory, checkpointKey);
  await mkdir(options.partDirectory, { recursive: true });
  prunePartFiles(options.partDirectory);

  let url = options.url;
  let headers = options.headers;
  let attempts = 0;
  let refreshes = 0;
  let offset = await fileSize(partPath);
  if (offset > options.maxBytes) {
    await truncatePart(partPath);
    offset = 0;
  }

  while (true) {
    options.signal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(downloadAttemptTimeout);
    try {
      // 每次尝试前重建目录：并发任务清理空 .parts 目录时不至于让后续续传因 ENOENT 失败。
      await mkdir(options.partDirectory, { recursive: true });
      const result = await attemptDownload(url, partPath, offset, options.maxBytes, options.signal, timeoutSignal, headers);
      if (!result.restart) return { partPath, bytes: result.bytes, mimeType: result.mimeType, shared: false };
      offset = 0;
    } catch (error) {
      // 调用方取消不重试、不刷新，已写入的 .part 保留为下次断点。
      options.signal?.throwIfAborted();
      if (error instanceof DownloadUrlExpiredError) {
        if (!options.refreshAsset || refreshes >= downloadMaxUrlRefreshes) throw error;
        refreshes++;
        const refreshed = await options.refreshAsset(error.status);
        if (!refreshed) throw error;
        url = refreshed.url;
        headers = refreshed.headers;
        offset = await fileSize(partPath);
        continue;
      }
      // 单次 attempt 的网络超时（非调用方取消）视为可重试。
      const timedOut = timeoutSignal.aborted;
      if ((retryable(error) || timedOut) && !(error instanceof DownloadTooLargeError) && attempts < downloadMaxAttempts - 1) {
        attempts++;
        await sleep(downloadRetryDelayMs * attempts, options.signal);
        offset = await fileSize(partPath);
        continue;
      }
      throw error;
    }
  }
}

export async function downloadAssetToPart(options: DownloadPartOptions): Promise<DownloadPartResult> {
  const checkpointKey = options.checkpointKey ?? options.url;
  const partPath = downloadPartPath(options.partDirectory, checkpointKey);
  const key = resolve(partPath);
  const normalizedKey = process.platform === "win32" ? key.toLowerCase() : key;
  const pending = inFlightPartDownloads.get(normalizedKey);
  if (pending) {
    // ACT: 后到者复用进行中的下载，但保留自身取消语义：取消即刻退出，不等先到者跑完（单次尝试上限 10 分钟）。
    const result = await (options.signal ? Promise.race([pending, abortRejection(options.signal)]) : pending);
    options.signal?.throwIfAborted();
    return { ...result, shared: true };
  }

  // ACT: 同一进程内仅按 .part 路径合并并发下载；持有时间覆盖完整下载重试（单次尝试最长 10 分钟），不跨进程互斥。
  const download = downloadPart(options);
  inFlightPartDownloads.set(normalizedKey, download);
  try {
    return await download;
  } finally {
    if (inFlightPartDownloads.get(normalizedKey) === download) inFlightPartDownloads.delete(normalizedKey);
  }
}

/** 校验失败时丢弃本次下载的 `.part`；复用进行中下载的调用方不得删除共享文件。 */
export async function discardDownloadedPart(result: DownloadPartResult) {
  if (!result.shared) await unlink(result.partPath).catch(() => {});
}

/** 把已完整下载的 `.part` 复制为最终资产文件；先写临时文件再改名，避免半截正式文件。 */
export async function commitDownloadedAsset(partPath: string, targetPath: string) {
  await mkdir(dirname(targetPath), { recursive: true });
  // ACT: 不直接 rename 共享的 `.part`：并发任务可能复用了同一次下载，
  // 先提交者把文件改走会让后到者 ENOENT。复制提交后 `.part` 留给 24h 清理。
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await copyFile(partPath, tempPath);
    await rename(tempPath, targetPath);
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

/** 读取文件头用于 MIME 嗅探，避免为了校验把整个产物重新读入内存。 */
export async function readFileHeader(path: string) {
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return header.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
