type CanvasCallRequest = { name?: unknown; args?: unknown };

type CacheableCanvas = {
  id?: string;
  call: (...args: any[]) => Promise<unknown>;
};

type CanvasReadScope = { scopeId: string; calls: Map<string, Promise<unknown>> };

const canvasReadSnapshots = new Map<string, Map<string, CanvasReadScope>>();
const cacheableReadCalls = new Set(["findCanvasNodes", "getCanvasNodes", "getCanvasEdges"]);

function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map(key => `${JSON.stringify(key)}:${stableKey((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function scopeMapOf(canvasId: string) {
  let scopes = canvasReadSnapshots.get(canvasId);
  if (!scopes) {
    scopes = new Map();
    canvasReadSnapshots.set(canvasId, scopes);
  }
  return scopes;
}

/**
 * 在一次工具调用内共享画布读取结果：同一请求只读取一次，写调用或调用结束即失效。
 * scopeId 使用工具调用 id，不跨模型请求/工具调用缓存，避免读取旧画布。
 */
export function withCanvasReadSnapshot<T extends CacheableCanvas>(canvas: T | undefined, scopeId: string | undefined): T | undefined {
  if (!canvas || !canvas.id || !scopeId) return canvas;
  const canvasId = canvas.id;
  return {
    ...canvas,
    call: (request: CanvasCallRequest, signal?: AbortSignal) => {
      const name = typeof request?.name === "string" ? request.name : "";
      if (!cacheableReadCalls.has(name)) {
        clearCanvasReadSnapshot(canvasId, scopeId);
        return (canvas.call as (request: CanvasCallRequest, signal?: AbortSignal) => Promise<unknown>)(request, signal);
      }
      const scopes = scopeMapOf(canvasId);
      const existing = scopes.get(scopeId);
      // 异常中止可能来不及清理；限制单画布保留的旧调用快照数量。
      if (!existing && scopes.size >= 8) {
        const oldest = scopes.keys().next().value;
        if (oldest) scopes.delete(oldest);
      }
      const scope = existing ?? { scopeId, calls: new Map<string, Promise<unknown>>() };
      if (!existing) scopes.set(scopeId, scope);
      const key = `${name}\u0000${stableKey(request.args)}`;
      const cached = scope.calls.get(key);
      if (cached) return cached;
      let pending: Promise<unknown>;
      pending = (canvas.call as (request: CanvasCallRequest, signal?: AbortSignal) => Promise<unknown>)(request, signal).catch(error => {
        if (scope.calls.get(key) === pending) scope.calls.delete(key);
        throw error;
      });
      scope.calls.set(key, pending);
      return pending;
    },
  } as T;
}

export function clearCanvasReadSnapshot(canvasId: string | undefined, scopeId: string | undefined) {
  if (!canvasId || !scopeId) return;
  const scopes = canvasReadSnapshots.get(canvasId);
  if (!scopes) return;
  scopes.delete(scopeId);
  if (!scopes.size) canvasReadSnapshots.delete(canvasId);
}
