import conf from "@/utils/conf";

// ACT: 默认 2 而不是 4：主流视频供应商按账号给并发/每分钟请求额度，4 个同批提交会在开单阶段吃 429
// （表现为“调用频繁”，重试后仍能出片）。2 是能稳定开单的上限；确有更高额度时由设置 maxParallel 调高。
const defaultMaxParallel = 2;
const maxParallelCeiling = 32;

/**
 * 读取当前的媒体生成并发上限。每次取用时实时读取设置，用户改完立即生效，不缓存启动时的值。
 * 保存接口已校验 1-32 的整数；配置文件被手工改坏时回落到默认值。
 */
export function mediaMaxParallel() {
  const value = conf.get("settings", {}).maxParallel;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? Math.min(value, maxParallelCeiling) : defaultMaxParallel;
}

// ACT: 进程内信号量，只约束本进程的生成启动；多进程/多实例各自计数，升级路径是换成跨进程配额（如数据库计数）。
// ACT: 上限——名额只覆盖“提交到拿到供应商句柄”，异步任务的生成期不占名额；若供应商限制的是进行中任务数而非开单 QPS，
// 仍可能在长任务期间超限，届时应在 tasks.ts 按 providerId 统计 running 任务并纳入配额。
let activeSlots = 0;
const slotWaiters: (() => void)[] = [];

function createRelease() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeSlots--;
    drainSlots();
  };
}

function drainSlots() {
  const limit = mediaMaxParallel();
  while (slotWaiters.length && activeSlots < limit) {
    // 先占位再唤醒，保证被唤醒者拿到的是已预留的名额。
    activeSlots++;
    slotWaiters.shift()!();
  }
}

/**
 * 占用一个生成名额；名额已满时排队等待，不丢弃任务。等待期间 signal 中止会立即退出队列。
 * 返回释放函数（幂等），调用方必须在失败或取消时释放。
 */
export async function acquireMediaSlot(signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  if (!slotWaiters.length && activeSlots < mediaMaxParallel()) {
    activeSlots++;
    return createRelease();
  }
  await new Promise<void>((resolve, reject) => {
    const waiter = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      const index = slotWaiters.indexOf(waiter);
      if (index >= 0) slotWaiters.splice(index, 1);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    slotWaiters.push(waiter);
  });
  return createRelease();
}
