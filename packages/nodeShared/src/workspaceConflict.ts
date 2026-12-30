export const workspaceConflictMessage = "文件已被其他窗口修改";
export const workspaceBaselineMissingMessage = "这次保存还没有取得文件基线，未覆盖磁盘内容";
export const workspaceConflictActions = {
  reload: "重新加载（丢弃本地）",
  saveCopy: "另存副本",
};

// ACT: 节点包与配套应用共用同一套冲突判定；只按响应结构判断，避免引入 axios 依赖。
// EEXIST 表示“空 revision 排他新建时别人已创建”，说明本次保存没有基线；ESTALE 才是文件被别人改过。
export function workspaceConflictCode(error: unknown): "EEXIST" | "ESTALE" | "EBUSY" | undefined {
  const failure = error as { response?: { status?: number; data?: { data?: { code?: string } } } } | null;
  if (failure?.response?.status !== 409) return undefined;
  const code = failure.response.data?.data?.code;
  return code === "EEXIST" || code === "ESTALE" || code === "EBUSY" ? code : undefined;
}

export function isWorkspaceConflict(error: unknown) {
  return workspaceConflictCode(error) !== undefined;
}
