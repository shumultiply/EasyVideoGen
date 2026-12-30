<template>
  <div v-if="loaded" class="providerList">
    <el-alert v-if="loadError" :title="loadError" type="warning" :closable="false" showIcon />
    <div v-if="loadError" class="providerActions">
      <el-button class="addButton" :loading="loadingProviders" @click="loadProviders">重试</el-button>
    </div>
    <div v-if="providers.length" class="itemList">
      <el-card v-for="item in sortedProviders" :key="item.fileName" class="providerItem" shadow="never">
        <div class="providerHeader">
          <div v-if="item.icon" class="providerMark" aria-hidden="true">
            <img class="providerLogo" :src="item.icon" alt="" />
          </div>
          <div class="providerInfo">
            <div class="providerHeading">
              <el-text class="providerName" tag="strong">{{ item.label }}</el-text>
            </div>
            <el-text class="providerId" size="small" type="info" :title="item.fileName">{{ item.fileName }}</el-text>
          </div>
        </div>
        <el-alert v-if="item.loadError" :title="item.loadError" type="warning" :closable="false" showIcon />
        <div class="providerFooter">
          <div class="providerMeta">
            <el-tag v-if="item.version" size="small" type="info" effect="plain">v{{ item.version }}</el-tag>
            <el-text size="small" type="info">{{ modelsVisible(item) ? `${typeModels(item).length} 个模型` : '填写 API Key 后自动获取模型列表' }}</el-text>
            <el-text v-if="item.discoveryNote" size="small" type="info">{{ item.discoveryNote }}</el-text>
          </div>
          <el-space class="itemActions" wrap>
            <el-button v-if="item.modelsUrl || item.discovery" text :icon="IconDownload" :loading="fetchingFile === item.fileName" :disabled="!!fetchingFile || !!deletingFile || !!item.loadError || !item.revision || !modelsVisible(item)" @click="fetchModels(item)">获取模型</el-button>
            <el-button text :icon="IconEdit" :disabled="!!fetchingFile || !!deletingFile || !!item.loadError" @click="editProvider(item)">编辑模型</el-button>
            <el-popconfirm title="确定删除此供应商及其模型？" confirmButtonText="删除" cancelButtonText="取消" @confirm="deleteProvider(item)">
              <template #reference><el-button text type="warning" :icon="IconTrash" :loading="deletingFile === item.fileName" :disabled="!!fetchingFile || !!deletingFile || !item.revision">删除</el-button></template>
            </el-popconfirm>
          </el-space>
        </div>
      </el-card>
    </div>
    <div v-if="!loadError" class="providerActions">
      <el-button class="addButton" :icon="IconPlus" @click="openAdd">添加供应商</el-button>
    </div>
    <component :is="addProviderDialog" v-model="addDialogVisible" @added="saveProviderItem" />
    <component :is="editProviderDialog" v-model="editorVisible" :provider="editingProvider" @saved="saveProviderItem" />
  </div>
</template>

<script setup lang="ts">
import { translate } from "@easyvideogen/i18n/vue";
import axios from "axios";
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, ref, shallowRef, type Component } from "vue";
import { ElMessage } from "element-plus";
import { IconPlus, IconEdit, IconTrash, IconDownload } from "@tabler/icons-vue";
import type { MediaProvider } from "./types";
import { saveSettings, settings } from "@/stores/settings";
import { invalidateNodeModels } from "@easyvideogen/nodes-scaffold/nodeAi";

type MediaModelType = "image" | "video";

// ACT: 可见性由外层面板控制，本组件只读 modelType；保留 visible 声明以兼容调用方。
const { modelType } = defineProps<{ visible?: boolean; modelType: MediaModelType }>();
const addProviderDialog = shallowRef<Component>();
const editProviderDialog = shallowRef<Component>();
const providers = ref<MediaProvider[]>([]);
const sortedProviders = computed(() => providers.value
  .filter(item => !item.models.length || typeModels(item).length > 0)
  .sort((a, b) => a.label.localeCompare(b.label)));
const loaded = ref(false);
const loadError = ref("");
const loadingProviders = ref(false);
const addDialogVisible = ref(false);
const editorVisible = ref(false);
const editingProvider = ref<MediaProvider>();
const deletingFile = ref("");
const fetchingFile = ref("");
let loadRequest = 0;

function requiresApiKey(provider: MediaProvider) {
  return Array.isArray(provider.rules) && provider.rules.some(rule => !!rule && typeof rule === "object" && (rule as { field?: unknown }).field === "apiKey");
}

