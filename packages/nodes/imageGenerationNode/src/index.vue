<template>
  <nodeSkeleton
    v-bind="nodeProps"
    v-model:bottomVisible="node.selected"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    @fullscreen="previewVisible = true"
    :bottomWidth="660"
    :style="{ width: previewUrl && imageWidth ? `${imageWidth + 18}px` : undefined }">
    <template v-if="editor?.mode" #top><div ref="paintToolbar" /></template>
    <template #topLeft>
      <staleProvenanceBadge v-if="hasStaleInputs" :items="staleInputs" />
      <span v-if="candidateEntry" class="candidateStatus">v{{ candidateEntry.version }} 待选择</span>
      <el-button :icon="IconPencil" :disabled="generating || deleting || editor?.busy || !previewUrl" text title="标记" aria-label="标记" @click.stop="startEditor" />
    </template>
    <div v-loading="generating" class="imageContent nopan" :aria-busy="generating">
      <imageEditor
        v-if="previewUrl"
        ref="editor"
        :src="previewUrl"
        :toolbarTarget="paintToolbar"
        :disabled="generating || deleting"
        alt="生成图片"
        @load="resizeImage"
        @error="showNodeError('无法预览该图片', '图片预览失败')" />
      <div v-else class="imageEmpty" role="img" aria-label="暂无生成图片">
        <icon-photo-ai :size="48" stroke="1.25" aria-hidden="true" />
      </div>
    </div>
    <template v-if="editor?.mode !== 'mark'" #bottom>
      <el-card class="promptCard" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }">
        <referenceItem
          v-if="refList.length"
          v-model="refList"
          @preview="setReferencePreview"
          @remove="removeReference" />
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
          <generationSettings
            v-model:size="data.size"
            v-model:ratio="data.ratio"
            v-model:other="data.other"
            :model="selectedModel"
            :sizes="sizeOptions"
            :ratios="ratioOptions"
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
            noDataText="请先在设置中添加图片模型"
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
            <mediaPrice v-if="generationInput" :input="{ ...generationInput, mediaType: 'image' }" :supported="selectedModel?.supportsPrice === true" />
            <el-button
              class="sendButton"
              :icon="generating ? IconPlayerStop : IconArrowUp"
              :disabled="deleting || (!generating && (editor?.busy || !generationPrompt || !selectedModel))"
              :title="generating ? '停止生成' : '生成图片'"
              :aria-label="generating ? '停止生成' : '生成图片'"
              @click="generating ? generationController?.abort() : startGeneration().catch((error) => showNodeError(error, '图片生成失败'))" />
          </div>
        </div>
      </el-card>
    </template>
  </nodeSkeleton>
  <el-image-viewer
    v-if="previewVisible && previewUrl"
    :urlList="[previewUrl]"
    teleported
    @close="previewVisible = false" />
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElButton, ElCard, ElSelect, ElOption, ElOptionGroup, ElLoading, ElImageViewer } from "element-plus";
import { IconPhotoAi, IconSparkles, IconArrowUp, IconPlayerStop, IconPencil, IconChevronDown } from "@tabler/icons-vue";
import { captureProvenance, nodeSkeleton, nodeTools, normalizeModelValue, useNode, useNodeInputs, useNodeVersions, z, reportMediaTaskResult, type NodeMediaModel, type NodeImageRequest, type NodeHandle } from "@easyvideogen/nodes-scaffold/runtime";
import { groupNodeModels } from "@easyvideogen/node-shared/groupNodeModels";
import { dismissNodeError, showNodeError } from "@easyvideogen/node-shared/showNodeError";
import { useNodeGeneration } from "@easyvideogen/node-shared/useNodeGeneration";
import { useNodeReferences } from "@easyvideogen/node-shared/useNodeReferences";
import { useModelForm } from "@easyvideogen/node-shared/useModelForm";
import agentEditButton from "@easyvideogen/node-shared/agentEditButton";
import promptInput from "@easyvideogen/node-shared/promptInput";
import referenceItem from "@easyvideogen/node-shared/referenceItem";
import mediaPrice from "@easyvideogen/node-shared/mediaPrice";
import staleProvenanceBadge from "@easyvideogen/node-shared/staleProvenanceBadge";
import { useProvenanceStatus } from "@easyvideogen/node-shared/useProvenanceStatus";
import imageEditor from "@easyvideogen/node-image/imageEditor";
import generationSettings from "./components/generationSettings.vue";

