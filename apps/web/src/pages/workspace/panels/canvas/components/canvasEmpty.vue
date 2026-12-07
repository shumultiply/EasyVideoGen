<template>
  <div class="canvasEmpty">
    <button class="emptyPrimaryAction" type="button" @pointerdown.stop @dblclick.stop @click.stop="emit('addNode')">添加节点</button>
  </div>
</template>

<script setup lang="ts">
const emit = defineEmits<{ addNode: [] }>();
</script>

<style scoped lang="scss">
.canvasEmpty {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  pointer-events: none;
  user-select: none;

  .emptyPrimaryAction {
    min-height: 56px;
    padding: 6px 18px;
    border: 1px solid var(--el-color-primary);
    border-radius: 16px;
    background: var(--el-color-primary);
    color: var(--el-color-white);
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    pointer-events: auto;

    &:hover { background: var(--el-color-primary-light-3); }
    &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 3px; }
  }
}
</style>
