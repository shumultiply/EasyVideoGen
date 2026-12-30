<template>
  <div class="pluginMarket">
    <div class="marketToolbar">
      <nav class="marketNav" aria-label="插件">
        <button class="navButton" type="button" :aria-pressed="activeTab === 'installed'" @click="activeTab = 'installed'">已安装</button>
        <button class="navButton" type="button" :aria-pressed="activeTab === 'import'" @click="activeTab = 'import'">导入</button>
        <button class="navButton" type="button" :aria-pressed="activeTab === 'mcp'" @click="activeTab = 'mcp'">MCP</button>
      </nav>
    </div>

    <template v-if="activeTab === 'installed'">
      <div class="typeFilters" role="group" aria-label="插件类型">
        <button class="filterButton" type="button" :aria-pressed="selectedType === 'all'" @click="selectedType = 'all'">
          全部
          <span v-if="installedCounts.all !== undefined" class="filterCount">{{ installedCounts.all }}</span>
        </button>
        <button
          v-for="type in pluginTypeOrder"
          :key="type"
          class="filterButton"
          type="button"
          :aria-pressed="selectedType === type"
          @click="selectedType = type">
          {{ pluginTypes[type].label }}
          <span v-if="installedCounts[type] !== undefined" class="filterCount">{{ installedCounts[type] }}</span>
        </button>
      </div>

      <el-alert v-for="message in visibleLoadErrors" :key="message" class="loadError" :title="message" type="warning" :closable="false" showIcon />

      <div class="pluginList" aria-label="已安装插件列表" :aria-busy="loading">
        <el-card v-for="plugin in visiblePlugins" :key="plugin.key" class="pluginCard" shadow="never" role="group" :aria-label="plugin.displayName">
          <div class="pluginHeader">
            <div class="pluginHeading">
              <h3 class="pluginName">
                <component :is="pluginTypes[plugin.type].icon" :size="18" aria-hidden="true" />
                <span class="pluginTitle">{{ plugin.displayName }}</span>
              </h3>
              <span class="pluginId" :title="plugin.name">{{ plugin.name }}</span>
            </div>
            <div class="pluginTags">
              <el-tag :type="pluginTypes[plugin.type].tagType" size="small">{{ pluginTypes[plugin.type].label }}</el-tag>
              <el-tag :type="sourceTagTypes[pluginSource(plugin)]" size="small" effect="plain">{{ sourceLabels[pluginSource(plugin)] }}</el-tag>
            </div>
          </div>
          <p v-if="plugin.description" class="pluginDescription">{{ plugin.description }}</p>
          <el-text v-if="plugin.loadError" type="warning" size="small">{{ plugin.loadError }}</el-text>
          <div v-if="plugin.version || plugin.author" class="pluginMeta">
            <span v-if="plugin.author" class="pluginAuthor">{{ plugin.author }}</span>
            <span v-if="plugin.version" class="pluginVersion">v{{ plugin.version }}</span>
          </div>
          <div class="pluginFooter">
            <label class="pluginToggle">
              <span>{{ plugin.enabled === false ? "已禁用" : "已启用" }}</span>
              <el-switch
                :modelValue="plugin.enabled !== false"
                size="small"
                :loading="pendingPlugins.has(plugin.key)"
                :disabled="loading || pendingPlugins.has(plugin.key)"
                :aria-label="`启用 ${plugin.displayName}`"
                @change="(value) => updateEnabled(plugin, value === true)" />
            </label>
            <div class="pluginActions">
              <el-button
                v-if="hasConfigPanel(plugin)"
                size="small"
                :disabled="!canConfigurePlugin(plugin) || loading || pendingPlugins.has(plugin.key)"
                :aria-label="`配置 ${plugin.displayName}`"
                @click="openConfig(plugin)">
                配置
              </el-button>
              <el-button
                size="small"
                :loading="pendingPlugins.has(plugin.key)"
                :disabled="loading || pendingPlugins.has(plugin.key)"
                :aria-label="`卸载 ${plugin.displayName}`"
                @click="uninstallPlugin(plugin)">
                卸载
              </el-button>
            </div>
          </div>
        </el-card>
      </div>
      <p v-if="loading" class="listStatus" role="status">正在加载插件…</p>
      <p v-else-if="!visiblePlugins.length && !visibleLoadErrors.length" class="listStatus">暂无符合条件的已安装插件</p>
      <pluginConfigDialog v-if="selectedConfigPlugin" v-model="configVisible" :plugin="selectedConfigPlugin" :canManage="canConfigurePlugin(selectedConfigPlugin)" />
    </template>
    <mcpServers v-else-if="activeTab === 'mcp'" />
    <template v-else>
      <div class="typeFilters" role="group" aria-label="导入插件类型">
        <button
          v-for="item in importTypes"
          :key="item.value"
          class="filterButton"
          type="button"
          :aria-pressed="importType === item.value"
          :disabled="importing"
          @click="selectImportType(item.value)">
          {{ item.label }}
        </button>
      </div>
      <el-alert class="riskAlert" :title="importRiskText" type="warning" :closable="false" showIcon />
      <section class="importSection">
        <h3>文件导入</h3>
        <p class="sectionHint">{{ currentImportType.hint }}</p>
        <input ref="importFileInput" type="file" :accept="currentImportType.accept" hidden @change="selectImportFile" />
        <div class="fileImportRow">
          <el-input :modelValue="importFileName" readonly placeholder="尚未选择文件" aria-label="已选择的插件文件" />
          <el-button :icon="IconFolderOpen" :disabled="importing" @click="importFileInput?.click()">选择文件</el-button>
          <el-button type="primary" :loading="importing" :disabled="!importFile || importing" @click="importFromFile">导入</el-button>
        </div>
        <el-alert v-if="importError" class="importError" :title="importError" type="warning" :closable="false" showIcon />
      </section>
      <section class="importSection">
        <h3>AI 生成</h3>
        <p class="sectionHint">粘贴代码，让 AI 生成可安装的技能或工具。节点与扩展是构建产物，请用文件导入。</p>
        <div class="convertActions">
          <el-button type="primary" :icon="IconSparkles" :disabled="!convertAvailable" @click="convertVisible = true">AI 生成</el-button>
          <el-button :icon="IconCopy" @click="copyConvertPrompt">复制提示词给其他 AI</el-button>
        </div>
        <el-text v-if="!convertAvailable" class="sectionHint" type="info" size="small">节点与扩展是构建产物，请用文件导入。</el-text>
        <el-text v-if="!modelChoices.length" class="sectionHint" type="info" size="small">请先在文本模型设置中配置模型。</el-text>
      </section>
      <pluginConvertDialog v-if="convertVisible" v-model="convertVisible" :type="convertTargetType" @installed="loadAll" />
    </template>
  </div>
