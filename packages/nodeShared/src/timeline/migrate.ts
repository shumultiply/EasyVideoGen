import { TIMELINE_SCHEMA_VERSION } from "./types.ts";

/** 迁移中因长度上限被截断的字段；供宿主在写回前备份并提示用户。 */
export interface TimelineMigrationLossyEntry {
  /** 发生截断的片段 id；缺失时表示原数据没有可用 id。 */
  clipId?: string;
  field: "text";
  /** 截断前的字符数。 */
  originalLength: number;
  /** 写入新字段后的字符数。 */
  keptLength: number;
}

export interface TimelineMigrationResult {
  value: unknown;
  readOnly: boolean;
  /** 只有实际执行过迁移步骤时出现，值为迁移前的 schema 版本（0/1）。 */
  migratedFrom?: number;
  /** 迁移过程中发生截断的条目；没有截断时不出现。 */
  lossy?: TimelineMigrationLossyEntry[];
}

type TimelineValue = Record<string, unknown>;

interface TimelineMigrationContext {
  lossy: TimelineMigrationLossyEntry[];
}

type TimelineMigrationStep = (value: TimelineValue, context: TimelineMigrationContext) => TimelineValue;

function isRecord(value: unknown): value is TimelineValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 1→2：文字片段旧正文存在 name 里，迁到 text；name 保留为显示标签。 */
function migrateTextClipContent(value: TimelineValue, context: TimelineMigrationContext): TimelineValue {
  if (!Array.isArray(value.tracks)) return { ...value, version: 2 };
  return {
    ...value,
    version: 2,
    tracks: value.tracks.map((track) => {
      if (!isRecord(track) || !Array.isArray(track.clips)) return track;
      return {
        ...track,
        clips: track.clips.map((clip) => {
          if (!isRecord(clip) || !isRecord(clip.assetRef) || clip.assetRef.kind !== "text") return clip;
          if (clip.text !== undefined || typeof clip.name !== "string") return clip;
          // ACT: 旧 name 没有长度上限；超长正文截到 2000，保证旧工程至少可读可导出，完整标签保留在 name。
          const text = clip.name.slice(0, 2000);
          if (text.length < clip.name.length) {
            const entry: TimelineMigrationLossyEntry = {
              field: "text",
              originalLength: clip.name.length,
              keptLength: text.length,
            };
            context.lossy.push(typeof clip.id === "string" ? { clipId: clip.id, ...entry } : entry);
          }
          return { ...clip, text };
        }),
      };
    }),
  };
}

const timelineMigrations: Record<number, TimelineMigrationStep> = {
  0: value => ({ ...value, version: 1 }),
  1: migrateTextClipContent,
  // 2→3 新增可选 audioFade 字段，结构不变；保留步骤让旧文档写回时统一升到当前版本。
  2: value => ({ ...value, version: 3 }),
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
  const context: TimelineMigrationContext = { lossy: [] };
  while (version < TIMELINE_SCHEMA_VERSION) {
    const step = timelineMigrations[version];
    if (!step) return { value, readOnly: true };
    migrated = step(migrated, context);
    version++;
  }

  const result: TimelineMigrationResult = { value: migrated, readOnly: false };
  if (version > (fromVersion as number)) result.migratedFrom = fromVersion as number;
  if (context.lossy.length > 0) result.lossy = context.lossy;
  return result;
}
