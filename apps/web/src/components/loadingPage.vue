<template>
  <teleport to="body">
    <div v-if="visible" class="loadingPage" :class="{ leaving }" role="status" aria-label="正在加载项目">
      <img class="logo" :src="logoUrl" alt="" />
    </div>
  </teleport>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import logoUrl from "@easyvideogen/assets/logo.png";

const props = defineProps<{ active: boolean }>();
const visible = defineModel<boolean>("visible", { default: false });
const drawn = defineModel<boolean>("drawn", { default: false });
const leaving = ref(false);
const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
const reducedMotion = ref(motionPreference.matches);

function updateMotionPreference(event: MediaQueryListEvent) {
  reducedMotion.value = event.matches;
}
motionPreference.addEventListener("change", updateMotionPreference);
let hideTimer = 0;
onBeforeUnmount(() => {
  motionPreference.removeEventListener("change", updateMotionPreference);
  window.clearTimeout(hideTimer);
});

// ACT: 加载页只展示原图。logo.svg 里的描边会被画成黑线，叠在圆角上就像图标缺了一块。
watch([() => props.active, reducedMotion], ([active, reduced]) => {
  window.clearTimeout(hideTimer);
  if (active) {
    leaving.value = false;
    drawn.value = true;
    visible.value = true;
    return;
  }
  if (!visible.value) return;
  if (reduced) {
    visible.value = false;
    return;
  }
  leaving.value = true;
  hideTimer = window.setTimeout(() => {
    if (!props.active) visible.value = false;
  }, 280);
}, { immediate: true });
</script>

<style lang="scss" scoped>
.loadingPage {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: grid;
  place-items: center;
  background: var(--el-bg-color);
  animation: loadingIn 0.2s ease both;

  &.leaving { animation: loadingOut 0.28s ease both; }

  .logo {
    width: 96px;
    height: 96px;
    display: block;
    object-fit: contain;
  }
}

@keyframes loadingIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes loadingOut {
  from { opacity: 1; }
  to { opacity: 0; }
}

@media (prefers-reduced-motion: reduce) {
  .loadingPage,
  .loadingPage.leaving { animation: none; }
}
</style>
