import { directorFramePath, directorRenderDirectory } from "./directorFrameSequence";
import { sha256Hex } from "./modelVersions";

/**
 * 长作业检查点：记录最后完成帧、模型散列、产物散列与状态，重挂载后只恢复逐帧任务。
 * ACT: 模型散列变化说明场景已重做，不能沿用旧帧；续跑只重放渲染，不自动重发付费模型调用。
 * ACT: 只有明确不存在才允许初始化；读失败、内容损坏与版本/目标错配都必须转待核对，不能当首次执行重写。
 * ACT: 逐帧散列按 128 帧一页，页写完后不再修改；先写页再原子提交水位索引，避免每帧重写历史全表。
 */
export type DirectorJobCheckpointStatus = "rendering" | "encoding" | "ready" | "failed";

/** 校验帧数上限与编码端一致；越界的记录一律按损坏处理。 */
export const directorJobCheckpointMaxFrames = 9000;
export const directorJobCheckpointPageSize = 128;

/** 已承诺的散列页：firstFrame 固定为 page × 128，count 为该页已提交的散列数。 */
export type DirectorJobCheckpointPageRef = { page: number; firstFrame: number; count: number; sha256: string };

export type DirectorJobCheckpoint = {
  version: 1 | 2;
  nodeId: string;
  jobId: string;
  frameCount: number;
  lastFrame: number;
  modelHash: string;
  /** 逐帧散列：v1 为全量记录；v2 的索引只保留未封页一页，兼容旧读取端，完整历史在 pages。 */
  frameHashes?: Record<string, string>;
  /** v2 已承诺散列页；读取端按页核对后再续。 */
  pages?: DirectorJobCheckpointPageRef[];
  artifactHash?: string;
  status: DirectorJobCheckpointStatus;
  seq: number;
  updatedAt: string;
};

/** 检查点读取结果：明确缺失、内容损坏、权限/读取失败与版本/目标错配必须分开，只有缺失可初始化。 */
export type DirectorJobCheckpointRead =
  | { status: "ok"; checkpoint: DirectorJobCheckpoint }
  | { status: "missing" }
  | { status: "corrupt"; reason: string }
  | { status: "permission"; reason: string }
  | { status: "versionMismatch"; reason: string };

export type DirectorJobFrameHashRead =
  | { ok: true; hashes: Map<number, string> }
  | { ok: false; reason: "page-missing" | "page-unreadable" | "page-corrupt" | "page-mismatch" | "hash-invalid"; page?: number; message: string };

export type DirectorJobRecoveryDecision =
  | { action: "initialize"; newFrames: number }
  | { action: "resume"; checkpoint: DirectorJobCheckpoint; hashes: Map<number, string>; nextFrame: number; newFrames: number }
  | { action: "complete"; checkpoint: DirectorJobCheckpoint; newFrames: 0 }
  | { action: "encoding"; checkpoint: DirectorJobCheckpoint; newFrames: 0 }
  | { action: "reconcile"; reason: string; message: string; newFrames: 0 };

export type CheckpointFiles = {
  write(path: string, content: string, exclusive?: boolean): Promise<void>;
  readText?(path: string): Promise<string>;
  read?(path: string): Promise<ArrayBuffer | Uint8Array>;
  rename?(path: string, target: string): Promise<void>;
  remove?(path: string): Promise<void>;
};

const checkpointStatuses: ReadonlySet<string> = new Set(["rendering", "encoding", "ready", "failed"]);
const frameHashPattern = /^[0-9a-f]{64}$/;

export function directorJobCheckpointPath(nodeId: string, jobId: string) {
  return `${directorRenderDirectory(nodeId, jobId)}/checkpoint.json`;
}

export function directorJobCheckpointPagePath(nodeId: string, jobId: string, page: number) {
  return `${directorRenderDirectory(nodeId, jobId)}/checkpoint-page-${String(page).padStart(4, "0")}.json`;
}

function errorCode(error: unknown): string | undefined {
  const typed = error as { code?: unknown; response?: { data?: { data?: { code?: unknown } } } } | undefined;
  const code = typed?.code ?? typed?.response?.data?.data?.code;
  return typeof code === "string" ? code : undefined;
}

