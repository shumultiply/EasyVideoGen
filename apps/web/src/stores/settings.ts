import axios from "axios";
import { normalizeLocale } from "@easyvideogen/i18n";
import { computed, nextTick, ref, watch } from "vue";
import { ElMessage } from "element-plus";
import { invalidateNodeModels } from "@easyvideogen/nodes-scaffold/nodeAi";
import { canvasShortcutFields, defaultCanvasShortcuts, getShortcutBindings, isShortcutAllowed, normalizeShortcut, type CanvasShortcuts } from "@/lib/canvasShortcuts";
import { normalizeNodeMenu, type StoredNodeMenuItem } from "@easyvideogen/server/nodeMenu";
import { languageProviders } from "@easyvideogen/providers";
import type { ReasoningEfforts, ThinkingLevel } from "@easyvideogen/server/modelReasoning";
import "element-plus/es/components/message/style/css";

export const settings = ref<Record<string, unknown>>({});
// ACT: 页面在 loadSettings 完成后才挂载，加载标记仅保留在设置初始化与自动保存内部。
let settingsReady = false;
let settingsRevision = 0;
let savedSnapshot = "{}";
let saveQueue = Promise.resolve();
let applyingSettings = false;

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function asSettingsRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// 以最近一次与服务端对齐的快照为基准，只把本页改过、且服务端没改过的字段合并回去。
function mergeSettings(baseJson: string, local: Record<string, unknown>, remote: Record<string, unknown>) {
  const base = asSettingsRecord(JSON.parse(baseJson));
  const merged: Record<string, unknown> = { ...remote };
  let localChanged = false;
  let conflict = false;
  for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
    const localChangedKey = !sameJson(base[key], local[key]) || Object.hasOwn(base, key) !== Object.hasOwn(local, key);
    if (!localChangedKey) continue;
    localChanged = true;
    const remoteChangedKey = !sameJson(base[key], remote[key]) || Object.hasOwn(base, key) !== Object.hasOwn(remote, key);
    if (remoteChangedKey && !sameJson(local[key], remote[key])) {
      conflict = true;
      continue;
    }
    if (Object.hasOwn(local, key)) merged[key] = local[key];
    else delete merged[key];
  }
  return { merged, localChanged, conflict };
}

type SettingsResponse = { settings: Record<string, unknown>; revision: number };

async function fetchSettings() {
  const { data } = await axios.get<{ code: number; data: SettingsResponse | null }>("/api/settings/get", { headers: { "Cache-Control": "no-cache", "x-easyvideogen-workspace": "1" } });
  if (data.code !== 200 || !data.data || typeof data.data !== "object" || Array.isArray(data.data) || typeof data.data.settings !== "object"
    || data.data.settings === null || Array.isArray(data.data.settings) || !Number.isSafeInteger(data.data.revision) || data.data.revision < 0) {
    throw new Error("读取设置失败");
  }
  return data.data;
}

export const settingsStorage = {
  getItem(key: string) {
    const stores = settings.value.stores as Record<string, unknown> | undefined;
    if (stores && Object.hasOwn(stores, key)) return JSON.stringify(stores[key]);
    // ACT: 只迁移当前来源可读取的旧缓存，保留原值；不同端口的 localStorage 不能互读。
    const value = localStorage.getItem(key);
    if (value !== null) settingsStorage.setItem(key, value);
    return value;
  },
  setItem(key: string, value: string) {
    settings.value.stores = { ...(settings.value.stores as Record<string, unknown> | undefined), [key]: JSON.parse(value) };
  },
};

