import { timelineEffectDefinitions } from "@easyvideogen/node-shared/timeline";

export const effectFavoritesStorageKey = "easyvideogen.timelineEffectFavorites";
export const effectRecentStorageKey = "easyvideogen.timelineEffectRecent";
export const maxRecentEffects = 6;

export interface EffectPreferenceSnapshot {
  favorites: readonly string[];
  recent: readonly string[];
}

export interface EffectPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface EffectPreferences {
  favorites: string[];
  recent: string[];
}

const knownEffectIds = new Set(timelineEffectDefinitions.map(def => def.id));

/** localStorage 在隐私模式或跨源限制下可能取不到；取不到时退化为模块内存，重新挂载面板后仍可读取。 */
const memoryPreferences: EffectPreferences = { favorites: [], recent: [] };

function defaultStorage(): EffectPreferenceStorage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

function resolveStorage(storage: EffectPreferenceStorage | null | undefined): EffectPreferenceStorage | undefined {
  return storage === undefined ? defaultStorage() : storage ?? undefined;
}

function cloneMemoryPreferences(): EffectPreferences {
  return { favorites: [...memoryPreferences.favorites], recent: [...memoryPreferences.recent] };
}

function parseStoredIds(raw: string | null): string[] {
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!knownEffectIds.has(id) || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

/** 读取收藏列表：非法 JSON、非数组、非字符串项与已下线效果 id 全部丢弃。 */
export function parseEffectFavorites(raw: string | null): string[] {
  return parseStoredIds(raw);
}

/** 读取最近使用列表：同收藏清洗规则，并按上限截断。 */
export function parseRecentEffects(raw: string | null): string[] {
  return parseStoredIds(raw).slice(0, maxRecentEffects);
}

/** 切换收藏：已收藏则移除，未收藏追加到末尾；未知 id 保持原样。 */
export function toggleEffectFavorite(favorites: readonly string[], id: string): string[] {
  if (!knownEffectIds.has(id)) return [...favorites];
  return favorites.includes(id) ? favorites.filter(item => item !== id) : [...favorites, id];
}

/** 记录最近使用：重复使用移到最前，超过上限淘汰最旧；未知 id 保持原样。 */
export function pushRecentEffect(recent: readonly string[], id: string): string[] {
  if (!knownEffectIds.has(id)) return [...recent];
  return [id, ...recent.filter(item => item !== id)].slice(0, maxRecentEffects);
}

function writePreferenceList(storage: EffectPreferenceStorage | undefined, key: string, ids: readonly string[]): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(ids));
  } catch {
    // ACT: 存储不可写时只保留内存状态，本次会话内功能仍可用。
  }
}

function readPreferenceList(
  storage: EffectPreferenceStorage | undefined,
  key: string,
  parse: (raw: string | null) => string[],
): string[] | undefined {
  let raw: string | null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {
    return undefined;
  }
  const ids = parse(raw);
  // ACT: 读到脏数据时回写清洗结果，旧键自动收敛为当前格式；回写失败不影响本次读取。
  if (raw !== null && JSON.stringify(ids) !== raw) writePreferenceList(storage, key, ids);
  return ids;
}

export function readEffectPreferences(storage?: EffectPreferenceStorage | null): EffectPreferences {
  const target = resolveStorage(storage);
  if (!target) return cloneMemoryPreferences();
  const favorites = readPreferenceList(target, effectFavoritesStorageKey, parseEffectFavorites);
  const recent = readPreferenceList(target, effectRecentStorageKey, parseRecentEffects);
  if (favorites) memoryPreferences.favorites = [...favorites];
  if (recent) memoryPreferences.recent = [...recent];
  return {
    favorites: favorites ?? [...memoryPreferences.favorites],
    recent: recent ?? [...memoryPreferences.recent],
  };
}

export function writeEffectFavorites(favorites: readonly string[], storage?: EffectPreferenceStorage | null): void {
  memoryPreferences.favorites = [...favorites];
  writePreferenceList(resolveStorage(storage), effectFavoritesStorageKey, favorites);
}

export function writeRecentEffects(recent: readonly string[], storage?: EffectPreferenceStorage | null): void {
  memoryPreferences.recent = [...recent];
  writePreferenceList(resolveStorage(storage), effectRecentStorageKey, recent);
}