function isMissingFileError(error: unknown) {
  if (errorCode(error) === "ENOENT") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /不存在|no such file|not found|ENOENT/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validateFrameHashes(raw: unknown, lastFrame: number): { ok: true; hashes: Record<string, string> } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "frameHashes 不是对象" };
  const hashes: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^\d+$/.test(key)) return { ok: false, reason: `帧散列键不是非负整数：${key}` };
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index > lastFrame) return { ok: false, reason: `帧散列序号越界：${key}` };
    if (typeof value !== "string" || !frameHashPattern.test(value)) return { ok: false, reason: `第 ${index} 帧散列格式无效` };
    hashes[key] = value;
  }
  return { ok: true, hashes };
}

function validatePageRefs(raw: unknown, lastFrame: number): { ok: true; pages: DirectorJobCheckpointPageRef[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) return { ok: false, reason: "pages 不是数组" };
  const pages: DirectorJobCheckpointPageRef[] = [];
  let total = 0;
  for (let position = 0; position < raw.length; position += 1) {
    const item = raw[position];
    if (!isRecord(item)) return { ok: false, reason: `第 ${position} 个散列页不是对象` };
    if (item.page !== position) return { ok: false, reason: `散列页序号不连续：期望 ${position}` };
    if (item.firstFrame !== position * directorJobCheckpointPageSize) return { ok: false, reason: `第 ${position} 页起始帧不匹配` };
    if (typeof item.count !== "number" || !Number.isSafeInteger(item.count) || item.count < 1 || item.count > directorJobCheckpointPageSize) {
      return { ok: false, reason: `第 ${position} 页散列数越界` };
    }
    if (typeof item.sha256 !== "string" || !frameHashPattern.test(item.sha256)) return { ok: false, reason: `第 ${position} 页散列摘要无效` };
    total += item.count;
    pages.push({ page: position, firstFrame: item.firstFrame, count: item.count, sha256: item.sha256 });
  }
  if (total !== lastFrame + 1) return { ok: false, reason: "散列页总数与水位不一致" };
  return { ok: true, pages };
}

function validateCheckpoint(raw: unknown, nodeId: string, jobId: string): DirectorJobCheckpointRead {
  if (!isRecord(raw)) return { status: "corrupt", reason: "检查点不是对象" };
  if (typeof raw.version !== "number") return { status: "corrupt", reason: "缺少版本号" };
  if (raw.version !== 1 && raw.version !== 2) return { status: "versionMismatch", reason: `不支持的检查点版本：${raw.version}` };
  if (raw.nodeId !== nodeId || raw.jobId !== jobId) return { status: "versionMismatch", reason: "检查点与当前节点或作业不匹配" };
  const frameCount = raw.frameCount;
  if (typeof frameCount !== "number" || !Number.isSafeInteger(frameCount) || frameCount < 1 || frameCount > directorJobCheckpointMaxFrames) {
    return { status: "corrupt", reason: "帧数必须是 1 到 9000 的整数" };
  }
  const lastFrame = raw.lastFrame;
  if (typeof lastFrame !== "number" || !Number.isSafeInteger(lastFrame) || lastFrame < -1 || lastFrame > frameCount - 1) {
    return { status: "corrupt", reason: "水位必须是不越界的整数" };
  }
  if (typeof raw.modelHash !== "string" || !raw.modelHash) return { status: "corrupt", reason: "缺少模型散列" };
  if (typeof raw.status !== "string" || !checkpointStatuses.has(raw.status)) return { status: "corrupt", reason: "检查点状态无效" };
  if (typeof raw.seq !== "number" || !Number.isSafeInteger(raw.seq) || raw.seq < 0) return { status: "corrupt", reason: "检查点序号无效" };
  if (typeof raw.updatedAt !== "string") return { status: "corrupt", reason: "检查点时间无效" };
  if (raw.artifactHash !== undefined && (typeof raw.artifactHash !== "string" || !frameHashPattern.test(raw.artifactHash))) {
    return { status: "corrupt", reason: "产物散列格式无效" };
  }
  let frameHashes: Record<string, string> | undefined;
  if (raw.frameHashes !== undefined) {
    const validated = validateFrameHashes(raw.frameHashes, lastFrame);
    if (!validated.ok) return { status: "corrupt", reason: validated.reason };
    frameHashes = validated.hashes;
  }
  let pages: DirectorJobCheckpointPageRef[] | undefined;
  if (raw.version === 2) {
    const validated = validatePageRefs(raw.pages, lastFrame);
    if (!validated.ok) return { status: "corrupt", reason: validated.reason };
    pages = validated.pages;
  }
  return {
    status: "ok",
    checkpoint: {
      version: raw.version,
      nodeId,
      jobId,
      frameCount,
      lastFrame,
      modelHash: raw.modelHash,
      ...(frameHashes ? { frameHashes } : {}),
      ...(pages ? { pages } : {}),
      ...(raw.artifactHash !== undefined ? { artifactHash: raw.artifactHash } : {}),
      status: raw.status as DirectorJobCheckpointStatus,
      seq: raw.seq,
      updatedAt: raw.updatedAt,
    },
  };
}