</template>

<script setup lang="ts">
import axios from "axios";
import { computed, markRaw, onBeforeUnmount, onMounted, ref } from "vue";
import { IconBook, IconBox, IconCopy, IconFileText, IconFolderOpen, IconSparkles, IconSparkles2, IconTool } from "@tabler/icons-vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { translate } from "@easyvideogen/i18n/vue";
import { modelChoices } from "@/stores/settings";
import { writeClipboardText } from "@/lib/clipboard";
import pluginConfigDialog from "./pluginConfigDialog.vue";
import pluginConvertDialog from "./pluginConvertDialog.vue";
import mcpServers from "./mcpServers.vue";
import { applyImportPolicy, importPolicyMessage } from "./importPlugin";
import { installPluginFile } from "../../installPluginFile";
import { pluginConvertPrompt } from "../mediaModel/pluginConvertPrompt";
import type { Plugin, PluginType } from "./types";

type PluginSource = "builtin" | "file" | "ai";
type ImportType = "node" | "skill" | "tool" | "ext";
type ProvenanceEntry = { type: PluginType; identifier: string; name: string; version: string; sha256: string; installedAt: string; source: PluginSource };

const requestHeaders = { "x-easyvideogen-workspace": "1" };
const pluginTypeOrder = ["node", "skill", "tool", "ext", "agent"] as const;
const pluginTypes = {
  node: { label: "节点", path: "nodes", icon: IconBox, tagType: "primary" },
  skill: { label: "技能", path: "skills", icon: IconBook, tagType: "success" },
  tool: { label: "工具", path: "tools", icon: IconTool, tagType: "warning" },
  ext: { label: "文件扩展", path: "ext", icon: IconFileText, tagType: "info" },
  agent: { label: "Agent", path: "agents", icon: IconSparkles2, tagType: "warning" },
} as const;
const sourceLabels: Record<PluginSource, string> = { builtin: "内置", file: "文件导入", ai: "AI 生成" };
const sourceTagTypes: Record<PluginSource, "info" | "warning" | "success"> = { builtin: "info", file: "warning", ai: "success" };
const importTypes = [
  { value: "skill", label: "技能", accept: ".zip,.md,.tar,.tar.gz,.tgz", get hint() { return translate("支持 .zip、.md、.tar、.tar.gz、.tgz 技能包，最多 20 MB。"); } },
  { value: "tool", label: "工具", accept: ".tool.js", get hint() { return translate("支持 .tool.js 工具文件，文件名需为小驼峰，例如 exampleTool.tool.js。"); } },
  { value: "node", label: "节点", accept: ".umd.js", get hint() { return translate("支持 .umd.js 节点文件，文件名需为小驼峰，例如 imageNode.umd.js。"); } },
  { value: "ext", label: "文件扩展", accept: ".umd.js", get hint() { return translate("支持 ext-*.umd.js 文件扩展，例如 ext-image.umd.js。"); } },
] as const;
const importPatterns: Record<ImportType, RegExp> = {
  skill: /\.(md|zip|tar|tar\.gz|tgz)$/i,
  tool: /^[a-z][a-zA-Z0-9]*\.tool\.js$/,
  node: /^[a-z][a-zA-Z0-9]*\.umd\.js$/,
  ext: /^ext-[a-z][a-zA-Z0-9]*\.umd\.js$/,
};
const importRisks: Record<ImportType, string> = {
  get skill() { return translate("技能可指挥 Agent 行为，恶意技能可能诱导泄露本机保存的 API Key 等敏感信息。"); },
  get tool() { return translate("工具在服务端执行任意代码，仅安装你信任来源的工具。"); },
  get node() { return translate("节点/扩展在前端执行代码，注意来源可信。"); },
  get ext() { return translate("节点/扩展在前端执行代码，注意来源可信。"); },
};

