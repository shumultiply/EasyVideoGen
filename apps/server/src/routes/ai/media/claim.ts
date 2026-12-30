import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { registerClaimedCompletion } from "@/agent/runtime/productionState";
import { confirmMediaTaskClaims, getMediaTask, markMediaTaskCompletionNotified, releaseMediaTaskClaims } from "@/utils/media/tasks";

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  /** 精确按会话认领；省略时只认领无会话的手动任务回执，不会顺带领走别的会话。 */
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
  /** 认领方标识（窗口/会话消费者），仅用于审计；同一任务同一结算版本只会被消费一次。 */
  consumer: z.string().trim().min(1).max(128),
  taskIds: z.array(z.uuid()).min(1).max(200).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}), async (req, res) => {
  const cwd = await u.workspace.resolveWorkspace(req, String(req.body.directory));
  // ACT: 两阶段认领——先取 token+租约，写制作成功后确认消费；写失败立即释放，重复请求不会重复回灌。
  const claim = u.mediaTasks.claimMediaTaskCompletions(cwd, {
    ...(typeof req.body.sessionFile === "string" ? { sessionFile: req.body.sessionFile } : {}),
    consumer: String(req.body.consumer),
    ...(Array.isArray(req.body.taskIds) ? { taskIds: req.body.taskIds as string[] } : {}),
    ...(typeof req.body.limit === "number" ? { limit: req.body.limit } : {}),
  });
  // ACT: 认领即把产物接回制作记录（即使画布节点已删除），并核对产物文件真实存在；
  // 没有会话归属的手动任务没有制作归属，只确认回执，不创建/登记 `_workspace` 制作记录。
  const registered: { taskId: string; sessionFile: string; status: string; settlementVersion: number; assets: { path: string; mediaType: string; status: string }[] }[] = [];
  const failed: { taskId: string; error: string }[] = [];
  for (const completion of claim.completions) {
    const targetSession = completion.sessionFile;
    if (!targetSession) {
      // ACT: 无会话手动任务只落任务行证据；不登记工作区级制作记录，也不留缺会话 gap。
      confirmMediaTaskClaims(cwd, claim.token, [completion.taskId]);
      markMediaTaskCompletionNotified(cwd, completion.taskId, completion.settlementVersion);
      continue;
    }
    let task = null;
    try { task = getMediaTask(completion.taskId); } catch { task = null; }
    try {
      const outcome = await registerClaimedCompletion(cwd, targetSession, {
        taskId: completion.taskId,
        workspace: cwd,
        mediaType: completion.mediaType,
        status: completion.status,
        origin: task?.origin ?? "node",
        ...(completion.error ? { error: completion.error } : {}),
        result: completion.result,
        resultPaths: completion.resultPaths,
        // ACT: 认领入口与在线/离线消费者共用同一结算版本口径；交付后补到的旧回执按原制作/任务/新版本补登记。
        settlementVersion: completion.settlementVersion,
      });
      // 制作记录写成功后才确认消费；重复登记按原制作/任务/结算版本返回同样结果。
      confirmMediaTaskClaims(cwd, claim.token, [completion.taskId]);
      // ACT: 本入口不写会话通知，不能标记已通知；保留 notifiedVersion 为空，
      // 由 attach/启动补扫按结算版本补发，否则通知写失败在这里会被永久吞掉。
      registered.push({
        taskId: completion.taskId,
        sessionFile: targetSession,
        status: completion.status,
        settlementVersion: completion.settlementVersion,
        assets: outcome.assets.map(asset => ({ path: asset.path, mediaType: asset.mediaType, status: asset.status })),
      });
    } catch (error) {
      failed.push({ taskId: completion.taskId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (failed.length) releaseMediaTaskClaims(cwd, claim.token, failed.map(item => item.taskId));
  res.set("Cache-Control", "no-store").json(success({
    token: claim.token,
    leaseUntil: claim.leaseUntil,
    completions: claim.completions,
    registered,
    failed,
  }));
});