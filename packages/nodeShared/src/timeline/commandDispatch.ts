/**
 * 命令分派装配点：按族（轨道/字幕/关键帧/其余）分派到处理函数。
 * ACT: 只做一次装配与分派，未切换的族继续走原逻辑；原语仍由 editCommands/ops 提供。
 */
export type CommandFamily = "track" | "subtitle" | "keyframe" | "other";

export type CommandFamilyHandlers = {
  track?: (name: string, args: Record<string, unknown>) => unknown;
  subtitle?: (name: string, args: Record<string, unknown>) => unknown;
  keyframe?: (name: string, args: Record<string, unknown>) => unknown;
  other: (name: string, args: Record<string, unknown>) => unknown;
};

const trackPrefixes = ["track", "addTrack", "removeTrack", "renameTrack", "moveTrack", "setTrack"];
const subtitlePrefixes = ["subtitle", "addSubtitle", "removeSubtitle", "setSubtitle"];
const keyframePrefixes = ["keyframe", "addKeyframe", "removeKeyframe", "setKeyframe"];

/** 命令名 → 族：按稳定前缀判定，未知归 other。 */
export function commandFamilyOf(name: string): CommandFamily {
  if (trackPrefixes.some(prefix => name.startsWith(prefix))) return "track";
  if (subtitlePrefixes.some(prefix => name.startsWith(prefix))) return "subtitle";
  if (keyframePrefixes.some(prefix => name.startsWith(prefix))) return "keyframe";
  return "other";
}

/** 装配点：每条命令只分派一次；没有对应处理函数的族回落到 other。 */
export function dispatchTimelineCommand(handlers: CommandFamilyHandlers, name: string, args: Record<string, unknown> = {}) {
  const family = commandFamilyOf(name);
  const handler = family === "track" ? handlers.track : family === "subtitle" ? handlers.subtitle : family === "keyframe" ? handlers.keyframe : undefined;
  const target = handler ?? handlers.other;
  return { family, usedFallback: handler === undefined, outcome: target(name, args) };
}

/** 分派计数：用于验证三族各分派一次。 */
export function createDispatchCounters() {
  const counts: Record<CommandFamily, number> = { track: 0, subtitle: 0, keyframe: 0, other: 0 };
  return {
    record(family: CommandFamily) { counts[family] += 1; },
    get snapshot() { return { ...counts }; },
  };
}
