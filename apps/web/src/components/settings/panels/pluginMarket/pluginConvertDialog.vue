<template>
  <el-dialog
    v-model="visible"
    title="AI 生成插件"
    width="min(760px, 94vw)"
    alignCenter
    appendToBody
    destroyOnClose
    :closeOnClickModal="false"
    :closeOnPressEscape="!installing"
    :showClose="!installing">
    <el-scrollbar maxHeight="min(65dvh, calc(100dvh - 160px))">
      <div class="convertContent">
        <el-form class="convertForm" labelPosition="top" :disabled="installing" @submit.prevent>
          <el-form-item label="目标类型">
            <el-radio-group v-model="targetType">
              <el-radio-button value="skill">技能</el-radio-button>
              <el-radio-button value="tool">工具</el-radio-button>
            </el-radio-group>
          </el-form-item>
          <el-form-item label="粘贴代码">
            <el-input v-model="sourceCode" class="sourceInput" type="textarea" dir="ltr" :rows="8" resize="none" aria-label="待转换代码" />
          </el-form-item>
        </el-form>
        <el-alert class="riskAlert" :title="riskText" type="warning" :closable="false" showIcon />
        <div class="convertActions">
          <el-button type="primary" :icon="IconSparkles" :disabled="!sourceCode.trim() || !modelChoices.length || installing" @click="openAgent">AI 生成</el-button>
          <el-button :icon="IconCopy" :disabled="installing" @click="copyPrompt">复制提示词给其他 AI</el-button>
        </div>
        <el-text v-if="!modelChoices.length" class="fieldHint" type="info" size="small">请先在文本模型设置中配置模型。</el-text>
        <el-alert v-if="lastError" class="fieldError" :title="lastError" type="warning" :closable="false" showIcon />
        <div v-if="artifact" class="artifactPreview">
          <div class="previewHeader">
            <strong>{{ artifact.fileName }}</strong>
            <el-tag type="success" size="small">校验通过</el-tag>
          </div>
          <el-input :modelValue="artifact.source" type="textarea" readonly resize="none" dir="ltr" :spellcheck="false" aria-label="生成产物预览" />
        </div>
        <el-alert v-if="installError" class="fieldError" :title="installError" type="warning" :closable="false" showIcon />
      </div>
    </el-scrollbar>
    <template #footer>
      <el-button :disabled="installing" @click="visible = false">取消</el-button>
      <el-button type="primary" :loading="installing" :disabled="!artifact || installing" @click="confirmInstall">确认安装</el-button>
    </template>
  </el-dialog>
  <singleAgentDialog
    v-if="agentVisible"
    v-model="agentVisible"
    v-model:model="selectedModel"
    v-model:msgList="msgList"
    :tools="agentTools"
    :systemPrompt="agentPrompt"
    :initialMessage="initialMessage"
    title="AI 生成插件"
    placeholder="补充说明，或直接发送预填内容">
    <template #tool="{ tool }">
      <div v-if="tool.name === 'submitPlugin'" class="submissionStatus" role="status">
        <el-text :type="tool.status === 'error' ? 'warning' : 'info'">{{ tool.status === "running" ? "正在预校验插件产物…" : tool.status === "success" ? "插件产物通过预校验，可在右侧预览" : tool.result || "提交已中断" }}</el-text>
      </div>
    </template>
    <template #aside="{ busy }">
      <div class="agentPreview">
        <div class="previewHeader">
          <strong>{{ targetLabel }}生成产物</strong>
          <el-tag v-if="artifact" type="success" size="small">校验通过</el-tag>
        </div>
        <el-alert v-if="lastError" :title="lastError" type="warning" :closable="false" showIcon />
        <el-input
          v-if="artifact"
          :modelValue="artifact.source"
          type="textarea"
          readonly
          resize="none"
          dir="ltr"
          :spellcheck="false"
          aria-label="生成产物预览" />
        <el-text v-else type="info" size="small">产物通过预校验后会显示在这里。校验失败时，错误会显示在对话和此处。</el-text>
        <el-button type="primary" :disabled="!artifact || busy" @click="agentVisible = false">使用此产物</el-button>
      </div>
    </template>
  </singleAgentDialog>
</template>