const activeTab = ref<"installed" | "import" | "mcp">("installed");
const selectedType = ref<PluginType | "all">("all");
const installedPlugins = ref<Plugin[]>([]);
const loadErrors = ref<Partial<Record<PluginType, string>>>({});
const loading = ref(false);
const canManageTools = ref(false);
const pendingPlugins = ref(new Set<string>());
const provenance = ref<Record<string, ProvenanceEntry>>({});
const selectedConfigPlugin = ref<Plugin>();
const configVisible = ref(false);
const importType = ref<ImportType>("skill");
const importFile = ref<File>();
const importFileName = ref("");
const importFileInput = ref<HTMLInputElement>();
const importing = ref(false);
const importError = ref("");
const convertVisible = ref(false);

const installedCounts = computed(() => {
  const counts: Partial<Record<PluginType | "all", number>> = {};
  if (loading.value) return counts;
  if (!Object.keys(loadErrors.value).length) counts.all = installedPlugins.value.length;
  for (const type of pluginTypeOrder) {
    if (!loadErrors.value[type]) counts[type] = installedPlugins.value.filter((plugin) => plugin.type === type).length;
  }
  return counts;
});
const visibleLoadErrors = computed(() =>
  Object.entries(loadErrors.value)
    .filter(([type]) => selectedType.value === "all" || type === selectedType.value)
    .map(([, message]) => message)
);
const visiblePlugins = computed(() =>
  installedPlugins.value.filter((plugin) => selectedType.value === "all" || plugin.type === selectedType.value)
);
const provenanceByName = computed(() =>
  new Map(Object.values(provenance.value).filter((entry) => entry && typeof entry.name === "string").map((entry) => [entry.name, entry]))
);
const currentImportType = computed(() => importTypes.find((item) => item.value === importType.value) ?? importTypes[0]);
const importRiskText = computed(() => `${importRisks[importType.value]}${translate("导入的插件会默认禁用，请在已安装列表预览内容后手动启用。")}`);
const convertAvailable = computed(() => importType.value === "skill" || importType.value === "tool");
const convertTargetType = computed<"skill" | "tool">(() => (importType.value === "tool" ? "tool" : "skill"));