const defaultUiSettings = { theme: "light", language: "system", primaryColor: "#D91B39", fontScale: 100, radius: 8, startupAnimation: true };
export const uiSettings = computed(() => {
  const raw = settings.value.ui;
  const ui = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    language: normalizeLocale(ui.language) ?? "system" as const,
    theme: ui.theme === "light" || ui.theme === "dark" || ui.theme === "system" ? ui.theme : defaultUiSettings.theme,
    primaryColor: typeof ui.primaryColor === "string" && /^#[\da-f]{6}$/i.test(ui.primaryColor) ? ui.primaryColor : defaultUiSettings.primaryColor,
    fontScale: typeof ui.fontScale === "number" && Number.isFinite(ui.fontScale) ? Math.min(125, Math.max(85, ui.fontScale)) : defaultUiSettings.fontScale,
    radius: typeof ui.radius === "number" && Number.isFinite(ui.radius) ? Math.min(16, Math.max(0, ui.radius)) : defaultUiSettings.radius,
    startupAnimation: ui.startupAnimation !== false,
  };
});

export function updateUiSettings(patch: Partial<typeof defaultUiSettings>) {
  const current = settings.value.ui;
  settings.value = { ...settings.value, ui: { ...(current && typeof current === "object" && !Array.isArray(current) ? current : {}), ...patch } };
}

export const generalSettings = computed(() => {
  const raw = settings.value.general;
  const general = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const shortcuts = general.canvasShortcuts && typeof general.canvasShortcuts === "object" && !Array.isArray(general.canvasShortcuts)
    ? general.canvasShortcuts as Record<string, unknown> : {};
  const savedBindings = new Map(canvasShortcutFields.flatMap(field => {
    const value = shortcuts[field.id];
    const binding = typeof value === "string" ? normalizeShortcut(value) : undefined;
    return binding !== undefined && isShortcutAllowed(field, binding) ? [[field.id, binding] as const] : [];
  }));
  return {
    nodeMenu: normalizeNodeMenu(general.nodeMenu),
    agentNotificationsEnabled: general.agentNotificationsEnabled !== false,
    canvasCompositingEnabled: general.canvasCompositingEnabled === true,
    canvasEdgeAnimationEnabled: general.canvasEdgeAnimationEnabled !== false,
    canvasEdgeColorMode: general.canvasEdgeColorMode === "none" || general.canvasEdgeColorMode === "custom" ? general.canvasEdgeColorMode : "theme",
    canvasEdgeColor: typeof general.canvasEdgeColor === "string" && /^#[\da-f]{6}$/i.test(general.canvasEdgeColor) ? general.canvasEdgeColor : defaultUiSettings.primaryColor,
    canvasShortcuts: Object.fromEntries(canvasShortcutFields.map(field => {
      if (savedBindings.has(field.id)) return [field.id, savedBindings.get(field.id)];
      const binding = defaultCanvasShortcuts[field.id];
      const conflicts = canvasShortcutFields.some(other => other.gesture === field.gesture
        && getShortcutBindings(savedBindings.get(other.id) ?? "").some(value => getShortcutBindings(binding).includes(value)));
      return [field.id, conflicts ? "" : binding];
    })) as CanvasShortcuts,
  };
});

export type CustomProviderModel = { id: string; label: string; contextWindow?: number; maxOutputTokens?: number; reasoningEfforts?: ReasoningEfforts; imageInput?: "supported" | "unsupported" };
export type CustomProvider = { id: string; label: string; icon?: string; version?: string; apiUrl: string; apiKey: string; protocol: string; models: CustomProviderModel[]; verification?: "verified" | "pending" };
export const customProviders = computed<CustomProvider[]>(() => Array.isArray(settings.value.customProviders)
  ? settings.value.customProviders.filter((item): item is CustomProvider => !!item && typeof item.id === "string" && typeof item.label === "string" && Array.isArray(item.models)
    && item.models.every((model: CustomProviderModel) => !!model && typeof model.id === "string" && typeof model.label === "string"))
  : []);

