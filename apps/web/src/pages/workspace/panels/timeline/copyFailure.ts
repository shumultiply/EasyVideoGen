/**
 * 另存副本失败的统一提示：正文固定一句话，原始路径与异常只进可折叠技术详情。
 * ACT: 不进正文的原始信息包括工作区绝对路径、堆栈和错误码，避免把 /tmp 之类内部路径暴露给用户。
 */
export type CopyFailureNotice = {
  message: string;
  detail: string;
  /** 技术详情默认折叠，展开后才可见。 */
  collapsed: true;
};

const copyFailureMessage = "副本未保存，请检查工作区后重试";

/** 从错误里提取技术详情：只保留原始信息，不拼接进正文。 */
export function copyFailureDetail(error: unknown) {
  if (error instanceof Error) return error.stack || error.message;
  return String(error);
}

export function copyFailureNotice(error: unknown): CopyFailureNotice {
  return { message: copyFailureMessage, detail: copyFailureDetail(error), collapsed: true };
}

/** 副本写入结果：失败只给统一可展示文案，正文里不含原始路径。 */
export function copyWriteOutcome(error?: unknown) {
  if (!error) return { ok: true as const };
  return { ok: false as const, notice: copyFailureNotice(error) };
}