function pluginSource(plugin: Plugin): PluginSource {
  const entry = provenanceByName.value.get(plugin.name);
  return entry?.source === "file" || entry?.source === "ai" ? entry.source : "builtin";
}

function hasConfigPanel(plugin: Plugin) {
  return (plugin.type === "node" || plugin.type === "tool" || plugin.type === "ext") && (plugin.configRules?.length ?? 0) > 0;
}

function canConfigurePlugin(plugin: Plugin) {
  return plugin.type === "node" || plugin.type === "ext" ? plugin.canConfigure === true : plugin.type === "tool" && canManageTools.value;
}

function openConfig(plugin: Plugin) {
  selectedConfigPlugin.value = plugin;
  configVisible.value = true;
}

function errorMessage(error: unknown, fallback: string) {
  if (axios.isAxiosError(error)) return typeof error.response?.data?.message === "string" ? error.response.data.message : fallback;
  return error instanceof Error ? error.message : fallback;
}

async function loadProvenance() {
  try {
    const { data } = await axios.get("/api/settings/pluginProvenance", { headers: requestHeaders });
    if (data.code !== 200 || !data.data || typeof data.data !== "object" || Array.isArray(data.data)) return;
    provenance.value = data.data;
  } catch {
    // ACT: provenance 路由未就绪或读取失败时按缺省“内置默认”标注，不阻塞插件列表。
    provenance.value = {};
  }
}

async function loadPlugins() {
  loading.value = true;
  loadErrors.value = {};
  canManageTools.value = false;
  const results = await Promise.all(
    pluginTypeOrder.map(async (type) => {
      const category = pluginTypes[type];
      try {
        const { data } = await axios.get(`/api/${category.path}/${type === "ext" ? "list" : "get"}`, {
          headers: { ...requestHeaders, "Cache-Control": "no-cache" },
        });
        const items = type === "tool" ? data.data?.tools : type === "agent" ? data.data?.agents : data.data;
        if (data.code !== 200 || !Array.isArray(items) || items.some((item) => !item || typeof item.name !== "string"))
          throw new Error(`${category.label}列表格式错误`);
        if (type === "tool") canManageTools.value = data.data.canManage === true;
        return items.map((item) => ({
          ...item,
          type,
          key: `${type}:${item.name}`,
          displayName: item.displayName || item.name,
          configRules: markRaw(item.configRules ?? []),
        } as Plugin));
      } catch (error) {
        loadErrors.value[type] = errorMessage(error, `加载${category.label}失败，请重新打开列表重试`);
        return [];
      }
    })
  );
  installedPlugins.value = results.flat();
  loading.value = false;
}

function loadAll() {
  return Promise.all([loadPlugins(), loadProvenance()]);
}

function selectImportType(value: ImportType) {
  if (importing.value || importType.value === value) return;
  importType.value = value;
  importFile.value = undefined;
  importFileName.value = "";
  importError.value = "";
}

function selectImportFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  importError.value = "";
  if (!file) return;
  if (!file.size || file.size > 20 * 1024 * 1024) {
    importError.value = "请选择非空且不超过 20 MB 的插件文件";
    return;
  }
  if (!importPatterns[importType.value].test(file.name)) {
    importError.value = `文件名不符合${currentImportType.value.label}要求：${currentImportType.value.hint}`;
    return;
  }
  importFile.value = file;
  importFileName.value = file.name;
}

async function importFromFile() {
  const file = importFile.value;
  if (!file || importing.value) return;
  const type = importType.value;
  importing.value = true;
  importError.value = "";
  try {
    const name = await installPluginFile(type, file);
    const notice = importPolicyMessage(await applyImportPolicy(type, name, "file"));
    if (notice.type === "error") ElMessage.warning(notice.text);
    else if (notice.type === "warning") ElMessage.warning(notice.text);
    else ElMessage.success(notice.text);
    await loadAll();
    importFile.value = undefined;
    importFileName.value = "";
  } catch (error) {
    importError.value = errorMessage(error, "安装插件失败，请重试");
  } finally {
    importing.value = false;
  }
}

