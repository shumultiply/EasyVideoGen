import { computed, ref, type Ref } from "vue";
import { nodeTools, z } from "@easyvideogen/nodes-scaffold/nodeTools";
import type { NodeOutputs } from "@easyvideogen/nodes-scaffold/values";

export function useNodeGeneration(outputs: Readonly<Ref<NodeOutputs>>, cancel: () => void) {
  const status = ref<"idle" | "running" | "succeeded" | "failed">("idle");
  const error = ref("");
  const warning = ref("");
  const generating = computed(() => status.value === "running");
  const getStatus = () => ({ status: status.value, outputs: outputs.value, ...(error.value ? { error: error.value } : {}), ...(warning.value ? { warning: warning.value } : {}) });
  const setWarning = (value: string | undefined) => {
    if ((value ?? "") !== warning.value) warning.value = value ?? "";
  };

  // ACT: 生成函数自带终态等待，不再暴露状态查询给 Agent；否则模型会用轮询代替一次阻塞调用。
  nodeTools.register({
    name: "cancelGeneration",
    description: "请求停止当前后台生成；cancellationRequested 表示已发出停止请求。不会删除已有输出，不能保证供应商撤销任务或费用",
    parameters: z.strictObject({}),
    execute() {
      const cancellationRequested = generating.value;
      if (cancellationRequested) cancel();
      return { ...getStatus(), cancellationRequested };
    },
  });

  async function run<T>(task: () => Promise<T>): Promise<T> {
    if (generating.value) throw new Error("节点正在生成，请等待完成");
    status.value = "running";
    error.value = "";
    warning.value = "";
    try {
      const result = await task();
      status.value = "succeeded";
      return result;
    } catch (failure) {
      status.value = "failed";
      const message = (failure as { response?: { data?: { message?: string } } })?.response?.data?.message;
      error.value = failure instanceof Error && failure.name === "AbortError" ? "生成已取消"
        : message || (failure instanceof Error ? failure.message : "生成失败");
      throw failure;
    }
  }

  // ACT: 节点函数用一次阻塞调用换取真实终态，替代 Agent 反复查询状态；取消（用户停止）只结束等待，节点任务仍按自身策略收敛。
  async function settle(task: Promise<unknown> | undefined, signal?: AbortSignal) {
    if (!task) return getStatus();
    await new Promise<void>((resolve) => {
      const done = () => {
        signal?.removeEventListener("abort", done);
        resolve();
      };
      void task.then(done, done);
      signal?.addEventListener("abort", done, { once: true });
    });
    signal?.throwIfAborted();
    return getStatus();
  }

  return { generating, status, error, warning, run, settle, getStatus, setWarning };
}
