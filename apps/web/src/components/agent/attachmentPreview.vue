<template>
  <div class="thumbnailItem" :class="{ fileAttachment: !isMedia }">
    <template v-if="isText">
      <button class="textAttachmentButton" type="button" :title="attachment.name" :aria-label="`预览 ${attachment.name}`" @click="textPreviewVisible = true">
        <icon-file-text :size="18" />
        <span>{{ attachment.name }}</span>
      </button>
      <el-button v-if="restorable" class="restoreAttachment" text size="small" :disabled="disabled" @click="emit('restore')">还原到输入框</el-button>
    </template>
    <el-image
      v-else-if="attachment.mimeType.startsWith('image/')"
      ref="imageRef"
      class="thumbnailImage"
      :src="thumbnailUrl"
      :previewSrcList="thumbnailUrl ? [thumbnailUrl] : []"
      previewTeleported
      fit="cover"
      :alt="attachment.name"
      :title="attachment.name"
      tabindex="0"
      role="button"
      :aria-label="`预览 ${attachment.name}`"
      @keydown.enter.prevent="imageRef?.showPreview()"
      @keydown.space.prevent="imageRef?.showPreview()">
      <template #error><icon-photo :size="20" /></template>
    </el-image>
    <button v-else-if="attachment.mimeType.startsWith('video/')" class="thumbnailButton" type="button" :title="attachment.name" :aria-label="`预览 ${attachment.name}`" :disabled="!thumbnailUrl" @click="videoPreviewVisible = true">
      <video v-if="thumbnailUrl" :src="thumbnailUrl" preload="metadata" muted playsinline aria-hidden="true" />
      <icon-video class="videoIcon" :size="16" />
    </button>
    <div v-else class="fileAttachmentCard" :title="attachment.name"><icon-file-text :size="18" /><span>{{ attachment.name }}</span></div>
    <span v-if="!isMedia && attachmentContextNote" class="attachmentFileStatus" :title="attachmentContextNote">{{ attachmentContextNote }}</span>
    <span v-if="isMedia && attachmentContextNote" class="attachmentContextNote" :title="attachmentContextTitle">{{ attachmentContextNote }}</span>
    <el-button v-if="removable" class="removeAttachment" circle :disabled="disabled" :aria-label="`移除 ${attachment.name}`" title="移除附件" @click="emit('remove')"><icon-x :size="10" /></el-button>
    <el-dialog v-model="videoPreviewVisible" :title="attachment.name" width="min(800px, 90vw)" alignCenter appendToBody destroyOnClose>
      <video v-if="videoPreviewVisible" class="videoPreview" :src="thumbnailUrl" controls playsinline preload="metadata" />
    </el-dialog>
    <el-dialog v-model="textPreviewVisible" :title="attachment.name" width="min(720px, 90vw)" alignCenter appendToBody destroyOnClose>
      <p v-if="textLoading || textError" :role="textError ? 'alert' : 'status'">{{ textLoading ? '正在读取…' : textError }}</p>
      <pre v-else class="textPreview">{{ textContent }}</pre>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { ImageInstance } from "element-plus";
import { IconFileText, IconPhoto, IconVideo, IconX } from "@tabler/icons-vue";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import type { AgentAttachment } from "./types";
import { readTextAttachment } from "./textAttachments";

