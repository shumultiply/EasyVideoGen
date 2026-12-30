import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { buildProductionRecoveryView, projectProductionRecoveryState } from "@/agent/runtime/recovery";
import { readProductionRecoveryBlock } from "@/agent/runtime/productionState";

export default Router().get("/", validateFields({
  directory: z.string().min(1).max(4096),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/),
}, "query"), async (req, res) => {
  const { directory, sessionFile } = req.query as { directory: string; sessionFile: string };
  // ACT: 首条消息发出后、会话文件落盘前，前端可能先轮询控制视图；缺失文件=还没有控制对象，返回 idle 而不是 404 日志。
  let resolved: { path: string; directory: string };
  try {
    resolved = await u.workspaceFile.resolveWorkspaceFile(req, directory, `.agent/sessions/${sessionFile}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      res.set("Cache-Control", "no-store").json(success(null));
      return;
    }
    throw error;
  }
  const { path, directory: cwd } = resolved;
  const control = u.agent.getAgentRunControlBySession(path);
  const controlView = u.agent.agentRunControlView(control);
  // ACT: 恢复阻断不能只留在内存 control（前端拿不到）：随控制视图下发持久阻断与统一步骤/订单投影，
  // 刷新/换窗口/无活动 run 时也能展示“缺插件/制作损坏/待对账”等可执行提示。
  const [projection, block] = await Promise.all([
    projectProductionRecoveryState(cwd, sessionFile).catch(() => undefined),
    readProductionRecoveryBlock(cwd, sessionFile).catch(() => undefined),
  ]);
  const production = projection || block
    ? {
      // 没有新启动的 run；runStarted=false 表示这是状态读取，不是恢复成功判定。
      ...(projection?.productionId ? { productionId: projection.productionId } : {}),
      ...(projection ? {
        steps: projection.steps,
        view: buildProductionRecoveryView({ steps: projection.steps, runStarted: false, externalOrders: projection.externalOrders }),
      } : {}),
      ...(block ? { block } : {}),
    }
    : undefined;
  const memoryBlocked = control?.productionRecoveryBlocked;
  // ACT: 启动窗口内没有权威控制对象时返回准备态意图，前端显示“准备中”而不是当作未开启。
  // ACT: 没有活动 run 时读会话历史里的持久偏好：打开/刷新/切窗口都按同一服务端视图，不回落本地默认关闭。
  const base = controlView
    ? { state: "active", ...controlView }
    : (u.agent.agentRunPreparingIntentView(u.agent.getAgentRunPreparingIntent(path))
      ?? await u.agent.readPersistedUnattendedView(cwd, sessionFile));
  const data = {
    ...base,
    ...(production ? { production } : {}),
    // ACT: 内存里的恢复阻断原因（本轮已判定不得继续付费/导出）同样下发，避免前端只从事件流偶然得知。
    ...(memoryBlocked ? { productionRecoveryBlocked: memoryBlocked } : {}),
  };
  res.set("Cache-Control", "no-store").json(success(data));
});
