import { classifyFailure } from "@/utils/media/failureType";
import { isAssetUsableForCut } from "@/agent/runtime/productionState";

/** 确定性失败一旦出现就不能靠通用续轮或原样重试解决，必须硬停并给出唯一核对/修正动作。 */
export const mediaDeterministicFailureReasons = ["referenceIdentityConflict", "contentVersionQuota", "orderStatusUnknown"] as const;
export type MediaDeterministicFailureReason = (typeof mediaDeterministicFailureReasons)[number];

export const mediaDeterministicFailureAdvice: Record<MediaDeterministicFailureReason, string> = {
  referenceIdentityConflict: "参考图身份冲突：同一素材槽位不能同时绑定两个人物或主体；请先修正素材绑定关系，再从对应角色锚点重新生成，不要重复提交。",
  contentVersionQuota: "素材版本名额已满：请直接使用该槽当前最佳或已采用版本并保留差距，不要继续重试；确需新版本时请新建制作。",
  orderStatusUnknown: "订单状态未知：只按任务中心与供应商后台对账，不要重新提交同一订单。",
};

/** 真正的订单/提交状态未知模式；不匹配普通的 unknown model / unknown field / unknown error。 */
const orderStateUnknownPattern = /submit_unconfirmed|restart_without_handle|AGENT_STOP_RECONCILE|reconcileRequired|待核对订单|只允许对账|订单状态未知|(?:订单|任务|提交|发送|导出|支付|状态|结果)(?:状态|结果)?(?:不明|未知)|(?:不明|未知)的?(?:订单|提交|发送|结果|状态)|unknown\s+(?:order|submission|task|payment|export|status|state)\b|(?:order|submission|task|payment|export)\s+(?:status|state|result)\s*(?:is\s+)?unknown\b|(?:status|state)\s*(?:is\s+)?unknown\b/i;
const referenceIdentityConflictPattern = /参考图.*(?:同时)?绑定|槽位.*(?:同时)?绑定.*主体|同一张图片不能冒充|同一个图片槽位最多属于一个主体|同一角色槽位只能有一张身份母版|绑定了同一张参考图|参考图身份冲突|referenceOrder.*subjectId.*冲突|reference.*identity.*conflict|AGENT_REFERENCE_IDENTITY_CONFLICT/i;
const contentVersionQuotaPattern = /内容版本(?:配额|名额)已满|素材版本.*名额已满|不能核算内容版本名额|AGENT_CONTENT_VERSION_LIMIT|AGENT_CONTENT_VERSION_UNVERIFIED/i;

/**
 * 从错误文本识别确定性失败，供媒体硬停与运行失败分级共用同一口径。
 * 顺序固定：订单待核对优先于参考图身份冲突与版本名额，避免同时命中时给出错误下一步。
 */
export function deterministicMediaFailureKind(message: string): MediaDeterministicFailureReason | undefined {
  const text = message.trim();
  if (!text) return undefined;
  if (orderStateUnknownPattern.test(text)) return "orderStatusUnknown";
  if (referenceIdentityConflictPattern.test(text)) return "referenceIdentityConflict";
  if (contentVersionQuotaPattern.test(text)) return "contentVersionQuota";
  const classified = classifyFailure(text);
  return classified === "referenceIdentityConflict" || classified === "contentVersionQuota" || classified === "orderStatusUnknown"
    ? classified : undefined;
}

export const mediaRecoveryInstructions = `媒体任务状态不明或订单待核对时，只阻断相同工作区、媒体类型、制作、镜头或目标范围内的重复付费：按现有任务与订单句柄对账，不得通过改参数、切换入口或重放受影响范围绕过；核对完成前，其他独立素材和镜头按有效授权继续。ContextIR 状态不明时只暂停受影响批次，核对前不得自动重试或重复提交。参考图身份冲突、素材版本名额已满等失败先按对应提示修正，不影响无关镜头。完成可独立执行且不产生新付费的工作后，汇总待核对任务与未完成依赖；缺少必需镜头时不得跳过素材并宣称最终成片完成。需要用户确认或外部认证时保留待处理项，不自行放行。`;

export type MediaShotRecoveryStatus = "pending" | "running" | "succeeded" | "failed" | "unknown" | "canceled";

export type MediaShotRecoveryInput = {
  shotId: string;
  /** 只有必须消费前置镜头真实产物的镜头才声明依赖；编号相邻不构成依赖。 */
  dependsOn?: readonly string[];
  /** 该镜头在任务账本/制作记录里的已知状态；缺省视为尚未提交。 */
  status?: MediaShotRecoveryStatus;
};

export type MediaShotRecoveryPlan = {
  /** 本轮可继续提交的独立镜头。 */
  runnable: string[];
  /** 已有真实产物、无需再投的镜头。 */
  settled: string[];
  /** 在途或依赖尚未完成、暂时不能提交的镜头。 */
  waiting: string[];
  /** 挂起不提交的镜头：自身失败/取消、未知订单或授权整体撤回。 */
  held: string[];
};

