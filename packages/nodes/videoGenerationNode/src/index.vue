<template>
  <nodeSkeleton
    v-bind="nodeProps"
    v-model:bottomVisible="node.selected"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    @fullscreen="player?.enterFullscreen()"
    :bottomWidth="660"
    :style="{ width: previewUrl && videoWidth ? `${videoWidth + 18}px` : undefined }">
    <template #topActions>
      <staleProvenanceBadge v-if="hasStaleInputs" :items="staleInputs" />
      <el-button v-if="candidateEntry" text type="warning" title="有候选版本待选择" aria-label="有候选版本待选择" @click.stop="history?.open()">v{{ candidateEntry.version }} 待选择</el-button>
      <el-button :icon="IconMusic" text :disabled="!outputFile || generating || deleting || uploading || actions?.processing" @click.stop="actions?.open('extractAudio')">提取音轨</el-button>
      <el-button :icon="IconLayersSubtract" text :disabled="!outputFile || generating || deleting || uploading || actions?.processing" @click.stop="actions?.open('separate')">分离音视频</el-button>
      <el-button :icon="IconScissors" text :disabled="!outputFile || generating || deleting || uploading || actions?.processing" @click.stop="actions?.open('trim')">截取片段</el-button>
      <el-button :icon="IconMovie" text :loading="actions?.creatingAnalysis" :disabled="!outputFile || generating || deleting || uploading || actions?.processing || actions?.creatingAnalysis" @click.stop="actions?.createFrameAnalysis()">逐帧拉片</el-button>
      <shotContinuation :player="player" :disabled="generating || deleting || uploading || actions?.processing" />
      <mediaHistory ref="history" mediaType="video" :current="outputFile" :versions="entries" :disabled="generating || deleting || uploading" @selectVersion="acceptVersion" />
      <el-button :icon="IconTransfer" :loading="uploading" :disabled="generating || deleting" text title="替换视频" aria-label="替换视频" @click.stop="fileInput?.click()">替换视频</el-button>
      <input ref="fileInput" type="file" accept="video/*" hidden aria-label="选择替换视频" :disabled="generating || deleting || uploading" @change="replaceOutput" />
    </template>
    <template #topRightActions>
      <el-dropdown trigger="click" placement="bottom-end" :disabled="!player?.ready || player?.capturing || generating || deleting || uploading" @command="player?.captureFrame($event)">
        <el-button :icon="IconPhotoScan" :loading="player?.capturing" :disabled="!player?.ready || player?.capturing || generating || deleting || uploading" text title="截取视频帧" aria-label="截取视频帧" />
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item command="current" :icon="IconPhotoScan">截取当前帧</el-dropdown-item>
            <el-dropdown-item command="first" :icon="IconPlayerSkipBack">截取首帧</el-dropdown-item>
            <el-dropdown-item command="last" :icon="IconPlayerSkipForward">截取尾帧</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </template>
    <div v-loading="generating || uploading" class="videoContent nopan" :aria-busy="generating || uploading">
      <videoPlayer
        v-if="previewUrl"
        ref="player"
        :src="previewUrl"
        label="生成视频"
        @loadedmetadata="resizeVideo" />
      <div v-else class="videoEmpty" role="img" aria-label="暂无生成视频">
        <icon-camera-ai :size="48" stroke="1.25" aria-hidden="true" />
      </div>
    </div>
    <template #bottom>
      <el-card class="promptCard" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }">
        <referenceItem
          v-if="refList.length"
          v-model="refList"
          @preview="setReferencePreview"
          @remove="removeReference" />
        <div v-if="firstFrameMode" class="referenceHint">
          {{ selectedMode === "singleImage" ? "图片引用作为本镜头首帧" : selectedMode === "startFrameOptional" ? "仅一张图片时作为尾帧；两张图片按顺序作为首帧、尾帧" : "图片引用按顺序作为首帧、尾帧" }}
        </div>
        <div v-if="data.framePlan" class="referenceHint" role="status">
          {{ data.framePlan.source === "manual" ? "手动选择" : "AI 判断" }} · {{ VIDEO_FRAME_LABELS[data.framePlan.strategy] }}：{{ data.framePlan.reason }}
          <span v-if="data.framePlan.newImageCount !== undefined">（计划新增 {{ data.framePlan.newImageCount }} 张图片）</span>
        </div>
        <div v-else-if="data.framePlanPending" class="referenceHint" role="status">待 AI 重新判断首尾帧方案，请在对话中让 AI 规划此片段。</div>
        <div class="configHeader">
          <agentEditButton :nodeId="id" :disabled="generating || deleting" />
          <el-button
            class="configToggle"
            text
            :icon="IconChevronDown"
            :aria-expanded="!configCollapsed"
            :title="configCollapsed ? '展开配置' : '收起配置'"
            :aria-label="configCollapsed ? '展开配置' : '收起配置'"
            @click.stop="toggleConfig">配置</el-button>
        </div>
        <promptInput v-model="data.promptModel" v-model:text="data.prompt" :references="referenceMentions" :materials="materialMentions" :selectMaterial="selectMaterialReference" :selectAsset="selectAssetReference" expandable />
        <div v-show="!configCollapsed" class="configBody">
          <el-switch v-model="data.alwaysIncludeUpstream" activeText="始终注入上游文本" inactiveText="自动注入上游文本" :disabled="generating || deleting" aria-label="注入上游文本策略" />
          <generationSettings
            v-model:duration="data.duration"
            v-model:resolution="data.resolution"
            v-model:ratio="data.ratio"
            v-model:mode="data.mode"
            v-model:generateAudio="data.generateAudio"
            v-model:other="data.other"
            v-model:framePlan="data.framePlan"
            v-model:framePlanPending="data.framePlanPending"
            :ratios="ratioOptions"
            :model="selectedModel"
            :disabled="generating || deleting || !selectedModel" />
        </div>
        <div class="promptFooter">
          <el-select
            v-model="data.model"
            class="modelSelect"
            filterable
            :loading="modelsLoading"
            :disabled="generating || deleting"
            placeholder="选择模型"
            aria-label="生成模型"
            noDataText="请先在设置中添加视频模型"
            placement="top-start"
            @visible-change="(visible) => visible && loadModels().catch((error) => showNodeError(error, '模型读取失败'))">
            <template #prefix><icon-sparkles :size="17" /></template>
            <el-option-group v-for="provider in modelGroups" :key="provider.id" :label="provider.label">
              <el-option
                v-for="item in provider.models"
                :key="item.modelId"
                :label="item.label"
                :value="JSON.stringify([item.providerId, item.modelId])" />
            </el-option-group>
          </el-select>
          <div class="generationActions">
            <mediaPrice v-if="generationInput" :input="{ ...generationInput, mediaType: 'video' }" :supported="selectedModel?.supportsPrice === true" />
            <el-button
              class="sendButton"
              :icon="generating ? IconPlayerStop : IconArrowUp"
              :disabled="deleting || uploading || (!generating && (!generationPrompt || !selectedModel || !!framePlanError))"
              :title="generateTitle"
              :aria-label="generateTitle"
              @click="generating ? generationController?.abort() : startGeneration({}).catch((error) => showNodeError(error, '视频生成失败', { nodeId: id }))" />
          </div>
        </div>
        <div v-if="generationError" class="generationFailure" role="alert">
          <span class="generationFailureText">上次生成失败：{{ generationErrorHint }}</span>
          <details class="generationFailureDetails">
            <summary>技术详情</summary>
            <pre class="generationFailureRaw">{{ generationErrorRaw }}</pre>
          </details>
        </div>
        <div v-if="!generating && generationWarning" class="generateHint" role="status">{{ generationWarning }}</div>
        <div v-if="!generating && generateBlockedReason" class="generateHint" role="status">{{ generateBlockedReason }}</div>
      </el-card>
    </template>
  </nodeSkeleton>
  <videoActions ref="actions" :file="outputFile" :src="previewUrl" :disabled="generating || deleting || uploading" />
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { useVueFlow } from "@vue-flow/core";
import { ElButton, ElCard, ElSelect, ElOption, ElOptionGroup, ElSwitch, ElLoading, ElDropdown, ElDropdownMenu, ElDropdownItem } from "element-plus";
import { IconCameraAi, IconSparkles, IconArrowUp, IconPlayerStop, IconTransfer, IconMusic, IconLayersSubtract, IconScissors, IconMovie, IconPhotoScan, IconPlayerSkipBack, IconPlayerSkipForward, IconChevronDown } from "@tabler/icons-vue";
import { submitWithProvenance, nodeSkeleton, nodeTools, normalizeModelValue, requireActiveMediaVersion, useNode, useNodeInputs, useNodeVersions, z, reportMediaTaskResult, type NodeMediaModel, type NodeVideoRequest, type NodeHandle, type NodeMediaCallContext, type NodeMediaAdjustment } from "@easyvideogen/nodes-scaffold/runtime";
import { groupNodeModels } from "@easyvideogen/node-shared/groupNodeModels";
import { dismissNodeError, showNodeError } from "@easyvideogen/node-shared/showNodeError";
import { describeNodeError } from "@easyvideogen/node-shared/nodeErrorAdvice";
import { useNodeGeneration } from "@easyvideogen/node-shared/useNodeGeneration";
import { useNodeReferences } from "@easyvideogen/node-shared/useNodeReferences";
import { useModelForm } from "@easyvideogen/node-shared/useModelForm";
import { getPromptText } from "@easyvideogen/node-shared/promptText";
import agentEditButton from "@easyvideogen/node-shared/agentEditButton";
import promptInput from "@easyvideogen/node-shared/promptInput";
import videoPlayer from "@easyvideogen/node-video/videoPlayer";
import videoActions from "@easyvideogen/node-video/videoActions";
import shotContinuation from "@easyvideogen/node-video/shotContinuation";
import referenceItem from "@easyvideogen/node-shared/referenceItem";
import mediaHistory from "@easyvideogen/node-shared/mediaHistory";
import mediaPrice from "@easyvideogen/node-shared/mediaPrice";
import staleProvenanceBadge from "@easyvideogen/node-shared/staleProvenanceBadge";
import { useProvenanceStatus } from "@easyvideogen/node-shared/useProvenanceStatus";
import generationSettings from "./components/generationSettings.vue";
import { VIDEO_FRAME_LABELS, videoFramePlanSchema, mergeVideoFramePlan, readVideoFramePlan, supportsVideoFrameStrategy, validateVideoFrameRequest, type VideoFramePlan } from "@easyvideogen/node-shared/videoSettings";
import { storyboardShotIdFromIncomingEdges, videoVersionShotId } from "@easyvideogen/node-shared/shotAttribution";
import { firstFramePlan, firstFrameReferences, referenceKey } from "./firstFrame";

