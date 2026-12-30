/**
 * 许可与能力版本校准：来源声明与本机可执行能力分开记录。
 * ACT: 只有运行时探测通过且授权匹配的版本才是 available；静态声明不得覆盖实测；范围记录不授予任何新权限。
 */
export type SourceDeclaration = {
  sourceKey: string;
  /** 来源自报版本与能力（可能过时或夸大）。 */
  declaredVersion: string;
  declaredCapabilities: readonly string[];
};

export type RuntimeProbe = {
  /** 实测版本；探测失败时为空。 */
  measuredVersion?: string;
  probedCapabilities: readonly string[];
  failed?: boolean;
};

export type AuthorizationScope = { allowedCapabilities: readonly string[]; authorizedVersion?: string };

export type CapabilityStatus = "available" | "restricted" | "unverified";

export type CapabilityEntry = {
  capability: string;
  status: CapabilityStatus;
  /** 判定依据：实测优先，声明仅参考。 */
  evidence: "runtimeProbe" | "authorizationMissing" | "probeFailed" | "notDeclared";
  measuredVersion?: string;
  declaredVersion: string;
};

export type CalibrationResult = {
  sourceKey: string;
  entries: CapabilityEntry[];
  /** 静态版本与实测版本是否一致；不一致时以实测为准。 */
  staticOverridesMeasured: false;
  /** 范围记录是否新增权限：恒为 false。 */
  grantsNewPermissions: false;
  availableCount: number;
  /** 未证实的宣传功能数量。 */
  unverifiedClaimCount: number;
};

/** 校准：逐能力判定可用性。 */
export function calibrateRights(input: { declaration: SourceDeclaration; probe: RuntimeProbe; authorization: AuthorizationScope }): CalibrationResult {
  const { declaration, probe, authorization } = input;
  const declared = new Set(declaration.declaredCapabilities);
  const probed = new Set(probe.probedCapabilities);
  const capabilities = [...new Set([...declared, ...probed])];
  const entries: CapabilityEntry[] = capabilities.map(capability => {
    const base = { capability, declaredVersion: declaration.declaredVersion, ...(probe.measuredVersion ? { measuredVersion: probe.measuredVersion } : {}) };
    if (probe.failed) return { ...base, status: "unverified" as const, evidence: "probeFailed" as const };
    if (!probed.has(capability)) {
      // ACT: 未知能力保留行为入口，但标未核验；负面事实只作拒绝条件。
      return { ...base, status: "unverified" as const, evidence: "notDeclared" as const };
    }
    if (!authorization.allowedCapabilities.includes(capability)) return { ...base, status: "restricted" as const, evidence: "authorizationMissing" as const };
    if (authorization.authorizedVersion && probe.measuredVersion && authorization.authorizedVersion !== probe.measuredVersion) {
      return { ...base, status: "restricted" as const, evidence: "authorizationMissing" as const };
    }
    return { ...base, status: "available" as const, evidence: "runtimeProbe" as const };
  });
  return {
    sourceKey: declaration.sourceKey,
    entries,
    staticOverridesMeasured: false,
    grantsNewPermissions: false,
    availableCount: entries.filter(entry => entry.status === "available").length,
    unverifiedClaimCount: entries.filter(entry => entry.status === "unverified").length,
  };
}

/** 受限分支：只返回可用能力，不回传被拒能力的外部细节。 */
export function restrictedBranch(result: CalibrationResult) {
  return {
    available: result.entries.filter(entry => entry.status === "available").map(entry => entry.capability),
    restricted: result.entries.filter(entry => entry.status === "restricted").map(entry => entry.capability),
    unverified: result.entries.filter(entry => entry.status === "unverified").map(entry => entry.capability),
    grantsNewPermissions: result.grantsNewPermissions,
  };
}
