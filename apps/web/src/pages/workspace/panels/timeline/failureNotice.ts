/**
 * 失败提示：一句可读中文 + 可折叠技术详情。
 * ACT: 展开前正文不含 errno、堆栈或工作区路径；技术细节只在展开后出现。
 */
export type FailureNotice = { message: string; detail: string; collapsed: true };

/** 去掉正文里可能出现的 errno/堆栈/路径片段，只保留可读描述。 */
export function readableMessage(message: string) {
  const withoutStack = message.split("\n")[0] ?? "";
  const withoutErrno = withoutStack.replace(/\b(E[A-Z]{3,}|errno|ENOENT|EACCES|EPERM|EBUSY)\b:?\s*/g, "");
  const withoutPaths = withoutErrno.replace(/(?:[A-Za-z]:)?[\\/][\w.\-/\\]+/g, "");
  const cleaned = withoutPaths.replace(/\s{2,}/g, " ").trim().replace(/[:：]\s*$/, "");
  return cleaned || "操作没有完成，请稍后重试";
}

/** 冲突副本另存失败：正文固定可操作一句话，原始异常进折叠详情。 */
export function conflictCopyNotice(error: unknown): FailureNotice {
  const detail = error instanceof Error ? error.stack || error.message : String(error);
  return { message: "冲突副本未保存，请检查工作区后重试；原时间轴没有被修改", detail, collapsed: true };
}