defineOptions({
  inheritAttrs: false,
  icon: IconCameraAi,
  handles: [
    { id: "in", type: "target", dataType: ["IMAGE", "VIDEO", "AUDIO", "STRING"], label: "图片、视频、音频、文本输入" },
    { id: "video", type: "source", dataType: "VIDEO", label: "视频输出" },
  ] satisfies NodeHandle[],
});
const vLoading = ElLoading.directive;
const { id, node, nodeProps, nodeEvent, outputs, files, ai, updateNodeInternals } = useNode({
  label: "视频生成",
});
const { entries, candidateEntry, findDuplicateVersion, applyVersion, acceptVersion } = useNodeVersions(outputs, "video", "VIDEO");
const { getTargetSources, getTargetValues, waitForTargetInputs } = useNodeInputs();
const flow = useVueFlow();
type PromptModel = NonNullable<InstanceType<typeof promptInput>["$props"]["modelValue"]>;
const data = computed(() => node.data as { prompt: string; promptModel: PromptModel; model: string; duration?: number; resolution: string; ratio: string; mode: string; generateAudio: boolean; other: Record<string, unknown>; alwaysIncludeUpstream?: boolean; configCollapsed?: boolean; framePlan?: VideoFramePlan; framePlanPending?: boolean });
// ACT: 默认折叠，避免 agent 自动落点的卡片过重。
const configCollapsed = computed(() => data.value.configCollapsed !== false);
function toggleConfig() {
  data.value.configCollapsed = !configCollapsed.value;
}
data.value.prompt ??= "";
data.value.promptModel ??= [];
data.value.model ??= "";
data.value.resolution ??= "";
data.value.mode ??= "";
data.value.generateAudio ??= true;
data.value.ratio ??= "9:16";
data.value.other ??= {};
data.value.alwaysIncludeUpstream ??= false;
const { refList, referenceMentions, materialMentions, selectMaterialReference, selectAssetReference, setReferencePreview, removeReference } = useNodeReferences();
const { staleInputs, hasStaleInputs } = useProvenanceStatus(files);
const models = shallowRef<NodeMediaModel[]>([]);
// ACT: 首帧也按“正在读取模型”解释，避免未配置模型与尚未加载完成被混为一谈。
const modelsLoading = ref(true);
const uploading = ref(false);
const fileInput = ref<HTMLInputElement>();
const history = ref<InstanceType<typeof mediaHistory>>();
let disposed = false;
const deleting = ref(false);
const player = ref<InstanceType<typeof videoPlayer>>();
const actions = ref<InstanceType<typeof videoActions>>();
const videoWidth = ref(0);
let generationController: AbortController | undefined;
const generationState = useNodeGeneration(outputs, () => generationController?.abort());
const { generating, warning: generationWarning } = generationState;
let generation: Promise<void> | undefined;
let modelsRequest: Promise<void> | undefined;
const selectedModel = computed(() => models.value.find((item) => JSON.stringify([item.providerId, item.modelId]) === data.value.model));
// ACT: 失败原因随节点数据持久化，刷新后仍能显示任务终态错误，不再只靠一次性通知。
const failureState = computed(() => node.data as typeof node.data & { generationError?: string; generationErrorTaskId?: string });
const generationError = computed(() => failureState.value.generationError ?? "");
// ACT: 刷新后的失败横幅也显示分类后的原始原因，不再重复供应商兜底建议。
// ACT: 横幅只写清「发生了什么 + 下一步」；原始异常只折叠进技术详情。
const generationErrorAdvice = computed(() => generationError.value ? describeNodeError(generationError.value) : undefined);
const generationErrorHint = computed(() => generationErrorAdvice.value?.hint ?? "");
const generationErrorRaw = computed(() => generationErrorAdvice.value?.reason ?? generationError.value);
function setGenerationError(message: string, taskId?: string) {
  const record = failureState.value;
  if (!message) {
    delete record.generationError;
    delete record.generationErrorTaskId;
    return;
  }
  record.generationError = message;
  if (taskId) record.generationErrorTaskId = taskId;
  else delete record.generationErrorTaskId;
}
// ACT: 按钮禁用原因要在节点内可见，并把同一原因作为 title/aria-label；不能只在下拉里才能发现。
const generateBlockedReason = computed(() => {
  if (generating.value) return "";
  if (deleting.value) return "节点正在删除，暂时不能生成";
  if (uploading.value) return "正在替换视频，完成后再生成";
  if (modelsLoading.value) return "正在读取可用的视频模型";
  if (!models.value.length) return "未配置可用的视频模型，请先在设置中添加视频供应商与视频模型";
  if (!selectedModel.value) return "请选择视频模型后再生成";
  if (framePlanError.value) return framePlanError.value;
  if (!generationPrompt.value) return "请输入提示词后再生成";
  return "";
});
const generateTitle = computed(() => generating.value ? "停止生成" : generateBlockedReason.value || "生成视频");
const ratioOptions = computed(() => selectedModel.value?.ratios ?? []);
useModelForm(data, selectedModel);
// ACT: 节点 data.mode 必须是 JSON 字符串（枚举也是 "singleImage" 而不是裸 singleImage）；
// 旧节点可能存过裸字符串，读取时兼容，否则模式会被 watcher 误判无效并改成参考数组。
function modeValue(value: string | undefined) {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed === "string" || Array.isArray(parsed)) return parsed as NodeVideoRequest["mode"];
  } catch { /* backward compatibility for older raw mode strings */ }
  return value as NodeVideoRequest["mode"];
}
function storedMode(value: unknown) {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed === "string" || Array.isArray(parsed)) return JSON.stringify(parsed);
    } catch { /* raw mode string */ }
  }
  return JSON.stringify(value);
}
const selectedMode = computed(() => {
  const stored = modeValue(data.value.mode);
  return selectedModel.value?.mode?.find((item) => JSON.stringify(item) === JSON.stringify(stored)) as NodeVideoRequest["mode"];
});
const frameMode = computed(() => ["startEndRequired", "endFrameOptional", "startFrameOptional"].includes(String(selectedMode.value)));
const firstFrameMode = computed(() => selectedMode.value === "singleImage" || frameMode.value);
// ACT: 参数被识别为首尾帧时，顺序说明和模式都在折叠配置里；挂上图片后自动展开一次，别让用户以为没有这个能力。
watch([() => refList.value.length, frameMode], ([count, isFrameMode]) => {
  if (count > 0 && isFrameMode && configCollapsed.value) data.value.configCollapsed = false;
});
const mediaCounts = computed(() => ({
  image: refList.value.filter((item) => item.dataType === "IMAGE").length,
  video: refList.value.filter((item) => item.dataType === "VIDEO").length,
  audio: refList.value.filter((item) => item.dataType === "AUDIO").length,
}));
const matchingModes = computed(() => getMatchingModes(selectedModel.value));

