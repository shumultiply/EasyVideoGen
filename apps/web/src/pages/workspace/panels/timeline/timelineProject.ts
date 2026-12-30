import axios from "axios";
import {
  TimelineValidationError,
  canvasTimelineDocumentPath,
  canvasTimelineKey,
  createEmptyTimeline as createSharedEmptyTimeline,
  deserializeTimeline,
  emptyCanvasTimelineDocument,
  normalizeCanvasPath,
  normalizeTimeline,
  readCanvasTimelineDocument,
  serializeCanvasTimelineDocument,
  migrateTimeline,
  validateTimeline,
  type CanvasTimelineDocument,
  type Timeline,
  type TimelineIssue,
} from "@easyvideogen/node-shared/timeline";
import { translate } from "@easyvideogen/i18n/vue";
import type useWorkspaceFiles from "@/lib/workspaceFiles";

type Files = ReturnType<typeof useWorkspaceFiles>;

/** 旧版项目级快照；只作为“未归属素材”的只读恢复来源，保持原文件不动。 */
export const timelineProjectDirectory = "timeline";
export const timelineProjectPath = `${timelineProjectDirectory}/project.json`;
export { canvasTimelineDocumentPath };

export type TimelineReadStatus = "loaded" | "missing" | "recovered";

export interface TimelineReadResult {
  timeline: Timeline;
  status: TimelineReadStatus;
  issues: TimelineIssue[];
  revision: string;
  /** true 表示快照版本/结构不兼容，已只读打开；调用方禁止写回原文件。 */
  readOnly?: boolean;
}

/** 旧工程迁移审计：首次写回前必须备份原文件，并告知哪些正文被截断。 */
export interface TimelineMigrationNotice {
  migratedFrom: number;
  lossy: { clipId?: string; field: "text"; originalLength: number; keptLength: number }[];
  /** 迁移时读到的整份文档 revision，用于说明备份对应哪一份原文。 */
  sourceRevision: string;
  /** 迁移前的原始文件文本；只在内存里用于写回前备份，不进入时间轴。 */
  originalText: string;
  /** 第一次写回前生成的原文备份路径；备份成功后才出现。 */
  backupPath?: string;
}

export interface CanvasTimelineReadResult extends TimelineReadResult {
  /** 当前画布所属的整份多画布文档；保存时用于保留其他画布条目。 */
  document: CanvasTimelineDocument;
  /** 旧版文档发生了迁移；宿主保存前先备份原文。 */
  migration?: TimelineMigrationNotice;
  /**
   * ACT: 整份时间轴文档不存在（ENOENT），不是“文档存在但没有该画布条目”。
   * 缺失时保存必须排他新建；文件存在但无条目时 revision 是整份文档真实哈希，保存要在原文档上 CAS 追加。
   */
  absent: boolean;
}

/**
 * 空时间轴同样走契约校验，轨道与片段操作见 timelineOps.ts。
 * id 固定为 timeline，表示每条画布时间轴的主时间轴。
 */
export function createEmptyTimeline(name = translate("主时间轴")): Timeline {
  return createSharedEmptyTimeline(name);
}

function timelineFromValue(value: unknown): {
  timeline: Timeline;
  migration?: { migratedFrom: number; lossy: TimelineMigrationNotice["lossy"] };
} {
  const migration = migrateTimeline(value);
  if (migration.readOnly) {
    const validated = validateTimeline(migration.value);
    throw new TimelineValidationError(validated.issues);
  }
  const timeline = deserializeTimeline(JSON.stringify(migration.value));
  const validated = validateTimeline(timeline);
  if (!validated.ok) throw new TimelineValidationError(validated.issues);
  return {
    timeline: validated.timeline!,
    ...(migration.migratedFrom !== undefined
      ? { migration: { migratedFrom: migration.migratedFrom, lossy: migration.lossy ?? [] } }
      : {}),
  };
}

function invalidIssue(message: string, code: TimelineIssue["code"] = "invalid_json"): TimelineIssue {
  return { path: "$", code, message };
}

/**
 * 读取旧版工作区快照：deserializeTimeline 已做版本/结构/时间不变量校验，
 * 再调用一次 validateTimeline 保证适配器返回的一定是当前契约认可的 Timeline。
 * 文件不存在是正常空态；文件损坏时保留问题列表并回退空时间轴，不阻断面板。
 */
export async function readTimelineProject(files: Files, signal?: AbortSignal): Promise<TimelineReadResult> {
  let snapshot: Awaited<ReturnType<Files["readTextSnapshot"]>>;
  try {
    snapshot = await files.readTextSnapshot(timelineProjectPath, { signal });
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 404) {
      return { timeline: createEmptyTimeline(), status: "missing", issues: [], revision: "" };
    }
    throw error;
  }
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(snapshot.text);
    } catch (error) {
      throw new TimelineValidationError([invalidIssue(error instanceof Error ? error.message : "JSON 解析失败")]);
    }
    return { timeline: timelineFromValue(parsed).timeline, status: "loaded", issues: [], revision: snapshot.revision };
  } catch (error) {
    if (error instanceof TimelineValidationError) {
      return { timeline: createEmptyTimeline(), status: "recovered", issues: [...error.issues], revision: snapshot.revision, readOnly: true };
    }
    throw error;
  }
}

