import type { Edge, Node, ViewportTransform } from "@vue-flow/core";
import { hasCanvasMarker, normalizeCanvasMarker } from "../../canvasBrand";

export const canvasSchemaVersion = 1;

export type CanvasData = {
  easyvideogenCanvas: true;
  schemaVersion: number;
  nodes: Node[];
  edges: Edge[];
  viewport: ViewportTransform;
};

export interface CanvasMigrationResult {
  value: unknown;
  readOnly: boolean;
}

type CanvasValue = Record<string, unknown>;
type CanvasMigrationStep = (value: CanvasValue) => CanvasValue;

const canvasMigrations: Record<number, CanvasMigrationStep> = {
  0: value => ({
    ...value,
    easyvideogenCanvas: value.easyvideogenCanvas ?? true,
    schemaVersion: 1,
    nodes: value.nodes ?? [],
    edges: value.edges ?? [],
    viewport: value.viewport ?? { x: 0, y: 0, zoom: 1 },
  }),
};

/** 按版本逐步迁移画布；不认识的版本保持原样并标记只读。 */
export function migrate(value: unknown, fromVersion: number): CanvasMigrationResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { value, readOnly: false };
  if (!Number.isSafeInteger(fromVersion) || fromVersion < 0 || fromVersion > canvasSchemaVersion) return { value, readOnly: true };

  let version = fromVersion;
  let migrated = value as CanvasValue;
  while (version < canvasSchemaVersion) {
    const step = canvasMigrations[version];
    if (!step) return { value, readOnly: true };
    migrated = step(migrated);
    version++;
  }
  return { value: migrated, readOnly: false };
}

export function readCanvas(value: unknown): { data: CanvasData; readOnly: boolean } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("画布文件格式无效");
  if (!hasCanvasMarker(value)) throw new Error("画布文件格式无效");
  const source = normalizeCanvasMarker(value as CanvasValue);
  const fromVersion = source.schemaVersion === undefined ? 0 : source.schemaVersion;
  const result = migrate(source, fromVersion as number);
  const migrated = normalizeCanvasMarker(result.value as CanvasValue);
  const data = result.readOnly ? {
    ...migrated,
    nodes: migrated.nodes ?? [],
    edges: migrated.edges ?? [],
    viewport: migrated.viewport ?? { x: 0, y: 0, zoom: 1 },
  } : migrated;
  if (data.easyvideogenCanvas !== true || !Array.isArray(data.nodes) || !Array.isArray(data.edges) || !data.viewport
    || typeof data.viewport !== "object") {
    throw new Error("画布文件格式无效");
  }
  const viewport = data.viewport as Record<string, unknown>;
  if (![viewport.x, viewport.y, viewport.zoom].every(Number.isFinite) || (viewport.zoom as number) <= 0) {
    throw new Error("画布文件格式无效");
  }
  return { data: data as CanvasData, readOnly: result.readOnly };
}