function getMatchingModes(choice?: NodeMediaModel) {
  // ACT: 与 Agent 提交共用 mode×素材规则，避免手工节点和工具各维护一套不一致逻辑。
  return (choice?.mode ?? []).filter(mode => mediaModeMatches(mode, mediaCounts.value)
    && (!data.value.framePlan || supportsVideoFrameStrategy(data.value.framePlan.strategy, [mode])));
}

function getDurations(choice: NodeMediaModel) {
  return [...new Set((choice.durationResolutionMap ?? []).flatMap((item) => item.duration))].sort((a, b) => a - b);
}

function getResolutions(choice: NodeMediaModel, duration?: number) {
  return [...new Set((choice.durationResolutionMap ?? []).filter((item) => item.duration.includes(duration!)).flatMap((item) => item.resolution))]
    .sort((left, right) => resolutionRank(left) - resolutionRank(right));
}

function resolutionRank(value: string) {
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? (/k$/i.test(value) ? number * 1000 : number) : 0;
}

function getDefaultDuration(choice: NodeMediaModel) {
  const durations = getDurations(choice);
  const preferred = choice.defaults?.duration;
  return preferred !== undefined && durations.includes(preferred) ? preferred : durations[Math.floor((durations.length - 1) / 2)];
}

function getDefaultResolution(choice: NodeMediaModel, duration?: number) {
  const resolutions = getResolutions(choice, duration);
  const preferred = choice.defaults?.resolution;
  // ACT: 未声明默认值时取中间档，不默认最高档/最贵档；用户仍可在设置里手动升档。
  return preferred && resolutions.includes(preferred) ? preferred : resolutions[Math.floor((resolutions.length - 1) / 2)];
}
// ACT: 引用改变时只替换不适用的模式；普通媒体优先作为参考，避免自动变成首尾帧。
watch([selectedModel, matchingModes, () => data.value.mode], ([choice, matches]) => {
  const stored = modeValue(data.value.mode);
  if (!choice || matches.some((item) => JSON.stringify(item) === JSON.stringify(stored))) return;
  const modes = choice.mode ?? [];
  const mode = matches.find(Array.isArray) ?? matches.find((item) => item === "singleImage")
    ?? matches.find((item) => item === "endFrameOptional") ?? matches[0]
    ?? modes.find((item) => JSON.stringify(item) === JSON.stringify(stored)) ?? modes.find(Array.isArray) ?? modes[0];
  data.value.mode = mode === undefined ? "" : JSON.stringify(mode);
}, { flush: "sync" });
// ACT: 参数在节点内归一化，未选中、未挂载底部设置时也可由 Agent 直接生成。
watch([selectedModel, () => data.value.duration], ([choice]) => {
  if (!choice) return;
  const durations = getDurations(choice);
  if (!durations.includes(data.value.duration!)) data.value.duration = getDefaultDuration(choice);
  const resolutions = getResolutions(choice, data.value.duration);
  if (!resolutions.includes(data.value.resolution)) data.value.resolution = getDefaultResolution(choice, data.value.duration) ?? "";
  const ratios = ratioOptions.value;
  if (!ratios.includes(data.value.ratio)) data.value.ratio = ratios.includes("16:9") ? "16:9" : ratios[0] ?? "";
  // ACT: 未声明音频（undefined）不能折叠成无声；请求层按未知处理，不猜、不剥。
  if (choice.audio === true) data.value.generateAudio = true;
  else if (choice.audio === false) data.value.generateAudio = false;
}, { flush: "sync" });
const modelGroups = computed(() => groupNodeModels(models.value));
// ACT: 分镜正文末尾的结构化 JSON 与前面散文同源；编译层整段剥离后再注入，
// 视频 prompt 只用散文，JSON 保留在节点正文供人工与下游工具读取。
import { compileShotPrompt, dialectOfModel, mediaModeMatches, type ShotRef } from "@easyvideogen/node-shared/shot";

