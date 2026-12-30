/**
 * 草稿修改的公开限额：整批按 UTF-8 体积与操作条数分开报错。
 * ACT: 超限在应用前整批拒绝，草稿散列保持不变；错误带字段定位，调用方不用再猜。
 */
export const directorDraftMaxBytes = 500000;
export const directorDraftMaxOperations = 100;

export function directorDraftByteLength(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function assertDirectorDraftLimits(input: { operations: unknown[]; document?: unknown }) {
  if (input.operations.length > directorDraftMaxOperations) {
    throw Object.assign(new Error(`一次最多提交 ${directorDraftMaxOperations} 项修改，本次共 ${input.operations.length} 项`), {
      code: "tooManyOps",
      status: 400,
      fieldPath: "operations",
      limit: directorDraftMaxOperations,
    });
  }
  const bytes = directorDraftByteLength({ operations: input.operations, ...(input.document !== undefined ? { document: input.document } : {}) });
  if (bytes > directorDraftMaxBytes) {
    throw Object.assign(new Error(`草稿或工具参数超过 500 KB（当前 ${bytes} 字节），请精简场景或关键帧`), {
      code: "tooLarge",
      status: 400,
      fieldPath: "operations",
      limit: directorDraftMaxBytes,
      bytes,
    });
  }
  return { bytes, count: input.operations.length };
}
