export const workspaceConflictMessage = "文件已被其他窗口修改";
export const workspaceConflictActions = {
  reload: "重新加载（丢弃本地）",
  saveCopy: "另存副本",
};

// ACT: 节点包与配套应用共用同一套冲突判定；只按响应结构判断，避免引入 axios 依赖。
// EEXIST 表示“空 revision 排他新建时别人已创建”，同样是并发冲突，必须进入覆盖/重载选择而不是当成普通失败。
export function isWorkspaceConflict(error: unknown) {
  const failure = error as { response?: { status?: number; data?: { data?: { code?: string } } } } | null;
  return failure?.response?.status === 409
    && ["ESTALE", "EEXIST"].includes(failure.response.data?.data?.code ?? "");
}