type ResolvedAiModel = { providerId: string; modelId: string; reasoningLevels: ThinkingLevel[]; imageInput?: "supported" | "unsupported" | "unknown" };
const resolvedModelReasoning = ref<Partial<Record<string, ThinkingLevel[]>>>({});
const resolvedModelImageInput = ref<Partial<Record<string, "supported" | "unsupported" | "unknown">>>({});
function providerNeedsApiKey(provider: CustomProvider) {
  const builtin = languageProviders.find(item => item.id.toLowerCase() === provider.id.toLowerCase());
  return !!builtin && builtin.rules.some(rule => rule.field === "apiKey");
}
export const modelChoices = computed(() => customProviders.value
  .filter(provider => !providerNeedsApiKey(provider) || provider.apiKey.trim() !== "")
  .flatMap(provider => provider.models.map(model => ({
  value: JSON.stringify([provider.id, model.id]), providerId: provider.id, modelId: model.id, label: model.label, contextWindow: model.contextWindow,
  reasoningLevels: resolvedModelReasoning.value[JSON.stringify([provider.id, model.id])],
  imageInput: resolvedModelImageInput.value[JSON.stringify([provider.id, model.id])],
}))));

function applyModelReasoning(models: ResolvedAiModel[]) {
  resolvedModelReasoning.value = Object.fromEntries(models.map(model => [JSON.stringify([model.providerId, model.modelId]), model.reasoningLevels]));
  resolvedModelImageInput.value = Object.fromEntries(models.map(model => [JSON.stringify([model.providerId, model.modelId]), model.imageInput ?? "unknown"]));
}

async function loadModelReasoning() {
  const { data } = await axios.get<{ code: number; data: ResolvedAiModel[] }>(
    "/api/ai/models", { headers: { "Cache-Control": "no-cache", "x-easyvideogen-workspace": "1" } },
  );
  if (data.code !== 200 || !Array.isArray(data.data)) throw new Error("读取模型推理等级失败");
  applyModelReasoning(data.data);
}

export async function loadSettings() {
  if (settingsReady) return;
  const loaded = await fetchSettings();
  if (settingsReady) return;
  settings.value = loaded.settings;
  settingsRevision = loaded.revision;
  savedSnapshot = JSON.stringify(loaded.settings);
  await loadModelReasoning();
  // 等初始化引发的监听执行完，再允许自动保存。
  await nextTick();
  settingsReady = true;
}

// 乐观锁冲突后重新拉取最新设置；applyingSettings 包裹避免触发自动保存回写。
async function refreshSettingsAfterConflict() {
  const loaded = await fetchSettings();
  applyingSettings = true;
  try {
    settings.value = loaded.settings;
    settingsRevision = loaded.revision;
    savedSnapshot = JSON.stringify(loaded.settings);
  } finally {
    applyingSettings = false;
  }
}

