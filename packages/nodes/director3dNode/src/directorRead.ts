import type { SceneDocument } from "./scene";
import type { DirectorPlan, DirectorPlanItem } from "./sceneAnimation";
import { sha256Hex } from "./modelVersions";

/**
 * 导演文档的只读分段读取：主 Agent 与内部生成共用同一份纯读解析器。
 * ACT: 分段按 planId 解析目标方案/场景；分页令牌绑定版本、分区、方案与偏移，单项过大只返字段引用。
 */
export type DirectorReadSection = "scene" | "plan" | "history";

export type DirectorReadCursor = number | string;

export type DirectorReadInput = {
  section: DirectorReadSection;
  planId?: string;
  cursor?: DirectorReadCursor;
  limit?: number;
  /** 当前文档版本（宿主三元组摘要）；分页令牌绑定它，版本变了旧游标即失效。 */
  version?: string;
};

const defaultLimit = 10;
const maxLimit = 20;
const maxItemBytes = 65536;
/** 单页上限 64 KiB，为外层响应字段预留 2 KiB。 */
const pageBudgetBytes = maxItemBytes - 2048;
const cursorVersion = 1;

type PageCursor = { v: number; section: DirectorReadSection; planId: string; offset: number; version: string };

type ItemRef = {
  $ref: true;
  section: DirectorReadSection;
  index: number;
  planId?: string;
  bytes: number;
  sha256: string;
  fields: { path: string; bytes: number }[];
};

function cursorError() {
  return Object.assign(new Error("分页游标已过期，请重新读取；分页令牌绑定版本、分区与方案"), { code: "DIRECTOR_CURSOR_STALE", status: 409 });
}

function byteSize(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value) ?? "null").byteLength;
}

function encodeCursor(cursor: PageCursor) {
  return `v${cursorVersion}:${encodeURIComponent(JSON.stringify(cursor))}`;
}

function decodeCursor(value: DirectorReadCursor, expected: { section: DirectorReadSection; planId: string; version: string }) {
  if (typeof value === "number") {
    // 旧版数字游标只兼容首项 0；非首项无法确认版本、分区与方案，要求重新读取。
    if (value === 0) return 0;
    throw cursorError();
  }
  if (typeof value !== "string" || !value.startsWith(`v${cursorVersion}:`)) throw cursorError();
  let parsed: PageCursor;
  try {
    parsed = JSON.parse(decodeURIComponent(value.slice(`v${cursorVersion}:`.length))) as PageCursor;
  } catch {
    throw cursorError();
  }
  if (
    !parsed || parsed.v !== cursorVersion
    || parsed.section !== expected.section
    || (parsed.planId ?? "") !== expected.planId
    || parsed.version !== expected.version
    || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0
  ) throw cursorError();
  return parsed.offset;
}

async function itemReference(item: unknown, section: DirectorReadSection, index: number, planId?: string): Promise<ItemRef> {
  const json = JSON.stringify(item) ?? "null";
  const sha256 = await sha256Hex(json);
  const source = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : { value: item };
  return {
    $ref: true,
    section,
    index,
    ...(planId ? { planId } : {}),
    bytes: new TextEncoder().encode(json).byteLength,
    sha256,
    fields: Object.entries(source).map(([key, field]) => ({ path: key, bytes: byteSize(field) })),
  };
}

