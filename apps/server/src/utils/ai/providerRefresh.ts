import conf, { bumpSettingsRevision } from "@/utils/conf";
import { fetchProviderModels } from "@/utils/ai/models";
import { getMediaDiscoveryProfile } from "@/utils/media/discovery";
import { getMediaProviderApiKey, listMediaProviders, refreshMediaProviderModels } from "@/utils/media/provider";
import { t } from "@/lib/i18n";

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : {};
}

function apiKeyOf(provider: UnknownRecord) {
  return typeof provider.apiKey === "string" ? provider.apiKey.trim() : "";
}

function canRefresh(provider: UnknownRecord) {
  return typeof provider.id === "string" && !!provider.id.trim()
    && typeof provider.apiUrl === "string" && !!provider.apiUrl.trim()
    && typeof provider.protocol === "string" && !!provider.protocol.trim();
}

function labelOf(provider: UnknownRecord) {
  return typeof provider.label === "string" && provider.label.trim() ? provider.label.trim() : String(provider.id ?? "");
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function rulesRequireApiKey(rules: unknown) {
  return Array.isArray(rules) && rules.some(rule => !!rule && typeof rule === "object" && (rule as { field?: unknown }).field === "apiKey");
}

function connectionOf(provider: UnknownRecord) {
  return [provider.apiUrl, provider.protocol, provider.apiKey].map(value => typeof value === "string" ? value.trim() : "").join("\u0000");
}

// ACT: 仅新增、连接信息变更或模型列表为空的供应商才拉取目录；已有且连接未变的列表可能被用户手工精简过，
// 无条件覆盖会让删掉的模型每次保存后复原。已知上限=想主动同步远端目录时需先清空该供应商的模型列表。
function needsModelRefresh(provider: UnknownRecord, previous: UnknownRecord | undefined) {
  if (!previous) return true;
  if (connectionOf(previous) !== connectionOf(provider)) return true;
  return !Array.isArray(provider.models) || provider.models.length === 0;
}

async function refreshLanguageProvider(provider: UnknownRecord) {
  const models = await fetchProviderModels({
    apiUrl: provider.apiUrl as string,
    protocol: provider.protocol as string,
    apiKey: apiKeyOf(provider),
  });
  if (!models.length) throw new Error(t`未获取到可用模型`);
  const existing = Array.isArray(provider.models) ? provider.models.map(record) : [];
  provider.models = models.map(model => {
    const saved = existing.find(item => item.id === model.id);
    // ACT: 刷新保留用户手工配置的思考档位和图片输入能力，其余字段以供应商返回为准。
    return saved
      ? {
        ...model,
        ...(saved.reasoningEfforts !== undefined ? { reasoningEfforts: saved.reasoningEfforts } : {}),
        ...(saved.imageInput === "supported" || saved.imageInput === "unsupported" ? { imageInput: saved.imageInput } : {}),
      }
      : model;
  });
}

export async function refreshProviderModelsAfterSave(previousSettings: unknown, nextSettings: UnknownRecord) {
  const modelRefreshErrors: string[] = [];
  const mediaModelsRefreshed: string[] = [];
  const previousProviders = Array.isArray(record(previousSettings).customProviders) ? record(previousSettings).customProviders as unknown[] : [];
  const nextProviders = Array.isArray(nextSettings.customProviders) ? nextSettings.customProviders as unknown[] : [];
  if (JSON.stringify(previousProviders) !== JSON.stringify(nextProviders)) {
    const previousById = new Map(previousProviders.map(record)
      .filter(provider => typeof provider.id === "string")
      .map(provider => [provider.id as string, provider]));
    const targets = nextProviders.map(record).filter(provider => canRefresh(provider) && !!apiKeyOf(provider)
      && needsModelRefresh(provider, previousById.get(String(provider.id))));
    const results = await Promise.allSettled(targets.map(provider => refreshLanguageProvider(provider)));
    results.forEach((result, index) => {
      if (result.status === "rejected") modelRefreshErrors.push(`${labelOf(targets[index]!)}：${errorMessage(result.reason)}`);
    });
    if (results.some(result => result.status === "fulfilled")) {
      nextSettings.customProviders = nextProviders;
      conf.set("settings", nextSettings);
      bumpSettingsRevision();
    }
  }

  const previousConfigs = record(record(previousSettings).mediaProviderConfigs);
  const nextConfigs = record(nextSettings.mediaProviderConfigs);
  if (JSON.stringify(previousConfigs) !== JSON.stringify(nextConfigs)) {
    try {
      const installedProviders = await listMediaProviders();
      const targets: { id: string; label: string; fileName: string; revision: string }[] = [];
      for (const provider of installedProviders) {
        const profile = getMediaDiscoveryProfile(provider.id);
        if (!profile && (!("modelsUrl" in provider) || !provider.modelsUrl)) continue;
        if (profile && profile.mode !== "remote") continue;
        if (!provider.revision || provider.loadError) continue;
        if (rulesRequireApiKey(provider.rules) && !getMediaProviderApiKey(provider.id)) continue;
        targets.push({ id: provider.id, label: provider.label, fileName: provider.fileName, revision: provider.revision });
      }
      const results = await Promise.allSettled(targets.map(provider => refreshMediaProviderModels(provider.fileName, provider.revision)));
      results.forEach((result, index) => {
        const provider = targets[index]!;
        if (result.status === "fulfilled") mediaModelsRefreshed.push(provider.id);
        else modelRefreshErrors.push(`${provider.label}：${errorMessage(result.reason)}`);
      });
    } catch (error) {
      modelRefreshErrors.push(errorMessage(error));
    }
  }

  return { modelRefreshErrors, mediaModelsRefreshed };
}