function getGenerationPrompt(prompt: string, references = refList.value) {
  const textToVideo = selectedMode.value === "text" || (!selectedMode.value && mediaCounts.value.image + mediaCounts.value.video + mediaCounts.value.audio === 0);
  // ACT: 有参考媒体且已写运动提示词时，不重复注入场景/角色全文；空提示词仍保留上游文本兜底。
  const includeUpstream = textToVideo || data.value.alwaysIncludeUpstream || !prompt.trim();
  // ACT: 预览正文在模型尚未加载时保留 generic 兜底；真正提交前在 startGeneration 校验 adapter，不能静默计费。
  const dialect = dialectOfModel(selectedModel.value?.providerId, selectedModel.value?.modelId, selectedMode.value, selectedModel.value?.adapter) ?? "generic";
  const refs: ShotRef[] = references.map(item => {
    if (item.dataType === "STRING") return { kind: "text", text: typeof item.value === "string" ? item.value : "" };
    const kind = item.dataType === "IMAGE" ? "image" : item.dataType === "VIDEO" ? "video" : "audio";
    const media = item.value as { url?: string; mimeType?: string } | undefined;
    return { kind, path: media?.url ?? "", mimeType: media?.mimeType };
  });
  // ACT: 只有真实首帧存在时才允许删减静态信息；startFrameOptional 单图是尾帧，不能当成首帧。
  const imageCount = references.filter(item => item.dataType === "IMAGE").length;
  const hasStartFrameMode = ["singleImage", "startEndRequired", "endFrameOptional", "startFrameOptional"].includes(String(selectedMode.value));
  const hasStartFrame = hasStartFrameMode && (selectedMode.value !== "startFrameOptional" || imageCount > 1);
  return compileShotPrompt({ prompt, refs: includeUpstream ? refs : [], mode: selectedMode.value ?? "text", hasStartFrame, dialect }).prompt;
}
const generationPrompt = computed(() => getGenerationPrompt(data.value.prompt));
const generationInput = computed(() => getGenerationInput(data.value.prompt));
const framePlanError = computed(() => {
  if (data.value.framePlanPending) return "请先让 AI 为此片段重新判断首尾帧方案，或手动选择策略。";
  if (!generationInput.value || !data.value.framePlan) return "";
  try { validateVideoFrameRequest(generationInput.value); return ""; }
  catch (error) { return error instanceof Error ? error.message : String(error); }
});

function getGenerationInput(prompt: string): Omit<NodeVideoRequest, "directory"> | undefined {
  const choice = selectedModel.value;
  if (!choice) return;
  const references = refList.value;
  const images: NonNullable<NodeVideoRequest["images"]> = [];
  const videos: NonNullable<NodeVideoRequest["videos"]> = [];
  const audios: NonNullable<NodeVideoRequest["audios"]> = [];
  const referenceOrder: NonNullable<NodeVideoRequest["referenceOrder"]> = references.map(item => {
    if (item.dataType === "IMAGE" && item.value) {
      const index = images.push({ path: item.value.url, mimeType: item.value.mimeType }) - 1;
      return { type: "image", index };
    }
    if (item.dataType === "VIDEO" && item.value) {
      const index = videos.push({ path: item.value.url, mimeType: item.value.mimeType }) - 1;
      return { type: "video", index };
    }
    if (item.dataType === "AUDIO" && item.value) {
      const index = audios.push({ path: item.value.url, mimeType: item.value.mimeType }) - 1;
      return { type: "audio", index };
    }
    return { type: "text" };
  });
  // 单图模式也必须通过独立的 firstFrame 字段提交。
  const firstFrame = firstFrameMode.value && (selectedMode.value !== "startFrameOptional" || images.length > 1) ? images[0] : undefined;
  const lastFrame = frameMode.value ? images[selectedMode.value === "startFrameOptional" && images.length === 1 ? 0 : 1] : undefined;
  return {
    // ACT: 账本与“上一镜已采用视频”核对都按 shotId 聚合：先认节点/来源上的唯一镜头，再认唯一入边分镜；
    // 仍无法证明时按 unassigned 记账。
    shotId: videoVersionShotId(
      { id, type: node.type, data: node.data },
      { params: { mode: selectedMode.value }, referenceOrder: references.map(referenceKey) },
      nodeId => flow.findNode(nodeId),
      storyboardShotIdFromIncomingEdges(id, flow.getEdges.value, nodeId => flow.findNode(nodeId)),
    ),
    // ACT: 服务端必须知道当前目标节点，才能读取同源分镜正文并把生成结果与输入连线保持一致。
    targetNodeId: id,
    upstreamText: "auto",
    providerId: choice.providerId,
    modelId: choice.modelId,
    prompt: getGenerationPrompt(prompt, references),
    mode: selectedMode.value,
    duration: data.value.duration,
    resolution: data.value.resolution || undefined,
    ratio: ratioOptions.value.length ? data.value.ratio || undefined : undefined,
    generateAudio: choice.audio === "optional" ? data.value.generateAudio : choice.audio,
    other: Object.keys(data.value.other).length ? { ...data.value.other } : undefined,
    outputDirectory: `assets/${id}`,
    images: firstFrameMode.value ? undefined : images,
    firstFrame,
    lastFrame,
    framePlan: data.value.framePlan,
    videos,
    audios,
    referenceOrder: referenceOrder.map(reference => firstFrameMode.value && reference.type === "image"
      ? { type: reference.index === 0 && firstFrame ? "firstFrame" : "lastFrame" } : reference),
  };
}
const outputFile = computed(() => outputs.value.video?.dataType === "VIDEO" ? outputs.value.video.value : undefined);
const previewUrl = files.useFileUrl(
  outputFile,
  (error) => showNodeError(error, "视频读取失败")
);

