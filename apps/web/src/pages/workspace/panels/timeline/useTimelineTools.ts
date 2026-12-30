import axios from "axios";
import {
  canvasTimelineKey, createTimelinePreview, diffTimeline, normalizeCanvasPath, normalizeTimeline, serializeCanvasTimelineDocument,
  timelineCandidateHash, timelineCommandDigest, timelineEditBatchLimit,
  type Timeline, type TimelineDiff, type TimelineTransactionReceipt,
} from "@easyvideogen/node-shared/timeline";
import type { TimelineContext, TimelineToolCall } from "@easyvideogen/tools-scaffold/runtime";
import { absentFileRevision, isTimelineReadOperation, type BridgeWriteDisposition } from "@easyvideogen/node-shared/agentBridgeProtocol";
import { useTimelineStore } from "@/stores/timeline";
import { useWorkspaceStore } from "@/stores/workspace";
import useWorkspaceFiles, { type WorkspaceWriteAuthority } from "@/lib/workspaceFiles";
import { canvasTimelineDocumentPath, ensureTimelineDirectory, readCanvasTimelineProject, writeTimelineMigrationBackup } from "./timelineProject";
import {
  applyTimelineCommand, planTimelineEdits, previewResultFromPlan, previewTimelineEdits, type TimelineEditCommand, type TimelineEditResult,
} from "./timelineCommands";

type BridgeTimelineCall = TimelineToolCall & {
  expectedRevision?: unknown;
  documentPath?: unknown;
  sessionFile?: unknown;
  rootSessionFile?: unknown;
  runId?: unknown;
  /** 宿主下发的稳定窗口租约：同一执行窗口内跨请求不变，换窗口后才变化。 */
  windowLease?: unknown;
};

/** 预览主体：绑定可信工作区、会话、窗口租约与当前草稿窗口，不随单次 opId/执行代次变化。 */
function previewPrincipalKey(directory: string, sessionFile: string | undefined, windowLease: string | undefined, draftWindow: string) {
  return JSON.stringify([directory, sessionFile ?? "", windowLease ?? "", draftWindow]);
}

/** ACT: 桥接身份/基线校验在落盘前拒绝；回执行按“未执行”上报，服务端可重新授予执行权。 */
function bridgeWriteRejected(message: string) {
  return Object.assign(new Error(message), { code: "BRIDGE_WRITE_REJECTED" });
}

/** ACT: 写请求已发出但连接中断/服务端未确认落盘，不能登记成“未执行”，交给服务端待核对。 */
function bridgeWriteUnknown(message: string) {
  return Object.assign(new Error(message), { code: "BRIDGE_WRITE_UNKNOWN" });
}

/** ACT: 旧事件缺画布/操作身份时明确拒绝，不能猜目标或退化为普通保存链；回执行按“未执行”上报。 */
function bridgeIdentityMissing(message: string) {
  return Object.assign(new Error(message), { code: "BRIDGE_IDENTITY_MISSING" });
}

/** 预览版本冲突：Agent 应重新读取并预览，而不是把旧计划套到新草稿上。 */
function previewConflict(message: string, code: string) {
  return Object.assign(new Error(message), { code: "TIMELINE_PREVIEW_CONFLICT", data: { code: "TIMELINE_PREVIEW_CONFLICT", reason: code } });
}

/** 本次写接口返回的 revision；回执必须用它，禁止保存后重新读取整份时间轴哈希。 */
const bridgeWriteRevisions = new Map<string, string>();

function rememberTimelineWriteRevision(opId: string, revision: string) {
  if (!opId || !revision) return;
  if (bridgeWriteRevisions.size >= 200) {
    const oldest = bridgeWriteRevisions.keys().next().value;
    if (oldest !== undefined) bridgeWriteRevisions.delete(oldest);
  }
  bridgeWriteRevisions.set(opId, revision);
}

/** 取出并消费本次落盘 revision；同一 opId 的回执只读取一次本进程内的写结果。 */
export function takeTimelineWriteRevision(opId: string | undefined): string | undefined {
  if (!opId) return undefined;
  const revision = bridgeWriteRevisions.get(opId);
  if (revision !== undefined) bridgeWriteRevisions.delete(opId);
  return revision;
}

/**
 * 后台画布（当前面板未打开该画布）的暂存预览。
 * 没有 Store 草稿可绑定，就用读取到的整份文档 revision 作为基线：写盘前版本变了同样拒绝。
 */
interface BackgroundPreview {
  id: string;
  canvasPath: string;
  documentRevision: string;
  draftSessionId: string;
  principal: string;
  candidateHash: string;
  next: Timeline;
  diff: TimelineDiff;
  commands: TimelineEditCommand[];
  commandDigest: string;
  results: TimelineEditResult[];
  createdAt: number;
}

const backgroundPreviews = new Map<string, BackgroundPreview>();
const backgroundPreviewTtlMs = 5 * 60 * 1000;
// ACT: 后台画布没有 Store 草稿，用本 Web 客户端的一份会话标识代表“这个窗口的草稿”。
const backgroundDraftSessionId = crypto.randomUUID();

function stageBackgroundPreview(input: {
  canvasPath: string;
  documentRevision: string;
  principal: string;
  candidateHash?: string;
  next: Timeline;
  diff: TimelineDiff;
  commands: TimelineEditCommand[];
  results: TimelineEditResult[];
}): string {
  const now = Date.now();
  for (const [id, preview] of backgroundPreviews) if (now - preview.createdAt > backgroundPreviewTtlMs) backgroundPreviews.delete(id);
  const id = `preview-${crypto.randomUUID()}`;
  const commands = input.commands.map(command => ({ name: command.name, args: command.args }));
  backgroundPreviews.set(id, {
    id,
    canvasPath: input.canvasPath,
    documentRevision: input.documentRevision,
    draftSessionId: backgroundDraftSessionId,
    principal: input.principal,
    candidateHash: input.candidateHash ?? timelineCandidateHash(input.next),
    next: input.next,
    diff: input.diff,
    commands,
    commandDigest: timelineCommandDigest(commands),
    results: input.results,
    createdAt: now,
  });
  return id;
}

function takeBackgroundPreview(
  previewId: string,
  canvasPath: string,
  documentRevision: string,
  approval?: { principal?: string; candidateHash?: string },
) {
  const preview = backgroundPreviews.get(previewId);
  if (!preview) throw previewConflict("预览不存在或已提交过，请重新预览后再提交", "missing");
  if (preview.canvasPath !== canvasPath) throw previewConflict("预览对应的画布已经切换，请重新预览后再提交", "canvas-mismatch");
  if (preview.draftSessionId !== backgroundDraftSessionId) throw previewConflict("预览来自另一个窗口的草稿，请在本窗口重新预览后再提交", "draft-session-mismatch");
  // ACT: 批准绑定操作者与候选散列；换操作者或换候选结果都必须重新预览。
  if (preview.principal && approval?.principal !== undefined && preview.principal !== approval.principal) {
    throw previewConflict("预览来自另一个操作者，请在本窗口重新预览后再提交", "principal-mismatch");
  }
  if (preview.candidateHash && approval?.candidateHash !== undefined && preview.candidateHash !== approval.candidateHash) {
    throw previewConflict("提交结果与预览结果不一致，请重新预览后再提交", "candidate-changed");
  }
  if (Date.now() - preview.createdAt > backgroundPreviewTtlMs) throw previewConflict("预览已过期，请重新预览后再提交", "expired");
  if (preview.documentRevision !== documentRevision) throw previewConflict("时间轴文档在预览后已变化，旧预览不再适用；请重新读取并预览后再提交", "draft-changed");
  backgroundPreviews.delete(previewId);
  return preview;
}

/**
 * ACT: 只有明确发生在写盘前的 4xx 拒绝才是 notExecuted；请求已发出但无响应或 5xx 是待核对。
 * 写入口（workspaces/files/write）的所有 4xx 都在真正写盘前返回，因此可安全登记未执行。
 */