function providerApiKey(provider: MediaProvider) {
  const configs = settings.value.mediaProviderConfigs as Record<string, Record<string, unknown>> | undefined;
  const value = configs?.[provider.id]?.apiKey;
  return typeof value === "string" ? value.trim().replace(/^Bearer(?:\s+|$)/i, "").trim() : "";
}

function modelsVisible(provider: MediaProvider) {
  return !requiresApiKey(provider) || !!providerApiKey(provider);
}

function typeModels(provider: MediaProvider) {
  return provider.models.filter(model => model.type === modelType);
}

function refreshInstalled(event: WindowEventMap["easyvideogen:plugin-installed"]) {
  if (event.detail.type === "provider") void loadProviders();
}
onMounted(() => {
  void loadProviders();
  window.addEventListener("easyvideogen:plugin-installed", refreshInstalled);
});
onBeforeUnmount(() => {
  loadRequest++;
  window.removeEventListener("easyvideogen:plugin-installed", refreshInstalled);
});

async function loadProviders() {
  const request = ++loadRequest;
  loadingProviders.value = true;
  try {
    const { data } = await axios.get<{ data: MediaProvider[] }>("/api/providers/media/list");
    if (!Array.isArray(data.data)) throw new Error("媒体供应商列表格式不正确");
    // ACT: 只有确认读到列表才清空错误，重试期间保留失败提示，避免闪回正常空态。
    if (request === loadRequest) {
      providers.value = data.data;
      loadError.value = "";
    }
  } catch (error) {
    if (request === loadRequest) {
      loadError.value = "读取媒体供应商失败，请检查网络或服务状态后重试";
      console.warn("读取媒体供应商失败：", error);
    }
  } finally {
    if (request === loadRequest) {
      loaded.value = true;
      loadingProviders.value = false;
    }
  }
}

function openAdd() {
  addProviderDialog.value ??= defineAsyncComponent(() => import("./addCustomProviderDialog.vue"));
  addDialogVisible.value = true;
}

function editProvider(provider: MediaProvider) {
  if (fetchingFile.value || deletingFile.value || provider.loadError) return;
  editProviderDialog.value ??= defineAsyncComponent(() => import("./editProviderDialog.vue"));
  editingProvider.value = provider;
  editorVisible.value = true;
}

async function fetchModels(provider: MediaProvider) {
  if (fetchingFile.value || deletingFile.value || (!provider.modelsUrl && !provider.discovery) || !provider.revision || provider.loadError) return;
  fetchingFile.value = provider.fileName;
  try {
    const { data } = await axios.post<{ code: number; data: MediaProvider; message: string }>("/api/providers/media/models", {
      fileName: provider.fileName, revision: provider.revision,
    }, { timeout: 35000 });
    if (data.code !== 200 || !data.data) throw new Error(data.message || "获取模型失败");
    saveProviderItem(data.data);
    invalidateNodeModels("media");
    if (data.data.discoveryNotice) ElMessage.info(data.data.discoveryNotice);
    else ElMessage.success("模型列表已更新");
  } catch (error) {
    ElMessage.warning(axios.isAxiosError(error) ? error.response?.data?.message || error.message : error instanceof Error ? error.message : "获取模型失败，请重试");
  } finally { fetchingFile.value = ""; }
}

async function deleteProvider(provider: MediaProvider) {
  if (fetchingFile.value || deletingFile.value || !provider.revision) return;
  deletingFile.value = provider.fileName;
  let deleted = false;
  try {
    await axios.delete("/api/providers/media/delete", { data: { fileName: provider.fileName, revision: provider.revision } });
    deleted = true;
    loadRequest++;
    invalidateNodeModels("media");
    providers.value = providers.value.filter(item => item.fileName !== provider.fileName);
    await saveSettings(settings => {
      const configs = settings.mediaProviderConfigs;
      if (!configs || typeof configs !== "object" || Array.isArray(configs) || !Object.hasOwn(configs, provider.id)) return;
      const current = { ...configs } as Record<string, unknown>;
      delete current[provider.id];
      return { mediaProviderConfigs: current };
    });
  } catch (error) {
    const message = axios.isAxiosError(error) ? error.response?.data?.message || error.message : error instanceof Error ? error.message : translate("删除失败，请重试");
    ElMessage.warning(deleted ? `供应商已删除，但相关连接配置清理失败：${message}` : message);
  } finally { deletingFile.value = ""; }
}

function saveProviderItem(provider: MediaProvider) {
  loadRequest++;
  const index = providers.value.findIndex(item => item.fileName === provider.fileName);
  if (index < 0) providers.value.push(provider);
  else providers.value.splice(index, 1, provider);
}
</script>

<style lang="scss" scoped src="../../providerList.scss"></style>