onMounted(() => {
  window.addEventListener("easyvideogen:plugin-installed", refreshProviderModels);
  window.addEventListener("easyvideogen:provider-config-changed", refreshProviderModels);
  void loadModels().catch(error => { if (!disposed) showNodeError(error, "模型读取失败"); });
});
onScopeDispose(() => {
  disposed = true;
  window.removeEventListener("easyvideogen:plugin-installed", refreshProviderModels);
  window.removeEventListener("easyvideogen:provider-config-changed", refreshProviderModels);
  generationController?.abort();
});

async function refreshProviderModels(event: Event) {
  if (event.type === "easyvideogen:plugin-installed" && (event as CustomEvent<{ type?: string }>).detail?.type !== "provider") return;
  try {
    await generation;
    if (!disposed && !deleting.value) await loadModels();
  } catch (error) {
    if (!disposed) showNodeError(error, "模型读取失败");
  }
}

async function replaceOutput(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || generating.value || deleting.value || uploading.value || disposed) return;
  if (!file.type.startsWith("video/")) return void showNodeError("请选择视频文件", "视频替换失败");
  if (!file.size || file.size > 100 * 1024 * 1024) return void showNodeError("视频不能为空且不能超过 100 MB", "视频替换失败");
  uploading.value = true;
  try {
    const workspace = files.getWorkspaceFiles();
    const url = await files.uploadFile(file);
    if (disposed) {
      await workspace.remove(url);
      return;
    }
    // ACT: 保留历史输出文件，避免破坏撤销记录和复制节点的引用。
    applyVersion({ url, mimeType: file.type }, "import");
  } catch (error) {
    showNodeError(error, "视频替换失败");
  } finally {
    uploading.value = false;
  }
}

function loadModels() {
  if (modelsRequest) return modelsRequest;
  modelsLoading.value = true;
  modelsRequest = ai.getMediaModels().then((items) => {
    if (disposed || generating.value || deleting.value) return;
    models.value = items.filter((item) => item.type === "video");
    // ACT: 旧值统一规范成 [providerId, modelId] JSON；无法识别时保留当前值并交给 setConfig/生成报错，不猜模型。
    const normalized = normalizeModelValue(data.value.model);
    if (normalized) data.value.model = normalized;
    // ACT: 空配置只采用用户保存的偏好；没有偏好就保持未选择，不再硬编码或取列表首项。
    if (!data.value.model) {
      const preferred = models.value.find((item) => item.preferred);
      if (preferred) data.value.model = JSON.stringify([preferred.providerId, preferred.modelId]);
    }
  }).finally(() => {
    modelsLoading.value = false;
    modelsRequest = undefined;
  });
  return modelsRequest;
}

async function startGeneration(context: NodeMediaCallContext = {}) {
  if (generating.value) throw new Error("视频正在生成，请等待完成");
  if (uploading.value) throw new Error("视频正在替换，请等待完成");
  if (deleting.value) throw new Error("节点正在删除");
  if (!selectedModel.value) throw new Error("请先选择视频模型");
  if (!selectedModel.value.adapter) throw new Error(`模型 ${selectedModel.value.providerId}/${selectedModel.value.modelId} 未登记版本化 adapter，已拒绝提交；请更新供应商适配文件`);
  await waitForTargetInputs(id, "in");
  await nextTick();
  if (generating.value) throw new Error("视频正在生成，请等待完成");
  const choice = selectedModel.value;
  // ACT: 提交时按稳定 ID 解析，避免依赖编辑器挂载及异步重排同步。
  const references = referenceMentions.value;
  const prompt = data.value.promptModel.length ? getPromptText(data.value.promptModel, referenceId => {
    const value = references.find(reference => reference.id === referenceId)?.value;
    if (value === undefined) throw new Error("提示词引用的素材已失效，请重新选择引用");
    return value;
  }) : data.value.prompt;
  const input = getGenerationInput(prompt);
  if (!choice || !input) throw new Error("请先选择视频模型");
  if (framePlanError.value) throw new Error(framePlanError.value);
  validateVideoFrameRequest(input);
  if (!input.prompt) throw new Error("请输入生成提示词");
  if (refList.value.some(item => item.value === undefined)) throw new Error("引用节点暂无内容，请先补充引用内容");
  if (refList.value.some(item => typeof item.value === "string" && !item.value.trim())) throw new Error("文本节点内容为空，请先写入文本或断开该连线后再生成");
  for (const match of input.prompt.matchAll(/\{\{ref (\d+)\}\}/g)) {
    const reference = refList.value[Number(match[1]) - 1];
    if (reference?.dataType === "STRING" && !reference.value?.trim()) throw new Error(`参考 ${match[1]} 的文本为空，请补充内容或移除提示词中的引用`);
  }
  if (choice.mode?.length && !matchingModes.value.length) throw new Error("当前模型没有适合这些参考素材的生成模式，请更换模型或调整引用");
  const workspace = files.getWorkspaceFiles();
  // ACT: 本次提交实际消费的引用顺序随产物版本固定，生成期间换线后重生成仍指向同一批素材。
  const submittedReferenceOrder = refList.value.map(referenceKey);
  const submittedModel = data.value.model;
  // ACT: 新的尝试开始后先清掉上次失败横幅；中止或成功都不会留下过期原因。
  setGenerationError("");
  const controller = new AbortController();
  generationController = controller;
  // ACT: 工具立即返回，任务由节点持有，停止或卸载时取消。
  generation = generationState.run(() => submitWithProvenance(getTargetSources(id, "in"), workspace, async () => {
    const { directory } = await workspace.list();
    controller.signal.throwIfAborted();
    return ai.generateVideo({ ...input, directory }, context, controller.signal);
  })
    .then(async ({ captured, result: [result] }) => {
      controller.signal.throwIfAborted();
      if (!result) throw new Error("供应商未返回视频");
      const delivered = result as typeof result & { warning?: string; request?: Record<string, unknown>; adjustments?: NodeMediaAdjustment[]; requestedDurationSeconds?: number; sourceDurationSeconds?: number; durationSeconds?: number };
      generationState.setWarning([delivered.warning, delivered.adjustments?.map(item => item.message).join("；")].filter(Boolean).join("；") || undefined);
      // ACT: 手动节点版本也要记录授权请求时长与真实源时长，否则时间轴只能回去猜或重新探测。
      const finalRequest = delivered.request;
      if (finalRequest) {
        if (typeof finalRequest.duration === "number") data.value.duration = finalRequest.duration;
        if (typeof finalRequest.resolution === "string") data.value.resolution = finalRequest.resolution;
        if (typeof finalRequest.ratio === "string") data.value.ratio = finalRequest.ratio;
        if (typeof finalRequest.generateAudio === "boolean") data.value.generateAudio = finalRequest.generateAudio;
        if (finalRequest.mode !== undefined) data.value.mode = storedMode(finalRequest.mode);
        if (finalRequest.other && typeof finalRequest.other === "object" && !Array.isArray(finalRequest.other)) data.value.other = finalRequest.other as Record<string, unknown>;
      }
      const requestedDurationSeconds = delivered.requestedDurationSeconds ?? (typeof finalRequest?.duration === "number" ? finalRequest.duration : input.duration);
      const sourceDurationSeconds = delivered.sourceDurationSeconds ?? delivered.durationSeconds;
      const params = {
        ...input,
        ...(finalRequest ?? {}),
        ...(result.taskId ? { taskId: result.taskId } : {}),
        ...(result.sha256 ? { contentHash: result.sha256 } : {}),
        ...(requestedDurationSeconds !== undefined ? { requestedDurationSeconds } : {}),
        ...(sourceDurationSeconds !== undefined ? { sourceDurationSeconds } : {}),
      };
      const provenance = input.shotId ? { ...(captured?.provenance ?? { inputs: [] }), shotId: input.shotId } : captured?.provenance;
      applyVersion({ url: result.path, mimeType: result.mimeType }, "generate", "active", {
        prompt: input.prompt, model: submittedModel, params, referenceOrder: submittedReferenceOrder,
        ...(captured ? { inputsHash: captured.inputsHash } : {}),
        ...(provenance ? { provenance } : {}),
      });
      setGenerationError("");
      dismissNodeError("视频生成失败");
      await reportMediaTaskResult(result).catch(error => console.warn("视频结果通知失败", error));
    }))
    .catch((error) => {
      if (!deleting.value && !disposed) {
        if (!(error instanceof Error && error.name === "AbortError")) {
          const taskId = typeof (error as { taskId?: unknown })?.taskId === "string" ? (error as { taskId: string }).taskId : undefined;
          setGenerationError(generationState.error.value || "视频生成失败", taskId);
        }
        showNodeError(error, "视频生成失败", { nodeId: id });
      }
    })
    .finally(() => {
      generationController = undefined;
    });
  return { status: "generating" };
}

