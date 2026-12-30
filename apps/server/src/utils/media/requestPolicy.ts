/**
 * 生成请求策略：参考素材限额与模型回退选择。
 * ACT: 只放可纯算的判定，依赖由调用方注入；本模块不导入 generation，避免两端互相引用。
 */
export type ReferenceLimits = { image?: number; video?: number; audio?: number };

/** 从模型 mode 数组解析参考素材上限；没有声明时返回 undefined。 */
export function referenceLimits(mode: unknown): ReferenceLimits | undefined {
  if (!Array.isArray(mode)) return undefined;
  const limits: ReferenceLimits = {};
  for (const entry of mode) {
    if (!Array.isArray(entry)) continue;
    for (const token of entry) {
      const matched = typeof token === "string" ? /^(image|video|audio)Reference:(\d+)$/.exec(token) : null;
      if (!matched) continue;
      const type = matched[1] as keyof ReferenceLimits;
      limits[type] = Math.max(limits[type] ?? 0, Number(matched[2]));
    }
  }
  return Object.keys(limits).length ? limits : undefined;
}

/** 回退选择：显式指定 → 保存的偏好 → 唯一匹配模型；不唯一时给出候选，不静默任选。 */
export type FallbackSelection<TModel> =
  | { kind: "explicit"; model: TModel }
  | { kind: "preference"; model: TModel }
  | { kind: "single"; model: TModel }
  | { kind: "none" }
  | { kind: "ambiguous"; models: TModel[] };

export function selectFallbackModel<TModel extends { providerId: string; modelId: string; type: string }>(input: {
  mediaType: "image" | "video";
  request: { providerId?: string; modelId?: string };
  models: readonly TModel[];
  preference?: { providerId?: string; modelId?: string };
  fits: (model: TModel) => boolean;
}): FallbackSelection<TModel> {
  const candidates = input.models.filter(model => model.type === input.mediaType);
  if (input.request.providerId || input.request.modelId) {
    const explicit = candidates.find(model => model.providerId === input.request.providerId && model.modelId === input.request.modelId);
    return explicit ? { kind: "explicit", model: explicit } : { kind: "none" };
  }
  const preferred = input.preference;
  if (preferred?.providerId || preferred?.modelId) {
    const model = candidates.find(item => item.providerId === preferred.providerId && item.modelId === preferred.modelId);
    // ACT: 保存的偏好也只是偏好，必须同样通过能力匹配；不匹配时不能绕过判定。
    if (model && input.fits(model)) return { kind: "preference", model };
  }
  const fitted = candidates.filter(model => input.fits(model));
  if (fitted.length === 1) return { kind: "single", model: fitted[0]! };
  if (!fitted.length) return { kind: "none" };
  return { kind: "ambiguous", models: fitted };
}

/**
 * 回退解析宿主：真正实现仍由生成入口提供，这里只做装配与导出。
 * ACT: 用注入替代反向导入 generation，两端各自只依赖这个叶模块。
 */
export type WithProviderModel<T> = T & { providerId: string; modelId: string };

export type RequestPolicyFallbackHost = {
  resolveFallback<T extends { providerId?: string; modelId?: string }>(request: T, mediaType: "image" | "video"): Promise<WithProviderModel<T>>;
};

let fallbackHost: RequestPolicyFallbackHost | undefined;

export function registerRequestPolicyFallbackHost(host: RequestPolicyFallbackHost) {
  fallbackHost = host;
}

export async function resolveMediaRequestWithFallback<T extends { providerId?: string; modelId?: string }>(request: T, mediaType: "image" | "video"): Promise<WithProviderModel<T>> {
  if (!fallbackHost) throw Object.assign(new Error("媒体请求回退策略尚未装配"), { code: "REQUEST_POLICY_UNMOUNTED" });
  return fallbackHost.resolveFallback(request, mediaType);
}
