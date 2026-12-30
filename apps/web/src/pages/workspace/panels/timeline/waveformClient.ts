/**
 * 时间轴波形读取：服务端把音轨按桶解码成归一化峰值，客户端按「工作区 + 文件 + 桶数」缓存并合并并发请求。
 * 波形只是可视化派生数据，读取失败不影响播放，调用方按需展示「波形不可用」。
 */
export type WaveformResult = {
  /** 每个桶的峰值，已归一到 0..1。 */
  peaks: number[];
  buckets: number;
  durationSeconds: number;
  /** 是否命中了服务端缓存。 */
  cached: boolean;
};

/** 可注入的 fetch 形状：只用到这一个调用签名，测试里返回 Response 的函数即可。 */
export type WaveformFetch = (input: string, init: RequestInit) => Promise<Response>;

export type FetchWaveformOptions = {
  /** 工作区绝对路径；与 useWorkspaceFiles 的 directory 一致。 */
  directory: string;
  /** 工作区内媒体文件相对路径。 */
  path: string;
  buckets: number;
  signal?: AbortSignal;
  /** 测试或特殊环境注入的 fetch；默认用全局 fetch。 */
  fetchImpl?: WaveformFetch;
};

const endpoint = "/api/timeline/waveform";
export const minWaveformBuckets = 64;
export const maxWaveformBuckets = 20000;
/** 桶数会随缩放变化；每个文件都留一份缓存时内存会持续增长，只保留最近用到的若干份。 */
const maxCacheEntries = 64;
const cache = new Map<string, WaveformResult>();
type InflightEntry = {
  promise: Promise<WaveformResult>;
  controller: AbortController;
  /** 共享同一请求的调用方数量；全部放弃后中止请求，避免 FFmpeg 在后台白跑。 */
  waiters: number;
  settled: boolean;
};
const inflight = new Map<string, InflightEntry>();

/** 服务端返回错误时仍保留 HTTP 状态码，便于调用方区分「无音轨」「超长」「超时」等情况。 */
export class WaveformError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "WaveformError";
    this.status = status;
  }
}

/** 按像素宽度决定桶数：每像素至少一个桶，并向上对齐到 64 的倍数，减少缩放途中反复请求不同桶数。 */
export function waveformBucketsForWidth(widthPx: number) {
  const width = Number.isFinite(widthPx) ? Math.max(1, Math.round(widthPx)) : 1;
  const aligned = Math.ceil(width / minWaveformBuckets) * minWaveformBuckets;
  return Math.min(maxWaveformBuckets, Math.max(minWaveformBuckets, aligned));
}

/**
 * 按片段在素材中的入点裁出对应区间的峰值，供片段宽度只表示 [trimIn, trimIn + duration] 时使用。
 * 返回长度与「片段时长占素材时长的比例 × 桶数」一致；片段越过素材末尾的部分补 0，保证时间对齐不被拉伸。
 * 只有显式传入 trimInSeconds 才裁剪；缺少素材时长或片段时长时按整段返回，未传入点的调用方行为不变。
 */
export function trimWaveformPeaks(options: {
  peaks: number[];
  /** 素材总时长（秒）。 */
  sourceDurationSeconds: number;
  /** 片段在素材中的入点（秒）；不传表示绘制整段素材。 */
  trimInSeconds?: number;
  /** 片段时长（秒）。 */
  durationSeconds: number;
}): number[] {
  const { peaks, sourceDurationSeconds, trimInSeconds, durationSeconds } = options;
  if (!peaks.length || trimInSeconds === undefined) return peaks;
  const validSource = Number.isFinite(sourceDurationSeconds) && sourceDurationSeconds > 0;
  const validWindow = Number.isFinite(trimInSeconds) && trimInSeconds >= 0
    && Number.isFinite(durationSeconds) && durationSeconds > 0;
  if (!validSource || !validWindow || (trimInSeconds === 0 && durationSeconds >= sourceDurationSeconds)) return peaks;
  const endSeconds = trimInSeconds + durationSeconds;
  const fromIndex = Math.max(0, Math.min(peaks.length, Math.floor((trimInSeconds / sourceDurationSeconds) * peaks.length)));
  const toIndex = Math.max(fromIndex, Math.min(peaks.length, Math.ceil((Math.min(endSeconds, sourceDurationSeconds) / sourceDurationSeconds) * peaks.length)));
  const targetLength = Math.max(1, Math.ceil((durationSeconds / sourceDurationSeconds) * peaks.length));
  const slice = peaks.slice(fromIndex, toIndex);
  if (slice.length >= targetLength) return slice.slice(0, targetLength);
  return [...slice, ...new Array<number>(targetLength - slice.length).fill(0)];
}