export function createDirectorReader(input: {
  scene: SceneDocument;
  plan: Partial<DirectorPlan>;
  plans?: readonly DirectorPlanItem[];
  /** 解析指定方案的不可变场景；缺省时 planning 分区使用传入的当前场景。 */
  planScenes?: ReadonlyMap<string, SceneDocument>;
}) {
  async function page<T>(items: readonly T[], options: { section: DirectorReadSection; planId?: string; cursor?: DirectorReadCursor; limit?: number; version: string; offsetLabel?: (index: number) => number }) {
    const size = Math.min(maxLimit, Math.max(1, options.limit ?? defaultLimit));
    const offset = options.cursor === undefined ? 0 : decodeCursor(options.cursor, { section: options.section, planId: options.planId ?? "", version: options.version });
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) throw cursorError();
    const chunk: unknown[] = [];
    let bytes = 2;
    let next = offset;
    while (next < items.length && chunk.length < size) {
      const item = items[next]!;
      const itemBytes = byteSize(item);
      // 超大项只返字段引用；引用很小，始终可放进当前页。
      if (itemBytes > pageBudgetBytes) {
        const reference = await itemReference(item, options.section, options.offsetLabel ? options.offsetLabel(next) : next, options.planId);
        const referenceBytes = byteSize(reference);
        if (chunk.length && bytes + referenceBytes + 1 > pageBudgetBytes) break;
        chunk.push(reference);
        bytes += referenceBytes + 1;
        next += 1;
        continue;
      }
      if (chunk.length && bytes + itemBytes + 1 > pageBudgetBytes) break;
      chunk.push(structuredClone(item));
      bytes += itemBytes + 1;
      next += 1;
    }
    const nextCursor = next < items.length ? encodeCursor({ v: cursorVersion, section: options.section, planId: options.planId ?? "", offset: next, version: options.version }) : undefined;
    return { items: chunk, total: items.length, ...(nextCursor !== undefined ? { nextCursor } : {}) };
  }

  async function readPlanFull(plan: DirectorPlanItem, section: "history", version: string) {
    const json = JSON.stringify(plan);
    const bytes = new TextEncoder().encode(json).byteLength;
    const planId = plan.id;
    // 单项超过单页预算：只返字段引用，可凭 section + planId 定位。
    if (bytes > pageBudgetBytes) {
      const reference = await itemReference(plan, section, 0, planId);
      return { section, planId, plans: [reference], total: 1, ...(version ? {} : {}) };
    }
    return { section, planId, plans: [structuredClone(plan)], total: 1 };
  }

  return {
    async read(request: DirectorReadInput) {
      const version = request.version ?? "";
      const planId = request.planId ?? "";
      if (request.section === "scene") {
        const scene = (planId && input.planScenes?.get(planId)) || input.scene;
        return { section: "scene" as const, ...(planId ? { planId } : {}), ...(await page(scene.objectList, { section: "scene", ...(planId ? { planId } : {}), ...(request.cursor !== undefined ? { cursor: request.cursor } : {}), ...(request.limit !== undefined ? { limit: request.limit } : {}), version })) };
      }
      if (request.section === "plan") {
        const tracks = input.plan.tracks ?? [];
        const planMeta = { name: input.plan.name, duration: input.plan.duration, cameraFrames: input.plan.cameraFrames?.length ?? 0 };
        return { section: "plan" as const, ...(planId ? { planId } : {}), ...(await page(tracks, { section: "plan", ...(planId ? { planId } : {}), ...(request.cursor !== undefined ? { cursor: request.cursor } : {}), ...(request.limit !== undefined ? { limit: request.limit } : {}), version })), plan: planMeta };
      }
      const plans = input.plans ?? [];
      if (planId) {
        const selected = plans.find(plan => plan.id === planId);
        if (!selected) throw Object.assign(new Error("历史方案不存在，请从摘要中选择有效 planId"), { code: "directorPlanMissing", status: 404 });
        return readPlanFull(selected, "history", version);
      }
      // 未指定方案：返回方案摘要列表（不含完整文档），按版本令牌分页。
      const summaries = plans.map(plan => ({ id: plan.id, name: plan.name, duration: plan.duration, sceneRef: plan.sceneRef }));
      return { section: "history" as const, ...(await page(summaries, { section: "history", ...(request.cursor !== undefined ? { cursor: request.cursor } : {}), ...(request.limit !== undefined ? { limit: request.limit } : {}), version })) };
    },
  };
}
