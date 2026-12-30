/**
 * 安装端能力协商：发现结果必须绑定版本与真实工具名/参数形状。
 * ACT: 只使用用户已安装并获准的端；版本变化后旧能力失效，未安装不启动进程，确认前不触发写。
 */
export type AdapterTool = { name: string; inputShape: readonly string[] };

export type AdapterDiscovery =
  | { installed: false; code: "notInstalled"; processLaunches: 0 }
  | { installed: true; adapter: string; version: string; tools: readonly AdapterTool[] };

export type CapabilityState =
  | { status: "available"; nativeCommand: string; version: string }
  | { status: "unavailable"; code: "notInstalled" | "toolMissing" | "shapeMismatch" | "versionChanged"; preserveLocalPath?: string };

/** 能力协商：工具名与参数形状必须与声明一致；版本变化视为旧能力失效。 */
export function negotiateCapability(input: {
  discovery: AdapterDiscovery;
  declaredVersion: string;
  declaredCommand: string;
  declaredInputKeys: readonly string[];
  preserveLocalPath?: string;
}): CapabilityState {
  if (!input.discovery.installed) {
    return { status: "unavailable", code: "notInstalled", ...(input.preserveLocalPath ? { preserveLocalPath: input.preserveLocalPath } : {}) };
  }
  const { discovery } = input;
  if (discovery.version !== input.declaredVersion) {
    return { status: "unavailable", code: "versionChanged", ...(input.preserveLocalPath ? { preserveLocalPath: input.preserveLocalPath } : {}) };
  }
  const tool = discovery.tools.find(item => item.name === input.declaredCommand);
  if (!tool) {
    return { status: "unavailable", code: "toolMissing", ...(input.preserveLocalPath ? { preserveLocalPath: input.preserveLocalPath } : {}) };
  }
  const declared = [...input.declaredInputKeys].sort();
  const actual = [...tool.inputShape].sort();
  if (declared.length !== actual.length || declared.some((key, index) => key !== actual[index])) {
    return { status: "unavailable", code: "shapeMismatch", ...(input.preserveLocalPath ? { preserveLocalPath: input.preserveLocalPath } : {}) };
  }
  return { status: "available", nativeCommand: tool.name, version: discovery.version };
}

/** 执行前置：只有 available 才能进入执行；确认前不触发写。 */
export function assertCapabilityReady(state: CapabilityState, confirmed: boolean) {
  if (state.status !== "available") {
    throw Object.assign(new Error(`安装端能力不可用（${state.code}），未执行任何外部动作`), { code: "CAPABILITY_UNAVAILABLE", reason: state.code });
  }
  if (!confirmed) throw Object.assign(new Error("该操作需要人工确认后才执行"), { code: "CAPABILITY_NOT_CONFIRMED" });
  return true;
}

/** 未安装时的进程启动计数：恒为 0，不尝试拉起任何外部程序。 */
export function processLaunchesForDiscovery(discovery: AdapterDiscovery) {
  return discovery.installed ? 0 : (discovery.processLaunches satisfies 0);
}
