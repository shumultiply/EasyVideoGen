/**
 * 导演模型读取状态：空节点、加载中、加载失败、可用必须可区分。
 * ACT: 加载失败不能返回空摘要冒充“还没有模型”；未配置模型才是 empty。
 */
export type DirectorModelLoadState =
  | { state: "empty" }
  | { state: "loading" }
  | { state: "modelUnavailable"; code: "modelUnavailable"; message: string }
  | { state: "ready" };

export function directorModelLoadState(input: {
  modelPath?: string;
  modelSnapshot?: unknown;
  loadError?: string;
  loading?: boolean;
}): DirectorModelLoadState {
  if (input.loadError) return { state: "modelUnavailable", code: "modelUnavailable", message: input.loadError };
  if (input.loading) return { state: "loading" };
  if (!input.modelPath && input.modelSnapshot === undefined) return { state: "empty" };
  return { state: "ready" };
}