export function saveSettings(update?: (current: Record<string, unknown>) => Record<string, unknown> | undefined) {
  // ACT: 队列内读取最新配置再计算变更，确认成功后发布；仅协调当前页面的保存。
  const saving = saveQueue.then(async () => {
    const patch = update?.(settings.value);
    if (update && !patch) return false;
    const requestedNodeMenu = JSON.stringify(((patch?.general ?? settings.value.general) as { nodeMenu?: unknown } | undefined)?.nodeMenu);
    let data: { code: number; data: { customProviders?: CustomProvider[]; mediaProvider?: { id: string }; modelRefreshErrors?: string[]; mediaModelsRefreshed?: string[]; nodeMenu?: StoredNodeMenuItem[] | null; aiModels?: ResolvedAiModel[]; revision?: number } | null };
    let payload = { ...settings.value, ...patch };
    let revision = settingsRevision;
    let conflictNoted = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        ({ data } = await axios.put(
          "/api/settings/save", { settings: payload, revision }, { headers: { "x-easyvideogen-workspace": "1" } },
        ));
        break;
      } catch (requestError) {
        // 后台改的是别的字段（令牌轮换、模型刷新）时，把本页改动合并到最新设置再保存。
        // 同一字段两边都改过，才保留服务端的值并提示。
        if (!axios.isAxiosError(requestError) || requestError.response?.status !== 409) throw requestError;
        const loaded = await fetchSettings();
        const merged = mergeSettings(savedSnapshot, payload, loaded.settings);
        applyingSettings = true;
        try {
          settings.value = merged.localChanged ? merged.merged : loaded.settings;
          settingsRevision = loaded.revision;
          savedSnapshot = JSON.stringify(loaded.settings);
        } finally {
          applyingSettings = false;
        }
        if (!merged.localChanged) return true;
        if (attempt === 2) {
          ElMessage.warning("设置已被其他页面或后台更新，已加载最新设置，请重试你的修改");
          return false;
        }
        payload = merged.merged;
        revision = loaded.revision;
        conflictNoted ||= merged.conflict;
      }
    }
    if (conflictNoted) ElMessage.warning("部分设置已被其他页面更新，冲突的字段已采用最新值，其余修改已保存");
    if (!data || data.code !== 200) throw new Error("保存设置失败");
    if (typeof data.data?.revision === "number") settingsRevision = data.data.revision;
    if (data.data?.aiModels) applyModelReasoning(data.data.aiModels);
    const providers = data.data?.customProviders;
    if ((patch && Object.hasOwn(patch, "customProviders")) || providers) invalidateNodeModels("language");
    applyingSettings = true;
    try {
      settings.value = providers ? { ...payload, customProviders: providers } : payload;
      savedSnapshot = JSON.stringify(settings.value);
    } finally { applyingSettings = false; }
    if (data.data && Object.hasOwn(data.data, "nodeMenu")
      && requestedNodeMenu === JSON.stringify((settings.value.general as { nodeMenu?: unknown } | undefined)?.nodeMenu)
      && requestedNodeMenu !== JSON.stringify(data.data.nodeMenu ?? undefined)) {
      applyingSettings = true;
      try {
        const general = { ...(settings.value.general as Record<string, unknown> | undefined) };
        if (data.data.nodeMenu?.length) general.nodeMenu = data.data.nodeMenu;
        else delete general.nodeMenu;
        settings.value = { ...settings.value, general };
        savedSnapshot = JSON.stringify(settings.value);
      } finally { applyingSettings = false; }
    }
    if (data.data?.mediaProvider) {
      invalidateNodeModels("media");
      window.dispatchEvent(new CustomEvent("easyvideogen:plugin-installed", { detail: { type: "provider", name: data.data.mediaProvider.id } }));
    }
    if (data.data?.mediaModelsRefreshed?.length) {
      invalidateNodeModels("media");
      for (const id of data.data.mediaModelsRefreshed)
        window.dispatchEvent(new CustomEvent("easyvideogen:plugin-installed", { detail: { type: "provider", name: id } }));
    }
    if (patch && Object.hasOwn(patch, "mediaProviderConfigs")) {
      window.dispatchEvent(new Event("easyvideogen:provider-config-changed"));
    }
    if (data.data?.modelRefreshErrors?.length) ElMessage.warning(`API Key 已保存，但部分模型列表获取失败：${data.data.modelRefreshErrors.join("；")}`);
    return true;
  });
  saveQueue = saving.then(() => {}, () => {});
  return saving;
}

// ACT: 自动保存防抖——设置项连续变更（拖动滑块、改颜色、快速输入）只在停止变更 500ms 后发一次全量 PUT，
// 避免 flush:sync 每次变更都打一发请求造成风暴；直接调用 saveSettings 的路径（如供应商对话框）不受影响，仍即时保存。
// ACT: 上限——500ms 内关闭页面会丢最后一次变更；需即时落盘的调用方应显式 await saveSettings()。
let autoSaveTimer: ReturnType<typeof setTimeout> | undefined;
watch(settings, () => {
  if (!settingsReady || applyingSettings) return;
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    void saveSettings().catch(() => { ElMessage.error("设置保存失败，请稍后重试"); });
  }, 500);
}, { deep: true, flush: "sync" });
