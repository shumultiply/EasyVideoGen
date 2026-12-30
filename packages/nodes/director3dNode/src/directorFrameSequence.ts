import { sha256Hex } from "./modelVersions";

/**
 * 逐帧落盘与断点续跑：帧文件按 6 位十进制命名，manifest 记录已完成散列。
 * ACT: 恢复只复用同作业、同模型散列且文件散列一致的帧；缺帧重渲染，不覆盖已确认帧。
 */
export type DirectorFrameFiles = {
  write(path: string, content: Uint8Array | string, exclusive?: boolean): Promise<void>;
  read?(path: string): Promise<ArrayBuffer | Uint8Array>;
  readText?(path: string): Promise<string>;
};

export type DirectorFrameRecord = { index: number; path: string; hash: string };

export type DirectorFramesManifest = {
  version: 1;
  jobId: string;
  modelHash: string;
  frameCount: number;
  frames: DirectorFrameRecord[];
};

export function directorRenderDirectory(nodeId: string, jobId: string) {
  if (!nodeId || /[\\/]/.test(nodeId) || nodeId === "." || nodeId === "..") throw new Error("节点 ID 不能作为文件夹名称");
  if (!jobId || /[\\/]/.test(jobId) || jobId === "." || jobId === "..") throw new Error("作业 ID 不能作为文件夹名称");
  return `assets/${nodeId}/renders/${jobId}`;
}

export function directorFramePath(nodeId: string, jobId: string, index: number) {
  const directory = directorRenderDirectory(nodeId, jobId);
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("帧号无效");
  return `${directory}/${String(index).padStart(6, "0")}.png`;
}

export function directorFramesManifestPath(nodeId: string, jobId: string) {
  return `${directorRenderDirectory(nodeId, jobId)}/manifest.json`;
}

async function readText(files: DirectorFrameFiles, path: string) {
  if (files.readText) return files.readText(path);
  const bytes = files.read ? new Uint8Array(await files.read(path)) : undefined;
  if (!bytes) throw new Error("工作区文件封装不支持读取帧清单");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export async function loadDirectorFramesManifest(files: DirectorFrameFiles, nodeId: string, jobId: string): Promise<DirectorFramesManifest | undefined> {
  try {
    const parsed = JSON.parse(await readText(files, directorFramesManifestPath(nodeId, jobId))) as DirectorFramesManifest;
    if (parsed?.version !== 1 || parsed.jobId !== jobId) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** 逐帧写入并可断点恢复：同一作业且模型散列一致时才复用已完成帧。 */
export async function writeDirectorFrameSequence(input: {
  files: DirectorFrameFiles;
  nodeId: string;
  jobId: string;
  frameCount: number;
  modelHash: string;
  signal: AbortSignal;
  renderFrame(index: number, signal: AbortSignal): Promise<Uint8Array>;
  onWritten?(record: DirectorFrameRecord, manifest: DirectorFramesManifest): unknown;
}) {
  if (!Number.isSafeInteger(input.frameCount) || input.frameCount < 1) throw new Error("帧数无效");
  const resume = await loadDirectorFramesManifest(input.files, input.nodeId, input.jobId);
  const reusable = new Map<number, DirectorFrameRecord>();
  if (resume && resume.modelHash === input.modelHash) {
    for (const record of resume.frames) reusable.set(record.index, record);
  }
  const manifest: DirectorFramesManifest = {
    version: 1,
    jobId: input.jobId,
    modelHash: input.modelHash,
    frameCount: input.frameCount,
    frames: [...reusable.values()].filter(record => record.index < input.frameCount).sort((left, right) => left.index - right.index),
  };
  let written = 0;
  let reused = 0;
  for (let index = 0; index < input.frameCount; index += 1) {
    input.signal.throwIfAborted();
    const path = directorFramePath(input.nodeId, input.jobId, index);
    const existing = reusable.get(index);
    if (existing) {
      let valid = true;
      if (input.files.read) {
        try {
          const stored = await input.files.read(path);
          valid = (await sha256Hex(new Uint8Array(stored))) === existing.hash;
        } catch {
          valid = false;
        }
      }
      if (valid) {
        reused += 1;
        continue;
      }
      manifest.frames = manifest.frames.filter(record => record.index !== index);
    }
    const bytes = await input.renderFrame(index, input.signal);
    input.signal.throwIfAborted();
    if (!bytes?.length) throw new Error(`第 ${index} 帧内容为空，已停止导出`);
    await input.files.write(path, bytes, false);
    const record: DirectorFrameRecord = { index, path, hash: await sha256Hex(bytes) };
    manifest.frames = manifest.frames.filter(item => item.index !== index);
    manifest.frames.push(record);
    manifest.frames.sort((left, right) => left.index - right.index);
    written += 1;
    await input.files.write(directorFramesManifestPath(input.nodeId, input.jobId), JSON.stringify(manifest), false);
    input.onWritten?.(record, manifest);
  }
  return { manifest, written, reused };
}
