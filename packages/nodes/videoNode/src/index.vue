<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="exporting ? '' : previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    :style="{ width: previewUrl && videoWidth ? `${videoWidth + 18}px` : undefined }"
    @fullscreen="player?.enterFullscreen()">
    <template #topActions>
      <el-button :icon="IconMusic" text :disabled="!outputFile || uploading || exporting || actions?.processing" @click.stop="actions?.open('extractAudio')">提取音轨</el-button>
      <el-button :icon="IconLayersSubtract" text :disabled="!outputFile || uploading || exporting || actions?.processing" @click.stop="actions?.open('separate')">分离音视频</el-button>
      <el-button :icon="IconScissors" text :disabled="!outputFile || uploading || exporting || actions?.processing" @click.stop="actions?.open('trim')">截取片段</el-button>
      <el-button :icon="IconMovie" text :loading="actions?.creatingAnalysis" :disabled="!outputFile || uploading || exporting || actions?.processing || actions?.creatingAnalysis" @click.stop="actions?.createFrameAnalysis()">逐帧拉片</el-button>
      <shotContinuation :player="player" :disabled="uploading || exporting || actions?.processing" />
      <el-button v-if="isComposition && openTimeline" :icon="IconTimeline" text :disabled="exporting" title="修改来源镜头或时间轴后重新导出；不伪造 Prompt 重生成" aria-label="修改来源镜头或时间轴" @click.stop="openTimeline?.()">修改来源/时间轴</el-button>
      <el-button
        :icon="IconTransfer"
        :loading="uploading"
        :disabled="exporting"
        text
        title="替换视频"
        aria-label="替换视频"
        @click.stop="fileInput?.click()">替换视频</el-button>
      <el-button v-if="candidateEntry" text type="warning" title="有候选版本待选择" aria-label="有候选版本待选择" @click.stop="history?.open()">v{{ candidateEntry.version }} 待选择</el-button>
      <mediaHistory ref="history" mediaType="video" :current="outputFile" :versions="entries" :disabled="uploading || exporting" @selectVersion="acceptVersion" />
    </template>
    <template #topRightActions>
      <el-dropdown trigger="click" placement="bottom-end" :disabled="!player?.ready || player?.capturing || uploading || exporting" @command="player?.captureFrame($event)">
        <el-button :icon="IconPhotoScan" :loading="player?.capturing" :disabled="!player?.ready || player?.capturing || uploading || exporting" text title="截取视频帧" aria-label="截取视频帧" />
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item command="current" :icon="IconPhotoScan">截取当前帧</el-dropdown-item>
            <el-dropdown-item command="first" :icon="IconPlayerSkipBack">截取首帧</el-dropdown-item>
            <el-dropdown-item command="last" :icon="IconPlayerSkipForward">截取尾帧</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </template>
    <div class="videoContent nopan">
      <div v-if="exporting" class="exportLoading" role="status" aria-label="视频导出中">
        <el-progress type="circle" :percentage="exportProgress" :width="64" :strokeWidth="3" />
        <span>正在导出视频</span>
      </div>
      <videoPlayer
        v-else-if="previewUrl"
        ref="player"
        :src="previewUrl"
        @loadedmetadata="resizeVideo" />
      <input ref="fileInput" class="fileInput" type="file" accept="video/*" aria-label="选择视频" :disabled="uploading || exporting" @change="uploadVideo" />
      <el-button
        v-if="!exporting && !outputs.video"
        class="nodrag nopan"
        :icon="IconUpload"
        text
        :loading="uploading"
        title="上传视频"
        aria-label="上传视频"
        @dblclick.stop
        @click.stop="fileInput?.click()">上传</el-button>
    </div>
  </nodeSkeleton>
  <videoActions ref="actions" :file="outputFile" :src="previewUrl" :disabled="uploading || exporting" />
</template>

<script setup lang="ts">
import { computed, inject, nextTick, ref } from "vue";
import { IconVideo, IconUpload, IconTransfer, IconMusic, IconLayersSubtract, IconScissors, IconMovie, IconPhotoScan, IconPlayerSkipBack, IconPlayerSkipForward, IconTimeline } from "@tabler/icons-vue";
import { ElButton, ElMessage, ElProgress, ElDropdown, ElDropdownMenu, ElDropdownItem } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, useNodeVersions, z, type NodeHandle } from "@easyvideogen/nodes-scaffold/runtime";
import mediaHistory from "@easyvideogen/node-shared/mediaHistory";
import { uploadedResourceLabel } from "@easyvideogen/node-shared/resourceName";
import { userFacingErrorMessage } from "@easyvideogen/node-shared/nodeErrorAdvice";
import videoPlayer from "./components/videoPlayer.vue";
import videoActions from "./components/videoActions.vue";
import shotContinuation from "./components/shotContinuation.vue";

