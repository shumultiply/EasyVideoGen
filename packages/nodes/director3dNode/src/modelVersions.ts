/**
 * 导演文档的不可变版本文件：文件名是内容 SHA-256，同一内容复用同一路径，绝不覆盖旧版本。
 * ACT: 旧 assets/{nodeId}/model.json 仍只读兼容；新写入一律落到 versions/ 下按散列命名的文件。
 */

type ModelVersionFiles = {
  mkdir(path: string): Promise<void>;
  write(path: string, content: string, exclusive?: boolean): Promise<void>;
  read(path: string): Promise<ArrayBuffer>;
  readText?(path: string): Promise<string>;
  readJson?<T = unknown>(path: string): Promise<T>;
};

const versionPathPattern = /^assets\/([^/]+)\/versions\/([0-9a-f]{64})\.json$/;

function assertNodeId(nodeId: string) {
  if (!nodeId || /[\\/]/.test(nodeId) || nodeId === "." || nodeId === "..") throw new Error("节点 ID 不能作为文件夹名称");
}

export function legacyModelPath(nodeId: string) {
  assertNodeId(nodeId);
  return `assets/${nodeId}/model.json`;
}

export function modelVersionPath(nodeId: string, sha: string) {
  assertNodeId(nodeId);
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error("模型版本散列必须是 64 位小写十六进制");
  return `assets/${nodeId}/versions/${sha}.json`;
}

/** 只接受本节点 versions/ 目录下、文件名与内容散列一致的新路径；旧路径单独判定。 */
export function isModelVersionPathForNode(path: string, nodeId: string) {
  const matched = versionPathPattern.exec(path);
  return !!matched && matched[1] === nodeId;
}

export function isReadableModelPathForNode(path: string, nodeId: string) {
  return path === legacyModelPath(nodeId) || isModelVersionPathForNode(path, nodeId);
}

export type PendingModelReference = { path: string; modelHash: string };

export function pendingModelReferencePath(nodeId: string) {
  assertNodeId(nodeId);
  return `assets/${nodeId}/pendingModelReferences.json`;
}

/** 读取待核对引用：复用已有版本但画布引用没有切过去时留下的持久记录。 */
export async function readPendingModelReferences(files: Pick<ModelVersionFiles, "read" | "readText">, nodeId: string): Promise<PendingModelReference[]> {
  try {
    const bytes = await readBytes(files, pendingModelReferencePath(nodeId));
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PendingModelReference =>
      !!item && typeof item === "object" && typeof (item as PendingModelReference).path === "string" && typeof (item as PendingModelReference).modelHash === "string");
  } catch {
    return [];
  }
}

/** 记录待核对引用：共享版本不删除，把“引用没切过去”的事实写到节点目录，重开后仍可核对。 */
export async function recordPendingModelReference(files: ModelVersionFiles, nodeId: string, reference: PendingModelReference) {
  const existing = await readPendingModelReferences(files, nodeId);
  if (existing.some(item => item.path === reference.path && item.modelHash === reference.modelHash)) return existing;
  const next = [...existing, { path: reference.path, modelHash: reference.modelHash }].slice(-50);
  await files.mkdir(`assets/${nodeId}`).catch(error => { if (!isEexist(error)) throw error; });
  await files.write(pendingModelReferencePath(nodeId), JSON.stringify(next), false);
  return next;
}

export async function sha256Hex(content: string | ArrayBuffer | Uint8Array) {
  const source = typeof content === "string" ? new TextEncoder().encode(content) : content instanceof Uint8Array ? content : new Uint8Array(content);
  const bytes = new Uint8Array(source);
  const digest = await crypto.subtle.digest("SHA-256", bytes.buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function isEexist(error: unknown) {
  const code = (error as { code?: string; response?: { data?: { data?: { code?: string } } } } | undefined);
  return code?.code === "EEXIST" || code?.response?.data?.data?.code === "EEXIST";
}

async function readBytes(files: Pick<ModelVersionFiles, "read" | "readText">, path: string) {
  if (files.readText) return new TextEncoder().encode(await files.readText(path));
  return new Uint8Array(await files.read(path));
}

/** 写入不可变版本：同内容复用同一文件；撞名先比字节，内容不同视为冲突而不是覆盖。 */
export async function writeModelVersion(files: ModelVersionFiles, nodeId: string, text: string) {
  const sha = await sha256Hex(text);
  const path = modelVersionPath(nodeId, sha);
  for (const directory of ["assets", `assets/${nodeId}`, `assets/${nodeId}/versions`]) {
    await files.mkdir(directory).catch(error => { if (!isEexist(error)) throw error; });
  }
  try {
    await files.write(path, text, true);
    return { path, sha, created: true };
  } catch (error) {
    if (!isEexist(error)) throw error;
    const existing = await readBytes(files, path);
    const existingSha = await sha256Hex(existing);
    if (existingSha !== sha) throw Object.assign(new Error("模型版本文件已存在但内容与散列不符，本次没有覆盖"), { code: "MODEL_VERSION_CONFLICT" });
    return { path, sha, created: false };
  }
}

/** 读取版本文件前先核对内容散列，损坏或被替换的版本不能被当成同一份场景。 */
export async function readVerifiedModelVersion(files: ModelVersionFiles, nodeId: string, path: string) {
  if (!isModelVersionPathForNode(path, nodeId)) throw new Error("模型版本路径不属于当前节点");
  const bytes = await readBytes(files, path);
  const sha = await sha256Hex(bytes);
  if (`assets/${nodeId}/versions/${sha}.json` !== path) throw Object.assign(new Error("模型版本内容与文件名散列不符，请重新生成"), { code: "MODEL_VERSION_MISMATCH" });
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** 人工与 Agent 共用同一版本写入器：同一份文档只产生一个版本文件，散列即身份。 */
export async function commitDirectorModelDocument(files: ModelVersionFiles, nodeId: string, document: unknown) {
  const written = await writeModelVersion(files, nodeId, JSON.stringify(document));
  return { path: written.path, modelHash: written.sha, created: written.created };
}
