import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { selectAlternativeBranch } from "@/agent/alternatives";
import { lookupAlternativeManifest } from "./read";

function ownershipMismatch(message: string) {
  return Object.assign(new Error(message), { status: 409, code: "ALTERNATIVE_OWNERSHIP_MISMATCH" });
}

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096),
  manifestPath: z.string().min(1).max(4096).optional(),
  sessionFile: z.string().min(1).max(4096).optional(),
  branchId: z.string().trim().min(1).max(256),
  reason: z.string().trim().min(1).max(1000).optional(),
}), async (req, res) => {
  const { directory, manifestPath, sessionFile, branchId, reason } = req.body as { directory: string; manifestPath?: string; sessionFile?: string; branchId: string; reason?: string };
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 选择必须带清单或会话归属；缺归属时不得按“工作区最近清单”改选，避免旧面板写错会话。
  if (!manifestPath && !sessionFile) throw ownershipMismatch("记录选择缺少方案清单/会话归属");
  // ACT: 与分支画布领域读共用 read.ts 的清单归属校验：清单必须在 .agent/alternatives 下且精确属于该会话；
  // 随后再核对 branchId 属于该清单。旧面板/晚到的选择、任意工作区 JSON、已删除分支全部按 409 归属拒绝。
  const lookup = await lookupAlternativeManifest(cwd, {
    ...(manifestPath ? { manifestPath } : {}),
    ...(sessionFile ? { sessionFile } : {}),
  });
  if (lookup.kind === "missing") throw ownershipMismatch("备选方案清单不存在或不属于当前会话");
  if (lookup.kind === "forbidden") throw ownershipMismatch(lookup.message);
  const state = lookup.state;
  if (!state.manifest.branches.some(branch => branch.id === branchId)) throw ownershipMismatch(`方案分支不属于该清单：${branchId}`);
  // ACT: 用户选择/改选只追加 selectionHistory 并更新当前选择；只有真实成片且已交付终态的分支可选。
  // 用校验过的清单路径继续，不让服务层再按“工作区最近清单”重新猜归属。
  const manifest = await selectAlternativeBranch(cwd, {
    branchId,
    manifestPath: state.manifestPath,
    ...(sessionFile ? { sessionFile } : {}),
    ...(reason ? { reason } : {}),
  });
  res.set("Cache-Control", "no-store").json(success({ manifest }));
});
