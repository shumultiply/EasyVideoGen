<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    @fullscreen="previewVisible = true"
    :style="{ width: previewUrl && imageWidth ? `${imageWidth + 18}px` : undefined }">
    <template v-if="editor?.mode" #top><div ref="paintToolbar" /></template>
    <template #topLeft>
      <span v-if="candidateEntry" class="candidateStatus">v{{ candidateEntry.version }} 待选择</span>
      <el-button :icon="IconPencil" :disabled="uploading || editor?.busy || !previewUrl" text title="标记" aria-label="标记" @click.stop="startEditor" />
    </template>
    <div class="imageContent nopan" :class="{ empty: !outputFile }">
      <imageEditor
        v-if="previewUrl"
        ref="editor"
        :src="previewUrl"
        :toolbarTarget="paintToolbar"
        :disabled="uploading"
        alt="节点图片"
        @load="resizeImage"
        @error="ElMessage.warning('无法预览该图片')" />
      <input ref="fileInput" class="fileInput" type="file" accept="image/*" aria-label="选择图片" :disabled="uploading" @change="uploadImage" />
      <el-button
        v-if="!outputFile"
        class="nodrag nopan"
        :icon="IconUpload"
        text
        :loading="uploading"
        title="上传图片"
        aria-label="上传图片"
        @dblclick.stop
        @click.stop="fileInput?.click()">上传</el-button>
    </div>
  </nodeSkeleton>
  <el-image-viewer
    v-if="previewVisible && previewUrl"
    :urlList="[previewUrl]"
    teleported
    @close="previewVisible = false" />
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { IconPhoto, IconUpload, IconPencil } from "@tabler/icons-vue";
import { ElButton, ElImageViewer, ElMessage } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, useNodeVersions, z, type NodeHandle } from "@easyvideogen/nodes-scaffold/runtime";
import { uploadedResourceLabel } from "@easyvideogen/node-shared/resourceName";
import { userFacingErrorMessage } from "@easyvideogen/node-shared/nodeErrorAdvice";
import { videoContinuationSchema } from "@easyvideogen/node-shared/videoSettings";
import imageEditor from "./components/imageEditor.vue";

defineOptions({
  inheritAttrs: false,
  icon: IconPhoto,
  handles: [
    { id: "in", type: "target", dataType: "IMAGE", label: "来源图片" },
    { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
  ] satisfies NodeHandle[],
});
const { node, nodeProps, outputs, nodeEvent, files, updateNodeInternals } = useNode({
  label: "图片",
});
const { candidateEntry, findDuplicateVersion, applyVersion } = useNodeVersions(outputs, "image", "IMAGE");
const fileInput = ref<HTMLInputElement>();
const editor = ref<InstanceType<typeof imageEditor>>();
const paintToolbar = ref<HTMLElement>();
const uploading = ref(false);
const previewVisible = ref(false);
const imageWidth = ref(0);

const outputFile = computed(() => outputs.value.image?.dataType === "IMAGE" ? outputs.value.image.value : undefined);
const previewUrl = files.useFileUrl(
  outputFile,
  (error) => showError(error, "图片读取失败")
);

nodeEvent.on("save", () => {
  if (uploading.value || editor.value?.busy) throw new Error("图片处理中，请完成后再切换或刷新节点");
});
nodeEvent.on("delete", () => {
  if (uploading.value || editor.value?.busy) throw new Error("图片处理中，请稍后删除节点");
  uploading.value = true;
  return files.removeNodeFiles().finally(() => {
    uploading.value = false;
  });
});

nodeTools.register({
  name: "setImage",
  description: "选择工作区内已有的图片文件作为此节点的输出，path 使用工作区相对路径；mode 为 candidate 时仅登记候选版本，不替换当前输出",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/),
    mode: z.enum(["active", "candidate"]).optional(),
  }),
  async execute({ path, mimeType, mode }, { signal }) {
    signal?.throwIfAborted();
    if (uploading.value || editor.value?.busy) throw new Error("图片处理中，请稍后重试");
    uploading.value = true;
    try {
      const content = await files.getWorkspaceFiles().read(path);
      signal?.throwIfAborted();
      if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("图片不能为空且不能超过 100 MB");
      applyVersion({ url: path, mimeType }, "agent", mode ?? "active");
      return outputs.value.image;
    } finally {
      uploading.value = false;
    }
  },
});