nodeEvent.on("save", (reason) => {
  if (reason === "reload" && (generating.value || uploading.value || deleting.value)) throw new Error("视频处理中，请完成后再刷新节点");
});
nodeEvent.on("delete", async () => {
  if (uploading.value) throw new Error("视频正在替换，请稍后删除节点");
  deleting.value = true;
  const pendingGeneration = generating.value ? generation : undefined;
  generationController?.abort();
  try {
    if (pendingGeneration) {
      void pendingGeneration.then(() => files.removeNodeFiles()).catch(error => console.warn("视频节点文件清理失败", error));
    } else {
      await files.removeNodeFiles();
    }
  } finally {
    deleting.value = false;
  }
});

async function resizeVideo(event: Event) {
  const video = event.currentTarget as HTMLVideoElement;
  if (!video.videoWidth || !video.videoHeight) return;
  videoWidth.value = Math.max(180, (240 * video.videoWidth) / video.videoHeight);
  await nextTick();
  updateNodeInternals();
}

function getConfig(availableModels: NodeMediaModel[] = models.value) {
  const choice = availableModels.find(item => JSON.stringify([item.providerId, item.modelId]) === data.value.model);
  return {
    config: {
      providerId: choice?.providerId ?? "",
      modelId: choice?.modelId ?? "",
      duration: data.value.duration,
      resolution: data.value.resolution,
      ratio: data.value.ratio,
      mode: selectedMode.value,
      generateAudio: data.value.generateAudio,
      other: data.value.other,
      framePlan: data.value.framePlan,
      framePlanPending: data.value.framePlanPending,
    },
    models: availableModels,
    ratios: choice?.ratios ?? [],
    matchingModes: getMatchingModes(choice),
  };
}

nodeTools.register({
  name: "getConfig",
  description: "读取此视频生成节点的当前配置、可选视频模型能力、模型比例及适合当前引用的模式，不含密钥；时长与分辨率须符合 durationResolutionMap，比例须在模型 ratios 中",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    const available = (await ai.getMediaModels()).filter(item => item.type === "video");
    signal?.throwIfAborted();
    return getConfig(available);
  },
});

nodeTools.register({
  name: "setConfig",
  description: "修改此视频生成节点的模型、时长、分辨率、比例、模式或声音；先用 getConfig 查询能力，providerId 与 modelId 必须同时提供；mode 使用返回的原始字符串或数组，须匹配当前引用；不修改提示词、不启动生成",
  parameters: z.strictObject({
    providerId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    duration: z.number().positive().optional(),
    resolution: z.string().min(1).optional(),
    ratio: z.string().min(1).optional(),
    mode: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    generateAudio: z.boolean().optional(),
  }).refine((args) => (args.providerId === undefined) === (args.modelId === undefined), "providerId 与 modelId 必须同时提供"),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    if (generating.value || deleting.value) throw new Error("节点正在生成或删除，请稍后修改配置");
    await loadModels();
    signal?.throwIfAborted();
    if (generating.value || deleting.value) throw new Error("节点正在生成或删除，请稍后修改配置");
    const choice = args.modelId === undefined ? selectedModel.value
      : models.value.find((item) => item.providerId === args.providerId && item.modelId === args.modelId);
    if (!choice) throw new Error("请选择 getConfig 返回的有效视频模型");
    const durations = getDurations(choice);
    if (args.duration !== undefined && !durations.includes(args.duration)) throw new Error(`当前模型不支持时长 ${args.duration}，可选：${durations.join("、")}`);
    const duration = args.duration ?? (durations.includes(data.value.duration!) ? data.value.duration : getDefaultDuration(choice));
    const resolutions = getResolutions(choice, duration);
    if (args.resolution !== undefined && !resolutions.includes(args.resolution)) throw new Error(`当前时长不支持分辨率 ${args.resolution}，可选：${resolutions.join("、")}`);
    const resolution = args.resolution ?? (resolutions.includes(data.value.resolution) ? data.value.resolution : getDefaultResolution(choice, duration) ?? "");
    const ratios = choice.ratios ?? [];
    if (args.ratio !== undefined && !ratios.includes(args.ratio)) throw new Error(`当前模型不支持比例 ${args.ratio}，可选：${ratios.join("、")}`);
    if (args.mode !== undefined && !getMatchingModes(choice).some((item) => JSON.stringify(item) === JSON.stringify(args.mode))) throw new Error("所选模式不受当前模型支持或不适用于当前引用，请根据模型能力及已连接素材选择");
    if (args.generateAudio !== undefined && choice.audio !== "optional" && args.generateAudio !== (choice.audio === true)) throw new Error("当前模型不支持切换声音，请查看 getConfig 返回的 audio 能力");
    data.value.model = JSON.stringify([choice.providerId, choice.modelId]);
    data.value.duration = duration;
    data.value.resolution = resolution;
    if (args.ratio !== undefined) data.value.ratio = args.ratio;
    if (args.mode !== undefined) data.value.mode = JSON.stringify(args.mode);
    if (args.generateAudio !== undefined) data.value.generateAudio = args.generateAudio;
    return getConfig();
  },
});

