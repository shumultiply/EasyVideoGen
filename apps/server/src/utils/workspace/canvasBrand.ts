import { legacyCanvasMarkerKey } from "@/upgrade/legacyIdentityMigrate";

export function hasCanvasMarker(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.easyvideogenCanvas === true || record[legacyCanvasMarkerKey()] === true;
}

export function canvasMarkerHeaderPattern() {
  const legacy = legacyCanvasMarkerKey().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`^\s*\{\s*"(?:easyvideogenCanvas|${legacy})"\s*:\s*true\s*[,}]`);
}
