<template>
  <div class="emptyState" role="status">
    <!-- ACT: 空状态用内联线稿，不引入额外插图资源，颜色跟随 currentColor。 -->
    <svg class="emptyArt" viewBox="0 0 160 120" fill="none" aria-hidden="true">
      <rect x="28" y="34" width="104" height="62" rx="7" stroke="currentColor" stroke-width="1.5" />
      <path d="M28 52h104" stroke="currentColor" stroke-width="1.5" />
      <path d="M46 34 54 22M78 34l8-12M110 34l8-12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
      <path d="M72 66l16 9-16 9V66Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
    </svg>
    <p class="emptyText">还没有项目，在上方输入一句话开始创作。</p>
  </div>
</template>

<style lang="scss" scoped>
.emptyState {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 20px;
  min-height: 260px;
  padding: 40px 24px;
  border: 1px dashed var(--el-border-color-lighter);
  border-radius: var(--ui-radius-large);
  color: var(--el-text-color-placeholder);
  text-align: center;

  .emptyArt {
    width: 160px;
    height: 120px;
    opacity: 0.8;
  }

  .emptyText {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 13px;
    line-height: 1.7;
  }
}
</style>