async function copyConvertPrompt() {
  try {
    await writeClipboardText(pluginConvertPrompt);
    ElMessage.success("提示词已复制，发给其他 AI 后按说明生成产物");
  } catch {
    ElMessage.warning("复制失败，请重试");
  }
}

async function updateEnabled(plugin: Plugin, enabled: boolean) {
  if (loading.value || pendingPlugins.value.has(plugin.key)) return;
  pendingPlugins.value.add(plugin.key);
  try {
    const { data } = await axios.put(`/api/${pluginTypes[plugin.type].path}/setEnabled`, { name: plugin.name, enabled }, { headers: requestHeaders });
    if (data.code !== 200) throw new Error(data.message || "更新插件状态失败");
    plugin.enabled = enabled;
    ElMessage.success(enabled ? "插件已启用" : "插件已禁用");
    // ACT: 时间轴插件动作依赖工具启停事件；node/tool 都发同一事件，禁用后旧动作立即失效。
    if (plugin.type === "node" || plugin.type === "tool")
      window.dispatchEvent(new CustomEvent("easyvideogen:plugin-installed", { detail: { type: plugin.type, name: plugin.name } }));
    if (plugin.type === "ext") window.dispatchEvent(new CustomEvent("easyvideogen:ext-updated", { detail: { name: plugin.name } }));
  } catch (error) {
    ElMessage.warning(errorMessage(error, "更新插件状态失败，请重试"));
  } finally {
    pendingPlugins.value.delete(plugin.key);
  }
}

async function uninstallPlugin(plugin: Plugin) {
  if (loading.value || pendingPlugins.value.has(plugin.key)) return;
  try {
    await ElMessageBox.confirm(`确定卸载“${plugin.displayName}”吗？`, "卸载插件", {
      confirmButtonText: "卸载",
      cancelButtonText: "取消",
      type: "warning",
    });
  } catch {
    return;
  }
  pendingPlugins.value.add(plugin.key);
  try {
    const { data } = await axios.delete(`/api/${pluginTypes[plugin.type].path}/uninstall`, { data: { name: plugin.name }, headers: requestHeaders });
    if (data.code !== 200) throw new Error(data.message || "卸载插件失败");
    installedPlugins.value = installedPlugins.value.filter((item) => item.key !== plugin.key);
    if (selectedConfigPlugin.value?.key === plugin.key) {
      configVisible.value = false;
      selectedConfigPlugin.value = undefined;
    }
    ElMessage.success("插件已卸载");
    window.dispatchEvent(new CustomEvent("easyvideogen:plugin-installed", { detail: { type: plugin.type, name: plugin.name } }));
  } catch (error) {
    ElMessage.warning(errorMessage(error, "卸载插件失败，请重试"));
  } finally {
    pendingPlugins.value.delete(plugin.key);
  }
}

onMounted(() => {
  window.addEventListener("easyvideogen:plugin-installed", loadAll);
  loadAll();
});
onBeforeUnmount(() => window.removeEventListener("easyvideogen:plugin-installed", loadAll));
</script>

