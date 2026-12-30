<template>
  <div class="asrPanel">
    <section class="settingSection" aria-labelledby="asrStatusTitle">
      <div class="settingHeader">
        <h3 id="asrStatusTitle">可用性</h3>
        <el-button text :icon="IconRefresh" :loading="loading" :disabled="saving" @click="refreshStatus">刷新</el-button>
      </div>
      <el-alert v-if="statusError" :title="statusError" type="warning" :closable="false" showIcon />
      <template v-else-if="status">
        <ul class="providerList" aria-label="转写来源">
          <li v-for="provider in status.providers" :key="provider.id" class="providerItem">
            <span class="providerLabel">{{ provider.label }}</span>
            <el-tag :type="provider.available ? 'success' : 'info'" effect="plain">{{ provider.available ? "可用" : "不可用" }}</el-tag>
          </li>
        </ul>
        <p class="description" dir="ltr">可执行文件：{{ status.whisperBin || "未找到" }}</p>
        <p class="description" dir="ltr">模型：{{ status.whisperModel || "未配置" }}</p>
        <el-alert
          v-if="!whisperAvailable"
          title="Whisper 当前不可用：请安装 Whisper 并在下方填写可执行文件与模型路径后重试；也可以改用画布上已有的字幕生成转写。"
          type="warning"
          :closable="false"
          showIcon />
      </template>
      <p v-else-if="loading" class="description">正在检查可用的转写来源…</p>
    </section>

    <section class="settingSection" aria-labelledby="asrConfigTitle">
      <h3 id="asrConfigTitle">Whisper 配置</h3>
      <p class="description">需要在本机安装 Whisper 并准备模型；环境变量 WHISPER_BIN、WHISPER_MODEL 优先于这里填写的值，保存后生效。</p>
      <el-form labelPosition="top" :disabled="saving" @submit.prevent="saveAsr">
        <el-form-item label="可执行文件路径">
          <el-input v-model="whisperBin" dir="ltr" placeholder="留空自动从 PATH 查找 whisper-cli 或 whisper" autocomplete="off" aria-label="Whisper 可执行文件路径" />
        </el-form-item>
        <el-form-item label="模型">
          <el-input v-model="whisperModel" dir="ltr" placeholder="whisper.cpp 填 .bin 模型文件路径；openai-whisper 可填模型名，如 small" autocomplete="off" aria-label="Whisper 模型" />
        </el-form-item>
        <el-form-item label="来源优先级">
          <el-input v-model="providerPriority" dir="ltr" placeholder="whisperCli, timelineSubtitle" autocomplete="off" aria-label="转写来源优先级" />
        </el-form-item>
        <p class="description">按填写顺序尝试转写来源，用逗号分隔；留空按内置顺序。不可用时自动尝试下一个来源。</p>
        <el-alert v-if="requestError" :title="requestError" type="warning" :closable="false" showIcon />
        <div class="actions">
          <el-button type="primary" nativeType="submit" :loading="saving" :disabled="loading">保存</el-button>
        </div>
      </el-form>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import axios from "axios";
import { ElMessage } from "element-plus";
import { IconRefresh } from "@tabler/icons-vue";
import { saveSettings, settings } from "@/stores/settings";

type ProviderStatus = { id: string; label: string; available: boolean };
type AsrStatus = { providers: ProviderStatus[]; whisperBin: string | null; whisperModel: string | null };

const raw = settings.value.asr;
const saved = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
const whisperBin = ref(typeof saved.whisperBin === "string" ? saved.whisperBin : "");
const whisperModel = ref(typeof saved.whisperModel === "string" ? saved.whisperModel : "");
const providerPriority = ref(Array.isArray(saved.providerPriority)
  ? saved.providerPriority.filter((item): item is string => typeof item === "string").join(", ") : "");
const status = ref<AsrStatus>();
const loading = ref(false);
const saving = ref(false);
const statusError = ref("");
const requestError = ref("");
const controller = new AbortController();
const whisperAvailable = computed(() => status.value?.providers.find(provider => provider.id === "whisperCli")?.available === true);

function messageOf(cause: unknown, fallback: string) {
  if (!axios.isAxiosError<{ message?: string }>(cause)) return cause instanceof Error ? cause.message : fallback;
  const message = cause.response?.data?.message;
  return typeof message === "string" && message.trim() ? message : fallback;
}

async function refreshStatus() {
  if (loading.value) return;
  loading.value = true;
  statusError.value = "";
  try {
    const { data } = await axios.get<{ code: number; data?: AsrStatus; message?: string }>("/api/timeline/asrProviders", {
      headers: { "x-easyvideogen-workspace": "1" },
      signal: controller.signal,
    });
    if (data.code !== 200 || !data.data || !Array.isArray(data.data.providers)) throw new Error("读取转写来源状态失败，请稍后重试");
    status.value = data.data;
  } catch (cause) {
    if (!controller.signal.aborted) statusError.value = messageOf(cause, "读取转写来源状态失败，请稍后重试");
  } finally {
    loading.value = false;
  }
}

function readForm() {
  const bin = whisperBin.value.trim();
  const model = whisperModel.value.trim();
  if (bin.length > 4096 || model.length > 4096) throw new Error("路径过长，请填写 4096 个字符以内的可执行文件或模型路径");
  const priority = providerPriority.value.split(/[,，\n]/).map(item => item.trim()).filter(Boolean);
  if (priority.length > 20) throw new Error("转写来源最多 20 项，请删减后再保存");
  if (priority.some(item => item.length > 128)) throw new Error("单个转写来源名称不能超过 128 个字符，请缩短后再保存");
  return { whisperBin: bin, whisperModel: model, providerPriority: priority };
}

async function saveAsr() {
  if (saving.value) return;
  saving.value = true;
  requestError.value = "";
  try {
    const asr = readForm();
    await saveSettings(() => ({ asr }));
    ElMessage.success("语音转写设置已保存");
    await refreshStatus();
  } catch (cause) {
    requestError.value = messageOf(cause, "保存语音转写设置失败，请检查后重试");
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  void refreshStatus();
});
</script>

<style lang="scss" scoped>
.asrPanel {
  display: flex;
  flex-direction: column;
  gap: 28px;
  padding: 0 4px 8px;

  .settingSection {
    display: flex;
    flex-direction: column;
    gap: 12px;

    h3 {
      margin: 0;
      font-size: 15px;
    }
  }

  .settingHeader {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .providerList {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .providerItem {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border-radius: var(--el-border-radius-base);
    background: var(--el-fill-color-lighter);

    .providerLabel {
      min-width: 0;
      overflow-wrap: anywhere;
    }
  }

  .description {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 13px;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
  }
}
</style>