/**
 * 读取当前画布的时间轴条目。
 * 文档不存在/条目不存在都返回空轴；文档或条目损坏时只读回退，不覆盖原文件。
 */
export async function readCanvasTimelineProject(files: Files, canvasPath: string, signal?: AbortSignal): Promise<CanvasTimelineReadResult> {
  let snapshot: Awaited<ReturnType<Files["readTextSnapshot"]>>;
  try {
    snapshot = await files.readTextSnapshot(canvasTimelineDocumentPath, { signal });
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 404) {
      return { timeline: createEmptyTimeline(), status: "missing", issues: [], revision: "", document: emptyCanvasTimelineDocument(), absent: true };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot.text);
  } catch (error) {
    return {
      timeline: createEmptyTimeline(), status: "recovered", issues: [invalidIssue(error instanceof Error ? error.message : "JSON 解析失败")],
      revision: snapshot.revision, readOnly: true, document: emptyCanvasTimelineDocument(), absent: false,
    };
  }
  const document = readCanvasTimelineDocument(parsed);
  if (!document) {
    return {
      timeline: createEmptyTimeline(), status: "recovered", issues: [invalidIssue("时间轴画布归属文件格式无效", "invalid_version")],
      revision: snapshot.revision, readOnly: true, document: emptyCanvasTimelineDocument(), absent: false,
    };
  }
  const key = canvasTimelineKey(document, canvasPath);
  if (!key) return { timeline: createEmptyTimeline(), status: "missing", issues: [], revision: snapshot.revision, document, absent: false };
  try {
    const parsedTimeline = timelineFromValue(document.timelines[key]);
    return {
      timeline: parsedTimeline.timeline,
      status: "loaded",
      issues: [],
      revision: snapshot.revision,
      document,
      absent: false,
      // ACT: 2→3 只是新增可选字段、不丢内容；只有真正发生旧格式迁移或截断时才提示备份。
      ...(parsedTimeline.migration && (parsedTimeline.migration.migratedFrom < 2 || parsedTimeline.migration.lossy.length > 0)
        ? { migration: { ...parsedTimeline.migration, sourceRevision: snapshot.revision, originalText: snapshot.text } }
        : {}),
    };
  } catch (error) {
    if (error instanceof TimelineValidationError) {
      return {
        timeline: createEmptyTimeline(), status: "recovered", revision: snapshot.revision, readOnly: true, document, absent: false,
        issues: error.issues.map(issue => ({ ...issue, path: `timelines[${key}].${issue.path}` })),
      };
    }
    throw error;
  }
}

/**
 * 保存当前画布条目，保留文档中其他画布的原始条目。
 * 返回归一化后的 Timeline 与更新后的文档，调用方用它替换内存状态。
 * ACT: 整条保存链只做一次整轴规范化（含契约校验）和一次文档序列化；旧实现
 * validate → serializeTimeline → JSON.parse → deserializeTimeline 会对同一份数据重复校验和解析。
 */
export async function writeCanvasTimelineProject(
  files: Files,
  document: CanvasTimelineDocument,
  canvasPath: string,
  timeline: Timeline,
  expectedRevision: string,
  authority?: import("@/lib/workspaceFiles").WorkspaceWriteAuthority,
): Promise<{ timeline: Timeline; revision: string; document: CanvasTimelineDocument }> {
  const normalized = normalizeTimeline(timeline);
  const key = canvasTimelineKey(document, canvasPath) ?? normalizeCanvasPath(canvasPath);
  if (!key) throw new Error("画布路径为空，无法保存时间轴");
  const nextDocument: CanvasTimelineDocument = {
    ...document,
    timelines: { ...document.timelines, [key]: normalized },
  };
  await ensureTimelineDirectory(files);
  const revision = await files.writeTextSnapshot(canvasTimelineDocumentPath, serializeCanvasTimelineDocument(nextDocument), {
    revision: expectedRevision,
    encoding: "utf-8",
  }, authority);
  return { timeline: normalized, revision, document: nextDocument };
}

/**
 * 第一次写回迁移后的旧工程前，把原文备份到时间轴目录。
 * 备份用排他新建，避免覆盖已有备份；失败时由调用方放弃写回，不能只留下迁移后的内容。
 */
