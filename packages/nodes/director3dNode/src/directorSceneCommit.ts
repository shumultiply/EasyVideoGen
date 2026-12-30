/**
 * 场景引用的两阶段提交：先写不可变版本，再由画布 CAS 切换引用。
 * ACT: 文本身不是提交；只有画布确认后才公布新引用，失败保留旧引用并清理未引用版本。
 */
export type DirectorSceneCommitBase = { modelHash: string; canvasRevision?: string };

export type DirectorSceneCommitResult = { path: string; modelHash: string; transactionId: string };

function commitError(code: string, message: string, status = 409, data?: unknown) {
  return Object.assign(new Error(message), { code, status, ...(data !== undefined ? { data } : {}) });
}

function sameBase(current: DirectorSceneCommitBase, base: DirectorSceneCommitBase) {
  return current.modelHash === base.modelHash && (current.canvasRevision ?? "") === (base.canvasRevision ?? "");
}

export async function commitDirectorScene(input: {
  current: DirectorSceneCommitBase;
  base: DirectorSceneCommitBase;
  writeVersion: () => Promise<{ path: string; modelHash: string; created?: boolean }>;
  saveCanvas: (next: { path: string; modelHash: string }) => Promise<void>;
  discardVersion?: (path: string) => Promise<void>;
  /** 复用已有不可变版本但引用没有切过去时登记待核对引用；共享版本不能被即时删除。 */
  onPendingReference?: (reference: { path: string; modelHash: string }) => void | Promise<void>;
}): Promise<DirectorSceneCommitResult> {
  // 同基线并发提交：已经有人推进过引用时，后到者必须在写版本前失败。
  if (!sameBase(input.current, input.base)) throw commitError("DIRECTOR_SCENE_BASE_CONFLICT", "场景基线已被另一窗口修改，本次没有提交；请重新读取");
  const version = await input.writeVersion();
  try {
    await input.saveCanvas(version);
  } catch (error) {
    // ACT: 本次新建且未引用的版本可以清理；复用已有版本说明别的引用仍在用，只能登记待核对，不能删除。
    const pendingReference = version.created === false ? { path: version.path, modelHash: version.modelHash } : undefined;
    if (pendingReference) {
      // ACT: 待核对引用记录失败不掩盖原始画布错误，共享版本本身保持不动。
      try { await input.onPendingReference?.(pendingReference); } catch { /* 记录失败留给调用方回执 */ }
    } else {
      await input.discardVersion?.(version.path).catch(() => {});
    }
    const code = (error as { code?: string } | undefined)?.code === "WORKSPACE_CONFLICT" ? "DIRECTOR_SCENE_CANVAS_CONFLICT" : "DIRECTOR_SCENE_CANVAS_FAILED";
    throw commitError(code, "画布引用没有提交成功，旧引用保持不变；请重新读取后再试", 409, pendingReference ? { pendingReference } : undefined);
  }
  return { path: version.path, modelHash: version.modelHash, transactionId: `director-commit-${crypto.randomUUID()}` };
}
