import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";
import { auditAlternativeBranchDeliveryFreshness, deriveAlternativeComparison } from "@/agent/alternatives";
import { lookupAlternativeManifest } from "./read";

export default Router().get("/", validateFields({
  directory: z.string().min(1).max(4096),
  manifestPath: z.string().min(1).max(4096).optional(),
  sessionFile: z.string().min(1).max(4096).optional(),
}, "query"), async (req, res) => {
  const { directory, manifestPath, sessionFile } = req.query as { directory: string; manifestPath?: string; sessionFile?: string };
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  // ACT: 只读持久 manifest（分支清单/对比/推荐/选择记录）；按 sessionFile/manifestPath 定位，不取工作区最新。
  // ACT: 缺归属时一律返回 null，绝不回落“工作区最近清单”（新聊天/快速切换会显示上一份三方案）。
  if (!manifestPath && !sessionFile) return void res.set("Cache-Control", "no-store").json(success(null));
  // ACT: 清单归属校验与分支画布领域读共用 read.ts 的唯一入口：会话精确匹配、清单必须在 .agent/alternatives 下。
  const lookup = await lookupAlternativeManifest(cwd, {
    ...(manifestPath ? { manifestPath } : {}),
    ...(sessionFile ? { sessionFile } : {}),
  });
  // 没有该会话的清单不是错误：不显示面板即可。
  if (lookup.kind === "missing") return void res.set("Cache-Control", "no-store").json(success(null));
  // ACT: 目录外 JSON / 跨会话清单一律拒绝，不能拿任意工作区 JSON 当清单。
  if (lookup.kind === "forbidden") throw Object.assign(new Error(lookup.message), { status: 409, code: "ALTERNATIVE_OWNERSHIP_MISMATCH" });
  const state = lookup.state;
  // ACT: 只读重跑交付前核对，给出每支“交付结论是否仍新鲜”。复用 select/settle 的同一套精确绑定校验，
  // 不信任清单里持久化的 passed/selected/推荐；单支读取或校验失败只标 stale 并附原因，绝不让 GET 500。
  const branchDeliveryAudit = await auditAlternativeBranchDeliveryFreshness(cwd, state.manifest);
  const staleBranchIds = new Set(branchDeliveryAudit.filter(item => item.stale).map(item => item.branchId));
  // ACT: settled 之前也按 branches 派生对比行（淘汰/选择后状态一致），不依赖是否已写过 comparison。
  // stale 分支不得进入 recommendedId，避免刷新后继续把失效结论当成推荐。
  const manifest = state.manifest.branches.length
    ? { ...state.manifest, comparison: deriveAlternativeComparison(state.manifest, { staleBranchIds }) }
    : state.manifest;
  res.set("Cache-Control", "no-store").json(success({ manifestPath: state.manifestPath, manifest, branchDeliveryAudit }));
});
