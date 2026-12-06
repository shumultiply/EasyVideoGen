import { msg } from "@easyvideogen/i18n";
import { messageError } from "@easyvideogen/i18n/errors";
import { chainMethods, queryMethods, runMethods } from "./browserTypes";
import type { BrowserFfmpegRequest, FfmpegCall, FfmpegRemoteEvent } from "./browserTypes";
import type { FfmpegCommand, FfmpegFactory } from "./types";

export { chainMethods, queryMethods, runMethods } from "./browserTypes";

const chainNames = new Set<string>(chainMethods);
const queryNames = new Set<string>(queryMethods);
const runNames = new Set<string>(runMethods);
const inputNames = new Set(["input", "addInput", "mergeAdd"]);
const outputNames = new Set(["output", "addOutput", "save", "saveToFile", "concat", "concatenate", "mergeToFile"]);
const optionNames = new Set(["addInputOption", "addInputOptions", "withInputOption", "withInputOptions", "inputOption", "inputOptions",
  "addOutputOption", "addOutputOptions", "addOption", "addOptions", "withOutputOption", "withOutputOptions", "withOption", "withOptions", "outputOption", "outputOptions"]);

// ACT: options 原始参数可携带任意 ffmpeg 语法（-i 裸值、movie=/subtitles= 滤镜、无 - 前缀的裸输出路径），
// 绕过显式 input/output 的工作区校验；此入口统一拒绝这些形态。已知上限：无法穷举所有间接 I/O 语法
// （如 protocol://、fd://），彻底修复需在工具层按需白名单参数。
export function checkOptionValue(value: unknown): void {
  if (typeof value !== "string") return;
  const raw = value.trim();
  if (raw.startsWith("-i") && (raw.length === 2 || /^\s/.test(raw.slice(2)))) {
    throw messageError(msg`FFmpeg 原始参数不能使用 -i 指定输入文件，请改用 input 方法`);
  }
  if (/^(?:movie|subtitles|ainsrc|amovie)=/i.test(raw) || /^[a-z][a-z\d+.-]*:\/\//i.test(raw)) {
    throw messageError(msg`FFmpeg 原始参数不能引用文件路径或协议地址`);
  }
  // 无 - 前缀且形似 Windows/Unix 路径的裸值会被 ffmpeg 解析为额外输出文件。
  if (/^(?:[a-z]:)?[\\/]/i.test(raw)) {
    throw messageError(msg`FFmpeg 原始参数不能包含绝对路径，输出文件请改用 output 方法`);
  }
  // ACT: 进程 cwd 固定在工作区，但 ../ 与驱动器相对路径（C:foo）仍能写到工作区外；
  // 只有显式 input/output 才走工作区校验，原始参数不能绕过。
  if (/^[a-z]:/i.test(raw) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) {
    throw messageError(msg`FFmpeg 原始参数不能跳出工作区，输出文件请改用 output 方法`);
  }
}

export function serializeError(error: unknown) {
  return error instanceof Error
    ? { name: error.name, message: error.message, ...("code" in error ? { code: error.code } : {}), ...("i18nMessage" in error ? { i18nMessage: error.i18nMessage } : {}) }
    : { name: "Error", message: String(error) };
}

function invoke(command: FfmpegCommand, call: FfmpegCall, extra: unknown[] = []) {
  if ((inputNames.has(call.method) || outputNames.has(call.method)) && typeof call.args[0] !== "string") {
    throw new Error("浏览器 FFmpeg 输入、输出必须使用工作区文件路径");
  }
  if (optionNames.has(call.method)) {
    for (const value of call.args) {
      if (Array.isArray(value)) { for (const item of value) checkOptionValue(item); }
      else checkOptionValue(value);
    }
  }
  const args = call.args.map((value, index) => call.undefinedArgs?.includes(index) ? undefined : value);
  return Reflect.apply((command as unknown as Record<string, (...args: unknown[]) => unknown>)[call.method]!, command, [...args, ...extra]);
}

/** 浏览器只传链式调用数据，执行及显式路径检查仍使用原生工作区工厂。 */
export async function executeRemoteFfmpeg(
  factory: FfmpegFactory,
  request: BrowserFfmpegRequest,
  emit: (event: FfmpegRemoteEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  try {
    signal.throwIfAborted();
    for (const call of request.calls) {
      if (!chainNames.has(call.method)) throw messageError(msg`FFmpeg 配置方法不可用：${call.method}`);
    }
    const operation = request.operation;
    if (!queryNames.has(operation.method) && !runNames.has(operation.method)) {
      throw messageError(msg`FFmpeg 执行方法不可用：${operation.method}`);
    }
    let command = factory(request.options);
    for (const call of request.calls) command = invoke(command, call) as FfmpegCommand;
    await new Promise<void>(resolve => {
      let finished = false;
      const send = (event: string, args: unknown[]) => { if (!finished) emit({ event, args }); };
      const finish = (event: string, args: unknown[]) => {
        if (finished) return;
        if (signal.aborted) {
          event = "error";
          args = [serializeError(signal.reason ?? new DOMException("FFmpeg 已取消", "AbortError"))];
        }
        send(event, args);
        finished = true;
        signal.removeEventListener("abort", cancel);
        resolve();
      };
      const fail = (error: unknown, ...args: unknown[]) => finish("error", [serializeError(error), ...args]);
      const cancel = () => {
        // ACT: kill 只发送信号；等原生完成事件再返回，调用方才能安全清理输出文件。
        if (!queryNames.has(operation.method)) command.kill("SIGKILL");
      };
      signal.addEventListener("abort", cancel, { once: true });
      // ACT: 取消可能早于 spawn；保留监听，准备阶段结束后立即终止，且接住迟到的 error。
      command.on("start", (...args) => {
        if (signal.aborted) command.kill("SIGKILL");
        else send("start", args);
      });
      command.on("error", fail);
      command.on("end", (...args) => finish("end", args));
      for (const event of ["progress", "stderr", "codecData", "filenames"] as const) {
        command.addListener(event, (...args: unknown[]) => send(event, args));
      }
      try {
        signal.throwIfAborted();
        if (queryNames.has(operation.method)) {
          // ACT: fluent 未公开查询子进程；取消后等查询回调释放文件，不等待查询不会触发的 start。
          invoke(command, operation, [(error: unknown, data: unknown) => error ? fail(error) : finish("result", [data])]);
        } else {
          invoke(command, operation);
        }
      } catch (error) {
        fail(error);
      }
    });
  } catch (error) {
    emit({ event: "error", args: [serializeError(error)] });
  }
}
