import type { Database } from "bun:sqlite";
import type { MediaGenerationRequest } from "@easyvideogen/tools-scaffold/runtime";

type UnsettledTask = { id: string; status: "unknown" | "canceled"; submittedAt: number | null; providerJobId: string | null };

/** 未结清任务与本次请求共用的真实归属：制作、主稿、分支。 */
export type MediaTaskReuseOwner = { productionId?: string | null; rootProductionId?: string | null; branchId?: string | null };
export type MediaTaskReuseIdentity = Pick<MediaGenerationRequest, "shotId" | "targetNodeId" | "assetId" | "characterId" | "view"> & MediaTaskReuseOwner;

type OwnershipRelation = "same" | "different" | "legacyRow" | "legacyRequest" | "unowned";

type StoredUnsettledTask = MediaTaskReuseOwner & {
  id: string;
  status: "unknown" | "canceled";
  submittedAt: number | null;
  providerJobId: string | null;
  idempotencyKey: string | null;
  contentKey: string | null;
  shotId: string | null;
  targetNodeId: string | null;
  assetId: string | null;
  characterId: string | null;
  view: string | null;
};

function cleaned(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * ACT: 真实身份对齐。双方有制作归属时，只有同制作（productionId 一致，或仅缺 productionId 时 root 同源）
 * 且同分支才算同一范围；明确不同制作/分支返回 different。只有一方有归属时不能按常见 shotId 猜绑。
 */
function ownershipRelation(row: MediaTaskReuseOwner, identity: MediaTaskReuseOwner): OwnershipRelation {
  const rowProduction = cleaned(row.productionId);
  const rowRoot = cleaned(row.rootProductionId);
  const rowBranch = cleaned(row.branchId);
  const production = cleaned(identity.productionId);
  const root = cleaned(identity.rootProductionId);
  const branch = cleaned(identity.branchId);
  const rowOwned = Boolean(rowProduction || rowRoot || rowBranch);
  const requestOwned = Boolean(production || root || branch);
  if (!rowOwned && !requestOwned) return "unowned";
  if (!rowOwned) return "legacyRow";
  if (!requestOwned) return "legacyRequest";
  if (rowProduction && production) {
    if (rowProduction !== production) return "different";
    // 同一 productionId 已能证明同一制作记录；分支明确不同才放行，避免旧行缺分支列时误放行。
    if (rowBranch && branch && rowBranch !== branch) return "different";
    return "same";
  }
  const rowFamily = [rowProduction, rowRoot].filter(Boolean);
  const requestFamily = [production, root].filter(Boolean);
  if (rowFamily.length && requestFamily.length && !rowFamily.some(id => requestFamily.includes(id))) return "different";
  return (rowBranch ?? null) === (branch ?? null) ? "same" : "different";
}

/**
 * ACT: 精确内容/旧幂等键命中的未结清任务是否仍构成屏障。
 * 双方归属明确不同制作/分支才放行；旧记录、未归属请求与同制作同分支都按精确内容保守兼容。
 */
export function reusableMediaTaskBlocksExactContent(database: Database, taskId: string, identity?: MediaTaskReuseOwner) {
  if (!identity) return true;
  const row = database.query("SELECT productionId, rootProductionId, branchId FROM mediaTasks WHERE id = ?")
    .get(taskId) as MediaTaskReuseOwner | null;
  if (!row) return true;
  return ownershipRelation(row, identity) !== "different";
}

/** Find an existing task before creating another potentially billable submission. */
export function reusableMediaTask(
  database: Database,
  workspace: string,
  mediaType: string,
  idempotencyKey: string,
  identity: MediaTaskReuseIdentity,
): UnsettledTask | null {
  const shotId = cleaned(identity.shotId);
  const targetNodeId = cleaned(identity.targetNodeId);
  const assetId = !identity.characterId && !shotId && !targetNodeId ? cleaned(identity.assetId) : null;
  const characterId = cleaned(identity.characterId);
  const view = characterId ? identity.view || null : null;
  const rows = database.query(`SELECT id, status, submittedAt, providerJobId, idempotencyKey, contentKey,
      productionId, rootProductionId, branchId, shotId,
      json_extract(request, '$.targetNodeId') AS targetNodeId,
      json_extract(request, '$.assetId') AS assetId,
      json_extract(request, '$.characterId') AS characterId,
      json_extract(request, '$.view') AS view
    FROM mediaTasks
    WHERE workspace = ? AND mediaType = ?
      AND (status = 'unknown' OR (status = 'canceled' AND (providerJobId IS NOT NULL OR submittedAt IS NOT NULL)))
      AND (idempotencyKey = ? OR contentKey = ?
        OR (? IS NOT NULL AND shotId = ?)
        OR (? IS NOT NULL AND json_extract(request, '$.targetNodeId') = ?)
        OR (? IS NOT NULL AND json_extract(request, '$.assetId') = ?)
        OR (? IS NOT NULL AND json_extract(request, '$.characterId') = ? AND json_extract(request, '$.view') = ?))
    ORDER BY createdAt, rowid`)
    .all(
      workspace, mediaType, idempotencyKey, idempotencyKey,
      shotId, shotId, targetNodeId, targetNodeId, assetId, assetId, characterId, characterId, view,
    ) as StoredUnsettledTask[];
  // Unknown and post-submit canceled tasks may already be billed. Keep the guard scoped to the same production, branch
  // and request/shot/target/slot identity so changing parameters cannot bypass it while other productions stay usable.
  for (const row of rows) {
    const relation = ownershipRelation(row, identity);
    if (relation === "different") continue;
    if (row.idempotencyKey === idempotencyKey || row.contentKey === idempotencyKey) return row;
    // 新请求有制作归属、旧行无归属：不凭通用 shotId 把旧行猜绑到当前制作；但同一精确目标节点/槽位仍是受影响范围，保守拦截。
    if (relation === "legacyRow") {
      if (targetNodeId && cleaned(row.targetNodeId) === targetNodeId) return row;
      if (assetId && cleaned(row.assetId) === assetId) return row;
      if (characterId && cleaned(row.characterId) === characterId && (row.view || null) === view) return row;
      continue;
    }
    // 旧行有归属、新请求无归属：只有同一精确目标节点可挡，不用 shotId 绑定。
    if (relation === "legacyRequest") {
      if (targetNodeId && cleaned(row.targetNodeId) === targetNodeId) return row;
      continue;
    }
    // 同制作同分支，或双方都无制作归属（手动画布节点/未归属请求）：按原有请求/镜头/目标/槽位范围挡。
    if (shotId && cleaned(row.shotId) === shotId) return row;
    if (targetNodeId && cleaned(row.targetNodeId) === targetNodeId) return row;
    if (assetId && cleaned(row.assetId) === assetId) return row;
    if (characterId && cleaned(row.characterId) === characterId && (row.view || null) === view) return row;
  }
  return null;
}
