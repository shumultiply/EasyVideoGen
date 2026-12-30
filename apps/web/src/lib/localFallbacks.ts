/**
 * 长尾功能的本机人工入口：安装端不可用时仍能编辑工程、导入结果、查看丢失项。
 * ACT: 外部动作未执行时不得写成已完成；缺适配器的专有结果明确标“未验证”。
 */
export type LocalFallbackAction = "editProject" | "importResult" | "reviewLosses";

export type ExternalRunState = { executed: false; reason: "adapterUnavailable" };

export type LocalFallbackItem = {
  id: LocalFallbackAction;
  title: string;
  kind: "local" | "external";
  enabled: boolean;
  /** 本机入口是否需要适配器；false 表示纯本地。 */
  requiresAdapter: boolean;
  manualPath: string;
  /** 外部未执行时明确标未完成。 */
  externalState?: ExternalRunState;
};

export function localFallbackMenu(input: { adapterAvailable: boolean }): LocalFallbackItem[] {
  const items: LocalFallbackItem[] = [
    { id: "editProject", title: "编辑工程", kind: "local", enabled: true, requiresAdapter: false, manualPath: "时间轴面板 → 编辑" },
    { id: "importResult", title: "导入结果", kind: "local", enabled: true, requiresAdapter: false, manualPath: "时间轴面板 → 交换 → 导入" },
    { id: "reviewLosses", title: "查看丢失项", kind: "local", enabled: true, requiresAdapter: false, manualPath: "时间轴面板 → 交换 → 查看丢失项" },
  ];
  return items.map(item => (item.requiresAdapter && !input.adapterAvailable
    ? { ...item, enabled: false, externalState: { executed: false as const, reason: "adapterUnavailable" as const } }
    : item));
}

/** 编辑并保存：纯本地入口不依赖适配器。 */
export function saveLocalEdit(input: { adapterAvailable: boolean; timeline: unknown; save: (timeline: unknown) => boolean }) {
  const saved = input.save(input.timeline);
  return { saved, wrote: saved, externalExecuted: false as const, adapterRequired: false as const };
}

/** 专有结果：缺适配器时明确未验证，不写成已完成。 */
export function proprietaryResultStatus(input: { adapterAvailable: boolean; adapterId?: string }) {
  if (!input.adapterAvailable) {
    return { status: "unverified" as const, executed: false as const, reason: "adapterUnavailable" as const, message: "缺少该格式适配器，结果未验证；可先用本机文件往返或人工检查" };
  }
  return { status: "verified" as const, executed: true as const, adapterId: input.adapterId ?? "unknown" };
}

/** 丢失项：只读清单，不影响保存。 */
export function lossReport(items: readonly { path: string; reason: string }[]) {
  return { count: items.length, items: items.map(item => ({ ...item })), readOnly: true as const };
}