/** 清空缓存与在途请求；缩放级别对应的缓存过期或测试之间需要重置时调用。 */
export function clearWaveformCache() {
  for (const entry of inflight.values()) entry.controller.abort();
  inflight.clear();
  cache.clear();
}

function cacheKey(directory: string, path: string, buckets: number) {
  return JSON.stringify([directory, path.replaceAll("\\", "/"), buckets]);
}

function cacheResult(key: string, result: WaveformResult) {
  cache.set(key, result);
  while (cache.size > maxCacheEntries) {
    const oldest = cache.keys().next();
    if (oldest.done) return;
    cache.delete(oldest.value);
  }
}

const statusMessages: Record<number, string> = {
  404: "找不到这个音频文件，可能已被移动或删除",
  413: "音频过长，暂不支持显示波形",
  422: "该媒体无法生成波形",
  424: "当前环境没有可用的 FFmpeg，无法生成波形",
  504: "生成波形超时，请稍后重试",
};

function errorMessage(message: unknown, status: number) {
  if (typeof message === "string" && message.trim()) return message;
  return statusMessages[status] ?? "波形加载失败，请稍后重试";
}

type WaveformPayload = { code?: number; data?: Partial<WaveformResult>; message?: string };

function isWaveformData(value: unknown): value is WaveformResult {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<WaveformResult>;
  return Array.isArray(data.peaks)
    && data.peaks.every(peak => typeof peak === "number" && Number.isFinite(peak))
    && Number.isInteger(data.buckets) && (data.buckets ?? 0) > 0
    && typeof data.durationSeconds === "number" && Number.isFinite(data.durationSeconds) && data.durationSeconds >= 0
    && typeof data.cached === "boolean";
}

async function requestWaveform(options: FetchWaveformOptions, signal: AbortSignal): Promise<WaveformResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-easyvideogen-workspace": "1" },
      body: JSON.stringify({ directory: options.directory, path: options.path, buckets: options.buckets }),
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? new DOMException("波形读取已取消", "AbortError");
    throw new WaveformError("波形服务连接失败，请稍后重试", 0);
  }
  let payload: WaveformPayload | undefined;
  try {
    payload = await response.json() as WaveformPayload;
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? new DOMException("波形读取已取消", "AbortError");
    payload = undefined;
  }
  if (!response.ok || payload?.code !== 200 || !isWaveformData(payload.data)) {
    // ACT: 服务端 message 已是面向用户的中文说明；只有缺失时才按状态码兜底。
    const message = response.ok ? "波形数据格式不正确" : errorMessage(payload?.message, response.status);
    throw new WaveformError(message, response.status);
  }
  // ACT: 画布只接受 0..1 的峰值，这里统一收敛，避免个别脏数据画出越界线段。
  const peaks = payload.data.peaks.map(peak => Math.min(1, Math.max(0, peak)));
  return { peaks, buckets: payload.data.buckets, durationSeconds: payload.data.durationSeconds, cached: payload.data.cached };
}

/** 让共享请求的等待者能各自取消：某个调用方取消只影响它自己，其余等待者继续拿结果。 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("波形读取已取消", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/**
 * 读取一个媒体文件的波形峰值。
 * 同 key 的已完成结果直接返回缓存；在途请求按 key 合并，避免同一片段多次挂载时重复触发 FFmpeg 解码。
 */
export async function fetchWaveform(options: FetchWaveformOptions): Promise<WaveformResult> {
  const { directory, path, buckets, signal, fetchImpl } = options;
  if (!directory || !path) throw new WaveformError("缺少工作区或文件路径，无法读取波形", 0);
  if (!Number.isInteger(buckets) || buckets <= 0) throw new WaveformError("波形分桶数量必须是正整数", 0);
  signal?.throwIfAborted();
  const key = cacheKey(directory, path, buckets);
  const cached = cache.get(key);
  if (cached) return cached;
  let entry = inflight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const created: InflightEntry = {
      promise: Promise.resolve(undefined as unknown as WaveformResult),
      controller,
      waiters: 0,
      settled: false,
    };
    created.promise = requestWaveform({ directory, path, buckets, fetchImpl }, controller.signal)
      .then(result => {
        cacheResult(key, result);
        return result;
      })
      .finally(() => {
        created.settled = true;
        if (inflight.get(key) === created) inflight.delete(key);
      });
    // 等待者全部取消后共享请求会以 AbortError 拒绝，这里先挂空处理器避免未处理拒绝。
    void created.promise.catch(() => {});
    inflight.set(key, created);
    entry = created;
  }
  const current = entry;
  current.waiters += 1;
  try {
    return await raceAbort(current.promise, signal);
  } finally {
    current.waiters -= 1;
    if (!current.settled && current.waiters <= 0) {
      // 先摘掉在途登记再中止，避免新调用方加入一个正在中止的请求。
      if (inflight.get(key) === current) inflight.delete(key);
      current.controller.abort();
    }
  }
}