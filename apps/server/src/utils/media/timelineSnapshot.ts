import { createHash } from "node:crypto";
import { readFile } from "@easyvideogen/file";
import {
  canvasTimelineDocumentPath,
  canvasTimelineKey,
  createEmptyTimeline,
  deserializeTimeline,
  migrateTimeline,
  readCanvasTimelineDocument,
  validateTimeline,
  type Timeline,
  type TimelineIssue,
} from "@easyvideogen/node-shared/timeline";
import { resolveWorkspacePath } from "@/utils/workspace/files";

export type TimelineSnapshotStatus = "loaded" | "missing" | "readOnly";

export interface TimelineSnapshot {
  timeline: Timeline;
  status: TimelineSnapshotStatus;
  issues: TimelineIssue[];
  revision: string;
}

export class TimelineSnapshotError extends Error {
  readonly status = 400;
  readonly data: { code: string; issues?: TimelineIssue[] };

  constructor(readonly code: "TIMELINE_EXPORT_READ_ONLY" | "TIMELINE_SNAPSHOT_INVALID", message: string, issues?: TimelineIssue[]) {
    super(message);
    this.name = "TimelineSnapshotError";
    this.data = { code, ...(issues?.length ? { issues } : {}) };
  }
}

function invalidSnapshot(issues: TimelineIssue[] = []): TimelineSnapshotError {
  return new TimelineSnapshotError("TIMELINE_SNAPSHOT_INVALID", "时间轴快照无效", issues);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

async function readSnapshotBytes(cwd: string, relativePath: string) {
  let path: string;
  try {
    path = (await resolveWorkspacePath(cwd, relativePath)).path;
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
  try {
    return await readFile(path);
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    if ((error as NodeJS.ErrnoException).code === "EISDIR") throw invalidSnapshot();
    throw error;
  }
}

function parseSnapshotValue(parsed: unknown, revision: string): TimelineSnapshot {
  const migration = migrateTimeline(parsed);
  if (migration.readOnly) {
    return { timeline: createEmptyTimeline(), status: "readOnly", issues: [], revision };
  }
  const validated = validateTimeline(migration.value);
  if (!validated.ok) throw invalidSnapshot(validated.issues);
  try {
    return {
      timeline: deserializeTimeline(JSON.stringify(migration.value)),
      status: "loaded",
      issues: [],
      revision,
    };
  } catch (error) {
    throw invalidSnapshot(error instanceof Error && "issues" in error ? [...(error as { issues: TimelineIssue[] }).issues] : []);
  }
}

function parseJson(bytes: Buffer) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw invalidSnapshot([{ path: "$", code: "invalid_json", message: error instanceof Error ? error.message : "JSON 解析失败" }]);
  }
}

/**
 * 读取指定画布的时间轴。必须提供画布归属；旧版 project.json 只允许时间轴面板做只读恢复展示，
 * 服务端读取/导出不能回退到它，避免把未归属片段混进当前画布。
 */
export async function readTimelineSnapshot(cwd: string, canvasPath: string): Promise<TimelineSnapshot> {
  const bytes = await readSnapshotBytes(cwd, canvasTimelineDocumentPath);
  if (!bytes) return { timeline: createEmptyTimeline(), status: "missing", issues: [], revision: "" };
  const revision = createHash("sha256").update(bytes).digest("hex");
  const document = readCanvasTimelineDocument(parseJson(bytes));
  if (!document) throw invalidSnapshot([{ path: "$", code: "invalid_version", message: "时间轴画布归属文件格式无效" }]);
  const key = canvasTimelineKey(document, canvasPath);
  if (!key) return { timeline: createEmptyTimeline(), status: "missing", issues: [], revision };
  try {
    return parseSnapshotValue(document.timelines[key], revision);
  } catch (error) {
    if (error instanceof TimelineSnapshotError && error.code === "TIMELINE_SNAPSHOT_INVALID") {
      throw invalidSnapshot(error.data.issues?.map(issue => ({ ...issue, path: `timelines[${key}].${issue.path}` })));
    }
    throw error;
  }
}