export async function writeTimelineMigrationBackup(files: Files, notice: TimelineMigrationNotice, now = Date.now()): Promise<string> {
  await ensureTimelineDirectory(files);
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  for (let attempt = 0; attempt < 3; attempt++) {
    const backupPath = `timeline/canvases.backup-${stamp}${attempt ? `-${attempt}` : ""}.json`;
    try {
      await files.write(backupPath, notice.originalText, true);
      return backupPath;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (status === 409 && attempt < 2) continue;
      throw Object.assign(new Error(`旧版时间轴备份失败，本次未写回新版工程：${error instanceof Error ? error.message : String(error)}`), {
        code: "BRIDGE_WRITE_REJECTED",
      });
    }
  }
  throw new Error("旧版时间轴备份失败，本次未写回新版工程");
}

/** 目录已存在时 mkdir 返回 EEXIST；其余错误照常抛出，不能假定 list 的 404 一定代表目录缺失。 */
export async function ensureTimelineDirectory(files: Pick<Files, "mkdir">) {
  try {
    await files.mkdir(timelineProjectDirectory);
  } catch (error) {
    if (!axios.isAxiosError<{ data?: { code?: string } }>(error) || error.response?.status !== 409 || error.response.data?.data?.code !== "EEXIST") throw error;
  }
}

type CanvasPathMapping = { from: string; to: string };

async function readDocumentForUpdate(files: Files, signal?: AbortSignal) {
  let snapshot: Awaited<ReturnType<Files["readTextSnapshot"]>>;
  try {
    snapshot = await files.readTextSnapshot(canvasTimelineDocumentPath, { signal });
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 404) return undefined;
    throw error;
  }
  const document = readCanvasTimelineDocument(JSON.parse(snapshot.text));
  if (!document) throw new Error("时间轴画布归属文件格式无效，未自动修改；原文件保持不变");
  return { document, revision: snapshot.revision };
}

function replaceClipCanvasPaths(timeline: unknown, mappings: readonly CanvasPathMapping[]) {
  if (!timeline || typeof timeline !== "object") return false;
  const tracks = (timeline as { tracks?: unknown }).tracks;
  if (!Array.isArray(tracks)) return false;
  let changed = false;
  for (const track of tracks) {
    const clips = track && typeof track === "object" ? (track as { clips?: unknown }).clips : undefined;
    if (!Array.isArray(clips)) continue;
    for (const clip of clips) {
      const ref = clip && typeof clip === "object" ? (clip as { assetRef?: unknown }).assetRef : undefined;
      if (!ref || typeof ref !== "object") continue;
      const canvasPath = (ref as { canvasPath?: unknown }).canvasPath;
      if (typeof canvasPath !== "string" || !canvasPath) continue;
      const normalized = normalizeCanvasPath(canvasPath);
      // ACT: 路径精确匹配；折叠大小写会让 a.json 的片段被误迁到 A.json。
      const mapping = mappings.find(item => normalizeCanvasPath(item.from) === normalized);
      if (!mapping) continue;
      (ref as { canvasPath?: string }).canvasPath = normalizeCanvasPath(mapping.to);
      changed = true;
    }
  }
  return changed;
}

/**
 * 画布重命名/移动后同步归属键和片段来源路径；调用方已先落盘画布文件。
 * 时间轴文档不存在时无操作；格式损坏或并发冲突时抛错，由调用方保留旧条目并提示，不删除数据。
 */
export async function moveCanvasTimelineEntries(files: Files, mappings: readonly CanvasPathMapping[], signal?: AbortSignal): Promise<boolean> {
  if (!mappings.length) return false;
  const current = await readDocumentForUpdate(files, signal);
  if (!current) return false;
  let changed = false;
  const timelines = { ...current.document.timelines };
  for (const mapping of mappings) {
    const fromKey = canvasTimelineKey(current.document, mapping.from);
    if (!fromKey) continue;
    const value = timelines[fromKey]!;
    delete timelines[fromKey];
    timelines[normalizeCanvasPath(mapping.to)] = value;
    changed = true;
  }
  let refsChanged = false;
  for (const timeline of Object.values(timelines)) refsChanged = replaceClipCanvasPaths(timeline, mappings) || refsChanged;
  if (!changed && !refsChanged) return false;
  const document: CanvasTimelineDocument = { ...current.document, timelines };
  await files.writeTextSnapshot(canvasTimelineDocumentPath, serializeCanvasTimelineDocument(document), {
    revision: current.revision,
    encoding: "utf-8",
  });
  return true;
}

/** 画布删除后把时间轴移入 archived 键，保留数据但不再匹配任何现存画布。 */
export async function archiveCanvasTimelineEntries(files: Files, canvasPaths: readonly string[], signal?: AbortSignal): Promise<boolean> {
  if (!canvasPaths.length) return false;
  const stamp = Date.now();
  return moveCanvasTimelineEntries(files, canvasPaths.map(path => ({
    from: path,
    to: `archived/${stamp}/${normalizeCanvasPath(path)}`,
  })), signal);
}
