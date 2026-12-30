import type { CSSProperties } from "vue";
import {
  clipSupportsEffectScope,
  findTimelineEffect,
  locateClip,
  maxClipEffects,
  normalizeTimelineEffectParams,
  timelineEffectCategories,
  timelineEffectDefinitions,
  type Timeline,
  type TimelineClip,
  type TimelineClipEffect,
  type TimelineEffectDefinition,
  type TimelineEffectParam,
  type TimelineEffectParams,
  type TimelineEffectScope,
  type TimelineTrackKind,
} from "@easyvideogen/node-shared/timeline";
import { previewOverlayEffectIds } from "./previewEffectOverlay";
import type { EffectPreferenceSnapshot } from "./effectsPreferences";

export type TimelineEffectCommandName = "addClipEffect" | "updateClipEffect" | "moveClipEffect" | "removeClipEffect";
export type EffectCategoryFilter = "全部" | "收藏" | "最近" | TimelineEffectDefinition["category"];

export interface EffectApplyState {
  disabled: boolean;
  reason: string;
  /** 当前片段能承载的效果 scope；画面效果与音频效果分别判定，与命令/校验同一口径。 */
  scopes: TimelineEffectScope[];
}

export interface EffectRow {
  instance: TimelineClipEffect;
  def?: TimelineEffectDefinition;
  params: TimelineEffectParams;
}

export const effectCategoryTabs: readonly { id: EffectCategoryFilter; label: string }[] = [
  { id: "全部", label: "全部" },
  { id: "收藏", label: "收藏" },
  { id: "最近", label: "最近" },
  ...timelineEffectCategories.map(category => ({ id: category.id as EffectCategoryFilter, label: category.label })),
];

const categoryThumbClasses: Record<TimelineEffectDefinition["category"], string> = {
  基础: "thumbBase",
  颜色: "thumbColor",
  模糊: "thumbBlur",
  风格: "thumbStyle",
  故障: "thumbGlitch",
  音频: "thumbAudio",
};

export function effectThumbClass(category: TimelineEffectDefinition["category"]): string {
  return categoryThumbClasses[category] ?? "thumbBase";
}

/** 片段能承载的效果 scope：画面效果看视频/图片，音频效果看是否带声音。 */
export function clipEffectScopes(trackKind: TimelineTrackKind, assetKind: TimelineClip["assetRef"]["kind"]): TimelineEffectScope[] {
  const scopes: TimelineEffectScope[] = [];
  if (clipSupportsEffectScope(trackKind, assetKind, "video")) scopes.push("video");
  if (clipSupportsEffectScope(trackKind, assetKind, "audio")) scopes.push("audio");
  return scopes;
}

export function supportsClipEffects(trackKind: TimelineTrackKind, assetKind: TimelineClip["assetRef"]["kind"]): boolean {
  return clipEffectScopes(trackKind, assetKind).length > 0;
}

export function effectScopeSupported(def: TimelineEffectDefinition, scopes: readonly TimelineEffectScope[]): boolean {
  return scopes.includes(def.scope);
}

export function effectApplyState(timeline: Timeline, clipId: string | undefined, canEdit: boolean): EffectApplyState {
  const empty = { disabled: true, reason: "", scopes: [] as TimelineEffectScope[] };
  if (!canEdit) return { ...empty, reason: "时间轴当前只读；先处理只读或保存冲突，再应用效果。" };
  if (!clipId) return { ...empty, reason: "先在时间轴选择视频、图片或音频片段，再点击效果卡片应用。" };
  const location = locateClip(timeline, clipId);
  if (!location) return { ...empty, reason: "所选片段已不存在，可能已被删除。" };
  if (location.track.locked) return { ...empty, reason: "轨道已锁定，解锁后才能应用效果。" };
  const scopes = clipEffectScopes(location.track.kind, location.clip.assetRef.kind);
  if (!scopes.length) {
    return { ...empty, reason: "当前片段不支持效果：画面效果加到视频/图片片段，音频效果加到音频轨片段或带原声的视频片段。" };
  }
  if ((location.clip.effects?.length ?? 0) >= maxClipEffects) {
    return { disabled: true, reason: `该片段已有 ${maxClipEffects} 个效果，先在检查器删除一个再添加。`, scopes };
  }
  return { disabled: false, reason: "", scopes };
}

