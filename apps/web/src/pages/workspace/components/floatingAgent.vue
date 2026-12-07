<template>
  <aside
    v-bind="$attrs"
    v-show="visible && !suspended"
    id="agentPanel"
    class="floatingAgent dockedAi"
    aria-label="AI 对话">
    <agent v-model="visible" />
  </aside>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from "vue";
import agent from "@/components/agent/index.vue";
const visible = defineModel<boolean>({ default: false });
// ACT: 用显示开关隐藏，不用 v-if 卸载——卸载会触发 agent 的 onBeforeUnmount → stopProject()，
// 切到工作台会停掉画布主 Agent 正在跑的轮次。
withDefaults(defineProps<{ suspended?: boolean }>(), { suspended: false });
const viewport = reactive({ width: window.innerWidth, height: window.innerHeight });
const gap = computed(() => Math.min(15, viewport.width / 2, viewport.height / 2));
const maxWidth = computed(() => Math.max(0, viewport.width - gap.value * 2));
const preferredWidth = ref(420);
const width = computed(() => Math.min(preferredWidth.value, maxWidth.value));
const preferredHeight = ref<number>();
const height = computed(() => Math.min(preferredHeight.value ?? viewport.height * 0.8, viewport.height - gap.value * 2));
const resizeHandles = [
  { edge: "left", label: "从左侧调整对话宽度" },
  { edge: "right", label: "从右侧调整对话宽度" },
  { edge: "bottom", label: "从下方调整对话高度" },
] as { edge: ResizeEdge; label: string }[];
const right = ref(15);
const bottom = ref(15);
const left = computed(() => Math.max(gap.value, Math.min(viewport.width - width.value - right.value, viewport.width - gap.value - width.value)));
const top = computed(() => Math.max(gap.value, Math.min(viewport.height - height.value - bottom.value, viewport.height - gap.value - height.value)));
const panelStyle = computed(() => ({
  left: `${left.value}px`,
  top: `${top.value}px`,
  width: `${width.value}px`,
  height: `${height.value}px`,
}));
const interaction = shallowRef<{
  mode: "move" | ResizeEdge;
  pointerId: number;
  element: HTMLElement;
  x: number;
  y: number;
  left: number;
  top: number;
  right: number;
  width: number;
  height: number;
}>();
type ResizeEdge = "left" | "right" | "bottom";

function movePanel(x: number, y: number) {
  right.value = viewport.width - width.value - Math.max(gap.value, Math.min(x, viewport.width - gap.value - width.value));
  bottom.value = viewport.height - height.value - Math.max(gap.value, Math.min(y, viewport.height - gap.value - height.value));
}

function resizeAnchor(edge: ResizeEdge) {
  return edge === "left" ? left.value + width.value : edge === "right" ? left.value : top.value;
}

function resizeLimit(edge: ResizeEdge, anchor = resizeAnchor(edge)) {
  if (edge === "left") return Math.min(maxWidth.value, anchor - gap.value);
  return Math.max(0, (edge === "right" ? viewport.width : viewport.height) - gap.value - anchor);
}

function resizePanel(edge: ResizeEdge, value: number, anchor = resizeAnchor(edge)) {
  const x = left.value;
  const y = top.value;
  const limit = resizeLimit(edge, anchor);
  const size = Math.min(limit, Math.max(Math.min(edge === "bottom" ? 240 : 320, limit), value));
  if (edge === "bottom") preferredHeight.value = size;
  else preferredWidth.value = size;
  movePanel(edge === "left" ? anchor - width.value : edge === "right" ? anchor : x, edge === "bottom" ? anchor : y);
}

function resizeWithKeyboard(event: KeyboardEvent, edge: ResizeEdge) {
  const keys = edge === "bottom" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  const direction = keys.indexOf(event.key);
  if (direction < 0) return;
  event.preventDefault();
  const delta = (direction === 0 ? -16 : 16) * (edge === "left" ? -1 : 1);
  resizePanel(edge, (edge === "bottom" ? height.value : width.value) + delta);
}

function startMenuMove(event: PointerEvent) {
  const target = event.target as HTMLElement;
  if (!target.closest(".agentMenu") || target.closest("button, input, textarea, select, a, [contenteditable], .el-input, .conversationTitle")) return;
  startInteraction(event, "move");
}

function startInteraction(event: PointerEvent, mode: "move" | ResizeEdge) {
  if (event.button !== 0 || interaction.value) return;
  event.preventDefault();
  const element = event.currentTarget as HTMLElement;
  element.setPointerCapture(event.pointerId);
  interaction.value = {
    mode,
    pointerId: event.pointerId,
    element,
    x: event.clientX,
    y: event.clientY,
    left: left.value,
    top: top.value,
    right: left.value + width.value,
    width: width.value,
    height: height.value,
  };
}

function moveInteraction(event: PointerEvent) {
  const current = interaction.value;
  if (!current || current.pointerId !== event.pointerId) return;
  if (current.mode === "move") movePanel(current.left + event.clientX - current.x, current.top + event.clientY - current.y);
  else if (current.mode === "left") resizePanel("left", current.width + current.x - event.clientX, current.right);
  else if (current.mode === "right") resizePanel("right", current.width + event.clientX - current.x, current.left);
  else resizePanel("bottom", current.height + event.clientY - current.y, current.top);
}

function stopInteraction(event?: PointerEvent) {
  const current = interaction.value;
  if (event && current?.pointerId !== event.pointerId) return;
  interaction.value = undefined;
  if (current?.element.hasPointerCapture(current.pointerId)) current.element.releasePointerCapture(current.pointerId);
  if (current?.element === document.activeElement) current.element.blur();
}

function resizeViewport() {
  stopInteraction();
  viewport.width = window.innerWidth;
  viewport.height = window.innerHeight;
}

watch(visible, () => stopInteraction());
window.addEventListener("resize", resizeViewport);
onBeforeUnmount(() => {
  stopInteraction();
  window.removeEventListener("resize", resizeViewport);
});
</script>

<style scoped lang="scss">
.floatingAgent.dockedAi {
  position: relative;
  z-index: 2;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: auto;
  height: auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border: 0;
  border-left: 1px solid var(--evg-line, var(--el-border-color));
  border-radius: 0;
  background: var(--evg-surface, var(--el-bg-color-overlay));
  box-shadow: none;

  :deep(.agent) {
    flex: 1;
    height: auto;
    min-height: 0;
    border-radius: 0;
    background: transparent;
  }

  :deep(.agentMenu) {
    gap: 10px;
    cursor: default;
    height: 74px;
    padding: 18px 14px 0;
    box-sizing: border-box;
    align-items: center;
  }
}
</style>
