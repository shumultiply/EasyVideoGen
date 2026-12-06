import { canvasOperations } from "@easyvideogen/tool-canvas/runtime";
import type { CanvasInfo, CanvasContext } from "@easyvideogen/tools-scaffold/runtime";
import { asrRequestSchema } from "@easyvideogen/tools-scaffold/runtime";
import type { AgentEvent } from "@/agent/runtime/types";

type CanvasResult = { result?: unknown; error?: string; cancelled?: boolean; unavailable?: boolean; canvasId?: string };
type PendingCall = { cwd: string; finish(response: CanvasResult): void };

// ACT: 生成类节点函数由供应商决定耗时，超时阈值与普通画布操作分开。
const generationNodeFunctions = new Set(["node:generateImage", "node:generateVideo"]);

function isGenerationCall(request: { name: string; args?: unknown }) {
  if (request.name !== "nodeTools") return false;
  const name = (request.args as { name?: unknown } | undefined)?.name;
  return typeof name === "string" && generationNodeFunctions.has(name);
}

// ACT: 回传仅在当前 Server 进程存活期间有效；多进程部署需共享请求通道。
const pendingCalls = new Map<string, PendingCall>();

export function createCanvasContext(cwd: string, canvas: CanvasInfo, send: (event: Extract<AgentEvent, { type: "canvasCall" }>) => void, onCancel: (reason: Error) => void) {
  const activeCalls = new Set<string>();
  let queue = Promise.resolve();
  let disposed = false;
  const context: CanvasContext = {
    ...canvas,
    async call(request, signal) {
      // 前端顺序执行画布变更；轮到当前调用再发送和计时，避免排队消耗执行超时。
      const run = () => {
        if (disposed) throw new Error("画布调用所属对话已结束");
        signal?.throwIfAborted();
        const schema = request.name === "transcribeAudio" ? asrRequestSchema : canvasOperations.find(item => item.name === request.name)?.parameters;
        if (!schema) throw new Error("画布操作不存在");
        const args = schema.parse(request.args);
        const callId = crypto.randomUUID();
        return new Promise((resolve, reject) => {
          const finish = ({ result, error, cancelled, unavailable, canvasId }: CanvasResult) => {
            if (!pendingCalls.delete(callId)) return;
            activeCalls.delete(callId);
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            const canvasChanged = canvasId !== undefined && canvasId !== canvas.id;
            if (error === undefined && !cancelled && !unavailable) {
              // ACT: 工具与落点逻辑直接解构 call 的结果字段，成功路径必须 resolve 裸 result；
              // 画布身份只作为附加字段挂在 plain object 结果上，数组/原始值保持原样（切换提示由错误路径的消息后缀兜底）。
              const value = result ?? null;
              resolve(typeof value === "object" && !Array.isArray(value) && value !== null
                ? { ...value, canvasId: canvasId ?? canvas.id, ...(canvasChanged ? { notice: "目标画布已切换" } : {}) }
                : value);
              return;
            }
            const message = error || (cancelled ? "画布调用已取消" : unavailable ? "画布不可用" : "画布调用失败");
            const reason = new Error(canvasChanged ? `${message}（目标画布已切换：${canvasId}）` : message);
            reject(reason);
            if (cancelled) {
              disposed = true;
              onCancel(reason);
            }
          };
          const abort = () => finish({ error: signal?.reason instanceof Error ? signal.reason.message : "画布调用已取消" });
          // ACT: 音频按实际时长播放，转写由浏览器检测停滞与收尾超时，仍接受本轮取消。
          // ACT: 节点生成函数阻塞到供应商终态，最长十余分钟；其余画布调用仍按 120s 判定画布失联。
          const timer = request.name === "transcribeAudio" ? undefined
            : setTimeout(() => finish({ error: "画布调用超时，请确认画布仍然打开", unavailable: true }),
              isGenerationCall(request) ? 30 * 60_000 : 120000);
          pendingCalls.set(callId, { cwd, finish });
          activeCalls.add(callId);
          signal?.addEventListener("abort", abort, { once: true });
          try { send({ type: "canvasCall", callId, name: request.name, args }); }
          catch (error) { finish({ error: (error instanceof Error ? error.message : "") || "发送画布调用失败", unavailable: true }); }
        });
      };
      const pending = queue.then(run);
      // ACT: 生成调用提交后即释放串行队列，长等待不再占住同一画布的其他读取、修改、取消和并行生成。
      if (!isGenerationCall(request)) queue = pending.then(() => {}, () => {});
      return pending;
    },
  };
  return {
    context,
    dispose() {
      disposed = true;
      for (const callId of activeCalls) pendingCalls.get(callId)?.finish({ error: "画布调用所属对话已结束" });
    },
  };
}

// ACT: 续流回放前确认调用仍等待结果；已结束的画布调用重放会让前端重复执行节点变更。
export function isPendingCanvasCall(callId: string) {
  return pendingCalls.has(callId);
}

export function finishCanvasCall(cwd: string, callId: string, response: CanvasResult) {
  const pending = pendingCalls.get(callId);
  // 超时、取消或完成后仍可能收到回传，幂等忽略，避免中断整轮对话。
  if (!pending) return;
  if (pending.cwd !== cwd) throw Object.assign(new Error("画布调用不存在或已结束"), { status: 404 });
  pending.finish(response);
}