/** 读取并分类检查点：明确缺失、损坏、权限/读取失败、版本或目标错配各自返回，调用方不再靠 undefined 猜。 */
export async function readDirectorJobCheckpoint(files: CheckpointFiles, nodeId: string, jobId: string): Promise<DirectorJobCheckpointRead> {
  if (!files.readText) return { status: "permission", reason: "工作区文件封装不支持读取检查点" };
  let text: string;
  try {
    text = await files.readText(directorJobCheckpointPath(nodeId, jobId));
  } catch (error) {
    if (isMissingFileError(error)) return { status: "missing" };
    return { status: "permission", reason: error instanceof Error ? error.message : String(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "corrupt", reason: "检查点内容不是合法 JSON，可能已截断" };
  }
  return validateCheckpoint(parsed, nodeId, jobId);
}

async function writeIndexAtomically(files: CheckpointFiles, path: string, checkpoint: DirectorJobCheckpoint) {
  const content = JSON.stringify(checkpoint);
  if (!files.rename) {
    await files.write(path, content, false);
    return;
  }
  // ACT: 水位索引先写临时文件再改名，避免中途断电留下半个索引；页文件已先落盘。
  const temporary = `${path}.tmp`;
  await files.write(temporary, content, false);
  try {
    await files.rename(temporary, path);
  } catch (error) {
    await files.remove?.(temporary).catch(() => {});
    throw error;
  }
}

export async function saveDirectorJobCheckpoint(files: CheckpointFiles, checkpoint: DirectorJobCheckpoint) {
  if (checkpoint.version === 2) await writeIndexAtomically(files, directorJobCheckpointPath(checkpoint.nodeId, checkpoint.jobId), checkpoint);
  else await files.write(directorJobCheckpointPath(checkpoint.nodeId, checkpoint.jobId), JSON.stringify(checkpoint), false);
  return checkpoint;
}

export async function loadDirectorJobCheckpoint(files: CheckpointFiles, nodeId: string, jobId: string): Promise<DirectorJobCheckpoint | undefined> {
  const read = await readDirectorJobCheckpoint(files, nodeId, jobId);
  return read.status === "ok" ? read.checkpoint : undefined;
}

/** 计算续跑入口：模型散列一致才从下一缺帧继续；不一致返回不可续跑，由调用方决定是否重新生成。 */
export function resumeDirectorJob(checkpoint: DirectorJobCheckpoint, currentModelHash: string) {
  if (checkpoint.modelHash !== currentModelHash) {
    return { resumable: false as const, nextFrame: 0, reason: "model-changed" as const };
  }
  if (checkpoint.status === "ready") {
    return { resumable: false as const, nextFrame: checkpoint.frameCount, reason: "already-ready" as const };
  }
  return { resumable: true as const, nextFrame: Math.min(checkpoint.frameCount, checkpoint.lastFrame + 1) };
}

/**
 * 读取已承诺的逐帧散列：v1 直接读全量记录；v2 逐页核对摘要、帧范围与散列格式。
 * ACT: 缺页、页缺失、摘要不符都拒绝续跑；页内超出索引水位且未承诺的尾部散列视为未提交，不参与核对。
 */
export async function readDirectorJobFrameHashes(files: CheckpointFiles, checkpoint: DirectorJobCheckpoint): Promise<DirectorJobFrameHashRead> {
  const hashes = new Map<number, string>();
  if (checkpoint.version === 1) {
    const validated = validateFrameHashes(checkpoint.frameHashes ?? {}, checkpoint.lastFrame);
    if (!validated.ok) return { ok: false, reason: "hash-invalid", message: validated.reason };
    for (const [key, value] of Object.entries(validated.hashes)) hashes.set(Number(key), value);
    return { ok: true, hashes };
  }
  if (!files.readText) return { ok: false, reason: "page-unreadable", message: "工作区文件封装不支持读取散列页" };
  for (const ref of checkpoint.pages ?? []) {
    const path = directorJobCheckpointPagePath(checkpoint.nodeId, checkpoint.jobId, ref.page);
    let text: string;
    try {
      text = await files.readText(path);
    } catch (error) {
      if (isMissingFileError(error)) return { ok: false, reason: "page-missing", page: ref.page, message: `第 ${ref.page} 页散列缺失，拒绝续跑` };
      return { ok: false, reason: "page-unreadable", page: ref.page, message: `第 ${ref.page} 页散列无法读取，拒绝续跑` };
    }
    let page: unknown;
    try {
      page = JSON.parse(text);
    } catch {
      return { ok: false, reason: "page-corrupt", page: ref.page, message: `第 ${ref.page} 页散列不是合法 JSON` };
    }
    if (!isRecord(page) || page.version !== 1 || page.jobId !== checkpoint.jobId || page.page !== ref.page || page.firstFrame !== ref.firstFrame || !Array.isArray(page.hashes)) {
      return { ok: false, reason: "page-corrupt", page: ref.page, message: `第 ${ref.page} 页散列结构无效` };
    }
    if (page.hashes.length < ref.count) return { ok: false, reason: "page-corrupt", page: ref.page, message: `第 ${ref.page} 页散列数量少于承诺` };
    const committed = page.hashes.slice(0, ref.count);
    for (let offset = 0; offset < committed.length; offset += 1) {
      const value = committed[offset];
      if (typeof value !== "string" || !frameHashPattern.test(value)) {
        return { ok: false, reason: "hash-invalid", page: ref.page, message: `第 ${ref.page} 页第 ${offset} 个散列格式无效` };
      }
      hashes.set(ref.firstFrame + offset, value);
    }
    const digest = await sha256Hex(JSON.stringify(committed));
    if (digest !== ref.sha256) return { ok: false, reason: "page-mismatch", page: ref.page, message: `第 ${ref.page} 页散列与索引摘要不符` };
  }
  return { ok: true, hashes };
}

function checkpointIndexFile(checkpoint: DirectorJobCheckpoint) {
  return directorJobCheckpointPath(checkpoint.nodeId, checkpoint.jobId);
}

function buildIndex(input: {
  nodeId: string; jobId: string; frameCount: number; lastFrame: number; modelHash: string;
  pages: DirectorJobCheckpointPageRef[]; openFrameHashes: Record<string, string>;
  status: DirectorJobCheckpointStatus; seq: number; artifactHash?: string; updatedAt: string;
}): DirectorJobCheckpoint {
  return {
    version: 2,
    nodeId: input.nodeId,
    jobId: input.jobId,
    frameCount: input.frameCount,
    lastFrame: input.lastFrame,
    modelHash: input.modelHash,
    ...(Object.keys(input.openFrameHashes).length ? { frameHashes: input.openFrameHashes } : {}),
    pages: input.pages,
    ...(input.artifactHash ? { artifactHash: input.artifactHash } : {}),
    status: input.status,
    seq: input.seq,
    updatedAt: input.updatedAt,
  };
}

/**
 * 增量检查点写入器：每帧只交本帧散列与水位；内部只重写当前未封页，封页后只追加新页并提交索引。
 * ACT: 页先写、索引后原子提交；写失败回滚内存状态，下一帧或恢复按已提交索引继续，不重写封页。
 */
export class DirectorJobCheckpointWriter {
  private readonly files: CheckpointFiles;
  private readonly nodeId: string;
  private readonly jobId: string;
  private readonly frameCount: number;
  private readonly modelHash: string;
  private readonly now: () => number;
  private refs: DirectorJobCheckpointPageRef[] = [];
  private openPageIndex: number | null = null;
  private openPageHashes: string[] = [];
  private lastFrame = -1;
  private currentSeq = 0;
  private currentStatus: DirectorJobCheckpointStatus = "rendering";

  constructor(files: CheckpointFiles, input: { nodeId: string; jobId: string; frameCount: number; modelHash: string; now?: () => number }) {
    this.files = files;
    this.nodeId = input.nodeId;
    this.jobId = input.jobId;
    this.frameCount = input.frameCount;
    this.modelHash = input.modelHash;
    this.now = input.now ?? Date.now;
  }

  get nextFrame() {
    return this.lastFrame + 1;
  }

  get checkpoint(): DirectorJobCheckpoint {
    return this.snapshot();
  }

  private snapshot(status: DirectorJobCheckpointStatus = this.currentStatus, artifactHash?: string, seq = this.currentSeq): DirectorJobCheckpoint {
    const openFrameHashes: Record<string, string> = {};
    if (this.openPageIndex !== null) {
      this.openPageHashes.forEach((value, offset) => { openFrameHashes[String(this.openPageIndex! * directorJobCheckpointPageSize + offset)] = value; });
    }
    return buildIndex({
      nodeId: this.nodeId,
      jobId: this.jobId,
      frameCount: this.frameCount,
      lastFrame: this.lastFrame,
      modelHash: this.modelHash,
      pages: this.refs,
      openFrameHashes,
      status,
      seq,
      ...(artifactHash ? { artifactHash } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    });
  }

  /** 载入既有检查点：已承诺页原样沿用，不重写封页；v1 旧记录在这里一次性升级为散列页。 */
  async initialize(existing: DirectorJobCheckpoint | undefined, hashes: ReadonlyMap<number, string>) {
    if (!existing) return;
    this.lastFrame = existing.lastFrame;
    this.currentSeq = existing.seq;
    this.currentStatus = existing.status;
    if (existing.lastFrame < 0) return;
    for (let page = 0; page <= Math.floor(existing.lastFrame / directorJobCheckpointPageSize); page += 1) {
      const firstFrame = page * directorJobCheckpointPageSize;
      const count = Math.min(directorJobCheckpointPageSize, existing.lastFrame - firstFrame + 1);
      const values: string[] = [];
      for (let offset = 0; offset < count; offset += 1) {
        const value = hashes.get(firstFrame + offset);
        if (!value) throw new Error(`第 ${firstFrame + offset} 帧缺少可信散列，无法载入检查点写入器`);
        values.push(value);
      }
      const content = JSON.stringify({ version: 1, jobId: this.jobId, page, firstFrame, hashes: values });
      const digest = await sha256Hex(JSON.stringify(values));
      const committed = existing.version === 2 ? existing.pages?.find(ref => ref.page === page) : undefined;
      if (committed && committed.count === count && committed.sha256 === digest) {
        this.refs.push(committed);
      } else {
        // v1 旧记录或缺失散列页：保留旧文件内容，按已提交散列补写页一次。
        await this.files.write(directorJobCheckpointPagePath(this.nodeId, this.jobId, page), content, false);
        this.refs.push({ page, firstFrame, count, sha256: digest });
      }
      if (page === Math.floor(existing.lastFrame / directorJobCheckpointPageSize) && count < directorJobCheckpointPageSize) {
        this.openPageIndex = page;
        this.openPageHashes = values;
      }
    }
  }

  /** 追加一帧散列并原子提交水位：当前页只有未封页才被重写，封页后只写新页。 */
  async appendFrame(index: number, hash: string) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.frameCount) throw new Error("帧号超出本作业帧范围");
    if (index !== this.lastFrame + 1) throw new Error(`检查点只能顺序追加：期望第 ${this.lastFrame + 1} 帧，收到第 ${index} 帧`);
    if (typeof hash !== "string" || !frameHashPattern.test(hash)) throw new Error("帧散列必须是 64 位小写十六进制");
    const pageIndex = Math.floor(index / directorJobCheckpointPageSize);
    const previous = {
      pageIndex: this.openPageIndex,
      pageHashes: [...this.openPageHashes],
      refs: [...this.refs],
      lastFrame: this.lastFrame,
      seq: this.currentSeq,
      status: this.currentStatus,
    };
    try {
      if (this.openPageIndex !== pageIndex) {
        if (this.openPageIndex !== null && this.openPageIndex >= pageIndex) throw new Error("帧号回退，拒绝写入已封页");
        this.openPageIndex = pageIndex;
        this.openPageHashes = [];
      }
      this.openPageHashes.push(hash);
      const firstFrame = pageIndex * directorJobCheckpointPageSize;
      const content = JSON.stringify({ version: 1, jobId: this.jobId, page: pageIndex, firstFrame, hashes: this.openPageHashes });
      // ACT: 摘要覆盖已提交的散列数组，页内未提交的尾部不会破坏已承诺前缀的核对。
      const digest = await sha256Hex(JSON.stringify(this.openPageHashes));
      // ACT: 先写页并核对摘要，再原子提交水位索引；封页后不再触碰该页。
      await this.files.write(directorJobCheckpointPagePath(this.nodeId, this.jobId, pageIndex), content, false);
      const ref: DirectorJobCheckpointPageRef = { page: pageIndex, firstFrame, count: this.openPageHashes.length, sha256: digest };
      this.refs = [...this.refs.filter(item => item.page !== pageIndex), ref].sort((left, right) => left.page - right.page);
      this.lastFrame = index;
      this.currentSeq = index + 1;
      this.currentStatus = "rendering";
      const checkpoint = this.snapshot("rendering");
      await writeIndexAtomically(this.files, checkpointIndexFile(checkpoint), checkpoint);
    } catch (error) {
      this.openPageIndex = previous.pageIndex;
      this.openPageHashes = previous.pageHashes;
      this.refs = previous.refs;
      this.lastFrame = previous.lastFrame;
      this.currentSeq = previous.seq;
      this.currentStatus = previous.status;
      throw error;
    }
  }

  /** 提交终态/阶段状态：只更新索引与水位，不再展开或重写历史散列页。 */
  async commit(input: { status: DirectorJobCheckpointStatus; artifactHash?: string; seq?: number }) {
    if (!checkpointStatuses.has(input.status)) throw new Error("检查点状态无效");
    if (input.artifactHash !== undefined && !frameHashPattern.test(input.artifactHash)) throw new Error("产物散列格式无效");
    const seq = input.seq ?? Math.max(this.currentSeq, this.lastFrame + 1);
    const checkpoint = this.snapshot(input.status, input.artifactHash, seq);
    await writeIndexAtomically(this.files, checkpointIndexFile(checkpoint), checkpoint);
    this.currentSeq = seq;
    this.currentStatus = input.status;
    return checkpoint;
  }
}