function classifyTimelineWriteError(error: unknown): Error {
  const code = (error as { code?: string } | undefined)?.code;
  if (code === "BRIDGE_WRITE_REJECTED" || code === "BRIDGE_WRITE_UNKNOWN" || code === "BRIDGE_IDENTITY_MISSING") return error as Error;
  if (axios.isAxiosError(error)) {
    const message = (error.response?.data as { message?: string } | undefined)?.message;
    if (!error.response) {
      return bridgeWriteUnknown("时间轴写请求已发出但连接中断，无法确认是否落盘；已进入待核对，请重新读取核对，不要自动重放");
    }
    if (error.response.status >= 500) {
      return bridgeWriteUnknown(message || "时间轴写请求已发出但服务端未确认落盘；已进入待核对，请重新读取核对");
    }
    return bridgeWriteRejected(message || "时间轴保存被服务端拒绝，本次未落盘");
  }
  // 落盘前的本地校验（只读、版本比较、结构不合法）不产生副作用。
  return bridgeWriteRejected(error instanceof Error ? error.message : String(error));
}

/** 从桥接事件取一次性写身份；调用前已保证写操作带齐身份。 */
function timelineWriteAuthority(call: BridgeTimelineCall): WorkspaceWriteAuthority | undefined {
  const opId = typeof call.opId === "string" ? call.opId : "";
  const executorGeneration = typeof call.executorGeneration === "number" ? call.executorGeneration : undefined;
  if (!opId || executorGeneration === undefined) return undefined;
  return { opId, executorGeneration, kind: "timeline", ...(typeof call.sessionFile === "string" && call.sessionFile ? { sessionFile: call.sessionFile } : {}) };
}

/** 预览/批量参数统一成编辑列表；单条命令是批量长度为 1 的特例。 */
function commandList(args: Record<string, unknown>): TimelineEditCommand[] {
  const edits = args.edits;
  if (Array.isArray(edits)) {
    return edits.map(edit => {
      const item = edit as { name?: unknown; args?: unknown };
      if (typeof item.name !== "string" || !item.name) throw new Error("批量编辑缺少命令名");
      const commandArgs = item.args && typeof item.args === "object" && !Array.isArray(item.args) ? item.args as Record<string, unknown> : {};
      return { name: item.name, args: commandArgs };
    });
  }
  if (typeof args.name === "string" && args.name) {
    const commandArgs = args.args && typeof args.args === "object" && !Array.isArray(args.args) ? args.args as Record<string, unknown> : {};
    return [{ name: args.name, args: commandArgs }];
  }
  throw new Error("预览需要提供命令名 name 或 edits 数组");
}

/**
 * Agent 发起的时间轴保存：走工作区文件写入口并携带桥接身份（opId/代次/基线/主体），
 * 由服务端在同一把文件锁内复核账本、目标与基线后 CAS 写盘；冲突 409 零落盘。
 * 只用于后台画布（当前面板画布仍由时间轴 Store 的保存链负责）。
 */
async function writeApprovedCanvasTimeline(
  directory: string,
  canvasPath: string,
  request: BridgeTimelineCall,
  timeline: Timeline,
): Promise<string> {
  const opId = typeof request.opId === "string" ? request.opId : "";
  const executorGeneration = typeof request.executorGeneration === "number" ? request.executorGeneration : undefined;
  if (!opId || executorGeneration === undefined) throw bridgeWriteRejected("缺桥接操作身份，未保存时间轴");
  const files = useWorkspaceFiles(directory);
  const project = await readCanvasTimelineProject(files, canvasPath);
  if (project.readOnly) throw bridgeWriteRejected("目标画布的时间轴文件版本与当前契约不兼容，已只读打开，不能修改");
  // ACT: 旧版本条目首次写回前同样备份原文；后台画布没有面板提示，备份失败必须拒绝本次写，不能静默截断。
  if (project.migration) {
    try {
      await writeTimelineMigrationBackup(files, project.migration);
    } catch (error) {
      throw bridgeWriteRejected(error instanceof Error ? error.message : "旧版时间轴备份失败，本次保存未落盘");
    }
  }
  const normalized = normalizeTimeline(timeline);
  const key = canvasTimelineKey(project.document, canvasPath) ?? normalizeCanvasPath(canvasPath);
  if (!key) throw bridgeWriteRejected("画布路径为空，无法保存时间轴");
  const nextDocument = { ...project.document, timelines: { ...project.document.timelines, [key]: normalized } };
  await ensureTimelineDirectory(files);
  // ACT: 下发基线为“(absent)”表示文档当时不存在，只能排他新建；其余用冻结基线做 CAS。
  // ACT: 读取端区分“整份文档不存在”与“文档存在但没有该画布条目”：前者 absent，后者项目带整份文档 revision。
  const baseRevision = typeof request.expectedRevision === "string" ? request.expectedRevision : "";
  const expectsAbsent = baseRevision === absentFileRevision || (!baseRevision && project.absent);
  // 下发基线是一份已存在的文档、但磁盘上整份文档已不存在时不能改写成排他新建（那是另一笔不同意图的新建）。
  if (!expectsAbsent && baseRevision && project.absent) throw bridgeWriteRejected("时间轴文档已不存在，本次保存未落盘；请重新读取后再试");
  if (!expectsAbsent && baseRevision && project.revision && baseRevision !== project.revision) {
    throw bridgeWriteRejected("时间轴文档在下发后已变化，本次保存未落盘；请重新读取后再试");
  }
  try {
    // ACT: 统一走 useWorkspaceFiles 写入口；使用写接口本次返回的 revision 作为回执证据。
    return await files.writeTextSnapshot(canvasTimelineDocumentPath, serializeCanvasTimelineDocument(nextDocument), {
      revision: expectsAbsent ? "" : baseRevision || project.revision,
      encoding: "utf-8",
    }, {
      opId, executorGeneration, kind: "timeline",
      ...(typeof request.sessionFile === "string" && request.sessionFile ? { sessionFile: request.sessionFile } : {}),
    });
  } catch (error) {
    throw classifyTimelineWriteError(error);
  }
}

/**
 * Agent 视图/建议的桥接参数来自服务端；这里只接受明确结构，
 * 避免把任意对象原样写进面板 Store。非法参数直接拒绝并给出可读原因。
 */