nodeTools.register({
  name: "setFramePlan",
  description: "保存本视频片段的 AI 首尾帧方案与理由，不启动生成。strategy 为 none/first/firstLast；已有用户手动方案时保留并返回该方案。先按实际片段起止约束与真实模型能力判断，优先复用合适素材；返回方案用于生成请求的 framePlan，不能据此宣称实际 mode/图片已经配置完成。",
  parameters: videoFramePlanSchema.omit({ source: true }),
  execute(args) {
    if (generating.value || deleting.value) throw new Error("节点正在生成或删除，请稍后修改方案");
    data.value.framePlan = mergeVideoFramePlan(data.value.framePlan, { ...args, source: "auto" });
    data.value.framePlanPending = false;
    return { framePlan: data.value.framePlan };
  },
});

nodeTools.register({
  name: "setFirstFrame",
  description: "将画布图片节点设为本镜头首帧，切换到模型支持的首帧模式；保留已设置的尾帧和文本输入，移除其他媒体输入连线，不启动生成",
  parameters: z.strictObject({ imageNodeId: z.string().min(1) }),
  async execute({ imageNodeId }, { signal }) {
    await loadModels();
    signal?.throwIfAborted();
    if (disposed || generating.value || deleting.value || uploading.value) throw new Error("镜头正在处理，请稍后设置首帧");
    if (!selectedModel.value) throw new Error("请先为下一镜头选择视频模型");
    const imageNode = flow.findNode(imageNodeId);
    if (imageNode?.data.outputs?.image?.dataType !== "IMAGE") throw new Error("首帧图片已失效，请重新截取");
    const references = getTargetValues(id, "in");
    const previousOrder = (node.data as { referenceOrder?: Record<string, string[]> }).referenceOrder;
    const { mode, keepKeys } = firstFrameReferences(references, previousOrder?.in, selectedModel.value.mode ?? [], selectedMode.value);
    const keep = new Set(keepKeys);
    const removed = flow.getEdges.value.filter(edge => edge.target === id && edge.targetHandle === "in"
      && edge.data?.kind !== "derived" && !keep.has(referenceKey({ source: edge.source, sourceHandle: edge.sourceHandle ?? "" })));
    const previousMode = data.value.mode;
    const edgeId = crypto.randomUUID();
    try {
      flow.removeEdges(removed);
      flow.addEdges({ id: edgeId, source: imageNodeId, sourceHandle: "image", target: id, targetHandle: "in" });
      (node.data as { referenceOrder?: Record<string, string[]> }).referenceOrder = {
        ...previousOrder,
        in: [referenceKey({ source: imageNodeId, sourceHandle: "image" }), ...keepKeys],
      };
      // 先等待引用事件更新，再写模式，避免被基于旧引用数量的同步 watcher 覆盖。
      await nextTick();
      signal?.throwIfAborted();
      if (disposed || flow.findNode(id) !== node) throw new Error("镜头已关闭，请重新设置");
      data.value.mode = JSON.stringify(mode);
    } catch (error) {
      flow.removeEdges([edgeId]);
      flow.addEdges(removed);
      (node.data as { referenceOrder?: Record<string, string[]> }).referenceOrder = previousOrder;
      await nextTick();
      data.value.mode = previousMode;
      throw error;
    }
    return { mode, imageNodeId };
  },
});

nodeTools.register({
  name: "setPrompt",
  description: "修改此节点的视频生成提示词，支持 {{ref 1}} 等参考标记；只修改提示词，不启动生成",
  parameters: z.strictObject({ prompt: z.string().describe("视频生成提示词，支持 {{ref 1}} 参考标记。文生视频写全场景（具体名词清单）+光线（光源+冷暖倾向）+需要的标识/文字/型号；图生视频只写首帧没有的变化与运动，不复述首帧已有细节；每镜一种运镜一个核心动作并写落幅；情绪转可见动作；环境动态单独一句；模型出声时写【声音】：对白/环境声/音效") }),
  execute({ prompt: value }) {
    if (deleting.value) throw new Error("节点正在删除，请稍后修改");
    data.value.prompt = value;
    data.value.promptModel = value.split("\n").map((text) => [{ type: "Write", text }]);
    return { prompt: value };
  },
});

