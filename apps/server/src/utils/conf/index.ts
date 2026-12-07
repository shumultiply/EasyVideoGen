import conf from "conf";
import { mkdirSync, readdirSync, realpathSync } from "@easyvideogen/file";
import { resolve } from "node:path";
import type { RemoteTeam } from "@/utils/teams";
import type { A2aSettings } from "@/agent/a2a/settings";
import type { desktopUpdateAttempt } from "@/types/desktop";
import { normalizeNodeMenu, serializeNodeMenu } from "@/lib/nodeMenu";
import type { SavedMcpServer } from "@easyvideogen/mcp/client";

export type PluginProvenanceSource = "file" | "ai";

export interface PluginProvenanceEntry {
  type: "node" | "tool" | "skill" | "ext" | "agent";
  identifier: string;
  name: string;
  version: string;
  sha256: string;
  installedAt: string;
  source: PluginProvenanceSource;
}

export type PluginProvenance = Record<string, PluginProvenanceEntry>;

const dataDirectory = process.env.EASYVIDEOGEN_DATA_DIR ?? resolve(import.meta.dirname, "../../../../../data");
mkdirSync(dataDirectory, { recursive: true });
const configDirectory = realpathSync(dataDirectory);
process.env.EASYVIDEOGEN_DATA_DIR = configDirectory;

const config = new conf<{ settings: Record<string, unknown>; settingsRevision: number; pluginInstalledAt: Record<string, number>; disabledSkills: string[]; mcpServers: SavedMcpServer[]; mcpBundles: Record<string, string>; toolConfigs: Record<string, Record<string, unknown>>; nodeConfigs: Record<string, Record<string, unknown>>; extConfigs: Record<string, Record<string, unknown>>; remoteConnections: Record<string, RemoteTeam>; a2a: A2aSettings; desktopUpdateAttempt: desktopUpdateAttempt; pluginProvenance: PluginProvenance }>({
  cwd: configDirectory,
  configName: "settings",
  configFileMode: 0o600,
  watch: true,
});

// ACT: 任何绕过 /api/settings/save 的设置写入（节点卸载清理、模型刷新、媒体偏好收敛）都要自增版本，
// 否则前端持有的 revision 仍与服务端相同，下一次全量保存会静默覆盖这些改动。冲突由前端重载后重试。
export function bumpSettingsRevision() {
  const current = config.get("settingsRevision", 0);
  config.set("settingsRevision", (typeof current === "number" ? current : 0) + 1);
}

export function removeLegacySettings(settings: Record<string, unknown>) {
  let changed = false;
  // ACT: 只清理已废弃字段，保留其他设置和插件配置。
  for (const [record, key] of [[settings, "developerConfirmed"], [settings, "privacy"], [settings.general, "systemPrompt"], [settings.stores, "easyvideogen.developer"]] as const) {
    if (record && typeof record === "object" && !Array.isArray(record) && Object.hasOwn(record, key)) {
      Reflect.deleteProperty(record, key);
      changed = true;
    }
  }
  return changed;
}

export function cleanNodeMenuSettings(settings: Record<string, unknown>) {
  const general = settings.general;
  if (!general || typeof general !== "object" || Array.isArray(general) || !Object.hasOwn(general, "nodeMenu")) return false;
  const record = general as Record<string, unknown>;
  const installedTypes = new Set<string>();
  try {
    // ACT: 仅扫描已安装文件名；禁用节点保留配置，菜单清理与同步存盘间不插入异步等待。
    for (const file of readdirSync(resolve(configDirectory, "nodes"), { withFileTypes: true })) {
      if (file.isFile() && /^[a-z][a-zA-Z0-9]*\.umd\.js$/.test(file.name)) installedTypes.add(`remote-${file.name.slice(0, -7)}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const nodeMenu = serializeNodeMenu(normalizeNodeMenu(record.nodeMenu), installedTypes);
  if (!nodeMenu.length) {
    delete record.nodeMenu;
    return true;
  }
  if (JSON.stringify(record.nodeMenu) === JSON.stringify(nodeMenu)) return false;
  record.nodeMenu = nodeMenu;
  return true;
}

// ACT: 预置内置 DeepSeek 文本供应商，新建数据目录补齐一次；已存在的条目只修缺字段，尊重用户删除。
const deepSeekPreset = {
  id: "deepSeek",
  label: "DeepSeek",
  version: "2.0.0",
  apiUrl: "https://api.deepseek.com",
  protocol: "openai-completions",
  apiKey: "",
  readme: "DeepSeek 提供的模型列表",
  rules: [
    {
      type: "input",
      field: "apiKey",
      title: "API Key",
      value: "",
      props: { type: "password", showPassword: true, autocomplete: "off" },
    },
  ],
  models: [],
};

// ACT: 存量迁移在模块顶层同步执行，脏数据（customProviders 非数组）或 Windows 上的写盘失败
// （EBUSY/EPERM）都不能阻断启动：整段隔离，失败只记日志，用户仍可在设置页修正后重新保存。
try {
  const settings = config.get("settings", {});
  if (removeLegacySettings(settings)) config.set("settings", settings);

  const stored = config.get("settings.customProviders");
  if (stored !== undefined && !Array.isArray(stored)) {
    console.error("[conf] settings.customProviders 不是数组，跳过供应商预置迁移");
  } else {
    const customProviders = (stored ?? []) as Record<string, unknown>[];
    const deepSeekIndex = customProviders.findIndex(item => item && typeof item === "object" && item.id === "deepSeek");
    if (deepSeekIndex === -1) {
      if (!config.has("settings.providersInitialized")) {
        config.set("settings.customProviders", [...customProviders, deepSeekPreset]);
        config.set("settings.providersInitialized", true);
      }
    } else {
      // ACT: 早期预置数据缺少 apiKey，导致校验失败与前端崩溃，这里按预置形状补全。
      const current = customProviders[deepSeekIndex]!;
      const repaired = { ...deepSeekPreset, ...current, apiKey: typeof current.apiKey === "string" ? current.apiKey : "", models: Array.isArray(current.models) ? current.models : [] };
      if (JSON.stringify(repaired) !== JSON.stringify(current)) {
        customProviders[deepSeekIndex] = repaired;
        config.set("settings.customProviders", customProviders);
      }
      // ACT: 条目已存在但标记缺失（上次初始化写入中断）时补写标记，否则用户删除该供应商后重启会被再次预置。
      if (!config.has("settings.providersInitialized")) config.set("settings.providersInitialized", true);
    }
  }
} catch (error) {
  console.error("[conf] 设置存量迁移失败，已跳过：", error);
}

export default config;
