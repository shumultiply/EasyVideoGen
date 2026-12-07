import { TIMELINE_SCHEMA_VERSION } from "./types.ts";

export interface TimelineMigrationResult {
  value: unknown;
  readOnly: boolean;
}

type TimelineValue = Record<string, unknown>;
type TimelineMigrationStep = (value: TimelineValue) => TimelineValue;

const timelineMigrations: Record<number, TimelineMigrationStep> = {
  0: value => ({ ...value, version: 1 }),
};

/** 按版本逐步迁移时间轴；不认识的版本保持原样并标记只读。 */
export function migrateTimeline(value: unknown): TimelineMigrationResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { value, readOnly: false };
  const source = value as TimelineValue;
  const fromVersion = source.version === undefined ? 0 : source.version;
  if (!Number.isSafeInteger(fromVersion) || (fromVersion as number) < 0 || (fromVersion as number) > TIMELINE_SCHEMA_VERSION) {
    return { value, readOnly: true };
  }

  let version = fromVersion as number;
  let migrated = source;
  while (version < TIMELINE_SCHEMA_VERSION) {
    const step = timelineMigrations[version];
    if (!step) return { value, readOnly: true };
    migrated = step(migrated);
    version++;
  }
  return { value: migrated, readOnly: false };
}