function readStringIdList(value: unknown, label: string, limit: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label}必须是字符串数组`);
  if (value.length > limit) throw new Error(`${label}最多 ${limit} 项`);
  const ids = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error(`${label}包含无效标识`);
    ids.add(item.trim());
  }
  return [...ids];
}

function readFocusRange(value: unknown): { startTicks: number; endTicks: number } | undefined {
  if (value === undefined) return undefined;
  const record = typeof value === "object" && value ? value as { startTicks?: unknown; endTicks?: unknown } : undefined;
  const startTicks = Number(record?.startTicks);
  const endTicks = Number(record?.endTicks);
  if (!Number.isFinite(startTicks) || !Number.isFinite(endTicks) || startTicks < 0 || endTicks <= startTicks) {
    throw new Error("Agent 视图的时间区间无效");
  }
  return { startTicks, endTicks };
}

/** Agent 视图可选播放头定位：只在面板收到新视图时移动播放头，不写盘、不改选择与草稿。 */
function readPlayheadTicks(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Agent 视图的播放头位置必须是非负整数 tick");
  }
  return value;
}

interface BridgeSuggestionEnvelope {
  suggestionId: string;
  title: string;
  summary?: string;
  commands: TimelineEditCommand[];
  warnings: string[];
}

function readSuggestionEnvelope(value: unknown): BridgeSuggestionEnvelope {
  const record = typeof value === "object" && value ? value as { id?: unknown; title?: unknown; summary?: unknown; commands?: unknown; warnings?: unknown } : undefined;
  const suggestionId = typeof record?.id === "string" ? record.id.trim() : "";
  if (!suggestionId || suggestionId.length > 128) throw new Error("建议缺少有效 id，未加入复核列表");
  const commands = commandList({ edits: record?.commands });
  if (commands.length > timelineEditBatchLimit) throw new Error("建议命令过多，未加入复核列表");
  const title = typeof record?.title === "string" && record.title.trim() ? record.title.trim().slice(0, 200) : "时间轴修改建议";
  const summary = typeof record?.summary === "string" && record.summary.trim() ? record.summary.trim().slice(0, 2000) : undefined;
  const warnings = Array.isArray(record?.warnings)
    ? record.warnings.filter((item): item is string => typeof item === "string" && !!item.trim()).map(item => item.trim().slice(0, 500)).slice(0, 20)
    : [];
  return { suggestionId, title, ...(summary ? { summary } : {}), commands, warnings };
}

/** 差异摘要来自既有预览结果；结构不完整时按“接受时重新计算”处理，不阻断复核。 */
function readSuggestionDiff(value: unknown): TimelineDiff | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { changes?: unknown; durationDeltaTicks?: unknown; affectedClipIds?: unknown; affectedTrackIds?: unknown };
  if (!Array.isArray(record.changes)) return undefined;
  return {
    changes: record.changes as TimelineDiff["changes"],
    durationDeltaTicks: typeof record.durationDeltaTicks === "number" ? record.durationDeltaTicks : 0,
    affectedClipIds: Array.isArray(record.affectedClipIds) ? record.affectedClipIds.filter((id): id is string => typeof id === "string") : [],
    affectedTrackIds: Array.isArray(record.affectedTrackIds) ? record.affectedTrackIds.filter((id): id is string => typeof id === "string") : [],
  };
}

/** 导演产物入轨：只允许工作区内的视频文件，SHA-256 必须与真实字节一致。 */
export type DirectorArtifactInput = { path: string; mimeType: string; sha256: string; version?: string };

function directorArtifactError(message: string) {
  return Object.assign(new Error(message), { code: "TIMELINE_ARTIFACT_INVALID" });
}

type DirectorInsertTrustedCall = {
  sessionFile?: unknown;
  nodeId?: unknown;
  ownerEpoch?: unknown;
};

type DirectorInsertIdentity = { sessionFile: string; nodeId: string; epoch: number };

/**
 * 导演入轨的可信身份：只读取调用顶层的会话、节点与接管代次；工具参数（args）里的同名字段不参与。
 * ACT: 缺任一可信字段直接拒绝，避免工具自报身份冒领预览或重放。
 */
function directorInsertIdentity(call: DirectorInsertTrustedCall): DirectorInsertIdentity {
  const sessionFile = typeof call.sessionFile === "string" ? call.sessionFile : "";
  const nodeId = typeof call.nodeId === "string" ? call.nodeId : "";
  const epoch = typeof call.ownerEpoch === "number" && Number.isSafeInteger(call.ownerEpoch) && call.ownerEpoch >= 0 ? call.ownerEpoch : undefined;
  if (!sessionFile || !nodeId || epoch === undefined) {
    throw bridgeIdentityMissing("导演产物入轨缺少可信的会话、节点或接管代次，请刷新页面后重试");
  }
  return { sessionFile, nodeId, epoch };
}

/**
 * 预览/批准主体：项目目录、画布、草稿窗口与可信身份合成 principal。
 * ACT: 绑定当前草稿窗口，关闭重开换了窗口就不能继续用旧预览或旧批准。
 */
function directorInsertPrincipal(identity: DirectorInsertIdentity, directory: string, canvasPath: string, draftSessionId: string) {
  return `local-artifact-insert:${JSON.stringify([directory, canvasPath, draftSessionId, identity.sessionFile, identity.nodeId, identity.epoch])}`;
}

/**
 * 重放核对主体：项目目录、画布、会话、节点与接管代次。
 * ACT: 不含关闭重开后会变化的草稿窗口，重放同一票时核对是否仍是同一可信主体。
 */
function directorInsertSubject(identity: DirectorInsertIdentity, directory: string, canvasPath: string) {
  return JSON.stringify([directory, canvasPath, identity.sessionFile, identity.nodeId, identity.epoch]);
}

function readDirectorArtifactInput(value: unknown): DirectorArtifactInput {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const path = typeof record?.path === "string" ? record.path.trim() : "";
  const mimeType = typeof record?.mimeType === "string" ? record.mimeType.trim() : "";
  const sha256 = typeof record?.sha256 === "string" ? record.sha256.trim().toLowerCase() : "";
  if (!path || !mimeType || !/^[0-9a-f]{64}$/.test(sha256)) throw directorArtifactError("导演产物缺少有效的路径、媒体类型或 SHA-256，不能入轨");
  if (/^[\\/]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path) || path.replaceAll("\\", "/").split("/").includes("..")) {
    throw directorArtifactError("导演产物路径必须位于工作区内，不能是绝对路径或越界路径");
  }
  if (!mimeType.startsWith("video/")) throw directorArtifactError("只有视频产物可以插入时间轴视频轨");
  // ACT: 只有带明确不可变版本的产物才允许复用预览探测；版本缺失或不合法时始终重新整读核对。
  const version = typeof record?.version === "string" && record.version.trim() ? record.version.trim().slice(0, 200) : undefined;
  return { path, mimeType, sha256, ...(version ? { version } : {}) };
}

function timelineClipCount(timeline: Timeline) {
  return timeline.tracks.reduce((total, track) => total + track.clips.length, 0);
}

// ACT: 预览探测只按可信身份 + 同会话 + 不可变版本 + 散列复用；提交仍重新整读验字节，替换内容会被散列拒绝。
const verifiedDirectorArtifactPreviews = new Map<string, true>();
const maxVerifiedDirectorArtifactPreviews = 32;

function directorArtifactPreviewKey(input: {
  directory: string;
  canvasPath: string;
  draftSessionId: string;
  identity: DirectorInsertIdentity;
  artifact: DirectorArtifactInput;
}) {
  if (!input.artifact.version) return undefined;
  return JSON.stringify([
    input.directory,
    input.canvasPath,
    input.draftSessionId,
    input.identity.sessionFile,
    input.identity.nodeId,
    input.identity.epoch,
    input.artifact.path,
    input.artifact.sha256,
    input.artifact.version,
  ]);
}

function rememberDirectorArtifactPreview(key: string) {
  verifiedDirectorArtifactPreviews.set(key, true);
  while (verifiedDirectorArtifactPreviews.size > maxVerifiedDirectorArtifactPreviews) {
    const oldest = verifiedDirectorArtifactPreviews.keys().next().value;
    if (oldest === undefined) break;
    verifiedDirectorArtifactPreviews.delete(oldest);
  }
}

async function verifyDirectorArtifactFile(files: ReturnType<typeof useWorkspaceFiles>, artifact: DirectorArtifactInput) {
  let bytes: ArrayBuffer;
  try {
    bytes = await files.read(artifact.path);
  } catch {
    throw directorArtifactError("导演产物文件不可读，请确认产物仍在工作区后重试");
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (actual !== artifact.sha256) throw directorArtifactError("导演产物内容与登记散列不一致，已拒绝入轨");
}

/** 按真实 insertClip 命令规划入轨；片段 metadata 记录预览标识、产物散列与可信主体，重放与撤销据此核对。 */
function planDirectorArtifactInsert(timeline: Timeline, args: Record<string, unknown>, artifact: DirectorArtifactInput, previewId: string, subject: string) {
  const trackId = typeof args.trackId === "string" && args.trackId.trim() ? args.trackId.trim() : undefined;
  const durationTicks = args.durationTicks;
  if (typeof durationTicks !== "number" || !Number.isSafeInteger(durationTicks) || durationTicks <= 0) {
    throw directorArtifactError("入轨缺少有效的片段时间长度（durationTicks）");
  }
  if (args.startTicks !== undefined && (typeof args.startTicks !== "number" || !Number.isSafeInteger(args.startTicks) || args.startTicks < 0)) {
    throw directorArtifactError("入轨片段的 startTicks 必须是非负整数");
  }
  const targetTrack = trackId ? timeline.tracks.find(track => track.id === trackId) : timeline.tracks.find(track => track.kind === "video");
  if (trackId && !targetTrack) throw directorArtifactError("目标轨道不存在，不能入轨");
  const startTicks = typeof args.startTicks === "number" ? args.startTicks : targetTrack
    ? Math.max(0, ...targetTrack.clips.map(clip => clip.start.ticks + clip.duration.ticks))
    : 0;
  const command: TimelineEditCommand = {
    name: "insertClip",
    args: {
      ...(trackId ? { targetTrackId: trackId } : {}),
      trackKind: "video",
      assetRef: { assetId: artifact.path, kind: "video", path: artifact.path, mimeType: artifact.mimeType },
      name: artifact.path.split("/").at(-1) ?? artifact.path,
      startTicks,
      durationTicks,
      mode: "auto",
      allowNewTrack: true,
    },
  };
  const plan = planTimelineEdits(timeline, [command], timeline.timebase);
  const outcome = plan.results[0]?.outcome as { clipId?: unknown; trackId?: unknown } | undefined;
  const clipId = typeof outcome?.clipId === "string" ? outcome.clipId : plan.diff.affectedClipIds?.[0];
  const resolvedTrackId = typeof outcome?.trackId === "string" ? outcome.trackId : undefined;
  if (!clipId || !resolvedTrackId) throw directorArtifactError("入轨规划没有产出稳定的片段与轨道标识");
  const inserted = plan.timeline.tracks.flatMap(track => track.clips.map(clip => ({ track, clip }))).find(entry => entry.clip.id === clipId);
  if (!inserted) throw directorArtifactError("入轨规划结果缺少新片段");
  // ACT: 预览标识、产物散列与可信主体写进片段 metadata，关闭重开后重放核对身份、撤销定位同一片段。
  inserted.clip.metadata = {
    ...(inserted.clip.metadata ?? {}),
    insertPreviewId: previewId,
    insertArtifactSha256: artifact.sha256,
    insertSubject: subject,
  };
  return { plan, command, clipId, trackId: resolvedTrackId };
}

function findDirectorInsertedClip(timeline: Timeline, previewId: string, clipId?: string) {
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      const insertPreviewId = clip.metadata?.insertPreviewId;
      if (previewId && insertPreviewId === previewId) return { clip, trackId: track.id };
      if (!previewId && clipId && clip.id === clipId && typeof insertPreviewId === "string") return { clip, trackId: track.id };
    }
  }
  return undefined;
}

const recentDirectorInserts = new Map<string, { clipId: string; trackId: string; transactionId: string; revision: string }>();
function rememberDirectorInsert(previewId: string, record: { clipId: string; trackId: string; transactionId: string; revision: string }) {
  recentDirectorInserts.set(previewId, record);
  while (recentDirectorInserts.size > 20) {
    const oldest = recentDirectorInserts.keys().next().value;
    if (oldest === undefined) break;
    recentDirectorInserts.delete(oldest);
  }
}

/** 时间轴端口选项：工作台可要求导演入轨只在时间轴面板打开时受理，未打开时保留参数等待人工打开后重新预览。 */
export type TimelineToolsOptions = {
  requirePanelForDirectorInsert?: boolean;
};

type PendingDirectorInsertPreview = {
  directory: string;
  canvasPath: string;
  request: {
    name: "previewDirectorArtifactInsert";
    canvasPath: string;
    sessionFile?: unknown;
    nodeId?: unknown;
    ownerEpoch?: unknown;
    executorGeneration?: number;
    args: Record<string, unknown>;
  };
};

let pendingDirectorInsertPreview: PendingDirectorInsertPreview | undefined;
let pendingDirectorInsertReplay: Promise<{ replayed: boolean; previewId?: string; reason?: string }> | undefined;

function directorInsertUnavailable(message = "时间轴面板尚未打开，本次没有入轨；请人工打开目标时间轴，面板就绪后会按原画布重新预览，不会自动确认") {
  return Object.assign(new Error(message), { code: "DIRECTOR_INSERT_UNAVAILABLE", status: 409 });
}

/** ACT: 面板未打开时请求不能丢；原样保留可信身份与入轨参数，面板就绪后按原画布重新预览。 */
function retainPendingDirectorInsertPreview(directory: string, canvasPath: string, request: TimelineToolCall) {
  const source = request as TimelineToolCall & { sessionFile?: unknown; nodeId?: unknown; ownerEpoch?: unknown; executorGeneration?: unknown };
  pendingDirectorInsertPreview = {
    directory,
    canvasPath,
    request: {
      name: "previewDirectorArtifactInsert",
      canvasPath,
      ...(source.sessionFile !== undefined ? { sessionFile: source.sessionFile } : {}),
      ...(source.nodeId !== undefined ? { nodeId: source.nodeId } : {}),
      ...(source.ownerEpoch !== undefined ? { ownerEpoch: source.ownerEpoch } : {}),
      ...(typeof source.executorGeneration === "number" ? { executorGeneration: source.executorGeneration } : {}),
      args: { ...((request.args ?? {}) as Record<string, unknown>) },
    },
  };
  return pendingDirectorInsertPreview;
}

/** 时间轴写调用成功返回后的结算：可信 rePreview（确未写）按未执行并携带新预览；有落盘 revision 才按已执行。 */
export function classifyTimelineWriteSuccess(input: { result: unknown; resultRevision?: string }): { executed: boolean; disposition: BridgeWriteDisposition; notExecuted: boolean } {
  const result = input.result && typeof input.result === "object" ? input.result as { notExecuted?: unknown; rePreview?: unknown; previewId?: unknown } : undefined;
  const trustedRePreview = result?.notExecuted === true && result?.rePreview === true && typeof result?.previewId === "string" && input.resultRevision === undefined;
  if (trustedRePreview) return { executed: false, disposition: "notExecuted", notExecuted: true };
  if (input.resultRevision) return { executed: true, disposition: "executed", notExecuted: false };
  // 写调用成功返回却没有本次落盘 revision：结果不明，保持待核对，禁止自动重放。
  throw Object.assign(new Error("时间轴写没有返回本次 revision，无法确认是否落盘；已进入待核对，请重新读取核对"), { code: "TIMELINE_WRITE_RESULT_UNKNOWN" });
}

/**
 * 时间轴写调用失败后的结算：写前拒绝/4xx/参数错误确定未执行；无响应/5xx/结果不明保持待核对，
 * 由 Agent 读取核对，禁止自动重试。
 */
export function classifyTimelineWriteFailure(error: unknown): { executed: false; disposition: BridgeWriteDisposition } {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === "BRIDGE_WRITE_UNKNOWN" || code === "TIMELINE_WRITE_RESULT_UNKNOWN") return { executed: false, disposition: "reconcileRequired" };
  if (axios.isAxiosError(error)) {
    if (!error.response || error.response.status >= 500) return { executed: false, disposition: "reconcileRequired" };
    return { executed: false, disposition: "notExecuted" };
  }
  // 本地写前校验/只读/身份缺失等不产生副作用，按未执行上报，服务端可重新授予执行权。
  return { executed: false, disposition: "notExecuted" };
}

export function useTimelineTools(currentCanvasPath: () => string, options: TimelineToolsOptions = {}) {
  const timelineStore = useTimelineStore();
  const workspaceStore = useWorkspaceStore();
  return (): TimelineContext | undefined => {
    const directory = workspaceStore.project?.directory;
    if (!directory) return undefined;
    return {
      id: directory,
      canvasPath: currentCanvasPath(),
      async call(request, signal) {
        signal?.throwIfAborted();
        // ACT: 导演节点在本页面入轨走本机受权命令：不占桥接账本，但预览、真实写事务与落盘仍走同一时间轴写链。
        if (request.name === "previewDirectorArtifactInsert" || request.name === "commitDirectorArtifactInsert" || request.name === "undoDirectorArtifactInsert") {
          const localArgs = (request.args ?? {}) as Record<string, unknown>;
          const requestedCanvas = (request as TimelineToolCall & { canvasPath?: unknown }).canvasPath;
          const targetCanvas = typeof requestedCanvas === "string" && requestedCanvas ? requestedCanvas : currentCanvasPath();
          if (!targetCanvas) throw bridgeWriteRejected("请先打开画布");
          if (targetCanvas !== currentCanvasPath()) throw bridgeWriteRejected("目标画布不是当前时间轴面板画布，不能入轨");
          // ACT: 面板未打开时不自动打开、不自动确认；保留本次预览参数，人工打开目标时间轴后再按原画布重新预览。
          if (options.requirePanelForDirectorInsert && !timelineStore.panelVisible) {
            if (request.name === "previewDirectorArtifactInsert") retainPendingDirectorInsertPreview(directory, targetCanvas, request);
            throw directorInsertUnavailable();
          }
          await timelineStore.open(directory, targetCanvas, signal);
          signal?.throwIfAborted();
          const localFiles = useWorkspaceFiles(directory);
          if (request.name === "previewDirectorArtifactInsert") {
            const identity = directorInsertIdentity(request as unknown as DirectorInsertTrustedCall);
            const localPrincipal = directorInsertPrincipal(identity, directory, targetCanvas, timelineStore.draftSessionId);
            const subject = directorInsertSubject(identity, directory, targetCanvas);
            const artifact = readDirectorArtifactInput(localArgs.artifact);
            const previewProbeKey = directorArtifactPreviewKey({
              directory,
              canvasPath: targetCanvas,
              draftSessionId: timelineStore.draftSessionId,
              identity,
              artifact,
            });
            // ACT: 同会话已核验过同一不可变版本与散列时不再整读视频；版本不明或换代后仍重新读取。
            if (!previewProbeKey || !verifiedDirectorArtifactPreviews.has(previewProbeKey)) {
              await verifyDirectorArtifactFile(localFiles, artifact);
              if (previewProbeKey) rememberDirectorArtifactPreview(previewProbeKey);
            }
            const previewId = `preview-${crypto.randomUUID()}`;
            const planned = planDirectorArtifactInsert(timelineStore.timeline, localArgs, artifact, previewId, subject);
            const localGeneration = typeof request.executorGeneration === "number" ? request.executorGeneration : undefined;
            const preview = createTimelinePreview({
              id: previewId,
              canvasPath: targetCanvas,
              principal: localPrincipal,
              candidateHash: timelineCandidateHash(planned.plan.timeline),
              draftSessionId: timelineStore.draftSessionId,
              baseDraftRevision: timelineStore.draftRevision,
              commandDigest: timelineCommandDigest([planned.command]),
              ...(localGeneration !== undefined ? { executor: { generation: localGeneration } } : {}),
              before: timelineStore.timeline,
              next: planned.plan.timeline,
              diff: planned.plan.diff,
              commands: [planned.command],
              results: planned.plan.results,
            });
            timelineStore.stagePreview(preview);
            return {
              previewed: true, previewId, previewHash: preview.candidateHash, baseDraftRevision: timelineStore.draftRevision,
              canvasPath: targetCanvas, clipId: planned.clipId, trackId: planned.trackId, diff: planned.plan.diff, artifact,
              clipCount: timelineClipCount(timelineStore.timeline),
            };
          }
          if (request.name === "commitDirectorArtifactInsert") {
            const previewId = typeof localArgs.previewId === "string" ? localArgs.previewId.trim() : "";
            if (!previewId) throw previewConflict("提交缺少预览标识，请重新预览后再提交", "missing");
            const identity = directorInsertIdentity(request as unknown as DirectorInsertTrustedCall);
            const localPrincipal = directorInsertPrincipal(identity, directory, targetCanvas, timelineStore.draftSessionId);
            const subject = directorInsertSubject(identity, directory, targetCanvas);
            // ACT: 重放（含关闭重开后）：已有该 previewId 的插入先核对可信主体与产物身份，匹配才 0 新增、0 写盘返回原片段。
            const already = findDirectorInsertedClip(timelineStore.timeline, previewId);
            if (already) {
              const storedSubject = typeof already.clip.metadata?.insertSubject === "string" ? already.clip.metadata.insertSubject : "";
              if (!storedSubject || storedSubject !== subject) {
                throw previewConflict("重放的会话、节点或接管代次与已入轨片段不一致，已拒绝入轨；请用原主体重试", "principal-mismatch");
              }
              const storedPath = (already.clip.assetRef as { assetId?: unknown }).assetId;
              const storedSha = typeof already.clip.metadata?.insertArtifactSha256 === "string" ? already.clip.metadata.insertArtifactSha256 : "";
              if (localArgs.artifact !== undefined) {
                const replayArtifact = readDirectorArtifactInput(localArgs.artifact);
                if (storedPath !== replayArtifact.path || storedSha !== replayArtifact.sha256) {
                  throw directorArtifactError("重放的产物路径或散列与已入轨片段不一致，已拒绝入轨；请核对产物后再试");
                }
                await verifyDirectorArtifactFile(localFiles, replayArtifact);
              }
              const recent = recentDirectorInserts.get(previewId);
              return {
                inserted: false, replayed: true, previewId, clipId: already.clip.id, trackId: already.trackId,
                ...(recent?.transactionId ? { transactionId: recent.transactionId } : {}),
                revision: timelineStore.documentRevision?.() ?? "",
                clipCount: timelineClipCount(timelineStore.timeline),
              };
            }
            const artifact = localArgs.artifact !== undefined ? readDirectorArtifactInput(localArgs.artifact) : undefined;
            if (artifact) await verifyDirectorArtifactFile(localFiles, artifact);
            const previewHashValue = typeof localArgs.previewHash === "string" && localArgs.previewHash ? localArgs.previewHash : undefined;
            const localGeneration = typeof request.executorGeneration === "number" ? request.executorGeneration : undefined;
            // ACT: 导演入轨提交必须携带单独的人工批准记录；未批准或核对不符时不消耗预览票。
            const taken = timelineStore.takeApprovedStagedPreview(
              previewId,
              targetCanvas,
              localGeneration !== undefined ? { generation: localGeneration } : undefined,
              {
                principal: localPrincipal,
                ...(previewHashValue ? { candidateHash: previewHashValue } : {}),
                ...(localGeneration !== undefined ? { generation: localGeneration } : {}),
              },
            );
            if (!taken.ok) throw previewConflict(taken.message, taken.code);
            const inserted = findDirectorInsertedClip(taken.preview.next, previewId);
            if (!inserted || taken.preview.commands[0]?.name !== "insertClip") throw previewConflict("预览内容不是导演产物入轨，请重新预览后再提交", "draft-changed");
            if (artifact) {
              const previewedPath = (inserted.clip.assetRef as { assetId?: unknown }).assetId;
              if (previewedPath !== artifact.path || inserted.clip.metadata?.insertArtifactSha256 !== artifact.sha256) {
                throw directorArtifactError("提交的产物与预览时核验的产物不一致，请重新预览后再提交");
              }
            }
            const before = timelineStore.timeline;
            let applied: { revision: string; receipt: TimelineTransactionReceipt };
            try {
              applied = await timelineStore.apply(taken.preview.next);
            } catch (error) {
              // ACT: 失败不增计数：确定未落盘或冲突时把内存草稿还原到提交前；结果不明保留现场并保持待核对。
              if (!timelineStore.reconcileRequired && timelineStore.timeline !== before) {
                const beforeIndex = timelineStore.history.findIndex(snapshot => snapshot === before);
                if (beforeIndex >= 0) timelineStore.applyHistory(beforeIndex);
              }
              throw error;
            }
            const record = { clipId: inserted.clip.id, trackId: inserted.trackId, transactionId: applied.receipt.transactionId, revision: applied.revision };
            rememberDirectorInsert(previewId, record);
            return {
              inserted: true, previewId, clipId: record.clipId, trackId: record.trackId,
              transactionId: record.transactionId, revision: record.revision, receipt: applied.receipt,
              clipCount: timelineClipCount(timelineStore.timeline),
            };
          }
          // undoDirectorArtifactInsert：优先当前会话事务撤销；关闭重开历史已清时按片段 metadata 走真实移除事务。
          const previewId = typeof localArgs.previewId === "string" ? localArgs.previewId.trim() : "";
          const transactionId = typeof localArgs.transactionId === "string" ? localArgs.transactionId.trim() : "";
          const clipIdArg = typeof localArgs.clipId === "string" ? localArgs.clipId.trim() : "";
          const recent = previewId ? recentDirectorInserts.get(previewId) : undefined;
          // ACT: 生产命令带受信会话/节点/接管代次时，撤销只能移除同一主体入轨的片段；旧调用缺身份时保持原有按标识定位。
          const undoSource = request as TimelineToolCall & { sessionFile?: unknown; nodeId?: unknown; ownerEpoch?: unknown };
          const undoIdentity = undoSource.sessionFile !== undefined || undoSource.nodeId !== undefined || undoSource.ownerEpoch !== undefined
            ? directorInsertIdentity(undoSource)
            : undefined;
          const located = findDirectorInsertedClip(timelineStore.timeline, previewId, clipIdArg || recent?.clipId || "");
          if (undoIdentity && located) {
            const expectedSubject = directorInsertSubject(undoIdentity, directory, targetCanvas);
            const storedSubject = typeof located.clip.metadata?.insertSubject === "string" ? located.clip.metadata.insertSubject : "";
            if (storedSubject !== expectedSubject) {
              throw previewConflict("撤销请求的会话、节点或接管代次与已入轨片段不一致，已拒绝撤销；请用原主体重试", "principal-mismatch");
            }
          }
          if (transactionId) {
            try {
              const undone = await timelineStore.undoOwnTransaction(transactionId);
              return { undone: true, transactionId: undone.receipt.transactionId, revision: undone.revision, clipCount: timelineClipCount(timelineStore.timeline) };
            } catch (error) {
              const code = (error as { code?: string } | undefined)?.code;
              if (code !== "TIMELINE_TRANSACTION_CONFLICT" && code !== "TIMELINE_HISTORY_EMPTY") throw error;
            }
          }
          if (!located) {
            return {
              undone: false, replayed: true, ...(transactionId ? { transactionId } : {}),
              revision: timelineStore.documentRevision?.() ?? "",
              clipCount: timelineClipCount(timelineStore.timeline),
            };
          }
          const removePlan = planTimelineEdits(timelineStore.timeline, [{ name: "removeClip", args: { clipId: located.clip.id } }], timelineStore.timeline.timebase);
          const removed = await timelineStore.apply(removePlan.timeline);
          recentDirectorInserts.delete(previewId);
          return { undone: true, transactionId: removed.receipt.transactionId, revision: removed.revision, clipCount: timelineClipCount(timelineStore.timeline) };
        }
        // ACT: 服务端下发调用时已绑定画布；旧事件缺画布身份时不能改用当前面板画布，明确拒绝交给服务端重授执行权。
        const requested = (request as TimelineToolCall & { canvasPath?: unknown }).canvasPath;
        const canvasPath = typeof requested === "string" ? requested : "";
        if (!canvasPath) throw bridgeIdentityMissing("时间轴调用缺少目标画布，请刷新页面后重试");
        const bridgeCall = request as BridgeTimelineCall;
        const read = isTimelineReadOperation(request.name);
        // ACT: 写操作还必须带下发时的一次性操作身份与执行端代次；缺失时不得退化为普通保存链。读取仍只要求 canvasPath。
        if (!read && (!(typeof bridgeCall.opId === "string" && bridgeCall.opId) || typeof bridgeCall.executorGeneration !== "number")) {
          throw bridgeIdentityMissing("时间轴写调用缺少操作身份，请刷新页面后重试");
        }
        if (workspaceStore.project?.directory !== directory) throw bridgeWriteRejected("工作区已切换，本次时间轴操作已停止");
        const opId = typeof bridgeCall.opId === "string" ? bridgeCall.opId : "";
        // ACT: 只有目标画布就是当前画布时才走全局 Store。后台对其它画布的编辑如果也切 Store，
        // 面板会显示 B 的身份却渲染 A 的时间轴，用户下一次手动编辑就落到错误的画布。
        const useStore = canvasPath === currentCanvasPath();
        const files = useWorkspaceFiles(directory);
        const args = request.args ?? {};
        // ACT: 预览主体绑定可信工作区/会话/窗口租约与草稿窗口；两次 opId 各自经账本鉴权，不拿单次 opId/代次当跨请求身份。
        const sessionIdentity = typeof bridgeCall.sessionFile === "string" && bridgeCall.sessionFile ? bridgeCall.sessionFile : undefined;
        const windowLease = typeof bridgeCall.windowLease === "string" && bridgeCall.windowLease ? bridgeCall.windowLease : undefined;
        const storePreviewPrincipal = previewPrincipalKey(directory, sessionIdentity, windowLease, timelineStore.draftSessionId);
        const backgroundPreviewPrincipal = previewPrincipalKey(directory, sessionIdentity, windowLease, backgroundDraftSessionId);

        // ACT: Agent 视图层与建议复核都是面板瞬态操作：只改 Store 内存提示，不写盘、不推进草稿版本；
        // 目标画布不在当前面板时明确拒绝，不能把高亮/卡片挂到另一张画布上。
        if (request.name === "stageTimelineView") {
          if (!useStore || !timelineStore.panelVisible) throw new Error("时间轴面板没有打开，Agent 视图无法展示；请先打开时间轴面板");
          const focusRange = readFocusRange(args.focusRange);
          // ACT: 定位撤证等场景可同时指定播放头目标；视图仍是瞬态只读提示，由面板在收到新视图时落到播放头。
          const playheadTicks = readPlayheadTicks(args.playheadTicks);
          const message = typeof args.message === "string" && args.message.trim() ? args.message.trim().slice(0, 500) : undefined;
          const viewInput = {
            highlightClipIds: readStringIdList(args.highlightClipIds, "高亮片段", 200),
            highlightTrackIds: readStringIdList(args.highlightTrackIds, "高亮轨道", 50),
            ...(focusRange ? { focusRange } : {}),
            ...(args.reveal === true ? { reveal: true } : {}),
            ...(message ? { message } : {}),
            ...(playheadTicks !== undefined ? { playheadTicks } : {}),
          };
          const view = timelineStore.stageAgentView(viewInput) as typeof viewInput & { createdAt: number; expiresAt: number };
          return {
            staged: true,
            canvasPath,
            expiresAt: view.expiresAt,
            highlightClipCount: view.highlightClipIds.length,
            highlightTrackCount: view.highlightTrackIds.length,
            ...(playheadTicks !== undefined ? { playheadTicks } : {}),
          };
        }
        if (request.name === "stageTimelineSuggestion") {
          if (!useStore || !timelineStore.panelVisible) throw new Error("时间轴面板没有打开，建议没有加入复核列表；请先打开时间轴面板");
          const envelope = readSuggestionEnvelope(args.suggestion);
          const previewId = typeof args.previewId === "string" && args.previewId.trim() ? args.previewId.trim().slice(0, 256) : undefined;
          const diff = readSuggestionDiff(args.diff);
          const item = timelineStore.stageSuggestion({
            ...envelope,
            ...(previewId ? { previewId } : {}),
            ...(diff ? { diff } : {}),
          });
          return { staged: true, suggestionId: item.suggestionId, pendingCount: timelineStore.pendingSuggestions.length };
        }
        if (request.name === "discardTimelineSuggestion") {
          if (!useStore || !timelineStore.panelVisible) throw new Error("时间轴面板没有打开，复核列表没有变化");
          const suggestionId = typeof args.suggestionId === "string" ? args.suggestionId.trim() : "";
          if (!suggestionId) throw new Error("缺少建议 id，复核列表没有变化");
          timelineStore.removeSuggestion(suggestionId);
          return { discarded: true, suggestionId, pendingCount: timelineStore.pendingSuggestions.length };
        }

        // ACT: 草稿读取命令优先返回面板里的同一份草稿；面板未打开该画布时才读磁盘并标注来源。
        // flush=true 用于导出前落定手动未保存修改，返回的 documentRevision 就是随后必须导出的版本。
        if (request.name === "getTimelineState") {
          if (useStore) {
            await timelineStore.open(directory, canvasPath, signal);
            if ((args as { flush?: unknown }).flush === true) await timelineStore.flushSave();
            signal?.throwIfAborted();
            const state = timelineStore.getTimelineState();
            // ACT: 同步标记只绑定本次实际读到的草稿版本；flush 期间若有新编辑，标记不会冒充已读。
            if ((args as { trackAgentRead?: unknown }).trackAgentRead === true) {
              timelineStore.markAgentSynced(state.draftRevision);
              state.agentSynced = timelineStore.isAgentSynced();
            }
            return { source: "draft", ...state };
          }
          const project = await readCanvasTimelineProject(files, canvasPath, signal);
          signal?.throwIfAborted();
          return {
            source: "disk",
            canvasPath,
            timeline: project.timeline,
            draftRevision: 0,
            documentRevision: project.revision,
            status: project.status,
            issues: project.issues,
            readOnly: project.readOnly === true,
          };
        }

        let timeline: Timeline;
        let commit: (next: Timeline) => Promise<{ revision: string; receipt?: TimelineTransactionReceipt }>;
        let documentRevision: string;
        if (useStore) {
          await timelineStore.open(directory, canvasPath, signal);
          signal?.throwIfAborted();
          timeline = timelineStore.timeline;
          documentRevision = timelineStore.documentRevision?.() ?? "";
          const authority = timelineWriteAuthority(bridgeCall);
          // ACT: 当前画布直接改 Store 草稿，本地不拿磁盘 revision 拦保存；服务端写入口仍按桥接账本基线 CAS。
          // 若用户在 Agent 读取之后保存过时间轴，账本基线会返回 409，Agent 应重新 getTimeline 后再写。
          commit = async next => {
            try {
              const result = await timelineStore.apply(next, authority);
              // ACT: 只标记本次写盘对应的草稿版本；写盘期间的人工编辑仍保持“未同步”。
              timelineStore.markAgentSynced(result.receipt.afterDraftRevision);
              rememberTimelineWriteRevision(opId, result.revision);
              return result;
            } catch (error) {
              throw classifyTimelineWriteError(error);
            }
          };
        } else {
          const project = await readCanvasTimelineProject(files, canvasPath, signal);
          signal?.throwIfAborted();
          if (project.readOnly) throw bridgeWriteRejected("目标画布的时间轴文件版本与当前契约不兼容，已只读打开，不能修改");
          timeline = project.timeline;
          documentRevision = project.revision;
          // ACT: 后台画布只走带桥接身份的受控保存，缺身份已在入口拒绝，不再回退普通保存链。
          commit = async next => {
            const revision = await writeApprovedCanvasTimeline(directory, canvasPath, bridgeCall, next);
            rememberTimelineWriteRevision(opId, revision);
            return { revision };
          };
        }

        // ACT: 撤销/重做是写操作：只对当前面板画布生效（历史在 Store 里），并等待本次写盘返回 revision。
        if (request.name === "undoTimeline" || request.name === "redoTimeline") {
          if (!useStore) throw bridgeWriteRejected("该画布未在当前时间轴面板打开，不能撤销/重做；请先打开该画布");
          const transactionId = typeof args.transactionId === "string" ? args.transactionId : "";
          // ACT: 不带事务 id 的撤销/重做只接在 Agent 自己的动作之后，默认不撤用户的人工最后一笔。
          if (!transactionId && request.name === "undoTimeline" && timelineStore.lastTransaction?.source !== "agent") {
            throw previewConflict("只能撤销 Agent 自己最近的一笔事务；用户的人工编辑不会被默认撤销。请先读取当前时间轴确认，或让用户自己撤销", "agent-undo-not-own");
          }
          if (request.name === "redoTimeline" && timelineStore.lastTransaction?.source !== "undo") {
            throw previewConflict("重做只接在 Agent 自己的撤销之后；用户的人工编辑不会被默认覆盖。请先读取当前时间轴确认", "agent-redo-not-own");
          }
          // ACT: 写权威/只读等本地拒绝也要带桥接错误码，回执行才能按“未执行”结算并让 Agent 先接管编辑。
          // ACT: 撤销统一经事务归属校验；不带事务 id 时只撤当前会话自己的 Agent 事务，默认不撤人工最后一笔。
          if (request.name === "undoTimeline") {
            const undoTransactionId = transactionId || timelineStore.lastTransaction?.transactionId || "";
            try {
              const result = await timelineStore.undoOwnTransaction(undoTransactionId, timelineWriteAuthority(bridgeCall));
              timelineStore.markAgentSynced(result.receipt.afterDraftRevision);
              rememberTimelineWriteRevision(opId, result.revision);
              return { undone: true, transaction: result.receipt, documentRevision: result.revision };
            } catch (error) {
              throw classifyTimelineWriteError(error);
            }
          }
          try {
            const result = await timelineStore.stepHistoryPersisted(1, timelineWriteAuthority(bridgeCall));
            timelineStore.markAgentSynced(result.receipt.afterDraftRevision);
            rememberTimelineWriteRevision(opId, result.revision);
            return { redone: true, transaction: result.receipt, documentRevision: result.revision };
          } catch (error) {
            throw classifyTimelineWriteError(error);
          }
        }

        // ACT: 预览是只读操作：在克隆上应用并暂存结果，不提交、不写历史、不派发编辑事件。
        if (request.name === "previewTimelineEdits") {
          const edits = commandList(args);
          if (useStore) {
            const plan = planTimelineEdits(timeline, edits, timeline.timebase);
            signal?.throwIfAborted();
            const preview = createTimelinePreview({
              canvasPath,
              principal: storePreviewPrincipal,
              candidateHash: timelineCandidateHash(plan.timeline),
              draftSessionId: timelineStore.draftSessionId,
              baseDraftRevision: timelineStore.draftRevision,
              commandDigest: timelineCommandDigest(edits),
              before: timeline,
              next: plan.timeline,
              diff: plan.diff,
              commands: edits,
              results: plan.results,
            });
            timelineStore.stagePreview(preview);
            // 公开结果必须来自同一份 plan：新增片段 id 与暂存结果一致，提交后才能按预览 id 读回。
            return { ...previewResultFromPlan(plan, edits), previewId: preview.id, previewHash: preview.candidateHash, baseDraftRevision: timelineStore.draftRevision };
          }
          let plan;
          try {
            plan = planTimelineEdits(timeline, edits, timeline.timebase);
          } catch (error) {
            return previewTimelineEdits(timeline, edits, timeline.timebase);
          }
          const candidateHash = timelineCandidateHash(plan.timeline);
          const previewId = stageBackgroundPreview({
            canvasPath,
            documentRevision,
            principal: backgroundPreviewPrincipal,
            candidateHash,
            next: plan.timeline,
            diff: plan.diff,
            commands: edits,
            results: plan.results,
          });
          return { ...previewResultFromPlan(plan, edits), previewId, previewHash: candidateHash, baseDraftRevision: 0, draftSessionId: backgroundDraftSessionId };
        }

        let applied: Timeline;
        let results: TimelineEditResult[] = [];
        let previewId: string | undefined;
        if (request.name === "applyTimelineEdits") {
          // ACT: 提交优先应用预览暂存的那份结果；只有未带 previewId 的调用才按当前草稿重新计算，
          // 避免“预览一套、提交重算另一套”产生不同片段 id。
          const requestedPreviewId = typeof args.previewId === "string" ? args.previewId : "";
          if (requestedPreviewId) {
            previewId = requestedPreviewId;
            const requestedEdits = commandList(args);
            const approvedPreviewHash = typeof args.previewHash === "string" && args.previewHash ? args.previewHash : undefined;
            const approval = { principal: useStore ? storePreviewPrincipal : backgroundPreviewPrincipal, ...(approvedPreviewHash ? { candidateHash: approvedPreviewHash } : {}) };
            if (useStore) {
              const taken = timelineStore.takeStagedPreview(requestedPreviewId, canvasPath, undefined, approval);
              if (!taken.ok) {
                // ACT: 过期或基线变化的批准不写盘，只按当前草稿重算一份新预览交回人工确认。
                if (taken.code === "expired" || taken.code === "draft-changed") {
                  const plan = planTimelineEdits(timeline, requestedEdits, timeline.timebase);
                  const candidateHash = timelineCandidateHash(plan.timeline);
                  const fresh = createTimelinePreview({
                    canvasPath,
                    principal: storePreviewPrincipal,
                    candidateHash,
                    draftSessionId: timelineStore.draftSessionId,
                    baseDraftRevision: timelineStore.draftRevision,
                    commandDigest: timelineCommandDigest(requestedEdits),
                    before: timeline,
                    next: plan.timeline,
                    diff: plan.diff,
                    commands: requestedEdits,
                    results: plan.results,
                  });
                  timelineStore.stagePreview(fresh);
                  return { ...previewResultFromPlan(plan, requestedEdits), previewId: fresh.id, previewHash: candidateHash, baseDraftRevision: timelineStore.draftRevision, rePreview: true, notExecuted: true };
                }
                throw previewConflict(taken.message, taken.code);
              }
              // ACT: 提交命令摘要必须与预览一致，不能拿 A 的预览去提交 B 的改动。
              if (timelineCommandDigest(requestedEdits) !== timelineCommandDigest(taken.preview.commands)) {
                throw previewConflict("提交命令与预览命令不一致，请重新预览后再提交", "commands-mismatch");
              }
              applied = taken.preview.next;
              results = taken.preview.results as TimelineEditResult[] | undefined
                ?? taken.preview.commands.map((command, index) => ({ index, name: command.name, outcome: null }));
            } else {
              // ACT: 后台画布同样按命令摘要校验，并复用预览阶段算好的逐项结果。
              let preview;
              try {
                preview = takeBackgroundPreview(
                  requestedPreviewId,
                  canvasPath,
                  documentRevision,
                  approval,
                );
              } catch (error) {
                const reason = (error as { data?: { reason?: string } } | undefined)?.data?.reason;
                if (reason === "expired" || reason === "draft-changed") {
                  // ACT: 过期批准不写盘，按当前文档重算并返回新预览。
                  const plan = planTimelineEdits(timeline, requestedEdits, timeline.timebase);
                  const candidateHash = timelineCandidateHash(plan.timeline);
                  const freshId = stageBackgroundPreview({
                    canvasPath,
                    documentRevision,
                    principal: backgroundPreviewPrincipal,
                    candidateHash,
                    next: plan.timeline,
                    diff: plan.diff,
                    commands: requestedEdits,
                    results: plan.results,
                  });
                  return { ...previewResultFromPlan(plan, requestedEdits), previewId: freshId, previewHash: candidateHash, baseDraftRevision: 0, draftSessionId: backgroundDraftSessionId, rePreview: true, notExecuted: true };
                }
                throw error;
              }
              if (timelineCommandDigest(requestedEdits) !== timelineCommandDigest(preview.commands)) {
                throw previewConflict("提交命令与预览命令不一致，请重新预览后再提交", "commands-mismatch");
              }
              applied = preview.next;
              results = preview.results;
            }
          } else {
            const edits = (args as { edits?: unknown }).edits;
            if (!Array.isArray(edits) || !edits.length) throw new Error("批量编辑需要非空的 edits 数组");
            const plan = planTimelineEdits(timeline, edits as TimelineEditCommand[], timeline.timebase);
            applied = plan.timeline;
            results = plan.results;
          }
        } else {
          const command = applyTimelineCommand(timeline, request.name, args, timeline.timebase);
          applied = command.timeline;
          results = [{ index: 0, name: request.name, outcome: command.outcome }];
        }
        signal?.throwIfAborted();
        // ACT: 走 Store 的调用一旦发现用户已经切画布，就不能再 apply——那会把 A 的时间轴写进 B 的 Store。
        if (useStore && currentCanvasPath() !== canvasPath) throw bridgeWriteRejected("画布已切换，本次时间轴操作已停止");
        const written = await commit(applied);
        // ACT: 回执只认 Store/写入口返回的真实事务；affected 与 diff 统一由“提交前 → 提交后”计算，
        // 不用预览时的旧对象，避免人工编辑后回执指向过期内容。
        const diff = diffTimeline(timeline, applied);
        const baseReceipt = written.receipt ?? {
          transactionId: `tx-agent-${crypto.randomUUID()}`,
          canvasPath,
          source: "agent",
          beforeDraftRevision: 0,
          afterDraftRevision: 0,
          documentRevision: written.revision,
          affectedClipIds: [],
          affectedTrackIds: [],
        };
        const receipt: TimelineTransactionReceipt = {
          ...baseReceipt,
          documentRevision: written.revision,
          affectedClipIds: diff.affectedClipIds,
          affectedTrackIds: diff.affectedTrackIds,
        };
        return {
          applied: results.length,
          results,
          diff,
          ...(previewId ? { previewId } : {}),
          transaction: receipt,
        };
      },
    };
  };
}

/**
 * 面板就绪后消费保留的导演入轨预览请求：只按原画布重新预览，不自动批准、不自动确认。
 * ACT: 原画布已切换、工作区已切换或面板尚未就绪时不预览；旧请求一律作废，避免把 A 的预览挂到 B。
 */
export async function resumePendingDirectorInsertPreview(expectedCanvasPath?: string): Promise<{ replayed: boolean; previewId?: string; reason?: string }> {
  if (pendingDirectorInsertReplay) return pendingDirectorInsertReplay;
  const pending = pendingDirectorInsertPreview;
  if (!pending) return { replayed: false, reason: "none" };
  pendingDirectorInsertReplay = (async () => {
    const timelineStore = useTimelineStore();
    const workspaceStore = useWorkspaceStore();
    if (!timelineStore.panelVisible) return { replayed: false, reason: "panel-hidden" };
    if (pendingDirectorInsertPreview !== pending) return { replayed: false, reason: "superseded" };
    // ACT: 面板尚未载入完成时先保留请求，等载入完成后再判断原画布是否仍有效。
    if (!timelineStore.loaded) return { replayed: false, reason: "not-ready" };
    if (expectedCanvasPath && expectedCanvasPath !== pending.canvasPath) {
      pendingDirectorInsertPreview = undefined;
      return { replayed: false, reason: "canvas-changed" };
    }
    pendingDirectorInsertPreview = undefined;
    if (workspaceStore.project?.directory !== pending.directory) return { replayed: false, reason: "workspace-changed" };
    if (timelineStore.canvasPath !== pending.canvasPath) return { replayed: false, reason: "canvas-changed" };
    const context = useTimelineTools(() => pending.canvasPath, { requirePanelForDirectorInsert: true })();
    if (!context) return { replayed: false, reason: "unavailable" };
    try {
      const result = await context.call(pending.request as unknown as Parameters<typeof context.call>[0], new AbortController().signal);
      const previewId = result && typeof result === "object" && typeof (result as { previewId?: unknown }).previewId === "string"
        ? (result as { previewId: string }).previewId
        : undefined;
      return { replayed: true, ...(previewId ? { previewId } : {}) };
    } catch (error) {
      return { replayed: false, reason: error instanceof Error ? error.message : String(error) };
    }
  })();
  try {
    return await pendingDirectorInsertReplay;
  } finally {
    pendingDirectorInsertReplay = undefined;
  }
}