/** 打开增量写入器：续跑时先核对已承诺散列页，再沿用封页索引；v1 旧样本仍可读并升级。 */
export async function openDirectorJobCheckpointWriter(
  files: CheckpointFiles,
  input: { nodeId: string; jobId: string; frameCount: number; modelHash: string; existing?: DirectorJobCheckpoint; hashes?: ReadonlyMap<number, string>; now?: () => number },
): Promise<DirectorJobCheckpointWriter> {
  if (!Number.isSafeInteger(input.frameCount) || input.frameCount < 1 || input.frameCount > directorJobCheckpointMaxFrames) throw new Error("帧数必须是 1 到 9000 的整数");
  if (!input.modelHash) throw new Error("缺少模型散列，无法打开检查点写入器");
  let hashes: ReadonlyMap<number, string> = input.hashes ?? new Map<number, string>();
  if (input.existing && !input.hashes) {
    const read = await readDirectorJobFrameHashes(files, input.existing);
    if (!read.ok) throw new Error(read.message);
    hashes = read.hashes;
  }
  const writer = new DirectorJobCheckpointWriter(files, input);
  await writer.initialize(input.existing, hashes);
  return writer;
}

function reconcile(reason: string, message: string): DirectorJobRecoveryDecision {
  return { action: "reconcile", reason, message, newFrames: 0 };
}