defineOptions({
  inheritAttrs: false,
  icon: IconVideo,
  handles: [
    { id: "video", type: "source", dataType: "VIDEO", label: "视频输出" },
  ] satisfies NodeHandle[],
});
const { node, nodeProps, outputs, nodeEvent, files, updateNodeInternals } = useNode({
  label: "视频",
});
const { entries, candidateEntry, findDuplicateVersion, applyVersion, acceptVersion } = useNodeVersions(outputs, "video", "VIDEO");
const fileInput = ref<HTMLInputElement>();
const history = ref<InstanceType<typeof mediaHistory>>();
const uploading = ref(false);
const player = ref<InstanceType<typeof videoPlayer>>();
const actions = ref<InstanceType<typeof videoActions>>();
const exportProgress = computed(() => (node.data as typeof node.data & { exportProgress?: number }).exportProgress);
const exporting = computed(() => typeof exportProgress.value === "number");
const videoWidth = ref(0);

const outputFile = computed(() => outputs.value.video?.dataType === "VIDEO" ? outputs.value.video.value : undefined);
// ACT: 只有真实导出成片带 composition；这类节点提供“修改来源镜头/时间轴”，不伪造 Prompt 重生成。
const isComposition = computed(() => !!node.data?.composition);
const openTimeline = inject<(() => Promise<unknown> | undefined) | undefined>("openFilmTimeline", undefined);
const previewUrl = files.useFileUrl(
  outputFile,
  (error) => showError(error, "视频读取失败")
);

nodeEvent.on("save", (reason) => {
  if (uploading.value) throw new Error("视频处理中，请完成后再切换或刷新节点");
  if (reason === "reload" && exporting.value) throw new Error("视频正在导出，请完成后再刷新节点");
});
nodeEvent.on("delete", () => {
  if (uploading.value) throw new Error("视频上传中，请稍后删除节点");
  uploading.value = true;
  return files.removeNodeFiles().finally(() => {
    uploading.value = false;
  });
});

nodeTools.register({
  name: "setVideo",
  description: "选择工作区内已有的视频文件作为此节点的输出，path 使用工作区相对路径；mode 为 candidate 时仅登记候选版本，不替换当前输出",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    mimeType: z.string().regex(/^video\/[a-zA-Z0-9.+-]+$/),
    mode: z.enum(["active", "candidate"]).optional(),
  }),
  async execute({ path, mimeType, mode }, { signal }) {
    signal?.throwIfAborted();
    if (uploading.value || exporting.value) throw new Error("视频处理中，请稍后重试");
    uploading.value = true;
    try {
      const content = await files.getWorkspaceFiles().read(path);
      signal?.throwIfAborted();
      if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("视频不能为空且不能超过 100 MB");
      applyVersion({ url: path, mimeType }, "agent", mode ?? "active");
      return outputs.value.video;
    } finally {
      uploading.value = false;
    }
  },
});

nodeTools.register({
  name: "applyResult",
  description: "把外部生成的视频写回此节点，登记为现役产物版本并保存提示词、参数与来源",
  parameters: z.strictObject({
    url: z.string().min(1),
    mimeType: z.string().regex(/^video\/[a-zA-Z0-9.+-]+$/),
    prompt: z.string().optional(),
    model: z.string().optional(),
    params: z.record(z.string(), z.json()).optional(),
    inputsHash: z.string().optional(),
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
  execute({ url, mimeType, prompt, model, params, inputsHash, provenance, lineage }) {
    const duplicate = findDuplicateVersion({ url, mimeType }, params);
    if (duplicate) return { version: duplicate.version, prompt: duplicate.prompt, duplicate: true };
    const entry = applyVersion({ url, mimeType }, "generate", "active", { prompt, model, params, inputsHash, provenance });
    if (lineage) node.data.lineage = lineage;
    return { version: entry.version, prompt: entry.prompt, duplicate: entry.duplicate === true };
  },
});

async function resizeVideo(event: Event) {
  const video = event.currentTarget as HTMLVideoElement;
  if (!video.videoWidth || !video.videoHeight) return;
  videoWidth.value = Math.max(180, (240 * video.videoWidth) / video.videoHeight);
  await nextTick();
  updateNodeInternals();
}

async function uploadVideo(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || uploading.value || exporting.value) return;
  if (!file.type.startsWith("video/")) return void ElMessage.warning("请选择视频文件");
  if (!file.size || file.size > 100 * 1024 * 1024) return void ElMessage.warning("视频不能为空且不能超过 100 MB");
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    const current = typeof node.data.label === "string" ? node.data.label.trim() : "";
    if (!current || current === "视频") node.data.label = uploadedResourceLabel(file.name, "视频", node.id);
    // ACT: 复制节点可能仍引用旧视频，替换输出不删除共享文件。
    applyVersion({ url, mimeType: file.type }, "import");
  } catch (error) {
    showError(error, "视频替换失败");
  } finally {
    uploading.value = false;
  }
}

function showError(error: unknown, fallback: string) {
  ElMessage.warning(userFacingErrorMessage(error, fallback));
}
</script>

<style scoped lang="scss">
.videoContent {
  .nodeSkeleton.resized & {
    height: 100%;
    min-height: 0;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);
    --nodeMediaHeight: 100%;

    .exportLoading { max-height: 100%; box-sizing: border-box; overflow: auto; }
  }

  position: relative;
  display: grid;
  place-items: center;
  min-height: 144px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base);

  .exportLoading {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 20px;
    color: var(--el-text-color-secondary);
  }

  .fileInput {
    display: none;
  }
}
</style>