// ACT: 缺省必须保持 null；Boolean prop 的默认 false 会把草稿附件误判成“本轮未送模型”。
const props = withDefaults(defineProps<{ attachment: AgentAttachment; directory?: string; removable?: boolean; restorable?: boolean; disabled?: boolean; imageInput?: "supported" | "unsupported" | "unknown"; contextVisible?: boolean | null }>(), { contextVisible: null });
const emit = defineEmits<{ remove: []; restore: [] }>();
const isText = computed(() => props.attachment.mimeType === "text/plain");
const isMedia = computed(() => /^(image|video)\//.test(props.attachment.mimeType));
// ACT: 服务端把“计划发送”和“确认发送成功”分开下发；未确认前不能标为已发送或可见。
const imagePendingSend = computed(() => props.attachment.imagePlanned === true && props.attachment.imageSent !== true);
// ACT: 缩略图只代表用户已上传；当前模型是否能看到图片由服务端能力判断，不能把两者混为一谈。
const attachmentContextNote = computed(() => {
  // ACT: 服务端按附件给出的 visible/offloaded 才能说明该附件本轮的真实输入状态；旧消息仍回退消息级 contextVisible。
  const offloaded = props.attachment.offloaded === true;
  if (props.attachment.mimeType.startsWith("image/")) {
    const input = props.imageInput ?? props.attachment.imageInput;
    if (input === "unsupported") return "不可见";
    if (imagePendingSend.value && !offloaded) return "发送未确认";
    if (props.contextVisible === false) return offloaded ? "已卸载" : "未送模型";
    if (input === "unknown" || props.attachment.imageInput === "unknown") return "未声明";
    if (props.attachment.imageSent === false) return "未发送";
    return "";
  }
  if (props.contextVisible === false) return offloaded ? "已卸载" : "未送模型";
  if (props.attachment.contentTruncated) return "已截断";
  if (props.attachment.imageSent === false) return "未发送";
  return "";
});
// ACT: 状态只说明本轮模型上下文，不代表附件被移除或工作区文件被删除。
const attachmentContextTitle = computed(() => {
  if (imagePendingSend.value && props.attachment.offloaded !== true) return "文件已上传并保存在工作区，本轮请求尚未确认发送该图片";
  return props.contextVisible === false
    ? props.attachment.offloaded === true
      ? "文件已上传并保存在工作区，本轮因上下文预算被移出模型输入"
      : "文件已上传并保存在工作区，本轮未进入模型上下文"
    : `已上传；${attachmentContextNote.value}`;
});
const textPreviewVisible = ref(false);
const textContent = ref("");
const textLoading = ref(false);
const textError = ref("");
const imageRef = ref<ImageInstance>();
const videoPreviewVisible = ref(false);
const thumbnailUrl = ref("");

watch(() => [props.directory, props.attachment.file, props.attachment.path, props.attachment.mimeType] as const, async ([directory, file, path, mimeType], _previous, onCleanup) => {
  videoPreviewVisible.value = false;
  thumbnailUrl.value = "";
  if (!/^(image|video)\//.test(mimeType)) return;
  let cancelled = false;
  let release = () => {};
  onCleanup(() => { cancelled = true; release(); });
  try {
    if (file) {
      const url = URL.createObjectURL(file);
      release = () => URL.revokeObjectURL(url);
      thumbnailUrl.value = url;
    } else if (directory) {
      const files = useWorkspaceFiles(directory);
      if (mimeType.startsWith("video/")) {
        thumbnailUrl.value = files.mediaUrl(path);
        return;
      }
      const preview = files.acquireUrl(path, mimeType);
      release = preview.release;
      const url = await preview.url;
      if (!cancelled) thumbnailUrl.value = url;
    }
  } catch {
    if (!cancelled) thumbnailUrl.value = "";
  }
}, { immediate: true });

watch([textPreviewVisible, () => props.attachment, () => props.directory], async ([visible, attachment, directory], _previous, onCleanup) => {
  textContent.value = "";
  textError.value = "";
  textLoading.value = false;
  if (!visible || attachment.mimeType !== "text/plain") return;
  let cancelled = false;
  onCleanup(() => { cancelled = true; });
  textLoading.value = true;
  try {
    const text = await readTextAttachment(attachment, directory);
    if (!cancelled) textContent.value = text;
  } catch {
    if (!cancelled) textError.value = "无法读取文本附件，请重试";
  } finally {
    if (!cancelled) textLoading.value = false;
  }
});
</script>

<style scoped lang="scss">
.thumbnailItem {
  position: relative;
  flex-shrink: 0;
  width: 38px;
  height: 38px;

  &.fileAttachment {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    width: min(160px, 100%);
    height: auto;
    padding: 6px 8px;
    box-sizing: border-box;
    border: 1px solid var(--el-border-color);
    border-radius: 8px;
    background: var(--el-fill-color-extra-light);

    .textAttachmentButton,
    .fileAttachmentCard {
      display: flex;
      align-items: center;
      gap: 6px;
      width: 100%;
      padding: 0;
      border: none;
      background: transparent;
      color: var(--el-text-color-primary);
      font: inherit;
      font-size: 12px;
      &.textAttachmentButton { cursor: pointer; }

      svg { flex-shrink: 0; color: var(--el-color-primary); }
      span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    }

    .restoreAttachment { height: 20px; margin: 2px 0 0 24px; padding: 0; font-size: 11px; }
  }

  .thumbnailButton,
  .thumbnailImage {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    padding: 0;
    overflow: hidden;
    border: 1px solid var(--el-border-color);
    border-radius: 10px;
    background: transparent;
    color: var(--el-text-color-secondary);
    cursor: pointer;

    .el-image,
    video {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }

    :deep(.el-image__error) {
      background: transparent;
    }

    .videoIcon {
      position: absolute;
      right: 3px;
      bottom: 3px;
      color: white;
      filter: drop-shadow(0 1px 2px rgb(0 0 0 / 80%));
    }
  }

  .attachmentContextNote {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    overflow: hidden;
    border-radius: 0 0 10px 10px;
    background: rgb(0 0 0 / 62%);
    color: #fff;
    font-size: 9px;
    line-height: 13px;
    text-align: center;
    pointer-events: none;
  }

  .attachmentFileStatus {
    margin-top: 2px;
    color: var(--el-color-warning);
    font-size: 10px;
  }

  .removeAttachment {
    position: absolute;
    top: -5px;
    right: -5px;
    width: 16px;
    height: 16px;
    margin: 0;
    padding: 0;
    opacity: 0;
    pointer-events: none;
  }

  &:hover .removeAttachment,
  &:focus-within .removeAttachment {
    opacity: 1;
    pointer-events: auto;
  }

}

.videoPreview {
  display: block;
  width: 100%;
  max-height: 70vh;
}

.textPreview {
  max-height: 60vh;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: inherit;
}
</style>
