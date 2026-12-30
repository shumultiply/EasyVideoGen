import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { createReadStream, stat, withFileAccess } from "@easyvideogen/file";

/**
 * 素材文件内容 hash（sha256 over bytes）。
 * ACT: 制作记录登记与独立审查使用同一算法；缓存只按 path + size + mtime/ctime 命中，
 * 首次必须真实流式读取（视频可能很大，不能整段进内存）。
 * ACT: 证据用途传 `{ fresh: true }` 强制真实重读字节且不写缓存——导出源证据不能只靠 stat 命中，
 * 否则同尺寸同 mtime 的替换会被误判为“内容未变”。fresh 读取的 digest 是本次实际读到的字节；
 * 读取前后不做“先 stat 再复用”的假设，也不把证据结果写进按 stat 命中的缓存，避免污染普通路径。
 */
type ContentHashCacheEntry = { size: number; mtimeMs: number; ctimeMs: number; hash: string };

const contentHashCache = new Map<string, ContentHashCacheEntry>();
const contentHashCacheLimit = 500;

export async function fileContentHash(path: string, options: { fresh?: boolean } = {}) {
  const target = resolve(path);
  const info = await stat(target);
  if (!info.isFile()) throw Object.assign(new Error(`素材不是文件：${path}`), { code: "AGENT_MEDIA_EVIDENCE_MISSING" });
  if (!options.fresh) {
    const cached = contentHashCache.get(target);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs) return cached.hash;
  }
  const hash = createHash("sha256");
  await withFileAccess([target], "read", async () => {
    for await (const chunk of createReadStream(target)) hash.update(chunk as Buffer);
  });
  const digest = hash.digest("hex");
  // ACT: 强制重读（证据用途）只返回本次字节结果，不写缓存；普通路径仍按读取前 stat 写缓存。
  if (options.fresh) return digest;
  contentHashCache.set(target, { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, hash: digest });
  if (contentHashCache.size > contentHashCacheLimit) {
    const oldest = contentHashCache.keys().next().value;
    if (oldest) contentHashCache.delete(oldest);
  }
  return digest;
}

export type ReferenceContentHash = { kind: string; path: string; subjectId?: string; hash: string };

/** 工作区相对路径判定：与独立审查读取参考素材同一口径，绝对路径/协议前缀/.. 一律不读取。 */
function isSafeReferencePath(path: string) {
  return Boolean(path) && !isAbsolute(path) && !/^[a-z][a-z\d+.-]*:/i.test(path)
    && !path.replaceAll("\\", "/").split("/").some(part => part === ".." || part === "");
}

/**
 * 参考素材内容 hash（素材登记与独立审查共用同一算法与同一份来源）。
 * ACT：同一路径换内容得到新 hash；读不到/越界的参考记空串而不是伪造内容，
 * 下游必须以“缺证据”处理（重新核验，不能复用旧结论）。
 */
export async function referenceContentHashes(cwd: string, references: readonly { kind: string; path: string; subjectId?: string }[] | undefined): Promise<ReferenceContentHash[]> {
  const result: ReferenceContentHash[] = [];
  for (const reference of references ?? []) {
    const hash = isSafeReferencePath(reference.path)
      ? await fileContentHash(resolve(cwd, reference.path)).catch(() => "")
      : "";
    result.push({
      kind: reference.kind,
      path: reference.path,
      ...(reference.subjectId ? { subjectId: reference.subjectId } : {}),
      hash,
    });
  }
  return result.sort((left, right) => left.path.localeCompare(right.path) || left.kind.localeCompare(right.kind));
}
