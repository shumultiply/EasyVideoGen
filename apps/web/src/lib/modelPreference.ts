export type ModelPreference = { providerId: string; modelId: string };
export type ModelChoice = { value: string; providerId: string; modelId: string };
export type MediaModelType = "image" | "video";

export function parseModelPreference(value: unknown): ModelPreference | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { providerId, modelId } = value as { providerId?: unknown; modelId?: unknown };
  if (typeof providerId !== "string" || !providerId.trim() || typeof modelId !== "string" || !modelId.trim()) return undefined;
  return { providerId: providerId.trim(), modelId: modelId.trim() };
}

export function modelPreferenceValue(preference: ModelPreference | undefined) {
  return preference ? JSON.stringify([preference.providerId, preference.modelId]) : "";
}

/** 将 el-select 的 ["providerId","modelId"] 值还原为偏好；非法值返回 undefined。 */
export function preferenceFromModelValue(value: string): ModelPreference | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return undefined;
    return parseModelPreference({ providerId: parsed[0], modelId: parsed[1] });
  } catch {
    return undefined;
  }
}

/** 文本模型默认值：会话已选优先；否则采用仍存在的上次选择；都没有时回退首个可用模型。 */
export function resolveInitialTextModel(choices: readonly ModelChoice[], selected: string, saved: unknown) {
  if (selected) return selected;
  const preference = parseModelPreference(saved);
  if (preference) {
    const match = choices.find(choice => choice.providerId === preference.providerId && choice.modelId === preference.modelId);
    if (match) return match.value;
  }
  return choices[0]?.value ?? "";
}

/** 读取已保存的图片/视频模型偏好（设置里的 mediaModelPreference）。 */
export function readMediaModelPreference(saved: unknown, type: MediaModelType) {
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return undefined;
  return parseModelPreference((saved as Record<string, unknown>)[type]);
}

/** 设置快照 → 弹层内以 "providerId/modelId" 表示的图片/视频选择值。 */
export function mediaModelPreferenceValues(saved: unknown): Record<MediaModelType, string> {
  const value = (type: MediaModelType) => {
    const preference = readMediaModelPreference(saved, type);
    return preference ? `${preference.providerId}/${preference.modelId}` : "";
  };
  return { image: value("image"), video: value("video") };
}

export function mediaModelPreferenceFromValue(value: string): ModelPreference | undefined {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return undefined;
  return parseModelPreference({ providerId: value.slice(0, slash), modelId: value.slice(slash + 1) });
}

/** 弹层内图片/视频选择值 → settings.mediaModelPreference 写入内容。 */
export function buildMediaModelPreference(values: Partial<Record<MediaModelType, string>>): Partial<Record<MediaModelType, ModelPreference>> {
  const next: Partial<Record<MediaModelType, ModelPreference>> = {};
  for (const type of ["image", "video"] as const) {
    const preference = mediaModelPreferenceFromValue(values[type] ?? "");
    if (preference) next[type] = preference;
  }
  return next;
}
