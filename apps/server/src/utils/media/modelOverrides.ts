import { mkdir, readFile, rename, writeAtomic } from "@easyvideogen/file";
import { dirname, join } from "node:path";
import conf from "@/utils/conf";

export type MediaCapabilitySource = "static" | "discovered" | "user";

export type MediaModelConfig = {
  id: string;
  label: string;
  type: "text" | "image" | "video" | "audio";
  capabilitySource?: MediaCapabilitySource;
  capabilitiesUnknown?: boolean;
  [key: string]: unknown;
};

type ProviderModelOverride = {
  models: MediaModelConfig[];
  /** 用户删除的内置静态模型；发现结果不得把这些模型重新加回。 */
  removed: string[];
  updatedAt: string;
};

type OverrideFile = Record<string, ProviderModelOverride>;

let writeQueue = Promise.resolve();

function overlayPath() {
  // ACT: 与 settings.json 同目录但独立存放，避免前端整包保存 settings 时覆盖发现/手改结果。
  return join(dirname(conf.path), "media-model-overrides.json");
}

function validModel(value: unknown): value is MediaModelConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const model = value as Record<string, unknown>;
  return typeof model.id === "string" && !!model.id.trim()
    && typeof model.label === "string" && !!model.label.trim()
    && (model.type === "text" || model.type === "image" || model.type === "video" || model.type === "audio");
}

function validSource(value: unknown): value is MediaCapabilitySource {
  return value === "static" || value === "discovered" || value === "user";
}

