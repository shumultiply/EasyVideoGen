import { DEFAULT_TIMELINE_TIMEBASE, FRAME_RATE_30, TIMELINE_SCHEMA_VERSION } from "./types.ts";
import type { Timeline } from "./types.ts";
import { TimelineValidationError, validateTimeline } from "./validate.ts";

/** 创建契约有效的空时间轴；主时间轴 id 固定为 timeline。 */
export function createEmptyTimeline(name?: string): Timeline {
  const empty: Timeline = {
    version: TIMELINE_SCHEMA_VERSION,
    id: "timeline",
    ...(name !== undefined ? { name } : {}),
    timebase: DEFAULT_TIMELINE_TIMEBASE,
    fps: { ...FRAME_RATE_30 },
    tracks: [],
  };
  const result = validateTimeline(empty);
  if (!result.ok) throw new TimelineValidationError(result.issues);
  return result.timeline!;
}
