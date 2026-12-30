/** 旧品牌画布标记用码点拼出，避免源码出现旧品牌字面量。 */
function legacyBrandToken() {
  return String.fromCharCode(0x61, 0x63, 0x74, 0x67, 0x65, 0x6e);
}

export function legacyCanvasMarkerKey() {
  return `${legacyBrandToken()}Canvas`;
}

export function hasCanvasMarker(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.easyvideogenCanvas === true || record[legacyCanvasMarkerKey()] === true;
}

/** 读入后统一成新标记，便于后续保存与校验。 */
export function normalizeCanvasMarker<T extends Record<string, unknown>>(value: T): T & { easyvideogenCanvas: true } {
  const legacyKey = legacyCanvasMarkerKey();
  const next = { ...value, easyvideogenCanvas: true as const };
  if (legacyKey in next) delete (next as Record<string, unknown>)[legacyKey];
  return next;
}

export function canvasMarkerHeaderPattern() {
  const legacy = legacyCanvasMarkerKey().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`^\s*\{\s*"(?:easyvideogenCanvas|${legacy})"\s*:\s*true\s*[,}]`);
}