nodeTools.register({
  name: "applyResult",
  description: "把外部已生成的视频写回此节点：更新现役视频输出并追加版本记录，同时记录生成时的最终提示词；不启动生成",
  parameters: z.strictObject({
    url: z.string().min(1),
    mimeType: z.string().min(1),
    prompt: z.string(),
    model: z.string().optional(),
    params: z.record(z.string(), z.json()).optional(),
    inputsHash: z.string().optional(),
    referenceOrder: z.array(z.string().min(1).max(2048)).max(256).optional().describe("本次提交的引用顺序（画布入边 key）；按首次提交顺序保存，后续重生成不得因连线顺序或 images 数组顺序换人、换产品、换首帧"),
    provenance: z.strictObject({ shotId: z.string().trim().min(1).max(128).optional(), inputs: z.array(z.strictObject({
      nodeId: z.string().min(1), handle: z.string().optional(), kind: z.enum(["media", "text"]).optional(),
      version: z.number().int().positive().optional(), url: z.string(), sha256: z.string().optional(),
    })) }).optional(),
    lineage: z.strictObject({
      schema: z.literal(1), lineageId: z.string().min(1), shotId: z.string().trim().min(1).max(128).optional(), role: z.string().min(1), version: z.number().int().positive(),
      derivedFrom: z.array(z.strictObject({ nodeId: z.string().min(1), version: z.number().int().positive().optional(), handle: z.string().optional() })),
      producedBy: z.strictObject({ kind: z.enum(["agent", "user", "tool"]), tool: z.string().optional(), model: z.string().optional(), prompt: z.string().optional(), at: z.string().min(1) }).optional(),
      variant: z.boolean().optional(),
    }).optional(),
  }),
  execute({ url, mimeType, prompt: value, model, params, inputsHash, referenceOrder, provenance, lineage }) {
    if (deleting.value) throw new Error("节点正在删除，请稍后写回产物");
    const duplicate = findDuplicateVersion({ url, mimeType }, params);
    if (duplicate) return { version: duplicate.version, prompt: duplicate.prompt ?? value, duplicate: true };
    // ACT: 模型值只接受 provider/model 或 [provider,model] JSON；非法值保留当前配置并报错，不写入无法识别的字符串。
    const normalizedModel = normalizeModelValue(model, params);
    if (model && !normalizedModel) throw new Error(`无法识别的模型值「${model}」；已保留当前配置，请使用 provider/model 或 [provider,model] 形式`);
    data.value.prompt = value;
    data.value.promptModel = value.split("\n").map((text) => [{ type: "Write", text }]);
    // ACT: 自动落节点必须保存本次 referenceOrder；后续从节点重生成时 {{ref N}} 仍指向首次提交的同一素材。
    if (referenceOrder?.length) {
      const nodeData = node.data as typeof node.data & { referenceOrder?: Record<string, string[]> };
      nodeData.referenceOrder = { ...nodeData.referenceOrder, in: referenceOrder };
    }
    // ACT: 重生成必须沿用本次采用版本的真实模型与规格，不能回落到节点旧配置或列表首项。
    if (typeof params?.providerId === "string" && typeof params.modelId === "string") data.value.model = JSON.stringify([params.providerId, params.modelId]);
    else if (normalizedModel) data.value.model = normalizedModel;
    if (params) {
      if (typeof params.duration === "number") data.value.duration = params.duration;
      if (typeof params.resolution === "string") data.value.resolution = params.resolution;
      if (typeof params.ratio === "string") data.value.ratio = params.ratio;
      if (typeof params.generateAudio === "boolean") data.value.generateAudio = params.generateAudio;
      if (params.mode !== undefined) data.value.mode = storedMode(params.mode);
      if (params.other && typeof params.other === "object" && !Array.isArray(params.other)) data.value.other = params.other as Record<string, unknown>;
      const plan = readVideoFramePlan(params.framePlan);
      if (plan) {
        data.value.framePlan = mergeVideoFramePlan(data.value.framePlan, plan);
        data.value.framePlanPending = false;
      }
    }
    if (lineage) node.data.lineage = lineage;
    const entry = applyVersion({ url, mimeType }, "generate", "active", {
      prompt: value, model: model ?? data.value.model, params, inputsHash, provenance,
      ...(referenceOrder?.length ? { referenceOrder } : {}),
    });
    return { version: entry.version, prompt: entry.prompt, duplicate: entry.duplicate === true };
  },
});

nodeTools.register({
  name: "generateVideo",
  description: "启动此节点的视频生成并等待真实终态（数分钟，取决于时长与分辨率）；成功返回 versions 与 outputs 供核对，失败抛出供应商原因。生成期间不要轮询状态，也不要重复调用；需要中止时用 cancelGeneration。手动节点直接生成不经过 ShotIR 提交门禁；Agent 生产视频应使用带 shotPlan 的 generateVideo，不得声称本节点已通过该门禁",
  parameters: z.strictObject({}),
  async execute(_args, context) {
    context.signal?.throwIfAborted();
    await startGeneration(context);
    const state = await generationState.settle(generation, context.signal);
    if (state.status === "failed") throw new Error(state.error || "视频生成失败");
    const output = state.outputs?.video;
    const url = output && typeof output === "object" && "value" in output && output.value && typeof output.value === "object" && "url" in output.value
      ? output.value.url : undefined;
    if (typeof url !== "string" || !url) throw new Error("视频生成成功但节点没有输出产物");
    // ACT: 生成成功必须以当前节点 data 上的采用版本为准，不能只凭 outputs 回报完成。
    const active = requireActiveMediaVersion(node.data, url);
    return { ...state, versions: node.data.versions, version: active.version };
  },
});
</script>

<style scoped lang="scss">
.generationFailure {
  margin-top: 10px;
  padding: 6px 8px;
  max-height: 96px;
  overflow: auto;
  border: 1px solid var(--el-color-warning-light-5);
  border-radius: var(--ui-radius);
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning);
  font-size: 12px;
  line-height: 1.6;
  overflow-wrap: anywhere;

  .generationFailureDetails {
    margin-top: 4px;

    summary { cursor: pointer; }
  }

  .generationFailureRaw {
    margin: 4px 0 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--el-text-color-secondary);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 11px;
  }
}

.generateHint {
  margin-top: 8px;
  color: var(--el-color-warning);
  font-size: 12px;
  line-height: 1.5;
}

.videoContent {
  .nodeSkeleton.resized & {
    height: 100%;
    min-height: 0;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    --nodeMediaHeight: 100%;

    .videoEmpty { min-height: 0; height: 100%; }
  }

  position: relative;
  display: grid;
  place-items: center;
  min-height: 144px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base);

  .videoEmpty {
    display: grid;
    place-items: center;
    min-height: 144px;
    color: var(--el-text-color-placeholder);
  }

  :deep(.el-loading-mask) {
    pointer-events: none;
  }

}

.promptCard {
  .configHeader {
    display: flex;
    justify-content: flex-end;

    .configToggle {
      height: 20px;
      margin: -2px 0 6px;
      padding: 0 2px;
      color: var(--el-text-color-secondary);
      font-size: 12px;

      :deep(.el-icon) { transition: transform 0.2s; }

      &[aria-expanded="true"] :deep(.el-icon) { transform: rotate(180deg); }
    }
  }

  .referenceHint {
    margin: 8px 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .promptFooter {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 12px;

    .modelSelect {
      width: 190px;
      min-width: 0;

      &:deep(.el-select__wrapper) {
        gap: 6px;
        padding: 0;
        box-shadow: none;
        background: transparent;
      }
    }

    .generationActions {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-left: auto;

      .sendButton {
        width: 32px;
        height: 32px;
        margin-left: 0;
        padding: 0;
        --el-button-bg-color: var(--el-text-color-primary);
        --el-button-border-color: transparent;
        --el-button-text-color: var(--el-bg-color);
        --el-button-hover-bg-color: var(--el-text-color-regular);
        --el-button-hover-border-color: transparent;
        --el-button-hover-text-color: var(--el-bg-color);
      }
    }
  }
}
</style>