<style lang="scss" scoped>
.pluginMarket {
  .marketToolbar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 12px;
    padding-bottom: 12px;
    background: var(--el-bg-color);

    .marketNav {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 20px;

      .navButton {
        position: relative;
        display: flex;
        align-items: center;
        gap: 6px;
        min-height: 30px;
        padding: 0 0 6px;
        border: 0;
        background: transparent;
        color: var(--el-text-color-secondary);
        font: inherit;
        cursor: pointer;

        &[aria-pressed="true"] {
          color: var(--el-text-color-primary);
          font-weight: 600;
          &::after {
            position: absolute;
            right: 0;
            bottom: 0;
            left: 0;
            height: 2px;
            border-radius: 2px;
            background: currentColor;
            content: "";
          }
        }
        &:hover {
          color: var(--el-text-color-primary);
        }
        &:focus-visible {
          outline: 2px solid var(--el-color-primary);
          outline-offset: 3px;
        }
      }
    }
  }

  .typeFilters {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 12px;

    .filterButton {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 12px;
      border: 0;
      border-radius: var(--el-border-radius-base);
      background: transparent;
      color: var(--el-text-color-secondary);
      font: inherit;
      font-size: 12px;
      cursor: pointer;

      .filterCount {
        padding: 1px 6px;
        border-radius: 6px;
        background: var(--el-fill-color);
        font-size: 11px;
        font-weight: 500;
      }

      &:hover {
        background: var(--el-fill-color-light);
      }
      &[aria-pressed="true"] {
        background: var(--el-color-primary-light-9);
        color: var(--el-color-primary);
      }
      &:focus-visible {
        outline: 2px solid var(--el-color-primary);
        outline-offset: 2px;
      }
    }
  }

  .loadError {
    margin-bottom: 12px;
  }

  .pluginList {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 240px), 1fr));
    gap: 10px;
    padding-bottom: 4px;

    .pluginCard {
      min-width: 0;

      :deep(.el-card__body) {
        display: flex;
        flex-direction: column;
        height: 100%;
        padding: 12px;
        box-sizing: border-box;
      }

      .pluginHeader {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;

        .pluginHeading {
          min-width: 0;

          .pluginName {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
            margin: 0;
            font-size: 14px;
            font-weight: 600;
            overflow-wrap: anywhere;

            .pluginTitle {
              min-width: 0;
            }

            svg {
              flex-shrink: 0;
            }
          }

          .pluginId {
            display: block;
            margin-top: 6px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: 12px;
            line-height: 1.5;
            color: var(--el-text-color-placeholder);
          }
        }

        .pluginTags {
          display: flex;
          flex-shrink: 0;
          flex-wrap: wrap;
          justify-content: flex-end;
          gap: 6px;
        }
      }

      .pluginMeta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 8px 12px;
        margin-top: 12px;
        font-size: 12px;
        line-height: 1.5;
        color: var(--el-text-color-secondary);
        overflow-wrap: anywhere;

        .pluginAuthor {
          flex: 1;
          min-width: 0;
        }

        .pluginVersion {
          flex-shrink: 0;
          margin-left: auto;
        }
      }

      .pluginDescription {
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: 3;
        overflow: hidden;
        margin: 10px 0 0;
        font-size: 13px;
        line-height: 1.6;
        color: var(--el-text-color-regular);
        overflow-wrap: anywhere;
      }

      .pluginFooter {
        display: flex;
        align-items: stretch;
        flex-direction: column;
        gap: 12px;
        margin-top: auto;
        padding-top: 12px;

        &::before {
          border-top: 1px solid var(--el-border-color-lighter);
          content: "";
        }

        .pluginToggle {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          color: var(--el-text-color-secondary);
          font-size: 12px;
          cursor: pointer;

          > .el-switch {
            flex-shrink: 0;
          }
        }

        .pluginActions {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          justify-content: flex-end;
          gap: 8px;
          max-width: 100%;
          min-width: 0;
          margin-left: auto;
          .el-button {
            margin-left: 0;
          }
        }
      }
    }
  }

  .listStatus {
    margin: 24px 0;
    color: var(--el-text-color-secondary);
    text-align: center;
  }

  .riskAlert {
    margin-bottom: 16px;
  }

  .importSection {
    padding: 16px;
    margin-bottom: 16px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--el-border-radius-base);

    h3 {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
    }

    .sectionHint {
      display: block;
      margin: 8px 0 12px;
      color: var(--el-text-color-secondary);
      font-size: 13px;
      line-height: 1.6;
    }

    .fileImportRow {
      display: flex;
      gap: 8px;

      .el-input {
        min-width: 0;
      }

      .el-button {
        flex-shrink: 0;
        margin-left: 0;
      }
    }

    .importError {
      margin-top: 12px;
    }

    .convertActions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;

      .el-button {
        margin-left: 0;
      }
    }
  }

  @media (max-width: 560px) {
    .importSection .fileImportRow {
      flex-direction: column;

      .el-button {
        align-self: flex-start;
      }
    }
  }
}
</style>
