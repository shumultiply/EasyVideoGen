import type { Timeline } from "@easyvideogen/node-shared/timeline";
import {
  resolvePluginAction,
  type PluginActionContext,
  type PluginActionEntry,
} from "./pluginActions";

/**
 * 时间轴右键菜单里的插件动作项。
 *
 * 只做展示层的构造：动作来自插件元数据，选区解析与命令校验仍由 pluginActions 负责，
 * 这里不产生任何可执行代码，也不绕过面板既有的提交链。
 */

export interface PluginActionMenuItem {
  key: string;
  label: string;
  /** 菜单项的无障碍名称；禁用时带上原因，读屏也能听到为什么不可用。 */
  ariaLabel: string;
  enabled: boolean;
  reason?: string;
  /** 该动作正在执行；界面据此禁用重复点击。 */
  busy: boolean;
}

export interface PluginActionMenuOptions {
  /** 非空表示当前时间轴不能立即写入；建议型动作只进复核区，不受影响。 */
  writeBlockedReason: string;
  /** 正在执行的动作 key。 */
  busyKeys: ReadonlySet<string>;
}

/**
 * ACT: 面板没有独立的轨道选择；右键片段时把所选片段所在的轨道视为已选轨道，
 * 让 requires=tracks 的动作能落到用户正在操作的轨道上。
 */
export function pluginActionContext(timeline: Timeline, selectedClipIds: readonly string[], playheadTicks: number): PluginActionContext {
  const selected = new Set(selectedClipIds);
  const selectedTrackIds = timeline.tracks
    .filter(track => track.clips.some(clip => selected.has(clip.id)))
    .map(track => track.id);
  return { timeline, selectedClipIds, selectedTrackIds, playheadTicks };
}

function disabledReason(entry: PluginActionEntry, context: PluginActionContext, options: PluginActionMenuOptions): string | undefined {
  if (options.busyKeys.has(entry.key)) return "正在执行，请稍候";
  if (!entry.suggestionOnly && options.writeBlockedReason) return options.writeBlockedReason;
  const resolved = resolvePluginAction(entry, context);
  if (resolved.enabled) return undefined;
  return resolved.reason ?? "当前选择不满足动作要求";
}

/** 按当前选区与写入状态构造插件动作菜单项；不可用的项保留中文原因用于置灰提示。 */
export function buildPluginActionMenuItems(
  actions: readonly PluginActionEntry[],
  context: PluginActionContext,
  options: PluginActionMenuOptions,
): PluginActionMenuItem[] {
  return actions.map(entry => {
    const reason = disabledReason(entry, context, options);
    const label = entry.label;
    return {
      key: entry.key,
      label,
      ariaLabel: reason ? `插件动作：${label}，不可用：${reason}` : `插件动作：${label}`,
      enabled: !reason,
      ...(reason ? { reason } : {}),
      busy: options.busyKeys.has(entry.key),
    };
  });
}
