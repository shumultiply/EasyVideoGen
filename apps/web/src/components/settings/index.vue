<template>
  <el-dialog v-model="visible" title="设置" width="min(1080px, calc(100vw - 32px))" alignCenter appendToBody>
    <div class="settings">
      <aside class="sidebar" aria-label="设置分类">
        <template v-for="item in settingsPanels" :key="item.id">
          <h3 v-if="item.groupLabel" class="settingsGroupLabel">{{ item.groupLabel }}</h3>
          <button
            class="settingsItem"
            type="button"
            :aria-label="item.id === 'about' && hasDesktopUpdate ? `${item.label}，有新版本可用` : item.label"
            :aria-pressed="activePanel.id === item.id"
            @click="activePanel = item">
            <el-badge class="panelIcon" isDot :hidden="item.id !== 'about' || !hasDesktopUpdate">
              <component :is="item.icon" :size="18" aria-hidden="true" />
            </el-badge>
            <span>{{ item.label }}</span>
          </button>
        </template>
        <button type="button" class="settingsItem settingsHome" @click="emit('exitHome')">
          <icon-arrow-left :size="18" aria-hidden="true" />
          <span>返回首页</span>
        </button>
      </aside>
      <section class="content" :aria-label="activePanel.label" tabindex="0">
        <h2 class="panelTitle">{{ activePanel.label }}</h2>
        <div class="panelContent">
          <transition name="el-fade-in" mode="out-in">
            <keep-alive include="memory">
              <component :is="activePanel.component" :key="activePanel.id" v-bind="activePanelProps" />
            </keep-alive>
          </transition>
        </div>
      </section>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, shallowRef } from "vue";
import { hasDesktopUpdate } from "@/stores/desktopUpdate";
import {
  IconInfoCircle,
  IconCode,
  IconPlugConnected,
  IconUserCog,
  IconSubtitlesAi,
  IconMovie,
  IconBuildingStore,
  IconMicrophone,
  IconNetwork,
  IconVideo,
  IconPhoto,
  IconArrowLeft,
} from "@tabler/icons-vue";

const mediaModelPanel = defineAsyncComponent(() => import("./panels/mediaModel/index.vue"));

const settingsPanels = [
  {
    id: "languageModel",
    label: "文本模型",
    icon: IconSubtitlesAi,
    groupLabel: "模型",
    component: defineAsyncComponent(() => import("./panels/languageModel/index.vue")),
  },
  { id: "videoModel", label: "视频模型", icon: IconVideo, component: mediaModelPanel },
  { id: "imageModel", label: "图片模型", icon: IconPhoto, component: mediaModelPanel },
  { id: "asr", label: "语音转写", icon: IconMicrophone, component: defineAsyncComponent(() => import("./panels/asr/index.vue")) },
  { id: "ffmpeg", label: "FFmpeg", icon: IconMovie, component: defineAsyncComponent(() => import("./panels/pluginMarket/ffmpeg.vue")) },
  { id: "plugins", label: "插件", icon: IconBuildingStore, component: defineAsyncComponent(() => import("./panels/pluginMarket/index.vue")) },
  { id: "mcp", label: "MCP", icon: IconPlugConnected, groupLabel: "通讯", component: defineAsyncComponent(() => import("./panels/mcp/index.vue")) },
  { id: "network", label: "网络设置", icon: IconNetwork, component: defineAsyncComponent(() => import("./panels/network.vue")) },
  { id: "memory", label: "记忆", icon: IconUserCog, groupLabel: "其他", component: defineAsyncComponent(() => import("./panels/memory.vue")) },
  {
    id: "agentSystemPrompt",
    label: "Agent 系统提示词",
    icon: IconCode,
    component: defineAsyncComponent(() => import("./panels/agentSystemPrompt/index.vue")),
  },
  { id: "about", label: "关于", icon: IconInfoCircle, component: defineAsyncComponent(() => import("./panels/about.vue")) },
];
const activePanel = shallowRef(settingsPanels[0]!);
const visible = defineModel<boolean>({ default: false });
const emit = defineEmits<{ exitHome: [] }>();
// ACT: 视频/图片共用同一个面板组件，靠 id 映射出各自的模型类型。
const activePanelProps = computed(() => {
  const id = activePanel.value.id;
  const modelType = id === "videoModel" ? "video" : id === "imageModel" ? "image" : undefined;
  if (modelType) return { modelType };
  return ["languageModel", "memory"].includes(id) ? { visible: visible.value } : {};
});
</script>

<style lang="scss" scoped>
.settings {
  display: grid;
  grid-template-columns: 160px minmax(0, 1fr);
  height: min(72vh, calc(100dvh - 140px));
  overflow: hidden;

  .sidebar {
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow-y: auto;
    padding: 2px;

    .settingsHome {
      margin-top: auto;
    }

    .settingsGroupLabel {
      margin: 14px 12px 6px;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      font-weight: 400;
      line-height: 1.5;
    }

    .settingsItem {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      padding: 10px 12px;
      margin-bottom: 4px;
      border: 0;
      border-radius: var(--el-border-radius-base);
      background: transparent;
      color: var(--el-text-color-regular);
      font: inherit;
      text-align: start;
      cursor: pointer;

      .panelIcon {
        display: inline-flex;
        flex-shrink: 0;
      }

      > span {
        min-width: 0;
        overflow-wrap: anywhere;
      }

      &:hover {
        background: var(--el-fill-color-light);
      }

      &[aria-pressed="true"] {
        background: var(--el-color-primary-light-9);
        color: var(--el-color-primary);
      }

      &:focus-visible {
        outline: 2px solid var(--el-color-primary);
      }
    }
  }

  .content {
    display: flex;
    flex-direction: column;
    min-height: 0;
    padding: 0 20px;
    overflow: hidden;

    .panelTitle {
      flex-shrink: 0;
      margin: 0 0 20px;
      font-size: 18px;
    }

    .panelContent {
      flex: 1;
      min-height: 0;
      overflow-x: hidden;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding-left: 5px;
      padding-right: 5px;
      padding-bottom: 50px;

      > :deep(.el-fade-in-enter-active),
      > :deep(.el-fade-in-leave-active) {
        transition-duration: 100ms;
      }
    }
  }

  @media (max-width: 700px) {
    grid-template-columns: 44px minmax(0, 1fr);

    .sidebar {
      .settingsGroupLabel {
        margin: 12px 0 6px;
        text-align: center;
      }

      .settingsItem {
        justify-content: center;
        padding: 12px;
        span {
          display: none;
        }
      }
    }

    .content {
      padding: 0 8px 0 16px;
    }
  }
}
</style>