<script setup lang="ts">
import axios from "axios";
import { computed, ref, watch } from "vue";
import { ElMessage } from "element-plus";
import { translate } from "@easyvideogen/i18n/vue";
import { IconCopy, IconSparkles } from "@tabler/icons-vue";
import singleAgentDialog, { type SingleAgentTool } from "@/components/singleAgentDialog.vue";
import type { AgentMessage } from "@/components/agent/types";
import { modelChoices } from "@/stores/settings";
import { writeClipboardText } from "@/lib/clipboard";
import { installPluginFile } from "../../installPluginFile";
import { pluginConvertPrompt } from "../mediaModel/pluginConvertPrompt";
import { applyImportPolicy, importPolicyMessage } from "./importPlugin";

type ConvertType = "skill" | "tool";
type ConvertedArtifact = { type: ConvertType; fileName: string; source: string };

const props = defineProps<{ type: ConvertType }>();
const visible = defineModel<boolean>({ default: false });
const emit = defineEmits<{ installed: [] }>();
const targetType = ref<ConvertType>(props.type);
const sourceCode = ref("");
const artifact = ref<ConvertedArtifact>();
const lastError = ref("");
const installError = ref("");
const installing = ref(false);
const agentVisible = ref(false);
const selectedModel = ref("");
const msgList = ref<AgentMessage[]>([]);
const agentTools = ref<SingleAgentTool[]>([]);
let dryRunFailures = 0;

const targetLabel = computed(() => (targetType.value === "skill" ? "技能" : "工具"));
const riskText = computed(() =>
  targetType.value === "skill"
    ? translate("技能可指挥 Agent 行为，恶意技能可能诱导泄露本机保存的 API Key 等敏感信息。安装后默认禁用，请预览内容后手动启用。")
    : translate("工具在服务端执行任意代码，仅安装你信任来源的工具。安装后默认禁用，请预览内容后手动启用。")
);
const initialMessage = computed(() =>
  `请把下面的代码转换为 EasyVideoGen 的${targetLabel.value}插件（${targetType.value}）。信息足够就直接调用 submitPlugin 提交完整产物，缺少关键信息时再一次问一个问题。\n\n${sourceCode.value}`
);
const agentPrompt = computed(() =>
  `${pluginConvertPrompt}

当前环境是 EasyVideoGen 内置插件转换助手：
- 用户已经把待转换代码放在第一条消息里，直接开始转换，不要索要接口文档或平台信息。
- 只能调用 submitPlugin 提交产物；工具返回错误时按提示修正并重新提交，自动修正最多 2 轮。
- 只能产出${targetLabel.value}（${targetType.value}）产物；node 与 ext 请让用户改用文件导入。
- 提交通过后只用一句话说明结果并停止，不继续提问或生成无关内容。`
);

watch(
  () => [visible.value, props.type] as const,
  ([open, type]) => {
    if (!open) {
      agentVisible.value = false;
      return;
    }
    targetType.value = type;
    sourceCode.value = "";
    artifact.value = undefined;
    lastError.value = "";
    installError.value = "";
    dryRunFailures = 0;
    msgList.value = [];
    selectedModel.value = "";
  },
  { immediate: true }
);

watch(targetType, () => {
  artifact.value = undefined;
  lastError.value = "";
  installError.value = "";
  dryRunFailures = 0;
});

function errorMessage(error: unknown, fallback: string) {
  if (axios.isAxiosError(error)) return typeof error.response?.data?.message === "string" ? error.response.data.message : fallback;
  return error instanceof Error ? error.message : fallback;
}

function toBase64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function validFileName(type: ConvertType, fileName: string) {
  if (type === "skill") return /\.md$/i.test(fileName) && fileName.length <= 128 && !/[\\/]/.test(fileName);
  return /^[a-z][a-zA-Z0-9]*\.tool\.js$/.test(fileName) && fileName.length <= 104;
}

