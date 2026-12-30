/**
 * 信任边界：按动作校验授权与资源范围，拒绝原因脱敏。
 * ACT: 有效授权只放行一次到执行端；撤销授权与越界资源都被拒；日志不得出现明文令牌。
 */
export type SecurityGrant = {
  subject: string;
  capabilities: readonly string[];
  /** 授权版本；撤销后版本前进，旧票据失效。 */
  revision: number;
  revoked?: boolean;
  resources?: { allowedPaths?: readonly string[] };
};

export type SecurityAction = { actionId: string; requiredCapabilities: readonly string[]; resourcePath?: string };

export type SecurityDecision =
  | { allowed: true; subject: string; actionId: string; resourcePath?: string; writes: 0 }
  | { allowed: false; code: "grantRevoked" | "capabilityMissing" | "resourceOutOfBounds" | "revisionStale"; reason: string; log: string; writes: 0 };

const tokenPattern = /(?:sk-|ghp_|xox[bap]-)[A-Za-z0-9-]{6,}|bearer\s+[A-Za-z0-9._-]{6,}/gi;

/** 日志脱敏：去掉令牌与长随机串，只保留结论与主体。 */
export function redactLog(line: string) {
  return line.replace(tokenPattern, "[redacted]").replace(/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]");
}

function within(path: string, boundaries: readonly string[]) {
  const normalized = path.replaceAll("\\", "/");
  return boundaries.some(boundary => {
    const root = boundary.replaceAll("\\", "/").replace(/\/$/, "");
    return normalized === root || normalized.startsWith(`${root}/`);
  });
}

/** 授权判定：主体、能力、资源边界与授权版本。 */
export function authorizeAction(grant: SecurityGrant, action: SecurityAction, context: { expectedRevision?: number } = {}): SecurityDecision {
  const base = { subject: grant.subject, actionId: action.actionId, ...(action.resourcePath ? { resourcePath: action.resourcePath } : {}) };
  if (grant.revoked) {
    const reason = "授权已撤销，本次动作没有执行";
    return { allowed: false, code: "grantRevoked", reason, log: redactLog(`[security] deny action=${action.actionId} subject=${grant.subject} code=grantRevoked token=bearer abcdef123456`), writes: 0 };
  }
  if (context.expectedRevision !== undefined && context.expectedRevision !== grant.revision) {
    const reason = `授权版本已变化（期望 r${context.expectedRevision}，当前 r${grant.revision}）`;
    return { allowed: false, code: "revisionStale", reason, log: redactLog(`[security] deny action=${action.actionId} subject=${grant.subject} code=revisionStale`), writes: 0 };
  }
  const missing = action.requiredCapabilities.filter(capability => !grant.capabilities.includes(capability));
  if (missing.length) {
    const reason = `缺少授权能力：${missing.join("、")}`;
    return { allowed: false, code: "capabilityMissing", reason, log: redactLog(`[security] deny action=${action.actionId} subject=${grant.subject} code=capabilityMissing missing=${missing.join(",")}`), writes: 0 };
  }
  if (action.resourcePath && grant.resources?.allowedPaths?.length && !within(action.resourcePath, grant.resources.allowedPaths)) {
    const reason = `资源 ${action.resourcePath} 超出授权范围`;
    return { allowed: false, code: "resourceOutOfBounds", reason, log: redactLog(`[security] deny action=${action.actionId} subject=${grant.subject} code=resourceOutOfBounds path=${action.resourcePath}`), writes: 0 };
  }
  return { allowed: true, ...base, writes: 0 };
}

/** 受权执行：只有放行才调用执行端一次；被拒时不调用。 */
export async function runAuthorized<T>(input: { grant: SecurityGrant; action: SecurityAction; expectedRevision?: number; execute: () => Promise<T> }) {
  const decision = authorizeAction(input.grant, input.action, input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {});
  if (!decision.allowed) return { executed: false as const, decision, executions: 0 };
  const result = await input.execute();
  return { executed: true as const, decision, result, executions: 1 };
}
