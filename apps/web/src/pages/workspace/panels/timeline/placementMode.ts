/**
 * 拖放落位模式：gap / push / overwrite 三选一，旧的“后推 + 覆盖”两个布尔值按覆盖优先迁移。
 * ACT: 单一取值避免双真时界面上两个开关同时亮；历史双真读作 overwrite。
 */
export const placementModes = ["gap", "push", "overwrite"] as const;
export type PlacementMode = (typeof placementModes)[number];

export type LegacyPlacementFlags = { ripple?: boolean; overwrite?: boolean };

export function resolvePlacementMode(mode: string | undefined, legacy: LegacyPlacementFlags = {}): PlacementMode {
  if (mode && (placementModes as readonly string[]).includes(mode)) return mode as PlacementMode;
  // ACT: 历史数据双真时覆盖优先；只有后推为真才是 push。
  if (legacy.overwrite) return "overwrite";
  if (legacy.ripple) return "push";
  return "gap";
}

export function placementModeLabel(mode: PlacementMode) {
  return mode === "overwrite" ? "覆盖" : mode === "push" ? "后推" : "留空";
}

/** 三选一：设置任一值后其余自动关闭。 */
export function selectPlacementMode(_current: PlacementMode, next: PlacementMode): PlacementMode {
  if (!(placementModes as readonly string[]).includes(next)) throw Object.assign(new Error("未知的落位模式"), { code: "placementModeInvalid" });
  return next;
}

/** 迁移写回：只存单值，旧布尔键不再写出。 */
export function persistPlacementMode(mode: PlacementMode) {
  return { placementMode: mode };
}