const submitTool: SingleAgentTool = {
  name: "submitPlugin",
  label: "预校验插件产物",
  description: "提交完整的技能或工具产物，调用服务端 dryRun 预校验格式与安全约束。不会写入磁盘；校验失败时修正后重新提交完整产物。",
  parameters: {
    type: "object",
    properties: {
      fileName: { type: "string", description: "skill 使用 <name>.md；tool 使用 <name>.tool.js，名称必须与元数据 name 一致。" },
      source: { type: "string", description: "完整产物内容：skill 为含 frontmatter 的 SKILL.md 全文；tool 为含首行元数据注释的 .tool.js 全文。" }
    },
    required: ["fileName", "source"],
    additionalProperties: false
  },
  async execute(_id, args, signal) {
    const fileName = typeof args.fileName === "string" ? args.fileName.trim() : "";
    const source = typeof args.source === "string" ? args.source : "";
    if (!fileName || !source.trim()) throw new Error("请提交非空的 fileName 与 source");
    if (!validFileName(targetType.value, fileName)) {
      throw new Error(targetType.value === "skill" ? "技能文件名需为不超过 128 字符的 <name>.md" : "工具文件名需为小驼峰 <name>.tool.js");
    }
    if (new Blob([source]).size > 20 * 1024 * 1024) throw new Error("插件产物不能超过 20 MB");
    const endpoint = targetType.value === "skill" ? "/api/skills/install" : "/api/tools/install";
    const body = targetType.value === "skill" ? { fileName, base64: toBase64(source), dryRun: true } : { fileName, source, dryRun: true };
    try {
      const { data } = await axios.post(endpoint, body, { headers: { "x-easyvideogen-workspace": "1" }, signal });
      signal.throwIfAborted();
      if (data.code !== 200) throw new Error(data.message || "插件产物校验失败");
    } catch (error) {
      signal.throwIfAborted();
      const message = errorMessage(error, "插件产物校验失败");
      lastError.value = message;
      dryRunFailures++;
      throw new Error(dryRunFailures >= 2 ? `${message}（自动修正已达 2 次上限，请停止调用工具，让用户修改原始代码后重试）` : message);
    }
    dryRunFailures = 0;
    lastError.value = "";
    artifact.value = { type: targetType.value, fileName, source };
    const result = { fileName, type: targetType.value, message: "插件产物已通过 dryRun 预校验并显示在预览区，尚未安装。请用一句话说明结果并停止调用工具。" };
    return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
  }
};

function openAgent() {
  if (!sourceCode.value.trim()) return;
  if (!modelChoices.value.length) {
    ElMessage.warning("请先在文本模型设置中配置模型");
    return;
  }
  dryRunFailures = 0;
  lastError.value = "";
  artifact.value = undefined;
  installError.value = "";
  msgList.value = [];
  agentTools.value = [submitTool];
  agentVisible.value = true;
}

async function copyPrompt() {
  try {
    await writeClipboardText(pluginConvertPrompt);
    ElMessage.success("提示词已复制，发给其他 AI 后按说明生成产物");
  } catch {
    ElMessage.warning("复制失败，请重试");
  }
}

async function confirmInstall() {
  const current = artifact.value;
  if (!current || installing.value) return;
  installing.value = true;
  installError.value = "";
  try {
    const file = new File([current.source], current.fileName, { type: "text/plain;charset=utf-8" });
    const name = await installPluginFile(current.type, file);
    const notice = importPolicyMessage(await applyImportPolicy(current.type, name, "ai"));
    if (notice.type === "error") ElMessage.warning(notice.text);
    else if (notice.type === "warning") ElMessage.warning(notice.text);
    else ElMessage.success(notice.text);
    emit("installed");
    visible.value = false;
  } catch (error) {
    installError.value = errorMessage(error, "安装插件失败，请重试");
  } finally {
    installing.value = false;
  }
}
</script>

<style lang="scss" scoped>
.convertContent {
  padding: 8px 4px;

  .convertForm {
    .sourceInput :deep(.el-textarea__inner) {
      height: min(28dvh, 220px);
      min-height: 140px;
      padding: 12px;
      font-family: "Cascadia Code", "SFMono-Regular", Consolas, monospace;
      font-size: 13px;
      line-height: 1.7;
    }
  }

  .riskAlert {
    margin-bottom: 12px;
  }

  .convertActions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;

    .el-button {
      margin-left: 0;
    }
  }

  .fieldHint {
    display: block;
    margin-top: 8px;
    line-height: 1.5;
  }

  .fieldError {
    margin-top: 12px;
  }

  .artifactPreview {
    margin-top: 16px;

    .previewHeader {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 8px;
    }

    :deep(.el-textarea__inner) {
      height: min(26dvh, 200px);
      padding: 12px;
      font-family: "Cascadia Code", "SFMono-Regular", Consolas, monospace;
      font-size: 12px;
      line-height: 1.7;
    }
  }
}

.agentPreview {
  display: flex;
  height: 100%;
  min-height: 0;
  flex-direction: column;
  gap: 12px;

  .previewHeader {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .el-textarea {
    flex: 1;
    min-height: 160px;

    :deep(.el-textarea__inner) {
      height: 100%;
      padding: 14px;
      font-family: Consolas, "Cascadia Code", monospace;
      font-size: 12px;
      line-height: 1.7;
      tab-size: 2;
    }
  }

  > .el-button {
    align-self: flex-end;
  }
}

.submissionStatus {
  margin-bottom: 12px;
  overflow-wrap: anywhere;
}
</style>
