<template>
  <div class="attachmentList">
    <attachmentPreview v-for="(attachment, index) in attachments" :key="attachment.path || index" :attachment="attachment" :directory="directory" :removable="removable" :restorable="restorable" :disabled="disabled" :imageInput="imageInput" :contextVisible="contextVisible" @remove="emit('remove', index)" @restore="emit('restore', index)" />
  </div>
</template>

<script setup lang="ts">
import attachmentPreview from "./attachmentPreview.vue";
import type { AgentAttachment } from "./types";

withDefaults(defineProps<{ attachments: AgentAttachment[]; directory?: string; removable?: boolean; restorable?: boolean; disabled?: boolean; imageInput?: "supported" | "unsupported" | "unknown"; contextVisible?: boolean | null }>(), { contextVisible: null });
const emit = defineEmits<{ remove: [index: number]; restore: [index: number] }>();
</script>

<style scoped lang="scss">
.attachmentList {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
