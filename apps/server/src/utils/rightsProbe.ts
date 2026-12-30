import { calibrateRights, restrictedBranch, type AuthorizationScope, type RuntimeProbe, type SourceDeclaration } from "@easyvideogen/node-shared/rightsCapability";

/**
 * 平台接入层的许可范围探测：静态声明只作参考，运行时探测与授权匹配决定可用性。
 * ACT: 范围记录不授予任何新权限；未证实能力保留入口并标未核验。
 */
export function probeRightsScope(input: { declaration: SourceDeclaration; probe: RuntimeProbe; authorization: AuthorizationScope }) {
  const result = calibrateRights(input);
  return { result, branch: restrictedBranch(result) };
}