/** 未知订单或失败只挂起自身，其他独立镜头仍按当前授权继续。 */
export function planMediaShotRecovery(shots: readonly MediaShotRecoveryInput[], options: { authorizationRevoked?: boolean } = {}): MediaShotRecoveryPlan {
  const statuses = new Map<string, MediaShotRecoveryStatus | undefined>();
  for (const shot of shots) statuses.set(shot.shotId, shot.status);
  if (options.authorizationRevoked) {
    return {
      runnable: [],
      settled: shots.filter(shot => shot.status === "succeeded").map(shot => shot.shotId),
      waiting: [],
      held: shots.filter(shot => shot.status !== "succeeded").map(shot => shot.shotId),
    };
  }
  const plan: MediaShotRecoveryPlan = { runnable: [], settled: [], waiting: [], held: [] };
  for (const shot of shots) {
    const status = shot.status;
    if (status === "succeeded") {
      plan.settled.push(shot.shotId);
      continue;
    }
    if (status === "failed" || status === "unknown" || status === "canceled") {
      plan.held.push(shot.shotId);
      continue;
    }
    if (status === "running") {
      plan.waiting.push(shot.shotId);
      continue;
    }
    const dependencies = shot.dependsOn ?? [];
    if (dependencies.some(dependency => statuses.get(dependency) !== "succeeded")) {
      plan.waiting.push(shot.shotId);
      continue;
    }
    plan.runnable.push(shot.shotId);
  }
  return plan;
}

/** 生产侧只读摘要：最近媒体任务与制作槽状态；用于把逐镜恢复计划接到真实续轮。 */
export type MediaShotRecoveryTaskSummary = {
  shotId?: string | null;
  status: string;
  createdAt?: number;
  updatedAt?: number;
  error?: string | null;
  failureType?: string | null;
  /** 有值说明任务可能已发给供应商；已提交后的取消同样属于待核对。 */
  submittedAt?: number;
};

export type MediaShotRecoverySlotSummary = {
  shotId?: string;
  status: string;
  adopted?: boolean;
};

const recoveryTaskTime = (task: MediaShotRecoveryTaskSummary) => task.updatedAt ?? task.createdAt ?? 0;

/**
 * 把媒体任务账本与制作槽投影成逐镜恢复输入：
 * - 已有可用候选的镜头算已完成，不再重投；
 * - 最新订单为 unknown/failed/canceled 时挂起该镜（即使切换参数也不自动重投）；
 * - 在途镜头进入等待，不重复提交；
 * - 依赖只认真实素材引用（产出路径属于哪个镜头），编号相邻不构成依赖。
 */
export function mediaShotRecoveryInputs(input: {
  tasks: readonly MediaShotRecoveryTaskSummary[];
  slots: readonly MediaShotRecoverySlotSummary[];
  dependencies?: ReadonlyMap<string, readonly string[]>;
}): MediaShotRecoveryInput[] {
  const latestTask = new Map<string, MediaShotRecoveryTaskSummary>();
  for (const task of input.tasks) {
    const shotId = task.shotId?.trim();
    if (!shotId) continue;
    const current = latestTask.get(shotId);
    if (!current || recoveryTaskTime(task) >= recoveryTaskTime(current)) latestTask.set(shotId, task);
  }
  const slots = new Map<string, MediaShotRecoverySlotSummary>();
  for (const slot of input.slots) {
    const shotId = slot.shotId?.trim();
    if (!shotId) continue;
    const current = slots.get(shotId);
    if (!current || (slot.adopted === true && current.adopted !== true)) slots.set(shotId, slot);
  }
  const shotIds = [...new Set([...latestTask.keys(), ...slots.keys()])].sort();
  return shotIds.map((shotId) => {
    const task = latestTask.get(shotId);
    const slot = slots.get(shotId);
    let status: MediaShotRecoveryStatus;
    if (slot && (slot.adopted === true || isAssetUsableForCut({ status: slot.status }))) {
      status = "succeeded";
    } else if (task && ["unknown", "failed", "canceled", "pending", "running", "succeeded"].includes(task.status)) {
      status = task.status as MediaShotRecoveryStatus;
    } else if (slot && ["failed", "abandoned", "superseded"].includes(slot.status)) {
      status = "failed";
    } else {
      status = "pending";
    }
    const dependsOn = (input.dependencies?.get(shotId) ?? []).filter(dependency => dependency !== shotId);
    return {
      shotId, status,
      ...(dependsOn.length ? { dependsOn } : {}),
    };
  });
}

/** 给续轮/警告用的逐镜恢复说明：哪些只挂起不重投、哪些等前置完成。 */
export function mediaShotRecoveryInstruction(plan: MediaShotRecoveryPlan, options: { authorizationRevoked?: boolean } = {}): string {
  if (!plan.runnable.length && !plan.settled.length && !plan.waiting.length && !plan.held.length) return "";
  const list = (ids: readonly string[]) => `${ids.slice(0, 12).join("、")}${ids.length > 12 ? ` 等 ${ids.length} 个` : ""}`;
  const headline = options.authorizationRevoked
    ? "整体授权已撤回：本轮不再提交任何镜头。"
    : "逐镜恢复计划：";
  return [
    headline,
    `可继续 ${plan.runnable.length}${plan.runnable.length ? `（${list(plan.runnable)}）` : ""}；`,
    `已就绪 ${plan.settled.length}${plan.settled.length ? `（${list(plan.settled)}）` : ""}；`,
    `等待 ${plan.waiting.length}${plan.waiting.length ? `（${list(plan.waiting)}）` : ""}；`,
    `挂起不提交 ${plan.held.length}${plan.held.length ? `（${list(plan.held)}）` : ""}。`,
    plan.held.length ? "挂起镜头不得自动重投、改参重试或绕过核对，只记录任务 ID 与待处理原因；" : "",
    plan.waiting.length ? "等待前置或所在途结果的镜头，待真实产物就绪后再继续；" : "",
    plan.runnable.length ? "可继续的独立镜头照常推进，不因其它镜头挂起而整体停下。" : "",
  ].filter(Boolean).join("");
}