defineOptions({
  inheritAttrs: false,
  icon: IconPhotoAi,
  handles: [
    { id: "in", type: "target", dataType: ["IMAGE", "STRING"], label: "图片、文本输入" },
    { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
  ] satisfies NodeHandle[],
});
const vLoading = ElLoading.directive;
const { id, node, nodeProps, nodeEvent, outputs, files, ai, updateNodeInternals } = useNode({
  label: "图片生成",
});
const { candidateEntry, applyVersion } = useNodeVersions(outputs, "image", "IMAGE");
const { getTargetSources, waitForTargetInputs } = useNodeInputs();
type PromptModel = NonNullable<InstanceType<typeof promptInput>["$props"]["modelValue"]>;
const data = computed(() => node.data as { prompt: string; promptModel: PromptModel; model: string; size: string; ratio: string; other: Record<string, unknown>; configCollapsed?: boolean });
// ACT: 旧画布的局部重绘节点仍保留 data.inpaint，但蒙版组件与读取逻辑已删除。旧数据没有类型声明，
// 因此按运行时字段判断；只阻止生成，不影响打开、查看结果和原数据保存。上限：若将来需要迁移旧蒙版，必须重新引入读取实现。
const hasLegacyInpaint = computed(() => !!node.data && typeof node.data === "object" && Object.hasOwn(node.data, "inpaint"));
const legacyInpaintError = "旧版局部重绘节点已停止支持，请新建图片生成节点后继续";
// ACT: 默认折叠，避免 agent 自动落点的卡片过重。
const configCollapsed = computed(() => data.value.configCollapsed !== false);
function toggleConfig() {
  data.value.configCollapsed = !configCollapsed.value;
}
data.value.prompt ??= "";
data.value.promptModel ??= [];
data.value.model ??= "";
data.value.size ??= "";
data.value.ratio ??= "16:9";
data.value.other ??= {};
const { refList, referenceMentions, materialMentions, selectMaterialReference, selectAssetReference, setReferencePreview, removeReference } = useNodeReferences();
const { staleInputs, hasStaleInputs } = useProvenanceStatus(files);
const models = shallowRef<NodeMediaModel[]>([]);
const modelsLoading = ref(false);
const editor = ref<InstanceType<typeof imageEditor>>();
const paintToolbar = ref<HTMLElement>();
let disposed = false;
const deleting = ref(false);
const previewVisible = ref(false);
const imageWidth = ref(0);
let generationController: AbortController | undefined;
const generationState = useNodeGeneration(outputs, () => generationController?.abort());
const { generating } = generationState;
let generation: Promise<void> | undefined;
let modelsRequest: Promise<void> | undefined;
const selectedModel = computed(() => models.value.find((item) => JSON.stringify([item.providerId, item.modelId]) === data.value.model));
useModelForm(data, selectedModel);
const sizeOptions = computed(() => selectedModel.value?.imageSizes ?? []);
const ratioOptions = computed(() => selectedModel.value?.imageRatios ?? []);
watch(
  selectedModel,
  (choice) => {
    if (!choice) return;
    // ACT: 现有分辨率使用 K 单位；出现其他单位时再统一换算，未知名称排在数值选项之后。
    if (!sizeOptions.value.includes(data.value.size)) {
      const sizes = sizeOptions.value.toSorted((left, right) =>
        (Number.parseFloat(left) || Infinity) - (Number.parseFloat(right) || Infinity)
      );
      // ACT: 不再优先 2K 或最高档；未声明默认值时取中间档，用户仍可手动升档。
      const preferred = choice.defaults?.resolution;
      data.value.size = preferred && sizes.includes(preferred) ? preferred : sizes[Math.floor((sizes.length - 1) / 2)] ?? "";
    }
    if (!ratioOptions.value.includes(data.value.ratio)) data.value.ratio = ratioOptions.value.includes("16:9") ? "16:9" : ratioOptions.value[0] ?? "";
  },
  { flush: "sync" }
);
const modelGroups = computed(() => groupNodeModels(models.value));
// ACT: 分镜正文里的台词、旁白与结构化 JSON 不属于出图信息；整段注入会把对白和运镜写进图片提示词。
// 注入前剥离这些块，其余正文原样保留；普通文本不含这些标题时不受影响。
function imagePromptSource(text: string) {
  return text
    .replace(/###[ \t]*结构化数据[\s\S]*?```json[\s\S]*?```/g, "")
    .replace(/\*\*(?:台词|旁白)\*\*：[^\n]*(?:\n(?!\*\*|###|##)[^\n]*)*/g, "")
    .trim();
}
const generationPrompt = computed(() =>
  [
    data.value.prompt.trim(),
    ...refList.value.flatMap((item, index) => {
      if (item.dataType !== "STRING" || !item.value?.trim()) return [];
      const text = imagePromptSource(item.value);
      return text ? [`上游文本 ${index + 1}：\n${text}`] : [];
    }),
  ]
    .filter(Boolean)
    .join("\n\n")
);
const generationInput = computed<Omit<NodeImageRequest, "directory"> | undefined>(() => {
  const choice = selectedModel.value;
  if (!choice) return;
  return {
    // ACT: 账本按分镜聚合，节点若有分镜血缘就把 shotId 带进提交请求；无血缘仍按 unassigned 记账。
    shotId: node.data.lineage?.shotId,
    providerId: choice.providerId,
    modelId: choice.modelId,
    prompt: generationPrompt.value,
    size: data.value.size || undefined,
    ratio: data.value.ratio || undefined,
    other: Object.keys(data.value.other).length ? { ...data.value.other } : undefined,
    outputDirectory: `assets/${id}`,
    images: refList.value.flatMap(item => item.dataType === "IMAGE" && item.value ? [{ path: item.value.url, mimeType: item.value.mimeType }] : []),
  };
});
const outputFile = computed(() => outputs.value.image?.dataType === "IMAGE" ? outputs.value.image.value : undefined);
const previewUrl = files.useFileUrl(
  outputFile,
  (error) => showNodeError(error, "图片读取失败")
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

async function snapshotProvenance() {
  const captured = await captureProvenance(getTargetSources(id, "in"), files.getWorkspaceFiles())
    .catch(error => { console.warn("记录输入哈希失败：", error); return undefined; });
  node.data.provenance = captured?.provenance;
  return captured;
}

function loadModels() {
  if (modelsRequest) return modelsRequest;
  modelsLoading.value = true;
  modelsRequest = ai.getMediaModels().then((items) => {
    if (disposed || generating.value || deleting.value) return;
    models.value = items.filter((item) => item.type === "image");
    // ACT: 空配置只采用用户保存的偏好；没有偏好就保持未选择，不再取列表首项。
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

async function startGeneration() {
  // 手动生成和 Agent 的 node:generateImage 都从这里进入，在预算和供应商请求之前拦截。
  if (hasLegacyInpaint.value) throw new Error(legacyInpaintError);
  if (generating.value) throw new Error("图片正在生成，请等待完成");
  if (deleting.value) throw new Error("节点正在删除");
  if (editor.value?.busy || editor.value?.mode === "mark") throw new Error("请先完成图片标记");
  await waitForTargetInputs(id, "in");
  await nextTick();
  if (generating.value) throw new Error("图片正在生成，请等待完成");
  if (!generationPrompt.value) throw new Error("请输入生成提示词");
  if (refList.value.some(item => item.value === undefined)) throw new Error("引用节点暂无内容，请先补充引用内容");
  if (refList.value.some(item => typeof item.value === "string" && !item.value.trim())) throw new Error("文本节点内容为空，请先写入文本或断开该连线后再生成");
  const input = generationInput.value;
  if (!input) throw new Error("请先选择图片模型");
  const workspace = files.getWorkspaceFiles();
  const controller = new AbortController();
  generationController = controller;
  // ACT: 工具立即返回，任务由节点持有，停止或卸载时取消。
  generation = generationState.run(() => workspace.list()
    .then(({ directory }) => {
      controller.signal.throwIfAborted();
      return ai.generateImage({ ...input, directory }, controller.signal);
    })
    .then(async ([result]) => {
      controller.signal.throwIfAborted();
      if (!result) throw new Error("供应商未返回图片");
      generationState.setWarning((result as { warning?: string }).warning);
      const captured = await snapshotProvenance();
      applyVersion({ url: result.path, mimeType: result.mimeType }, "generate", "active", {
        prompt: input.prompt, model: data.value.model, params: { ...input }, ...captured,
      });
      dismissNodeError("图片生成失败");
      await reportMediaTaskResult(result).catch(error => console.warn("图片结果通知失败", error));
    }))
    .catch((error) => {
      if (!deleting.value && !disposed) showNodeError(error, "图片生成失败");
    })
    .finally(() => {
      generationController = undefined;
    });
  return { status: "generating" };
}

nodeEvent.on("save", (reason) => {
  if (reason === "reload" && (generating.value || deleting.value || editor.value?.busy)) throw new Error("图片处理中，请完成后再刷新节点");
});
nodeEvent.on("delete", async () => {
  if (editor.value?.busy && !generating.value) throw new Error("图片处理中，请稍后删除节点");
  deleting.value = true;
  const pendingGeneration = generating.value ? generation : undefined;
  generationController?.abort();
  try {
    if (pendingGeneration) {
      void pendingGeneration.then(() => files.removeNodeFiles()).catch(error => console.warn("图片节点文件清理失败", error));
    } else {
      await files.removeNodeFiles();
    }
  } finally {
    deleting.value = false;
  }
});

async function resizeImage(event: Event) {
  const image = event.currentTarget as HTMLImageElement;
  if (!image.naturalWidth || !image.naturalHeight) return;
  imageWidth.value = (240 * image.naturalWidth) / image.naturalHeight;
  await nextTick();
  updateNodeInternals();
}

function startEditor() {
  if (generating.value || deleting.value || editor.value?.busy) return;
  editor.value?.start();
}

function getConfig() {
  return {
    config: {
      providerId: selectedModel.value?.providerId ?? "",
      modelId: selectedModel.value?.modelId ?? "",
      size: data.value.size,
      ratio: data.value.ratio,
      other: { ...data.value.other },
    },
    models: models.value,
  };
}

nodeTools.register({
  name: "getConfig",
  description: "读取此图片生成节点的当前模型、分辨率、比例及可选图片模型能力，不含密钥；分辨率与比例只使用所选模型声明的 imageSizes 与 imageRatios",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    await loadModels();
    signal?.throwIfAborted();
    return getConfig();
  },
});

nodeTools.register({
  name: "setConfig",
  description: "修改此图片生成节点的模型、分辨率或比例；先用 getConfig 查询可选能力，providerId 与 modelId 必须同时提供；不修改提示词、不启动生成",
  parameters: z.strictObject({
    providerId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    size: z.string().min(1).optional(),
    ratio: z.string().min(1).optional(),
  }).refine((args) => (args.providerId === undefined) === (args.modelId === undefined), "providerId 与 modelId 必须同时提供"),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    if (generating.value || deleting.value) throw new Error("节点正在生成或删除，请稍后修改配置");
    await loadModels();
    signal?.throwIfAborted();
    if (generating.value || deleting.value) throw new Error("节点正在生成或删除，请稍后修改配置");
    const choice = args.modelId === undefined ? selectedModel.value
      : models.value.find((item) => item.providerId === args.providerId && item.modelId === args.modelId);
    if (!choice) throw new Error("请选择 getConfig 返回的有效图片模型");
    const sizes = choice.imageSizes ?? [];
    const ratios = choice.imageRatios ?? [];
    if (args.size !== undefined && !sizes.includes(args.size)) throw new Error(`当前模型不支持分辨率 ${args.size}，可选：${sizes.join("、") || "模型未声明"}`);
    if (args.ratio !== undefined && !ratios.includes(args.ratio)) throw new Error(`当前模型不支持比例 ${args.ratio}，可选：${ratios.join("、") || "模型未声明"}`);
    data.value.model = JSON.stringify([choice.providerId, choice.modelId]);
    if (args.size !== undefined) data.value.size = args.size;
    if (args.ratio !== undefined) data.value.ratio = args.ratio;
    return getConfig();
  },
});

nodeTools.register({
  name: "setPrompt",
  description: "修改此节点的普通图片生成提示词，支持 {{ref 1}} 等参考标记；不启动生成",
  parameters: z.strictObject({ prompt: z.string().describe("图片生成提示词，支持 {{ref 1}} 参考标记。场景写具体名词清单，不写概括词；光线必填（光源+光质+冷暖倾向，可给 3-5 个主色锚点，不要色温数值）；情绪转可见动作；画面需要的标识/文字/品牌型号明确写出") }),
  execute({ prompt: value }) {
    if (deleting.value) throw new Error("节点正在删除，请稍后修改");
    data.value.prompt = value;
    data.value.promptModel = value.split("\n").map((text) => [{ type: "Write", text }]);
    return { prompt: value };
  },
});

nodeTools.register({
  name: "applyResult",
  description: "把外部已生成的图片写回此节点：更新现役图片并追加版本记录，同时保存最终提示词、模型与参数；不启动生成",
  parameters: z.strictObject({
    url: z.string().min(1),
    mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/),
    prompt: z.string(),
    model: z.string().optional(),
    params: z.record(z.string(), z.json()).optional(),
    inputsHash: z.string().optional(),
    referenceOrder: z.array(z.string().min(1).max(2048)).max(256).optional().describe("本次提交的引用顺序（画布入边 key）；后续重生成不得因连线顺序或 images 数组顺序换人、换场景"),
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
    const normalizedModel = normalizeModelValue(model, params);
    if (model && !normalizedModel) throw new Error(`无法识别的模型值「${model}」；已保留当前配置，请使用 provider/model 或 [provider,model] 形式`);
    data.value.prompt = value;
    data.value.promptModel = value.split("\n").map(text => [{ type: "Write", text }]);
    if (referenceOrder?.length) {
      const nodeData = node.data as typeof node.data & { referenceOrder?: Record<string, string[]> };
      nodeData.referenceOrder = { ...nodeData.referenceOrder, in: referenceOrder };
    }
    if (typeof params?.providerId === "string" && typeof params.modelId === "string") data.value.model = JSON.stringify([params.providerId, params.modelId]);
    else if (normalizedModel) data.value.model = normalizedModel;
    if (params) {
      if (typeof params.size === "string") data.value.size = params.size;
      if (typeof params.ratio === "string") data.value.ratio = params.ratio;
      if (params.other && typeof params.other === "object" && !Array.isArray(params.other)) data.value.other = params.other as Record<string, unknown>;
    }
    if (lineage) node.data.lineage = lineage;
    const entry = applyVersion({ url, mimeType }, "generate", "active", {
      prompt: value, model: model ?? data.value.model, params, inputsHash, provenance,
      ...(referenceOrder?.length ? { referenceOrder } : {}),
    });
    return { version: entry.version, prompt: entry.prompt };
  },
});

nodeTools.register({
  name: "generateImage",
  description: "手动启动此图片生成节点的生成并等待真实终态（通常数十秒）；成功返回 versions 与 outputs 供核对，失败抛出供应商原因。此函数只执行节点当前 Prompt；Agent 生产图片必须使用 generateImage({imagePlan|shotPlan})，不得用本函数绕过图片合同",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    await startGeneration();
    const state = await generationState.settle(generation, signal);
    if (state.status === "failed") throw new Error(state.error || "图片生成失败");
    return state;
  },
});
</script>

<style scoped lang="scss">
.candidateStatus {
  padding: 0 6px;
  color: var(--el-color-warning);
  font-size: 12px;
  line-height: 28px;
  white-space: nowrap;
  cursor: default;
}

.imageContent {
  .nodeSkeleton.resized & {
    height: 100%;
    min-height: 0;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);

    .imageEmpty {
      height: 100%;
      min-height: 0;
    }
  }

  position: relative;
  display: grid;
  place-items: center;
  min-height: 144px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base);

  .imageEmpty {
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