export function effectSearchText(def: TimelineEffectDefinition): string {
  return [def.name, def.category, def.description, ...(def.tags ?? [])].join(" ").toLowerCase();
}

export function filterEffectDefinitions(
  category: EffectCategoryFilter,
  query: string,
  preferences: EffectPreferenceSnapshot = { favorites: [], recent: [] },
): TimelineEffectDefinition[] {
  const keyword = query.trim().toLowerCase();
  let matched: TimelineEffectDefinition[];
  if (category === "收藏") {
    matched = timelineEffectDefinitions.filter(def => preferences.favorites.includes(def.id));
  } else if (category === "最近") {
    const order = new Map(preferences.recent.map((id, index) => [id, index]));
    matched = timelineEffectDefinitions
      .filter(def => order.has(def.id))
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  } else {
    matched = timelineEffectDefinitions.filter(def => category === "全部" || def.category === category);
  }
  return matched.filter(def => !keyword || effectSearchText(def).includes(keyword));
}

/** 参数当前值：数字/选项/开关分别回退到定义里的默认值，片段效果与主效果共用。 */
export function effectNumberValue(row: EffectRow, param: TimelineEffectParam): number {
  const value = row.params[param.key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return typeof param.default === "number" ? param.default : 0;
}

export function effectSelectValue(row: EffectRow, param: TimelineEffectParam): string {
  const value = row.params[param.key];
  if (typeof value === "string") return value;
  return typeof param.default === "string" ? param.default : "";
}

export function effectBooleanValue(row: EffectRow, param: TimelineEffectParam): boolean {
  const value = row.params[param.key];
  return typeof value === "boolean" ? value : param.default === true;
}

/** 文件参数（工作区相对路径）的输入占位提示，片段效果与主效果共用。 */
export const effectFileParamPlaceholder = "工作区相对路径，例如 luts/film.cube";

/** `file` 参数的统一判定：控件分支与取值都走这里。 */
export function isFileEffectParam(param: TimelineEffectParam): boolean {
  return param.kind === "file";
}

/** 文件参数当前值：非字符串回退定义默认值，空串表示未设置。 */
export function effectFileValue(row: EffectRow, param: TimelineEffectParam): string {
  const value = row.params[param.key];
  if (typeof value === "string") return value;
  return typeof param.default === "string" ? param.default : "";
}

/** 参数摘要里的文件展示：只显示文件名，空值显示「未设置」。 */
export function formatEffectFilePath(value: number | string | boolean | undefined): string {
  const path = typeof value === "string" ? value.trim() : "";
  if (!path) return "未设置";
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

export interface EffectFileParamNotice {
  text: string;
  /** true 表示归一化会丢弃该值，输入框先不提交，等用户改成合法路径。 */
  blocking: boolean;
}

/**
 * 路径校验提示：绝对路径与 `..` 导出时读不到文件，非 `.cube` 只是格式提醒。
 * 返回 undefined 表示无需提示；面板不读文件系统，只在导出时按同一相对路径解析。
 */
export function effectFileParamNotice(value: string): EffectFileParamNotice | undefined {
  const path = value.trim();
  if (!path) return undefined;
  if (path.startsWith("/") || path.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(path)) {
    return { text: "请填工作区相对路径，不要使用绝对路径。", blocking: true };
  }
  if (path.split(/[\\/]/).includes("..")) {
    return { text: "路径不能包含 ..，只能指向工作区内的文件。", blocking: true };
  }
  if (!path.toLowerCase().endsWith(".cube")) {
    return { text: "建议使用 .cube 格式的 LUT 文件；其他格式导出时可能不可用。", blocking: false };
  }
  return undefined;
}

/** 模板用的提示文案：没有问题时不给提示。 */
export function effectFileParamNoticeText(value: string): string | undefined {
  return effectFileParamNotice(value)?.text;
}

/**
 * 文件输入框显示值：非法路径不写入时间轴（归一化会回落默认），先留在草稿里，
 * 这样用户能看到自己输入的值和提示，而不是被静默清空。
 */
export function effectFileInputValue(drafts: ReadonlyMap<string, string>, row: EffectRow, param: TimelineEffectParam): string {
  return drafts.get(`${row.instance.id}:${param.key}`) ?? effectFileValue(row, param);
}

/** 提交文件输入：返回新的草稿表；`commit` 非空时才写入时间轴。 */
export function resolveEffectFileInput(
  drafts: ReadonlyMap<string, string>,
  row: EffectRow,
  param: TimelineEffectParam,
  value: string,
): { drafts: Map<string, string>; commit: string | null } {
  const key = `${row.instance.id}:${param.key}`;
  const next = new Map(drafts);
  if (effectFileParamNotice(value)?.blocking) {
    next.set(key, value);
    return { drafts: next, commit: null };
  }
  next.delete(key);
  return { drafts: next, commit: value };
}

export function effectParamPrecision(param: TimelineEffectParam): number {
  if (param.kind !== "number") return 0;
  const step = param.step;
  if (!step || step >= 1) return 0;
  return Math.min(3, Math.max(0, Math.ceil(-Math.log10(step))));
}

export function formatEffectParamValue(param: TimelineEffectParam, value: number | string | boolean | undefined): string {
  if (isFileEffectParam(param)) {
    const fallback = typeof param.default === "string" ? param.default : "";
    return formatEffectFilePath(typeof value === "string" ? value : fallback);
  }
  if (param.kind === "number") {
    const fallback = typeof param.default === "number" ? param.default : 0;
    const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
    return `${number.toFixed(effectParamPrecision(param))}${param.unit ?? ""}`;
  }
  if (param.kind === "select") {
    const fallback = typeof param.default === "string" ? param.default : "";
    const text = typeof value === "string" ? value : fallback;
    return param.options?.find(option => option.value === text)?.label ?? text;
  }
  const enabled = typeof value === "boolean" ? value : param.default === true;
  return enabled ? "开" : "关";
}

export function effectParamSummary(def: TimelineEffectDefinition, params?: TimelineEffectParams): string {
  const normalized = normalizeTimelineEffectParams(def, params);
  return def.params
    .slice(0, 2)
    .map(param => `${param.label} ${formatEffectParamValue(param, normalized[param.key])}`)
    .join(" · ");
}

export function effectThumbStyle(def: TimelineEffectDefinition): CSSProperties {
  const params = normalizeTimelineEffectParams(def, {});
  const filter = def.previewFilter?.(params);
  const transform = def.previewTransform?.(params);
  return {
    ...(filter ? { filter } : {}),
    ...(transform ? { transform } : {}),
  };
}

/**
 * 预览还原不了的效果返回一句「导出生效」说明，undefined 表示预览与导出一致。
 * ACT: 注册表的 previewNote 是首选依据；旧定义没有该字段时按有无预览实现判断，
 * 已有 CSS 叠层（暗角、扫描线）与音频增益的效果都算已还原。
 */
export function effectExportOnlyNote(def: TimelineEffectDefinition): string | undefined {
  if (def.previewNote) return def.previewNote;
  if (def.scope !== "video") return undefined;
  if (def.previewFilter || def.previewTransform) return undefined;
  if ((previewOverlayEffectIds as readonly string[]).includes(def.id)) return undefined;
  return `预览不还原${def.name}，导出时叠加`;
}

export function clipEffectRows(clip: TimelineClip | undefined): EffectRow[] {
  return (clip?.effects ?? []).map(instance => {
    const def = findTimelineEffect(instance.effectId);
    return {
      instance,
      ...(def ? { def } : {}),
      params: def ? normalizeTimelineEffectParams(def, instance.params) : (instance.params ?? {}),
    };
  });
}

export function appliedEffectIds(clip: TimelineClip | undefined): Set<string> {
  return new Set((clip?.effects ?? []).map(instance => instance.effectId));
}

export function mergeEffectParams(
  def: TimelineEffectDefinition,
  params: TimelineEffectParams,
  key: string,
  value: number | string | boolean,
): TimelineEffectParams {
  return normalizeTimelineEffectParams(def, { ...params, [key]: value });
}
