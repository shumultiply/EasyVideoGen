<template>
  <div class="assetPreview" data-asset-preview :data-asset-kind="asset?.kind ?? ''">
    <div v-if="!asset" class="assetPreviewState">在左侧选择资产预览</div>
    <div v-else-if="loading" class="assetPreviewState">加载中…</div>
    <div v-else-if="error" class="assetPreviewState error" role="alert">{{ error }}</div>
    <img v-else-if="asset.kind === 'image' && url" class="assetPreviewImage" :src="url" alt="" @error="error = '图片无法加载'" />
    <video v-else-if="asset.kind === 'video' && url" class="assetPreviewVideo" :src="url" controls playsinline preload="metadata" @error="error = '视频无法播放'" />
    <div v-else-if="asset.kind === 'audio' && url" class="assetPreviewAudio">
      <icon-music :size="28" aria-hidden="true" />
      <audio :src="url" controls preload="metadata" @error="error = '音频无法播放'" />
    </div>
    <pre v-else-if="asset.kind === 'text'" class="assetPreviewText">{{ text }}</pre>
    <div v-else class="assetPreviewState">资产暂无可预览内容</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { IconMusic } from "@tabler/icons-vue";
import type { TimelineAssetKind } from "@easyvideogen/node-shared/timeline";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { useWorkspaceStore } from "@/stores/workspace";

type PreviewAsset = {
  kind: TimelineAssetKind;
  name: string;
  path?: string;
  mimeType?: string;
};

const props = defineProps<{ asset?: PreviewAsset }>();
// ACT: 文本预览只读文件头，避免把整本剧本读进内存；超过上限时按实际读到的内容展示。
const textPreviewBytes = 200_000;
const workspace = useWorkspaceStore();
const directory = computed(() => workspace.project?.directory ?? "");
const url = ref<string>();
const text = ref("");
const loading = ref(false);
const error = ref("");
let generation = 0;

function reset() {
  generation += 1;
  url.value = undefined;
  text.value = "";
  loading.value = false;
  error.value = "";
}

watch(() => props.asset, async asset => {
  reset();
  if (!asset) return;
  const workspaceFiles = directory.value ? useWorkspaceFiles(directory.value) : undefined;
  if (!workspaceFiles) {
    error.value = "请先打开工作区";
    return;
  }
  if (asset.kind === "text") {
    if (!asset.path) {
      error.value = "文本内容保存在画布节点，暂无可读文件";
      return;
    }
    const run = generation;
    loading.value = true;
    try {
      const content = await workspaceFiles.readText(asset.path, textPreviewBytes);
      if (run === generation) text.value = content;
    } catch (cause) {
      if (run === generation) error.value = cause instanceof Error ? cause.message : "文本读取失败";
    } finally {
      if (run === generation) loading.value = false;
    }
    return;
  }
  if (!asset.path) {
    error.value = "资产缺少文件路径";
    return;
  }
  url.value = workspaceFiles.mediaUrl(asset.path);
}, { immediate: true });

onBeforeUnmount(reset);
</script>

<style scoped lang="scss">
.assetPreview {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: calc(var(--ui-radius-large, 10px) - 4px);
  background: #000;
}

.assetPreviewImage,
.assetPreviewVideo {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}

.assetPreviewAudio {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--el-text-color-secondary);

  audio {
    width: min(420px, 70vw);
  }
}

.assetPreviewText {
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 12px 14px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--el-text-color-primary);
  background: var(--el-bg-color);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.7;
}

.assetPreviewState {
  padding: 12px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  text-align: center;

  &.error {
    color: var(--el-color-warning);
  }
}
</style>