async function readOverrideFile(): Promise<OverrideFile> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(overlayPath(), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // ACT: 覆盖文件损坏时先备份原文件再按空配置启动，宁可丢弃本次读取也不能静默丢失用户手改结果。
    const backup = `${overlayPath()}.${Date.now()}.bak`;
    await rename(overlayPath(), backup).catch(failure => {
      console.warn(`媒体模型覆盖配置损坏且备份失败：${overlayPath()} → ${backup}`, failure);
    });
    console.warn(`媒体模型覆盖配置损坏，已按空配置启动，原文件备份为：${backup}`, error);
    return {};
  }
  const result: OverrideFile = {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
  for (const [providerId, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const models = Array.isArray(record.models) ? record.models.filter(validModel).map(model => ({
      ...model,
      capabilitySource: validSource(model.capabilitySource) ? model.capabilitySource : "discovered",
    })) : [];
    const removed = Array.isArray(record.removed) ? record.removed.filter((id): id is string => typeof id === "string" && !!id) : [];
    result[providerId] = {
      models,
      removed: [...new Set(removed)],
      updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
    };
  }
  return result;
}

async function writeOverrideFile(file: OverrideFile) {
  await mkdir(dirname(overlayPath()), { recursive: true });
  await writeAtomic(overlayPath(), JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
}

function serialized<T>(operation: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(operation, operation);
  writeQueue = run.then(() => {}, () => {});
  return run;
}

function stripSource<T extends Record<string, unknown>>(model: T) {
  const copy = { ...model };
  delete copy.capabilitySource;
  delete copy.capabilitiesUnknown;
  return copy;
}

/** 递归按 key 排序后再序列化，避免对象键顺序不同被误判为内容变化。 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort()
      .filter(key => record[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameModel(left: Record<string, unknown>, right: Record<string, unknown>) {
  return stableStringify(stripSource(left)) === stableStringify(stripSource(right));
}

const capabilityFields = ["adapter", "mode", "audio", "durationResolutionMap", "imageSizes", "imageRatios", "ratios", "referenceLimits", "defaults", "disabledParams", "mismatchPolicy", "voices"];

function capabilitiesResolved(model: Record<string, unknown>, baseline?: Record<string, unknown>) {
  return capabilityFields.some(field => model[field] !== undefined
    && stableStringify(model[field]) !== stableStringify(baseline?.[field]));
}

function normalizeModel(model: MediaModelConfig): MediaModelConfig {
  const { capabilityHint, ...rest } = model;
  return { ...rest, ...(typeof capabilityHint === "string" && !rest.discoveryHint ? { discoveryHint: capabilityHint } : {}) };
}

function modelSource(value: unknown, builtIn: boolean, fallback: MediaCapabilitySource): MediaCapabilitySource {
  const source = validSource(value) ? value : fallback;
  // 内置能力只属于随应用安装的供应商；用户自建供应商即使声明 static 也按手动配置展示。
  return !builtIn && source === "static" ? "user" : source;
}

/** 合并静态能力表与持久化覆盖：静态模型优先保留，用户手改覆盖静态，发现模型追加在后。 */
export async function mergeMediaModelOverrides(providerId: string, staticModels: readonly MediaModelConfig[], builtIn: boolean): Promise<MediaModelConfig[]> {
  const file = await readOverrideFile();
  const overlay = file[providerId];
  const removed = new Set(overlay?.removed ?? []);
  const result = new Map<string, MediaModelConfig>();
  for (const model of staticModels) {
    if (!validModel(model) || removed.has(model.id)) continue;
    result.set(model.id, { ...normalizeModel(model), capabilitySource: modelSource(model.capabilitySource, builtIn, builtIn ? "static" : "user") });
  }
  for (const model of overlay?.models ?? []) {
    if (!validModel(model)) continue;
    result.set(model.id, { ...normalizeModel(model), capabilitySource: modelSource(model.capabilitySource, builtIn, "discovered") });
  }
  return [...result.values()];
}

/** 保存发现结果：只更新未手改的发现模型，静态能力与用户手改保持原样。 */
export async function saveDiscoveredMediaModels(providerId: string, discovered: readonly MediaModelConfig[], staticModels: readonly MediaModelConfig[]) {
  return serialized(async () => {
    const file = await readOverrideFile();
    const previous = file[providerId];
    const staticIds = new Set(staticModels.map(model => model.id));
    const userModels = (previous?.models ?? []).filter(model => model.capabilitySource === "user");
    const userIds = new Set(userModels.map(model => model.id));
    const previousDiscovered = new Map((previous?.models ?? [])
      .filter(model => model.capabilitySource !== "user")
      .map(model => [model.id, model]));
    const removed = new Set(previous?.removed ?? []);
    const next: MediaModelConfig[] = [...userModels];
    for (const model of discovered) {
      if (!validModel(model) || staticIds.has(model.id) || userIds.has(model.id) || removed.has(model.id)) continue;
      const prior = previousDiscovered.get(model.id);
      next.push({
        ...(prior ?? {}),
        ...model,
        capabilitySource: "discovered",
        capabilitiesUnknown: prior?.capabilitiesUnknown ?? true,
      });
    }
    file[providerId] = { models: next, removed: [...removed], updatedAt: new Date().toISOString() };
    await writeOverrideFile(file);
  });
}

/**
 * 保存用户编辑：与静态/已发现基线比较，只有改动的模型标记 user。
 * 未改动的静态模型不进入覆盖文件；用户删除的静态模型记录为 removed。
 */
export async function saveUserMediaModels(providerId: string, incoming: readonly MediaModelConfig[], staticModels: readonly MediaModelConfig[]) {
  return serialized(async () => {
    const file = await readOverrideFile();
    const previous = file[providerId];
    const previousById = new Map((previous?.models ?? []).map(model => [model.id, model]));
    const staticById = new Map(staticModels.map(model => [model.id, model]));
    const next: MediaModelConfig[] = [];
    for (const item of incoming) {
      if (!validModel(item)) continue;
      const model = { ...item };
      const staticModel = staticById.get(model.id);
      const prior = previousById.get(model.id);
      const baseline = staticModel ?? prior;
      if (baseline && sameModel(model, baseline)) {
        if (staticModel) continue;
        next.push({ ...model, capabilitySource: prior?.capabilitySource ?? "discovered" });
        continue;
      }
      // ACT: 只有补全能力字段或显式确认后才清掉“参数未确认”，只改名称等字段仍保留提示。
      const wasUnknown = item.capabilitiesUnknown === true || baseline?.capabilitiesUnknown === true;
      if (wasUnknown && item.capabilitiesUnknown !== false && !capabilitiesResolved(model, baseline)) model.capabilitiesUnknown = true;
      else delete model.capabilitiesUnknown;
      next.push({ ...model, capabilitySource: "user" });
    }
    const incomingIds = new Set(incoming.map(model => model.id));
    const removed = new Set<string>();
    for (const model of staticModels) if (!incomingIds.has(model.id)) removed.add(model.id);
    for (const model of previous?.models ?? []) if (!incomingIds.has(model.id)) removed.add(model.id);
    for (const id of previous?.removed ?? []) if (!incomingIds.has(id)) removed.add(id);
    file[providerId] = {
      models: next,
      removed: [...removed],
      updatedAt: new Date().toISOString(),
    };
    await writeOverrideFile(file);
  });
}

export async function deleteMediaModelOverrides(providerId: string) {
  return serialized(async () => {
    const file = await readOverrideFile();
    if (!Object.hasOwn(file, providerId)) return;
    delete file[providerId];
    await writeOverrideFile(file);
  });
}