nodeTools.register({
  name: "applyResult",
  description: "把外部生成的图片写回此节点，登记为现役产物版本并保存提示词、参数与来源",
  parameters: z.strictObject({
    url: z.string().min(1),
    mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/),
    prompt: z.string().optional(),
    model: z.string().optional(),
    params: z.record(z.string(), z.json()).optional(),
    inputsHash: z.string().optional(),
    provenance: z.strictObject({ shotId: z.string().trim().min(1).max(128).optional(), inputs: z.array(z.strictObject({
      nodeId: z.string().min(1), handle: z.string().optional(), kind: z.enum(["media", "text"]).optional(),
      version: z.number().int().positive().optional(), url: z.string(), sha256: z.string().optional(),
    })), continuation: videoContinuationSchema.optional() }).optional(),
    lineage: z.strictObject({
      schema: z.literal(1), lineageId: z.string().min(1), shotId: z.string().trim().min(1).max(128).optional(), role: z.string().min(1), version: z.number().int().positive(),
      derivedFrom: z.array(z.strictObject({ nodeId: z.string().min(1), version: z.number().int().positive().optional(), handle: z.string().optional() })),
      producedBy: z.strictObject({ kind: z.enum(["agent", "user", "tool"]), tool: z.string().optional(), model: z.string().optional(), prompt: z.string().optional(), at: z.string().min(1) }).optional(),
      variant: z.boolean().optional(),
    }).optional(),
  }),
  execute({ url, mimeType, prompt, model, params, inputsHash, provenance, lineage }) {
    const duplicate = findDuplicateVersion({ url, mimeType }, params);
    if (duplicate) return { version: duplicate.version, prompt: duplicate.prompt, duplicate: true };
    const entry = applyVersion({ url, mimeType }, "generate", "active", { prompt, model, params, inputsHash, provenance });
    if (lineage) node.data.lineage = lineage;
    return { version: entry.version, prompt: entry.prompt, duplicate: entry.duplicate === true };
  },
});

async function resizeImage(event: Event) {
  const image = event.currentTarget as HTMLImageElement;
  if (!image.naturalWidth || !image.naturalHeight) return;
  imageWidth.value = 240 * image.naturalWidth / image.naturalHeight;
  await nextTick();
  updateNodeInternals();
}

function startEditor() {
  if (uploading.value || editor.value?.busy) return;
  editor.value?.start();
}

async function uploadImage(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || uploading.value || editor.value?.busy) return;
  if (!file.type.startsWith("image/")) return void ElMessage.warning("请选择图片文件");
  if (!file.size || file.size > 100 * 1024 * 1024) return void ElMessage.warning("图片不能为空且不能超过 100 MB");
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    // ACT: 上传后只用清理过的文件名改显示名，节点 ID 与文件路径不变；用户已自定义的标题不覆盖。
    const current = typeof node.data.label === "string" ? node.data.label.trim() : "";
    if (!current || current === "图片") node.data.label = uploadedResourceLabel(file.name, "图片", node.id);
    // ACT: 复制节点可能仍引用旧图片，写入输出不删除共享文件。
    applyVersion({ url, mimeType: file.type }, "import");
  } catch (error) {
    showError(error, "图片上传失败");
  } finally {
    uploading.value = false;
  }
}

function showError(error: unknown, fallback: string) {
  ElMessage.warning(userFacingErrorMessage(error, fallback));
}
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
  min-height: 144px;

  .nodeSkeleton.resized & {
    height: 100%;
    min-height: 0;
  }

  &.empty {
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .fileInput {
    display: none;
  }
}
</style>