/** 探测水位之后的帧文件是否存在；读失败不等于不存在，不能据此覆盖或跳过。 */
async function frameExistence(files: CheckpointFiles, path: string): Promise<"absent" | "present" | "unreadable"> {
  try {
    if (files.read) await files.read(path);
    else if (files.readText) await files.readText(path);
    else return "unreadable";
    return "present";
  } catch (error) {
    return isMissingFileError(error) ? "absent" : "unreadable";
  }
}

/**
 * 恢复先判状态与分类：只有明确缺失才允许初始化；损坏、权限失败、版本/目标错配与模型不符都停待核对且 0 新帧。
 * ACT: 续帧只放行已有可信散列的连续帧；已承诺散列页缺失或摘要不符一律拒绝续跑。
 */
export async function recoverDirectorJob(input: {
  files: CheckpointFiles;
  nodeId: string;
  jobId: string;
  frameCount: number;
  modelHash: string;
}): Promise<DirectorJobRecoveryDecision> {
  const read = await readDirectorJobCheckpoint(input.files, input.nodeId, input.jobId);
  if (read.status === "missing") return { action: "initialize", newFrames: input.frameCount };
  if (read.status === "corrupt") return reconcile("checkpoint-corrupt", "作业检查点内容损坏，已停在待核对；不会覆盖已有帧或重新编码");
  if (read.status === "permission") return reconcile("checkpoint-permission", "作业检查点无法读取，已停在待核对；不会覆盖已有帧或重新编码");
  if (read.status === "versionMismatch") return reconcile("checkpoint-version-mismatch", "作业检查点版本或目标不匹配，已停在待核对；不会覆盖已有帧或重新编码");
  const checkpoint = read.checkpoint;
  if (checkpoint.frameCount !== input.frameCount) return reconcile("frame-count-mismatch", "作业检查点的帧数与当前请求不一致，已停在待核对；不会覆盖已有帧或重新编码");
  if (checkpoint.modelHash !== input.modelHash) return reconcile("model-mismatch", "作业检查点的模型快照与当前场景不一致，已停在待核对；不会覆盖已有帧或重新编码");
  if (checkpoint.status === "ready") return { action: "complete", checkpoint, newFrames: 0 };
  if (checkpoint.status === "encoding") return { action: "encoding", checkpoint, newFrames: 0 };
  const frameHashes = await readDirectorJobFrameHashes(input.files, checkpoint);
  if (!frameHashes.ok) {
    const reason = frameHashes.reason === "page-missing"
      ? "hash-page-missing"
      : frameHashes.reason === "page-mismatch"
      ? "hash-page-mismatch"
      : frameHashes.reason === "page-unreadable"
      ? "hash-page-unreadable"
      : frameHashes.reason === "hash-invalid"
      ? "hash-invalid"
      : "hash-page-corrupt";
    return reconcile(reason, `${frameHashes.message}；已停在待核对，不会覆盖已有帧或重新编码`);
  }
  for (let index = 0; index <= checkpoint.lastFrame; index += 1) {
    if (!frameHashes.hashes.has(index)) return reconcile("hash-missing", `第 ${index + 1} 帧缺少可信散列，已停在待核对；不会覆盖已有帧或重新编码`);
  }
  const nextFrame = checkpoint.lastFrame + 1;
  // ACT: 水位之后已有帧文件却没有可信散列（帧已写、检查点未提交）：停在核对，不覆盖、不自动跳过。
  for (let index = nextFrame; index < input.frameCount; index += 1) {
    const existence = await frameExistence(input.files, directorFramePath(input.nodeId, input.jobId, index));
    if (existence === "present") return reconcile("extra-frame", `第 ${index + 1} 帧已存在但没有可信散列，已停在待核对；不会覆盖或跳过该帧`);
    if (existence === "unreadable") return reconcile("frame-unreadable", `第 ${index + 1} 帧无法核对是否存在，已停在待核对；不会覆盖或跳过该帧`);
  }
  return { action: "resume", checkpoint, hashes: frameHashes.hashes, nextFrame, newFrames: Math.max(0, input.frameCount - nextFrame) };
}
